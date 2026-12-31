'use strict';

// The browser controller: the one object a host needs. It reads the page for a
// model (observe), offers the browser's actions as OpenAI tool definitions
// (tools), and carries out OpenAI tool calls (call). It never talks to a model —
// whatever does that lives outside this repo and passes the objects through.
//
//   const browser = await openBrowser();
//   const page    = await browser.observe();        // { url, title, text, … }
//   const result  = await browser.call(toolCall);   // { ok, content, message, … }
//   await browser.close();
//
// Refs. Every line of a page listing starts with a ref ([@e12] …) that names a
// node. A ref stays with its element: the same element has the same ref in
// every listing, for as long as it is on the page (see RefSpace). Four rules
// keep a ref from being applied to anything but the element it named:
//
//   1. A ref is its element's, and nobody else's. A number is never given to a
//      second element, so a ref whose element has gone is simply absent from
//      the current snapshot, and a call that uses it is refused.
//   2. A ref is only used while its page is still the page that is open. Just
//      before acting, the controller checks that the document the ref's node
//      belongs to is still loaded (documentStillOpen): if the browser has moved
//      to another page since the read, the call is refused.
//   3. If the page was acted on and NOT read again (pageInResults off), every
//      ref-taking action is refused until it is read. Ref-less actions (press,
//      scroll, navigate, back, wait) and ref-less reads still run, so "type
//      into the field, then press Enter" works as two calls against one listing.
//   4. A ref is refused until this controller has shown a listing to the host.
//
// Calls run one at a time, in the order they were made: there is one mouse and
// one keyboard, so two calls in flight at once would interleave their input.
//
// Beyond these, the executor resolves a ref against the live page at click
// time and fails if its element is no longer there; see clickablePoint in
// executors/page.js.
//
// With pageInResults on (the default) the result of each page-changing action
// already carries the fresh listing, so a model never has to ask for it.
//
// Local addresses. Unless page.allowLocalAddresses is on, navigate and save_file
// refuse addresses on this computer and its network (lib/address.js). A page can
// still be reached another way — a link, a redirect — so the controller checks
// where it ended up: a page at a local address is HELD BACK. It is not shown to
// the model, and it is not looked at or touched either: until the browser has
// left it, only navigate, back, the tab tools, wait, answer_dialog, read_page
// and keep_frame are carried out. A frame at
// a local address inside a page that is not one is judged by the same rule when
// the page is read: it is not read, and no picture is taken that would show it.

const fs = require('fs');
const path = require('path');

const ACTIONS = require('./actions');
const { connect, DialogOpenError } = require('./connect');
const { loadConfig, deepMerge, dropMistyped, assertDriverOnly } = require('./config');
const { createExecutor } = require('./execute');
const { validate } = require('./validate');
const { toolDefinitions, parseToolCall, toAction, toolAnswer } = require('./tools');
const { imageFileLines, truncate, DEFAULT_VIEW } = require('./reduce');
const { readPage, renderPage } = require('./observe');
const { writeOutput, withoutLocation } = require('./output');
const { glance, changedShare, CHANGED } = require('./picture');
const { cleanUrl } = require('./url');
const { createAddressPolicy } = require('./address');

const REF_PARTS = /^@([etrv])(\d+)$/;
const NODE_LISTS = ['elements', 'text', 'regions', 'visualImages'];

// Refs that stay with their element.
//
// The extractor numbers refs from 1 in every snapshot, so "@e7" in one listing
// and "@e7" in the next can be different elements. Here each node is given a
// ref by WHAT IT IS instead:
//
//   - which node it is: its document's token plus its node number (see "Which
//     document a node belongs to" in lib/extract.js) — or, for an image file,
//     the page's document plus the file's address;
//   - what it says it is: its role and its name (for text, the text).
//
// The first time a node is seen it gets the next unused number. Every later
// snapshot in which it is the same node, with the same role and name, gives it
// the same ref again. So:
//
//   - an element keeps its ref for as long as it is on the page, whatever
//     changes around it. A model can use a ref it read three steps ago, and
//     several calls written against one listing all land on what they named;
//   - a node that comes to say something else gets a new ref. Pages reuse
//     nodes — a list redrawn with other rows, a "Follow" button that becomes
//     "Unfollow" — and a ref must never carry over to a different thing. (This
//     is the rule Playwright's page snapshots use for their refs.)
//   - a number is never given to a second thing. A ref whose element is gone or
//     has changed is simply absent from the current snapshot, and is refused;
//   - a new page is a new document, so everything on it gets new refs — even
//     where the browser happens to reuse the same node numbers.
//
// A snapshot that cannot say which document a node is in (a token of '') gets
// the older, blunter treatment for those nodes: they are new whenever the
// snapshot differs at all from the last such snapshot.
//
// The table only remembers the documents of the current snapshot, and one
// entry per node, so it stays as small as the page.
class RefSpace {
  constructor() {
    this._next = { e: 0, t: 0, r: 0, v: 0 };   // highest number handed out so far, per ref type
    this._refs = new Map();                    // which node → { ref, label, doc }
    this._unknown = { hash: undefined, n: 0 }; // the stand-in document for nodes whose document is unknown
    this._done = new WeakSet();                // snapshots already given their refs
  }

  // Give every node of a snapshot its lasting ref, in place, and re-key the
  // snapshot's tables (lookup, frames) to match.
  apply(brief) {
    // A session that hands back the same object twice (a cache) must not be
    // processed a second time: its refs are no longer the extractor's.
    if (this._done.has(brief)) return brief;
    this._done.add(brief);

    const documents = Array.isArray(brief.documents) ? brief.documents : [];
    const lookup = brief.lookup || {};
    const frames = brief.frames || {};
    const open = new Set();        // the documents this snapshot holds

    // The stand-in for "document unknown": the same one as last time only when
    // this snapshot is identical to the last one that needed it.
    let standIn = null;
    const unknownDocument = () => {
      if (standIn === null) {
        if (brief.briefHash == null || brief.briefHash !== this._unknown.hash) {
          this._unknown = { hash: brief.briefHash ?? null, n: this._unknown.n + 1 };
        }
        standIn = `?${this._unknown.n}`;
      }
      return standIn;
    };
    const documentOf = (index) => {
      const doc = documents[index] || unknownDocument();
      open.add(doc);
      return doc;
    };

    const renamed = new Map();     // the extractor's ref → the lasting ref
    const seen = new Map();        // which node → how many listed nodes of this snapshot are it
    for (const list of NODE_LISTS) {
      for (const node of brief[list] || []) {
        const m = node && REF_PARTS.exec(String(node.ref));
        if (!m) continue;
        const kind = m[1];
        // An image file belongs to the page and is known by its address;
        // anything else is a node in a document.
        const doc = documentOf(kind === 'v' ? 0 : (frames[node.ref] ?? 0));
        const target = kind === 'v' ? (node.url ?? lookup[node.ref]) : lookup[node.ref];
        let which = JSON.stringify([kind, doc, target]);
        // Two listed nodes backed by one node are told apart by their order,
        // which is the order of the page.
        const nth = (seen.get(which) || 0) + 1;
        seen.set(which, nth);
        if (nth > 1) which += `#${nth}`;

        const label = kind === 'v' ? '' : JSON.stringify([node.role ?? null, node.name ?? null]);
        let entry = this._refs.get(which);
        if (!entry || entry.label !== label) {
          entry = { ref: `@${kind}${++this._next[kind]}`, label, doc };
          this._refs.set(which, entry);
        }
        renamed.set(node.ref, entry.ref);
      }
    }

    for (const list of NODE_LISTS) {
      for (const node of brief[list] || []) {
        if (node && renamed.has(node.ref)) node.ref = renamed.get(node.ref);
      }
    }
    const rekey = (table) => {
      const out = {};
      for (const [ref, value] of Object.entries(table)) out[renamed.get(ref) ?? ref] = value;
      return out;
    };
    brief.lookup = rekey(lookup);
    if (brief.frames) brief.frames = rekey(frames);

    // Forget every document that is not in this snapshot. Its numbers stay
    // used; if it comes back (the Back button), its nodes get new refs.
    for (const [which, entry] of this._refs) {
      if (!open.has(entry.doc)) this._refs.delete(which);
    }
    return brief;
  }
}

// Is the document a ref's node belongs to still the one that is open?
//
// Between reading a page and acting on it, the browser may have loaded another
// page by itself (a redirect, a timed reload). A node number from the page that
// was read can then name a different element on the page that is open — so a
// ref is only used while its document's token still appears in the browser's
// own list of frames. Snapshots that carry no tokens (hand-made ones) and image
// files (named by address) have nothing to compare.
async function documentStillOpen(session, brief, ref) {
  if (/^@v/.test(String(ref))) return true;
  const token = brief.documents?.[brief.frames?.[ref] ?? 0];
  if (!token) return true;
  const { frameTree } = await session.client.Page.getFrameTree();
  const open = new Set();
  (function walk(tree) {
    if (!tree) return;
    if (tree.frame?.id) open.add(`${tree.frame.id}:${tree.frame.loaderId || ''}`);
    for (const child of tree.childFrames || []) walk(child);
  })(frameTree);
  return open.has(token);
}

function quote(s) {
  return `"${String(s ?? '').replace(/\s+/g, ' ').trim().replace(/"/g, '\\"')}"`;
}

// The node a ref names, in any of the snapshot's lists.
function refNode(brief, ref) {
  if (!ref || !brief) return null;
  for (const list of NODE_LISTS) {
    const node = (brief[list] || []).find(n => n.ref === ref);
    if (node) return node;
  }
  return null;
}

// How to name an action's target to the model: its visible name when it has
// one (so the answer reads `clicked "Sign in"`), otherwise the ref. The name is
// cut as the listing cuts it (`max` characters, view.maxTextChars): a link
// whose name is a whole card, or a run of text, is named by its beginning. An
// answer stays in the conversation for the rest of a run.
function targetLabel(brief, ref, max = DEFAULT_VIEW.maxTextChars) {
  if (!ref) return '';
  const node = refNode(brief, ref);
  const name = node && (node.name || node.alt || node.title);
  const said = name ? String(name).replace(/\s+/g, ' ').trim() : '';
  return said ? quote(truncate(said, max)) : ref;
}

// One line saying what was attempted, in the past tense. `cropped` is whether a
// screenshot was actually cut down to its ref (a ref with no box gets the whole
// viewport, and the answer must say so). `entered` is false when type was asked
// to press Enter and did not (see type in executors/os.js). `max` is the most
// characters of a name or of typed text the line repeats (view.maxTextChars).
function describeAction(action, brief, { cropped = true, entered = true, max = DEFAULT_VIEW.maxTextChars } = {}) {
  const target = targetLabel(brief, action.ref, max);
  const args = action.args || {};
  switch (action.verb) {
    case 'click':    return `clicked ${target}`;
    case 'hover':    return `moved the mouse onto ${target}`;
    case 'upload_file': return `tried to give ${quote(args.file)} to ${target}`;
    case 'answer_dialog': return 'answered the dialog';
    case 'type': {
      // What was typed is in the call itself: a short text is repeated, a long
      // one is said by its length. (Never part of one: a host may look for a
      // whole text in this line, as the runner does for a password.)
      const text = String(args.text ?? '');
      const typed = max > 0 && [...text].length > max ? `${[...text].length} characters` : quote(text);
      return `typed ${typed} into ${target}${args.submit && entered ? ' and pressed Enter' : ''}`;
    }
    case 'press':    return `pressed ${[...(args.modifiers || []), args.key].join('+')}`;
    case 'scroll':   return `scrolled ${String(args.direction).toLowerCase()}${action.ref ? ` over ${target}` : ''}`;
    case 'navigate': return `loaded ${cleanUrl(args.url) || args.url}`;
    case 'back':     return 'went back';
    case 'wait':     return `waited ${args.ms} ms`;
    case 'read_text': return `read ${target}`;
    case 'take_screenshot': return `took a screenshot of ${action.ref && cropped ? target : 'the visible page'}`;
    case 'capture_burst': return `took pictures for 5 seconds of ${action.ref && cropped ? target : 'the visible page'}`;
    case 'get_files': return 'listed the files on the page';
    case 'save_file': return `saved ${action.ref ? target : (cleanUrl(args.url) || args.url)}`;
    default:         return `${action.verb}${action.ref ? ' ' + action.ref : ''}`;
  }
}

// The tools that still run while the page the browser is on is held back.
const WAYS_OUT_OF_A_PAGE = new Set(['navigate', 'back', 'wait', 'list_tabs', 'switch_tab', 'close_tab', 'answer_dialog']);

// The tools that still run while the page shows a JavaScript dialog: the page
// answers nothing until the dialog is answered (see Session._watch).
const WHILE_A_DIALOG_IS_OPEN = new Set(['read_page', 'answer_dialog', 'wait', 'keep_frame']);

// capture_burst's pictures: a folder of the output directory that each burst
// empties and fills again, so it only ever holds the last one.
const BURST_DIR = 'burst';
const framePad = (n) => String(n).padStart(2, '0');

// The tools the controller carries out itself: they work on the browser's tabs,
// not on a page.
const TAB_TOOLS = new Set(['list_tabs', 'switch_tab', 'close_tab']);

// A dialog in words, for the model. What its text says is page content, so for
// a page that is held back (a local address) it is left out.
const DIALOG_KINDS = {
  alert: 'a message',
  confirm: 'a question to confirm',
  prompt: 'a question to answer',
  beforeunload: 'a question whether to leave the page (it may have changes that are not saved)',
};
const DIALOG_ANSWERS = {
  alert: 'accept: true closes it',
  confirm: 'accept: true for OK, false for Cancel',
  prompt: 'accept: true with text to give an answer, or without text to keep the suggested one; false to cancel',
  beforeunload: 'accept: true to leave the page, false to stay on it',
};
function dialogLine(dialog, withText = true) {
  const kind = DIALOG_KINDS[dialog?.type] || 'a dialog';
  if (!withText) return `${kind} (its text is not shown: the page is held back)`;
  const said = dialog.message ? `: ${quote(dialog.message)}` : '';
  const suggested = dialog.type === 'prompt' && dialog.defaultPrompt ? ` (suggested answer: ${quote(dialog.defaultPrompt)})` : '';
  return `${kind}${said}${suggested}`;
}

class Browser {
  constructor({ session, exec, config, outputDir, pageInResults, addresses, cameFrom = null, callers = [], ownsSession = false }) {
    this.session = session;          // the CDP session, for hosts that need direct access
    this._exec = exec;
    this._cameFrom = cameFrom;
    this._callers = callers;   // the processes this program was started from (see close)
    this._config = config;
    this._addresses = addresses || createAddressPolicy({ allowLocal: config.page?.allowLocalAddresses === true });
    this._ownsSession = ownsSession;
    this._outputDir = path.resolve(outputDir || config.output?.dir || 'output');
    this._pageInResults = pageInResults ?? config.page?.inResults ?? true;
    this._refs = new RefSpace();
    this._brief = null;              // the snapshot refs are checked against
    this._stale = true;              // the page may have changed since _brief was read
    this._shown = false;             // a listing from _brief has been handed to the host
    this._heldBack = null;           // why the page the browser is on is not shown (a local address), or null
    // What every page read is told: a frame inside the page is judged by the
    // same rule about local addresses as the page itself.
    this._readOpts = { frameRefusal: (url) => this._addresses.reasonFor(url) };
    this._choicesOpen = false;       // a dropdown's list of choices was opened by the last click (see _call)
    this._tabNumbers = new Map();    // tab id → its number in list_tabs; a number is never given to a second tab
    this._shortened = new Map();     // where an address a listing showed shortened leads from its page → the full address (see listedUrl and addressKey in reduce.js)
    this._lastTab = 0;
    this._closed = false;
    this._queue = Promise.resolve(); // calls run one at a time, in order
    this._toolCache = {};
  }

  // Run `fn` after everything queued before it has finished, whether those
  // succeeded or failed. There is one mouse and one keyboard: two calls in
  // flight together would interleave their input and check their refs against
  // the same listing.
  // Whether the controller is closed is decided when the call is MADE, not when
  // its turn comes: a call made before close() still runs; one made after throws.
  _enqueue(fn) {
    if (this._closed || this._closing) return Promise.reject(new Error('this browser controller is closed'));
    // While the browser is put away for the person (executor.stepAsideOnUserInput)
    // a call waits before it starts: a minimized window draws no frames, and the
    // wait for a page to come to rest counts them.
    // The host that makes it has the browser again, after stepBack().
    const run = this._queue.then(async () => {
      const aside = this._exec.backend?.stepAside;
      aside?.resume();
      await aside?.whileAway();
      return fn();
    });
    this._queue = run.then(() => {}, () => {});
    return run;
  }

  // Tool definitions in Chat Completions format — pass as `tools`.
  get tools() { return this.toolsFor('chat'); }

  // Tool definitions in either OpenAI format: 'chat' or 'responses'.
  toolsFor(format = 'chat') {
    if (!this._toolCache[format]) this._toolCache[format] = toolDefinitions(format);
    return this._toolCache[format];
  }

  // Directory screenshots and downloads are written to.
  get outputDir() { return this._outputDir; }

  // Read the page now. Returns { url, title, viewport, listing, briefHash,
  // addresses, text }; `text` is ready to hand to a model, and `addresses` holds
  // the full address behind each shortened one it shows. Renews the refs.
  observe() {
    return this._enqueue(() => this._observe());
  }

  // `whole`: list the whole page, not just the perception band (read_page
  // with whole: true). The usual band snapshot is still taken, and the whole
  // one carries its hash: whether a later action changed the page is told by
  // comparing band snapshots, and a whole page never equals a band.
  async _observe({ whole = false } = {}) {
    let read, all = null;
    try {
      read = await readPage(this.session, this._config.page, null, this._readOpts);
      if (whole) all = await this.session.extract({ ...this._readOpts, format: 'lean', inViewportOnly: false });
    } catch (err) {
      if (err instanceof DialogOpenError) return this._dialogView(err.dialog);
      throw err;
    }
    if (all) all.briefHash = read.brief.briefHash;
    return this._adopt(all || read.brief, true);
  }

  _dialogRefusal(parsed, dialog) {
    return this._result(parsed, false,
      `${parsed.name} was not carried out: the page is showing ${dialogLine(dialog, !this._heldBack)}, ` +
      `and nothing else can be done until it is answered. Use answer_dialog (${DIALOG_ANSWERS[dialog.type] || 'accept: true or false'}).`);
  }

  // What the model is shown while the page shows a JavaScript dialog: the page
  // itself cannot be read, so the dialog takes the place of the listing. The
  // snapshot refs are checked against stays as it was; refs cannot be used
  // until the dialog has been answered and the page read again.
  _dialogView(dialog) {
    const url = cleanUrl(this._brief?.url || dialog?.url) || '';
    const answers = DIALOG_ANSWERS[dialog?.type] || 'accept: true or false';
    return {
      url: this._brief?.url ?? dialog?.url ?? null, title: null, viewport: this._brief?.viewport ?? null,
      listing: '', briefHash: null,
      dialog: { type: dialog?.type ?? null, message: this._heldBack ? null : (dialog?.message ?? ''), defaultPrompt: this._heldBack ? null : (dialog?.defaultPrompt ?? '') },
      text: `${url ? `URL: ${url}\n\n` : ''}The page is showing ${dialogLine(dialog, !this._heldBack)}. ` +
            `It cannot be read or used until the dialog is answered: use answer_dialog (${answers}).`,
    };
  }

  // The tab tools: list the open tabs, move to another, close one. A tab keeps
  // its number for as long as it is open, and a number is never given to
  // another tab, so a number the model read earlier never names the wrong tab.
  async _tabCall(parsed, action) {
    const session = this.session;
    if (typeof session.tabs !== 'function') return this._result(parsed, false, 'this session cannot work with tabs');
    const { errors } = validate([action], {}, ACTIONS);
    if (errors.length) return this._result(parsed, false, errors[0].error);
    let tabs;
    try { tabs = await session.tabs(); }
    catch (err) { this._endIfHopeless(err); return this._result(parsed, false, `could not list the tabs: ${err?.message || err}`); }
    const numberOf = (id) => {
      if (!this._tabNumbers.has(id)) this._tabNumbers.set(id, ++this._lastTab);
      return this._tabNumbers.get(id);
    };
    for (const tab of tabs) numberOf(tab.id);

    if (parsed.name === 'list_tabs') {
      // A page at a local address is held back: its title is page content.
      const lines = await Promise.all(tabs.map(async (tab) => {
        const local = await this._addresses.reasonFor(tab.url);
        const title = local ? `(a page at ${local}; its title is not shown)` : quote(tab.title || '(no title)');
        return `${tab.current ? '*' : ' '} tab ${numberOf(tab.id)} ${title} ${cleanUrl(tab.url) || ''}`.trimEnd();
      }));
      return this._result(parsed, true,
        `${tabs.length} open tab${tabs.length === 1 ? '' : 's'}, most recently used first (* is the one being read):\n${lines.join('\n')}`);
    }

    const wanted = action.args.tab;
    const tab = tabs.find(t => this._tabNumbers.get(t.id) === wanted);
    if (!tab) return this._result(parsed, false, `there is no open tab ${wanted}: list_tabs shows the open tabs and their numbers`);
    let summary;
    // Set first: the page being read changes, or may.
    this._stale = true;
    try {
      if (parsed.name === 'switch_tab') {
        if (!tab.current) await session.switchToTab(tab.id);
        summary = tab.current ? `tab ${wanted} is already the one being read` : `switched to tab ${wanted}`;
      } else {
        await session.closeTab(tab.id);
        summary = `closed tab ${wanted}`;
        if (tab.current) {
          const now = (await session.tabs()).find(t => t.current);
          if (now) summary += `, and moved to tab ${numberOf(now.id)}`;
        }
      }
    } catch (err) {
      // Closing the tab being read moves off it first, also when it then stays open.
      const now = tab.current ? (await session.tabs().catch(() => [])).find(t => t.current) : null;
      const moved = now && now.id !== tab.id ? `, and moved to tab ${numberOf(now.id)}` : '';
      return this._result(parsed, false, `could not ${parsed.name === 'switch_tab' ? 'switch to' : 'close'} tab ${wanted}: ${err?.message || err}${moved}`);
    }
    if (!this._pageInResults) return this._result(parsed, true, summary);
    try {
      return this._result(parsed, true, summary, { page: await this._observe() });
    } catch (err) {
      return this._result(parsed, true, `${summary} — but the page could not be read afterwards: ${err?.message || err}`);
    }
  }

  // Make `brief` the snapshot refs are checked against. `shown` says whether its
  // listing is being handed to the host: only then may a ref be acted on.
  //
  // A page at a local address that is not allowed is adopted — the controller
  // still needs a snapshot for back, navigate and the rest — but it is not
  // shown: the result says where the browser is and why its content is held
  // back, and no ref on it can be used.
  async _adopt(brief, shown) {
    this._refs.apply(brief);
    this._brief = brief;
    this._stale = false;
    const local = await this._addresses.reasonFor(brief.url);
    this._heldBack = local || null;
    if (local) {
      this._shown = false;
      const url = cleanUrl(brief.url);
      return {
        url: brief.url, title: null, viewport: brief.viewport, listing: '', briefHash: brief.briefHash, blocked: true,
        text: `URL: ${url}\n\nThis page is at ${local}, not a site on the web, so its content is not shown ` +
              '(local and private addresses are off unless page.allowLocalAddresses is set to true in the settings). ' +
              'Use back to return, or navigate somewhere else.',
      };
    }
    this._shown = shown;
    const page = renderPage(brief, this._config.view);
    this._rememberAddresses(page.addresses);
    return page;
  }

  // The full address behind each shortened one a listing showed, newest last,
  // so navigate and save_file can be given what the model copied. Kept under
  // where the shortened form leads from the page it was shown on (addressKey in
  // reduce.js), so a shortened path from one site is not expanded on another.
  // Bounded: the oldest go first.
  _rememberAddresses(addresses) {
    for (const [shown, full] of addresses || []) {
      this._shortened.delete(shown);
      this._shortened.set(shown, full);
    }
    for (const oldest of this._shortened.keys()) {
      if (this._shortened.size <= 5000) break;
      this._shortened.delete(oldest);
    }
  }

  // A page that is held back (see _adopt) is not looked at or touched either:
  // no screenshot of it, no list of its files, no key pressed or wheel turned
  // on it. Only the ways out of it run — navigate, back, the tab tools,
  // answer_dialog and wait — and, before this check, read_page, which says
  // again why it is held back, and keep_frame, which only copies a file.
  _refusalOnHeldBackPage(parsed) {
    if (!this._heldBack || WAYS_OUT_OF_A_PAGE.has(parsed.name)) return null;
    return this._result(parsed, false,
      `${parsed.name} was not carried out: the browser is on a page at ${this._heldBack}, not a site on the web, and that page is held back ` +
      '(local and private addresses are off unless page.allowLocalAddresses is set to true in the settings). ' +
      'Use back to return, or navigate somewhere else.');
  }

  // After an action that no page read follows (pageInResults is off), nothing
  // has looked at where the action led. Ask the browser for the address alone,
  // so that a local page reached this way is held back like any other. Returns
  // what to tell the model when it is, else ''.
  async _noteWhereTheBrowserIs() {
    if (typeof this.session.currentAddress !== 'function') return '';
    let url;
    try { url = await this.session.currentAddress(); } catch { return ''; }
    const local = url ? await this._addresses.reasonFor(url) : null;
    this._heldBack = local || null;
    if (!local) return '';
    this._shown = false;
    return ` — the browser is now on a page at ${local}, not a site on the web: that page is held back. Use back to return, or navigate somewhere else`;
  }

  // Carry out one OpenAI tool call (Chat Completions or Responses shape).
  //
  // Returns { ok, name, summary, content, message, page, image?, images?, file?, differs? }:
  //   message   the answer to send back to the model, in the call's own format
  //   content   the text inside it: "ok: …" or "error: …", then the fresh page
  //             listing when one is included
  //   summary   the outcome without the page listing (several lines for
  //             read_text, get_files and list_tabs) — what to keep once a newer
  //             page listing has made this one redundant
  //   page      the fresh observation, when one was taken; after a page-changing
  //             action it carries `pictureChanged` when the picture of the page
  //             was compared (see lib/picture.js)
  //   image     { path, mimeType, base64 } for take_screenshot
  //   images    the same, each with a `label`, for capture_burst
  //   file      { path, filename, mimeType, size, sourceUrl } for save_file and keep_frame
  //   differs   true when type's field does not hold the text as typed
  //
  // A problem the model can fix (bad ref, covered target, unknown tool), a page
  // that cannot be read, or a file that cannot be saved is an `ok: false`
  // result, never a throw, so every tool call gets an answer. Two things are
  // thrown, and the host should stop on either: a fatal driver error — for
  // example the browser quitting while input waits for it — and a call on a
  // closed controller.
  call(toolCall) {
    return this._enqueue(() => this._call(toolCall));
  }

  async _call(toolCall) {
    const parsed = parseToolCall(toolCall);
    if (parsed.error) return this._result(parsed, false, parsed.error);

    const spec = Object.prototype.propertyIsEnumerable.call(ACTIONS, parsed.name) ? ACTIONS[parsed.name] : null;
    if (!spec) {
      return this._result(parsed, false, `unknown tool "${parsed.name}" (available: ${Object.keys(ACTIONS).join(', ')})`);
    }

    // While the page shows a dialog, the page answers nothing (see
    // Session._watch): only answering the dialog, waiting, looking again and
    // keeping a burst picture can be done.
    const dialog = this.session.dialog ?? null;
    if (dialog && !WHILE_A_DIALOG_IS_OPEN.has(parsed.name)) return this._dialogRefusal(parsed, dialog);
    if (!dialog && parsed.name === 'answer_dialog') {
      return this._result(parsed, false, 'there is no dialog to answer: the page is not showing one');
    }

    if (parsed.name === 'keep_frame') return this._keepFrame(parsed);

    if (parsed.name === 'read_page') {
      const whole = parsed.args?.whole === true;
      try {
        return this._result(parsed, true, whole ? 'read the whole page' : 'read the page', { page: await this._observe({ whole }) });
      } catch (err) {
        this._endIfHopeless(err);
        return this._result(parsed, false, `could not read the page: ${err?.message || err}`);
      }
    }

    const action = toAction(parsed.name, parsed.args);
    // The page was acted on and not read since (pageInResults is off, or the
    // read failed): where the browser is now is asked again, because a page
    // that was still loading when the last action ended may have arrived.
    if (this._brief && this._stale) await this._noteWhereTheBrowserIs();
    const heldBack = this._refusalOnHeldBackPage(parsed);
    if (heldBack) return heldBack;
    if (TAB_TOOLS.has(parsed.name)) return this._tabCall(parsed, action);
    const usesRef = action.ref != null && (spec.requiresRef || spec.optionalRef);
    if (usesRef && !this._shown) {
      return this._result(parsed, false,
        `ref ${action.ref} cannot be used yet: no page listing has been read. Call read_page first, then use a ref from its listing.`);
    }
    if (usesRef && this._stale) {
      return this._result(parsed, false,
        `ref ${action.ref} has expired: the page was acted on after it was last read. ` +
        'Read the page again and use a ref from the new listing.');
    }
    // A ref-less action before anything was read: take the snapshot it runs
    // against, without counting it as shown. (Not while a dialog is open: the
    // page cannot be read then, and answering or waiting needs no snapshot.)
    if (!this._brief && !dialog) {
      try {
        const { brief } = await readPage(this.session, this._config.page, null, this._readOpts);
        await this._adopt(brief, false);
      } catch (err) {
        this._endIfHopeless(err);
        return this._result(parsed, false, `could not read the page: ${err?.message || err}`);
      }
      // That first look may have found a page that is held back.
      const refusal = this._refusalOnHeldBackPage(parsed);
      if (refusal) return refusal;
    }

    const brief = this._brief || { lookup: {} };
    const { errors } = validate([action], brief.lookup || {}, ACTIONS);
    if (errors.length) return this._result(parsed, false, errors[0].error);

    // The listing shows a link to the same site by its path (shownUrl in
    // url.js); navigate takes such a path back and goes to it on the site of
    // the page it was read from. (save_file does the same in savefile.js.)
    // An address the listing showed shortened goes to the full address behind it.
    if ((action.verb === 'navigate' || action.verb === 'save_file') && typeof action.args?.url === 'string') {
      const asked = action.args.url.trim();
      // Looked up by where it leads from the page on screen (addressKey in
      // reduce.js): a shortened path from another site is not this site's.
      let where = asked;
      try { where = new URL(asked, brief.url || undefined).href; } catch { /* not an address */ }
      const full = this._shortened.get(where);
      if (full) action.args.url = full;
      else if (asked.includes('…')) {
        return this._result(parsed, false,
          `"${asked}" is a shortened address, and not one a listing showed: copy it exactly as listed, or click the link instead`);
      }
    }
    if (action.verb === 'navigate') {
      const asked = String(action.args?.url ?? '').trim();
      if (asked.startsWith('/')) {
        let resolved = null;
        try { resolved = new URL(asked, brief.url || undefined).href; } catch {}
        if (!resolved || !/^https?:/i.test(resolved)) {
          return this._result(parsed, false,
            `"${asked}" is a path on the current site, but the page on screen has no web address to start from: give the whole address`);
        }
        action.args.url = resolved;
      }
    }

    // The page the ref was read from must still be the page that is open.
    if (usesRef) {
      let open;
      try {
        // Asked of the page itself, so a dialog that opens meanwhile ends the wait.
        const check = documentStillOpen(this.session, brief, action.ref);
        const outcome = typeof this.session.untilDialog === 'function' ? await this.session.untilDialog(check) : { value: await check };
        if (outcome.dialog) return this._dialogRefusal(parsed, outcome.dialog);
        open = outcome.value;
      } catch (err) { this._endIfHopeless(err); return this._result(parsed, false, `could not check that ${action.ref} is still on the open page: ${err?.message || err}`); }
      if (!open) {
        this._stale = true;
        return this._result(parsed, false,
          `ref ${action.ref} is from a page that is no longer open: the browser loaded another page after it was read. ` +
          'Read the page again and use a ref from the new listing.');
      }
    }

    const changesPage = spec.changesPage !== false;
    const before = {
      hash: brief.briefHash,
      url: brief.url,
      scrollX: brief.viewport?.scrollX,
      scrollY: brief.viewport?.scrollY,
    };
    // Set before the input goes out, not after: if the driver fails fatally
    // part-way (and throws from here), the page may already have been touched.
    // A small picture of the page as it is before the input goes out, to tell
    // afterwards whether what it shows changed when its text did not (see
    // lib/picture.js). Not of a page that is held back: that one is not looked at.
    // Nor while the page shows a dialog: it answers nothing until that is
    // answered, and the picture was waited for until its own clock ran out.
    const seenBefore = changesPage && this._pageInResults && !this._heldBack && !this.session.dialog
      ? await glance(this.session) : null;
    if (changesPage) this._stale = true;
    // While a dropdown's list is open in a menu the browser draws itself, keys
    // go to that menu, not to the page: the wait after them expects no input
    // to arrive there (see lib/execute.js).
    if (this._choicesOpen && action.verb === 'press') action.inputGoesElsewhere = true;
    // Files are given only to a file chooser that upload_file opens, in this
    // very call (it names them as it runs): take back any not given before.
    this.session.handOverFiles?.(null);
    // A fatal driver error propagates from here; see the note above call().
    const [obs] = await this._exec.execute([action], this.session, brief);

    let ok = obs.status === 'ok';

    // A dropdown. Clicking a closed one opens its choices in a menu the browser
    // draws itself: nothing on the page changes until one is chosen, so there is
    // nothing to wait for and nothing new to read — the model is told how to
    // choose instead. While that menu is open, arrow keys only move through it.
    const opensChoices = ok && action.verb === 'click' && refNode(brief, action.ref)?.nativeChoices === true;
    const movesInChoices = ok && this._choicesOpen && action.verb === 'press' && /^Arrow(Up|Down)$|^Home$|^End$/.test(String(action.args?.key));
    if (changesPage) this._choicesOpen = opensChoices || movesInChoices;
    let summary;
    let extra = {};
    if (ok) {
      try {
        ({ summary, extra } = this._outcome(action, brief, obs));
        if (obs.detail?.openedTab) extra.openedTab = obs.detail.openedTab;
      } catch (err) {
        // The action ran but its result could not be kept (a full or
        // unwritable output directory). That is an answer, not a crash.
        return this._result(parsed, false, `${this._describe(action, brief)}, but the file could not be saved: ${withoutLocation(err)}`);
      }
    } else {
      summary = `${this._describe(action, brief)} — failed: ${obs.error}`;
    }

    if (opensChoices) {
      summary += ' — its choices are open: press ArrowDown or ArrowUp to move through them, then Enter to choose (Escape leaves it as it is)';
    } else if (movesInChoices) {
      summary += ' (moving through the open choices; press Enter to choose)';
    }
    // The page never came to rest within the allowance (lib/watch.js): what is
    // read next may still be changing, and the model should know.
    if (obs.settled?.reason === 'busy') {
      summary += ` — the page was still busy when it was read (${(obs.settled.still || []).join(', ') || 'still changing'}); read it again to see more`;
    }

    if (changesPage && this._pageInResults) {
      // The executor has waited for the page to react and come to rest
      // (lib/watch.js). After a failed action there was nothing to wait for,
      // but the view may still have moved (a click scrolls its target into view
      // first), so the page is read anyway.
      const waitFor = ok && spec.awaitChange !== false && !opensChoices && !movesInChoices ? before : null;
      let read;
      try {
        read = await readPage(this.session, this._config.page, waitFor, this._readOpts);
      } catch (err) {
        // The action made the page show a dialog: that is what the model sees.
        if (err instanceof DialogOpenError) {
          ({ ok, summary } = this._fileOutcome(action, ok, summary, brief));
          if (!obs.detail?.dialog) summary += action.verb === 'answer_dialog' ? ' — and the page showed another dialog' : ' — the page is showing a dialog';
          return this._result(parsed, ok, summary, { page: this._dialogView(err.dialog), ...extra });
        }
        // The input went out, so the call still gets its answer; the refs stay
        // expired until a read succeeds.
        this._endIfHopeless(err);
        return this._result(parsed, ok, `${summary} — but the page could not be read afterwards: ${err?.message || err}`, extra);
      }
      const page = await this._adopt(read.brief, true);
      // The text is the same; the picture may not be (a video frame, a map, a
      // canvas). Looked at only then: when the text changed, the page changed,
      // and a second picture would be taken to say nothing.
      const sameText = waitFor && !read.changed;
      const share = sameText && seenBefore && !page.blocked ? changedShare(seenBefore, await glance(this.session)) : null;
      if (share != null) page.pictureChanged = share > CHANGED;
      if (sameText) {
        summary += share != null && share > CHANGED
          ? ` — its text did not change, but what it shows did (${Math.max(1, Math.round(share * 100))}% of the picture)`
          : ' — the page did not change';
      }
      ({ ok, summary } = this._fileOutcome(action, ok, summary, brief));
      return this._result(parsed, ok, summary, { page, ...extra });
    }
    if (changesPage) summary += await this._noteWhereTheBrowserIs();
    ({ ok, summary } = this._fileOutcome(action, ok, summary, brief));
    return this._result(parsed, ok, summary, extra);
  }

  // What became of a file chooser during the action (see Session.fileChooser),
  // read once the page has had its chance to ask for one. For upload_file it is
  // the result: the file was given, or not. For any other action, a page that
  // asked for a file is worth telling the model about.
  _fileOutcome(action, ok, summary, brief) {
    const chooser = this.session.fileChooser?.() ?? null;
    if (action.verb === 'upload_file' && ok) {
      if (chooser?.gave) {
        const rest = summary.slice(this._describe(action, brief).length);   // what the read added (" — the page did not change")
        return { ok: true, summary: `gave ${quote(action.args?.file)} to ${targetLabel(brief, action.ref)}${rest}` };
      }
      if (chooser?.error) return { ok: false, summary: `${summary} — but the browser would not take the file: ${chooser.error}` };
      return { ok: false, summary: `${summary} — but no file chooser opened, so no file was given. Click the field itself, or the button that opens the file chooser` };
    }
    if (chooser?.asked) {
      return { ok, summary: `${summary} — the page asked for a file: to give it one, use upload_file on the same thing with the name of a file from the upload folder` };
    }
    return { ok, summary };
  }

  // An error after which no step can work is thrown on, to end the run: the
  // browser has quit, or the private window is gone. (Each used to come back
  // as an ordinary failed step. A model then tried again, and again: every
  // read failed at once, a ref could not be used because no read had
  // succeeded, and a run could spend all its turns on a browser that was no
  // longer there.)
  _endIfHopeless(err) {
    if (err?.fatal) throw err;
    if (this.session.browserHasQuit?.()) {
      throw Object.assign(new Error(`the browser has quit, so the run cannot go on (${err?.message || err})`), { fatal: true });
    }
  }

  // What was attempted, in a line (describeAction), with names and typed text
  // cut to what a listing line shows (view.maxTextChars).
  _describe(action, brief, opts = {}) {
    return describeAction(action, brief, { max: this._config.view?.maxTextChars, ...opts });
  }

  // Turn a successful Observation into the line the model reads, writing any
  // image or file to the output directory on the way. Heavy payloads (image
  // bytes, file bytes) never go into the text.
  _outcome(action, brief, obs) {
    const detail = obs.detail || {};
    const line = this._describe(action, brief);
    switch (action.verb) {
      case 'answer_dialog': {
        const leaving = detail.dialog === 'beforeunload';
        const button = detail.accepted ? (leaving ? 'Leave' : 'OK') : (leaving ? 'Stay' : 'Cancel');
        return { summary: `answered the dialog: ${button}${detail.text ? `, with ${quote(detail.text)}` : ''}`, extra: {} };
      }
      // A "leave this page?" question stopped the navigation: it goes on, or
      // not, once the question is answered.
      case 'navigate':
      case 'back':
        if (detail.dialog) {
          return { summary: `${action.verb === 'back' ? 'went to go back' : `went to load ${cleanUrl(action.args?.url) || action.args?.url}`}, and the page being left asks first whether to leave it`, extra: {} };
        }
        return { summary: line, extra: {} };
      // The keys all went in, but the field may hold something else: the
      // answer says where (see "Reading back what was typed" in executors/os.js).
      case 'type':
        if (detail.differs) {
          // Enter was asked for and not pressed: what the field holds is not
          // what was to be sent (see type in executors/os.js).
          const held = action.args?.submit === true;
          return {
            summary: `${held ? this._describe(action, brief, { entered: false }) : line}, but the field does not hold it as typed: ${detail.differs}. ` +
              'Something changed or dropped part of it (autocorrect, a format the field imposes, a lost key); read_text shows the whole field' +
              (held ? '. Enter was not pressed' : ''),
            // The step worked, but not as asked: a host carrying out several
            // steps in a row should not go on to the next as if it had.
            extra: { differs: true },
          };
        }
        return { summary: line, extra: {} };
      // Named as the listing names it, cut as the listing cuts it: for a run
      // of text the name IS the text, so the answer held all of it twice (and
      // its first line, which a host may keep when it lets the rest go, held
      // all of it for good).
      case 'read_text': {
        const target = targetLabel(brief, action.ref, this._config.view?.maxTextChars);
        const text = String(detail.text || '');
        if (!text.trim()) return { summary: `${target} has no readable text`, extra: {} };
        return { summary: `text of ${target}:\n${this._clip(text)}`, extra: {} };
      }
      // The downloadable files the page links to, then the image files it uses
      // — which the page listing leaves out (see reduce.js).
      case 'get_files': {
        const addresses = new Map();
        const images = imageFileLines(brief, this._config.view, addresses);
        this._rememberAddresses(addresses);
        const files = detail.summary || line;
        if (!images.length) return { summary: files, extra: {} };
        const total = (brief.visualImages || []).length;
        return {
          summary: `${files}\n\nImage files the page uses (${total}), most prominent first; pass a ref to save_file to save one:\n${images.join('\n')}`,
          extra: {},
        };
      }
      // The model is told the file's name, never its location: an absolute path
      // carries the local user name, and the model may be a remote service. The
      // host gets the full path in `image.path` / `file.path`.
      case 'take_screenshot': {
        const file = writeOutput(this._outputDir, `screenshot.${detail.ext || 'png'}`, Buffer.from(detail.image, 'base64'));
        const shot = this._describe(action, brief, { cropped: !!detail.cropped });
        return {
          // The size lets a model that cannot see the picture notice a crop
          // that came out as a sliver.
          summary: `${shot}${detail.width && detail.height ? ` (${detail.width}×${detail.height})` : ''} and saved it as ${path.basename(file)}`,
          extra: { image: { path: file, mimeType: detail.mimeType, base64: detail.image } },
        };
      }
      case 'capture_burst': {
        const dir = this._burstDir(true);
        for (const name of fs.readdirSync(dir)) {
          if (/^frame-\d+\.(jpg|png)$/.test(name)) fs.unlinkSync(path.join(dir, name));
        }
        const images = detail.frames.map((frame, i) => {
          const file = path.join(dir, `frame-${framePad(i + 1)}.${detail.ext}`);
          fs.writeFileSync(file, Buffer.from(frame.image, 'base64'));
          return { path: file, mimeType: detail.mimeType, base64: frame.image, label: `frame ${i + 1}, at ${(frame.atMs / 1000).toFixed(1)} s` };
        });
        const shot = this._describe(action, brief, { cropped: !!detail.cropped });
        return {
          summary: `${shot}: ${images.length} pictures (${detail.width}×${detail.height}), one every ${detail.intervalMs / 1000} s, numbered 1 to ${images.length} in the ${BURST_DIR} folder, which the next burst replaces. keep_frame saves one in the folder`,
          extra: { images },
        };
      }
      case 'save_file': {
        const file = writeOutput(this._outputDir, detail.filename, detail.bytes);
        const size = detail.size < 1024 ? `${detail.size} bytes` : `${Math.round(detail.size / 1024)} KB`;
        return {
          // `note` is there when what came back is not what the address promised.
          summary: `saved ${path.basename(file)} (${detail.mimeType || detail.ext || 'unknown type'}, ${size})${detail.note ? ` — note: ${detail.note}` : ''}`,
          extra: { file: { path: file, filename: path.basename(file), mimeType: detail.mimeType || null, size: detail.size, sourceUrl: detail.sourceUrl } },
        };
      }
      default:
        return { summary: line, extra: {} };
    }
  }

  // The folder capture_burst writes to, made when `make` is set. A burst
  // empties it, so it must be a folder of its own, not a link to somewhere else.
  _burstDir(make = false) {
    const dir = path.join(this._outputDir, BURST_DIR);
    let stat = null;
    try { stat = fs.lstatSync(dir); } catch { /* not made yet */ }
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink())) throw new Error(`${BURST_DIR} in the output folder is not a plain folder`);
    if (!stat && make) fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  // keep_frame: a picture from the last burst, copied into the output folder,
  // where the next burst does not touch it. Files only; the page is not asked.
  _keepFrame(parsed) {
    const n = parsed.args?.frame;
    if (!Number.isInteger(n) || n < 1) return this._result(parsed, false, 'frame must be the number of a picture from the last capture_burst, such as 3');
    let dir, name;
    try {
      dir = this._burstDir();
      name = fs.existsSync(dir) ? fs.readdirSync(dir).find(f => f === `frame-${framePad(n)}.jpg` || f === `frame-${framePad(n)}.png`) : null;
    } catch (err) { return this._result(parsed, false, withoutLocation(err)); }
    if (!name) return this._result(parsed, false, `there is no frame ${n}: capture_burst takes pictures numbered 1 to 25, and keep_frame works on the last burst`);
    try {
      const bytes = fs.readFileSync(path.join(dir, name));
      const file = writeOutput(this._outputDir, `frame${path.extname(name)}`, bytes);
      return this._result(parsed, true, `kept frame ${n} as ${path.basename(file)}`, {
        file: { path: file, filename: path.basename(file), mimeType: name.endsWith('.png') ? 'image/png' : 'image/jpeg', size: bytes.length, sourceUrl: null },
      });
    } catch (err) { return this._result(parsed, false, `could not keep frame ${n}: ${withoutLocation(err)}`); }
  }

  // read_text exists to get past the listing's per-line shortening, but a node
  // can hold a whole document. Its answer is allowed to be as large as a full
  // page listing can be (view.maxListingLines × view.maxTextChars) and no
  // larger; either setting at 0 means no limit.
  _clip(text) {
    const view = this._config.view || {};
    const max = (view.maxListingLines || 0) * (view.maxTextChars || 0);
    if (!max || text.length <= max) return text;
    return `${text.slice(0, max)}\n… (${text.length - max} more characters not shown)`;
  }

  async _result(parsed, ok, summary, { page = null, image, images, file, differs, openedTab } = {}) {
    const head = `${ok ? 'ok' : 'error'}: ${summary}`;
    const content = page ? `${head}\n\n${page.text}` : head;
    const result = {
      ok,
      name: parsed.name,
      summary: head,
      content,
      message: toolAnswer(parsed.format, parsed.id, content),
      page,
    };
    if (image) result.image = image;
    if (images) result.images = images;
    if (differs) result.differs = true;
    if (file) result.file = file;
    if (ok && openedTab) {
      const id = await openedTab();
      if (id) result.openedTabId = id;
    }
    return result;
  }

  // Bring the browser's window back to the front. Input waits while another
  // app is in front, so a host that sent the person elsewhere (a question in a
  // terminal) calls this when they are done. Best-effort: resolves to false
  // when it could not be done, and input then waits as before.
  async toFront() {
    if (this._closed) return false;
    const { backend } = this._exec;
    try {
      await backend.stepAside?.comeBack();
      return await backend.toFront(this.session);
    } catch { return false; }
  }

  // Why input is being held back right now, or null (see holdState in
  // lib/executors/os.js): the browser is put away for the person, or it waits
  // for them to stop using the Mac or for its window to come to the front.
  holdState() {
    try { return this._exec.backend.holdState?.() ?? null; } catch { return null; }
  }

  // The input driver binary, or null: it also draws the menu bar icon.
  get inputDriverPath() { return this._exec.backend?.binPath ?? null; }

  // The other direction: give the front back to the app the browser took it
  // from when this controller was set up, usually the terminal the host runs
  // in. For a host that needs the person's eyes (a question for them). Only
  // when the browser is still in front: if the person has gone to another app,
  // nothing is moved. Resolves to whether the front was given back. (close()
  // gives the front back whatever is in front.)
  //
  // Either way the browser is the person's from here on, until the host uses it
  // again: they may have to sign in there, so it is not put away when they
  // touch the mouse (executor.stepAsideOnUserInput).
  async stepBack() {
    if (this._closed) return false;
    await this._exec.backend.stepAside?.pause();
    if (!this._cameFrom) return false;
    try { return await this._exec.backend.stepBack(this.session, this._cameFrom); } catch { return false; }
  }

  // Stop the input driver and, when this controller opened it, the CDP session.
  // Waits for a call already in flight; any call made after this throws.
  //
  // First, before anything is shut down, the front goes back to where the work
  // was started from, so its end is never hidden behind the browser or another
  // app: to the app the browser took the front from, or, when that is not
  // known or has quit, to the app this program was started from. Unlike
  // stepBack(), whatever is in front by now. Only when setup ran with
  // raiseChromeOnStart on (when Chrome was already in front, only the app this
  // program was started from is known); a host that manages its own Chrome has
  // both empty.
  //
  // With `keep`, a private window opened with `keepable` stays open, for the
  // person to look at or to go on in.
  async close({ keep = false } = {}) {
    if (this._closed || this._closing) return;
    // From here on no new call is taken: one made while the queue drains and the
    // front is handed back would otherwise run during shutdown.
    this._closing = true;
    // Stop putting the browser away first: a call waiting for it to come back
    // would hold up the close, and the window is restored if it was put away.
    try { await this._exec.backend?.stepAside?.stop(); } catch {}
    await this._queue;
    for (const pid of [this._cameFrom, ...this._callers]) {
      if (!pid) continue;
      try { if (await this._exec.backend.stepBack(this.session, pid, true)) break; } catch {}
    }
    this._closed = true;
    try {
      await this._exec.close();
    } finally {
      if (this._ownsSession && this.session) await this.session.close({ keep });
    }
  }
}

// Open a controller.
//
//   port           Chrome's debugging port (default 9222)
//   preflight      false to skip setup: by default the driver is installed and
//                  checked, input permission is checked, and the project's own
//                  Chrome is launched, brought to the front and its window made
//                  to fill the screen (executor.maximizeChromeOnStart)
//   userDataDir    the folder of the Chrome to work in, and with it what is
//                  signed in there (default: ~/.browser-agent/profile). A folder
//                  that is not there yet is made
//   beside         a window of the host's own that the browser works next to,
//                  instead of filling the screen: { place, pid, busy }, functions
//                  that are asked whenever it matters. place() is where the
//                  browser's window goes, { left, top, width, height } on the
//                  screen in points, or null while there is no such place; pid()
//                  the process of the host's window; busy() whether the person is
//                  in the middle of something there, such as writing. The browser
//                  then only waits while the person uses the Mac, and is not put
//                  away (see lib/step-aside.js)
//   session        an existing Session from connect(), instead of connecting
//   config         overrides merged over browser-agent.config.json + defaults
//   outputDir      where screenshots and downloads go (default config.output.dir)
//   pageInResults  false to leave the page listing out of tool results; the
//                  host then calls observe() itself
//   privateWindow  true to work in a window of its own instead of a tab that is
//                  already open: a separate browser context (an incognito
//                  window, in effect) with none of the sign-ins, cookies or
//                  history of the other windows. The model sees and follows
//                  only that window's tabs, and the window is removed by
//                  close() (or by Chrome, if this program ends without it).
//   keepable       a private window that close({ keep: true }) can leave open. It
//                  stays until that Chrome quits, also if this program is cut off
//   ownTab         true to work in a new tab of the ordinary windows, closed by
//                  close(), instead of the tab used most recently.
async function openBrowser(opts = {}) {
  const config = deepMerge(loadConfig(), dropMistyped(structuredClone(opts.config || {})));
  // Settings that cannot be used are refused here, before anything is started:
  // found later (when the executor is made), the error came after Chrome had
  // been raised and a session opened, and left both behind.
  assertDriverOnly(config.executor);
  let session = opts.session || null;
  let cameFrom = null;   // the app Chrome took the front from, when setup raised it
  let callers = [];      // the processes this program was started from
  let giveBack = null;   // gives the front back, should opening fail after setup raised Chrome
  for (const own of ['privateWindow', 'ownTab']) {
    if (opts[own] && session) throw new Error(`${own} opens a session of its own, so it cannot be used with a session that is passed in`);
  }
  if (!session) {
    let port = opts.port || 9222;
    const placeNow = () => opts.beside?.place?.() || null;
    if (opts.preflight !== false) {
      // Required lazily: preflight is interactive setup code a host that
      // manages its own Chrome never needs to load.
      const { preflight } = require('./preflight');
      ({ port, cameFrom, callers, giveBack } = await preflight({ config, port, userDataDir: opts.userDataDir, place: placeNow(), noWindow: opts.privateWindow === true && Boolean(opts.userDataDir) }));
    }
    try {
      session = await connect({ port, url: opts.url, privateWindow: opts.privateWindow === true, keepable: opts.keepable === true, ownTab: opts.ownTab === true });
      // Setting up the project's own Chrome includes giving it the screen to work
      // in: all of it, or the place beside the host's window. All of it not for a
      // host that manages its own Chrome (preflight:false). Done before the wait
      // below, so the page is read at its new size. (The place is asked for anew:
      // the host's window may have come out wider than it wanted to be.)
      const place = placeNow();
      if (place) await session.placeWindow(place);
      else if (opts.preflight !== false && config.executor?.maximizeChromeOnStart !== false) {
        if (await session.maximizeWindow()) process.stderr.write('[preflight] made the browser-agent Chrome window fill the screen.\n');
      }
    } catch (err) {
      if (session) { try { await session.close(); } catch {} }
      await giveBack?.();
      throw err;
    }
  }
  // One rule about local addresses for the whole controller: the tools that take
  // an address, and the check on where the browser ended up.
  const addresses = createAddressPolicy({ allowLocal: config.page?.allowLocalAddresses === true });
  // The screenshot settings ride along so that an override passed to
  // openBrowser() reaches the capture, not only the file config.
  // After an action, the page is waited for on its own signals unless
  // page.waitForChange is off (lib/watch.js).
  const exec = createExecutor(
    { ...(config.executor || {}), screenshot: config.screenshot, addresses, uploadDir: config.upload?.dir ?? null },
    { waitForPage: config.page?.waitForChange !== false },
  );
  try {
    await exec.init();
    // The tab may still be loading: wait until it has loaded and come to rest,
    // as after any action, so the first observation isn't of a half-built page.
    // This also starts watching the tab, so a dialog it opens later is known.
    // Best-effort, and only for a session that can be watched.
    if (typeof session.untilLoaded === 'function') {
      try { await session.untilLoaded(); } catch {}
    }
    // From here on, the person's input puts the browser away when that is on.
    exec.backend.startStepAside?.(session, opts.beside);
  } catch (err) {
    try { await exec.close(); } catch {}
    if (!opts.session) { try { await session.close(); } catch {} }
    await giveBack?.();
    throw err;
  }
  return new Browser({
    session,
    exec,
    config,
    outputDir: opts.outputDir,
    pageInResults: opts.pageInResults,
    addresses,
    cameFrom,
    callers,
    ownsSession: !opts.session,
  });
}

module.exports = { openBrowser, Browser, RefSpace, documentStillOpen };
