'use strict';

const { spawn, execFileSync } = require('child_process');
const { existsSync, mkdirSync, readlinkSync, readFileSync, writeFileSync, renameSync } = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const CDP = require('chrome-remote-interface');

// The isolated profile browser-agent launches Chrome with — kept separate from the
// user's everyday Chrome so the agent's session state never touches it.
const DEFAULT_PROFILE_DIR = path.join(os.homedir(), '.browser-agent', 'profile');

// Where Chrome is usually installed (macOS; this project runs nowhere else).
const CHROME_PATHS = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
  '/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev',
  '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
];

function findChromePath() {
  for (const p of CHROME_PATHS) {
    if (existsSync(p)) return p;
  }
  // Installed somewhere else: ask Spotlight for the app by its bundle id.
  try {
    const out = execFileSync(
      'mdfind',
      ['kMDItemCFBundleIdentifier == "com.google.Chrome" || kMDItemCFBundleIdentifier == "org.chromium.Chromium"'],
      { encoding: 'utf8' }
    );
    for (const app of out.split('\n').map(s => s.trim()).filter(Boolean)) {
      const name = path.basename(app, '.app');
      const exe = path.join(app, 'Contents', 'MacOS', name);
      if (existsSync(exe)) return exe;
    }
  } catch {}
  return null;
}

// The Chrome to start: the one that was named, or the one that is installed.
function chromeToStart(named) {
  const found = named || process.env.BROWSER_AGENT_CHROME_PATH || findChromePath();
  if (!found) {
    throw new Error(
      'Could not find Chrome. Install Google Chrome or set BROWSER_AGENT_CHROME_PATH / opts.executablePath.'
    );
  }
  return found;
}

async function isRunning(port = 9222) {
  try { await CDP.List({ port }); return true; } catch { return false; }
}

// Can we bind this TCP port on loopback right now? A free port for Chrome's
// --remote-debugging-port must be genuinely bindable, not merely "no CDP here"
// (isRunning false) — something non-CDP could still hold it.
function canBind(port) {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.once('listening', () => srv.close(() => resolve(true)));
    srv.listen(port, '127.0.0.1');
  });
}

// First bindable port at or after `start` (scanning a bounded range), for when
// the preferred debug port is already taken by a foreign process.
async function findFreePort(start = 9223, span = 100) {
  for (let p = start; p < start + span; p++) {
    if (await canBind(p)) return p;
  }
  throw new Error(`No free port found in ${start}..${start + span - 1}`);
}

function isControllablePageTarget(t) {
  if (!t || (t.type && t.type !== 'page')) return false;
  const url = t.url || '';
  return (
    url === '' ||
    url === 'about:blank' ||
    url.startsWith('http://') ||
    url.startsWith('https://') ||
    url.startsWith('chrome://newtab')
  );
}

async function waitForReady(port = 9222, maxMs = 10000) {
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (await isRunning(port)) return true;
    await new Promise(r => setTimeout(r, 200));
  }
  return false;
}

async function getTarget(opts = {}) {
  const port = opts.port || 9222;
  const targets = await CDP.List({ port });
  let pages = targets.filter(isControllablePageTarget);
  if (!pages.length) {
    // Chrome is running but has no open tabs (e.g. all were closed after launch).
    // Open a new tab rather than erroring — the agent needs somewhere to navigate.
    await CDP.New({ port });
    const refreshed = await CDP.List({ port });
    pages = refreshed.filter(isControllablePageTarget);
  }
  if (!pages.length) {
    throw new Error(
      `No page targets found on port ${port}. ` +
      'Is Chrome running with --remote-debugging-port?'
    );
  }
  if (opts.url) {
    const match = pages.find(t => t.url.includes(opts.url));
    if (!match) throw new Error(`No tab found matching URL: ${opts.url}`);
    return match;
  }
  if (pages.length > 1) {
    process.stderr.write(
      `[connect] ${pages.length} tabs open — targeting the one used most recently. ` +
      `Pass a URL via opts.url to be explicit.\n`
    );
  }
  // Chrome's /json/list comes most recently used first (measured: opening tabs
  // A, B, C lists C B A, and bringing A to the front moves it to the head), so
  // the first page is the tab that was in front last.
  return pages[0];
}

// ─── Which Chrome is ours ────────────────────────────────────────────────────
//
// "Our" Chrome is the one running on our profile directory. Chrome itself keeps
// a lock in that directory saying which process that is: `SingletonLock`, a
// symlink whose target is "<hostname>-<pid>". Reading it finds exactly that
// process and nothing else. (Searching every process's command line for the
// profile path, as this used to, also matched unrelated programs that merely
// mention the path — including ones belonging to other accounts.) The profile
// directory is private to the account, so nobody else can plant a lock there.

function commandForPid(pid) {
  return execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' });
}

function remoteDebuggingPortFromCommand(command = '') {
  const match = command.match(/(?:^|\s)--remote-debugging-port(?:=|\s+)(\d+)(?=\s|$)/);
  if (!match) return null;
  const port = Number(match[1]);
  return Number.isInteger(port) && port > 0 ? port : null;
}

// Does this command line belong to the main browser process of `userDataDir`?
// Helper processes (renderer, GPU, …) carry --type=…; the browser does not.
function isBrowserCommandFor(command, userDataDir) {
  if (/(?:^|\s)--type=/.test(command)) return false;
  const flag = `--user-data-dir=${userDataDir}`;
  const at = command.indexOf(flag);
  if (at < 0) return false;
  // The folder must end there, with another flag or nothing after it: "…/profile"
  // must not match "…/profile-2", nor "…/Work" the folder "…/Work mail".
  return /^(?:\s+--|\s*$)/.test(command.slice(at + flag.length));
}

// The main browser process running on `userDataDir`, as { pid, command }, or
// null when no live Chrome holds that profile.
function profileOwner(userDataDir) {
  let target;
  try { target = readlinkSync(path.join(userDataDir, 'SingletonLock')); } catch { return null; }
  const m = /-(\d+)$/.exec(target);
  if (!m) return null;
  const pid = Number(m[1]);
  // A lock can outlive its Chrome (a crash, a kill), and the number may since
  // have been given to another program. So the process must be alive, be ours
  // (signal 0 fails for another account's process), and be a browser process
  // started on this very profile directory.
  try { process.kill(pid, 0); } catch { return null; }
  let command;
  try { command = commandForPid(pid); } catch { return null; }
  return isBrowserCommandFor(command, userDataDir) ? { pid, command } : null;
}

// The single main browser process for a profile (not its helpers), as a PID
// string, or null.
function mainChromePid(userDataDir) {
  const owner = profileOwner(userDataDir);
  return owner ? String(owner.pid) : null;
}

// The process id of the browser answering on a debugging port, asked of that
// browser itself, or null.
async function browserPidOnPort(port) {
  let browser;
  try {
    const { webSocketDebuggerUrl } = await CDP.Version({ port });
    browser = await CDP({ port, target: webSocketDebuggerUrl });
    const { processInfo } = await browser.SystemInfo.getProcessInfo();
    const main = (processInfo || []).find(p => p.type === 'browser');
    return main && Number.isInteger(main.id) ? main.id : null;
  } catch {
    return null;
  } finally {
    try { await browser?.close(); } catch {}
  }
}

// The debugging port of the Chrome running on `userDataDir`, or null. Three
// things must agree: the profile lock names a live browser process; that
// process was started with a debugging port; and the browser answering on that
// port says it IS that process. A different program that happens to be
// listening on the port does not pass.
async function debugPortForProfile(userDataDir = DEFAULT_PROFILE_DIR) {
  const owner = profileOwner(userDataDir);
  if (!owner) return null;
  const port = remoteDebuggingPortFromCommand(owner.command);
  if (!port) return null;
  return await browserPidOnPort(port) === owner.pid ? port : null;
}

// The addresses of the pages that are open in the Chrome on `userDataDir`: none
// when it is not running, and null when it does not say (it has no debugging
// port, or does not answer), which is not to be taken for none.
async function pagesOpenIn(userDataDir) {
  if (!profileOwner(userDataDir)) return [];
  const port = await debugPortForProfile(userDataDir);
  if (!port) return null;
  try { return (await CDP.List({ port })).filter(({ type }) => type === 'page').map(({ url }) => url); } catch { return null; }
}

// True only when the live debug port belongs to OUR isolated profile's Chrome.
// A foreign Chrome on the same port no longer counts just because the isolated
// profile happens to be running somewhere else.
async function isOwnChrome(port = 9222, userDataDir = DEFAULT_PROFILE_DIR) {
  return await debugPortForProfile(userDataDir) === Number(port);
}

// Quit only the Chrome instance bound to `userDataDir`: SIGTERM its main process
// (Chrome shuts down gracefully on it and takes its helpers along), wait up to
// maxMs, then SIGKILL if it is still there. Leaves every other Chrome — notably
// the user's personal browser — untouched.
async function quitChromeProfile(userDataDir, maxMs = 5000) {
  const owner = profileOwner(userDataDir);
  if (!owner) return;
  try { process.kill(owner.pid, 'SIGTERM'); } catch {}
  const deadline = Date.now() + maxMs;
  while (Date.now() < deadline) {
    if (!profileOwner(userDataDir)) return;
    await new Promise(r => setTimeout(r, 200));
  }
  const still = profileOwner(userDataDir);
  if (still) { try { process.kill(still.pid, 'SIGKILL'); } catch {} }
  await new Promise(r => setTimeout(r, 500));
}

// "#e8710a" → the 32-bit signed int Chrome keeps a colour as (ARGB, alpha
// full), or null when the text is not a six-digit hex colour.
function themeColorInt(text) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(text ?? '').trim());
  return m ? (0xff000000 | parseInt(m[1], 16)) | 0 : null;
}

// Tint the agent's Chrome so it is plain which window is being controlled:
// the colour a person would pick in Chrome's "Customize Chrome" panel, written
// into the profile's settings before Chrome starts (Chrome reads them only at
// start, and writes its own copy back over them while it runs). Only the
// colour: light or dark still follows the Mac, because Chrome's own dark
// setting also switches web pages to their dark versions, which would change
// what the agent reads. (`dark` is for a Chrome that shows a page of the host's
// own, and is dark whatever the Mac is.) `color` "none" (or "") leaves the
// profile's theme as it is. Best-effort: returns whether the colour was written.
function applyThemeColor(userDataDir, color, { dark = false } = {}) {
  if (color == null || color === '' || String(color).toLowerCase() === 'none') return false;
  const value = themeColorInt(color);
  if (value === null) {
    process.stderr.write(`[browser-agent] chrome.themeColor "${color}" is not a colour like "#e8710a"; the agent's Chrome keeps its theme.\n`);
    return false;
  }
  const file = path.join(userDataDir, 'Default', 'Preferences');
  let prefs = {};
  try { prefs = JSON.parse(readFileSync(file, 'utf8')); } catch { /* none yet: a new profile */ }
  if (!prefs || typeof prefs !== 'object' || Array.isArray(prefs)) prefs = {};
  prefs.browser = prefs.browser && typeof prefs.browser === 'object' ? prefs.browser : {};
  const theme = prefs.browser.theme && typeof prefs.browser.theme === 'object' ? prefs.browser.theme : {};
  if (theme.user_color2 === value && (!dark || theme.color_scheme2 === 2)) return true;
  // 3: Chrome's "vibrant" variant, the strongest tint it derives from a colour.
  prefs.browser.theme = { ...theme, user_color2: value, color_variant2: 3, ...(dark && { color_scheme2: 2 }) };
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.browser-agent-${process.pid}`;
    writeFileSync(tmp, JSON.stringify(prefs));
    renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

// What every Chrome that is started here has in common: a folder of its own, and
// none of what would come between it and the work. With `place`, { left, top,
// width, height } on the screen in points, each window it opens goes there, the
// small ones that pages open too (measured), so that none of them covers what
// is beside it.
const flagsFor = (userDataDir, place) => [
  '--disable-extensions',
  '--disable-component-extensions-with-background-pages',
  '--disable-sync',
  '--no-first-run',
  '--no-default-browser-check',
  `--user-data-dir=${userDataDir}`,
  // NOTE: we deliberately do NOT pass --disable-blink-features=AutomationControlled.
  // navigator.webdriver is only true when Chrome is launched with --enable-automation
  // (which we never set), so with a bare --remote-debugging-port it's already false —
  // verified empirically. The flag's only observable effect was Chrome's "unsupported
  // command-line flag" warning bar, which shifts layout and is itself a bot signal.
  ...(place ? [`--window-position=${Math.round(place.left)},${Math.round(place.top)}`, `--window-size=${Math.round(place.width)},${Math.round(place.height)}`] : []),
];

// Start Chrome, and leave it to itself. A path that does not exist or cannot be
// executed is reported through the child's 'error' event. Without a listener
// Node throws it and the host process dies; with one it is there to be asked
// for: what is returned throws it, once it is known.
function startChrome(chromePath, args) {
  let failed = null;
  const child = spawn(chromePath, args, { detached: true, stdio: 'ignore' });
  child.on('error', (err) => { failed = err; });
  child.unref();
  return () => { if (failed) throw new Error(`Could not start Chrome at ${chromePath}: ${failed.message}`); };
}

// Start a Chrome for a person to use, on a folder of its own, and resolve to its
// process id. Nothing has a hand in it: it has no debugging port, so neither this
// program nor another can see what is typed there. One that runs on that folder
// already opens another window.
//   app       show this address in a window without tabs and an address bar
//   restore   with what was open the last time (see launch), for the sign-ins
//   place, themeColor, dark, executablePath   as above
async function openChrome({ userDataDir, app, restore = false, place, themeColor, dark, executablePath, extraArgs = [], timeout = 15000 }) {
  const chromePath = chromeToStart(executablePath);
  mkdirSync(userDataDir, { recursive: true, mode: 0o700 });
  applyThemeColor(userDataDir, themeColor, { dark });
  const check = startChrome(chromePath, [...flagsFor(userDataDir, place), ...(restore ? ['--restore-last-session'] : []), ...extraArgs, ...(app ? [`--app=${app}`] : [])]);
  for (const deadline = Date.now() + timeout; Date.now() < deadline;) {
    await new Promise(r => setTimeout(r, 50));
    check();
    const owner = profileOwner(userDataDir);
    if (owner) return owner.pid;
  }
  throw new Error(`Chrome did not start within ${timeout}ms. Path: ${chromePath}`);
}

// The first window of a Chrome that was just started without one, with a new tab
// in it. Should something be open all the same, it is closed, now that there is
// another tab to keep the window there. (Best-effort: getTarget opens a tab
// where there is none.)
async function openFirstTab(port, deadline) {
  while (Date.now() < deadline) {
    try {
      const there = (await CDP.List({ port })).filter(({ type }) => type === 'page');
      await CDP.New({ port, url: 'chrome://newtab/' });
      for (const { id } of there) await CDP.Close({ port, id }).catch(() => {});
      return;
    } catch { await new Promise(r => setTimeout(r, 100)); }
  }
}

// The project's own Chrome, for a program to work in: the one that runs on the
// folder already, or a new one. Resolves to its debugging port.
//
// A new one is started as it was left (--restore-last-session): Chrome drops the
// sign-ins that a site keeps only for a session at any other start (measured).
// What was open then does not come back, though (--no-startup-window): there is
// one new tab, or with `noWindow` nothing yet, for a private window to be opened.
async function launch(opts = {}) {
  let port = Number(opts.port || 9222);
  if (!Number.isInteger(port) || port <= 0) throw new Error(`Invalid Chrome debug port: ${opts.port}`);
  const userDataDir = opts.userDataDir || DEFAULT_PROFILE_DIR;

  const timeout = opts.timeout || 30000;

  const existingPort = await debugPortForProfile(userDataDir);
  if (existingPort) return existingPort;

  const chromePath = chromeToStart(opts.executablePath);

  // Chrome allows only one process per --user-data-dir. If an instance is
  // already running on OUR profile but the lookup above found no usable port,
  // spawning again gets folded into that process and the new
  // --remote-debugging-port is ignored — so the port never opens.
  const running = profileOwner(userDataDir);
  if (running) {
    // It was started with a debugging port and is simply not answering yet: it
    // is still starting up (another launch a moment ago). Wait for it — killing
    // it here would take down a Chrome somebody just opened.
    const pendingPort = remoteDebuggingPortFromCommand(running.command);
    if (pendingPort && await waitForReady(pendingPort, timeout)) {
      if (await debugPortForProfile(userDataDir) === pendingPort) return pendingPort;
    }
    // Otherwise it was launched without the flag, or never came up. Quit *that*
    // instance (only it) and start fresh. The user's personal Chrome runs a
    // different profile, so it's left alone.
    process.stderr.write(
      '[preflight] browser-agent Chrome is running without a usable debug port — restarting it with --remote-debugging-port...\n'
    );
    await quitChromeProfile(userDataDir);
  }

  if (!(await canBind(port))) {
    const freePort = await findFreePort(port + 1);
    process.stderr.write(
      `[browser-agent] port ${port} is in use; starting the isolated Chrome on port ${freePort}.\n`
    );
    port = freePort;
  }

  // First launch with this profile? Chrome creates the dir on start, so its
  // absence means a brand-new, logged-out profile — tell the user once so the
  // empty session state isn't a surprise, and that signing in here persists.
  const firstRun = !existsSync(userDataDir);
  mkdirSync(userDataDir, { recursive: true });
  // (Only for the standard profile: a caller that names its own folder knows.)
  if (firstRun && userDataDir === DEFAULT_PROFILE_DIR) {
    process.stderr.write(
      '[browser-agent] First run — launching an isolated Chrome profile at:\n' +
      `  ${userDataDir}\n` +
      'This browser is separate from your everyday Chrome and starts logged OUT\n' +
      'of everything. Sign in to the sites your task needs once, in this window,\n' +
      'and those sessions persist across runs. Delete that folder to reset.\n'
    );
  }

  // The colour goes in now, while no Chrome holds the profile.
  applyThemeColor(userDataDir, opts.themeColor);

  // NOTE: no --remote-allow-origins. Chrome refuses a debugging connection that
  // announces a web page as its origin; that flag (with "*") switched the check
  // off, so any page that learned a tab's id could have taken over the browser.
  // This project's own client sends no Origin and connects without it.
  const args = [
    `--remote-debugging-port=${port}`,
    ...flagsFor(userDataDir, opts.place),
    '--restore-last-session',
    '--no-startup-window',
    ...(opts.headless ? ['--headless=new', '--disable-gpu'] : []),
    // Chrome's sandbox stays ON unless the caller asks for it to be off.
    ...(opts.noSandbox ? ['--no-sandbox'] : []),
    ...(opts.extraArgs || []),
  ];

  const check = startChrome(chromePath, args);
  for (const deadline = Date.now() + timeout; Date.now() < deadline;) {
    check();
    if (await isRunning(port)) {
      if (!opts.noWindow) await openFirstTab(port, Math.min(deadline, Date.now() + 5000));
      return port;
    }
    await new Promise(r => setTimeout(r, 200));
  }
  check();
  throw new Error(`Chrome did not respond within ${timeout}ms. Path: ${chromePath}`);
}

module.exports = {
  DEFAULT_PROFILE_DIR, launch, openChrome, isRunning, isOwnChrome, debugPortForProfile, browserPidOnPort, pagesOpenIn, findFreePort,
  getTarget, isControllablePageTarget, mainChromePid, quitChromeProfile,
  remoteDebuggingPortFromCommand, isBrowserCommandFor, applyThemeColor, themeColorInt,
};
