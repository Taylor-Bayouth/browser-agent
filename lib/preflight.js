'use strict';

// Preflight — gets the machine ready to control a browser.
// Walks a fixed sequence of checks, fixing what it can and prompting for the
// rest. Each step is a no-op when already satisfied, so re-running is safe.
//
//   1. driver       browser-input binary present and current — built from the
//                   source in this checkout; on a Mac without the developer
//                   tools, a signed release can be downloaded instead
//   2. permission   OS input usable (macOS Accessibility)
//   3. chrome       running on the debug port (else launch it)
//   4. foreground   bring that Chrome to the front
//
// Nothing here concerns a model or its credentials: browser-agent does not
// connect to one.

const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const readline = require('readline');

const { launch, browserPidOnPort } = require('./launch');
// The driver's location and the version this checkout expects are shared with
// the executor (lib/driver.js). An installed binary reporting less than
// DRIVER_VERSION — or an old one with no `version` op at all — is outdated and
// is refreshed, so a `git pull` that updates the driver source actually reaches
// the running binary.
const { ROOT, BIN_PATH, BUILD_SCRIPT, DRIVER_VERSION: EXPECTED_DRIVER_VERSION } = require('./driver');

// Where signed driver releases are published, and who must have signed them:
// the Apple Developer ID team of this project's release script
// (native/macos/browser-input/release.sh). A downloaded driver is a program
// that will send mouse and keyboard input, so it is only used if Apple's
// signature check says it was signed by that team.
const GITHUB_REPO    = 'Taylor-Bayouth/browser-agent';
const DRIVER_TEAM_ID = 'R2L9P58JDK';
const DRIVER_SIGNER  =
  'anchor apple generic and certificate 1[field.1.2.840.113635.100.6.2.6] exists and ' +
  `certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "${DRIVER_TEAM_ID}"`;

class PreflightError extends Error {}

function log(msg) {
  process.stderr.write(`[preflight] ${msg}\n`);
}

// ── Interactive helpers ────────────────────────────────────────────────────────

// Interactive prompts need a TTY. In a non-interactive context (CI, a piped
// run, a fresh-clone script) readline would block forever on stdin with no way
// to answer — fail fast with actionable guidance instead. PreflightError carries
// a message meant to be printed as-is (no stack). Covers choose() too.
function assertTTY(question) {
  if (!process.stdin.isTTY) {
    throw new PreflightError(
      `Setup needs an interactive answer ("${question.trim()}") but stdin is not a TTY.\n` +
      `Run this in a terminal, or pre-provide what it's asking for (build the driver,\n` +
      `or set executor.binPath) so preflight has nothing left to prompt for.`
    );
  }
}

function prompt(question) {
  assertTTY(question);
  const rl = readline.createInterface({ input: process.stdin, output: process.stderr });
  return new Promise(resolve => {
    rl.question(question, answer => { rl.close(); resolve(answer.trim()); });
  });
}

async function choose(question, options) {
  process.stderr.write(`\n[preflight] ${question}\n`);
  options.forEach((o, i) => process.stderr.write(`  ${i + 1}. ${o.label}\n`));
  const raw = await prompt('> ');
  const idx = parseInt(raw, 10) - 1;
  return options[Math.max(0, Math.min(options.length - 1, isNaN(idx) ? 0 : idx))];
}

// ── HTTP helpers ───────────────────────────────────────────────────────────────

const MAX_REDIRECTS = 5;

function fetchJson(url, depth = 0) {
  return new Promise((resolve, reject) => {
    const opts = { headers: { 'User-Agent': 'browser-agent-preflight' } };
    https.get(url, opts, res => {
      if (res.statusCode === 301 || res.statusCode === 302) {
        if (depth >= MAX_REDIRECTS) return reject(new Error(`Too many redirects fetching ${url}`));
        return fetchJson(res.headers.location, depth + 1).then(resolve).catch(reject);
      }
      let body = '';
      res.on('data', d => body += d);
      res.on('end', () => {
        try { resolve(JSON.parse(body)); } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

function downloadFile(url, dest) {
  return new Promise((resolve, reject) => {
    const follow = (u, depth = 0) => {
      https.get(u, { headers: { 'User-Agent': 'browser-agent-preflight' } }, res => {
        if (res.statusCode === 301 || res.statusCode === 302) {
          if (depth >= MAX_REDIRECTS) return reject(new Error(`Too many redirects downloading ${url}`));
          return follow(res.headers.location, depth + 1);
        }
        if (res.statusCode !== 200) return reject(new Error(`HTTP ${res.statusCode} downloading ${u}`));
        const file = fs.createWriteStream(dest);
        res.pipe(file);
        file.on('finish', () => { file.close(); resolve(); });
        file.on('error', reject);
      }).on('error', reject);
    };
    follow(url);
  });
}

// ── Step 1 — browser-input binary ───────────────────────────────────────────────

// Is `file` signed by this project's Apple Developer ID team? Checked with
// Apple's own tool, against a requirement that pins the team.
function assertSignedByProject(file) {
  try {
    execFileSync('codesign', ['--verify', '--strict', `-R=${DRIVER_SIGNER}`, file], { stdio: 'ignore' });
  } catch {
    throw new PreflightError(
      'The downloaded driver is not signed by this project (Apple Developer ID team ' + DRIVER_TEAM_ID + '), ' +
      'so it was not installed. Build it from source instead:\n  bash ' + path.relative(ROOT, BUILD_SCRIPT)
    );
  }
}

async function downloadDriver() {
  log('Fetching latest release from GitHub...');
  let release;
  try {
    release = await fetchJson(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`);
  } catch (e) {
    throw new PreflightError(`Could not reach GitHub releases: ${e.message}`);
  }

  const asset = release.assets?.find(a => typeof a?.name === 'string' && a.name.endsWith('.zip') && a.name.includes('macos'));
  if (!asset) throw new PreflightError('No macOS binary found in latest release. Try building from source instead.');

  // Names that come from the download (the asset's, the files inside it) are
  // never used to build a path or a shell command: everything lands under fixed
  // names in a fresh private folder, and the tools are run without a shell.
  const tmpDir     = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-agent-'));
  const zipPath    = path.join(tmpDir, 'driver.zip');
  const unzipDir   = path.join(tmpDir, 'unzipped');
  const mountPoint = path.join(tmpDir, 'mount');
  const candidate  = path.join(tmpDir, 'browser-input');

  try {
    log(`Downloading ${JSON.stringify(asset.name)}...`);
    await downloadFile(asset.browser_download_url, zipPath);

    fs.mkdirSync(unzipDir);
    execFileSync('unzip', ['-q', zipPath, '-d', unzipDir]);
    const dmgName = fs.readdirSync(unzipDir).find(f => f.endsWith('.dmg'));
    if (!dmgName) throw new PreflightError('No .dmg found inside the downloaded zip.');

    fs.mkdirSync(mountPoint);
    execFileSync('hdiutil', ['attach', '-nobrowse', '-readonly', '-quiet', '-mountpoint', mountPoint, path.join(unzipDir, dmgName)]);
    try {
      const dmgBin = fs.readdirSync(mountPoint).find(f => !f.startsWith('.'));
      if (!dmgBin) throw new PreflightError('No binary found inside the mounted DMG.');
      fs.copyFileSync(path.join(mountPoint, dmgBin), candidate);
    } finally {
      try { execFileSync('hdiutil', ['detach', mountPoint, '-quiet']); } catch {}
    }

    // Nothing from the download is run, or put where it would be run, before
    // its signature has been checked.
    assertSignedByProject(candidate);
    fs.chmodSync(candidate, 0o755);
    const version = await driverVersion(candidate);
    if (version < EXPECTED_DRIVER_VERSION) {
      throw new PreflightError(
        `The latest published driver is version ${version || 'unknown'}, but this code needs version ${EXPECTED_DRIVER_VERSION}. ` +
        'Build it from source instead (needs the Xcode command-line tools: xcode-select --install):\n' +
        `  bash ${path.relative(ROOT, BUILD_SCRIPT)}`
      );
    }

    fs.mkdirSync(path.dirname(BIN_PATH), { recursive: true });
    fs.copyFileSync(candidate, BIN_PATH);
    fs.chmodSync(BIN_PATH, 0o755);
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }

  log('browser-input installed.');
}

function buildDriver() {
  log('Building browser-input from source...');
  try {
    execFileSync('bash', [BUILD_SCRIPT], { cwd: ROOT, stdio: 'inherit' });
  } catch {
    throw new PreflightError(
      'Build failed. Install Xcode command-line tools:\n' +
      '  xcode-select --install\n' +
      'then re-run.'
    );
  }
}

// Ask the helper for its build version. Returns 0 for an older binary that
// predates the `version` op (it replies ok:false → helperOneShot resolves null)
// or any probe failure, so callers can treat "can't tell" as "outdated".
async function driverVersion(binPath) {
  const data = await helperOneShot(binPath, { op: 'version' });
  const v = data?.version;
  return Number.isFinite(v) ? v : 0;
}

// Is a Swift compiler really installed? `command -v swiftc` cannot tell: on a
// Mac /usr/bin/swiftc always exists — without the developer tools it is a stub
// that pops up an install dialog and fails. `xcode-select -p` succeeds only
// when a developer directory is set up, and `xcrun --find` then says whether
// that directory holds swiftc.
function hasSwiftc() {
  try {
    execFileSync('xcode-select', ['-p'], { stdio: 'ignore' });
    execFileSync('xcrun', ['--find', 'swiftc'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// Re-acquire the driver to pick up a newer version: rebuilt from source when the
// Xcode toolchain is present — that compiles the main.swift in this checkout,
// which is by definition the version this code expects — and otherwise the
// latest signed release is fetched.
async function upgradeDriver() {
  if (hasSwiftc()) buildDriver();
  else await downloadDriver();
}

async function ensureDriverCurrent(binPath) {
  const have = await driverVersion(binPath);
  if (have >= EXPECTED_DRIVER_VERSION) return;

  log(`browser-input is outdated (have v${have || '?'}, need v${EXPECTED_DRIVER_VERSION}) — updating...`);
  // An outdated driver is not a fallback: it does not report which process is in
  // front, and the input guard depends on that. So a failed update stops here,
  // with the way out, rather than running with the old one.
  const rebuild = `Rebuild it from source: bash ${path.relative(ROOT, BUILD_SCRIPT)}`;
  try {
    await upgradeDriver();
  } catch (e) {
    throw new PreflightError(`browser-input is v${have || '?'} but v${EXPECTED_DRIVER_VERSION} is needed, and it could not be updated:\n${e.message}\n${rebuild}`);
  }
  const now = await driverVersion(binPath);
  if (now < EXPECTED_DRIVER_VERSION) {
    throw new PreflightError(`browser-input is still v${now || '?'} after the update (v${EXPECTED_DRIVER_VERSION} is needed). ${rebuild}`);
  }
}

async function installDriver(binPath) {

  // With the developer tools present, compile the source in this checkout: that
  // is always the version this code expects, and nothing is downloaded or run
  // that did not come with the checkout.
  if (hasSwiftc()) {
    log('browser-input (the macOS input driver) is not installed — building it from source...');
    buildDriver();
    return;
  }

  const choice = await choose(
    'browser-input (the macOS input driver) is not installed, and neither are the Xcode command-line tools that build it. What would you like to do?',
    [
      { label: 'Install the Xcode command-line tools myself, then run again  (recommended)', value: 'tools' },
      { label: 'Download the signed binary from GitHub releases  (its signature and version are checked first)', value: 'download' },
    ]
  );

  if (choice.value === 'download') {
    await downloadDriver();
    return;
  }
  throw new PreflightError(
    'Install the Xcode command-line tools with:\n  xcode-select --install\nthen run again; the driver is built automatically.'
  );
}

async function ensureDriver(binPath) {
  if (fs.existsSync(binPath)) {
    // Already installed — make sure it isn't a stale build from before a driver
    // update (git pull refreshes the source but never the ignored binary).
    await ensureDriverCurrent(binPath);
    return;
  }
  await installDriver(binPath);
}

// ── Step 2 — OS input available (macOS Accessibility) ────────────────────────

async function requestAxPrompt(binPath) {
  await helperOneShot(binPath, { op: 'axprompt' });
  try {
    execFileSync('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility']);
  } catch {}
}

async function ensureInputTrusted(binPath) {
  log('checking OS-level input is available...');
  const trusted = await probeAxTrusted(binPath);
  if (trusted) return;

  await requestAxPrompt(binPath);
  if (process.stdin.isTTY) {
    process.stderr.write(
      '\n[preflight] macOS Accessibility permission is required before the OS executor can run.\n' +
      'Grant access in System Settings, then press Enter to continue.\n'
    );
    await prompt('> ');
    if (await probeAxTrusted(binPath)) return;
  }

  throw new PreflightError(
    'Accessibility permission is not granted.\n' +
    'The OS executor drives the real cursor/keyboard and macOS blocks that until\n' +
    'you allow it:\n\n' +
    '  System Settings → Privacy & Security → Accessibility\n' +
    '  → enable Terminal (or whichever app runs Node)\n\n' +
    'Then re-run.'
  );
}

// Spawn the helper, send one command, resolve its `data` object (or null on any
// failure/timeout), then tear the child down. For one-shot probes from preflight
// — the long-lived client lives in the executor, not here.
function helperOneShot(binPath, cmd, timeoutMs = 3000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (!done) { done = true; resolve(v); } };
    let child;
    try {
      child = spawn(binPath, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    } catch { return finish(null); }
    let buf = '';
    const timer = setTimeout(() => { try { child.kill(); } catch {} finish(null); }, timeoutMs);
    child.stdout.on('data', d => {
      buf += d.toString();
      // Scan every complete line, not just the first: if the helper ever prints a
      // log/warning line before its JSON reply, parsing only line 1 would mis-read
      // it as a failure (and abort preflight). Stop at the first line that parses.
      let nl;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let resp;
        try { resp = JSON.parse(line); } catch { continue; }   // not JSON — keep scanning
        clearTimeout(timer);
        finish(resp.ok === true ? (resp.data || {}) : null);
        try { child.kill(); } catch {}
        return;
      }
    });
    child.on('error', () => { clearTimeout(timer); finish(null); });
    child.stdin.write(JSON.stringify({ id: 'pf', ...cmd }) + '\n');
  });
}

async function probeAxTrusted(binPath) {
  const data = await helperOneShot(binPath, { op: 'axtrusted' });
  return data?.trusted === true;
}

// ── Step 4 — foreground the agent's Chrome ────────────────────────────────────

// The OS executor only sends input while its Chrome is the frontmost app. When a
// run reuses an already-running Chrome (or launches one that doesn't grab focus),
// input would otherwise sit paused until the user manually clicks the window.
// Bring it forward for them. PID-targeted (not `open -a "Google Chrome"`), and
// the pid is the one the browser on OUR debugging port reports for itself — so
// it is exactly the Chrome the session will control, never a personal Chrome
// that shares the app bundle. Best-effort: any failure just falls back to the
// executor's existing wait-for-frontmost behavior.
//
// Returns the process id of the app that was in front until then (the terminal
// the host was started from, usually), or null when that was this Chrome or is
// not known. The controller gives the front back to it (Browser.stepBack).
async function raiseChrome(binPath, port) {
  const pid = await browserPidOnPort(port);
  if (!pid) return null;
  const before = await helperOneShot(binPath, { op: 'frontapp' });
  const data = await helperOneShot(binPath, { op: 'raise', pid });
  if (data?.raised) log('brought the browser-agent Chrome window to the foreground.');
  return Number.isInteger(before?.pid) && before.pid !== pid ? before.pid : null;
}

// The processes this program was started from, nearest first: the shell, then
// the terminal (or other app) around it. When the app that had the front is not
// known, or has quit, the front goes back to the first of these that is an app.
function ancestorPids() {
  const pids = [];
  try {
    for (let pid = process.ppid; Number.isInteger(pid) && pid > 1 && pids.length < 64;) {
      pids.push(pid);
      pid = Number(execFileSync('/bin/ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }).trim());
    }
  } catch {}
  return pids;
}

// Give the front to the first of these processes that is an app. For when
// opening fails after Chrome was raised: no controller exists to do it.
async function giveFrontTo(binPath, pids) {
  for (const pid of pids) {
    if ((await helperOneShot(binPath, { op: 'raise', pid }))?.raised) return true;
  }
  return false;
}

// ── Step 3 — Chrome ───────────────────────────────────────────────────────────

// Returns the debug port browser-agent should actually connect to. launch()
// owns the reuse rules: prefer an existing browser-agent profile, restart only
// that profile if stale, and choose a free port when the preferred one is busy.
// `where` says which profile, and where its window goes (see launch).
async function ensureChrome(port, chrome, where) {
  const resolvedPort = await launch({ port, executablePath: chrome?.executablePath, themeColor: chrome?.themeColor, ...where });
  if (resolvedPort !== port) log(`using browser-agent Chrome on port ${resolvedPort}.`);
  return resolvedPort;
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function preflight({ config, port = 9222, ...where } = {}) {
  // The input driver is a macOS program; say so before anything is built.
  if (process.platform !== 'darwin') {
    throw new PreflightError(
      `browser-agent sends all mouse and keyboard input through the OS-level browser-input ` +
      `driver, which runs on macOS only; ${process.platform} is not supported.`
    );
  }

  // Every run sends its input through the driver, so it must be installed,
  // current, and allowed to post OS-level events before anything else happens.
  const binPath = config.executor?.binPath || BIN_PATH;
  await ensureDriver(binPath);
  await ensureInputTrusted(binPath);

  const resolvedPort = await ensureChrome(port, config.chrome, where);

  // The driver only sends input while Chrome is frontmost; opt out of the
  // automatic raise via executor.raiseChromeOnStart: false.
  // Having taken the front, the work gives it back when it ends: to the app
  // that had it (cameFrom), else to the app this program was started from
  // (callers). giveBack does that for a start that fails from here on.
  let cameFrom = null;
  let callers = [];
  let giveBack = null;
  if (config.executor?.raiseChromeOnStart !== false) {
    cameFrom = await raiseChrome(binPath, resolvedPort);
    callers = ancestorPids();
    giveBack = () => giveFrontTo(binPath, [cameFrom, ...callers].filter(Boolean));
  }

  log('ready.');
  return { port: resolvedPort, cameFrom, callers, giveBack };
}

module.exports = { preflight, giveFrontTo, PreflightError };
