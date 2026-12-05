'use strict';

// Executor dispatcher. Routes each Action to its handler and wraps the outcome
// in an Observation. There is one input path: every mouse and keyboard action
// goes through the OS-level `browser-input` driver (lib/executors/os.js). That
// backend owns the mechanics; `executeAction` here owns the Observation
// envelope, the wait for the page, and errors.
//
// Usage:
//   const exec = createExecutor({ humanize: { ... } }, { waitForPage: true });
//   await exec.init();                         // boots the native helper
//   const obs = await exec.execute(actions, session, brief);
//   await exec.close();
//
// `read_page` never reaches here: lib/browser.js answers it from a snapshot.
//
// See DESIGN.md § Action contracts and § Waiting for the page.

const osExec = require('./executors/os');
const { assertDriverOnly } = require('./config');
const ACTIONS = require('./actions');

const MAX_WAIT_MS = 30000;

// The actions that send input to the page itself. (answer_dialog's keys go to
// the dialog; navigate sends none.)
const SENDS_PAGE_INPUT = new Set(['click', 'hover', 'type', 'press', 'scroll', 'upload_file']);
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function buildBackend(opts) {
  // Covers library callers who pass options straight to createExecutor(); the
  // config file and environment are already checked by loadConfig().
  assertDriverOnly(opts);
  return osExec.create(opts);
}

// `waitOpts.waitForPage`: false reads the page straight after an action,
// without waiting for it to react (config page.waitForChange).
function createExecutor(opts = {}, waitOpts = {}) {
  const backend = buildBackend(opts);
  const waitForPage = waitOpts.waitForPage !== false;
  let inited = false;

  async function init() {
    if (inited) return;
    await backend.init();
    inited = true;
  }

  async function close() {
    if (!inited) return;
    await backend.close();
    inited = false;
  }

  // Start watching the page before an action. Best-effort: a page that cannot
  // be watched (the connection to it was lost) must not stop the action.
  async function startWatch(session) {
    if (!waitForPage || typeof session.watch !== 'function') return null;
    try { return await session.watch(); } catch { return null; }
  }

  // Wait for the page to react to an action and come to rest (lib/watch.js),
  // given the watch started before it. Returns the outcome; a session that
  // cannot be watched (a hand-made one) answers with a number of milliseconds.
  // The input has gone out by now, so a wait that fails is an outcome, not an
  // error of the action.
  async function settle(session, watch, expectInputMs = 0) {
    if (!waitForPage || typeof session.settle !== 'function') return { reason: 'off', waitedMs: 0 };
    try {
      const outcome = await session.settle({ watch, expectInputMs });
      return typeof outcome === 'number' ? { reason: 'quiet', waitedMs: outcome } : outcome;
    } catch (err) {
      return { reason: 'unwatched', waitedMs: 0, error: err?.message || String(err) };
    }
  }

  async function executeAction(action, session, brief) {
    const start = Date.now();
    const base = { kind: 'observation', verb: action.verb, ref: action.ref ?? null };
    // Watching starts before the input goes out, so that the page's reaction
    // is seen from its first moment. Reads (read_text, screenshots, files)
    // change nothing and are not waited on.
    const changesPage = Object.prototype.hasOwnProperty.call(ACTIONS, action.verb) && ACTIONS[action.verb].changesPage !== false;
    let watch = null;

    try {
      if (action.verb === 'wait') {
        const ms = action.args?.ms;
        if (!Number.isFinite(ms) || ms < 0 || ms > MAX_WAIT_MS) {
          throw new Error(`wait.ms must be a number from 0 to ${MAX_WAIT_MS}`);
        }
        watch = await startWatch(session);
        await sleep(ms);
        const settled = await settle(session, watch);
        return {
          ...base,
          status: 'ok',
          error: null,
          detail: { waitedMs: ms },
          elapsedMs: Date.now() - start,
          settleMs: settled.waitedMs,
          settled,
        };
      }

      // Own-property lookup: a verb like "init" or "close" must never resolve
      // to the backend's lifecycle methods.
      const handler = Object.prototype.hasOwnProperty.call(backend.handlers, action.verb)
        ? backend.handlers[action.verb]
        : null;
      if (!handler) throw new Error(`action "${action.verb}" is not implemented`);

      // A handler is given the arguments the action declares (lib/actions.js),
      // and no others. A model sometimes sends fields nobody asked for, which
      // the validator lets through; passed on, they reached options a handler
      // keeps for its own use (capture_burst took `frames: 100000` from a tool
      // call and set about taking that many pictures). The trusted envelope
      // (`session`, `brief`, `ref`) is added last.
      const declared = Object.prototype.hasOwnProperty.call(ACTIONS, action.verb) ? ACTIONS[action.verb].args || {} : {};
      const given = action.args || {};
      const args = {};
      for (const name of Object.keys(declared)) if (Object.prototype.hasOwnProperty.call(given, name)) args[name] = given[name];
      if (changesPage) watch = await startWatch(session);
      // Handlers may return a detail object (e.g. read_text returns the text it
      // read) which is surfaced on the Observation.
      const detail = await handler({ ...args, session, brief, ref: action.ref });

      // The page is read again once it has reacted and come to rest (see
      // DESIGN.md § Waiting for the page). `settled` says how that went. An
      // action that sent the page input first lets that input arrive; it is
      // given as long as the person's Mac counts one action to take (their
      // double-click interval) to show up, after which it went somewhere the
      // page does not see.
      const expectInputMs = SENDS_PAGE_INPUT.has(action.verb) && !action.inputGoesElsewhere
        ? (await backend.inputArrivalMs?.().catch(() => 0)) || 0
        : 0;
      const settled = changesPage ? await settle(session, watch, expectInputMs) : { reason: 'read', waitedMs: 0 };
      const detailField = detail && typeof detail === 'object' ? { detail } : {};
      return { ...base, status: 'ok', error: null, elapsedMs: Date.now() - start, settleMs: settled.waitedMs, settled, ...detailField };
    } catch (err) {
      // Fatal errors (e.g. the driver gate detecting Chrome is no longer
      // frontmost) must stop the caller, not become a retryable failed step — a
      // model would otherwise re-plan and dispatch the same input into whatever
      // app stole focus. Rethrow so the caller can end the session.
      if (err && err.fatal) { watch?.stop(); throw err; }
      // An action can fail after part of its input went out (type clicks the
      // field, then finds the keyboard elsewhere). The page is then reacting
      // to that click, and it is read next: so it is waited for here too, as
      // after an action that worked. A page nothing touched is at rest at once.
      const settled = watch ? await settle(session, watch) : null;
      return {
        ...base,
        status: 'error',
        error: err?.message || String(err),
        elapsedMs: Date.now() - start,
        settleMs: settled?.waitedMs || 0,
      };
    }
  }

  async function execute(actions, session, brief) {
    if (!inited) await init();
    const observations = [];
    for (const action of actions) {
      observations.push(await executeAction(action, session, brief));
    }
    return observations;
  }

  return { init, close, execute, executeAction, backend };
}

module.exports = { createExecutor };
