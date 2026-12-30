#!/usr/bin/env node
'use strict';

// The start page: the runner (./index.js) behind a page in the browser. It is
// what `browser-agent` opens when it is given no goal (and `npm start`): type a
// goal, choose how it should run, press Start, and watch it work. Every option
// the command has is on the page, the settings the command reads from .env are
// under Settings, a goal with its options can be saved as a job, and the runs
// in the runs folder are listed with how they ended.
//
// A web server on this computer only, for one person: it serves one page
// (./ui.html), starts one run at a time, and passes the run's progress, its
// questions and its result to the page. The page opens in Safari, so that it is
// never a tab of the Chrome the model works in.
//
// Anything that can start a run can make a browser act, so the server takes
// requests only from the page it served: every request must carry the token
// that was put in that page's address when it was opened, and must be addressed
// to this server by its own local address (not by a name that was pointed at it).

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const runner = require('./index');
const { saveSettings } = require('./envfile');
const { qrCode } = require('./qr');
const { safeName } = require('../lib/output');
const { readConfig } = require('../lib/config');
const faces = require('../lib/faces');
const { iconStatus } = require('../lib/status-icon');

const PAGE = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');
// What the page draws its faces from, for the data block it has for them. (No
// "<" in it, which could end the block early.)
const FACES = JSON.stringify({
  colors: faces.COLORS, ground: faces.GROUND, body: faces.BODY, eyes: faces.EYES, tools: faces.TOOL_FACES, noteLength: faces.NOTE_LENGTH,
}).replaceAll('<', '\\u003c');
const LOG_NAME = 'run.log';
const RUNS_LISTED = 60;           // earlier runs the page is given, newest first
const LOG_SHOWN = 262144;         // bytes of an earlier run's log the page is given: its end
const EVENT_TEXT = 4000;          // characters of one answer the page's list of steps is given; the log has all of it
const ARG_TEXT = 600;             // and of one argument of a step

// What a run can be started with from the page, beside its goal, and what the
// page's form starts from. (A request that leaves one out gets run()'s own
// default, which for screenshots is off: see runOptions.)
const FORM = {
  signedIn: true, autoApprove: false, images: true, statusIcon: true,
  pauseOnUserInput: true, userIdleMs: '', frontmostTimeoutMs: '', stepAside: true, stepAsideSeconds: '',
};
const OPTION_FIELDS = ['model', 'maxTurns', 'minutes', ...Object.keys(FORM)];
// What the form remembers from one start of the page to the next. Not the
// model (Settings has the one that is used unless a run names another), and
// never auto-approve: going ahead without asking is chosen each time.
const REMEMBERED = OPTION_FIELDS.filter(field => field !== 'model' && field !== 'autoApprove');

// The settings under Settings on the page, and the name each has in .env.
const SETTINGS = {
  model: 'OPENAI_MODEL',
  apiKey: 'OPENAI_API_KEY',
  baseURL: 'OPENAI_BASE_URL',
  api: 'OPENAI_API',
  temperature: 'OPENAI_TEMPERATURE',
  effort: 'OPENAI_REASONING_EFFORT',
  contextLimit: 'OPENAI_CONTEXT_LIMIT',
  contextShare: 'OPENAI_CONTEXT_SHARE',
  runsDir: 'BROWSER_AGENT_RUNS_DIR',
  viewPort: 'VIEW_PORT',
  chromePath: 'BROWSER_AGENT_CHROME_PATH',
};

// The tint of the agent's Chrome (chrome.themeColor), for the page to show, or
// null when it has none. Read without keeping it (see readConfig): a run is to
// find the settings as they are when it starts.
function chromeTint() {
  try {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(readConfig().chrome.themeColor ?? '').trim());
    return m ? `#${m[1]}` : null;
  } catch { return null; /* a settings file with a mistake in it: the run says so when it starts */ }
}

// A model server's address in one spelling, to tell two apart. No address is OpenAI's.
const serverOf = (address) => String(address ?? '').trim().replace(/\/+$/, '') || 'https://api.openai.com/v1';

const cut = (text, max) => (text.length > max ? `${text.slice(0, max)}… (${text.length - max} more characters: the log has all of it)` : text);
// A number of 0 or more that was given (an empty field was not).
const given = (value) => value !== '' && value != null && typeof value !== 'boolean' && Number.isFinite(Number(value)) && Number(value) >= 0;

// One line of a run's progress, as the runner words it for the log (see log()
// in ./index.js), sorted into what it is, so the page can show the steps as a
// list instead of as a terminal:
//   { type: 'start', when, goal }
//   { type: 'turn', turn, in, cached, out, cost }       the model replied
//   { type: 'call', tool, args }                         a step it chose; with `skipped`
//                                                        (the step that failed before it), not carried out
//   { type: 'answer', ok, text }                         how the step before it went, or, with
//                                                        no step before it, words of the model's own
//   { type: 'finishLine', text } · { type: 'told', text } · { type: 'note', text }
function toEvent(line) {
  const text = String(line ?? '');
  let m;
  if ((m = /^(\d{4}-\d\d-\d\dT[\d:.]+Z)\ngoal: ([^]*)$/.exec(text))) return { type: 'start', when: m[1], goal: m[2] };
  if ((m = /^\nturn (\d+)(?: · (\d+) in(?: \((\d+) cached\))? \/ (\d+) out(?: · \$([\d.]+))?)?$/.exec(text))) {
    return { type: 'turn', turn: Number(m[1]), in: Number(m[2] || 0), cached: Number(m[3] || 0), out: Number(m[4] || 0), cost: m[5] === undefined ? null : Number(m[5]) };
  }
  if (text.startsWith('  → ')) {
    const rest = text.slice(4);
    if ((m = /^(\S+) \(not carried out: (.+) failed\)$/.exec(rest))) return { type: 'call', tool: m[1], args: {}, skipped: m[2] };
    const space = rest.indexOf(' ');
    const args = {};
    if (space > 0) {
      // Arguments that are not JSON are a model's mistake: the log shows them as they came.
      try {
        const parsed = JSON.parse(rest.slice(space + 1));
        for (const [name, value] of Object.entries(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {})) {
          if (typeof value === 'string') args[name] = cut(value, ARG_TEXT);
          else if (value === null || typeof value !== 'object') args[name] = value;
          else if (Array.isArray(value) && value.length <= 8 && value.every(v => typeof v === 'string' && v.length <= 40)) args[name] = value;
        }
      } catch { /* shown without them */ }
    }
    return { type: 'call', tool: space > 0 ? rest.slice(0, space) : rest, args };
  }
  if (text.startsWith('  ')) return { type: 'answer', ok: !/^(error\b|✋)/.test(text.slice(2)), text: cut(text.slice(2), EVENT_TEXT) };
  if (text.startsWith('finish line: ')) return { type: 'finishLine', text: text.slice('finish line: '.length) };
  if (text.startsWith('the user added: ')) return { type: 'told', text: text.slice('the user added: '.length) };
  return { type: 'note', text: cut(text.trim(), EVENT_TEXT) };
}

// The options of a run as run() takes them, from what the page (or a saved
// job) says. What is left out is run()'s own default.
function runOptions(body) {
  const above = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
  const executor = {};
  if (body.pauseOnUserInput === false) executor.pauseOnUserInput = false;
  if (given(body.userIdleMs)) executor.userIdleMs = Number(body.userIdleMs);
  if (given(body.frontmostTimeoutMs)) executor.frontmostTimeoutMs = Number(body.frontmostTimeoutMs);
  // run() steps aside unless told not to, so "off" has to be said.
  if (body.stepAside === false) executor.stepAsideOnUserInput = false;
  else {
    if (body.stepAside === true) executor.stepAsideOnUserInput = true;
    if (given(body.stepAsideSeconds)) executor.stepAsideResumeSeconds = Number(body.stepAsideSeconds);
  }
  return {
    // As run() has it: the signed-in windows, unless the page says otherwise.
    signedIn: body.signedIn !== false,
    autoApprove: body.autoApprove === true,
    images: body.images === true,
    statusIcon: body.statusIcon !== false,
    maxTurns: Math.ceil(above(body.maxTurns, runner.DEFAULTS.maxTurns)),
    minutes: above(body.minutes, runner.DEFAULTS.minutes),
    executor: Object.keys(executor).length ? executor : undefined,
  };
}

// The other way: the page's form as it has to be filled to start a run with
// these options again. `model` is the one the run named, empty when it used
// the one from Settings.
function formOf(options, model = '') {
  const input = options.executor || {};
  return {
    model,
    signedIn: options.signedIn, autoApprove: options.autoApprove, images: options.images, statusIcon: options.statusIcon,
    maxTurns: options.maxTurns, minutes: options.minutes,
    pauseOnUserInput: input.pauseOnUserInput !== false,
    userIdleMs: input.userIdleMs ?? '',
    frontmostTimeoutMs: input.frontmostTimeoutMs ?? '',
    stepAside: input.stepAsideOnUserInput !== false,
    stepAsideSeconds: input.stepAsideResumeSeconds ?? '',
  };
}

// The page for watching from a phone (./view.js), served on `port` to the
// local network. Resolves to { address, close } once it listens.
function serveViewPage({ port, watch, stop }) {
  const { createViewServer, viewKey, lanAddress } = require('./view');
  const key = viewKey();
  // Its one control is the emergency stop, as Stop on the start page.
  const view = createViewServer({ key, watch, stop });
  return new Promise((resolve, reject) => {
    view.once('error', reject);
    view.listen(port, '0.0.0.0', () => {
      view.removeListener('error', reject);
      view.on('error', () => {});
      resolve({
        address: `http://${lanAddress() || '<this Mac>'}:${port}/?k=${key}`,
        close: () => new Promise(done => { view.close(() => done()); view.closeAllConnections(); }),
      });
    });
  });
}

// The start page's server. What it reaches outside itself can be replaced, so
// that a test of the server starts no browser, no model and no Finder window,
// and writes nothing outside its own folder:
//   run        the runner's run(goal, opts)
//   runsDir    where the run folders are, whatever the settings say (default:
//              BROWSER_AGENT_RUNS_DIR in env, or runs/ in the working folder)
//   env        where the settings are read, and changed when Settings is saved
//              (default: the environment)
//   envFile    the file Settings is saved in (default: .env in the working folder)
//   prefsFile  where the options last used are kept (default: page.json in
//              ~/.browser-agent)
//   jobsFile   where the saved jobs are kept (default: jobs.json in the working folder)
//   preset     options the form starts from this time, over the ones last used
//              (the command's flags)
//   reveal     shows a folder to the person, or with `select` a file in its
//              folder (default: in the Finder)
//   viewPage   serves the page for watching from a phone (default: ./view.js)
//   models     asks a model server which models it has (default: fetch)
//   page       the page itself, or a function that gives it (default: ./ui.html)
//   token      what the page's address must carry (default: a new random one)
// Returns { server, token, state, stop }; the caller listens.
function createStartServer({
  run = runner.run,
  runsDir: fixedRunsDir,
  env = process.env,
  envFile = path.resolve('.env'),
  prefsFile = path.join(os.homedir(), '.browser-agent', 'page.json'),
  jobsFile = path.resolve('jobs.json'),
  preset = {},
  reveal = (target, select = false) => execFile('open', select ? ['-R', target] : [target]),
  viewPage = serveViewPage,
  models = (url, init) => fetch(url, init),
  page = PAGE,
  token = crypto.randomBytes(24).toString('hex'),
} = {}) {
  let runsDir = fixedRunsDir || runner.runsFolder(env);
  // The page's script and style are let through by this, and nothing else is:
  // text from web pages is shown on the page, and none of it may ever run.
  const nonce = crypto.randomBytes(16).toString('base64');
  const jobs = createJobs(jobsFile);
  const prefs = createPrefs(prefsFile);
  const tint = chromeTint();

  // The one run this server has going, or had last.
  const fresh = () => ({
    running: false, stopping: false, lines: [], times: [], question: null, result: null, prompt: null, notes: [], notesFrom: 0,
    finishLine: null, goal: null, options: null, folder: null, startedAt: null, endedAt: null,
    // The model's newest reply and the newest step (see faceOfStep in lib/faces.js), for the phone page's face.
    turn: 0, step: null, noted: null,
  });
  const state = { id: 0, ...fresh() };
  let stopper = null;
  let answer = null;   // resolves the question that is waiting
  let told = [];       // what the person has said to the run since it last asked (see /tell)
  let browser = null;  // the browser of the run that is going, once it is open

  // Earlier runs, newest first, each with what its log says of it (readRun).
  // A log is read again only when it has changed: the page asks for the state
  // every second, and the log of a long run is megabytes.
  const known = new Map();   // folder name → { stamp, entry }
  function earlierRuns() {
    let names = [];
    try { names = fs.readdirSync(runsDir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name); } catch { /* none yet */ }
    const logs = names.map(name => {
      try { return { name, log: fs.statSync(path.join(runsDir, name, LOG_NAME)) }; } catch { return { name, log: null }; }
    });
    // By when each was last worked in; a folder with no log (yet), by its name.
    logs.sort((a, b) => (b.log?.mtimeMs ?? 0) - (a.log?.mtimeMs ?? 0) || (a.name < b.name ? 1 : -1));
    return logs.slice(0, RUNS_LISTED).map(({ name, log }) => {
      const stamp = log ? `${log.mtimeMs}:${log.size}` : null;
      if (stamp && known.get(name)?.stamp !== stamp) {
        const read = runner.readRun(path.join(runsDir, name));
        if (read) {
          const { summary, finishLine, tokens, files, ...rest } = read;
          known.set(name, { stamp, entry: { name, ...rest, ended: new Date(log.mtimeMs).toISOString(), files: files.length } });
        }
      }
      // No log there (yet, or any more): what was read of it before, or its name alone.
      return known.get(name)?.entry || { name, goal: '' };
    });
  }

  // A run folder named by the page: a direct child of the runs folder that exists, or null.
  function runFolder(name) {
    if (typeof name !== 'string' || !name || safeName(name, '') !== name) return null;
    const dir = path.join(runsDir, name);
    return fs.existsSync(dir) && fs.statSync(dir).isDirectory() ? dir : null;
  }

  // Stop the run that is going, as Stop on the page does. False when none is
  // going, or it has been told to stop already.
  function stop() {
    const going = state.running && stopper && !stopper.signal.aborted;
    if (going) state.stopping = true;
    if (stopper) stopper.abort();
    if (answer) answer('');
    return Boolean(going);
  }

  function start(request) {
    if (state.running) throw new Error('a run is already going');
    // A job is run as it was saved: its goal and its options, nothing from the page.
    const body = request.job != null ? jobs.get(request.job) : request;
    const goal = String(body.goal || '').trim();
    if (!goal) throw new Error('type what the browser should do');
    // The run's folder: an earlier run's, to continue it; one the person named
    // (a plain name in the runs folder, continued if it is there); or a new one.
    let dir;
    if (body.continueFrom) {
      dir = runFolder(body.continueFrom);
      if (!dir) throw new Error('that earlier run is no longer there');
    } else if (String(body.folder ?? '').trim()) {
      const name = String(body.folder).trim();
      if (safeName(name, '') !== name) throw new Error('a folder name is a plain name, without / or : in it, for a folder in the runs folder');
      dir = path.join(runsDir, name);
    } else {
      dir = runner.newRunDir(goal, runsDir, { job: request.job != null ? body.name : undefined });
    }
    const options = runOptions(body);
    const named = String(body.model || '').trim();
    const model = named || env.OPENAI_MODEL;
    // The form opens next time as it was left (a job is not the form, and neither is a bare request).
    const chosen = Object.fromEntries(REMEMBERED.filter(field => body[field] !== undefined).map(field => [field, body[field]]));
    if (request.job == null && Object.keys(chosen).length) prefs.save(chosen);

    Object.assign(state, fresh(), {
      id: state.id + 1, running: true, goal, folder: path.basename(dir), startedAt: Date.now(),
      // What the page says about the run, and (form) what to fill in to run it again.
      options: {
        model: model || '', signedIn: options.signedIn, autoApprove: options.autoApprove, images: options.images, maxTurns: options.maxTurns, minutes: options.minutes,
        job: request.job != null ? body.name : null, continued: fs.existsSync(dir), form: formOf(options, named),
      },
    });
    stopper = new AbortController();
    told = [];
    run(goal, {
      model,
      apiKey: env.OPENAI_API_KEY || 'none',
      baseURL: env.OPENAI_BASE_URL || undefined,
      api: env.OPENAI_API || 'chat',
      ...runner.modelSettings(env),
      dir,
      runsDir,
      ...options,
      signal: stopper.signal,
      log: (line) => {
        state.lines.push(line);
        state.times.push(Date.now());
        // The finish line, as soon as it is set or changed (onStep has it a turn later).
        const set = /^ {2}ok: the finish line is (?:set|now|unchanged): ([^]+)$/.exec(line);
        if (set) state.finishLine = set[1];
        const event = toEvent(line);
        if (event.type === 'turn') state.turn = event.turn;
        else if (event.type === 'answer') { if (state.step) state.step.over = true; }
        else if (event.type === 'call' && !event.skipped) {
          // The first note of a reply: the others are a few words.
          const note = state.noted !== state.turn && faces.isNote(event.args);
          if (note) state.noted = state.turn;
          state.step = { tool: event.tool, at: Date.now(), note, over: false };
        }
        console.error(line);
      },
      // What the model was given, and its notes as it goes (for the phone page).
      onStart: (prompt) => { state.prompt = prompt; },
      onStep: ({ turn, finishLine, said, steps }) => {
        if (finishLine) state.finishLine = finishLine;
        if (said) state.notes.push({ turn, tool: null, memo: said, what: null });
        for (const step of steps) state.notes.push({ turn, ...step });
        // Only the newest 3000 are kept; notesFrom counts the ones let go, so a
        // watcher asking by position keeps its place (see /notes in view.js).
        if (state.notes.length > 3000) { const gone = state.notes.length - 3000; state.notes.splice(0, gone); state.notesFrom += gone; }
      },
      // The run's browser, to say why its input is held and to bring it forward (see /front).
      onBrowser: (opened) => { browser = opened; },
      // What the person typed into "Tell it" since the run last asked.
      hear: () => told.splice(0),
      ask: (question) => new Promise(resolve => {
        state.question = question;
        answer = (text) => { state.question = null; answer = null; resolve(text); };
      }),
    }).then(
      (result) => { state.result = { ...result, folder: path.basename(result.dir) }; },
      (err) => { state.result = { status: 'failed', success: false, summary: err?.message || String(err), files: [], turns: 0, tokens: { in: 0, out: 0, cached: 0 }, cost: null }; },
    ).finally(() => {
      state.running = false;
      state.stopping = false;
      state.question = null;
      state.endedAt = Date.now();
      browser = null;
      if (answer) answer('');
    });
  }

  // Settings: what the page shows of them (never the key itself), and saving them.
  const port = (value) => (Number.isInteger(Number(value)) && Number(value) >= 1024 && Number(value) <= 65535 ? Number(value) : null);
  const settings = () => ({
    model: env.OPENAI_MODEL || '',
    keySet: Boolean(env.OPENAI_API_KEY),
    baseURL: env.OPENAI_BASE_URL || '',
    api: env.OPENAI_API === 'responses' ? 'responses' : 'chat',
    temperature: env.OPENAI_TEMPERATURE || '',
    effort: env.OPENAI_REASONING_EFFORT || '',
    contextLimit: env.OPENAI_CONTEXT_LIMIT || '',
    contextShare: env.OPENAI_CONTEXT_SHARE || '',
    runsDir: env.BROWSER_AGENT_RUNS_DIR || '',
    viewPort: env.VIEW_PORT || '',
    chromePath: env.BROWSER_AGENT_CHROME_PATH || '',
  });
  const CHECKS = {
    baseURL: (v) => { let url; try { url = new URL(v); } catch { url = null; } if (!url || !/^https?:$/.test(url.protocol)) throw new Error('the server address must start with http:// or https://'); },
    api: (v) => { if (v !== 'chat' && v !== 'responses') throw new Error('the API is chat or responses'); },
    temperature: (v) => { if (!(Number(v) >= 0 && Number(v) <= 2)) throw new Error('the temperature is a number from 0 to 2'); },
    contextLimit: (v) => { if (!(Number.isInteger(Number(v)) && Number(v) > 0)) throw new Error('the context window is a whole number of tokens'); },
    contextShare: (v) => { if (!(Number(v) > 0 && Number(v) <= 1)) throw new Error('the share of the context window is more than 0 and at most 1'); },
    viewPort: (v) => { if (port(v) === null) throw new Error('the port for the phone page is a number from 1024 to 65535'); },
  };
  function saveAll(body) {
    const changes = {};
    for (const [field, name] of Object.entries(SETTINGS)) {
      if (field === 'apiKey') {
        // The key changes only when a new one is typed, or it is taken out.
        if (body.removeKey === true) changes[name] = '';
        else if (typeof body.apiKey === 'string' && body.apiKey.trim()) changes[name] = body.apiKey.trim();
        continue;
      }
      if (body[field] === undefined) continue;
      const value = String(body[field] ?? '').trim();
      if (/[\r\n]/.test(value)) throw new Error('a setting is one line');
      if (value) CHECKS[field]?.(value);
      // Chat Completions is what no setting means.
      changes[name] = field === 'api' && value === 'chat' ? '' : value;
    }
    // A key is one server's. When the address changes and no key came with it,
    // the saved key is taken out, not left to be sent to a server it was not made for.
    if (changes.OPENAI_BASE_URL !== undefined && serverOf(changes.OPENAI_BASE_URL) !== serverOf(env.OPENAI_BASE_URL) && changes.OPENAI_API_KEY === undefined) changes.OPENAI_API_KEY = '';
    saveSettings(envFile, changes);
    const was = { runsDir: env.BROWSER_AGENT_RUNS_DIR || '', viewPort: env.VIEW_PORT || '' };
    for (const [name, value] of Object.entries(changes)) { if (value) env[name] = value; else delete env[name]; }
    // Where the runs are, and the phone page, follow at once when they were changed.
    if ((env.BROWSER_AGENT_RUNS_DIR || '') !== was.runsDir) { runsDir = runner.runsFolder(env); known.clear(); }
    if ((env.VIEW_PORT || '') !== was.viewPort || viewError) return serveView(port(env.VIEW_PORT));
    return null;
  }

  // What the phone page is told: the run as it stands, with a face and a few
  // words for what it is doing (the menu bar icon's), or for how the last one ended.
  function watch() {
    if (state.running) {
      const { face, detail } = iconStatus({ hold: browser?.holdState?.(), asking: Boolean(state.question), turn: state.turn, step: state.step });
      return { ...state, face, says: detail };
    }
    const r = state.result;
    if (!r) return state;
    const face = r.tripwire || r.status === 'failed' ? 'failed' : r.status !== 'done' ? 'stopped' : r.success === false ? 'unsure' : 'done';
    return { ...state, face, says: `${faces.FACE_WORDS[face]}. The last run has ended.` };
  }

  // The page for watching from a phone: served while the setting has a port.
  let view = null;        // { port, address, code, close }
  let viewError = null;
  let viewTurn = Promise.resolve();
  function serveView(wanted) {
    viewTurn = viewTurn.then(async () => {
      if ((view?.port ?? null) === wanted && !viewError) return;
      if (view) { await view.close().catch(() => {}); view = null; }
      viewError = null;
      if (!wanted) return;
      try {
        view = { port: wanted, ...(await viewPage({ port: wanted, watch, stop })) };
        // The address as a code for the phone's camera: it ends in a long key nobody wants to type.
        view.code = qrCode(view.address);
        console.error(`To watch from a phone on the same Wi-Fi: ${view.address}`);
      } catch (err) {
        viewError = `the phone page could not start on port ${wanted}: ${err?.message || err}`;
        console.error(viewError);
      }
    });
    return viewTurn;
  }
  const shownView = () => (view ? { address: view.address, port: view.port, code: view.code } : null);

  const routes = {
    'GET /state': (body, url) => {
      const from = Math.max(0, Number(url.searchParams.get('from')) || 0);
      const lines = state.lines.slice(from);
      return {
        id: state.id, running: state.running, stopping: state.stopping, question: state.question, result: state.result,
        goal: state.goal, options: state.options, folder: state.folder, finishLine: state.finishLine,
        startedAt: state.startedAt, endedAt: state.endedAt, now: Date.now(),
        // Why the run's input is being held back right now, if it is.
        hold: (state.running && !state.question && browser?.holdState?.()) || null,
        lines, next: state.lines.length,
        events: lines.map((line, i) => ({ at: state.times[from + i], ...toEvent(line) })),
        defaults: { model: env.OPENAI_MODEL || '', ...runner.DEFAULTS, ...FORM, ...prefs.get(), ...preset },
        factory: { ...runner.DEFAULTS, ...FORM },
        settings: settings(),
        where: { folder: process.cwd(), runsDir, envFile, home: os.homedir(), tint },
        view: shownView(), viewError,
        runs: earlierRuns(), jobs: jobs.list(),
      };
    },
    'POST /run': (body) => { start(body); return {}; },
    // Save a goal and its options under a name (a job of that name is replaced), or forget one.
    'POST /jobs/save': (body) => { jobs.save(body); return {}; },
    'POST /jobs/delete': (body) => { jobs.remove(body.name); return {}; },
    'POST /answer': (body) => { if (answer) answer(String(body.text || '')); return {}; },
    'POST /stop': () => { stop(); return {}; },
    // Something for the run to know while it works: it reads it before its next step.
    'POST /tell': (body) => {
      if (!state.running) throw new Error('no run is going');
      const text = String(body.text || '').trim();
      if (!text) throw new Error('type what the run should know');
      told.push(text);
      return {};
    },
    // Bring the run's Chrome back to the front: its input waits while another app is.
    'POST /front': async () => {
      if (!state.running || !browser) throw new Error('no browser is open for a run');
      return { raised: await browser.toFront() === true };
    },
    // Show a run's folder in the Finder, a file in it, or the runs folder itself.
    'POST /open': (body) => {
      if (body.runs === true) {
        fs.mkdirSync(runsDir, { recursive: true });
        reveal(runsDir);
        return {};
      }
      const dir = runFolder(body.folder);
      if (!dir) throw new Error('that folder is no longer there');
      if (body.file == null) { reveal(dir); return {}; }
      // A file is shown in its folder, never opened: what a run saved came from the web.
      const file = typeof body.file === 'string' && body.file && safeName(body.file, '') === body.file ? path.join(dir, body.file) : null;
      if (!file || !fs.existsSync(file)) throw new Error('that file is no longer there');
      reveal(file, true);
      return {};
    },
    // An earlier run: what its log says of it, its files, and the end of its log.
    'GET /earlier': (body, url) => {
      const name = url.searchParams.get('name');
      const dir = runFolder(name);
      if (!dir) throw new Error('that earlier run is no longer there');
      const read = runner.readRun(dir) || { goal: '', started: null, status: null, success: null, tripwire: null, summary: '', finishLine: null, turns: null, tokens: null, cost: null, files: [] };
      const files = read.files.slice(0, 500).map(file => {
        try { return { name: file, size: fs.statSync(path.join(dir, file)).size }; } catch { return { name: file, size: null }; }
      });
      let log = '';
      let ended = null;
      let cutFrom = 0;
      try {
        const file = path.join(dir, LOG_NAME);
        const stat = fs.statSync(file);
        ended = new Date(stat.mtimeMs).toISOString();
        cutFrom = Math.max(0, stat.size - LOG_SHOWN);
        const fd = fs.openSync(file, 'r');
        try {
          const bytes = Buffer.alloc(stat.size - cutFrom);
          log = bytes.subarray(0, fs.readSync(fd, bytes, 0, bytes.length, cutFrom)).toString('utf8');
        } finally { fs.closeSync(fd); }
      } catch { /* no log there */ }
      return { name, dir, ...read, files, fileCount: read.files.length, ended, log, logCut: cutFrom > 0 };
    },
    // What the model of the run on the page was given: the goal, the opening message, the standing instructions.
    'GET /prompt': () => ({ id: state.id, prompt: state.prompt }),
    'POST /settings': async (body) => {
      await saveAll(body);
      return { settings: settings(), view: shownView(), viewError };
    },
    // Ask the model server which models it has, with what is typed in Settings
    // (or what is saved): a check of the address and the key before a run needs them.
    'POST /models': async (body) => {
      const base = serverOf(body.baseURL ?? env.OPENAI_BASE_URL);
      CHECKS.baseURL(base);
      // The key that was typed; or the saved one, for the server it was saved for and no other.
      const saved = body.removeKey === true || base !== serverOf(env.OPENAI_BASE_URL) ? '' : env.OPENAI_API_KEY;
      const key = String(body.apiKey || '').trim() || saved || '';
      let res;
      try {
        res = await models(`${base}/models`, { headers: key ? { authorization: `Bearer ${key}` } : {}, signal: AbortSignal.timeout(10000) });
      } catch (err) {
        throw new Error(err?.name === 'TimeoutError' ? 'the server did not answer in 10 seconds' : `the server could not be reached: ${err?.cause?.message || err?.message || err}`);
      }
      if (res.status === 401 || res.status === 403) throw new Error(key ? 'the server refused the key' : 'the server wants a key');
      if (!res.ok) throw new Error(`the server answered with an error (${res.status})`);
      let list = [];
      try { const data = await res.json(); list = Array.isArray(data) ? data : data?.data || data?.models || []; } catch { /* reached, but it lists nothing readable */ }
      const ids = [...new Set(list.map(m => (typeof m === 'string' ? m : m?.id || m?.name)).filter(id => typeof id === 'string' && id && id.length <= 200))];
      return { models: ids.sort().slice(0, 2000) };
    },
  };

  // Whatever a request holds, it gets an answer and nothing more: nothing that
  // goes wrong in answering one may end the process, which has a run going.
  const server = http.createServer((req, res) => {
    const send = (status, type, text, more = {}) => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', ...more });
      res.end(text);
    };
    try {
      const url = new URL(req.url, 'http://local');
      const mine = req.headers.host === `127.0.0.1:${server.address().port}`;
      const shown = url.pathname === '/' ? url.searchParams.get('t') : req.headers['x-token'];
      if (!mine || shown !== token) return send(403, 'text/plain', 'This page belongs to a browser-agent that was started in a terminal. Open the address it printed.');
      if (req.method === 'GET' && url.pathname === '/') {
        const html = (typeof page === 'function' ? page() : page).replaceAll('{{nonce}}', nonce).replace('{{faces}}', () => FACES);
        return send(200, 'text/html; charset=utf-8', html, {
          'content-security-policy': `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
          'x-frame-options': 'DENY',
          'cross-origin-opener-policy': 'same-origin',
        });
      }

      const route = routes[`${req.method} ${url.pathname}`];
      if (!route) return send(404, 'text/plain', 'not found');
      let raw = '';
      req.on('data', chunk => { raw += chunk; if (raw.length > 1e6) req.destroy(); });
      req.on('end', () => {
        new Promise(resolve => resolve(route(raw ? JSON.parse(raw) : {}, url))).then(
          (result) => send(200, 'application/json', JSON.stringify(result)),
          (err) => send(400, 'application/json', JSON.stringify({ error: err?.message || String(err) })),
        ).catch(() => { if (!res.headersSent) send(500, 'text/plain', 'that did not work'); });
      });
    } catch {
      // An address that is not one (the URL parser refused it).
      if (!res.headersSent) send(400, 'text/plain', 'not an address this page has');
    }
  });
  // The phone page is served while this one is, when the settings ask for it.
  server.on('listening', () => { serveView(port(env.VIEW_PORT)); });
  server.on('close', () => { serveView(null); });

  return { server, token, state, stop };
}

// A JSON file readable only by this account, written whole to a new file that
// then takes the old one's place, so a crash mid-write never leaves half a file.
function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, file);
}

// Saved jobs: a goal with the options it runs with, under a name the person
// gives it. Kept in one JSON file, readable only by this account (goals can
// be personal).
const JOB_FIELDS = ['goal', ...OPTION_FIELDS];
const MAX_NAME = 80;

function createJobs(file) {
  let saved = [];
  try {
    const read = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(read)) saved = read.filter(job => job && typeof job.name === 'string' && typeof job.goal === 'string');
  } catch (err) {
    // No file yet is an empty list; a file that cannot be read is not overwritten by one.
    if (err.code !== 'ENOENT') throw new Error(`the saved jobs in ${file} could not be read: ${err.message}`);
  }
  const nameOf = (name) => String(name ?? '').trim().replace(/\s+/g, ' ');
  const find = (name) => saved.findIndex(job => job.name === nameOf(name));
  return {
    list: () => saved.map(job => ({ ...job })),
    get(name) {
      const at = find(name);
      if (at < 0) throw new Error('that job is no longer there');
      return saved[at];
    },
    save(body) {
      const name = nameOf(body.name);
      if (!name) throw new Error('give the job a name');
      if (name.length > MAX_NAME) throw new Error(`a job name can be at most ${MAX_NAME} characters`);
      if (!String(body.goal || '').trim()) throw new Error('type what the browser should do');
      const job = { name };
      for (const field of JOB_FIELDS) if (body[field] !== undefined && body[field] !== '') job[field] = body[field];
      job.goal = String(job.goal).trim();
      const at = find(name);
      if (at < 0) saved.push(job); else saved[at] = job;
      saved.sort((a, b) => a.name.localeCompare(b.name));
      writeJson(file, saved);
    },
    remove(name) {
      const at = find(name);
      if (at < 0) throw new Error('that job is no longer there');
      saved.splice(at, 1);
      writeJson(file, saved);
    },
  };
}

// The options the form was last started with, so that it opens as it was
// left. A file that cannot be read or written only means it opens as new:
// remembering is a convenience, and never stops a run.
function createPrefs(file) {
  let kept = {};
  try {
    const read = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (read?.options && typeof read.options === 'object' && !Array.isArray(read.options)) {
      for (const field of REMEMBERED) {
        const value = read.options[field];
        if (['string', 'number', 'boolean'].includes(typeof value)) kept[field] = value;
      }
    }
  } catch { /* none yet */ }
  return {
    get: () => ({ ...kept }),
    save(options) {
      kept = options;
      try { writeJson(file, { options }); } catch { /* not kept this time */ }
    },
  };
}

// Serve the start page and open it: what `browser-agent` does when it is given
// no goal, and `npm start`. `flags` are the command's own (see cli.js): the
// ones that name a model server count for this time, and the rest are what the
// form starts from.
function openStartPage(flags = {}) {
  if (flags.model) process.env.OPENAI_MODEL = flags.model;
  if (flags.baseUrl) process.env.OPENAI_BASE_URL = flags.baseUrl;
  if (flags.api) process.env.OPENAI_API = flags.api;
  const preset = {};
  if (flags.signedIn === false) preset.signedIn = false;
  if (flags.autoApprove) preset.autoApprove = true;
  if (flags.images) preset.images = true;
  if (flags.statusIcon === false) preset.statusIcon = false;
  if (flags.maxTurns) preset.maxTurns = flags.maxTurns;
  if (flags.minutes) preset.minutes = flags.minutes;
  const input = flags.executor || {};
  if (input.pauseOnUserInput === false) preset.pauseOnUserInput = false;
  if (input.userIdleMs !== undefined) preset.userIdleMs = input.userIdleMs;
  if (input.frontmostTimeoutMs !== undefined) preset.frontmostTimeoutMs = input.frontmostTimeoutMs;
  if (input.stepAsideOnUserInput !== undefined) preset.stepAside = input.stepAsideOnUserInput;
  if (input.stepAsideResumeSeconds !== undefined) preset.stepAsideSeconds = input.stepAsideResumeSeconds;

  const { server, token, stop } = createStartServer({ preset, runsDir: flags.runsDir ? runner.runsFolder({ BROWSER_AGENT_RUNS_DIR: flags.runsDir }) : undefined });
  server.listen(0, '127.0.0.1', () => {
    const address = `http://127.0.0.1:${server.address().port}/?t=${token}`;
    console.error(`browser-agent is ready at ${address}\nPress Ctrl-C here to quit.`);
    // Safari, so the page is not a tab in the Chrome the model works in; the
    // default browser if there is no Safari.
    if (flags.open !== false) execFile('open', ['-a', 'Safari', address], (err) => { if (err) execFile('open', [address]); });
  });
  process.on('SIGINT', () => {
    if (stop()) { console.error('\nstopping the run… (Ctrl-C again to quit now)'); return; }
    process.exit(130);
  });
  return server;
}

if (require.main === module) {
  try { process.loadEnvFile(); } catch { /* no .env in the working folder */ }
  openStartPage();
}

module.exports = { createStartServer, openStartPage, toEvent, runOptions, formOf };
