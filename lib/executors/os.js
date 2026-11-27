'use strict';

// OS executor — the project's only input path. Drives the real mouse cursor
// and keyboard via a long-lived `browser-input` native helper. Input is posted
// at the OS layer (CGEventPost on macOS, XTEST on Linux/X11), so in-page JS
// sees `isTrusted: true` events with real timing and (when configured)
// humanlike motion. This is the path designed to avoid bot detection.
//
// Requires:
//   - macOS, or Linux in an X11 session (Wayland sessions are not supported,
//     Xwayland included: XTEST does not reach the desktop there)
//   - The `browser-input` binary, built once via the platform's build.sh under
//     native/<macos|linux>/browser-input/build.sh
//   - macOS only: Accessibility permission for the calling process (Terminal,
//     Node, etc.) in System Settings → Privacy & Security → Accessibility
//
// Both helpers speak the same protocol — newline-delimited JSON over
// stdin/stdout — so everything below is platform-agnostic.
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
const { screenshot } = require('../screenshot');
const { saveFile } = require('../savefile');
const { getFiles } = require('../media');
const { BIN_PATH, BUILD_SCRIPT, ROOT, DRIVER_VERSION } = require('../driver');
const { createAddressPolicy } = require('../address');
const { DEFAULTS } = require('../config');

const path = require('path');

const DEFAULT_BIN = BIN_PATH;

// The defaults live in one place (lib/config.js); these are the same objects.
const DEFAULT_EXECUTOR = DEFAULTS.executor;
const DEFAULT_HUMANIZE = DEFAULT_EXECUTOR.humanize;

// Cursor lands roughly this many screen points above the page's top edge — i.e.
// over Chrome's address bar. The omnibox lives in browser chrome whose exact
// height varies (bookmarks bar, fullscreen); this is a look-right aim point that
// never clicks, so an approximate inset is all it needs.
const OMNIBOX_INSET_PX = 38;
// Min wait after Cmd+L before the first character is typed. The Cmd modifier
// release races the next keystroke in the input queue — too short and the first
// "h" of "https" arrives while Cmd is still held, triggering Cmd+H/Cmd+T. The
// old removed implementation used 200ms total but typed at 12–25ms gaps,
// leaving headroom for the chord race; we use 200ms here AND keep the type op
// at humanize.keystrokeDelayMsMin/Max (25–85ms) so the first char never races.
const POST_CMDL_PAUSE_MS = 200;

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
  return info?.name || info?.bundleId || info?.wmClass || 'unknown';
}

// Returns ms since the user last touched the real mouse/keyboard, or null if the
// helper can't report it. The helper subtracts the agent's own injected events,
// so this reflects the human only. null ⇒ caller should not block (fail open).
async function userIdleMs(client) {
  try {
    const state = await client.send({ op: 'idle' });
    const ms = state?.userIdleMs;
    return Number.isFinite(ms) ? ms : null;
  } catch {
    return null;
  }
}

const GATE_POLL_MS = 500;

// The input safety gate. Before sending any input we wait until BOTH are true:
// (1) the browser process this session controls (`opts.pid`) is the frontmost
// app, and (2) the human isn't actively using the machine. Either failing
// pauses (polling) and auto-resumes when it clears, so a user testing on their
// own machine can grab the mouse and the agent backs off instead of fighting
// them. With wait:false the gate aborts instead of pausing.
//
// Resolves true when it had to wait at all, false when input could go at once.
// A caller that had already aimed (moved the pointer, focused a field) uses
// that to aim again: after a pause nothing it measured can be trusted.
async function ensureInputSafe(client, opts = {}) {
  const pid = opts.pid;
  if (!Number.isInteger(pid) || pid <= 0) {
    throw fatal('aborted: the input gate was not told which browser process to wait for; refusing to send OS input');
  }
  const wait = opts.wait !== false;
  const pollMs = Math.max(100, opts.pollMs ?? client.gatePollMs ?? GATE_POLL_MS);
  const idle = client.idleGuard || { enabled: false, thresholdMs: 0 };
  // Bound how long we'll pause for Chrome to come back. A brief alt-tab resolves
  // well within this; staying non-frontmost for the whole window means Chrome
  // quit/crashed — pausing forever would hang the run, so we end it cleanly
  // (fatal). 0/unset disables the deadline (pause indefinitely).
  const frontmostTimeoutMs = Number.isFinite(client.frontmostTimeoutMs) ? client.frontmostTimeoutMs : 0;
  let notFrontSince = null;
  let announcedFront = false;
  let announcedIdle = false;
  let waited = false;

  for (;;) {
    // Gate 1 — our browser process must be frontmost.
    const info = await frontmostApp(client);
    if (info?.pid !== pid) {
      const front = appLabel(info);
      const which = Number.isInteger(info?.pid) && info.pid > 0 ? `${front}, process ${info.pid}` : front;
      if (!wait) {
        throw fatal(`aborted: the browser (process ${pid}) is not the frontmost app (foreground: ${which}); refusing to send OS-level input to another application`);
      }
      if (frontmostTimeoutMs > 0) {
        notFrontSince = notFrontSince ?? Date.now();
        if (Date.now() - notFrontSince > frontmostTimeoutMs) {
          throw fatal(`aborted: the browser (process ${pid}) has not been frontmost for ${Math.round(frontmostTimeoutMs / 1000)}s (foreground: ${which}); it likely quit or crashed`);
        }
      }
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

    // Gate 2 — the human must not be actively using the mouse/keyboard.
    if (idle.enabled) {
      const ms = await userIdleMs(client);
      if (ms !== null && ms < idle.thresholdMs) {
        if (!wait) {
          throw fatal(`aborted: user is actively using the machine (idle ${ms}ms < ${idle.thresholdMs}ms); refusing to send OS-level input`);
        }
        if (!announcedIdle) {
          console.error(`[os] user is active (idle ${ms}ms < ${idle.thresholdMs}ms); pausing until you stop.`);
          announcedIdle = true;
        }
        waited = true;
        await sleep(pollMs);
        continue;
      }
      if (announcedIdle) console.error('[os] user idle again; resuming.');
      announcedIdle = false;
    }

    // Both gates clear — safe to send input.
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
// for the browser to come forward); once the browser has been out of reach for
// executor.frontmostTimeoutMs the session ends, exactly as it does when the
// gate itself waits that long.
function refusalClock(client) {
  let since = null;
  let announced = false;
  return {
    async wait(err) {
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
// Per-key cost inside the driver beyond the humanized delay (the Linux helper
// sleeps twice per key to let the X server apply its key mapping).
const PER_KEY_OVERHEAD_MS = 10;
function expectedWorkMs(cmd) {
  if (cmd.op === 'type') {
    const chars = String(cmd.text ?? '').length;
    return Math.max(0, cmd.settleMs ?? 50) + chars * (Math.max(0, cmd.delayMsMax ?? 85) + PER_KEY_OVERHEAD_MS);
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
    if (process.platform !== 'darwin' && process.platform !== 'linux') {
      throw new Error(
        `browser-input (the OS input driver) runs on macOS and Linux (X11) only; ` +
        `${process.platform} is not supported.`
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
      const { version, wheel } = await this.send({ op: 'version' }).catch(() => ({ version: 0 }));
      // 'pixels' (macOS) or 'notches' (X11): see scrollByNotches.
      this.wheel = wheel || 'pixels';
      if (!(version >= DRIVER_VERSION)) {
        throw new Error(`browser-input is version ${version || 'unknown'}, but this code needs version ${DRIVER_VERSION}. ${buildHint}`);
      }
      // Without permission the OS drops posted events without a word, so every
      // action would "succeed" and nothing would happen.
      const { trusted } = await this.send({ op: 'axtrusted' });
      if (trusted !== true) {
        throw new Error(process.platform === 'darwin'
          ? 'browser-input is not allowed to send input: grant Accessibility permission to the app that runs it ' +
            '(System Settings → Privacy & Security → Accessibility), then run again.'
          : 'browser-input cannot send input in this session: it needs an X11 session (Wayland sessions are not supported).');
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
// (macOS; device-independent). One CSS pixel is `zoom` points, where zoom is
// the page zoom (Cmd +/−) times any pinch zoom — Chrome reports both. Leaving
// zoom out put every click off by the zoom factor: about 100 points at 125%.
//
// The origin comes from one of two places:
//   - macOS: the driver reads the web area's frame through the accessibility
//     API — the page's actual rectangle on screen, whatever toolbars, side
//     panels or docked DevTools surround it.
//   - otherwise: the window's bounds from Chrome, with the page taken to sit at
//     the window's left edge, below everything that is not page. This cannot
//     see a panel docked to the left or below the page.

// Linux only: XTEST takes physical pixels, so screen points are multiplied by
// the display's scale factor. Chrome exposes that only as devicePixelRatio,
// which also contains the page zoom; the zoom is divided back out. Cached per
// CDP client — the scale factor is stable within a session, and each uncached
// read is a (page-visible) Runtime.evaluate.
const _scaleFactorCache = new WeakMap();
async function displayScaleFactor(client, zoom) {
  if (process.platform !== 'linux') return 1;
  if (_scaleFactorCache.has(client)) return _scaleFactorCache.get(client);
  let factor = 1;
  try {
    const r = await client.Runtime.evaluate({ expression: 'window.devicePixelRatio', returnByValue: true });
    const v = r?.result?.value;
    if (typeof v === 'number' && Number.isFinite(v) && v > 0) factor = v / zoom;
  } catch {}
  _scaleFactorCache.set(client, factor);
  return factor;
}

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
  const pageZoom = positive(visual.zoom);
  const zoom = pageZoom * positive(visual.scale);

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

  const scaleFactor = await displayScaleFactor(client, pageZoom);
  const geometry = { width, height, zoom, scaleFactor, origin };

  // Set BROWSER_AGENT_DEBUG_COORDS=1 to dump the raw numbers behind each mapping.
  // Used to diagnose cursor-offset bugs on scaled / Retina / HiDPI displays.
  if (process.env.BROWSER_AGENT_DEBUG_COORDS) {
    console.error('[coords] ' + JSON.stringify({ ...geometry, windowBounds, visualViewport: visual }));
  }
  return geometry;
}

// macOS: the page's rectangle from the accessibility API, via the driver. A
// window with DevTools docked has more than one web area; the page is the one
// whose size is closest to the viewport Chrome reports.
async function webAreaOrigin(inputClient, pid, widthPts, heightPts) {
  if (process.platform !== 'darwin' || !inputClient?.send || !pid) return null;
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
    x: (geometry.origin.x + x * geometry.zoom) * geometry.scaleFactor,
    y: (geometry.origin.y + y * geometry.zoom) * geometry.scaleFactor,
  };
}

// Translate a viewport point (CSS pixels from the top-left of the visible page)
// into a screen point. A point that is not on the visible page is refused: it
// would land on the browser's own toolbar, on another window, or on the Dock.
// `opts.inputClient` + `opts.pid` let the driver locate the page on macOS.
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

async function click({ session, brief, ref, client, humanize }) {
  const pid = await browserPid(session);
  const refused = refusalClock(client);
  const move = travel(humanize);

  // Aim, move, press. Whenever anything interrupts between aiming and pressing
  // — a person used the mouse, another app came forward, the driver declined at
  // the last instant — the whole thing starts again from a fresh measurement:
  // the element may have moved, and the pointer may be anywhere.
  for (;;) {
    try {
      await ensureInputSafe(client, { pid });

      // The element's real, occlusion-checked hit-point: clickablePoint scrolls
      // the target in, reads its geometry from the live page and returns a point
      // that hit-tests to the target. It throws (non-fatal) when the element is
      // gone, off the visible page, or covered by an overlay.
      const pt = await clickablePoint({ session, brief, ref });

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

      // Last gate before the button goes down. If it had to wait, aim again.
      if (await ensureInputSafe(client, { pid })) continue;

      // The click names its point: if the pointer is no longer there, the driver
      // moves it back before pressing, and it refuses outright unless the window
      // under that point belongs to our browser.
      await client.send({
        op: 'click', button: 'left', x: screen.x, y: screen.y,
        moveSpeedPxPerSec: move.speedPxPerSec, moveJitterPx: move.jitterPx, pid,
      });
      return;
    } catch (err) {
      if (!isRefusal(err)) throw err;
      await refused.wait(err);
    }
  }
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

async function type({ session, brief, ref, text, client, humanize, clear, submit }) {
  const pid = await browserPid(session);
  const refused = refusalClock(client);
  const node = nodeByRef(brief, ref);
  text = String(text ?? '');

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
      await sleep(Math.max(humanize.enabled ? humanize.postFocusPauseMs : 0, 60));
      // If anything interrupted since the click, the focus may be elsewhere: click again.
      if (await ensureInputSafe(client, { pid })) continue;

      // Replace existing content by default: select-all (Cmd+A) so the typing below
      // overwrites the selection. Gated to text-input roles so a misfired clear on a
      // non-text element can't trigger a page-wide selection.
      if (clear !== false && isTextInput(node)) {
        const selectAllMod = process.platform === 'linux' ? 'ctrl' : 'cmd';
        await client.send({ op: 'key', key: 'a', modifiers: [selectAllMod], pid });
        // The Cmd/Ctrl modifier release needs to propagate before we type, or the
        // first character is read as a chord (Cmd+letter) and lost. Floor this even
        // when humanize is off — it's the dominant cause of the dropped first char.
        await sleep(Math.max(humanize.enabled ? humanize.postClearPauseMs : 0, 60));
        if (await ensureInputSafe(client, { pid })) continue;
      }

      await client.send({ op: 'type', text, ...keys, pid });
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

  // submit:true presses Enter to run the field's default action (search,
  // single-field form). It is its own option because it saves the model a
  // separate press turn, which smaller models routinely forget — leaving them
  // re-typing a query that never executes.
  if (submit) await press({ key: 'Enter', client, session });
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

// Distance and direction → wheel deltas for the driver, in screen units. NOTE:
// the wheel sign is the OS gesture direction, the opposite of the DOM wheel
// convention (where a positive deltaY scrolls down): a negative value scrolls
// the page content down or to the right.
function wheelDeltas({ dir, vertical, distance }, scale) {
  const d = Math.round(distance * scale);
  const sign = dir === 'down' || dir === 'right' ? -1 : 1;
  return vertical ? { dx: 0, dy: sign * d } : { dx: sign * d, dy: 0 };
}

async function scroll({ session, direction, amount, client, humanize }) {
  const pid = await browserPid(session);
  const refused = refusalClock(client);
  const move = travel(humanize);

  for (;;) {
    try {
      await ensureInputSafe(client, { pid });

      // Measured now, not taken from the snapshot: a second scroll against the
      // same listing would otherwise aim with an out-of-date scroll offset.
      const geometry = await pageOnScreen(session, { inputClient: client, pid });
      const content = await contentSize(session);
      const step = scrollDistance(direction, amount, { ...geometry, ...content });
      const { dx, dy } = wheelDeltas(step, geometry.zoom * geometry.scaleFactor);

      // Park the cursor over the centre of the visible page first: the wheel
      // goes to whatever is under the pointer.
      const centre = toScreen(geometry, geometry.width / 2, geometry.height / 2);
      await client.send({ op: 'move', x: centre.x, y: centre.y, ...move, pid });

      if (await ensureInputSafe(client, { pid })) continue;   // interrupted: measure again

      // The wheel op names the point too: the driver puts the pointer back if it
      // strayed, and stops the gesture if it is moved away part-way.
      const aimed = { x: centre.x, y: centre.y, moveSpeedPxPerSec: move.speedPxPerSec, moveJitterPx: move.jitterPx, pid };
      const gesture = humanize.enabled
        ? { op: 'scrollGesture', durationMs: humanize.scrollDurationMs, jitterPx: humanize.scrollJitterPx }
        : { op: 'scroll' };
      if (client.wheel === 'notches') {
        await scrollByNotches({ session, client, step, gesture, aimed });
      } else {
        await client.send({ ...gesture, dx, dy, ...aimed });
      }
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

// How far the page is scrolled along one axis, in CSS pixels.
async function scrollOffset(session, vertical) {
  const m = await session.client.Page.getLayoutMetrics();
  const v = m.cssVisualViewport || m.cssLayoutViewport || m.visualViewport || m.layoutViewport || {};
  return (vertical ? v.pageY : v.pageX) ?? 0;
}

// Wait for a scroll to come to rest: the offset read twice in a row with the
// same value. Browsers animate wheel scrolling, so the first reading after an
// event is usually mid-flight. Gives up after `tries` readings.
async function settledOffset(session, vertical, { everyMs = 40, tries = 50 } = {}) {
  let last = await scrollOffset(session, vertical);
  for (let i = 0; i < tries; i++) {
    await sleep(everyMs);
    const now = await scrollOffset(session, vertical);
    if (now === last) return now;
    last = now;
  }
  return last;
}

// Scrolling with a wheel that only turns in whole notches (X11).
//
// How far one notch moves the page is decided by the browser, and differs
// between versions and settings; guessing it too small makes every scroll
// overshoot, and what was skipped is never shown to the model. So it is
// MEASURED: the first notch is sent alone, the page's movement is read back,
// and the rest of the distance is sent as whole notches of that size (the
// driver rounds down, so the scroll never goes further than asked). The size is
// remembered for the session; a notch that moves nothing means the page is at
// its end in that direction, and there is nothing more to send.
const _notchSize = new WeakMap();   // CDP client → { vertical: px, horizontal: px }
async function scrollByNotches({ session, client, step, gesture, aimed }) {
  const axis = step.vertical ? 'vertical' : 'horizontal';
  const sign = step.dir === 'down' || step.dir === 'right' ? -1 : 1;
  const delta = (px, extra = {}) => (step.vertical ? { dx: 0, dy: sign * px, ...extra } : { dx: sign * px, dy: 0, ...extra });
  const sizes = _notchSize.get(session.client) || {};
  let remaining = step.distance;

  if (!(sizes[axis] > 0)) {
    const before = await settledOffset(session, step.vertical);
    await client.send({ op: 'scroll', ...delta(1), ...aimed });   // any distance is at least one notch
    const moved = Math.abs(await settledOffset(session, step.vertical) - before);
    if (!(moved > 0)) return;   // nothing moved: the end of the page (or nothing to scroll)
    sizes[axis] = moved;
    _notchSize.set(session.client, sizes);
    remaining -= moved;
  }
  if (remaining < sizes[axis]) return;   // less than one more notch: stop short rather than overshoot
  await client.send({ ...gesture, ...delta(Math.round(remaining), { notchPx: sizes[axis] }), ...aimed });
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

async function press({ key, client, session }) {
  const name = driverKey(key);
  if (!name) throw new Error('press requires a key');
  const pid = await browserPid(session);
  const refused = refusalClock(client);
  for (;;) {
    try {
      await ensureInputSafe(client, { pid });
      // A key goes to whatever holds the keyboard focus in the window, and that
      // is not always the page: the address bar keeps it after a URL was typed
      // there, and has it in a fresh window. Hand it to the page first.
      await focusPage(session);
      await client.send({ op: 'key', key: name, pid });
      return;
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

// ─── Omnibox-typing navigate (visible) ────────────────────────────────────────
//
// A prior attempt at visible omnibox typing was removed because of three failure
// modes: Cmd+L modifier-release racing the first keystroke (dropped chars +
// stray Cmd+T new tabs), and a "killed CDP target" mode that followed from a
// stray tab opening. This version brings the visible typing back by fixing each
// mode at the source:
//
//   1. Modifier-release race
//      • POST_CMDL_PAUSE_MS = 200ms gap between Cmd+L and the first typed char.
//      • type() runs at humanize.keystrokeDelayMsMin/Max (25–85ms), so even with
//        an unlucky scheduler the Cmd flag has fully cleared the input queue
//        before "h" lands.
//      • The native helper zeroes modifier flags on each key-up (main.swift),
//        so a chord can't persist *across* ops; only the in-op tail mattered.
//
//   2. Stray Cmd+T new tabs (consequence of #1)
//      • Same fix. With the modifier guaranteed released before typing, the
//        first character cannot be re-interpreted as a chord.
//
//   3. Killed CDP target
//      • Was a downstream consequence of #2: a stray tab opens, followActiveTab
//        repins the session, the old client closes. No stray tab → no repin.
//      • We additionally use CDP Page.navigate for the *actual* navigation, not
//        Enter, so omnibox autocomplete can't redirect us to a different URL
//        and there is no "Enter races load listener" timing concern. The typing
//        is purely visual; the load itself is page.js navigate() (Page.navigate),
//        which is a browser command, not mouse or keyboard input.
//
// Net visual: cursor glides to the address bar, Cmd+L highlights it, URL types
// in character-by-character, page loads. Net cost: the type animation runs in
// parallel with the navigation's existing load+idle wait, so wall-clock is
// dominated by the longer of (URL length × per-char delay) and the page load —
// often free against a real load.
//
// The typing leaves the keyboard focus in the address bar. osNavigate hands it
// back to the page when both the typing and the load are done.

async function typeUrlInOmnibox({ session, client, humanize, url, pid }) {
  // 1. Glide the real cursor up to the omnibox. Cosmetic; we never click there.
  await ensureInputSafe(client, { pid });
  const geometry = await pageOnScreen(session, { inputClient: client, pid });
  const top = toScreen(geometry, geometry.width / 2, 0);
  await client.send({ op: 'move', x: top.x, y: top.y - OMNIBOX_INSET_PX * geometry.scaleFactor, ...travel(humanize), pid });

  // 2. Cmd+L → focus the omnibox and select its current contents (Ctrl+L on
  //    Linux). The native helper presses+releases the modifier atomically; the
  //    sleep below covers the input-queue tail race against the next op.
  await ensureInputSafe(client, { pid });
  const omniboxMod = process.platform === 'linux' ? 'ctrl' : 'cmd';
  await client.send({ op: 'key', key: 'l', modifiers: [omniboxMod], pid });
  await sleep(POST_CMDL_PAUSE_MS);

  // 3. Type the URL. Uses the same humanized per-key delays as type() so the
  //    first character lands well after the Cmd release has propagated, and the
  //    rest cadence-matches the rest of the agent for a clean visual feel.
  await ensureInputSafe(client, { pid });
  await client.send({
    op: 'type',
    text: url,
    delayMsMin: humanize.enabled ? humanize.keystrokeDelayMsMin : 0,
    delayMsMax: humanize.enabled ? humanize.keystrokeDelayMsMax : 0,
    pid,
  });
}

// Navigate: when humanize.typeOmnibox is on, run the visible typing flow
// ALONGSIDE the real Page.navigate. The flow:
//   • Kick off the visible typing as a background promise.
//   • Fire Page.navigate immediately — the load wait inside navigate() runs
//     concurrently with the typing animation, so total wall-clock = max(load,
//     typing) rather than load + typing.
//   • Await both. The typing is wrapped in a soft-fail: a keystroke error must
//     never break a real navigation, so we log and continue.
//   • Hand the keyboard focus to the page.
async function osNavigate({ session, url, client, humanize, addresses }) {
  const visible = humanize.enabled && humanize.typeOmnibox !== false;

  // Validate the URL the same way navigate() does, so a bad URL — or one that
  // may not be opened — fails BEFORE anything is loaded or typed. Returns the
  // normalized form.
  const normalized = normalizeUrl(url);
  await addresses.assertAllowed(normalized, 'open');

  if (!visible) {
    await navigate({ session, url: normalized });
    await focusPage(session);
    return;
  }

  const pid = await browserPid(session);

  // Run the visible animation in parallel with the real navigation. If the
  // animation throws (driver refused, modifier race, etc.) we swallow it — the
  // navigation still happens via Page.navigate below. A fatal error is kept and
  // rethrown once the navigation has settled: the session must still end.
  let fatalError = null;
  const animation = typeUrlInOmnibox({ session, client, humanize, url: normalized, pid })
    .catch(err => {
      if (err?.fatal) fatalError = err;
      else if (process.env.BROWSER_AGENT_DEBUG_NAV) console.error(`[nav] omnibox typing skipped: ${err?.message || err}`);
    });

  // navigate() arms its own load listener before calling Page.navigate, so we
  // get its full load+idle wait — no listener race. Its outcome is kept so the
  // animation is always awaited too (the action must not return mid-animation,
  // with keys still going into the address bar).
  let navError = null;
  await Promise.all([navigate({ session, url: normalized }).catch(err => { navError = err; }), animation]);
  await focusPage(session);
  if (fatalError) throw fatalError;
  if (navError) throw navError;
}

function create(opts = {}) {
  const binPath = opts.binPath || DEFAULT_BIN;
  const humanize = mergeHumanize(opts.humanize);
  // Built through the exported factory so tests can swap in a fake driver (see
  // createInputClient below) — there is still exactly one input path.
  const client = module.exports.createInputClient(binPath);
  // When the human is using the same machine, pause input while they're active
  // and resume once they've been idle for thresholdMs (see ensureInputSafe).
  client.idleGuard = {
    enabled: opts.pauseOnUserInput !== false,
    thresholdMs: Number.isFinite(opts.userIdleMs) ? opts.userIdleMs : DEFAULT_EXECUTOR.userIdleMs,
  };
  // End the run if Chrome stays out of the foreground this long — it quit or
  // crashed — instead of pausing forever (see ensureInputSafe's frontmost gate).
  // Set executor.frontmostTimeoutMs: 0 to pause indefinitely.
  client.frontmostTimeoutMs = Number.isFinite(opts.frontmostTimeoutMs) ? opts.frontmostTimeoutMs : DEFAULT_EXECUTOR.frontmostTimeoutMs;
  // Which addresses navigate and save_file may be given (see lib/address.js).
  const addresses = opts.addresses || createAddressPolicy({ allowLocal: opts.allowLocalAddresses === true });

  return {
    name: 'os',
    async init() { await client.init(); },
    async close() { await client.close(); },
    // One handler per action in lib/actions.js (read_page and wait are answered
    // upstream). Kept in their own object so an action name can never resolve
    // to a lifecycle method above.
    handlers: {
      click:  (args) => click({ ...args, client, humanize }),
      type:   (args) => type({ ...args, client, humanize }),
      scroll: (args) => scroll({ ...args, client, humanize }),
      press:  (args) => press({ ...args, client }),
      navigate: (args) => osNavigate({ ...args, client, humanize, addresses }),   // visible omnibox-typing + CDP Page.navigate
      back:   (args) => back(args),         // CDP history back (args carries session)
      // Not input — read/capture via session.client (CDP), not browser-input.
      read_text: (args) => readText(args),
      take_screenshot: (args) => screenshot({ ...args, encoding: opts.screenshot }),
      save_file: (args) => saveFile({ ...args, addresses }),
      get_files: (args) => getFiles(args),
    },
  };
}

module.exports = {
  create, DEFAULT_HUMANIZE, DEFAULT_BIN, ensureInputSafe, pageToScreen, pageOnScreen,
  // exported for testing
  scrollDistance, wheelDeltas, expectedWorkMs, REPLY_GRACE_MS,
  // Builds the client that talks to the native browser-input helper. Exported
  // as a seam for the unit tests, which replace it with an in-process fake
  // driver so the real executor code runs with no binary, no Accessibility
  // permission and no real mouse or keyboard.
  createInputClient: (binPath) => new BrowserInputClient(binPath),
  BrowserInputClient,
};
