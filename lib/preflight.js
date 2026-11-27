'use strict';

// Preflight — gets the machine ready to control a browser.
// Walks a fixed sequence of checks, fixing what it can and prompting for the
// rest. Each step is a no-op when already satisfied, so re-running is safe.
//
//   1. deps         node_modules present (else `npm install`)
//   2. driver       browser-input binary present and current — macOS: download
//                   or build; Linux: build from source (no prebuilt release)
//   3. permission   OS input usable (macOS Accessibility / Linux X11 reachable)
//   4. chrome       running on the debug port (else launch it)
//   5. foreground   bring that Chrome to the front
//
// Nothing here concerns a model or its credentials: browser-agent does not
// connect to one.

const { spawn, execFileSync, execSync } = require('child_process');
const fs = require('fs');
const https = require('https');
const os = require('os');
const path = require('path');
const readline = require('readline');

const {
  launch, mainChromePid, DEFAULT_PROFILE_DIR,
} = require('./launch');

const ROOT         = path.resolve(__dirname, '..');
// Native helper lives under a per-platform dir; mirror lib/executors/os.js's
// PLATFORM_BIN so preflight checks/builds the exact binary the os executor
// spawns. (Anything other than linux resolves to the macOS layout, matching
// os.js's `|| PLATFORM_BIN.darwin` fallback.)
const NATIVE_OS    = process.platform === 'linux' ? 'linux' : 'macos';
const BIN_PATH     = path.resolve(ROOT, 'native', NATIVE_OS, 'browser-input', 'bin', 'browser-input');
const BUILD_SCRIPT = path.resolve(ROOT, 'native', NATIVE_OS, 'browser-input', 'build.sh');
const GITHUB_REPO  = 'taylorbayouth/browser-agent';
// The driver version this checkout expects. Bumped in lockstep with
// DRIVER_VERSION in the native sources (macos/main.swift, linux/main.c). An
// installed binary reporting less than this — or an old one with no `version`
// op at all — is treated as outdated and refreshed, so a `git pull` that updates
// the driver source actually reaches the running binary.
const EXPECTED_DRIVER_VERSION = 2;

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

// ── Step 1 — node_modules ─────────────────────────────────────────────────────

function ensureDeps() {
  if (fs.existsSync(path.join(ROOT, 'node_modules'))) return;
  log('node_modules missing — running npm install...');
  execFileSync('npm', ['install'], { cwd: ROOT, stdio: 'inherit' });
}

// ── Step 2 — browser-input binary ───────────────────────────────────────────────

async function downloadDriver() {
  log('Fetching latest release from GitHub...');
  let release;
  try {
    release = await fetchJson(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`);
  } catch (e) {
    throw new PreflightError(`Could not reach GitHub releases: ${e.message}`);
  }

  const asset = release.assets?.find(a => a.name.endsWith('.zip') && a.name.includes('macos'));
  if (!asset) throw new PreflightError('No macOS binary found in latest release. Try building from source instead.');

  const tmpDir     = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-agent-'));
  const zipPath    = path.join(tmpDir, asset.name);
  const mountPoint = path.join(tmpDir, 'mount');

  try {
    log(`Downloading ${asset.name}...`);
    await downloadFile(asset.browser_download_url, zipPath);

    execSync(`unzip -q "${zipPath}" -d "${tmpDir}"`);
    const dmgName = fs.readdirSync(tmpDir).find(f => f.endsWith('.dmg'));
    if (!dmgName) throw new PreflightError('No .dmg found inside the downloaded zip.');

    fs.mkdirSync(mountPoint, { recursive: true });
    execSync(`hdiutil attach -nobrowse -quiet -mountpoint "${mountPoint}" "${path.join(tmpDir, dmgName)}"`);

    try {
      fs.mkdirSync(path.dirname(BIN_PATH), { recursive: true });
      const dmgBin = fs.readdirSync(mountPoint).find(f => !f.startsWith('.'));
      if (!dmgBin) throw new PreflightError('No binary found inside the mounted DMG.');
      fs.copyFileSync(path.join(mountPoint, dmgBin), BIN_PATH);
      fs.chmodSync(BIN_PATH, 0o755);
    } finally {
      try { execSync(`hdiutil detach "${mountPoint}" -quiet`); } catch {}
    }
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
    const hint = process.platform === 'linux'
      ? 'Build failed. Install a C compiler and the X11 dev headers, then re-run:\n' +
        '  Ubuntu/Debian:  sudo apt install gcc libx11-dev libxtst-dev libxss-dev\n' +
        '  Fedora/RHEL:    sudo dnf install gcc libX11-devel libXtst-devel libXScrnSaver-devel\n' +
        '  Arch:           sudo pacman -S gcc libx11 libxtst libxss'
      : 'Build failed. Install Xcode command-line tools:\n' +
        '  xcode-select --install\n' +
        'then re-run.';
    throw new PreflightError(hint);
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

function hasSwiftc() {
  try {
    execSync('command -v swiftc', { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// Re-acquire the driver to pick up a newer version. Linux can only build from
// source. macOS prefers a source rebuild when the Xcode toolchain is present —
// that compiles the freshly-pulled main.swift, which is the `git pull` developer
// case — and otherwise fetches the latest notarized release for users without
// build tools.
async function upgradeDriver() {
  if (process.platform === 'linux') { buildDriver(); return; }
  if (hasSwiftc()) buildDriver();
  else await downloadDriver();
}

async function ensureDriverCurrent(binPath) {
  const have = await driverVersion(binPath);
  if (have >= EXPECTED_DRIVER_VERSION) return;

  log(`browser-input is outdated (have v${have || '?'}, need v${EXPECTED_DRIVER_VERSION}) — updating...`);
  try {
    await upgradeDriver();
  } catch (e) {
    // An update failure shouldn't block a run on an otherwise-working binary —
    // it just keeps the old behavior. Warn loudly and proceed.
    log(`warning: could not update browser-input (${e.message}). Continuing with the installed v${have || '?'}.`);
    return;
  }
  const now = await driverVersion(binPath);
  if (now < EXPECTED_DRIVER_VERSION) {
    log(
      `warning: browser-input is still v${now || '?'} after the update (expected v${EXPECTED_DRIVER_VERSION}). ` +
      `The OS executor will run, but recent input fixes may be missing. ` +
      `Rebuild from source: bash ${path.relative(ROOT, BUILD_SCRIPT)}`
    );
  }
}

async function installDriver(binPath) {
  if (process.platform === 'linux') {
    // No prebuilt Linux asset is published (downloadDriver only fetches the
    // notarized macOS binary), so build from source. build.sh verifies gcc and
    // the X11 dev headers and prints distro-specific install hints if they're
    // missing; buildDriver() surfaces that as a clean PreflightError.
    log('browser-input (the Linux X11 input driver) is not installed — building from source...');
    buildDriver();
    return;
  }

  if (process.platform !== 'darwin') {
    throw new PreflightError(
      `browser-agent sends all mouse and keyboard input through the OS-level browser-input ` +
      `driver, which runs on macOS and Linux (X11) only; ${process.platform} is not supported.`
    );
  }

  const choice = await choose(
    'browser-input (the macOS input driver) is not installed. How would you like to install it?',
    [
      { label: 'Download notarized binary from GitHub releases  (recommended)', value: 'download' },
      { label: 'Build from source  (requires Xcode CLI tools: xcode-select --install)', value: 'build' },
    ]
  );

  if (choice.value === 'download') {
    await downloadDriver();
  } else {
    buildDriver();
  }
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

// ── Step 3 — OS input available (macOS Accessibility / Linux X11) ────────────

async function requestAxPrompt(binPath) {
  if (process.platform !== 'darwin') return;
  await helperOneShot(binPath, { op: 'axprompt' });
  try {
    execFileSync('open', ['x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility']);
  } catch {}
}

async function ensureInputTrusted(binPath) {
  log('checking OS-level input is available...');
  const trusted = await probeAxTrusted(binPath);
  if (trusted) return;

  if (process.platform === 'linux') {
    // On Linux the helper reports trusted:false when it can't inject input —
    // either a native Wayland session (XTEST is a no-op there) or no reachable
    // X display at all (DISPLAY unset / no X server, e.g. a headless box).
    throw new PreflightError(
      'OS-level input is not available.\n' +
      'The os executor injects input through X11/XTEST, which needs a reachable X\n' +
      'display (Xorg or Xwayland). Common causes:\n\n' +
      '  - a native Wayland session — XTEST is a no-op there\n' +
      '  - no X server / DISPLAY not set (e.g. a headless or SSH session)\n\n' +
      'Fix: run inside an Xorg or Xwayland session.'
    );
  }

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

// ── Step 5 — foreground the agent's Chrome ────────────────────────────────────

// The OS executor only sends input while Chrome is the frontmost app. When a run
// reuses an already-running Chrome (or launches one that doesn't grab focus),
// input would otherwise sit paused until the user manually clicks the window.
// Bring it forward for them. PID-targeted (not `open -a "Google Chrome"`) so we
// foreground the browser-agent instance specifically, never a personal Chrome that
// happens to share the app bundle. Best-effort: any failure just falls back to
// the executor's existing wait-for-frontmost behavior.
async function raiseChrome(binPath) {
  const pid = mainChromePid(DEFAULT_PROFILE_DIR);
  if (!pid) return;   // nothing on the browser-agent profile to raise (e.g. a different Chrome owns the port)
  const data = await helperOneShot(binPath, { op: 'raise', pid: Number(pid) });
  if (data?.raised) log('brought the browser-agent Chrome window to the foreground.');
}

// ── Step 4 — Chrome ───────────────────────────────────────────────────────────

// Returns the debug port browser-agent should actually connect to. launch()
// owns the reuse rules: prefer an existing browser-agent profile, restart only
// that profile if stale, and choose a free port when the preferred one is busy.
async function ensureChrome(port, chrome) {
  const resolvedPort = await launch({ port, executablePath: chrome?.executablePath });
  if (resolvedPort !== port) log(`using browser-agent Chrome on port ${resolvedPort}.`);
  return resolvedPort;
}

// ── Main ──────────────────────────────────────────────────────────────────────

async function preflight({ config, port = 9222 } = {}) {
  ensureDeps();

  // Every run sends its input through the driver, so it must be installed,
  // current, and allowed to post OS-level events before anything else happens.
  const binPath = config.executor?.binPath || BIN_PATH;
  await ensureDriver(binPath);
  await ensureInputTrusted(binPath);

  const resolvedPort = await ensureChrome(port, config.chrome);

  // The driver only sends input while Chrome is frontmost; opt out of the
  // automatic raise via executor.raiseChromeOnStart: false.
  if (config.executor?.raiseChromeOnStart !== false) {
    await raiseChrome(binPath);
  }

  log('ready.');
  return resolvedPort;
}

module.exports = { preflight, PreflightError };
