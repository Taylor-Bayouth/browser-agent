'use strict';

const fs = require('fs');
const path = require('path');

// Single home for tunable knobs. Resolution order, lowest to highest priority:
//   DEFAULTS  <  browser-agent.config.json  <  env vars  <  explicit options
//
// loadConfig() returns the merged DEFAULTS+file+env config; openBrowser() layers
// the caller's `config` option on top via deepMerge.
//
// DEFAULTS below is the ONLY place a default value is written down, apart from
// last-resort copies of the screenshot qualities (lib/screenshot.js) and of
// output.dir (lib/browser.js). The code
// that uses a setting reads its fallback from here (lib/executors/os.js,
// lib/reduce.js), and the browser-agent.config.json shipped in the repo is a
// copy of these values, kept equal by a test — so there is one answer to "what
// does this default to".

const DEFAULTS = {
  chrome: {
    executablePath: null,         // explicit Chrome/Chromium executable path
                                 // (also BROWSER_AGENT_CHROME_PATH)
    themeColor: '#e8710a',       // tint of the agent's Chrome, so it is plain which window is controlled;
                                 // applied when that Chrome starts. "none" leaves its theme alone
  },

  // How the page is read for the model (lib/observe.js, lib/browser.js).
  page: {
    inResults: true,             // the result of every page-changing tool call carries the
                                 // fresh page listing, so the model never has to ask for it
    waitForChange: true,         // after an action, wait until the page has reacted and come to
                                 // rest before reading it — judged by the page's own signals, not
                                 // a timer (lib/watch.js); false reads it straight away
    allowLocalAddresses: false,  // true lets navigate and save_file use addresses on this computer
                                 // and its network (localhost, 192.168.x.x, …) and shows such pages
                                 // to the model; off, they are refused (see lib/address.js)
  },

  view: {                        // how a snapshot is rendered as text (lib/reduce.js)
    includeText: true,           // interleave @t text nodes (headings, labels, prose)
    maxTextChars: 200,           // truncate long text node names
    dedupeText: true,            // leave out lines that repeat another: text its container's line says,
                                 // consecutive identical text, and the folds (foldsOf in reduce.js)
    maxListingLines: 1000,       // hard cap on listing lines (0 = unlimited)
  },

  // All mouse and keyboard input goes through the OS-level browser-input driver
  // (lib/executors/os.js). There is no other input backend to select.
  executor: {
    binPath: null,               // override path to the browser-input driver binary
    pauseOnUserInput: true,      // pause input while the human uses the mouse/keyboard
    userIdleMs: null,            // resume once the human has been idle this long; null: as long as the Mac's
                                 // double-click interval (the person's own setting), read from the driver
    stepAsideOnUserInput: true,  // when the human touches the mouse/keyboard, minimize the browser and hold
                                 // the run; bring it back full screen after stepAsideResumeSeconds of quiet
    stepAsideResumeSeconds: 10,  // how long the human must be quiet before the browser comes back
    raiseChromeOnStart: true,    // foreground the agent's Chrome at start
    maximizeChromeOnStart: true, // at start, make the agent's window fill the screen if it is an ordinary window
    frontmostTimeoutMs: 0,       // 0: while Chrome is out of the way, wait for as long as it takes; input ends only
                                 // if Chrome has quit. A number of ms ends it after that long instead
    humanize: {
      enabled: true,
      mouseSpeedPxPerSec: 2000,
      mouseJitterPx: 4,
      keystrokeDelayMsMin: 10,
      keystrokeDelayMsMax: 60,
      postFocusPauseMs: 80,
      postClearPauseMs: 50,        // the executor pauses at least 60 ms after Select All (and after focusing), so 50 acts as 60
      preClickPauseMsMin: 40,
      preClickPauseMsMax: 160,
      scrollDurationMs: 300,       // how long one wheel-scroll gesture is spread over
      scrollJitterPx: 4,           // per-tick variation in that gesture
    },
  },

  // Encoding of take_screenshot images. A model that reads images downscales
  // them internally, so a lossless full-page PNG just burns bytes, tokens, and
  // disk. Quality is tiered by how the shot will be read: a whole-viewport look
  // (no ref) tolerates heavy compression, but a cropped read (a ref — usually
  // small text, chart labels, or a CAPTCHA) is effectively OCR, where JPEG
  // artifacts eat thin glyphs, so it gets a higher quality. format:'png' ignores
  // both quality knobs.
  screenshot: {
    format: 'jpeg',              // jpeg | png
    quality: 55,                 // full viewport (no ref)
    croppedQuality: 92,          // cropped to a ref
  },

  // Where take_screenshot and save_file write, relative to the working
  // directory. openBrowser({ outputDir }) overrides it.
  output: {
    dir: 'output',
  },

  // The folder upload_file may give files from, and no other: a page can talk
  // the model into naming any file, so only files the user put here can go to
  // a website. null (the default) leaves uploading off. Like output.dir it is
  // taken only from the user's own settings file (see PROTECTED_SETTINGS).
  upload: {
    dir: null,
  },
};

function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

// Recursively merge `override` onto `base`. Nested plain objects merge; scalars
// and arrays replace. `undefined` values in override are skipped, so a partial
// override (e.g. only page.inResults) never wipes siblings.
function deepMerge(base, override) {
  if (!isPlainObject(override)) return override === undefined ? base : override;
  const out = isPlainObject(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(override)) {
    if (v === undefined) continue;
    out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k], v) : v;
  }
  return out;
}

function applyEnvOverrides(cfg) {
  // Optional override — nothing is required from the environment.
  if (process.env.BROWSER_AGENT_CHROME_PATH) {
    cfg.chrome = cfg.chrome || {};
    cfg.chrome.executablePath = process.env.BROWSER_AGENT_CHROME_PATH;
  }
  return cfg;
}

let cached = null;

class ConfigError extends Error {}

// The synthetic-input `cdp` backend was removed: every mouse and keyboard
// action goes through the browser-input driver, so there is no backend left to
// choose. A leftover selection — `executor.backend` in a config file or in a
// library caller's options, or the old BROWSER_AGENT_EXECUTOR env var — fails
// loudly instead of being ignored: silently falling through to real OS input
// would move the cursor for someone who asked for the old mode. `os` (the old
// default) is tolerated so existing configs that spell it out keep working.
function assertDriverOnly(executorCfg) {
  // Both sources are checked on their own: the env var used to override the
  // file, so either one naming another backend is a request we can't honor.
  for (const requested of [executorCfg?.backend, process.env.BROWSER_AGENT_EXECUTOR]) {
    if (requested == null || requested === '' || requested === 'os') continue;
    throw new ConfigError(
      `executor "${requested}" is not available: the cdp input backend was removed, and all ` +
      `mouse and keyboard input goes through the browser-input driver. Remove ` +
      `executor.backend from your config and unset BROWSER_AGENT_EXECUTOR.`
    );
  }
}

// Sections that used to configure the built-in agent (model providers, the task
// loop, run logs, report images). browser-agent no longer runs a model itself,
// so they do nothing; say so rather than ignoring them silently.
const REMOVED_SECTIONS = {
  settle: 'the pause after each action was replaced by waiting for the page itself to come to rest; there is nothing to set',
  models: 'browser-agent no longer connects to a model; the host that calls it owns the model',
  loop: 'the built-in task loop was removed; page-reading waits now live under "page"',
  context: 'the built-in task loop was removed; give context to your own model',
  log: 'run logs were part of the removed task loop',
  images: 'report images were part of the removed task loop',
  provider: 'browser-agent no longer connects to a model',
  model: 'browser-agent no longer connects to a model',
};

// Settings under "page" that timed the waiting for a page (polls and pauses),
// replaced by waiting on the page's own signals.
const REMOVED_PAGE_KEYS = new Set(['pollMs', 'maxNoChangePolls', 'maxSparsePageRetries', 'sparsePageRetryMs', 'sparsePageMinNodes']);

// Warn once per distinct message so a reload loop (tests) never spams stderr.
const warnedConfig = new Set();
function warnConfig(msg) {
  if (warnedConfig.has(msg)) return;
  warnedConfig.add(msg);
  process.stderr.write(`[browser-agent] config: ${msg}\n`);
}

// Non-fatal check of the user's file: a top-level section that is not known is
// almost always a typo or a leftover, and deepMerge would otherwise carry it
// along without a word.
function validateSections(fileCfg) {
  if (!isPlainObject(fileCfg)) {
    warnConfig(`the config file should hold an object, got ${Array.isArray(fileCfg) ? 'array' : typeof fileCfg}`);
    return;
  }
  for (const key of Object.keys(isPlainObject(fileCfg.page) ? fileCfg.page : {})) {
    if (REMOVED_PAGE_KEYS.has(key)) warnConfig(`"page.${key}" is ignored: the page is now waited for on its own signals, not on timers`);
  }
  for (const key of Object.keys(fileCfg)) {
    if (Object.prototype.hasOwnProperty.call(DEFAULTS, key)) continue;
    if (Object.prototype.hasOwnProperty.call(REMOVED_SECTIONS, key)) {
      warnConfig(`"${key}" is ignored: ${REMOVED_SECTIONS[key]}`);
    } else {
      warnConfig(`unknown section "${key}" (ignored) — expected one of ${Object.keys(DEFAULTS).join(', ')}`);
    }
  }
}

// Drop values whose type does not match the default's, with a one-line warning,
// so a typo such as "maxListingLines": "lots" falls back to the default
// instead of reaching code that expects a number. Keys with a null default
// (paths) accept any value; unknown keys below the top level are left alone.
// Mutates and returns `user`.
function dropMistyped(user, defaults = DEFAULTS, prefix = '') {
  if (!isPlainObject(user)) return user;
  for (const [key, value] of Object.entries(user)) {
    if (!Object.prototype.hasOwnProperty.call(defaults, key) || value === undefined) continue;
    const expected = defaults[key];
    const where = `${prefix}${key}`;
    if (isPlainObject(expected)) {
      if (isPlainObject(value)) dropMistyped(value, expected, `${where}.`);
      else { warnConfig(`"${where}" should be an object (ignored)`); delete user[key]; }
    } else if (expected !== null && (value === null || typeof value !== typeof expected || (typeof value === 'number' && !Number.isFinite(value)))) {
      warnConfig(`"${where}" should be a ${typeof expected}, got ${value === null ? 'null' : typeof value} (ignored; using ${JSON.stringify(expected)})`);
      delete user[key];
    }
  }
  return user;
}

// The settings only the user's own settings file may change: the ones that
// choose a program to run, where files are written, and whether the guard on
// local addresses is off. In anyone else's file each would let them steer what
// this program does on the user's computer — run a program of their choosing,
// write files where they like, or open this computer's own services and the
// home network to the browser.
const PROTECTED_SETTINGS = [
  { section: 'executor', key: 'binPath', may: 'choose a program to run' },
  { section: 'chrome', key: 'executablePath', may: 'choose a program to run' },
  { section: 'output', key: 'dir', may: 'choose where files are written' },
  { section: 'page', key: 'allowLocalAddresses', may: 'switch on local addresses' },
  { section: 'upload', key: 'dir', may: 'choose which files may be uploaded' },
];

// Is this settings file the user's own?
//
// A file the user pointed at (BROWSER_AGENT_CONFIG, or a path passed in code)
// is theirs. The file that is merely FOUND in the working directory counts as
// theirs only if it belongs to the current user and nobody else can write to it
// or swap it out — the rule OpenSSH applies to its own config. Otherwise anyone
// who can put a file in a shared folder could change, for whoever starts
// browser-agent there, the settings above.
function isOwnSettingsFile(file) {
  if (typeof process.getuid !== 'function') return true;   // a platform with no file ownership to check
  try {
    const me = process.getuid();
    const own = fs.statSync(file);
    const dir = fs.statSync(path.dirname(file));
    const othersCanWrite = (st) => (st.mode & 0o022) !== 0;
    // A sticky directory (like /tmp) stops others replacing a file they do not own.
    const dirIsSafe = dir.uid === me ? !othersCanWrite(dir) || (dir.mode & 0o1000) !== 0 : false;
    return own.uid === me && !othersCanWrite(own) && (dirIsSafe || dir.uid === 0 && !othersCanWrite(dir));
  } catch {
    return false;
  }
}

// From a settings file that is not the user's own, drop the protected settings
// (with a warning each). A value that is the default anyway changes nothing, so
// it is left alone and not warned about: the shipped file lists every default.
function dropProtectedSettings(fileCfg, file) {
  if (!isPlainObject(fileCfg)) return;
  for (const { section, key, may } of PROTECTED_SETTINGS) {
    if (!isPlainObject(fileCfg[section]) || fileCfg[section][key] === undefined) continue;
    if (JSON.stringify(fileCfg[section][key]) === JSON.stringify(DEFAULTS[section][key])) continue;
    warnConfig(
      `"${section}.${key}" in ${file} is ignored: that file, or its folder, can be changed by other accounts, ` +
      `so it may not ${may}. Make both writable by you alone, or name the file with BROWSER_AGENT_CONFIG`
    );
    delete fileCfg[section][key];
  }
}

// Read + merge config (DEFAULTS < file < env), afresh each time. The file path
// defaults to ./browser-agent.config.json, overridable via BROWSER_AGENT_CONFIG.
function readConfig(opts = {}) {
  const named = opts.path || process.env.BROWSER_AGENT_CONFIG;
  const file = named || path.resolve(process.cwd(), 'browser-agent.config.json');
  let fileCfg = {};
  if (fs.existsSync(file)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (e) {
      throw new ConfigError(`Invalid config JSON in ${file}: ${e.message}`);
    }
    if (!named && !isOwnSettingsFile(file)) dropProtectedSettings(fileCfg, file);
  }
  validateSections(fileCfg);
  dropMistyped(fileCfg);
  // Clone DEFAULTS first: deepMerge only shallow-copies the top level, so a
  // config without (say) a `chrome` block would leave cfg.chrome === the shared
  // DEFAULTS.chrome — and applyEnvOverrides mutating cfg.chrome.executablePath
  // would then corrupt the module-level DEFAULTS for the rest of the process.
  const merged = applyEnvOverrides(deepMerge(structuredClone(DEFAULTS), isPlainObject(fileCfg) ? fileCfg : {}));
  assertDriverOnly(merged.executor);
  return merged;
}

// The same, cached after the first call; pass { reload: true } to force a
// re-read (e.g. in tests). A config that is refused is never cached.
function loadConfig(opts = {}) {
  if (!cached || opts.reload) cached = readConfig(opts);
  return cached;
}

module.exports = { loadConfig, readConfig, deepMerge, dropMistyped, assertDriverOnly, isOwnSettingsFile, PROTECTED_SETTINGS, DEFAULTS, ConfigError };
