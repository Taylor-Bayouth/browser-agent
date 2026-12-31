'use strict';

// OS executor — the project's only input path. Drives the real mouse cursor
// and keyboard via a long-lived `browser-input` native helper. Input is posted
// at the OS layer (CGEventPost), so in-page JS sees `isTrusted: true` events
// with real timing and (when configured) humanlike motion. This is the path
// designed to avoid bot detection.
//
// Requires:
//   - macOS
//   - The `browser-input` binary, built once via
//     native/macos/browser-input/build.sh
//   - Accessibility permission for the calling process (Terminal, Node, etc.)
//     in System Settings → Privacy & Security → Accessibility
//
// The helper speaks newline-delimited JSON over stdin/stdout.
//
// Where input may go. Real input lands on whatever is in front and under the
// pointer, so every input op is tied to ONE process: the Chrome this session is
// connected to, identified by the process id Chrome itself reports
// (Session.browserPid). Before input, the gate here waits until that process is
// frontmost and nobody is using the mouse or keyboard; and the id rides along
// on every op, so the driver checks again at the instant it posts the event —
// frontmost app, and for a click or scroll the owner of the window under the
// pointer. Another Chrome (a personal one in the same login session) is a
// different process and never qualifies.

const { spawn } = require('child_process');
const fs = require('fs');
const {
  navigate, back, clickablePoint, isTextInput, normalizeUrl,
} = require('./page');
const { screenshot, captureBurst } = require('../screenshot');
const { saveFile } = require('../savefile');
const { getFiles } = require('../media');
const { BIN_PATH, BUILD_SCRIPT, ROOT, DRIVER_VERSION } = require('../driver');
const { createAddressPolicy } = require('../address');
const { readingFlowOf } = require('../extract');
const { DEFAULTS } = require('../config');

const path = require('path');

const DEFAULT_BIN = BIN_PATH;

// The defaults live in one place (lib/config.js); these are the same objects.
const { StepAside } = require('../step-aside');
const DEFAULT_EXECUTOR = DEFAULTS.executor;
const DEFAULT_HUMANIZE = DEFAULT_EXECUTOR.humanize;

function mergeHumanize(opts) {
  return { ...DEFAULT_HUMANIZE, ...(opts || {}) };
}

// click and read_text target text (@t) or element (@e) refs, so look in both.
function nodeByRef(brief, ref) {
  return brief.elements?.find(n => n.ref === ref)
    ?? brief.text?.find(n => n.ref === ref)
    ?? null;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// An error that ends the session: the host must stop, not hand the failure to
// a model that would re-plan and send the same input into whatever is in front.
function fatal(message) {
  const e = new Error(message);
  e.fatal = true;
  return e;
}

// ─── Which process the input is for ──────────────────────────────────────────

// The process id of the Chrome this session controls. Without it input cannot
// be tied to that Chrome, so nothing is sent.
async function browserPid(session) {
  let pid = null;
  let why = '';
  try {
    pid = typeof session?.browserPid === 'function' ? await session.browserPid() : null;
  } catch (err) {
    why = ` (${err?.message || err})`;
  }
  if (!Number.isInteger(pid) || pid <= 0) {
    throw fatal(
      `aborted: could not identify the browser process this session controls${why}; ` +
      'refusing to send OS-level input that cannot be tied to it'
    );
  }
  return pid;
}

async function frontmostApp(client) {
  try {
    return await client.send({ op: 'frontapp' });
  } catch (err) {
    throw fatal(`aborted: could not confirm which app is frontmost (${err.message}); refusing to send OS input`);
  }
}

// What to call the app in front, in a message.
function appLabel(info) {
  return info?.name || info?.bundleId || 'unknown';
}

// How long since the person last touched the real mouse or keyboard (ms), and
// the Mac's double-click interval (ms) — or null if the helper can't report it.
// The helper subtracts the agent's own injected events, so this reflects the
// human only. null ⇒ caller should not block (fail open).
async function userIdle(client) {
  try {
    const state = await client.send({ op: 'idle' });
    const ms = state?.userIdleMs;
    if (!Number.isFinite(ms)) return null;
    return { ms, doubleClickMs: Number.isFinite(state.doubleClickMs) ? state.doubleClickMs : null };
  } catch {
    return null;
  }
}

// How thick the Mac draws an overlaid scroll bar (points), or 0 when its scroll
// bars sit beside the content instead (see clickablePoint). Asked of the driver
// once; it is the Mac's setting, which changes only when the person changes it
// (and then on the next run).
async function scrollBarPts(client) {
  if (client._scrollBarPts === undefined) {
    try {
      const r = await client.send({ op: 'scroller' });
      client._scrollBarPts = r?.overlay && Number(r.thickness) > 0 ? Number(r.thickness) : 0;
    } catch {
      client._scrollBarPts = 0;
    }
  }
  return client._scrollBarPts;
}

// Is the browser process still running? Asked of the system: signal 0 checks
// that the process exists without touching it.
function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

const GATE_POLL_MS = 500;

// The input gate: called before every click, key press, scroll and hover.
// It waits (checking every 500 ms) until BOTH of these hold, then returns:
//   1. The agent's Chrome is the frontmost app. Otherwise the input would land
//      in whatever app is in front. Waits as long as it takes unless
//      executor.frontmostTimeoutMs is set; ends with a fatal error if Chrome quits.
//   2. The person is not using the mouse or keyboard. They count as active
//      until they have been idle for executor.userIdleMs (default: their
//      double-click interval). executor.pauseOnUserInput: false skips this check.
// So a person can grab the mouse at any time: the agent backs off and carries
// on once they stop. With wait:false it throws instead of waiting.
//
// With executor.stepAsideOnUserInput on, the person's input also puts the
// browser away (lib/step-aside.js), and the gate waits until it is back.
//
// Returns true when it had to wait, false when input could go at once. A caller
// that had already aimed (moved the pointer, focused a field) aims again after
// a wait: what it measured may have changed.
//
// CLI: browser-agent --no-pause-on-user-input / --user-idle-ms <ms> /
// --frontmost-timeout-ms <ms>.
async function waitUntilSafeToSendInput(client, opts = {}) {
  // While it waits, client.holdReason says why ('not-frontmost' or
  // 'user-active'), for the menu bar icon (lib/status-icon.js).
  try {
    return await inputGate(client, opts);
  } finally {
    client.holdReason = null;
  }
}

async function inputGate(client, opts) {
  const pid = opts.pid;
  if (!Number.isInteger(pid) || pid <= 0) {
    throw fatal('aborted: the input gate was not told which browser process to wait for; refusing to send OS input');
  }
  const wait = opts.wait !== false;
  const pollMs = Math.max(100, opts.pollMs ?? client.gatePollMs ?? GATE_POLL_MS);
  const idle = client.idleGuard || { enabled: false, thresholdMs: 0 };
  // While the browser is out of the way, the gate waits for as long as that
  // lasts — a person may be using another app. What ends the wait is the
  // browser quitting (or crashing): its process is gone, and nothing would
  // ever come back. executor.frontmostTimeoutMs, when set, ends it after that
  // long instead.
  const frontmostTimeoutMs = Number.isFinite(client.frontmostTimeoutMs) ? client.frontmostTimeoutMs : 0;
  const alive = typeof client.processAlive === 'function' ? client.processAlive : processAlive;
  let notFrontSince = null;
  let announcedFront = false;
  let announcedIdle = false;
  let waited = false;

  const aside = client.stepAside;
  for (;;) {
    // Gate 0 — the browser is not put away for the person (see lib/step-aside.js).
    if (aside?.away) {
      if (!wait) throw fatal('aborted: the browser is put away while you use the Mac; refusing to send OS-level input');
      waited = true;
      await aside.whileAway();
      continue;
    }

    // Gate 1 — our browser process must be frontmost.
    const info = await frontmostApp(client);
    if (info?.pid !== pid) {
      const front = appLabel(info);
      const which = Number.isInteger(info?.pid) && info.pid > 0 ? `${front}, process ${info.pid}` : front;
      if (!wait) {
        throw fatal(`aborted: the browser (process ${pid}) is not the frontmost app (foreground: ${which}); refusing to send OS-level input to another application`);
      }
      if (!alive(pid)) {
        throw fatal(`aborted: the browser (process ${pid}) has quit; there is nothing left to send input to`);
      }
      if (frontmostTimeoutMs > 0) {
        notFrontSince = notFrontSince ?? Date.now();
        if (Date.now() - notFrontSince > frontmostTimeoutMs) {
          throw fatal(`aborted: the browser (process ${pid}) has not been frontmost for ${Math.round(frontmostTimeoutMs / 1000)}s (foreground: ${which}); it likely quit or crashed`);
        }
      }
      client.holdReason = 'not-frontmost';
      if (!announcedFront) {
        console.error(`[os] the browser (process ${pid}) is not frontmost (foreground: ${which}); pausing until it returns to the foreground.`);
        announcedFront = true;
      }
      waited = true;
      await sleep(pollMs);
      continue;
    }
    notFrontSince = null;   // the browser is back — reset the deadline
    if (announcedFront) console.error('[os] the browser is frontmost again; resuming.');
    announcedFront = false;

    // Gate 2 — the human must not be actively using the mouse/keyboard. They
    // count as using it until they have paused for as long as the Mac itself
    // treats as one action — their double-click interval — unless the
    // settings name another length (executor.userIdleMs).
    if (idle.enabled) {
      const state = await userIdle(client);
      const threshold = Number.isFinite(idle.thresholdMs) ? idle.thresholdMs : state?.doubleClickMs;
      const ms = state?.ms;
      if (Number.isFinite(ms) && Number.isFinite(threshold) && ms < threshold) {
        // Stepping aside: let the watcher see this input now, so the window
        // goes at once instead of at its next check.
        if (aside) { waited = true; await aside.poll(); if (aside.away) continue; }
        if (!wait) {
          throw fatal(`aborted: user is actively using the machine (idle ${ms}ms < ${threshold}ms); refusing to send OS-level input`);
        }
        client.holdReason = 'user-active';
        if (!announcedIdle) {
          console.error(`[os] user is active (idle ${ms}ms < ${threshold}ms); pausing until you stop.`);
          announcedIdle = true;
        }
        waited = true;
        await sleep(pollMs);
        continue;
      }
      if (announcedIdle) console.error('[os] user idle again; resuming.');
      announcedIdle = false;
    }

    // Both gates clear — safe to send input. (The window may have been put
    // away while the gates were checked: then round again.)
    if (aside?.away) continue;
    return waited;
  }
}

// The driver's own last-instant refusals (see "The guard" in the driver
// source): the browser was not frontmost, the window under the pointer was not
// the browser's, or the pointer was moved during a scroll.
const REFUSALS = new Set(['not-frontmost', 'not-over-window', 'pointer-moved']);
function isRefusal(err) {
  return !!err && REFUSALS.has(err.code);
}

// How much of a refused op had already gone out (0 = nothing).
function doneBeforeRefusal(err) {
  const done = Number(err?.data?.done);
  return Number.isFinite(done) ? done : 0;
}

// Keeps count while the driver keeps refusing, for one action. Each refusal
// waits one poll so the action can go round again (the gate above then waits
// for the browser to come forward). It ends as the gate does: when the browser
// has quit, or once it has been out of reach for executor.frontmostTimeoutMs
// when that is set.
function refusalClock(client, pid) {
  let since = null;
  let announced = false;
  const alive = typeof client.processAlive === 'function' ? client.processAlive : processAlive;
  return {
    async wait(err) {
      if (Number.isInteger(pid) && !alive(pid)) {
        throw fatal(`aborted: the browser (process ${pid}) has quit; there is nothing left to send input to`);
      }
      // Another app's window lies over the spot while the browser is in front:
      // a system alert, a permission prompt, a panel that floats above other
      // windows. The driver rightly refuses to click through it. Unlike a person
      // working in another app for a while, it does not go away by itself, and
      // waiting behind it gives nobody a sign: measured, a macOS prompt sat over
      // the page for most of an hour while every click waited. So the caller is
      // told at once. Only the app's name is given, never the window's text: it
      // can be a notification with a private message in it, and this answer may
      // go to a model run by someone else.
      // The window was put away for the person while the input was on its way:
      // wait until it is back, then the action goes round again.
      if (client.stepAside?.away) { await client.stepAside.whileAway(); return; }
      const owner = err?.code === 'not-over-window' ? err.data?.owner : null;
      if (owner && owner.pid !== pid) {
        throw new Error(
          `the input was not sent: a window of ${owner.name || 'another app'} lies over the page where it would land, ` +
          'and input only goes to the browser\'s own window. It may be a system alert or a prompt that needs a person to answer it. ' +
          'Try again once it is gone'
        );
      }
      since = since ?? Date.now();
      const limit = Number.isFinite(client.frontmostTimeoutMs) ? client.frontmostTimeoutMs : 0;
      if (limit > 0 && Date.now() - since > limit) {
        throw fatal(`aborted: input could not reach the browser for ${Math.round(limit / 1000)}s (${err.message})`);
      }
      if (!announced) {
        console.error(`[os] input held back: ${err.message}; waiting.`);
        announced = true;
      }
      await sleep(Math.max(100, client.gatePollMs ?? GATE_POLL_MS));
    },
  };
}

// ─── The driver client ───────────────────────────────────────────────────────

// How long a reply may take. REPLY_GRACE_MS is the allowance for the driver to
// answer at all; on top of it comes the time the op is expected to spend
// working, which the op states itself: typing is one key at a time, a scroll
// gesture is spread over its duration. (A single fixed limit used to cut off
// long texts while the driver was still typing them.)
const REPLY_GRACE_MS = 60000;
function expectedWorkMs(cmd) {
  if (cmd.op === 'type') {
    const chars = String(cmd.text ?? '').length;
    return Math.max(0, cmd.settleMs ?? 50) + chars * Math.max(0, cmd.delayMsMax ?? 85);
  }
  if (cmd.op === 'scrollGesture') return Math.max(0, cmd.durationMs ?? 0);
  return 0;
}

// Long-lived stdin/stdout JSON-RPC client for the native helper.
class BrowserInputClient {
  constructor(binPath) {
    this.binPath = binPath;
    this.child = null;
    this.buf = '';
    this.pending = new Map();
    this.seq = 0;
    this.closed = false;
    this.replyGraceMs = REPLY_GRACE_MS;   // see send()
  }

  async init() {
    if (this.child) return;
    if (process.platform !== 'darwin') {
      throw new Error(
        `browser-input (the OS input driver) runs on macOS only; ${process.platform} is not supported.`
      );
    }
    const buildHint = `Build it with: bash ${path.relative(ROOT, BUILD_SCRIPT)}`;
    if (!fs.existsSync(this.binPath)) {
      throw new Error(`browser-input binary not found at ${this.binPath}. ${buildHint}`);
    }
    this.closed = false;  // fresh spawn — clear any closed flag from a prior close()/exit
    this.buf = '';
    const child = spawn(this.binPath, [], { stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => this._onData(chunk));
    child.stderr.on('data', (chunk) => process.stderr.write(`[browser-input] ${chunk}`));
    // Each of these means the driver is gone. They need listeners: an 'error'
    // event nobody listens for is thrown by Node and takes the host process
    // down — a binary that cannot be executed, or a write to a helper that died.
    child.on('error', (err) => this._down(child, new Error(`browser-input could not be started (${err.message})`)));
    child.on('exit', (code, signal) => this._down(child, new Error(`browser-input exited (${signal ? `signal ${signal}` : `code ${code}`})`)));
    for (const stream of [child.stdin, child.stdout, child.stderr]) {
      stream.on('error', (err) => this._down(child, new Error(`browser-input stopped answering (${err.message})`)));
    }

    // Start-up checks. On failure, tear down the child we just spawned so a
    // failed init doesn't leak a browser-input process.
    try {
      await this.send({ op: 'ping' });
      // An older binary answers the same ops differently — in particular it
      // does not say which process is in front, which the input gate needs.
      const { version } = await this.send({ op: 'version' }).catch(() => ({ version: 0 }));
      if (!(version >= DRIVER_VERSION)) {
        throw new Error(`browser-input is version ${version || 'unknown'}, but this code needs version ${DRIVER_VERSION}. ${buildHint}`);
      }
      // Without permission the OS drops posted events without a word, so every
      // action would "succeed" and nothing would happen.
      const { trusted } = await this.send({ op: 'axtrusted' });
      if (trusted !== true) {
        throw new Error(
          'browser-input is not allowed to send input: grant Accessibility permission to the app that runs it ' +
          '(System Settings → Privacy & Security → Accessibility), then run again.'
        );
      }
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  // The helper `child` is gone: fail everything that was waiting on it.
  _down(child, err) {
    if (this.child !== child) return;   // a late event from a helper already replaced or closed
    this.closed = true;
    this.child = null;
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
  }

  _onData(chunk) {
    this.buf += chunk;
    let idx;
    while ((idx = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, idx).trim();
      this.buf = this.buf.slice(idx + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const id = msg.id;
      const p = this.pending.get(id);
      if (!p) continue;
      this.pending.delete(id);
      if (msg.ok) {
        p.resolve(msg.data || {});
      } else {
        // `code` and `data` say why and how far it got (the driver's guard).
        const err = new Error(msg.error || 'browser-input error');
        if (msg.code) err.code = msg.code;
        if (msg.data) err.data = msg.data;
        p.reject(err);
      }
    }
  }

  // Send one command and wait for its reply.
  //
  // Without `timeoutMs` the reply may take this.replyGraceMs (REPLY_GRACE_MS)
  // plus the time the op itself needs (see expectedWorkMs). If it still has not come, the helper is
  // wedged — or worse, still sending input nobody is waiting for — so it is
  // stopped and the failure is fatal. With an explicit `timeoutMs` the wait is
  // just given up (for an optional lookup whose answer the caller can do without).
  send(cmd, timeoutMs) {
    if (this.closed) return Promise.reject(new Error('browser-input is closed'));
    if (!this.child) return Promise.reject(new Error('browser-input not initialized'));
    const child = this.child;
    const id = String(++this.seq);
    const payload = JSON.stringify({ id, ...cmd }) + '\n';
    const soft = timeoutMs != null;
    const limit = soft ? timeoutMs : this.replyGraceMs + expectedWorkMs(cmd);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        if (soft) {
          this.pending.delete(id);
          reject(new Error(`browser-input timed out after ${limit}ms (op=${cmd.op})`));
          return;
        }
        try { child.kill(); } catch {}
        this._down(child, fatal(
          `aborted: browser-input did not answer within ${Math.round(limit / 1000)}s (op=${cmd.op}); the driver was stopped`
        ));
      }, limit);
      timer.unref?.();
      // Wrap settlers so the timer is always cleared, whether the reply arrives
      // via _onData, the helper going down, or close().
      const wrap = (fn) => (val) => { clearTimeout(timer); fn(val); };
      const settle = { resolve: wrap(resolve), reject: wrap(reject) };
      this.pending.set(id, settle);
      child.stdin.write(payload, (err) => {
        if (err && this.pending.delete(id)) settle.reject(err);
      });
    });
  }

  async close() {
    // Mark closed and reject any in-flight sends so awaiters don't hang past
    // shutdown.
    this.closed = true;
    const child = this.child;
    this.child = null;
    const err = new Error('browser-input is closed');
    for (const { reject } of this.pending.values()) reject(err);
    this.pending.clear();
    if (child) {
      try { child.stdin.end(); } catch {}
    }
  }
}

// ─── Where the page is on the screen ─────────────────────────────────────────
//
//     ┌──────────────────────────────────┐ ◀── window top
//     │   ▒▒▒▒▒ title / tabs / URL ▒▒▒▒▒  │
//     │   ▒▒▒▒▒▒▒▒▒ bookmarks ▒▒▒▒▒▒▒▒▒▒  │
//     ├──────────────────────────────────┤ ◀── origin: top-left of the visible page
//     │     ┌──────────────┐             │
//     │     │   target     │             │      a point (x, y) in CSS pixels from
//     │     └──────────────┘             │      that corner (a "viewport point")
//     └──────────────────────────────────┘
//
//   screen point = origin + (x, y) × zoom
//
// Units: a viewport point is in CSS pixels. The screen is measured in points
// (device-independent). One CSS pixel is `zoom` points, where zoom is
// the page zoom (Cmd +/−) times any pinch zoom — Chrome reports both. Leaving
// zoom out put every click off by the zoom factor: about 100 points at 125%.
//
// The origin comes from one of two places:
//   - the driver reads the web area's frame through the accessibility API —
//     the page's actual rectangle on screen, whatever toolbars, side panels or
//     docked DevTools surround it;
//   - when that is not available: the window's bounds from Chrome, with the
//     page taken to sit at the window's left edge, below everything that is
//     not page. This cannot see a panel docked to the left or below the page.

const positive = (v) => (Number.isFinite(v) && v > 0 ? v : 1);

// The visible page's size (CSS pixels), its top-left corner on screen, and the
// factors that turn a viewport point into a screen point. Recomputed for every
// dispatch: it changes when the user toggles the bookmarks bar, enters or
// leaves fullscreen, zooms, or moves the window.
async function pageOnScreen(session, opts = {}) {
  const client = session.client;
  // Raise the pinned target's window before measuring. Input lands on whatever
  // Chrome window is topmost at the screen point, so a popup/new tab we
  // followed (see Session.followActiveTab) must be foregrounded or the input
  // strikes the window behind it. It also gives the page the keyboard focus
  // back if the address bar had it. Best-effort.
  try { await client.Page.bringToFront(); } catch {}

  const metrics = await client.Page.getLayoutMetrics();
  // Prefer the `css*` variants on modern Chrome; fall back for older builds.
  const layout = metrics.cssLayoutViewport || metrics.layoutViewport || {};
  const visual = metrics.cssVisualViewport || metrics.visualViewport || {};
  const width = visual.clientWidth ?? layout.clientWidth;
  const height = visual.clientHeight ?? layout.clientHeight;
  if (!(width > 0) || !(height > 0)) {
    throw new Error('could not measure the visible page (the browser reported no viewport size)');
  }
  const zoom = positive(visual.zoom) * positive(visual.scale);

  let origin = await webAreaOrigin(opts.inputClient, opts.pid, width * zoom, height * zoom);
  let windowBounds = null;
  if (!origin) {
    try {
      const tabId = session._target?.id;
      const { windowId } = await client.Browser.getWindowForTarget(tabId ? { targetId: tabId } : {});
      ({ bounds: windowBounds } = await client.Browser.getWindowBounds({ windowId }));
    } catch (err) {
      throw new Error(`could not locate the browser window on screen (${err.message})`);
    }
    // Everything in the window that is not page is taken to be above it (title
    // bar, tabs, address bar, bookmarks). The page is NOT assumed to be inset
    // from the left: a width difference is a scrollbar, and that is on the right.
    origin = {
      x: windowBounds.left,
      y: windowBounds.top + Math.max(0, windowBounds.height - height * zoom),
      source: 'window-bounds',
    };
  }

  const geometry = { width, height, zoom, origin };

  // Set BROWSER_AGENT_DEBUG_COORDS=1 to dump the raw numbers behind each mapping.
  // Used to diagnose cursor-offset bugs on scaled / Retina / HiDPI displays.
  if (process.env.BROWSER_AGENT_DEBUG_COORDS) {
    console.error('[coords] ' + JSON.stringify({ ...geometry, windowBounds, visualViewport: visual }));
  }
  return geometry;
}

// The page's rectangle from the accessibility API, via the driver. A window
// with DevTools docked has more than one web area; the page is the one whose
// size is closest to the viewport Chrome reports.
async function webAreaOrigin(inputClient, pid, widthPts, heightPts) {
  if (!inputClient?.send || !pid) return null;
  let reply;
  try { reply = await inputClient.send({ op: 'webarea', pid }, 1000); } catch { return null; }
  const areas = (Array.isArray(reply?.areas) ? reply.areas : [])
    .map(a => ({ x: Number(a?.x), y: Number(a?.y), width: Number(a?.width), height: Number(a?.height) }))
    .filter(a => [a.x, a.y, a.width, a.height].every(Number.isFinite) && a.width > 0 && a.height > 0);
  if (!areas.length) return null;
  const miss = (a) => Math.abs(a.width - widthPts) + Math.abs(a.height - heightPts);
  areas.sort((a, b) => miss(a) - miss(b));
  return { x: areas[0].x, y: areas[0].y, source: reply.source || 'native-webarea' };
}

// A viewport point → the screen point the driver takes.
function toScreen(geometry, x, y) {
  return {
    x: geometry.origin.x + x * geometry.zoom,
    y: geometry.origin.y + y * geometry.zoom,
  };
}

// Translate a viewport point (CSS pixels from the top-left of the visible page)
// into a screen point. A point that is not on the visible page is refused: it
// would land on the browser's own toolbar, on another window, or on the Dock.
// `opts.inputClient` + `opts.pid` let the driver locate the page on screen.
async function pageToScreen(session, x, y, opts = {}) {
  const geometry = await pageOnScreen(session, opts);
  if (!(x >= 0 && x <= geometry.width && y >= 0 && y <= geometry.height)) {
    throw new Error(
      `the point (${Math.round(x)}, ${Math.round(y)}) is outside the visible page ` +
      `(${Math.round(geometry.width)} × ${Math.round(geometry.height)}); refusing to aim input there`
    );
  }
  return toScreen(geometry, x, y);
}

function jitterPause(humanize) {
  if (!humanize.enabled) return 0;
  const lo = Math.max(0, humanize.preClickPauseMsMin);
  const hi = Math.max(lo, humanize.preClickPauseMsMax);
  return lo === hi ? lo : lo + Math.floor(Math.random() * (hi - lo + 1));
}

// How the pointer travels: humanlike when humanize is on, otherwise at once.
function travel(humanize) {
  return {
    speedPxPerSec: humanize.enabled ? humanize.mouseSpeedPxPerSec : 1e9,
    jitterPx: humanize.enabled ? humanize.mouseJitterPx : 0,
  };
}

const within = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

// ─── Actions ─────────────────────────────────────────────────────────────────

// The controller asks for the new tab after reading the action's result.
// A person may have clicked while the page settled. Only attribute the tab
// if the driver confirms our gesture is still the last input on the Mac.
function tabAfterInput(watch, client) {
  if (!watch) return;
  return { openedTab: async () => {
    const id = await watch.openedTab();
    if (!id) return null;
    const idle = await client.send({ op: 'idle' }).catch(() => null);
    return idle?.userActive === false ? id : null;
  } };
}

async function click({ session, brief, ref, client, humanize }) {
  const pid = await browserPid(session);
  const refused = refusalClock(client, pid);
  const move = travel(humanize);
  const node = nodeByRef(brief, ref);

  // Aim, move, press. Whenever anything interrupts between aiming and pressing
  // — a person used the mouse, another app came forward, the driver declined at
  // the last instant — the whole thing starts again from a fresh measurement:
  // the element may have moved, and the pointer may be anywhere.
  for (;;) {
    try {
      await waitUntilSafeToSendInput(client, { pid });

      // The element's real, occlusion-checked hit-point: clickablePoint scrolls
      // the target in, reads its geometry from the live page and returns a point
      // that hit-tests to the target. It throws (non-fatal) when the element is
      // gone, off the visible page, or covered by an overlay.
      const pt = await clickablePoint({ session, brief, ref, scrollBarPts: await scrollBarPts(client) });

      // With humanize on, jitter the aim — enough that back-to-back clicks on
      // the same element don't land on identical pixels (a strong bot signal),
      // and never off the rectangle the point was chosen in.
      let aimX = pt.x, aimY = pt.y;
      if (humanize.enabled) {
        aimX = within(pt.x + (Math.random() - 0.5) * Math.min(pt.width, 8), pt.rect.x, pt.rect.x + pt.rect.width);
        aimY = within(pt.y + (Math.random() - 0.5) * Math.min(pt.height, 8), pt.rect.y, pt.rect.y + pt.rect.height);
      }
      const screen = await pageToScreen(session, aimX, aimY, { inputClient: client, pid });

      await client.send({ op: 'move', x: screen.x, y: screen.y, ...move, pid });

      const pause = jitterPause(humanize);
      if (pause > 0) await sleep(pause);

      const watch = await session.watchTabOpen?.(node?.role === 'link' ? node.url : undefined);
      // Last gate before the button goes down. If it had to wait, aim again.
      if (await waitUntilSafeToSendInput(client, { pid })) continue;

      // The click names its point: if the pointer is no longer there, the driver
      // moves it back before pressing, and it refuses outright unless the window
      // under that point belongs to our browser.
      watch?.dispatched();
      await client.send({
        op: 'click', button: 'left', x: screen.x, y: screen.y,
        moveSpeedPxPerSec: move.speedPxPerSec, moveJitterPx: move.jitterPx, pid,
      });
      return tabAfterInput(watch, client);
    } catch (err) {
      if (!isRefusal(err)) throw err;
      await refused.wait(err);
    }
  }
}

// hover: the real pointer travels onto the node and stays there, with no
// button pressed — what a person does to open a menu that opens on hover, or a
// tip. Aimed like a click, at a point of the node that nothing covers.
async function hover({ session, brief, ref, client, humanize }) {
  const pid = await browserPid(session);
  const refused = refusalClock(client, pid);
  const move = travel(humanize);
  for (;;) {
    try {
      await waitUntilSafeToSendInput(client, { pid });
      const pt = await clickablePoint({ session, brief, ref, scrollBarPts: await scrollBarPts(client) });
      const screen = await pageToScreen(session, pt.x, pt.y, { inputClient: client, pid });
      await client.send({ op: 'move', x: screen.x, y: screen.y, ...move, pid });
      // If the gate had to wait afterwards, the pointer may have been moved
      // meanwhile (by a person): aim again.
      if (await waitUntilSafeToSendInput(client, { pid })) continue;
      return;
    } catch (err) {
      if (!isRefusal(err)) throw err;
      await refused.wait(err);
    }
  }
}

// What a dialog is, in words, by Chrome's name for its type.
const DIALOG_NAMES = { alert: 'message', confirm: 'question to confirm', prompt: 'question', beforeunload: '"leave this page?" question' };
function dialogName(dialog) { return DIALOG_NAMES[dialog?.type] || 'dialog'; }

// Where a click may land to give an open dialog the keyboard: the middle of the
// browser window. The dialog's own buttons are not available (the page cannot be
// read or measured while it is open, and the accessibility tree has no web area
// then), but the window's bounds come from the browser itself, and the middle of
// a window is on the page, below where Chrome draws the dialog. The page is
// modal, so a click there reaches nothing but the dialog.
async function dialogFocusPoint(session) {
  const browser = await session._browserClient();
  const { windowId } = await browser.Browser.getWindowForTarget({ targetId: session._target.id });
  const { bounds } = await browser.Browser.getWindowBounds({ windowId });
  if (bounds.windowState === 'minimized') throw new Error('the browser window is minimized, so a dialog in it cannot be answered');
  return { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
}

// answer_dialog: answer the dialog the page is showing with the real keyboard,
// as a person does. Return presses its default button (OK, or Leave) and Escape
// cancels it; a question's text field has the suggested answer selected, so what
// is typed replaces it. Measured on macOS 27.2 with Chrome 159: the keys only
// reach the dialog after a real click in the window (Return, Space, Tab and
// Escape sent without one are ignored), so the click comes first.
async function answerDialog({ session, client, humanize, accept, text }) {
  const dialog = session.dialog;
  if (!dialog) throw new Error('no dialog is open');
  const answer = text == null ? null : String(text);
  if (answer != null && dialog.type !== 'prompt') throw new Error(`this ${dialogName(dialog)} takes no typed answer: leave text out`);
  if (answer != null && accept !== true) throw new Error('text is only typed when accepting: set accept to true, or leave text out');
  if (answer != null && HAS_LINE_BREAK.test(answer)) throw new Error('a dialog is answered in one line: a line break would press OK part-way through');
  const pid = await browserPid(session);
  const refused = refusalClock(client, pid);
  // Armed before the keys go out: a dialog can close the instant its key lands.
  const watching = session.watchDialogClose();
  try {
    for (;;) {
      try {
        await waitUntilSafeToSendInput(client, { pid });
        await focusPage(session);
        // The click that gives the dialog the keyboard. Aimed afresh, and the gate
        // checked again before the button goes down, as for any click.
        if (!session.dialog) throw new Error('the dialog closed before it could be answered');
        const at = await dialogFocusPoint(session);
        const move = travel(humanize);
        await client.send({ op: 'move', x: at.x, y: at.y, ...move, pid });
        const pause = jitterPause(humanize);
        if (pause > 0) await sleep(pause);
        if (await waitUntilSafeToSendInput(client, { pid })) continue;
        await client.send({ op: 'click', button: 'left', x: at.x, y: at.y, moveSpeedPxPerSec: move.speedPxPerSec, moveJitterPx: move.jitterPx, pid });
        if (answer != null) {
          // Select the whole field again (anything may have moved its cursor), so
          // that what is typed replaces it; an empty answer clears it.
          await client.send({ op: 'key', key: 'a', modifiers: ['cmd'], pid });
          if (answer) {
            await client.send({
              op: 'type', text: answer, pid,
              delayMsMin: humanize.enabled ? humanize.keystrokeDelayMsMin : 0,
              delayMsMax: humanize.enabled ? humanize.keystrokeDelayMsMax : 0,
            });
          } else {
            await client.send({ op: 'key', key: 'backspace', pid });
          }
        }
        await client.send({ op: 'key', key: accept === true ? 'return' : 'escape', pid });
        break;
      } catch (err) {
        if (!isRefusal(err)) throw err;
        await refused.wait(err);
      }
    }
    // The dialog's allowance to close starts here, once its key has gone out.
    const outcome = await watching.answered();
    return { dialog: dialog.type, accepted: outcome ? outcome.accepted : accept === true, text: outcome ? outcome.text : (answer || '') };
  } finally {
    watching.stop();
  }
}

// The file upload_file may give, as its real path: a file in the upload folder
// (upload.dir), named as it is there. Anything else is refused — a path that
// climbs out of the folder, a link that points out of it, a folder, a file that
// is not there — because the page this goes to may be anyone's, and a page can
// talk the model into naming any file on the computer.
function uploadPath(dir, name) {
  if (!dir) {
    throw new Error('uploading is off: set upload.dir, in your own settings file, to the folder files may be uploaded from');
  }
  let root;
  try { root = fs.realpathSync(path.resolve(String(dir))); }
  catch { throw new Error(`the upload folder ${dir} does not exist`); }
  const listing = () => {
    try {
      const names = fs.readdirSync(root, { withFileTypes: true }).filter(e => e.isFile()).map(e => e.name).sort();
      return names.length ? ` Files in the upload folder: ${names.join(', ')}` : ' The upload folder is empty.';
    } catch { return ''; }
  };
  const wanted = String(name ?? '').trim();
  if (!wanted) throw new Error(`upload_file needs the name of a file in the upload folder.${listing()}`);
  let real;
  try { real = fs.realpathSync(path.resolve(root, wanted)); }
  catch { throw new Error(`there is no file "${wanted}" in the upload folder.${listing()}`); }
  if (real === root || !real.startsWith(root + path.sep)) throw new Error(`"${wanted}" is not in the upload folder.${listing()}`);
  if (!fs.statSync(real).isFile()) throw new Error(`"${wanted}" is not a file.${listing()}`);
  return real;
}

// upload_file: name the file the next file chooser gets (Chrome hands the
// chooser to the session instead of showing one; see Session._watch), then
// click what opens it with the real mouse. Whether a chooser did open, and took
// the file, is read by the controller once the page has been read again.
async function uploadFile({ session, brief, ref, file, client, humanize, uploadDir }) {
  const real = uploadPath(uploadDir, file);
  if (typeof session.handOverFiles !== 'function') throw new Error('this session cannot give files to the browser');
  session.handOverFiles([real]);
  const clicked = await click({ session, brief, ref, client, humanize });
  return { ...clicked, file: path.basename(real) };
}

// Wait for `work` (a navigation), but not past a "leave this page?" question:
// the navigation goes on only once it is answered (see Session.untilDialog).
async function unlessAsked(session, work) {
  if (typeof session.untilDialog !== 'function') return { value: await work };
  return session.untilDialog(work);
}

// read_text returns the full text of a ref. It sends no input and runs no page
// JS, so nothing about it is observable to the page.
// Fast path: a field returns its value; any other node with an accessible name
// already carries its full text in node.name from the AX tree extract.
// Fallback: bare containers (no AX name) are read via DOM.getOuterHTML and
// tag-stripped to plain text.
async function readText({ session, brief, ref }) {
  const node = nodeByRef(brief, ref);
  if (!node) throw new Error(`node ${ref} not found in brief`);

  // A closed dropdown: what is chosen, and everything there is to choose from
  // (the listing shows only as many choices as fit on its line).
  if (Array.isArray(node.options) && node.options.length) {
    const chosen = node.value != null && node.value !== '' ? `chosen: ${node.value}\n` : '';
    return { text: `${chosen}choices:\n${node.options.map(o => `- ${o}`).join('\n')}` };
  }
  // A field's text is what is typed in it; its name is only its label. (A
  // password's value was already replaced with a placeholder by the extractor.)
  if (node.value != null && node.value !== '') {
    return { text: String(node.value) };
  }
  if (typeof node.name === 'string' && node.name.trim()) {
    return { text: node.name };
  }

  const backendNodeId = brief.lookup?.[ref];
  if (typeof backendNodeId === 'number') {
    try {
      const { outerHTML } = await session.client.DOM.getOuterHTML({ backendNodeId });
      const text = htmlToPlainText(outerHTML);
      if (text) return { text };
    } catch {}
  }
  return { text: '' };
}

function htmlToPlainText(html) {
  return html
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<(?:[^>"']|"[^"]*"|'[^']*')*>/g, ' ')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const HAS_LINE_BREAK = /[\r\n]/;

// ─── Where the keyboard is ───────────────────────────────────────────────────
// Keys go to whatever has the keyboard focus, and that is not always the thing
// that was clicked: a page can answer a click, or a shortcut, by moving the
// focus somewhere else. (Gmail's To field moves it out of the box on Select
// All, which there selects the recipient chips.) So before text is typed,
// Chrome is asked where the focus is. Its accessibility tree marks the one node
// that has it (`focused` — the mark behind "(focused)" in the page listing) and
// says whether that node takes text (`editable`). Nothing runs in the page.

const axState = (axNode, name) => (axNode?.properties || []).find(p => p.name === name)?.value?.value;

// Is the keyboard focus on this node, or on something inside it? true or false;
// null when Chrome cannot say (no such node any more, a tree that cannot be
// read), and then the caller goes on as it would have without asking.
async function focusIsIn(session, backendNodeId) {
  if (!Number.isInteger(backendNodeId)) return null;
  try {
    const { nodes } = await session.client.Accessibility.queryAXTree({ backendNodeId });
    return Array.isArray(nodes) ? nodes.some(n => axState(n, 'focused') === true) : null;
  } catch { return null; }
}

const takesText = (axNode) => ['plaintext', 'richtext'].includes(axState(axNode, 'editable'));

// What has the keyboard focus, anywhere on the page: { takesText, label }.
// null when nothing has it but the page itself (a document reports itself
// focused when no element is), and undefined when Chrome cannot say.
async function focusedElement(session) {
  try {
    const { Accessibility, Page } = session.client;
    // Each frame keeps its own tree; one that cannot be read (it belongs to
    // another site's process) is not one this session types into either.
    const frames = [];
    const walk = (tree) => { if (tree?.frame?.id) frames.push(tree.frame.id); for (const child of tree?.childFrames || []) walk(child); };
    walk((await Page.getFrameTree()).frameTree);
    for (const frameId of frames) {
      let nodes;
      try { ({ nodes } = await Accessibility.getFullAXTree({ frameId })); } catch { continue; }
      // A document counts only when it is itself editable (an editor's frame in design mode).
      const held = (nodes || []).find(n => axState(n, 'focused') === true && (n.role?.value !== 'RootWebArea' || takesText(n)));
      if (!held) continue;
      const name = String(held.name?.value ?? '').replace(/\s+/g, ' ').trim();
      return { takesText: takesText(held), label: `${held.role?.value || 'something'}${name ? ` ${JSON.stringify(name)}` : ''}` };
    }
    return null;
  } catch { return undefined; }
}

// ─── Reading back what was typed ─────────────────────────────────────────────
// A field can end up holding something other than the keys that were sent.
// Measured on Gmail: autocorrect turned "crumblers," into "crumbles," as the
// comma went in, twice in the same place, while every key arrived. A field
// that imposes a format (a phone number), or turns text into chips, changes
// it too. So once the text has gone in, Chrome is asked what the field holds —
// the accessibility tree's value, the one the listing shows — and when the
// text as typed is not in it, the answer says where it differs. Spacing is
// compared as single spaces: a rich-text field reports line breaks and runs of
// spaces as the page draws them, not as they were typed. A password field is
// never read back (the extractor marks it `secret`).

const oneSpaced = (s) => String(s).replace(/\s+/g, ' ').trim();

// What the field holds now, or null when Chrome cannot say.
async function fieldText(session, backendNodeId) {
  if (!Number.isInteger(backendNodeId)) return null;
  try {
    const { nodes } = await session.client.Accessibility.getPartialAXTree({ backendNodeId, fetchRelatives: false });
    const node = (nodes || []).find(n => n.backendDOMNodeId === backendNodeId) || nodes?.[0];
    const value = node?.value?.value;
    return typeof value === 'string' ? value : null;
  } catch { return null; }
}

// The word of `s` that position i falls in (s is single-spaced).
function wordAt(s, i) {
  if (s[i] === ' ' && i > 0) i -= 1;
  let start = i;
  while (start > 0 && s[start - 1] !== ' ') start -= 1;
  let end = i;
  while (end < s.length && s[end] !== ' ') end += 1;
  return s.slice(start, end);
}

// How what the field holds differs from what was typed; null when the typed
// text is in it, whole and in one piece.
function howItDiffers(typed, held) {
  const t = oneSpaced(typed);
  const h = oneSpaced(held);
  if (!t || h.includes(t)) return null;
  if (!h) return 'the field is empty';
  // The longest beginning of the typed text that the field does hold (every
  // shorter beginning is in it too, so it can be found by halving).
  let found = 0;
  let missing = t.length;
  while (missing - found > 1) {
    const mid = (found + missing) >> 1;
    if (h.includes(t.slice(0, mid))) found = mid; else missing = mid;
  }
  if (found === 0) return 'none of it is in the field';
  const at = h.indexOf(t.slice(0, found)) + found;
  const typedWord = wordAt(t, found);
  if (at >= h.length) return `it stops before ${JSON.stringify(typedWord)}`;
  return `where ${JSON.stringify(typedWord)} was typed, it has ${JSON.stringify(wordAt(h, at))}`;
}

async function type({ session, brief, ref, text, client, humanize, clear, submit }) {
  const pid = await browserPid(session);
  const refused = refusalClock(client, pid);
  const node = nodeByRef(brief, ref);
  const backendNodeId = brief.lookup?.[ref];
  text = String(text ?? '');
  let typedInField = null;   // where the keyboard was when the text went in

  // Half of a two-part character (a cut-off emoji) cannot be typed, and cannot
  // even be handed to the driver: it reads the line as broken, answers nobody,
  // and the wait for that answer ended the session a minute later.
  if (!text.isWellFormed()) {
    throw new Error('the text ends or breaks in the middle of a character (half of an emoji or symbol): send the whole character');
  }

  // A line break is typed as the Enter key, as on a keyboard. In a field that
  // holds several lines that starts a new line. In a single-line field it
  // submits the form half-way through the text, and the rest would be typed
  // into whatever comes next — so that is refused before anything is typed.
  if (HAS_LINE_BREAK.test(text) && node?.multiline !== true) {
    throw new Error(
      `the text contains a line break, and ${ref} is not a multi-line field: Enter there submits it. ` +
      'Type one line (use submit to press Enter after it), or choose a multi-line field'
    );
  }

  const keys = {
    delayMsMin: humanize.enabled ? humanize.keystrokeDelayMsMin : 0,
    delayMsMax: humanize.enabled ? humanize.keystrokeDelayMsMax : 0,
  };
  const focusPauseMs = Math.max(humanize.enabled ? humanize.postFocusPauseMs : 0, 60);

  for (;;) {
    try {
      // Focus by a real click, then type. CDP's DOM.focus is faster but it
      // bypasses focus side effects (selection clearing, value committing) that
      // real keyboard focus triggers — which defeats the point of OS-level
      // input. click() runs its own gate and aims afresh each time round.
      await click({ session, brief, ref, client, humanize });
      // Settle after focus is a correctness concern, not humanization: Chrome needs
      // a beat to commit focus before the first keystroke, or that char is dropped.
      // Floor it even when humanize is off so disabling humanize can't reintroduce
      // the missed-first-character race.
      await sleep(focusPauseMs);
      // If anything interrupted since the click, the focus may be elsewhere: click again.
      if (await waitUntilSafeToSendInput(client, { pid })) continue;

      // Did the click put the keyboard in the field? (See "Where the keyboard is".)
      let inField = await focusIsIn(session, backendNodeId);
      let selected = false;   // the field's text is selected, to be replaced

      // Replace existing content by default: select-all (Cmd+A) so the typing below
      // overwrites the selection. Gated to text-input roles so a misfired clear on a
      // non-text element can't trigger a page-wide selection — and, for the same
      // reason, not pressed when the keyboard is known to be somewhere else.
      if (clear !== false && isTextInput(node) && inField !== false) {
        await client.send({ op: 'key', key: 'a', modifiers: ['cmd'], pid });
        selected = true;
        // The Cmd modifier release needs to propagate before we type, or the
        // first character is read as a chord (Cmd+letter) and lost. Floor this even
        // when humanize is off — it's the dominant cause of the dropped first char.
        await sleep(Math.max(humanize.enabled ? humanize.postClearPauseMs : 0, 60));
        if (await waitUntilSafeToSendInput(client, { pid })) continue;

        // A page may keep Select All for itself and move the keyboard out of the
        // field. Then nothing in the field was selected, and the text typed next
        // would go wherever the keyboard went.
        if (inField === true && (await focusIsIn(session, backendNodeId)) === false) {
          if (typeof node?.value === 'string' && node.value !== '') {
            throw new Error(
              `nothing was typed: ${ref} holds text, and on this page Select All moves the keyboard cursor out of the field ` +
              'instead of selecting that text, so it cannot be replaced this way. ' +
              'Type with clear:false to add to what is there, or remove the old text first'
            );
          }
          // The field is empty, so there was nothing to replace: put the keyboard back and type.
          selected = false;
          await click({ session, brief, ref, client, humanize });
          await sleep(focusPauseMs);
          if (await waitUntilSafeToSendInput(client, { pid })) continue;
          inField = await focusIsIn(session, backendNodeId);
        }
      }

      // The keyboard is not in the field. If the page sent it to another place
      // that takes text (a search box that opens over the page, an editor that
      // draws its own), the text belongs there, as it would for a person. If it
      // is anywhere else, or nowhere, the letters would reach the page as key
      // presses — on some pages those are commands — so nothing is typed.
      if (inField === false) {
        const held = await focusedElement(session);
        if (held !== undefined && !held?.takesText) {
          throw new Error(
            `nothing was typed: clicking ${ref} did not put the keyboard cursor in it ` +
            `(${held ? `the cursor is on ${held.label}` : 'nothing on the page has it'}). ` +
            'Letters sent now would reach the page as key presses, not as text. ' +
            'Read the page and type into the field that takes the text'
          );
        }
      }

      typedInField = inField;
      if (text !== '') await client.send({ op: 'type', text, ...keys, pid });
      // Nothing to type, and what the field held is selected: the request is
      // to empty it. (Select All alone left the old text where it was, and the
      // answer said "typed" all the same.)
      else if (selected) await client.send({ op: 'key', key: 'backspace', pid });
      break;
    } catch (err) {
      if (!isRefusal(err)) throw err;
      const typed = Number(err.data?.typed) || 0;
      if (typed > 0) {
        // Part of the text is in the field. Typing the rest blind — or all of it
        // again — would corrupt it, so the model is told exactly how far it got.
        const total = Number(err.data?.total) || text.length;
        throw new Error(
          `typing stopped after ${typed} of ${total} characters because the browser was no longer in front ` +
          `(${appLabel(err.data?.front)} came forward). Read the page to see what the field holds before typing again`
        );
      }
      await refused.wait(err);   // nothing was typed: go round again from the click
    }
  }

  // Did the text arrive as typed? Asked only of the field the keyboard was in
  // (see "Reading back what was typed"), and before Enter, which may empty it.
  let differs = null;
  if (typedInField === true && !node?.secret) {
    const held = await fieldText(session, backendNodeId);
    // Asked to hold nothing (an empty text over what was there): it must be empty.
    if (held !== null) differs = text === '' && clear !== false ? (oneSpaced(held) ? 'the field still holds text' : null) : howItDiffers(text, held);
  }

  // submit:true presses Enter to run the field's default action (search,
  // single-field form). It is its own option because it saves the model a
  // separate press turn, which smaller models routinely forget — leaving them
  // re-typing a query that never executes. Not when the field does not hold
  // what was typed: Enter would send something the model did not write (a
  // search for a changed word, a message with a dropped line), and it is told
  // only afterwards. The answer says Enter was held back.
  if (submit && !differs) return press({ key: 'Enter', client, session });
  return differs ? { differs } : undefined;
}

// How far one scroll goes, in CSS pixels, and which way. `amount` must be a
// positive number; left out, it is 85% of the visible page in that direction,
// so consecutive scrolls overlap a little. An amount larger than the whole
// document cannot scroll any further than the document's end, so it is cut
// back to the document's size (when the browser reports one).
function scrollDistance(direction, amount, { width, height, contentWidth, contentHeight }) {
  const dir = String(direction || '').toLowerCase();
  const vertical = dir === 'up' || dir === 'down';
  if (!vertical && dir !== 'left' && dir !== 'right') {
    throw new Error(`unknown scroll direction "${direction}" (expected: up, down, left, right)`);
  }
  let distance;
  if (amount == null) {
    distance = Math.round((vertical ? height : width) * 0.85);
  } else {
    if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
      throw new Error('scroll amount must be a positive number of pixels (leave it out to scroll by most of a screen)');
    }
    const whole = vertical ? contentHeight : contentWidth;
    distance = Number.isFinite(whole) && whole > 0 ? Math.min(amount, whole) : amount;
  }
  return { dir, vertical, distance };
}

// Distance and direction → wheel deltas for the driver, in screen points. NOTE:
// the wheel sign is the OS gesture direction, the opposite of the DOM wheel
// convention (where a positive deltaY scrolls down): a negative value scrolls
// the page content down or to the right.
function wheelDeltas({ dir, vertical, distance }, scale) {
  const d = Math.round(distance * scale);
  const sign = dir === 'down' || dir === 'right' ? -1 : 1;
  return vertical ? { dx: 0, dy: sign * d } : { dx: sign * d, dy: 0 };
}

// The window of the frame a listed node is in (its innermost frame), as a box on
// the page with what placeFrames measured of its scrolling; null for a node of
// the page itself.
function frameWindowOf(brief, ref) {
  const node = [...(brief?.elements || []), ...(brief?.text || []), ...(brief?.regions || [])].find(n => n.ref === ref);
  const frames = readingFlowOf(node)?.frames || [];
  return frames.length ? frames[frames.length - 1] : null;
}

async function scroll({ session, brief, ref, direction, amount, client, humanize }) {
  const pid = await browserPid(session);
  const refused = refusalClock(client, pid);
  const move = travel(humanize);
  const frame = ref ? frameWindowOf(brief, ref) : null;

  for (;;) {
    try {
      await waitUntilSafeToSendInput(client, { pid });

      // Measured now, not taken from the snapshot: a second scroll against the
      // same listing would otherwise aim with an out-of-date scroll offset.
      const geometry = await pageOnScreen(session, { inputClient: client, pid });
      // The wheel goes to whatever is under the pointer. Without a ref that is
      // the middle of the visible page; with one, a point of that node (aimed
      // as a click is), so that what scrolls there scrolls: its frame, or a box
      // with a scroll bar of its own. In a frame, "most of a screen" is most of
      // the frame's window.
      let at = { x: geometry.width / 2, y: geometry.height / 2 };
      if (ref) {
        const pt = await clickablePoint({ session, brief, ref, scrollBarPts: await scrollBarPts(client) });
        at = { x: pt.x, y: pt.y };
      }
      const area = frame?.scroll
        ? { width: frame.width, height: frame.scroll.windowHeight, contentHeight: frame.scroll.above + frame.scroll.windowHeight + frame.scroll.below }
        : { ...geometry, ...await contentSize(session) };
      const step = scrollDistance(direction, amount, area);
      const { dx, dy } = wheelDeltas(step, geometry.zoom);

      // Park the cursor over that point first.
      const centre = toScreen(geometry, at.x, at.y);
      await client.send({ op: 'move', x: centre.x, y: centre.y, ...move, pid });

      if (await waitUntilSafeToSendInput(client, { pid })) continue;   // interrupted: measure again

      // The wheel op names the point too: the driver puts the pointer back if it
      // strayed, and stops the gesture if it is moved away part-way.
      const wheel = humanize.enabled
        ? { op: 'scrollGesture', durationMs: humanize.scrollDurationMs, jitterPx: humanize.scrollJitterPx }
        : { op: 'scroll' };
      await client.send({
        ...wheel, dx, dy, x: centre.x, y: centre.y,
        moveSpeedPxPerSec: move.speedPxPerSec, moveJitterPx: move.jitterPx, pid,
      });
      return;
    } catch (err) {
      if (!isRefusal(err)) throw err;
      // Part of the scroll went out before it was stopped: the page has moved,
      // and the page read that follows shows where it is. Not an error.
      if (doneBeforeRefusal(err) > 0) return;
      await refused.wait(err);
    }
  }
}

// The size of the whole document, in CSS pixels (best-effort).
async function contentSize(session) {
  try {
    const m = await session.client.Page.getLayoutMetrics();
    const c = m.cssContentSize || m.contentSize || {};
    return { contentWidth: c.width, contentHeight: c.height };
  } catch {
    return {};
  }
}

// The tool definition (lib/actions.js) and most models use the DOM spelling of
// key names — ArrowDown, Escape, Space. The driver has its own, shorter names
// and lowercases whatever it is given, so only the genuine aliases are listed.
const KEY_ALIASES = {
  arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right',
  spacebar: 'space', return: 'enter', esc: 'escape',
};
function driverKey(key) {
  const raw = String(key ?? '');
  if (raw === ' ') return 'space';
  const name = raw.trim().toLowerCase();
  return KEY_ALIASES[name] || name;
}

// The driver's names for the keys press can hold down (see MODIFIERS in
// lib/actions.js).
const DRIVER_MODIFIERS = { Shift: 'shift', Control: 'ctrl', Option: 'alt', Command: 'cmd' };

// Which key combinations go to the page.
//
// The Mac hands some combinations to the app or to the system instead of to
// the page, and those are refused:
//   - Command with any key but the ones that edit or move inside a field or the
//     page — a (select all), z (undo), the arrow keys and Backspace; and, with
//     Shift as well, z (redo) and the arrow keys (select to the end of the
//     line or of the text). Command with anything else is a command to Chrome
//     or to the Mac: quit, close the tab, open a window, hide, paste whatever
//     is on the clipboard into the page. That includes two that the first list
//     let through with Shift added: Command+Shift+a searches Chrome's tabs, and
//     Command+Shift+Backspace opens "Delete browsing data". Command together
//     with Control or Option is one too: switching tabs, the window that
//     force-quits apps.
//   - Control with Tab switches tabs; Control with an arrow switches desktops
//     or opens Mission Control.
// Shift and Option go with anything. (The tools for tabs and pages do what the
// refused combinations would do to Chrome.) Returns why a combination is
// refused, or null.
const ARROW_KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
const COMMAND_KEYS = new Set(['a', 'z', ...ARROW_KEYS, 'Backspace']);
const COMMAND_SHIFT_KEYS = new Set(['z', ...ARROW_KEYS]);
function comboRefusal(key, modifiers = []) {
  const held = new Set(modifiers || []);
  const k = /^[A-Za-z]$/.test(key) ? key.toLowerCase() : key;
  const combo = [...(modifiers || []), key].join('+');
  if (held.has('Command')) {
    if (held.has('Control') || held.has('Option')) {
      return `${combo} is a command to Chrome or the Mac (switching tabs, force-quitting apps), not to the page`;
    }
    if (!(held.has('Shift') ? COMMAND_SHIFT_KEYS : COMMAND_KEYS).has(k)) {
      return `${combo} is a command to Chrome or the Mac (quitting, closing, opening windows, pasting what is on the clipboard), not to the page. ` +
        'Command works only with a, z, the arrow keys and Backspace (with Shift too: only z and the arrow keys); use the tools for tabs and pages';
    }
  }
  if (held.has('Control') && (k === 'Tab' || /^Arrow/.test(k))) {
    return `${combo} switches tabs or desktops, not something on the page; use switch_tab for tabs`;
  }
  return null;
}

async function press({ key, modifiers, client, session }) {
  const name = driverKey(key);
  if (!name) throw new Error('press requires a key');
  const refusal = comboRefusal(key, modifiers);
  if (refusal) throw new Error(refusal);
  const held = (modifiers || []).map(m => DRIVER_MODIFIERS[m]).filter(Boolean);
  const pid = await browserPid(session);
  const refused = refusalClock(client, pid);
  for (;;) {
    try {
      const watch = await session.watchTabOpen?.();
      await waitUntilSafeToSendInput(client, { pid });
      // A key goes to whatever holds the keyboard focus in the window, and that
      // is not always the page: the address bar has it in a fresh window, and
      // keeps it after a person typed there. Hand it to the page first.
      await focusPage(session);
      watch?.dispatched();
      await client.send({ op: 'key', key: name, ...(held.length ? { modifiers: held } : {}), pid });
      return tabAfterInput(watch, client);
    } catch (err) {
      if (!isRefusal(err)) throw err;
      await refused.wait(err);
    }
  }
}

// Give the page the keyboard focus (and bring its tab and window forward).
// Page.bringToFront does both; measured: with the address bar focused, the page
// reports no focus and keys do not reach it — after this call they do.
async function focusPage(session) {
  try { await session.client.Page.bringToFront(); } catch {}
}

// Navigate. The load is Page.navigate, a browser command, not mouse or keyboard
// input, and nothing is typed in the address bar: a page cannot see what happens
// there, and a load started this way reaches the site looking like an address
// that was typed (no referrer, Sec-Fetch-Site: none, Sec-Fetch-User: ?1).
async function osNavigate({ session, url, addresses }) {
  // Validate the URL the same way navigate() does, so a bad URL — or one that
  // may not be opened — fails BEFORE anything is loaded. Returns the
  // normalized form.
  const normalized = normalizeUrl(url);
  await addresses.assertAllowed(normalized, 'open');

  // A page with changes it has not saved may ask whether to leave it. Then the
  // load waits for that answer, and so does nothing else here: the question is
  // the result (the controller shows it, and answer_dialog answers it).
  const outcome = await unlessAsked(session, navigate({ session, url: normalized }));
  if (outcome.dialog) return { dialog: outcome.dialog.type };
  // A new tab starts with the keyboard in the address bar; hand it to the page.
  await focusPage(session);
}

function create(opts = {}) {
  const binPath = opts.binPath || DEFAULT_BIN;
  const humanize = mergeHumanize(opts.humanize);
  // Built through the exported factory so tests can swap in a fake driver (see
  // createInputClient below) — there is still exactly one input path.
  const client = module.exports.createInputClient(binPath);
  // When the human is using the same machine, pause input while they're active
  // and resume once they've been idle for thresholdMs (see waitUntilSafeToSendInput).
  client.idleGuard = {
    enabled: opts.pauseOnUserInput !== false,
    // null: the Mac's double-click interval, read from the driver each time.
    thresholdMs: Number.isFinite(opts.userIdleMs) ? opts.userIdleMs : null,
  };
  // How long input may wait for Chrome to come back to the front before the run
  // ends; 0 (the default) waits for as long as it takes, and the run ends only
  // when Chrome has quit (see waitUntilSafeToSendInput's frontmost gate).
  client.frontmostTimeoutMs = Number.isFinite(opts.frontmostTimeoutMs) ? opts.frontmostTimeoutMs : DEFAULT_EXECUTOR.frontmostTimeoutMs;
  // Which addresses navigate and save_file may be given (see lib/address.js).
  const addresses = opts.addresses || createAddressPolicy({ allowLocal: opts.allowLocalAddresses === true });

  return {
    name: 'os',
    async init() { await client.init(); },
    async close() {
      await client.stepAside?.stop();
      await client.close();
    },
    // Start putting the browser away while the person uses the Mac, when
    // executor.stepAsideOnUserInput is on (see lib/step-aside.js). Returns the
    // watcher, or null when it is off. `beside` is the host's window that the
    // browser works next to, if there is one (see openBrowser).
    startStepAside(session, beside = null) {
      if (opts.stepAsideOnUserInput !== true) return null;
      if (client.stepAside) return client.stepAside;
      const placeNow = () => beside?.place?.() || null;
      let placed = Boolean(placeNow());   // whether its window is beside the host's
      const seconds = Number.isFinite(opts.stepAsideResumeSeconds) && opts.stepAsideResumeSeconds >= 0
        ? opts.stepAsideResumeSeconds : DEFAULT_EXECUTOR.stepAsideResumeSeconds;
      client.stepAside = new StepAside({
        idle: () => client.send({ op: 'idle' }),
        beside: async () => {
          if (!placeNow()) return null;
          const front = (await client.send({ op: 'frontapp' }))?.pid;
          if (front !== beside.pid?.() && front !== await browserPid(session)) return 'elsewhere';
          return beside.busy?.() ? 'busy' : 'here';
        },
        hide: () => session.minimizeWindow?.(),
        // Beside the host's window as that is now, since the person may have moved it;
        // or, with nothing there, over all of the screen.
        restore: async ({ toFront, hidden }) => {
          const place = placeNow();
          if (place) await session.placeWindow?.(place);
          else if (hidden || placed) await session.restoreWindow?.();
          placed = Boolean(place);
          if (!toFront) return;
          const pid = await browserPid(session);
          if (pid) await client.send({ op: 'raise', pid }).catch(() => {});
        },
        resumeAfterMs: seconds * 1000,
        log: (line) => console.error(`[os] ${line}`),
      });
      client.stepAside.start();
      return client.stepAside;
    },
    get stepAside() { return client.stepAside || null; },
    // The driver binary, which also draws the menu bar icon (lib/status-icon.js).
    binPath,
    // Why input is being held back right now, or null: { reason: 'away',
    // secondsLeft } while the browser is put away for the person, or
    // { reason: 'not-frontmost' | 'user-active' } while the input gate waits
    // (with secondsLeft when it holds beside the host's window).
    holdState() {
      const aside = client.stepAside;
      if (aside?.away) return { reason: aside.hidden ? 'away' : 'user-active', secondsLeft: aside.secondsLeft };
      return client.holdReason ? { reason: client.holdReason } : null;
    },
    // Bring the Chrome this session controls to the front, by its process.
    // Returns whether there was such a process to bring forward.
    async toFront(session) {
      const pid = await browserPid(session);
      return pid ? (await client.send({ op: 'raise', pid }))?.raised === true : false;
    },
    // Give the front to the app with process id `to`: if this session's Chrome
    // has it now, or, with `always`, whichever app has it. Returns whether it
    // was given (false too when `to` is not an app: a shell, a process that is
    // gone).
    async stepBack(session, to, always = false) {
      if (!always) {
        const pid = await browserPid(session);
        if (!pid || (await client.send({ op: 'frontapp' }))?.pid !== pid) return false;
      }
      return (await client.send({ op: 'raise', pid: to }))?.raised === true;
    },
    // How long input the driver sent may take to reach the page before it has
    // plainly gone elsewhere: the Mac's double-click interval, the longest
    // the person's own Mac counts as one action (see the wait in lib/watch.js).
    async inputArrivalMs() { return (await userIdle(client))?.doubleClickMs ?? 0; },
    // One handler per action in lib/actions.js (read_page and wait are answered
    // upstream). Kept in their own object so an action name can never resolve
    // to a lifecycle method above.
    handlers: {
      click:  (args) => click({ ...args, client, humanize }),
      hover:  (args) => hover({ ...args, client, humanize }),
      type:   (args) => type({ ...args, client, humanize }),
      upload_file: (args) => uploadFile({ ...args, client, humanize, uploadDir: opts.uploadDir }),
      scroll: (args) => scroll({ ...args, client, humanize }),
      press:  (args) => press({ ...args, client }),
      answer_dialog: (args) => answerDialog({ ...args, client, humanize }),
      navigate: (args) => osNavigate({ ...args, addresses }),   // CDP Page.navigate
      // CDP history back (args carries session); a "leave this page?" question stops the wait.
      back:   async (args) => {
        const outcome = await unlessAsked(args.session, back(args));
        return outcome.dialog ? { dialog: outcome.dialog.type } : outcome.value;
      },
      // Not input — read/capture via session.client (CDP), not browser-input.
      read_text: (args) => readText(args),
      take_screenshot: (args) => screenshot({ ...args, encoding: opts.screenshot }),
      capture_burst: (args) => captureBurst({ ...args, encoding: opts.screenshot }),
      save_file: (args) => saveFile({ ...args, addresses }),
      get_files: (args) => getFiles(args),
    },
  };
}

module.exports = {
  create, DEFAULT_HUMANIZE, DEFAULT_BIN, waitUntilSafeToSendInput, pageToScreen, pageOnScreen,
  // exported for testing
  expectedWorkMs, REPLY_GRACE_MS, comboRefusal, uploadPath,
  // Builds the client that talks to the native browser-input helper. Exported
  // as a seam for the unit tests, which replace it with an in-process fake
  // driver so the real executor code runs with no binary, no Accessibility
  // permission and no real mouse or keyboard.
  createInputClient: (binPath) => new BrowserInputClient(binPath),
  BrowserInputClient,
};
