'use strict';

// What the tests of the runner share: stand-ins for the browser and the model,
// and a folder for each test. No Chrome, no network and no model: the browser
// records its calls, and the model is a script of replies.

const fs = require('fs');
const os = require('os');
const path = require('path');

// Every folder a test makes is inside one folder for this process, removed when
// it ends, so that test runs leave nothing behind in the temporary folder.
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-runner-'));
process.on('exit', () => fs.rmSync(ROOT, { recursive: true, force: true }));
let made = 0;
const tmp = () => { const dir = path.join(ROOT, String(++made)); fs.mkdirSync(dir); return dir; };
// A home folder too, before anything asks for it: what is kept there (the turns of
// runs, the profiles) is not to mix with the person's own.
process.env.HOME = tmp();
const inHome = (...names) => path.join(process.env.HOME, '.browser-agent', ...names);

const { run } = require('../runner');
const { toolDefinitions } = require('../lib/tools');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  ✓', name); passed++; }
  catch (err) { console.error('  ✗', name); console.error('   ', err.stack || err.message); failed++; }
}
function finished() {
  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
}

// A browser that shows "page 1", "page 2", … and records the calls it is given.
function fakeBrowser() {
  let n = 1;
  return {
    calls: [],
    closed: false,
    tools: toolDefinitions(),
    async observe() { return { text: `page ${n}` }; },
    async call(toolCall) {
      this.calls.push(toolCall);
      const content = `ok: did ${toolCall.function.name}\n\npage ${++n}`;
      return { ok: true, name: toolCall.function.name, summary: `ok: did ${toolCall.function.name}`, content, message: { role: 'tool', tool_call_id: toolCall.id, content }, page: { text: `page ${n}` } };
    },
    async toFront() { this.raised = (this.raised || 0) + 1; return true; },
    async stepBack() { this.steppedBack = (this.steppedBack || 0) + 1; return true; },
    async close() { this.closed = true; },
  };
}

// A browser at web addresses. Each call takes the next step of a script:
// { to } loads another address, { same } leaves the page as it was, { text }
// answers with text read from the page, { fail } fails, { shows } is what the
// page lists from then on. Without a step left, a call changes the page at the
// address it is at. `shows` is what the page lists at first.
function siteBrowser(steps, shows = '') {
  let n = 0;
  let page = { url: 'https://shop.test/a', briefHash: 'h0', viewport: { scrollX: 0, scrollY: 0 }, listing: shows, text: `URL: https://shop.test/a\n${shows}` };
  const answer = (toolCall, ok, text, withPage) => {
    const content = withPage ? `${text}\n\n${page.text}` : text;
    return { ok, name: toolCall.function.name, summary: text, content, message: { role: 'tool', tool_call_id: toolCall.id, content }, page: withPage ? page : null };
  };
  return {
    calls: [],
    tools: toolDefinitions(),
    // What the page comes to list by itself, without a call.
    comesToShow(listing) { page = { ...page, listing, text: `URL: ${page.url}\n${listing}` }; },
    async observe() { return page; },
    async call(toolCall) {
      this.calls.push(toolCall);
      const step = steps.shift() || {};
      if (step.fail) return answer(toolCall, false, `error: ${toolCall.function.name} did not work`, false);
      if (step.text) return answer(toolCall, true, `ok: text of @t1:\n${step.text}`, false);
      if (!step.same) {
        const url = step.to || page.url;
        const listing = step.shows ?? page.listing;
        page = { url, briefHash: `h${++n}`, viewport: { scrollX: 0, scrollY: 0 }, listing, text: `URL: ${url}\n${listing}` };
      }
      return answer(toolCall, true, `ok: did ${toolCall.function.name}`, true);
    },
    async toFront() { return true; },
    async stepBack() { return true; },
    async close() {},
  };
}

// A page that lists these texts, a line for each, and a browser that is at it. (An email address that no page showed is
// not saved, so a run that is to save one needs such a page.)
const listed = (...texts) => texts.map((text, i) => `[@t${i + 1}] ${JSON.stringify(text)}`).join('\n');
const showing = (...texts) => siteBrowser([], listed(...texts));

let ids = 0;
const call = (name, args) => ({ id: `c${++ids}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const done = (summary = 'finished', success = true) => call('done', { success, summary });

// A model that gives the scripted replies in order (each a list of tool calls,
// or a string for words without a call) and keeps what it was sent each turn.
function scripted(replies) {
  const seen = [];
  const complete = async ({ messages, tools }) => {
    seen.push({ messages: JSON.parse(JSON.stringify(messages)), tools });
    const reply = replies.shift();
    if (reply === undefined) throw new Error('the script ran out of replies');
    return {
      message: typeof reply === 'string' ? { role: 'assistant', content: reply } : { role: 'assistant', content: null, tool_calls: reply },
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    };
  };
  return { complete, seen };
}

const go = (replies, opts = {}) => {
  const browser = opts.browser || fakeBrowser();
  const model = scripted(replies);
  const dir = opts.dir || tmp();
  // The finish line is given, so that a script can start with the work itself.
  return run(opts.goal || 'collect things', { browser, complete: model.complete, dir, log: () => {}, finishedWhen: 'the things are collected', ...opts })
    .then(result => ({ result, browser, seen: model.seen, dir }));
};

// The runner ends every turn's conversation with its status: a message of its
// own, or added to the runner's own message before it. `said` is what the
// model was sent at one turn without the status, `statusOf` the status alone.
const STATUS = 'Where things stand, from the runner';
const said = (turn) => turn.messages
  .filter(m => !(typeof m.content === 'string' && m.content.startsWith(STATUS)))
  .map(m => {
    if (typeof m.content === 'string' && m.content.includes(`\n\n${STATUS}`)) return { ...m, content: m.content.slice(0, m.content.indexOf(`\n\n${STATUS}`)) };
    if (Array.isArray(m.content)) return { ...m, content: m.content.filter(part => !(part.type === 'text' && part.text.startsWith(STATUS))) };
    return m;
  });
const statusOf = (turn) => {
  const last = turn.messages.at(-1);
  const text = Array.isArray(last.content) ? last.content.at(-1).text : last.content;
  return text.slice(text.indexOf(STATUS));
};

// The Chromes that the start page would open and quit, which are only written down:
// `open` has those that are (folder → its process and its pages), and `did` what was
// done with them, by the name of the folder.
function fakeChromes() {
  const open = new Map();
  const did = [];
  let pids = 100;
  const show = (dir, ...pages) => { open.set(dir, { pid: ++pids, pages }); return pids; };
  return {
    open, did, show,
    chrome: {
      open: async ({ userDataDir, place, restore, app }) => { did.push(['open', path.basename(userDataDir), place ?? null, restore === true && app === undefined]); return show(userDataDir, 'chrome://newtab/'); },
      quit: async (dir) => { did.push(['quit', path.basename(dir)]); open.delete(dir); },
      pidOf: (dir) => open.get(dir)?.pid ?? null,
      pagesIn: async (dir) => (open.has(dir) ? open.get(dir).pages : []),
      raise: async (pid) => { did.push(['raise', pid - 100]); return true; },
    },
    turn: async () => () => {},
  };
}

// A start page with a folder of its own: it opens nothing on this computer, and
// writes nothing outside that folder. What it would do there is in `told` (the
// notifications), `revealed` and `printed`.
async function startPage({ dir = tmp(), ...options } = {}) {
  const { createStartServer } = require('../runner/ui');
  const [told, revealed, printed] = [[], [], []];
  const quiet = console.error;
  console.error = (line) => printed.push(line);
  const close = () => { console.error = quiet; };
  let page;
  try {
    page = createStartServer({
      run: async () => { throw new Error('no run was to start'); }, runsDir: path.join(dir, 'runs'), env: { OPENAI_MODEL: 'test-model' },
      envFile: path.join(dir, '.env'), prefsFile: path.join(dir, 'page.json'), jobsFile: path.join(dir, 'jobs.json'),
      reveal: (target, select = false) => revealed.push([target, select]), notify: (...words) => told.push(words.join(': ')), ...options,
    });
  } catch (err) { close(); throw err; }
  const { server, token } = page;
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const api = async (method, where, body, more = {}) => {
    const res = await fetch(base + where, { method, headers: { 'x-token': token, 'content-type': 'application/json', ...more }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  // Its state, once `ready` says so of it: by default when no run is going.
  const state = async (ready = (now) => !now.running) => {
    for (const late = Date.now() + 8000; ;) {
      const now = (await api('GET', '/state')).body;
      if (ready(now)) return now;
      if (Date.now() > late) throw new Error(`it never came to that: ${JSON.stringify({ ...now, lines: now.lines.slice(-5), events: [] })}`);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };
  return { dir, runsDir: path.join(dir, 'runs'), base, token, told, revealed, printed, api, state, close: () => { close(); server.close(); server.closeAllConnections(); } };
}

module.exports = { test, finished, tmp, inHome, fakeChromes, fakeBrowser, siteBrowser, listed, showing, call, done, scripted, go, said, statusOf, STATUS, startPage };
