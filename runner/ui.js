#!/usr/bin/env node
'use strict';

// The start page: the runner (./index.js) behind a page in the browser. It is
// what `browser-agent` opens when it is given no goal (and `npm start`): type a
// goal, choose how it should run, press Start, and watch it work. Every option
// the command has is on the page, the settings the command reads from .env are
// under Settings, and the jobs (./job.js) and runs in the runs folder are listed
// with how they stand or ended. A job is the same folder here and for the command.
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
const { JOB_FILE, LOG_NAME, filesIn, isJob, newJobDir, replaceFile, unusedPath } = require('./files');
const { DEFAULTS: ROW_LIMITS, openTable, readJob, rowNumbers, runDue, runJob, tally } = require('./job');
const { toEvent } = require('./log');
const { OPTIONS, forRun } = require('./options');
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
const RUNS_LISTED = 60;           // earlier runs the page is given, newest first
const LOG_SHOWN = 262144;         // bytes of an earlier run's log the page is given: its end
const ROWS_SHOWN = 5;             // rows to check, and changes, a job's card has at most
const CLOCK_MS = 500;             // how often the clock of the jobs is looked at
const isTable = (file) => /\.csv$/i.test(file);

// What a run or a job can be started with from the page, beside its goal and its
// folder, and what the page's form starts from.
const FORM = Object.fromEntries(Object.entries(OPTIONS).filter(([, { page }]) => page !== undefined).map(([name, { page }]) => [name, page]));
// Their flags, which the page shows, and writes a run down as a command with.
const FLAGS = { folder: { flag: '--out' }, ...Object.fromEntries(Object.keys(FORM).map(name => [name, { flag: OPTIONS[name].flag, sets: OPTIONS[name].sets }])) };
// What the form remembers from one start of the page to the next. Not the
// model (Settings has the one that is used unless a run names another), and
// never auto-approve: going ahead without asking is chosen each time.
const REMEMBERED = Object.keys(FORM).filter(name => !OPTIONS[name].once);
// What a job keeps of it. What the form leaves empty is taken out of the job.
const KEPT = Object.keys(FORM).filter(name => OPTIONS[name].kept);
const NOTHING = Object.fromEntries(KEPT.map(name => [name, '']));
// What a job is told for this once, which leaves its clock as it is.
const ONCE = Object.keys(OPTIONS).filter(name => OPTIONS[name].job && !OPTIONS[name].kept);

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

// The page's form as it has to be filled to start a run, or a job, with these
// options again. What they leave out is as run() has it, which for screenshots is off.
const formOf = (options, fields = Object.keys(FORM)) => Object.fromEntries(fields.map((name) => {
  const { input } = OPTIONS[name];
  const value = (input ? options.executor?.[input] : options[name]) ?? (name === 'images' ? false : FORM[name]);
  return [name, Array.isArray(value) ? value.join(', ') : value];
}));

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
//   jobsFile   where an earlier version kept saved jobs: they are made into folders
//              (default: jobs.json in the working folder)
//   preset     options the form starts from this time, over the ones last used
//              (the command's flags)
//   reveal     shows a folder to the person, or with `select` a file in its
//              folder (default: in the Finder)
//   viewPage   serves the page for watching from a phone (default: ./view.js)
//   notify     tells a person of a change, or of a row that needs them (see ./job.js)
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
  notify,
  models = (url, init) => fetch(url, init),
  page = PAGE,
  token = crypto.randomBytes(24).toString('hex'),
} = {}) {
  let runsDir = fixedRunsDir || runner.runsFolder(env);
  // The page's script and style are let through by this, and nothing else is:
  // text from web pages is shown on the page, and none of it may ever run.
  const nonce = crypto.randomBytes(16).toString('base64');
  const prefs = createPrefs(prefsFile);
  const tint = chromeTint();

  // The run this server has going, or had last: of a job, one row's after another's.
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
  let latest = null;   // what came of the newest run, once it has ended

  // What is in the runs folder: jobs, and earlier runs, newest first, each with
  // what its log says of it (readRun). Both are read again only when they have
  // changed: the page asks for the state every second, and the log of a long run is
  // megabytes.
  const known = new Map();   // folder name → { stamp, entry }, and for a job the files it is made of
  const statOf = (file) => { try { return fs.statSync(file); } catch { return null; } };
  const stampOf = (stat) => stat && `${stat.mtimeMs}:${stat.size}`;
  function listed() {
    let names = [];
    try { names = fs.readdirSync(runsDir, { withFileTypes: true }).filter(e => e.isDirectory() && !e.name.startsWith('.')).map(e => e.name); } catch { /* none yet */ }
    const all = names.map(name => ({ name, log: statOf(path.join(runsDir, name, LOG_NAME)) }));
    const jobs = all.filter(({ name, log }) => !log && isJob(path.join(runsDir, name)));
    // By when each was last worked in; a folder with no log (yet), by its name.
    const runs = all.filter(one => !jobs.includes(one)).sort((a, b) => (b.log?.mtimeMs ?? 0) - (a.log?.mtimeMs ?? 0) || (a.name < b.name ? 1 : -1));
    return {
      jobs: jobs.map(({ name }) => jobEntry(name)).sort((a, b) => a.name.localeCompare(b.name)),
      runs: runs.slice(0, RUNS_LISTED).map(({ name, log }) => {
        const stamp = stampOf(log);
        if (stamp && known.get(name)?.stamp !== stamp) {
          const read = runner.readRun(path.join(runsDir, name));
          if (read) {
            const { summary, finishLine, filled, tokens, files, ...rest } = read;
            known.set(name, { stamp, entry: { name, ...rest, ended: new Date(log.mtimeMs).toISOString(), files: files.length, tables: files.filter(isTable) } });
          }
        }
        // No log there (yet, or any more): what was read of it before, or its name alone.
        return known.get(name)?.entry || { name, goal: '' };
      }),
    };
  }
  const standsOf = ({ each }, rows) => (each ? tally(rows) : rows[0].status || 'not run yet');
  // A job as its card shows it: how it stands, what waits for a person, what has
  // changed, and (form) what to fill in to change it.
  function jobEntry(name) {
    const dir = path.join(runsDir, name);
    // (The stamp is from before it is read: what changes meanwhile is read the next time.)
    const stamp = known.get(name)?.files?.map(file => stampOf(statOf(file))).join();
    if (!stamp || known.get(name).stamp !== stamp) {
      const { settings, rows, due, changes, error } = readJob(dir);
      const { each = '' } = settings;
      const inside = path.relative(runsDir, each);
      const check = rows.filter(({ status }) => status === 'check').map(({ filled, ...row }) => ({ ...row, folder: row.folder && path.join(name, row.folder) }));
      known.set(name, {
        stamp,
        files: [path.join(dir, JOB_FILE), path.join(dir, 'rows.jsonl'), each && isJob(each) ? path.join(each, 'table.csv') : each],
        entry: {
          name, goal: settings.goal || '', error, due, stands: error ? '' : standsOf(settings, rows),
          // Without a table there is one run at a time, which is the thing to look at.
          filled: each ? {} : rows[0]?.filled || {}, last: !each && rows[0]?.folder ? path.join(name, rows[0].folder) : null,
          toCheck: check.length, check: check.slice(0, ROWS_SHOWN), changes: changes.slice(-ROWS_SHOWN).reverse(), tables: filesIn(dir).filter(isTable),
          form: { ...formOf(settings, KEPT), each: each && !inside.startsWith('..') ? inside : each },
        },
      });
    }
    return { ...known.get(name).entry, next: clocks.get(name)?.last.next ?? null };
  }

  // A folder named by the page, when it is there: one in the runs folder, or the run of a job inside the job's.
  function runFolder(name) {
    const parts = String(name ?? '').split('/');
    if (parts.length > 1 && !(parts.length === 3 && parts[1] === 'runs' && isJob(path.join(runsDir, parts[0])))) return null;
    if (parts.some(part => !part || safeName(part, '') !== part)) return null;
    const dir = path.join(runsDir, ...parts);
    return fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? dir : null;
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

  // Start what the page asks for. A goal with a table or a clock is a job, and so is
  // whatever goes on in a job's folder; anything else is one run. A job that is there
  // needs no goal: it goes on as it was set up. What cannot start is thrown, for the
  // form to say, and { idle } says why a job had nothing to run.
  async function start(body) {
    if (state.running) throw new Error('a run is already going');
    const goal = String(body.goal ?? '').trim();
    const folder = String(body.folder ?? '').trim();
    if (folder && safeName(folder, '') !== folder) throw new Error('a folder name is a plain name, without / or : in it, for a folder in the runs folder');
    const dir = folder && path.join(runsDir, folder);
    const there = Boolean(dir) && isJob(dir);
    if (!goal && !there) throw new Error('type what the browser should do');
    if (!goal) {
      // How a job is to use the mouse is not its own to keep: that is as the form was last left.
      const usual = Object.entries(prefs.get()).filter(([name]) => !KEPT.includes(name));
      return goOn(folder, forRun({ ...Object.fromEntries(usual), ...body }));
    }
    const options = forRun(body);
    // The form opens next time as it was left (a bare request is not the form).
    const chosen = Object.fromEntries(REMEMBERED.filter(field => body[field] !== undefined).map(field => [field, body[field]]));
    if (Object.keys(chosen).length) prefs.save(chosen);
    if (there || options.each || options.every) return goOn(path.basename(dir || newJobDir(goal, runsDir)), { ...NOTHING, ...options, goal });
    return carryOut((given) => follow(goal, { ...options, ...given, dir: dir || runner.newRunDir(goal, runsDir) }), (result) => { state.result = shown(result); });
  }
  const shown = (result) => ({ ...result, folder: path.relative(runsDir, result.dir) });

  // Carry out `work`: one run, or a job with as many as there are in it. It calls
  // follow() for each, and gets to the first of them in one go: with none on its way by
  // then, it was refused or had nothing to do. `show` is given what came of it.
  async function carryOut(work, show) {
    stopper = new AbortController();
    told = [];
    latest = null;
    const over = (async () => {
      try {
        return show(await work({ runsDir, signal: stopper.signal, hear: () => told.splice(0), ask }));
      } catch (err) {
        if (!state.running) throw err;
        state.result = { status: 'failed', success: false, summary: err?.message || String(err), files: [], turns: 0, tokens: { in: 0, out: 0, cached: 0 }, cost: null };
      } finally {
        Object.assign(state, { running: false, stopping: false, question: null });
        if (answer) answer('');
      }
    })();
    return state.running ? null : over;
  }
  const ask = (question) => new Promise(resolve => {
    state.question = question;
    answer = (text) => { state.question = null; answer = null; resolve(text); };
  });

  // Carry out a run and show it. When it is one of a job, `row` says which.
  async function follow(goal, options, row = null) {
    const folder = path.relative(runsDir, options.dir);
    const model = options.model || env.OPENAI_MODEL;
    Object.assign(state, fresh(), {
      id: state.id + 1, running: true, goal, folder, startedAt: Date.now(),
      // What the page says about the run, and (form) what to fill in to run it again.
      options: { model: model || '', job: row && folder.split(path.sep)[0], row: options.each ? row : null, continued: fs.existsSync(options.dir), form: formOf(options) },
    });
    try {
      latest = await run(goal, {
        apiKey: env.OPENAI_API_KEY || 'none',
        baseURL: env.OPENAI_BASE_URL || undefined,
        api: env.OPENAI_API || 'chat',
        ...runner.modelSettings(env),
        ...options,
        model,
        log: (line) => {
          state.lines.push(line);
          state.times.push(Date.now());
          // The finish line, as soon as it is set or changed (onStep has it a turn later).
          const set = /^ {2}ok: the finish line is (?:set|now|unchanged): ([^]+)$/.exec(line);
          if (set) state.finishLine = set[1];
          const event = toEvent(line);
          if (event.type === 'turn') state.turn = event.turn;
          else if (event.type === 'finishLine') state.finishLine = event.text;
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
      });
      return latest;
    } finally {
      browser = null;
      state.endedAt = Date.now();
    }
  }

  // Go on with a job, for a person or for the clock.
  function goOn(name, options, clock) {
    const began = Date.now();
    const said = [];   // what it says beside how each row went
    const log = (line) => { console.error(line); if (!/^\s*===/.test(line)) said.push(line); };
    return carryOut((given) => {
      const all = { ...options, ...given, run: follow, notify, log };
      return clock ? runDue(name, all, clock.last) : runJob(name, all);
    }, (last) => {
      const { dir, settings, rows, ended, cost } = last;
      if (last.next) clocks.set(name, { options, last });
      else if (!ONCE.some(option => option in options)) clocks.delete(name);
      if (!latest) return { idle: [ended, ...said, `Nothing is due now: ${standsOf(settings, rows)}`].filter(Boolean).join('\n') };
      // Without a table it was one run, which is shown as any other.
      state.result = !settings.each ? shown(latest) : {
        job: name, folder: name, dir, files: filesIn(dir).filter(file => isTable(file) || file === 'notes.md'), took: Date.now() - began,
        status: ended ? 'stopped' : 'done', success: !rows.some(({ status }) => ['', 'not done', 'check'].includes(status)), tripwire: latest.tripwire,
        summary: [ended, ...said].filter(Boolean).join('\n\n'), turns: null, tokens: null, cost,
      };
      return null;
    });
  }

  // The jobs on the clock, which is kept as long as this server is there: name →
  // { options, last }, the last being what came of it the last time. They go one at a
  // time, the one that has been due the longest first, and as long as their folder is there.
  const clocks = new Map();
  const ticking = setInterval(() => {
    const [name, clock] = [...clocks].filter(([name]) => isJob(path.join(runsDir, name))).sort(([, a], [, b]) => a.last.next - b.last.next)[0] || [];
    if (clock?.last.next <= Date.now() && !state.running) goOn(name, clock.options, clock).catch(err => console.error(err));
  }, CLOCK_MS);
  ticking.unref();

  // Change a job, or set one up, and run nothing (limit).
  const change = (name, options) => runJob(name, { ...options, limit: 0, runsDir, log: (line) => console.error(line) });
  // What the form says is what the job is from now on.
  const setUp = async ({ goal, ...form }, name) => change(name, { ...NOTHING, ...forRun(form), goal: String(goal ?? '').trim() });

  // The jobs an earlier version kept in one file, each made into the folder that a job
  // is now. The file stays, under another name.
  if (fs.existsSync(jobsFile)) {
    let saved;
    try { saved = JSON.parse(fs.readFileSync(jobsFile, 'utf8')).filter(job => job?.goal); } catch (err) { throw new Error(`the saved jobs in ${jobsFile} could not be read: ${err.message}`); }
    const kept = unusedPath(jobsFile, '.old');
    fs.renameSync(jobsFile, kept);
    for (const job of saved) {
      const dir = unusedPath(path.join(runsDir, safeName(job.name, 'job')));
      setUp(job, path.basename(dir)).then(
        () => console.error(`The saved job ${job.name} is a folder now: ${dir}${job.autoApprove ? '. It asks before it changes something: to go ahead without is chosen each time' : ''}`),
        (err) => console.error(`The saved job ${job.name} could not be made into a folder: ${err.message}. It is in ${kept}`),
      );
    }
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
      const { row } = state.options;
      return { ...state, face, says: row ? `${row.label}, ${row.at} of ${row.of}: ${detail}` : detail };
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
        defaults: { ...FORM, ...prefs.get(), ...preset },
        factory: FORM,
        flags: FLAGS,
        limits: { run: runner.DEFAULTS, row: ROW_LIMITS },
        settings: settings(),
        where: { folder: process.cwd(), runsDir, envFile, home: os.homedir(), tint },
        view: shownView(), viewError,
        ...listed(),
      };
    },
    'POST /run': async (body) => await start(body) || {},
    // A job, without running anything: set it up, or change it; count rows as done that
    // a person found to be; take it off the clock.
    'POST /jobs/save': async (body) => {
      const name = String(body.name ?? '').trim();
      const { settings: { every } } = await setUp(body, name);
      if (!every) clocks.delete(name);
      else if (clocks.has(name)) clocks.get(name).last.next = new Date();   // it is looked at again, as it is now
      return {};
    },
    'POST /jobs/done': async (body) => { await change(body.name, { done: rowNumbers(body.rows) }); return {}; },
    'POST /jobs/unwatch': (body) => { clocks.delete(body.name); return {}; },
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
    // What a table that is named in the form has, for the goal to be written with.
    'GET /table': (body, url) => {
      const { columns, rows } = openTable(url.searchParams.get('each'), runsDir);
      return { columns, rows: rows.length };
    },
    // An earlier run: what its log says of it, its files, and the end of its log.
    'GET /earlier': (body, url) => {
      const name = url.searchParams.get('name');
      const dir = runFolder(name);
      if (!dir) throw new Error('that earlier run is no longer there');
      const read = runner.readRun(dir) || { goal: '', started: null, status: null, success: null, tripwire: null, summary: '', finishLine: null, filled: null, turns: null, tokens: null, cost: null, files: [] };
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
  server.on('close', () => { serveView(null); clearInterval(ticking); });

  return { server, token, state, stop };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  replaceFile(file, `${JSON.stringify(value, null, 2)}\n`);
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
        // (An earlier version wrote the usual limits into the form. Now that is what an empty one means.)
        if (['string', 'number', 'boolean'].includes(typeof value) && String(value) !== String(runner.DEFAULTS[field])) kept[field] = value;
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
  const preset = Object.fromEntries(Object.keys(FORM).filter(name => name !== 'model' && flags[name] !== undefined).map(name => [name, flags[name]]));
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

module.exports = { createStartServer, openStartPage, toEvent, formOf };
