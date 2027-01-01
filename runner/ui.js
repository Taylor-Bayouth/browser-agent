#!/usr/bin/env node
'use strict';

// The start page: the runner (./index.js) behind a page in the browser. It is
// what `browser-agent` opens when it is given no goal (and `npm start`): type a
// goal, press Start, and watch it work. What can be chosen for a goal is on the
// form, what is set once is under Settings, with the settings the command reads
// from .env, and what the runs folder holds is read by ./listing.js. A
// job (./job.js) is the same folder here and for the command, and the lists that a person
// keeps (./lists.js) are shown and changed here.
//
// A web server on this computer only, for one person: it serves one page
// (./ui.html), starts one run at a time, and passes the run's progress, its
// questions and its result to the page. The page has a window of its own (./window.js),
// never one of the Chrome the model works in: the two are side by side while a run goes
// on, and once it is through its Chrome quits (./chromes.js).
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
const { setTimeout: sleep } = require('timers/promises');
const runner = require('./index');
const { isJob, replaceFile, unusedPath, withMore } = require('./files');
const { DEFAULTS: ROW_LIMITS, isIncomplete, openTable, readJob, rowNumbers, runDue, runJob, tally } = require('./job');
const { createListing, NOTED } = require('./listing');
const { columnName, linesIn, parseTable, readList, readTable, withList } = require('./table');
const { fieldNames, fieldIn } = require('./lists');
const { toEvent, keepAppLog } = require('./log');
const { OPTIONS, KEPT, STAYS, USUAL, FORM, forRun, formOf } = require('./options');
const { createChromes } = require('./chromes');
const { chromeFolder, listProfiles, makeProfile, nameOf } = require('./profiles');
const { qrCode } = require('./qr');
const { modelsOf, saveForm, shownSettings, viewPortOf } = require('./settings');
const { closeWindow, openWindow, pidOfWindow, raiseWindow } = require('./window');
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
const CLOCK_MS = 500;             // how often the clock of the jobs is looked at
const PICTURES = { '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.gif': 'image/gif', '.webp': 'image/webp' };   // that the page can show,
const PICTURE_MOST = 8 * 1048576;                                 // and up to which size
const RECORDS_SHOWN = 300;        // records of a list to begin with
const CLOSED_MS = 3000;           // a page that has gone and is not back by then was closed: loading it anew is quicker

// The flags of the form's options, which the page writes a run down as a command with.
const FLAGS = { folder: { flag: '--out' }, ...Object.fromEntries(Object.keys(FORM).map(name => [name, { flag: OPTIONS[name].flag, sets: OPTIONS[name].sets }])) };
// What the form leaves empty is taken out of a job.
const NOTHING = Object.fromEntries(KEPT.map(name => [name, '']));
// What a job is told for this once, which leaves its clock as it is.
const ONCE = Object.keys(OPTIONS).filter(name => OPTIONS[name].job && !OPTIONS[name].kept);

// The tint of the agent's Chrome (chrome.themeColor), for the page to show, or
// null when it has none. Read without keeping it (see readConfig): a run is to
// find the settings as they are when it starts.
function chromeTint() {
  try {
    const m = /^#?([0-9a-f]{6})$/i.exec(String(readConfig().chrome.themeColor ?? '').trim());
    return m ? `#${m[1]}` : null;
  } catch { return null; /* a settings file with a mistake in it: the run says so when it starts */ }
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
//   prefsFile  where the options that stay are kept (default: page.json in
//              ~/.browser-agent)
//   jobsFile   where an earlier version kept saved jobs: they are made into folders
//              (default: jobs.json in the working folder)
//   preset     options the page starts from this time, over the ones it kept (the
//              command's flags)
//   reveal     shows a folder to the person, or with `select` a file in its
//              folder (default: in the Finder)
//   viewPage   serves the page for watching from a phone (default: ./view.js)
//   notify     tells a person of a change, or of a row that needs them (see ./job.js)
//   models     asks a model server which models it has (default: fetch)
//   chrome, turn  what it does with a Chrome itself, beside what a run does (see ./chromes.js)
//   pageWindow  { pid, close }: the page's own window (default: it has none)
//   page       the page itself, or a function that gives it (default: ./ui.html)
//   before     what the server before this one gave when it quit: its runs folder and what it
//              was watching there, and the Chromes that are open, which this one goes on with
//   quit       ends this program, for one that is started after it (default: it exits)
//   token      what the page's address must carry (default: a new random one)
// Returns { server, token, state, stop }; the caller listens.
function createStartServer({
  run = runner.run,
  runsDir: fixedRunsDir,
  env = process.env,
  envFile = path.resolve('.env'),
  prefsFile = path.join(os.homedir(), '.browser-agent', 'page.json'),
  jobsFile = path.resolve('jobs.json'),
  preset: given = {},
  reveal = (target, select = false) => execFile('open', select ? ['-R', target] : [target]),
  viewPage = serveViewPage,
  notify,
  models = (url, init) => fetch(url, init),
  chrome,
  turn,
  pageWindow = { pid: () => null, close() {} },
  page = PAGE,
  before = {},
  quit = () => process.exit(0),
  token = crypto.randomBytes(24).toString('hex'),
} = {}) {
  let runsDir = fixedRunsDir || runner.runsFolder(env);
  let listing = createListing(runsDir);
  let boxes = createBoxes(runsDir);
  // The page's script and style are let through by this, and nothing else is:
  // text from web pages is shown on the page, and none of it may ever run.
  const nonce = crypto.randomBytes(16).toString('base64');
  const prefs = createPrefs(prefsFile);
  const preset = { ...given };
  const defaults = () => {
    const all = { ...FORM, ...prefs.get(), ...preset };
    try { chromeFolder(all); } catch { all.signedIn = false; }   // that profile was thrown away
    return all.signedIn ? all : { ...all, profile: '' };
  };
  const usual = () => Object.fromEntries(USUAL.map(name => [name, defaults()[name]]));
  const tint = chromeTint();

  // The run this server has going, or had last: of a job, one row's after another's.
  const fresh = () => ({
    running: false, stopping: false, lines: [], events: [], question: null, result: null, prompt: null, notes: [], notesFrom: 0,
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
  const chromes = createChromes({ chrome, turn, windowPid: pageWindow.pid, before });   // those that the page is beside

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
    await chromes.settled();
    if (state.running) throw new Error('a run is already going');
    const { signing } = chromes.shown();
    if (signing) throw new Error(`you are signing in to ${signing.name}: press Done there first`);
    const goal = String(body.goal ?? '').trim();
    const folder = String(body.folder ?? '').trim();
    if (folder && safeName(folder, '') !== folder) throw new Error('a folder name is a plain name, without / or : in it, for a folder in the runs folder');
    const dir = folder && path.join(runsDir, folder);
    const there = Boolean(dir) && isJob(dir);
    if (!goal && !there) throw new Error('type what the browser should do');
    const options = forRun({ ...usual(), ...body, each: at(body.each) });
    if (!goal) return goOn(folder, options);
    prefs.save(body, 'form');
    // A table that gets more columns is named by them. Anything else goes by its goal.
    const place = dir || (options.each && options.fill?.length ? unusedPath(path.join(runsDir, withMore(tableName(openTable(options.each, runsDir)), options.fill))) : runner.newRunDir(goal, runsDir));
    if (there || options.each || options.every) return goOn(path.basename(place), { ...NOTHING, ...options, goal });
    return carryOut((given) => follow(goal, { ...options, ...given, dir: place }), (result) => { state.result = shown(result); });
  }
  const shown = (result) => ({ ...result, folder: path.relative(runsDir, result.dir) });
  // Where a table is that the page names by its id. (Anything else is a list, a path, or a job's name.)
  const at = (each) => listing.place(each) || each;
  // What a table is called: a job's by the job, and without the (1) that tells it from another.
  const plain = (name) => name.replace(/ \(\d+\)$/, '');
  const tableName = ({ file, each, name }) => name ?? plain(path.basename(each, each === file ? path.extname(file) : ''));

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
        console.error(`\nfailed: ${err?.stack || err}`);
        state.result = { status: 'failed', success: false, summary: err?.message || String(err), files: [], turns: 0, tokens: { in: 0, out: 0, cached: 0 }, cost: null };
      } finally {
        Object.assign(state, { running: false, stopping: false, question: null });
        if (answer) answer('');
        // (Of a job each row has had a tab of its own, which is closed.)
        chromes.end({ allWell: Boolean(latest?.success) && !latest.leftOpen && !state.options.job });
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
    chromes.begin(options);
    const folder = path.relative(runsDir, options.dir);
    const model = options.model || env.OPENAI_MODEL;
    Object.assign(state, fresh(), {
      id: state.id + 1, running: true, goal, folder, startedAt: Date.now(),
      // What the page says about the run, and (form) what to fill in to run it again.
      options: { model: model || '', job: row && folder.split(path.sep)[0], row: options.each ? row : null, continued: fs.existsSync(options.dir), form: listing.named(formOf(options)) },
    });
    try {
      latest = await run(goal, {
        apiKey: env.OPENAI_API_KEY || 'none',
        baseURL: env.OPENAI_BASE_URL || undefined,
        api: env.OPENAI_API || 'chat',
        ...runner.modelSettings(env),
        ...options,
        model,
        beside: chromes.beside,
        log: (line) => {
          const event = toEvent(line);
          state.lines.push(line);
          state.events.push({ at: Date.now(), ...event });
          // The finish line, as soon as it is set or changed (onStep has it a turn later).
          const set = /^ {2}ok: the finish line is (?:set|now|unchanged): ([^]+)$/.exec(line);
          if (set) state.finishLine = set[1];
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
      // How it ended is said here too: the page may be gone by now, and nothing else would tell.
      console.error(`\n${latest.status}: ${latest.summary}`);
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
      const { dir, settings, rows, ran, ended, cost } = last;
      if (last.next) clocks.set(name, { options, last });
      else if (!ONCE.some(option => option in options)) clocks.delete(name);
      if (!latest) return { idle: [ended, ...said, `Nothing is due now: ${tally(last)}`].filter(Boolean).join('\n'), id: `${name}/table.csv` };
      // Without a table it was one run, which is shown as any other.
      const now = rows.filter(({ row }) => ran.includes(row));
      const done = now.filter(({ status }) => status === 'done').length;
      state.result = !settings.each ? shown(latest) : {
        job: name, folder: name, dir, took: Date.now() - began,
        status: ended ? 'stopped' : 'done', success: done === now.length, ran: { rows: now.length, done, which: ran }, tripwire: latest.tripwire,
        summary: [ended, ...said].filter(Boolean).join('\n\n'), cost,
      };
      return null;
    });
  }

  // The jobs on the clock, which is kept as long as this server is there: name →
  // { options, last }, the last being what came of it the last time. They go one at a
  // time, the one that has been due the longest first, and as long as their folder is there.
  const clocks = new Map((before.runsDir === runsDir ? before.watching : []).map(([name, options]) => {
    const dir = path.join(runsDir, name);
    return [name, { options, last: { ...readJob(dir), dir, cost: null, next: new Date() } }];   // (looked at right away, it says itself when it is due)
  }));
  const ticking = setInterval(() => {
    const [name, clock] = [...clocks].filter(([name]) => isJob(path.join(runsDir, name))).sort(([, a], [, b]) => a.last.next - b.last.next)[0] || [];
    if (clock?.last.next <= Date.now() && !state.running && !chromes.isBusy()) goOn(name, clock.options, clock).catch(err => console.error(err));
  }, CLOCK_MS);
  ticking.unref();

  // Change a job, or set one up, and run nothing (limit).
  const change = (name, options) => runJob(name, { ...options, limit: 0, runsDir, log: (line) => console.error(line) });
  // What the form says is what the job is from now on.
  const setUp = async ({ goal, ...form }, name) => change(name, { ...NOTHING, ...forRun({ ...usual(), ...form, each: at(form.each) }), goal: String(goal ?? '').trim() });

  // Make a list of a table, or add what is in it to one that is there (`into`): records that it has are
  // updated, and columns that it has no field for become fields. `from` is a file on the list, which is
  // copied as it is, or `name` and `text` are of one that was dropped on the page or chosen there.
  function importList({ file: from, name, text, into }) {
    const { lists } = listing;
    let [table, source] = [null, null];
    if (from != null) {
      const file = listing.place(from);
      if (!file) throw new Error('that file is no longer there');
      // (Of a table that a job fills in, without how each row went.)
      const isJobs = isJob(path.dirname(file)) && path.basename(file) === 'table.csv';
      table = isJobs ? { ...openTable(file, runsDir), wrong: [] } : readTable(file, { leaveOut: true });
      name = isJobs ? path.basename(path.dirname(file)) : plain(path.parse(file).name);
      source = { ext: path.extname(file), text: fs.readFileSync(file) };
    } else {
      const { name: called, ext } = path.parse(safeName(String(name ?? '')));
      const isText = /^\.txt$/i.test(ext);
      if (!isText && !/^\.(csv|tsv)$/i.test(ext)) throw new Error(`${name} cannot be imported: that takes a CSV file, whose first line names the fields, or a text with a line for each record. Numbers and Excel can export one`);
      name = called;
      source = { ext, text: String(text) };
      if (isText) {
        const { name: field, lines } = readList([{ name: called, text: source.text }]);
        table = { columns: [field], rows: lines.map(line => ({ values: { [field]: line } })), wrong: [] };
      } else table = parseTable(`${called}${ext}`, source.text.replace(/^\ufeff/, ''), { leaveOut: true });
    }
    const left = table.wrong.map(({ line, text }) => ({ line, text }));
    const rows = table.rows.map(({ values }) => ({ values }));
    if (!into) {
      const { id, records } = lists.create({ name, fields: table.columns, rows, source, from: from != null && !isJob(path.dirname(listing.place(from))) ? from : undefined, left });
      return { id, added: records.size, updated: 0, left: left.length };
    }
    const list = lists.get(into);
    const { id } = list;
    lists.change(id, { what: 'fields', rows: fieldNames(table.columns).filter(name => !fieldIn(list, name)).map(name => ({ name })) });
    const { added, updated, unchanged } = lists.add(id, rows, { left });
    const incomplete = added.filter(n => lists.get(id).lacks.has(n)).length;
    return { id, added: added.length, updated: updated.length, unchanged, left: left.length, ...(incomplete && { incomplete }) };
  }
  // Who has which of these lines already: { given, lost }, the first as linesIn() gives it. They
  // are written down when they are given out, for a list may be taken away later; and the lists they were
  // given out in say it as they are now. `lost` are the lines that stand nowhere any more: a person can have
  // those given out `anew`.
  const note = (about) => fs.appendFileSync(path.join(runsDir, NOTED), `\n${JSON.stringify(about)}`, { mode: 0o600 });
  function givenOut(lines, anew) {
    const some = new Set(lines);
    const { files, lists: were, given } = listing.noted();
    let unsure = false;   // one that they were given out in is there, and cannot be read: it may have them all
    const read = (which) => { try { return openTable(which, runsDir); } catch { unsure ||= Boolean(files[which]) && fs.existsSync(path.resolve(runsDir, which)); return { columns: [], rows: [] }; } };
    const inTable = (which, columns) => { const table = read(which); return (columns ?? table.columns).filter(name => table.columns.includes(name)).flatMap(name => linesIn(table, name, some)); };
    const noted = given.filter(([, line]) => some.has(line));
    const now = [...were, ...Object.entries(files).map(([id, { column }]) => [id, column]).filter(([, column]) => column)].flatMap(([which, column]) => inTable(which, [column]));
    const there = new Set(now.map(([, line]) => line));
    // (A list of codes by themselves has nobody beside them.)
    if (noted.some(([, line]) => !there.has(line))) {
      const { files: all, lists } = listing.list();
      for (const which of [...lists.map(({ id }) => id), ...all.filter(({ columns }) => columns).map(({ id }) => id)].filter(Boolean)) {
        for (const [who, line] of inTable(which)) if (/^[^"[]*@/.test(who) || noted.some(pair => pair[0] === who && pair[1] === line)) there.add(line);
      }
    }
    const isLost = ([, line]) => !unsure && !there.has(line);
    return { given: [...noted.filter(pair => !anew || !isLost(pair)), ...now], lost: new Set(noted.filter(isLost).map(([, line]) => line)).size };
  }

  // The jobs an earlier version kept in one file, each made into the folder that a job
  // is now. The file stays, under another name.
  if (fs.existsSync(jobsFile)) {
    let saved;
    try { saved = JSON.parse(fs.readFileSync(jobsFile, 'utf8')).filter(job => job?.goal); } catch (err) { throw new Error(`the saved jobs in ${jobsFile} could not be read: ${err.message}`); }
    const kept = unusedPath(jobsFile, '.old');
    fs.renameSync(jobsFile, kept);
    for (const job of saved) {
      const dir = unusedPath(path.join(runsDir, safeName(String(job.name ?? '').replace(/[/\\:]+/g, '-'), 'job')));
      setUp(job, path.basename(dir)).then(
        () => console.error(`The saved job ${job.name} is a folder now: ${dir}${job.autoApprove ? '. It asks before it changes something: to go ahead without is chosen each time' : ''}`),
        (err) => console.error(`The saved job ${job.name} could not be made into a folder: ${err.message}. It is in ${kept}`),
      );
    }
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
      const { jobs, runs, files, lists } = listing.list();
      return {
        id: state.id, running: state.running, stopping: state.stopping, question: state.question, result: state.result,
        goal: state.goal, options: state.options, folder: state.folder, finishLine: state.finishLine,
        startedAt: state.startedAt, endedAt: state.endedAt, now: Date.now(),
        unread: [...told],   // what the person has said to it, and it has not read yet
        // Why the run's input is being held back right now, if it is.
        hold: (state.running && !state.question && browser?.holdState?.()) || null,
        lines: state.lines.slice(from), events: state.events.slice(from), next: state.lines.length,
        defaults: defaults(),
        factory: FORM,
        flags: FLAGS,
        usual: USUAL,
        limits: { run: runner.DEFAULTS, row: ROW_LIMITS },
        // Whose sign-ins there are to choose from, and the Chromes that are open.
        profiles: listProfiles(), ...chromes.shown(),
        settings: shownSettings(env),
        where: { folder: process.cwd(), runsDir, envFile, home: os.homedir(), tint },
        view: shownView(), viewError,
        jobs: jobs.map(job => ({ ...job, next: clocks.get(job.name)?.last.next ?? null })), runs, files, lists,
      };
    },
    'POST /run': async (body) => await start(body) || {},
    // What is in the page's goal boxes, for it to be there the next time (see createBoxes).
    'GET /boxes': () => boxes.all(),
    'POST /boxes': ({ place, box }) => { boxes.keep(place, box); return {}; },
    // A job, without running anything: set it up, or change it; count rows as done that
    // a person found to be; take it off the clock.
    'POST /jobs/save': async (body) => {
      const name = String(body.name ?? '').trim();
      if (name && name !== body.folder && isJob(path.join(runsDir, name))) throw new Error(`there is one named ${name} already: give this another name`);
      const { settings: { every } } = await setUp(body, name);
      if (!every) clocks.delete(name);
      else if (clocks.has(name)) clocks.get(name).last.next = new Date();   // it is looked at again, as it is now
      return {};
    },
    'POST /jobs/done': async (body) => { await change(body.name, { done: rowNumbers(body.rows) }); return {}; },
    'POST /jobs/unwatch': (body) => { clocks.delete(body.name); return {}; },
    'POST /answer': (body) => { if (answer) answer(String(body.text || '')); return {}; },
    'POST /stop': () => { stop(); return {}; },
    // Another was started, which takes the place of this one (see takeOver), and goes on with what
    // it is watching. A run that is going is not cut off for that.
    'POST /quit': async () => {
      await chromes.settled();
      if (state.running) return { busy: true };
      clearInterval(ticking);
      setTimeout(quit, 100);   // once this has been answered
      return { runsDir, watching: [...clocks].map(([name, { options }]) => [name, options]), ...chromes.handOver() };
    },
    // The page's window was closed, or loads the page anew. A Chrome without a window is of no use.
    'POST /gone': () => {
      chromes.gone();
      setTimeout(() => { if (chromes.isGone()) pageWindow.close(); }, CLOSED_MS).unref();
      return {};
    },
    // A profile is made with a name, and the person signs in to what it is to have. They can do that
    // again later, when a site has signed them out.
    'POST /profiles/new': async ({ name }) => {
      const profile = makeProfile(name);
      try { await chromes.signIn(profile); } catch (err) {
        try { fs.rmdirSync(chromeFolder({ profile })); } catch { /* there is something in it */ }
        throw err;
      }
      return { profile };
    },
    'POST /profiles/sign-in': async ({ profile }) => { await chromes.signIn(String(profile ?? '')); return {}; },
    'POST /profiles/done': async () => { await chromes.endSigning(); return {}; },
    // The Chromes that stayed open after a run are not needed any more.
    'POST /left/close': async () => { await chromes.closeLeft(); return {}; },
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
    // Show a run's folder in the Finder, a file in it or on the list, or the runs folder itself.
    'POST /open': (body) => {
      if (body.profile != null) { reveal(chromeFolder({ profile: String(body.profile) }), true); return {}; }
      if (body.id != null) {
        const file = listing.place(body.id);
        if (!file) throw new Error('that file is no longer there');
        // (The table of a job goes by its folder's name, which is what a person looks for.)
        const dir = path.dirname(file);
        reveal(isJob(dir) && path.basename(file) === 'table.csv' ? dir : file, true);
        return {};
      }
      if (body.runs === true) {
        fs.mkdirSync(runsDir, { recursive: true });
        reveal(runsDir);
        return {};
      }
      const dir = listing.folder(body.folder);
      if (!dir) throw new Error('that folder is no longer there');
      if (body.file == null) { reveal(dir); return {}; }
      // A file is shown in its folder, never opened: what a run saved came from the web.
      const file = typeof body.file === 'string' && body.file && safeName(body.file, '') === body.file ? path.join(dir, body.file) : null;
      if (!file || !fs.existsSync(file)) throw new Error('that file is no longer there');
      reveal(file, true);
      return {};
    },
    // What a table that is named in the form has, for the goal to be written with: how many of its rows there are to do
    // when what `fill` names is filled in, and in how many a column is empty.
    'GET /table': (body, url) => {
      const { columns, rows: all, columnOf } = openTable(at(url.searchParams.get('each')), runsDir);
      const fill = OPTIONS.fill.read(url.searchParams.get('fill') ?? '').map(name => columnOf(name) ?? name);
      const ready = all.filter(row => row.ready);
      const due = ready.filter(row => !isIncomplete(row, fill) && !(fill.length && fill.every(column => row.values[column]?.trim())));
      const empty = columns.map(column => [column, ready.filter(row => !row.values[column]?.trim()).length]);
      return { columns, rows: due.length, of: all.length, empty: Object.fromEntries(empty.filter(([, n]) => n)) };
    },
    // What is in a file, for its page: of a table `most` rows, and those that were run last.
    'GET /file': (body, url) => {
      const id = url.searchParams.get('id');
      const { job, ran } = state.result || {};
      return listing.inside(id, Number(url.searchParams.get('most')) || undefined, job && id === `${job}/table.csv` ? ran.which : []);
    },
    // A list, for its page: its fields, and `most` of its complete records, or with `incomplete` of the others, of those
    // that have each word of `find` in them. And whatever they are by now, those that a person is at work on (`also`).
    'GET /list': (body, url) => {
      const asked = (name) => url.searchParams.get(name) ?? '';
      const { id, name, fields, required, key, records, lacks, left } = listing.lists.get(asked('id'));
      const words = asked('find').toLowerCase().split(/\s+/).filter(Boolean);
      const has = ({ values, more }) => { const text = [...Object.values(values), ...Object.entries(more).flat()].join('\n').toLowerCase(); return words.every(word => text.includes(word)); };
      const also = asked('also').split(',').map(Number);
      const found = [...records.values()].filter(record => also.includes(record.n) || (lacks.has(record.n) === Boolean(asked('incomplete')) && has(record)));
      return {
        id, name, fields, required, key, left, count: records.size - lacks.size, incomplete: lacks.size, found: found.length,
        lacking: required.map(field => [field, [...lacks.values()].filter(those => those.includes(field)).length]).filter(([, n]) => n).sort(([, a], [, b]) => b - a).map(([field]) => field),   // (what most of them lack first)
        records: found.slice(0, Number(asked('most')) || RECORDS_SHOWN).map(({ n, values, more, page }) => ({ n, values, more, page, ...(lacks.has(n) && { lacks: lacks.get(n) }) })),
      };
    },
    'POST /lists/new': ({ name, fields = '', required = '' }) => {
      if (!String(name ?? '').trim()) throw new Error('give the list a name');
      const [all, needed] = [fields, required].map(OPTIONS.fields.read);
      if (!all.length && !needed.length) throw new Error('say what to know about each, such as a name and an email');
      return { id: listing.lists.create({ name, fields: all, required: needed }).id };
    },
    'POST /lists/import': (body) => importList(body),
    'POST /lists/change': ({ id, ...change }) => listing.lists.change(id, change),
    'GET /lists/export': (body, url) => listing.lists.exported(url.searchParams.get('id')),
    // The complete records of a list each get a line of another list to themselves, such as a code. With `look`
    // nothing is done yet, and it only says how far the lines go.
    'POST /lists/hand-out': ({ id, lists: texts, column, look, anew }) => {
      const table = openTable(listing.lists.get(id).dir, runsDir);
      table.rows = table.rows.filter(({ lacks }) => !lacks);
      const list = readList(texts);
      list.name = columnName(column) || list.name;
      const { given, lost } = givenOut(list.lines, anew);
      const { name, got, short, twice, ...more } = withList(table, list, given);
      const said = { column: name, there: table.columns.includes(name), lines: list.lines.length, given: new Set(given.map(([, line]) => line)).size, first: got[0] ?? '', lost, rows: got.length + short + twice, short, twice };
      if (look || !got.length) return said;
      note({ list: id, column: name, given: linesIn(more, name, new Set(list.lines)) });   // first, or a crash could have one given out twice
      const before = new Map(table.rows.map(({ n, values }) => [n, values[name]]));
      listing.lists.fill(id, more.rows.filter(({ n, values }) => values[name] && !before.get(n)).map(({ n, values }) => [n, { [name]: values[name] }]));
      return said;
    },
    // A picture that a run saved, for the page to show under it.
    'GET /picture': (body, url) => {
      const [dir, name] = [listing.folder(url.searchParams.get('folder')), url.searchParams.get('file') ?? ''];
      const type = PICTURES[path.extname(name).toLowerCase()];
      const file = dir && type && safeName(name, '') === name ? path.join(dir, name) : null;
      const stat = file && fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.size > PICTURE_MOST) throw new Error('that picture is not there, or too large to show');
      return { data: `data:${type};base64,${fs.readFileSync(file).toString('base64')}` };
    },
    'GET /earlier': (body, url) => listing.earlier(url.searchParams.get('name')),
    // What the model of the run on the page was given: the goal, the opening message, the standing instructions.
    'GET /prompt': () => ({ id: state.id, prompt: state.prompt }),
    'POST /settings': async (body) => {
      const was = shownSettings(env);
      forRun(body);   // what cannot be is refused before anything is saved
      saveForm(body, env, envFile);
      prefs.save(body, 'settings');
      for (const name of USUAL) if (body[name] !== undefined) delete preset[name];
      const settings = shownSettings(env);
      // Where the runs are, and the phone page, follow at once when they were changed.
      if (settings.runsDir !== was.runsDir) { listing = createListing(runsDir = runner.runsFolder(env)); boxes = createBoxes(runsDir); }
      if (settings.viewPort !== was.viewPort || viewError) await serveView(viewPortOf(env));
      return { settings, defaults: defaults(), view: shownView(), viewError };
    },
    'POST /models': async (body) => ({ models: await modelsOf(body, env, models) }),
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
      chromes.lookAt(req.headers);
      let raw = '';
      req.setEncoding('utf8');   // (or a letter of two bytes is cut in two between two chunks)
      req.on('data', chunk => { raw += chunk; if (raw.length > 2e7) req.destroy(); });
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
  server.on('listening', () => { serveView(viewPortOf(env)); });
  server.on('close', () => { serveView(null); clearInterval(ticking); chromes.stopWatching(); });

  return { server, token, state, stop };
}

// The options that stay from one goal to the next. A file that cannot be read or
// written only means that the page opens as new: remembering is a convenience, and
// never stops a run.
function createPrefs(file) {
  const kept = {};
  try {
    const read = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (read?.options && typeof read.options === 'object' && !Array.isArray(read.options)) {
      // From before there were profiles it only says that nothing else was chosen.
      if (read.options.profile === undefined) delete read.options.signedIn;
      for (const field of STAYS) if (['string', 'number', 'boolean'].includes(typeof read.options[field])) kept[field] = read.options[field];
    }
  } catch { /* none yet */ }
  return {
    get: () => ({ ...kept }),
    // Of what was filled in, those that stay that way (see ./options.js).
    save(options, stays) {
      const named = STAYS.filter(name => OPTIONS[name].stays === stays && options[name] !== undefined);
      if (!named.length) return;
      Object.assign(kept, Object.fromEntries(named.map(name => [name, options[name]])));
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        replaceFile(file, `${JSON.stringify({ options: kept }, null, 2)}\n`);
      } catch { /* not kept this time */ }
    },
  };
}

// What is in the goal boxes of the page: { goal, form, … } by the place of each (see `boxes` in ui.html).
// It stays until it is done, and that of a list for good, also when the program is started again. The page
// cannot keep it: it has another address each time. It is in the runs folder, where the lists are. What cannot
// be written is thrown, since the page says whether it is saved.
const BOXES = '.boxes.json';
const BOX_MOST = 200000;   // characters of one
function createBoxes(runsDir) {
  const file = path.join(runsDir, BOXES);
  const isBox = (box) => typeof box?.goal === 'string' && box.form !== null && typeof box.form === 'object';
  let kept = [];
  try { kept = Object.entries(JSON.parse(fs.readFileSync(file, 'utf8'))).filter(([, box]) => isBox(box)); } catch { /* none yet */ }
  return {
    all: () => Object.fromEntries(kept),
    // (null for one that there is nothing in any more.)
    keep(place, box) {
      if (!place || typeof place !== 'string' || (box && !isBox(box))) throw new Error('that is no goal box');
      if (JSON.stringify(box ?? null).length > BOX_MOST) throw new Error('it is too long to be kept');
      const others = kept.filter(([other]) => other !== place);
      if (!box && others.length === kept.length) return;
      kept = box ? [...others, [place, box]] : others;
      fs.mkdirSync(runsDir, { recursive: true });
      replaceFile(file, `${JSON.stringify(Object.fromEntries(kept), null, 2)}\n`);
    },
  };
}

// One start page is open at a time: two would take the mouse from each other. So one that is
// started takes the place of the one before, which is also how an update comes into use. It finds
// that one by the address it left in a file. Resolves to what that one gave when it quit (see
// /quit), or, when a run is going there, to { busy: its address }: then it stays.
async function takeOver(file) {
  let before = {};
  try {
    const { address } = JSON.parse(fs.readFileSync(file, 'utf8'));
    const { origin, searchParams } = new URL(address);
    const reach = (where, options, ms = 2000) => fetch(`${origin}${where}`, { ...options, signal: AbortSignal.timeout(ms) });
    const res = await reach('/quit', { method: 'POST', headers: { 'x-token': searchParams.get('t') } }, 10000);   // (a Chrome may be quitting there)
    const said = res.ok ? await res.json() : {};
    if (said.busy) return { busy: address };
    if (!said.watching) return {};   // another program has that port by now
    before = said;
    // Until it is gone: the page for a phone has a port that both want.
    for (let i = 0; i < 100; i++) { await reach('/'); await sleep(50); }
  } catch { /* none was opened yet, or it is gone */ }
  return before;
}

// Serve the start page and open it: what `browser-agent` does when it is given
// no goal, and `npm start`. `flags` are the command's own (see cli.js): the
// ones that name a model server count for this time, and the rest are what the
// form starts from.
async function openStartPage(flags = {}) {
  keepAppLog();
  if (flags.model) process.env.OPENAI_MODEL = flags.model;
  if (flags.baseUrl) process.env.OPENAI_BASE_URL = flags.baseUrl;
  if (flags.api) process.env.OPENAI_API = flags.api;
  // In its own window. Should that not open, then in Safari, for the page is not to be a tab of
  // the Chrome that the model works in, or in the browser there is.
  const show = async (address) => {
    if (flags.open === false) return;
    try { await openWindow(address); } catch (err) {
      console.error(`The page has no window of its own this time: ${err.message}`);
      execFile('open', ['-a', 'Safari', address], (failed) => { if (failed) execFile('open', [address]); });
    }
  };
  const openNow = path.join(os.homedir(), '.browser-agent', 'open.json');   // the address of the one that is open
  const { busy, ...before } = await takeOver(openNow);
  if (busy) {
    console.error(`browser-agent is open already, and a run is going there, so it was left alone: ${busy}\nStop that run on its page first, or let it end. Then start again.`);
    if (flags.open !== false && !await raiseWindow()) await show(busy);
    return;
  }
  const preset = Object.fromEntries(Object.keys(FORM).filter(name => name !== 'model' && flags[name] !== undefined).map(name => [name, flags[name]]));
  // It never ends without a word: whoever looks at the terminal has nothing else to go by.
  let why = '';
  const leave = (code, reason) => { why = reason; closeWindow(); process.exit(code); };
  process.on('exit', (code) => { console.error(why || `browser-agent ended, and nothing here told it to (code ${code}). That is a fault in it.`); });
  const quit = () => leave(0, 'browser-agent was started again. That one takes the place of this one.');
  const closed = () => { closeWindow(); console.error('The page is closed, and browser-agent goes on here. Start it again to have the page back, or press Ctrl-C to quit.'); };
  const { server, token, stop } = createStartServer({ preset, before, quit, pageWindow: { pid: pidOfWindow, close: closed }, runsDir: flags.runsDir ? runner.runsFolder({ BROWSER_AGENT_RUNS_DIR: flags.runsDir }) : undefined });
  server.listen(0, '127.0.0.1', () => {
    const address = `http://127.0.0.1:${server.address().port}/?t=${token}`;
    try {
      fs.mkdirSync(path.dirname(openNow), { recursive: true });
      replaceFile(openNow, JSON.stringify({ address }));
    } catch { /* the next one does not find it, and both are open */ }
    console.error(`browser-agent is ready at ${address}\nPress Ctrl-C here to quit.`);
    show(address);
  });
  process.on('SIGINT', () => {
    if (stop()) { console.error('\nstopping the run… (Ctrl-C again to quit now)'); return; }
    leave(130, '\nbrowser-agent has quit: Ctrl-C was pressed.');
  });
  for (const [sign, code] of [['SIGHUP', 129], ['SIGTERM', 143]]) process.on(sign, () => leave(code, `browser-agent has quit: another program, or the Mac, told it to (${sign}).`));   // (SIGHUP: the terminal was closed)
}

if (require.main === module) {
  try { process.loadEnvFile(); } catch { /* no .env in the working folder */ }
  openStartPage();
}

module.exports = { createStartServer, openStartPage };
