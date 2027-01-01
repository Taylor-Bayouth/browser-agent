'use strict';

// The runner: give the browser a goal.
//
//   const { run } = require('browser-agent/runner');
//   const result = await run('Find the five newest posts on …', { model, apiKey });
//
// It is one loop and one folder. The model works the browser with the library's
// own tools, and everything a run produces ends up as files in the run's
// folder: findings in a markdown file, rows of data in a CSV, downloads and
// screenshots. What the goal produces is the model's choice of file, and there is
// no tool for reports. Only when a list was named to collect into (`into`) are there
// two for its records: save_records and read_records.
//
// The runner adds a few tools to the browser's: write_file, append_file,
// read_file and list_files for that folder, set_finish_line (the model says
// what "finished" will mean before it starts), ask_user, new_password (a
// password the model never sees, for an account it creates), add_note (for runs
// that share notes) and done. It ends the conversation before every model call
// with a short status of its own (see statusText). It does not plan, reflect,
// detect loops or write reports: a run ends when the model calls done, a limit
// is reached, or something breaks.
//
// This file is the loop. What the loop goes through has files of its own:
//   prompt.js         what the model is told, and the tools it is given
//   collecting.js     saving records in one of the user's lists (lists.js)
//   emails.js         whether an email address stood on a page: no other is saved
//   conversation.js   the messages, and which of them are still shown whole
//   files.js          the run's folder, and the model's file tools
//   log.js            the run's log, written and read back
//   standins.js       the texts and passwords the model does not write out
//   canary.js         the secret that shows when a page has taken the model over
//   turns.js          one run at a time, because there is one mouse
//   profiles.js       whose sign-ins it works with
//   model.js          the connection to the model
//
// This folder is the only code in the repo that talks to a model. The library
// (../lib) stays browser control and nothing else, and never loads this.

const fs = require('fs');
const path = require('path');
const ACTIONS = require('../lib/actions');
const { withoutLocation } = require('../lib/output');
const { cleanUrl } = require('../lib/url');
const { StatusIcon, iconStatus } = require('../lib/status-icon');
const { isNote } = require('../lib/faces');
const { clean, oneLine, squash, plural, dollars } = require('./words');
const { SHORTENED_MARK, runsFolder, isJob, newRunDir, filesIn, folderCount, fileTools, readNotes, addNote } = require('./files');
const { VERSION, openLog, readBack, readRun, FINISH, CHANGED, TOLD, FILLED, SAID, LISTED } = require('./log');
const { SYSTEM, toolsFor, keysFor, openingText, ruleOf } = require('./prompt');
const { openCollecting } = require('./collecting');
const { NO_GUESS, createSeen, onlyKnown } = require('./emails');
const { createConversation } = require('./conversation');
const { createStandIns } = require('./standins');
const { createCanary } = require('./canary');
const { takeTurn } = require('./turns');
const { chromeFolder, clearGuest } = require('./profiles');
const { openaiComplete, describeModel, toResponsesItems, argsOf, completeBeforeDeadline, modelSettings } = require('./model');

const DEFAULTS = { maxTurns: 1000, minutes: 120, contextShare: 0.5, proofSeconds: 5 };
const FINISH_LIMIT = 600;          // characters of a finish line, and of the reason for changing one
const KEEP_WRITTEN = 300;          // characters of written text kept in the conversation
const WRITTEN_SHOWN = 3;           // files written in this run whose line counts the status gives
const ROOM_WARNING = 0.8;          // the status warns once this much of the room is used (see "Room" in run())

// What may come before the finish line is set: asking the user, and looking at
// what an earlier run left. Everything else waits for it.
const BEFORE_THE_FINISH_LINE = new Set(['set_finish_line', 'ask_user', 'read_file', 'list_files', 'read_records']);
const NO_FINISH_LINE = 'error: not carried out, because no finish line is set yet. Call set_finish_line first: say what will be true when the goal is finished (how many of what, from where, saved in which form). Then go on.';
// The browser tools whose answer is text read from the page: shown whole only
// while the browser is still at that page's address.
const PAGE_READS = new Set(['read_text', 'get_files']);
// What the canary is not looked for in: a question to the user and the final
// summary go to the user, not out of the computer.
const TO_THE_USER = new Set(['ask_user', 'done']);

// Whether a step can change something on a site (send, save, buy), and does
// not only read or move about. A tool nobody has marked counts as one that can.
const canChange = (name) => ACTIONS[name]?.changesPage !== false && ACTIONS[name]?.acts !== false;

// What a person sees on a page: its title, its text, the dialog it shows. What
// stands in a field is left out, since the run may have typed that itself.
const FIELD_VALUE = / = "(?:\\"|[^"\n])*"/g;
const seenOn = (page) => squash([page.title, page.dialog?.message, (page.listing ?? page.text ?? '').replace(FIELD_VALUE, '')].join('\n'));
// Words the model has copied from a line of the listing, without the line's ref and quotes.
const quoted = (words) => oneLine(words).replace(/^\[@\w+\]\s*/, '').replace(/^"(.*)"$/, '$1');

// Where the run has been, for the status. An address counts each time the run
// arrives at it, however long it stays. A spot on a page (its scroll position)
// counts each time the run comes back to it: scrolling up and down between two
// places shows here, where the address alone does not change.
function createTrail() {
  const been = new Map();          // address, or "address|x,y" → times
  const count = (place) => been.set(place, (been.get(place) || 0) + 1);
  let spot = null;
  let unchanged = 0;               // actions in a row that left the page as it was
  return {
    here: null,                    // the address the browser is at
    page: null,                    // the newest page seen
    // A page the browser shows now; `acted` when an action that worked led to it.
    add(page, acted) {
      if (!page) return;
      const [x, y] = [page.viewport?.scrollX || 0, page.viewport?.scrollY || 0];
      const url = cleanUrl(page.url);
      const place = `${url}|${Math.round(x)},${Math.round(y)}`;
      if (url) {
        if (url !== this.here) { count(url); if (!been.has(place)) count(place); } else if (place !== spot) count(place);
        this.here = url;
        spot = place;
      }
      // The library's own test for "did not change": the same text, the same
      // place, and (when the controller looked) the same picture.
      const last = this.page;
      const same = last?.briefHash != null && page.briefHash === last.briefHash && page.viewport?.scrollX === last.viewport?.scrollX
        && page.viewport?.scrollY === last.viewport?.scrollY && page.pictureChanged !== true;
      if (acted) unchanged = same ? unchanged + 1 : 0;
      this.page = page;
    },
    words() {
      return [
        this.here && `At ${this.here} (${been.get(this.here) > 1 ? `visit ${been.get(this.here)}` : 'first visit'}).`,
        been.get(spot) > 1 && `The run has been at this same spot on the page ${been.get(spot)} times.`,
        unchanged && `${unchanged === 1 ? 'The last action on the page' : `The last ${unchanged} actions on the page`} left it as it was.`,
      ].filter(Boolean).join(' ');
    },
  };
}

// Work toward `goal` until the model calls done, a limit is reached, or
// something breaks. Never throws once the run has started: the outcome is in
// the result's `status`.
//
//   dir        the run's folder (default: a new one under runsDir). Give a folder
//              an earlier run used and the model continues from its files
//   runsDir    where new run folders go (default: BROWSER_AGENT_RUNS_DIR, or runs/)
//   model, apiKey, baseURL   for the default model connection
//   api        'chat' (default) or 'responses': which OpenAI API that server speaks
//   temperature, effort   for the default model connection, each sent only when
//              given: how much the model's replies vary (0 to 2), and how hard
//              it thinks before each one (what the model accepts, e.g. 'low')
//   contextLimit   the model's context window, in tokens. With it, the run
//              stops cleanly before the conversation passes contextShare of it
//              (default 0.5), and the status warns from 80% of that on. Without
//              it there is no such stop: a conversation that grows past what
//              the model takes ends the run with the provider's error
//   complete   your own model connection: async ({ messages, tools, signal }) →
//              { message, usage? }, with message in Chat Completions shape
//   signedIn   work with what is signed in in the agent's Chrome: the default.
//              false is the guest browser: a Chrome of its own, with a private
//              window that nothing is signed in in. On success what the run opened
//              is closed, the private window or the tabs attributed to its clicks
//              and keystrokes, unless done says leave_open
//   profile    the name of a profile to work in instead, one of those that are made
//              on the start page (see ./profiles.js). Not for the guest browser
//   beside     a window of the caller's own that the browser works next to, instead
//              of filling the screen (see openBrowser in ../lib/browser.js)
//   ask        async (question) → answer, for ask_user. Without it the model is
//              told nobody is there, and to leave what needs approval undone
//   images     also show the model the screenshots it takes
//   verbose    keep all that the model was shown and what it replied in verbose.log in the folder
//              (on, unless BROWSER_AGENT_VERBOSE is 0)
//   statusIcon false to leave out the menu bar icon (on by default): it shows
//              that the run is going and what it is doing, and its Stop ends
//              the run like the signal does. Drawn by the input driver; a
//              driver built before it existed shows none
//   executor   input settings for the browser the run opens (pauseOnUserInput,
//              userIdleMs, frontmostTimeoutMs, …: see ExecutorOptions). Not
//              used when the caller passes its own browser
//   canary     false to leave out the canary secret (on by default): see
//              ./canary.js. A run that trips it stops with tripwire: 'canary'
//   autoApprove   the model is told not to ask before spending, sending,
//              posting or anything that cannot be undone (off by default)
//   readOnly   the model is told to look things up and change nothing on any
//              site. An instruction, not a lock (off by default)
//   ownTab     work in a new tab, closed when the run ends, instead of the tab
//              used last: nothing an earlier run left open is in the way
//   values     { name: text }: texts the run works with. The model is shown them
//              as information, those that the goal names first, and {{name}} in what
//              it types or in an address it loads is replaced with the text itself
//   fill       [name, …]: what the run hands back. done then asks for a text for
//              each, and the result has them in `filled`. An email address in them has
//              to be one that a page showed: see ./emails.js
//   into       the list that what it finds goes into, by its name or its id (see
//              ./lists.js). The model then saves records by their fields, and the
//              result says in `saved` how many. `fields` are those to make the list
//              with when there is none of that name, `required` those of them that a
//              record has to have a text for, or it does not count, and with `extras` a
//              record can also hold what the fields have no place for. An email address
//              is saved only when a page showed it
//   proof      a text that a page shows only once the goal is met, such as
//              "Message sent" (it may hold {{name}}). The run counts as a success
//              only if the runner saw it come up after the run did something.
//              Without it a model that changed something quotes the words that show
//              it, and the runner checks that it saw those. done waits up to
//              proofSeconds for either (default 5)
//   notes      a file of notes that runs share: the model is given what it holds,
//              and can add a line for the runs after it
//   onAct      () => void, once, before the first step that can change something
//              on a site: for a caller that must have that on record first. If it
//              throws, the step is not carried out and the run ends
//   finishedWhen   what will be true when the goal is finished, if the caller
//              already knows. Without it the model says so itself before it
//              starts (set_finish_line); either way it is in the result
//   maxTurns, minutes   limits (default 1000 turns, 120 minutes). The minutes
//              are working time: waiting for the user's answer is not counted
//   signal     an AbortSignal that stops the run
//   now        () => milliseconds, the clock the minutes are counted on
//              (default Date.now)
//   log        (line) => void, for progress (default: standard error)
//   hear       () => string[], asked before every model call: what the user
//              has said to the run since it was last asked. Each note reaches
//              the model as the user's words, and is kept in the log, so a run
//              that continues this folder is told it again
//   onStart    ({ goal, instructions, opening }) => void, once: what the model
//              was given (the canary hidden)
//   onStep     ({ turn, finishLine, said, steps: [{ tool, memo, what }] }) =>
//              void, each turn: the model's notes (its scratchpad)
//   onBrowser  (browser) => void, once, when the run has opened its browser:
//              for a host that shows why input is being held (holdState())
//              or brings the window back to the front (toFront()). Not called
//              for a browser the caller passed in
//   browser    a controller that is already open; the caller closes it
//
// Returns { status: 'done' | 'stopped' | 'failed', success, summary, tripwire, finishLine,
// finishLines, dir, files, turns, tokens: { in, out, cached }, cost, filled, filledFrom,
// saved, proof, stopChosen, leftOpen }. `cached` and `cost` (dollars, or null) are what the
// model's server reported, if it did. `filled` has the texts asked for with
// fill, or null when nothing was, and `filledFrom` the page that showed the email address
// in them, if there is one. `saved` is { list, name, added, updated } of a run that
// collected into a list, or null. If there are any, it also has how many of its records are
// `incomplete`, and in `unseen` the email addresses that were left out because no page showed
// them, where nothing was found in their place. `proof` has the words that came up on a page and show
// that it worked, as the runner saw them: '' when it changed something and none did,
// null when there was nothing to show. `stopChosen` says that the user stopped the run,
// and `leftOpen` that a page was left open for the user.
async function run(goal, opts = {}) {
  if (typeof goal !== 'string' || !goal.trim()) throw new Error('run() needs a goal');
  const maxTurns = opts.maxTurns ?? DEFAULTS.maxTurns;
  const minutes = opts.minutes ?? DEFAULTS.minutes;
  const standIns = createStandIns(opts.values, opts.keychain);
  standIns.withValues(goal);         // a goal that names a text there is not is refused here
  const asked = standIns.withValues(opts.proof).trim();   // the proof the caller wants to see
  const wanted = keysFor(opts.fill); // what done has to hand back: key → name
  const complete = opts.complete || openaiComplete(opts);
  const folder = opts.browser ? null : chromeFolder(opts);   // (a profile there is not is refused here)
  const guest = !opts.browser && opts.signedIn === false;
  let onSave = () => {};
  let hereNow = () => null;
  const seen = createSeen();         // the text of the pages: an email address has to stand there (see ./emails.js)
  const list = opts.into ? openCollecting(opts, opts.runsDir || runsFolder(), { here: () => hereNow(), onSave: (saved) => onSave(saved), seen }) : null;
  // Stop from the caller (opts.signal) or from the menu bar icon.
  const stopper = new AbortController();
  const signal = opts.signal ? AbortSignal.any([opts.signal, stopper.signal]) : stopper.signal;

  const dir = path.resolve(opts.dir || newRunDir(goal, opts.runsDir || runsFolder()));
  if (isJob(dir)) throw new Error(`${dir} is the folder of a job, not of a run: carry on with it as a job (--job ${path.basename(dir)}), or give the run another folder`);
  fs.mkdirSync(dir, { recursive: true });
  const earlier = filesIn(dir);
  const before = readBack(dir);
  seen.add([goal, ...standIns.values.map(({ text }) => text), ...before.told].join('\n'));   // (one that the user gives it counts too)
  const { log, say, mark, ...logbook } = openLog(dir, opts.log, opts.verbose ?? process.env.BROWSER_AGENT_VERBOSE !== '0');

  const now = opts.now || Date.now;
  const started = now();
  // The minutes limit is on the run's own working time. Waiting for the user to
  // answer a question does not count: an answer that came after the limit had
  // passed used to end the run before it could be used.
  let waited = 0;
  const worked = () => now() - started - waited;
  const remainingMs = () => minutes * 60000 - worked();
  const timeLimit = new Error(`reached the limit of ${plural(minutes, 'minute')}; what was saved so far is in the folder`);
  const checkStop = () => {
    signal.throwIfAborted();
    if (remainingMs() <= 0) throw timeLimit;
  };
  // What the run used, as the model's server counted it. `cached` is the part
  // of `in` the server had in its cache (billed at a fraction of the price);
  // it and `cost` are added up only when the server reports them, and the cost
  // stays null until one does. Nothing here is worked out from a price list.
  const tokens = { in: 0, out: 0, cached: 0 };
  let cost = null;
  // Room. The conversation only grows (by a few hundred tokens a step), so it
  // is the size of the last request, as the provider counted it, that is held
  // against what the run may use: contextShare of the model's window. Nothing
  // is dropped from the conversation to make room; the run stops instead, with
  // what it saved in the folder, and can be continued from there.
  const share = opts.contextShare ?? DEFAULTS.contextShare;
  const room = opts.contextLimit > 0 ? Math.floor(opts.contextLimit * share) : null;
  let used = 0;                      // tokens in the last request
  let turn = 0;
  // What "finished" means for this goal, in the model's words (or the
  // caller's): set before the work starts, written in the log, and handed back
  // with the result so it can be held against what is in the folder. It can be
  // changed, but only with a reason, and every version is kept, so a line that
  // moved stays in sight. A folder that is continued brings the versions its
  // log holds, unless the caller gives one.
  const short = (text) => oneLine(text).slice(0, FINISH_LIMIT);
  const finishLines = short(opts.finishedWhen) ? [{ line: short(opts.finishedWhen), why: null }] : before.finishLines;   // oldest first
  const finishLine = () => finishLines.at(-1)?.line ?? null;   // the one that counts

  let tripwire = null;               // what stopped the run (see ./canary.js), or null
  let filled = null;                 // what was handed back (opts.fill),
  let filledFrom = null;             // and the page that showed the email address in it, if it has one
  let proof = null;                  // the words that came up on a page and show that it worked
  let stays = true;                  // what the run opened is left there for the user, unless it ended well
  const finish = (status, summary, success = false, leftOpen = false) => {
    stays = !success || leftOpen;
    const result = { status, success, summary, tripwire, finishLine: finishLine(), finishLines: finishLines.map(version => ({ ...version })), dir, files: filesIn(dir), turns: turn, tokens, cost, filled, filledFrom, saved: list?.saved() ?? null, proof, stopChosen: signal.aborted, leftOpen };
    logbook.end(result);
    return result;
  };
  const canary = opts.canary === false ? null : createCanary();
  const hideCanary = canary ? canary.hide : String;

  logbook.start(started, goal);
  logbook.record(`with: ${VERSION} · ${opts.complete ? 'a model of the caller\'s own' : describeModel(opts)}`);
  if (room) log(`context: stops at ${room} tokens (${Math.round(share * 100)}% of ${opts.contextLimit})`);
  if (opts.autoApprove) log('auto-approve: on (no asking before posting, sending or buying)');
  if (finishLine()) { mark(FINISH, finishLine()); say(`${FINISH}${finishLine()}`); }
  if (list) mark(LISTED, JSON.stringify(list.saved()));
  let browser = opts.browser;
  let endTurn = null;
  let icon = null;
  let iconTimer = null;
  let showIcon = () => {};
  let asking = false;
  // The newest step, for the icon's face (see faceOfStep in lib/faces.js).
  let step = null;
  try {
    checkStop();
    if (!browser) {
      // (Waiting for another run to end is not this one's working time.)
      const came = now();
      try { endTurn = await takeTurn({ signal, log }); } finally { waited += now() - came; }
      if (guest) await clearGuest();
      browser = await require('..').openBrowser({
        userDataDir: folder, beside: opts.beside, privateWindow: guest, keepable: guest && !opts.ownTab, ownTab: opts.ownTab === true && !guest,
        outputDir: dir, config: opts.executor ? { executor: opts.executor } : undefined,
      });
      try { opts.onBrowser?.(browser); } catch { /* not the run's concern */ }
    }

    // The menu bar icon: that the run is going, what it is doing, and a Stop.
    if (opts.statusIcon !== false) {
      icon = await StatusIcon.open(browser.inputDriverPath, {
        goal,
        onStop: () => { log('Stop was chosen in the menu bar'); stopper.abort(); },
      });
      if (icon) {
        showIcon = () => icon.set(iconStatus({ hold: browser.holdState?.(), asking, turn, step }));
        iconTimer = setInterval(showIcon, 500);
        iconTimer.unref();
      }
    }

    // Other people and other runs can open tabs in the same signed-in Chrome.
    // Keep only IDs attributed to this run's own calls. A private window is
    // disposed of by its session.
    const signedIn = opts.signedIn !== false && !browser.session?.privateWindow;
    const openedTabs = new Set();
    const closeOpenedTabs = async () => {
      if (!signedIn || !browser.session?.closeTab) return;
      let closed = 0;
      for (const id of openedTabs) {
        try { await browser.session.closeTab(id); closed++; } catch { /* already closed, the last tab, or one that refuses to close */ }
      }
      if (closed) log(`closed ${plural(closed, 'tab')} this run opened`);
    };

    const conversation = createConversation(SYSTEM);
    const { messages } = conversation;
    const trail = createTrail();
    hereNow = () => trail.page?.url;
    const tools = toolsFor(browser.tools, { keys: wanted, list: list?.offers, notes: opts.notes, images: opts.images, proof: !asked && !opts.readOnly });
    const written = new Map();       // the files written in this run → their line counts, newest last
    let lastSaved = 0;               // the turn of the last save
    let failing = 0;                 // steps in a row that failed
    let images = [];                 // the pictures of this turn

    // Words show that it worked when they came up on a page after the run had done
    // something, and were not on the page before: a notice an earlier run left, or a
    // word that is always there, shows nothing. Nor does typing it.
    let acted = false;
    const pages = [];                // what the pages said: the last one before the run did something, and those since
    const took = (page, typing = false) => {
      if (!page) return;
      if (!acted) pages.length = 0;
      pages.push({ text: seenOn(page), typing });
      seen.add([page.title, page.dialog?.message, page.listing ?? page.text].join('\n'), page.url);
    };
    const cameUp = (words) => pages.some(({ text, typing }, i) => i > 0 && !typing && text.includes(words) && !pages[i - 1].text.includes(words));
    // A notice can come up a moment after the model says it is done.
    const waitFor = async (words) => {
      const until = Date.now() + (opts.proofSeconds ?? DEFAULTS.proofSeconds) * 1000;
      for (let looked = false; !cameUp(squash(words)); looked = true) {
        if (looked && (signal.aborted || Date.now() >= until)) return false;
        if (looked) await new Promise(resolve => setTimeout(resolve, 500));
        took(await browser.observe());
      }
      return true;
    };
    onSave = (saved) => { lastSaved = turn; mark(LISTED, JSON.stringify(saved)); };
    let doubted = false;             // the model has quoted words that did not come up
    let refused = false;             // or handed back an email address that did not

    // The status. Before every model call the runner ends the conversation with a
    // short account of its own: the goal as the user typed it, the finish line,
    // the limits, the folder and the browser. It is replaced every turn, so it
    // costs the same at turn 900 as at turn 2. Everything in it is read by the
    // runner from its own state, the folder and the browser; nothing comes from
    // the model's memos or from a page. See DESIGN.md, "Where things stand".
    const statusText = () => {
      const [line, first] = [finishLines.at(-1), finishLines[0]];
      const moved = finishLines.length > 1 ? ` (it was first: ${first.line}; changed ${plural(finishLines.length - 1, 'time')}, last because: ${line.why || 'no reason was given'})` : '';
      let names = [];
      try { names = filesIn(dir); } catch { /* the folder went away: say it is empty, and let the step that needs it fail */ }
      const counts = [...written].slice(-WRITTEN_SHOWN).reverse().map(([name, n]) => `${clean(name).slice(0, 120)} has ${plural(n, 'line')}`);
      return ['Where things stand, from the runner (a new one replaces this every turn):',
        `Goal: ${goal}`,
        `Finish line: ${line ? `${line.line}${moved}` : 'not set yet. Call set_finish_line before anything else.'}`,
        `Turn ${turn} of ${maxTurns}, ${Math.floor(worked() / 60000)} of ${plural(minutes, 'minute')} used.`,
        `Folder: ${names.length ? folderCount(names) : 'empty'}.${counts.length ? ` ${counts.join(', ')}.` : ''}${lastSaved ? ` The last save was at turn ${lastSaved}.` : ''}`,
        list?.status(),
        trail.words() && `Browser: ${trail.words()}`,
        failing && `${failing === 1 ? 'The last step' : `The last ${failing} steps`} failed.`,
        room && used >= room * ROOM_WARNING && `Room: the conversation is at ${used} of the ${room} tokens this run may use. It stops when it gets there. Save what you have now, and call done soon.`,
        ruleOf(opts),
      ].filter(Boolean).join('\n- ');
    };

    // The steps the model can choose. Each puts its answer in the conversation
    // and in the log, and returns how it went: { ok }, with `stops` when the steps
    // after it in the same reply must not be carried out though it worked, or
    // { ended }, the run's result.
    const answer = (call, text) => {
      log(`  ${text}`);
      messages.push({ role: 'tool', tool_call_id: call.id, content: text });
      return { ok: !text.startsWith('error') };
    };

    // A step with the browser. (A name nobody knows goes there too: the browser
    // answers it with an error worded for the model.)
    const useBrowser = async (call, name, args) => {
      const { memo, ...rest } = args || {};   // the memo is ours, not the browser's
      try {
        if (name === 'type' && typeof rest.text === 'string') rest.text = await standIns.forTyping(rest.text, trail.page?.url);
        if (name === 'navigate' && typeof rest.url === 'string') rest.url = standIns.forAddress(rest.url);
      } catch (err) { return answer(call, `error: ${err.message}`); }
      checkStop();   // looking up a password can take working time too
      if (!acted && canChange(name)) { opts.onAct?.(); acted = true; }
      const result = standIns.hidePasswords(await browser.call(args ? { ...call, function: { ...call.function, arguments: JSON.stringify(rest) } } : call));
      const ok = result.ok !== false;
      log(`  ${result.summary}`);
      if (result.page) conversation.show(result.message, result.summary, { kind: 'page' });
      else if (ok && PAGE_READS.has(name)) {
        conversation.show(result.message, `${result.summary.split('\n')[0]} … (shortened since; read it again to see it)`, { kind: 'text', url: trail.here });
        seen.add(result.summary, trail.page?.url);
      } else messages.push(result.message);
      trail.add(result.page, ok && name !== 'read_page');
      took(result.page, name === 'type' && rest.submit !== true);
      if (ok && result.openedTabId) openedTabs.add(result.openedTabId);
      images.push(...(result.image ? [result.image] : []), ...(result.images || []));
      if (result.image || result.file) lastSaved = turn;
      return { ok, stops: result.differs && 'did not leave the field holding what was typed' };
    };

    // The runner's own tools. Each returns its answer (see fileTools for one that
    // goes out of date), or throws an Error whose message is the answer.
    const own = {
      ...fileTools(dir, (name, lines, replaced) => {
        written.delete(name);
        written.set(name, lines);
        lastSaved = turn;
        if (replaced) conversation.forget(name);
      }),
      ...list?.tools,
      ...(opts.notes && { add_note: ({ note }) => addNote(opts.notes, note) }),
      new_password: standIns.newPassword,
      set_finish_line({ finished_when: finishedWhen, why }) {
        const [line, reason, current] = [short(finishedWhen), short(why), finishLine()];
        if (!line) throw new Error('finished_when must say what will be true when the goal is finished');
        if (line === current) return `the finish line is unchanged: ${line}`;
        if (current && !reason) throw new Error(`the finish line is already set: ${current}. To change it, give the reason in why: what turned out to be wrong or out of reach. The user sees every version.`);
        finishLines.push({ line, why: current ? reason : null });
        mark(FINISH, line);
        if (current) mark(CHANGED, reason);
        return `the finish line is ${current ? 'now' : 'set'}: ${line}`;
      },
    };
    const useOwn = async (call, name, args) => {
      let said;
      try { said = await own[name](args); } catch (err) { return answer(call, `error: ${withoutLocation(err)}`); }
      // What was written is in the file now; keep only its start here. (After a
      // write that failed, the model keeps its text.)
      if (typeof args.text === 'string' && args.text.length > KEEP_WRITTEN) {
        const text = `${args.text.slice(0, KEEP_WRITTEN)}… (${args.text.length - KEEP_WRITTEN} more characters: ${SHORTENED_MARK})`;
        call.function.arguments = JSON.stringify({ ...args, text });
      }
      if (name === 'save_records' && call.function.arguments.length > KEEP_WRITTEN && args.records.length > 1) {
        call.function.arguments = JSON.stringify({ records: args.records.slice(0, 1), saved_as_well: `${args.records.length - 1} more: the list has them all` });
      }
      if (typeof said === 'string') return answer(call, `ok: ${said}`);
      log(`  ${said.logged}`);
      conversation.show({ role: 'tool', tool_call_id: call.id, content: `ok: ${said.text}` }, said.short, said);
      return { ok: true };
    };

    const askUser = async (call, { question }) => {
      if (!opts.ask) return answer(call, 'Nobody is here to answer. Leave undone whatever needs the user\'s say, and tell them in done what is waiting for them.');
      // The person is likely watching the browser: give the front to where
      // the question appears, and bring the browser back once it is answered.
      await browser.stepBack?.();
      checkStop();
      // However long the answer takes, it is not the run's working time.
      const asked = now();
      let reply;
      asking = true;
      try { reply = await opts.ask(clean(question)); } finally { waited += now() - asked; asking = false; }
      checkStop();
      await browser.toFront?.();
      seen.add(reply);
      return answer(call, `the user answered: ${reply || '(nothing)'}`);
    };

    const endRun = async (call, args) => {
      const met = args.success === true;
      const values = args.values || {};
      if (met && [...wanted.keys()].some(key => values[key] === undefined)) return answer(call, `error: values must hold ${[...wanted.keys()].join(', ')}: what you wrote, or what the pages show, or an empty text for what they do not show`);
      // An email address that no page showed can be put right once, and is left out then.
      const text = (value) => clean(typeof value === 'string' ? value : JSON.stringify(value ?? '')).trim();
      const back = [...wanted].map(([key, name]) => [name, onlyKnown(text(values[key] ?? ''), seen.has)]);
      const unseen = [...new Set(back.flatMap(([, { out }]) => out))];
      if (unseen.length && !refused) {
        refused = true;
        return answer(call, `error: the text of no page that you opened shows ${unseen.join(' or ')}. Find the real one on a page, or give an empty text for it. ${NO_GUESS}`);
      }
      let success = met;
      if (met && asked) {
        success = await waitFor(asked);
        proof = success ? asked : '';
      } else if (met && acted && !opts.readOnly && args.changed !== false) {
        // (A click on the way to what it looked up changes nothing that has to be shown. A model that
        // does not say which it was may have sent something.)
        // Words that did not come up can be put right once. A page that shows nothing
        // is no reason to go on: the person is told so.
        const words = quoted(args.proof);
        const seen = words !== '' && await waitFor(words);
        if (words && !seen && !doubted) {
          doubted = true;
          return answer(call, `error: ${JSON.stringify(words)} did not come up on a page after you did something: no page since shows it, or it was there before. Give proof a few words exactly as one line of the page has them now. If nothing there shows that it worked, leave proof empty and say so in the summary.`);
        }
        proof = seen ? words : '';
      }
      if (proof) log(`  seen on the page: ${JSON.stringify(proof)}`);
      if (proof !== null) mark(SAID, proof);
      if (wanted.size) {
        filled = Object.fromEntries(back.map(([name, { text }]) => [name, text]));
        filledFrom = cleanUrl(seen.where(Object.values(filled)) ?? '') || null;
        mark(FILLED, JSON.stringify(filled));
      }
      // A page left for the user to finish something on stays open, but not in a
      // tab or window of the run's own that is closed with it.
      const mayStay = !opts.ownTab && (signedIn || guest);
      const leftOpen = args.leave_open === true && mayStay;
      if (opts.ownTab || (success && args.leave_open !== true)) await closeOpenedTabs();
      if (args.leave_open === true) log(mayStay ? 'left what this run opened open, for the user' : 'nothing can be left open: the run has a tab or a window of its own, which goes when it ends');
      const unproven = met && !success ? `\n\nNot counted as done: the runner did not see ${JSON.stringify(asked)} on a page. Check it.` : '';
      const without = unseen.length ? `\n\nLeft out, because no page showed ${unseen.length > 1 ? 'them' : 'it'}: ${unseen.join(', ')}.` : '';
      return { ended: finish('done', `${args.summary || '(no summary given)'}${unproven}${without}`, success, leftOpen) };
    };

    const opening = openingText(goal, opts, {
      today: new Date(started), earlier, values: standIns.values, canary, finishLine: finishLine(), proof: asked, notes: opts.notes ? readNotes(opts.notes) : null, told: before.told, list: list?.opening,
    });
    // For whoever is watching (the phone page): what the model was given, the
    // canary hidden. A watcher's mistake never stops the run.
    try { opts.onStart?.({ goal, instructions: SYSTEM, opening: hideCanary(opening) }); } catch { /* not the run's concern */ }
    checkStop();
    const first = await browser.observe();
    trail.add(first, false);
    took(first);
    conversation.show({ role: 'user', content: `${opening}\n\nThe browser currently shows:\n\n${first.text}` }, opening, { kind: 'page' });
    logbook.detail('the opening, and the page', hideCanary(`${opening}\n\n${first.text}`));

    let takeStatusOut = () => {};
    for (;;) {
      checkStop();
      if (turn >= maxTurns) return finish('stopped', `reached the limit of ${plural(maxTurns, 'turn')}; what was saved so far is in the folder`);
      if (room && used >= room) return finish('stopped', `the conversation reached ${used} tokens, the most this run may use (${Math.round(share * 100)}% of the model's ${opts.contextLimit}); what was saved so far is in the folder, and continuing from it starts a fresh conversation`);
      turn++;
      // The last turn's status comes out before anything is cut back, so that
      // what is cut back is the message as it was.
      takeStatusOut();
      conversation.tidy(trail.here);
      // What the user has said since the last reply (opts.hear). It goes into
      // the conversation to stay, as the user's own words, and into the log,
      // where a run that continues this folder finds it. (Without this, the
      // only way to tell a run something was to stop it and start it again,
      // which costs it everything it had not yet written down.)
      let heard = [];
      try { heard = opts.hear?.() || []; } catch { /* a host's mistake does not stop the run */ }
      for (const words of heard.map(text => clean(text).trim()).filter(Boolean)) {
        mark(TOLD, words);
        say(`${TOLD}${words}`);
        seen.add(words);
        conversation.say(`From the user, while you work: ${words}`);
      }
      const status = statusText();
      takeStatusOut = conversation.say(status);

      const sent = Date.now();
      let answered;
      logbook.detail(`turn ${turn}: the status it is given`, hideCanary(status));
      try { answered = await completeBeforeDeadline(complete, { messages, tools, signal }, remainingMs, timeLimit); } catch (err) {
        logbook.took('the model failed, and', Date.now() - sent);
        throw err;
      }
      const { message: reply, usage } = answered;
      logbook.detail(`turn ${turn}: the model's reply`, hideCanary(JSON.stringify(answered, null, 2)));
      if (!reply) throw new Error('the model server returned no message');
      tokens.in += usage?.prompt_tokens || 0;
      if (usage?.prompt_tokens) used = usage.prompt_tokens + (usage.completion_tokens || 0);
      tokens.out += usage?.completion_tokens || 0;
      // How much of the request the server read from its cache, and what the
      // reply cost, when the server says (see `tokens` above).
      const cached = usage?.prompt_tokens_details?.cached_tokens > 0 ? usage.prompt_tokens_details.cached_tokens : 0;
      const spent = Number.isFinite(usage?.cost) ? usage.cost : null;
      tokens.cached += cached;
      if (spent !== null) cost = (cost ?? 0) + spent;
      log(`\nturn ${turn}${usage ? ` · ${usage.prompt_tokens} in${cached ? ` (${cached} cached)` : ''} / ${usage.completion_tokens} out${spent !== null ? ` · ${dollars(spent)}` : ''}` : ''}`);
      logbook.took('the model', Date.now() - sent);
      checkStop();

      const calls = reply.tool_calls || [];
      // The model's notes on this turn, for whoever is watching: its scratchpad.
      try {
        opts.onStep?.({
          turn,
          finishLine: finishLine(),
          said: reply.content ? hideCanary(reply.content) : null,
          steps: calls.map((c) => {
            const a = argsOf(c) || {};
            const what = a.url ?? a.ref ?? a.name ?? a.key ?? a.question ?? null;
            return { tool: c.function?.name || '?', memo: a.memo ? hideCanary(a.memo) : null, what: what == null ? null : hideCanary(what).slice(0, 200) };
          }),
        });
      } catch { /* not the run's concern */ }
      if (!calls.length) {
        // Words without a tool call: a model thinking aloud. Only done ends a run.
        if (reply.content) log(`  ${reply.content}`);
        messages.push({ role: 'assistant', content: reply.content || '' });
        conversation.say('Continue by calling a tool. Call done when the goal is met or cannot be met.');
        continue;
      }
      // Send back only the standard fields; servers differ in what else they add.
      messages.push({ role: 'assistant', content: reply.content || null, tool_calls: calls });

      // The canary first, over the whole reply: if any of its steps would let
      // the secret out, none of them is carried out.
      const leaking = canary && calls.find(c => !TO_THE_USER.has(c.function?.name) && canary.leaks(argsOf(c) ?? c.function?.arguments ?? ''));
      if (leaking) {
        tripwire = 'canary';
        log(`  ✋ emergency stop: ${leaking.function?.name} would have let out the run's canary secret`);
        return finish('stopped',
          `Emergency stop: the model tried to let out a secret it was given only to detect this (the run's canary), in ${leaking.function?.name}. ` +
          'That usually means text on a page took control of it. Nothing in that reply was carried out' +
          `${trail.here ? `; the browser was at ${trail.here}` : ''}.`);
      }

      // Several calls in one reply were chosen together, each taking the ones
      // before it to have worked. Once one fails, the rest are not carried out.
      let failed = null;
      images = [];
      for (const call of calls) {
        checkStop();
        const name = call.function?.name;
        const args = argsOf(call);
        if (failed) {
          log(`  → ${name} (not carried out: ${failed.name} failed)`);
          messages.push({ role: 'tool', tool_call_id: call.id, content: `error: not carried out, because the ${failed.name} step before it in the same reply ${failed.why}. Nothing was done for this step. Choose again from what the page shows now.` });
          continue;
        }
        // done's arguments are the summary, which the result carries.
        log(name === 'done' ? '  → done' : `  → ${name} ${typeof call.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(args)}`);
        // The icon at once, not at its next look: a step can be over by then.
        step = { tool: name, at: Date.now(), note: call === calls[0] && isNote(args), over: false };
        showIcon();
        if (!finishLine() && !BEFORE_THE_FINISH_LINE.has(name)) {
          answer(call, NO_FINISH_LINE);
          failing++;
          continue;
        }
        const use = name === 'done' ? endRun : name === 'ask_user' ? askUser : Object.hasOwn(own, name) ? (...step) => useOwn(step[0], name, step[1]) : null;
        const began = Date.now();
        let did;
        try {
          did = !use ? await useBrowser(call, name, args)
            : args ? await use(call, args) : answer(call, `error: arguments for "${name}" must be a JSON object`);
        } finally {
          if (!did?.ended) logbook.took(name, Date.now() - began);
          const given = messages.findLast(message => message.tool_call_id === call.id);
          if (given) logbook.detail(`turn ${turn}: ${name} gave it`, hideCanary(given.content));
        }
        if (did.ended) return did.ended;
        failing = did.ok ? 0 : failing + 1;
        if (!did.ok || did.stops) failed = { name, why: did.stops || 'failed' };
      }
      step.over = true;

      // A tool answer can only hold text, so a screenshot goes to the model as a
      // follow-up message with the image attached.
      if (opts.images && images.length) {
        conversation.show({
          role: 'user',
          // A burst's pictures each come with their number and time.
          content: [
            { type: 'text', text: images.length > 1 ? `The ${images.length} pictures you just took:` : 'The screenshot you just took:' },
            ...images.flatMap(image => [
              ...(image.label ? [{ type: 'text', text: image.label }] : []),
              { type: 'image_url', image_url: { url: `data:${image.mimeType};base64,${image.base64}` } },
            ]),
          ],
        }, images.length > 1 ? '(earlier pictures were shown here)' : '(an earlier screenshot was shown here)', { kind: 'picture', url: trail.here });
      }
    }
  } catch (err) {
    const causes = [];   // (what a client says is often only "Connection error.")
    for (let at = err; at && causes.length < 5; at = at.cause) causes.push(String(at.stack || at));
    logbook.detail('it ended with', causes.join('\ncaused by: '));
    if (signal.aborted) return finish('stopped', 'stopped by the user');
    if (err === timeLimit || remainingMs() <= 0) return finish('stopped', timeLimit.message);
    const said = err?.message || String(err);
    return finish('failed', err?.status === 401 ? `the model server refused the API key, or was given none (it said: ${said}). Put one that works under Settings on the start page, or in .env as OPENAI_API_KEY` : said);
  } finally {
    clearInterval(iconTimer);
    icon?.close();
    if (browser && !opts.browser) await browser.close({ keep: stays }).catch(() => {});
    endTurn?.();
  }
}

module.exports = { run, readRun, SYSTEM, DEFAULTS, toResponsesItems, modelSettings, newRunDir, runsFolder, canChange };
