'use strict';

// Executor dispatcher. Routes each Action to its handler and wraps the outcome
// in an Observation. There is one input path: every mouse and keyboard action
// goes through the OS-level `browser-input` driver (lib/executors/os.js). That
// backend owns the mechanics; `executeAction` here owns the Observation
// envelope, settle, and errors.
//
// Usage:
//   const exec = createExecutor({ humanize: { ... } });
//   await exec.init();                         // boots the native helper
//   const obs = await exec.execute(actions, session, brief);
//   await exec.close();
//
// `read_page` never reaches here: lib/browser.js answers it from a snapshot.
//
// See DESIGN.md § Action contracts and § Settle.

const osExec = require('./executors/os');
const { assertDriverOnly } = require('./config');

const MAX_WAIT_MS = 30000;
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function buildBackend(opts) {
  // Covers library callers who pass options straight to createExecutor(); the
  // config file and environment are already checked by loadConfig().
  assertDriverOnly(opts);
  return osExec.create(opts);
}

function createExecutor(opts = {}, settleOpts = {}) {
  const backend = buildBackend(opts);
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

  async function executeAction(action, session, brief) {
    const start = Date.now();
    const base = { kind: 'observation', verb: action.verb, ref: action.ref ?? null };

    try {
      if (action.verb === 'wait') {
        const ms = action.args?.ms;
        if (!Number.isFinite(ms) || ms < 0 || ms > MAX_WAIT_MS) {
          throw new Error(`wait.ms must be a number from 0 to ${MAX_WAIT_MS}`);
        }
        await sleep(ms);
        const settleMs = await session.settle(settleOpts);
        return {
          ...base,
          status: 'ok',
          error: null,
          detail: { waitedMs: ms },
          elapsedMs: Date.now() - start,
          settleMs,
        };
      }

      // Own-property lookup: a verb like "init" or "close" must never resolve
      // to the backend's lifecycle methods.
      const handler = Object.prototype.hasOwnProperty.call(backend.handlers, action.verb)
        ? backend.handlers[action.verb]
        : null;
      if (!handler) throw new Error(`action "${action.verb}" is not implemented`);

      // Spread `args` FIRST so handlers can destructure named params (e.g.
      // `text`), but the trusted envelope (`session`/`brief`/`ref`) wins — a
      // stray model-supplied arg named `session` or `brief` (the validator
      // tolerates extras) must not be able to clobber the real bound values.
      const args = action.args || {};
      // Handlers may return a detail object (e.g. read_text returns the text it
      // read) which is surfaced on the Observation.
      const detail = await handler({ ...args, session, brief, ref: action.ref });

      // Settle is universal infrastructure (see DESIGN.md § Settle). Even
      // fast-completing actions pause briefly so the next snapshot isn't taken
      // mid-mutation. settleOpts comes from the caller's config.
      const settleMs = await session.settle(settleOpts);
      const detailField = detail && typeof detail === 'object' ? { detail } : {};
      return { ...base, status: 'ok', error: null, elapsedMs: Date.now() - start, settleMs, ...detailField };
    } catch (err) {
      // Fatal errors (e.g. the driver gate detecting Chrome is no longer
      // frontmost) must stop the caller, not become a retryable failed step — a
      // model would otherwise re-plan and dispatch the same input into whatever
      // app stole focus. Rethrow so the caller can end the session.
      if (err && err.fatal) throw err;
      return {
        ...base,
        status: 'error',
        error: err?.message || String(err),
        elapsedMs: Date.now() - start,
        settleMs: 0,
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

module.exports = { createExecutor, MAX_WAIT_MS };
