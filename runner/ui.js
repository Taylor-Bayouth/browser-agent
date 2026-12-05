#!/usr/bin/env node
'use strict';

// npm start: the runner (./index.js) behind a small page. Type a goal, press Go.
// A goal with its options can be saved as a job, to run again with one click.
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
const path = require('path');
const { execFile } = require('child_process');
const runner = require('./index');
const { safeName } = require('../lib/output');

const PAGE = fs.readFileSync(path.join(__dirname, 'ui.html'), 'utf8');

// The start page's server. What it reaches outside itself can be replaced, so
// that a test of the server starts no browser, no model and no Finder window:
//   run       the runner's run(goal, opts)
//   runsDir   where the run folders are (default: runs/ in the working folder)
//   env       where the model settings are read (default: the environment)
//   reveal    shows a run's folder to the person (default: in the Finder)
//   jobsFile  where the saved jobs are kept (default: jobs.json in the working folder)
// Returns { server, token, state, stop }; the caller listens.
function createStartServer({ run = runner.run, runsDir = path.resolve('runs'), env = process.env, reveal = (dir) => execFile('open', [dir]), jobsFile = path.resolve('jobs.json') } = {}) {
  const token = crypto.randomBytes(24).toString('hex');
  const jobs = createJobs(jobsFile);

  // The one run this server has going, or had last.
  const state = { id: 0, running: false, lines: [], question: null, result: null, prompt: null, notes: [], notesFrom: 0, finishLine: null };
  let stopper = null;
  let answer = null;   // resolves the question that is waiting
  let told = [];       // what the person has said to the run since it last asked (see /tell)

  // Earlier runs, newest first, each with the goal its log starts with. A
  // run's goal does not change, so a log is read for it once: the page asks
  // for the state every second, and the log of a long run is megabytes.
  const goals = new Map();   // folder name → goal
  function earlierRuns() {
    let names = [];
    try { names = fs.readdirSync(runsDir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name); } catch { /* none yet */ }
    return names.sort().reverse().slice(0, 30).map(name => {
      if (!goals.has(name)) {
        try { goals.set(name, (fs.readFileSync(path.join(runsDir, name, 'run.log'), 'utf8').match(/^goal: (.*)$/m) || [])[1] || ''); }
        catch { return { name, goal: '' }; }   // no log there yet: looked for again next time
      }
      return { name, goal: goals.get(name) };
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
    const number = (value, fallback) => (Number(value) > 0 ? Number(value) : fallback);
    const dir = body.continueFrom ? runFolder(body.continueFrom) : undefined;
    if (body.continueFrom && !dir) throw new Error('that earlier run is no longer there');

    Object.assign(state, { id: state.id + 1, running: true, lines: [], question: null, result: null, prompt: null, notes: [], notesFrom: 0, finishLine: null });
    stopper = new AbortController();
    told = [];
    run(goal, {
      model: String(body.model || '').trim() || env.OPENAI_MODEL,
      apiKey: env.OPENAI_API_KEY || 'none',
      baseURL: env.OPENAI_BASE_URL || undefined,
      api: env.OPENAI_API || 'chat',
      ...runner.modelSettings(env),
      dir,
      // As run() has it: the signed-in windows, unless the page says otherwise.
      signedIn: body.signedIn !== false,
      autoApprove: body.autoApprove === true,
      images: body.images === true,
      maxTurns: Math.ceil(number(body.maxTurns, runner.DEFAULTS.maxTurns)),
      minutes: number(body.minutes, runner.DEFAULTS.minutes),
      signal: stopper.signal,
      log: (line) => { state.lines.push(line); console.error(line); },
      // What the model was given, and its notes as it goes (for the phone page).
      onStart: (prompt) => { state.prompt = prompt; },
      onStep: ({ turn, finishLine, said, steps }) => {
        state.finishLine = finishLine;
        if (said) state.notes.push({ turn, tool: null, memo: said, what: null });
        for (const step of steps) state.notes.push({ turn, ...step });
        // Only the newest 3000 are kept; notesFrom counts the ones let go, so a
        // watcher asking by position keeps its place (see /notes in view.js).
        if (state.notes.length > 3000) { const gone = state.notes.length - 3000; state.notes.splice(0, gone); state.notesFrom += gone; }
      },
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
      state.question = null;
      if (answer) answer('');
    });
  }

  const routes = {
    'GET /state': (body, url) => {
      const from = Math.max(0, Number(url.searchParams.get('from')) || 0);
      return {
        id: state.id, running: state.running, question: state.question, result: state.result,
        lines: state.lines.slice(from), next: state.lines.length,
        defaults: { model: env.OPENAI_MODEL || '', ...runner.DEFAULTS }, runs: earlierRuns(), jobs: jobs.list(),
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
    // Show a run's folder in the Finder.
    'POST /open': (body) => {
      const dir = runFolder(body.folder);
      if (!dir) throw new Error('that folder is no longer there');
      reveal(dir);
      return {};
    },
  };

  // Whatever a request holds, it gets an answer and nothing more: nothing that
  // goes wrong in answering one may end the process, which has a run going.
  const server = http.createServer((req, res) => {
    const send = (status, type, text) => { res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store' }); res.end(text); };
    try {
      const url = new URL(req.url, 'http://local');
      const mine = req.headers.host === `127.0.0.1:${server.address().port}`;
      const given = url.pathname === '/' ? url.searchParams.get('t') : req.headers['x-token'];
      if (!mine || given !== token) return send(403, 'text/plain', 'This page belongs to a browser-agent that was started in a terminal. Open the address it printed.');
      if (req.method === 'GET' && url.pathname === '/') return send(200, 'text/html; charset=utf-8', PAGE);

      const route = routes[`${req.method} ${url.pathname}`];
      if (!route) return send(404, 'text/plain', 'not found');
      let raw = '';
      req.on('data', chunk => { raw += chunk; if (raw.length > 1e6) req.destroy(); });
      req.on('end', () => {
        try { send(200, 'application/json', JSON.stringify(route(raw ? JSON.parse(raw) : {}, url))); }
        catch (err) { send(400, 'application/json', JSON.stringify({ error: err?.message || String(err) })); }
      });
    } catch {
      // An address that is not one (the URL parser refused it).
      if (!res.headersSent) send(400, 'text/plain', 'not an address this page has');
    }
  });

  return { server, token, state, stop };
}

// Saved jobs: a goal with the options it runs with, under a name the person
// gives it. Kept in one JSON file, readable only by this account (goals can
// be personal), written whole to a new file that then takes the old one's
// place, so a crash mid-write never leaves half a file.
const JOB_FIELDS = ['goal', 'model', 'maxTurns', 'minutes', 'signedIn', 'autoApprove', 'images'];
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
  const write = () => {
    const temp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(saved, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temp, file);
  };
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
      write();
    },
    remove(name) {
      const at = find(name);
      if (at < 0) throw new Error('that job is no longer there');
      saved.splice(at, 1);
      write();
    },
  };
}

if (require.main === module) {
  try { process.loadEnvFile(); } catch { /* no .env in the working folder */ }
  const { server, token, state, stop } = createStartServer();

  server.listen(0, '127.0.0.1', () => {
    const address = `http://127.0.0.1:${server.address().port}/?t=${token}`;
    console.error(`browser-agent is ready at ${address}\nPress Ctrl-C here to quit.`);
    // Safari, so the page is not a tab in the Chrome the model works in; the
    // default browser if there is no Safari.
    execFile('open', ['-a', 'Safari', address], (err) => { if (err) execFile('open', [address]); });
  });

  // The page for watching from a phone (./view.js), when VIEW_PORT is set.
  const viewPort = Number(process.env.VIEW_PORT);
  if (Number.isInteger(viewPort) && viewPort > 0) {
    const { createViewServer, viewKey, lanAddress } = require('./view');
    const key = viewKey();
    // Its one control is the emergency stop, as Stop on the start page.
    const view = createViewServer({ key, watch: () => state, stop });
    view.on('error', (err) => console.error(`the phone page could not start on port ${viewPort}: ${err.message}`));
    view.listen(viewPort, '0.0.0.0', () => {
      console.error(`To watch from a phone on the same Wi-Fi: http://${lanAddress() || '<this Mac>'}:${viewPort}/?k=${key}`);
    });
  }

  process.on('SIGINT', () => {
    if (stop()) { console.error('\nstopping the run… (Ctrl-C again to quit now)'); return; }
    process.exit(130);
  });
}

module.exports = { createStartServer };
