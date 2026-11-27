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
// node in that listing. Three rules keep a ref from being applied to a listing
// it did not come from:
//
//   1. Refs are unique for the life of the controller (see RefSpace). A ref from
//      an older listing is simply absent from the current one, so a call that
//      was written against the older listing is refused.
//   2. If the page was acted on and NOT read again (pageInResults off), every
//      ref-taking action is refused until it is read. Ref-less actions (press,
//      scroll, navigate, back, wait) and ref-less reads still run, so "type
//      into the field, then press Enter" works as two calls against one listing.
//   3. A ref is refused until this controller has shown a listing to the host.
//
// Calls run one at a time, in the order they were made: there is one mouse and
// one keyboard, so two calls in flight at once would interleave their input.
//
// What these rules do NOT cover: the page changing by itself between the read
// and the action (a redirect, a late navigation). The executor resolves a ref
// against the live page at click time; see clickablePoint in executors/page.js.
//
// With pageInResults on (the default) the result of each page-changing action
// already carries the fresh listing, so a model never has to ask for it.
//
// Local addresses. Unless page.allowLocalAddresses is on, navigate and save_file
// refuse addresses on this computer and its network (lib/address.js). A page can
// still be reached another way — a link, a redirect — so the controller checks
// where it ended up: a page at a local address is not shown to the model, and
// its refs cannot be used.

const path = require('path');

const ACTIONS = require('./actions');
const { connect } = require('./connect');
const { loadConfig, deepMerge, dropMistyped } = require('./config');
const { createExecutor } = require('./execute');
const { validate } = require('./validate');
const { toolDefinitions, parseToolCall, toAction, toolAnswer } = require('./tools');
const { readPage, renderPage } = require('./observe');
const { writeOutput } = require('./output');
const { waitUntilLoaded } = require('./executors/page');
const { cleanUrl } = require('./url');
const { createAddressPolicy } = require('./address');

const REF_PARTS = /^@([etrv])(\d+)$/;
const NODE_LISTS = ['elements', 'text', 'regions', 'visualImages'];

// Refs that are unique for the whole session.
//
// The extractor numbers refs from 1 in every snapshot, so "@e7" in one listing
// and "@e7" in the next can be different elements. A model may also send
// several tool calls at once, all written against the listing it last saw; if
// the first one changes the page, the rest must not land on whatever now
// happens to carry the same number. So each snapshot that differs from the
// current one is given ref numbers that have never been issued before in this
// session. A snapshot identical to the current one keeps its refs, so an
// unchanged page reads the same every time.
class RefSpace {
  constructor() {
    this._issued = { e: 0, t: 0, r: 0, v: 0 };   // highest number handed out so far, per ref type
    this._hash = null;                           // hash of the snapshot the current offsets belong to
    this._offsets = { e: 0, t: 0, r: 0, v: 0 };
    this._done = new WeakSet();                  // snapshots already renumbered
  }

  // Renumber a snapshot's refs in place and rebuild its lookup table.
  apply(brief) {
    // A session that hands back the same object twice (a cache) must not have
    // its refs shifted a second time.
    if (this._done.has(brief)) return brief;
    this._done.add(brief);

    const isNew = brief.briefHash == null || brief.briefHash !== this._hash;
    if (isNew) {
      this._offsets = { ...this._issued };
      this._hash = brief.briefHash ?? null;
    }
    const offsets = this._offsets;
    const shift = (ref) => {
      const m = REF_PARTS.exec(String(ref));
      if (!m) return ref;
      const n = Number(m[2]) + offsets[m[1]];
      // Always, not only for a new snapshot: the counter must never be lower
      // than a number that has been handed out.
      if (n > this._issued[m[1]]) this._issued[m[1]] = n;
      return `@${m[1]}${n}`;
    };
    for (const list of NODE_LISTS) {
      for (const node of brief[list] || []) {
        if (node && node.ref) node.ref = shift(node.ref);
      }
    }
    const lookup = {};
    for (const [ref, target] of Object.entries(brief.lookup || {})) lookup[shift(ref)] = target;
    brief.lookup = lookup;
    return brief;
  }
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
// one (so the answer reads `clicked "Sign in"`), otherwise the ref.
function targetLabel(brief, ref) {
  if (!ref) return '';
  const node = refNode(brief, ref);
  const name = node && (node.name || node.alt || node.title);
  return name && String(name).trim() ? quote(name) : ref;
}

// One line saying what was attempted, in the past tense. `cropped` is whether a
// screenshot was actually cut down to its ref (a ref with no box gets the whole
// viewport, and the answer must say so).
function describeAction(action, brief, { cropped = true } = {}) {
  const target = targetLabel(brief, action.ref);
  const args = action.args || {};
  switch (action.verb) {
    case 'click':    return `clicked ${target}`;
    case 'type':     return `typed ${quote(args.text)} into ${target}${args.submit ? ' and pressed Enter' : ''}`;
    case 'press':    return `pressed ${args.key}`;
    case 'scroll':   return `scrolled ${String(args.direction).toLowerCase()}`;
    case 'navigate': return `loaded ${cleanUrl(args.url) || args.url}`;
    case 'back':     return 'went back';
    case 'wait':     return `waited ${args.ms} ms`;
    case 'read_text': return `read ${target}`;
    case 'take_screenshot': return `took a screenshot of ${action.ref && cropped ? target : 'the visible page'}`;
    case 'get_files': return 'listed the files on the page';
    case 'save_file': return `saved ${action.ref ? target : (cleanUrl(args.url) || args.url)}`;
    default:         return `${action.verb}${action.ref ? ' ' + action.ref : ''}`;
  }
}

class Browser {
  constructor({ session, exec, config, outputDir, pageInResults, addresses, ownsSession = false }) {
    this.session = session;          // the CDP session, for hosts that need direct access
    this._exec = exec;
    this._config = config;
    this._addresses = addresses || createAddressPolicy({ allowLocal: config.page?.allowLocalAddresses === true });
    this._ownsSession = ownsSession;
    this._outputDir = path.resolve(outputDir || config.output?.dir || 'output');
    this._pageInResults = pageInResults ?? config.page?.inResults ?? true;
    this._refs = new RefSpace();
    this._brief = null;              // the snapshot refs are checked against
    this._stale = true;              // the page may have changed since _brief was read
    this._shown = false;             // a listing from _brief has been handed to the host
    this._choicesOpen = false;       // a dropdown's list of choices was opened by the last click (see _call)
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
    if (this._closed) return Promise.reject(new Error('this browser controller is closed'));
    const run = this._queue.then(fn);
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

  // Read the page now. Returns { url, title, viewport, listing, briefHash, text };
  // `text` is ready to hand to a model. Renews the refs.
  observe() {
    return this._enqueue(() => this._observe());
  }

  async _observe() {
    const { brief } = await readPage(this.session, this._config.page, null);
    return this._adopt(brief, true);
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
    return renderPage(brief, this._config.view);
  }

  // Carry out one OpenAI tool call (Chat Completions or Responses shape).
  //
  // Returns { ok, name, summary, content, message, page, image?, file? }:
  //   message   the answer to send back to the model, in the call's own format
  //   content   the text inside it: "ok: …" or "error: …", then the fresh page
  //             listing when one is included
  //   summary   that first line alone — what to keep once a newer page listing
  //             has made this one redundant
  //   page      the fresh observation, when one was taken
  //   image     { path, mimeType, base64 } for take_screenshot
  //   file      { path, filename, mimeType, size, sourceUrl } for save_file
  //
  // A problem the model can fix (bad ref, covered target, unknown tool), a page
  // that cannot be read, or a file that cannot be saved is an `ok: false`
  // result, never a throw, so every tool call gets an answer. Two things are
  // thrown, and the host should stop on either: a fatal driver error — for
  // example Chrome staying out of the foreground — and a call on a closed
  // controller.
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

    if (parsed.name === 'read_page') {
      try {
        return this._result(parsed, true, 'read the page', { page: await this._observe() });
      } catch (err) {
        return this._result(parsed, false, `could not read the page: ${err?.message || err}`);
      }
    }

    const action = toAction(parsed.name, parsed.args);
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
    // against, without counting it as shown.
    if (!this._brief) {
      try {
        const { brief } = await readPage(this.session, this._config.page, null);
        await this._adopt(brief, false);
      } catch (err) {
        return this._result(parsed, false, `could not read the page: ${err?.message || err}`);
      }
    }

    const brief = this._brief;
    const { errors } = validate([action], brief.lookup || {}, ACTIONS);
    if (errors.length) return this._result(parsed, false, errors[0].error);

    const changesPage = spec.changesPage !== false;
    const before = {
      hash: brief.briefHash,
      url: brief.url,
      scrollX: brief.viewport?.scrollX,
      scrollY: brief.viewport?.scrollY,
    };
    // Set before the input goes out, not after: if the driver fails fatally
    // part-way (and throws from here), the page may already have been touched.
    if (changesPage) this._stale = true;
    // A fatal driver error propagates from here; see the note above call().
    const [obs] = await this._exec.execute([action], this.session, brief);

    const ok = obs.status === 'ok';

    // A dropdown. Clicking a closed one opens its choices in a menu the browser
    // draws itself: nothing on the page changes until one is chosen, so there is
    // nothing to wait for and nothing new to read — the model is told how to
    // choose instead. While that menu is open, arrow keys only move through it.
    const opensChoices = ok && action.verb === 'click' && Array.isArray(refNode(brief, action.ref)?.options);
    const movesInChoices = ok && this._choicesOpen && action.verb === 'press' && /^Arrow(Up|Down)$|^Home$|^End$/.test(String(action.args?.key));
    if (changesPage) this._choicesOpen = opensChoices || movesInChoices;
    let summary;
    let extra = {};
    if (ok) {
      try {
        ({ summary, extra } = this._outcome(action, brief, obs));
      } catch (err) {
        // The action ran but its result could not be kept (a full or
        // unwritable output directory). That is an answer, not a crash.
        return this._result(parsed, false, `${describeAction(action, brief)}, but the file could not be saved: ${err?.message || err}`);
      }
    } else {
      summary = `${describeAction(action, brief)} — failed: ${obs.error}`;
    }

    if (opensChoices) {
      summary += ' — its choices are open: press ArrowDown or ArrowUp to move through them, then Enter to choose (Escape leaves it as it is)';
    } else if (movesInChoices) {
      summary += ' (moving through the open choices; press Enter to choose)';
    }

    if (changesPage && this._pageInResults) {
      // After a successful action, hold on until the page reflects it. After a
      // failed one there is nothing to wait for, but the view may still have
      // moved (a click scrolls its target into view first), so read it anyway.
      const waitFor = ok && spec.awaitChange !== false && !opensChoices && !movesInChoices ? before : null;
      let read;
      try {
        read = await readPage(this.session, this._config.page, waitFor);
      } catch (err) {
        // The input went out, so the call still gets its answer; the refs stay
        // expired until a read succeeds.
        return this._result(parsed, ok, `${summary} — but the page could not be read afterwards: ${err?.message || err}`, extra);
      }
      const page = await this._adopt(read.brief, true);
      if (waitFor && !read.changed) summary += ' — the page did not change';
      return this._result(parsed, ok, summary, { page, ...extra });
    }
    return this._result(parsed, ok, summary, extra);
  }

  // Turn a successful Observation into the line the model reads, writing any
  // image or file to the output directory on the way. Heavy payloads (image
  // bytes, file bytes) never go into the text.
  _outcome(action, brief, obs) {
    const detail = obs.detail || {};
    const line = describeAction(action, brief);
    switch (action.verb) {
      case 'read_text': {
        const target = targetLabel(brief, action.ref);
        const text = String(detail.text || '');
        if (!text.trim()) return { summary: `${target} has no readable text`, extra: {} };
        return { summary: `text of ${target}:\n${this._clip(text)}`, extra: {} };
      }
      case 'get_files':
        return { summary: detail.summary || line, extra: {} };
      // The model is told the file's name, never its location: an absolute path
      // carries the local user name, and the model may be a remote service. The
      // host gets the full path in `image.path` / `file.path`.
      case 'take_screenshot': {
        const file = writeOutput(this._outputDir, `screenshot.${detail.ext || 'png'}`, Buffer.from(detail.image, 'base64'));
        const shot = describeAction(action, brief, { cropped: !!detail.cropped });
        return {
          summary: `${shot} and saved it as ${path.basename(file)}`,
          extra: { image: { path: file, mimeType: detail.mimeType, base64: detail.image } },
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

  _result(parsed, ok, summary, { page = null, image, file } = {}) {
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
    if (file) result.file = file;
    return result;
  }

  // Stop the input driver and, when this controller opened it, the CDP session.
  // Waits for a call already in flight; any call made after this throws.
  async close() {
    if (this._closed) return;
    this._closed = true;
    await this._queue;
    try {
      await this._exec.close();
    } finally {
      if (this._ownsSession && this.session) await this.session.close();
    }
  }
}

// Open a controller.
//
//   port           Chrome's debugging port (default 9222)
//   preflight      false to skip setup: by default the driver is installed and
//                  checked, input permission is checked, and the project's own
//                  Chrome is launched and brought to the front
//   session        an existing Session from connect(), instead of connecting
//   config         overrides merged over browser-agent.config.json + defaults
//   outputDir      where screenshots and downloads go (default config.output.dir)
//   pageInResults  false to leave the page listing out of tool results; the
//                  host then calls observe() itself
async function openBrowser(opts = {}) {
  const config = deepMerge(loadConfig(), dropMistyped(structuredClone(opts.config || {})));
  let session = opts.session || null;
  if (!session) {
    let port = opts.port || 9222;
    if (opts.preflight !== false) {
      // Required lazily: preflight is interactive setup code a host that
      // manages its own Chrome never needs to load.
      const { preflight } = require('./preflight');
      port = await preflight({ config, port });
    }
    session = await connect({ port, url: opts.url });
  }
  // One rule about local addresses for the whole controller: the tools that take
  // an address, and the check on where the browser ended up.
  const addresses = createAddressPolicy({ allowLocal: config.page?.allowLocalAddresses === true });
  // The screenshot settings ride along so that an override passed to
  // openBrowser() reaches the capture, not only the file config.
  const exec = createExecutor({ ...(config.executor || {}), screenshot: config.screenshot, addresses }, config.settle || {});
  try {
    await exec.init();
    // The tab may still be loading; give it the same bounded wait a navigation
    // gets, so the first observation isn't of a half-built page. Best-effort.
    try { await waitUntilLoaded(session.client); } catch {}
  } catch (err) {
    try { await exec.close(); } catch {}
    if (!opts.session) { try { await session.close(); } catch {} }
    throw err;
  }
  return new Browser({
    session,
    exec,
    config,
    outputDir: opts.outputDir,
    pageInResults: opts.pageInResults,
    addresses,
    ownsSession: !opts.session,
  });
}

module.exports = { openBrowser, Browser, RefSpace, describeAction };
