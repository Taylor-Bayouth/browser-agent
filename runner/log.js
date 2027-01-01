'use strict';

// The log of a run (run.log): what the runner writes in it, and reading it back.
//
// Among the lines a person reads are some that are read back later, by a run that
// continues the folder (readBack) and by whoever lists earlier runs (readRun).
// Those start with one of the marks below, and only the runner writes them. In
// everything else that goes into the log, which includes the model's summary and
// text read from pages, a line that happens to start the same way gets a space in
// front, so it cannot pass for one.
//
// Beside it are two that nothing reads back: all that went to and from the model (verbose.log, in
// the run's folder), and what the start page said in its terminal (app.log, see keepAppLog).

const fs = require('fs');
const os = require('os');
const path = require('path');
const util = require('util');
const { LOG_NAME, VERBOSE_NAME, filesIn, partOf } = require('./files');
const { clean, plural, dollars } = require('./words');

const GOAL = 'goal: ';                             // the goal of a run, under the line that says when it started
const FINISH = 'finish line: ';
const CHANGED = 'finish line changed because: ';   // after a finish line that replaced another
const TOLD = 'the user added: ';                   // what the user said while the run worked
const FILLED = 'handed back: ';                    // the values it was asked for, as JSON
const SAID = 'the page said: ';                    // the words that show that it worked, or nothing when none came up
const LISTED = 'saved in the list: ';              // the list it collects into, and how much so far, as JSON
const OUTCOME = 'outcome: ';                       // the last line of a run: how it ended
const MARKS = [GOAL, FINISH, CHANGED, TOLD, FILLED, SAID, LISTED, OUTCOME];
const EVENT_TEXT = 4000;          // characters of one answer a list of steps is given (see toEvent),
const ARG_TEXT = 600;             // and of one argument of a step
const READ_WHOLE = 4 * 1048576;   // a log up to this size is read whole by readRun
const READ_HEAD = 65536;          // of a longer one: this much of its start,
const READ_TAIL = 1048576;        // and this much of its end

// What is running: the version, and the commit where there is one. As it is now, since an update can come in meanwhile.
const VERSION = (() => {
  const root = path.join(__dirname, '..');
  const read = (name) => fs.readFileSync(path.join(root, '.git', name), 'utf8').trim();
  let commit = '';
  try {
    const head = read('HEAD');
    const ref = head.startsWith('ref: ') ? head.slice(5) : '';
    try { commit = ref ? read(ref) : head; } catch { commit = read('packed-refs').split('\n').find(line => line.endsWith(` ${ref}`)) ?? ''; }
  } catch { /* it was not cloned */ }
  return `browser-agent ${require('../package.json').version}${commit && ` (${commit.slice(0, 7)})`}, node ${process.versions.node}, ${process.platform} ${os.release()}`;
})();

const cut = (text, max) => (text.length > max ? `${text.slice(0, max)}… (${text.length - max} more characters: the log has all of it)` : text);

// What a run writes its log with. `say` shows a line to the person as well.
//   log(line)         into the log and to the person
//   record(line)      into the log only
//   mark(mark, text)  into the log only, as a line that is read back
//   took(what, ms)    into the log only: how long that was
//   detail(what, text)   into verbose.log only, if it is `verbose`
//   start(when, goal), end(result)   the first and the last lines of a run
function openLog(dir, say = (line) => console.error(line), verbose = true) {
  const write = (text) => fs.appendFileSync(path.join(dir, LOG_NAME), `${text}\n`);
  const record = (line) => write(clean(line).split('\n').map(part => (MARKS.some(m => part.startsWith(m)) ? ` ${part}` : part)).join('\n'));
  const mark = (kind, text) => write(clean(`${kind}${text}`).replace(/\n/g, ' '));
  return {
    record,
    mark,
    took: (what, ms) => record(`  ${what} took ${(ms / 1000).toFixed(1)} s`),
    // (A page can have been private, so only this account can read it. And it is an extra: a full disk is told of by the log.)
    detail(what, text) {
      if (!verbose) return;
      try { fs.appendFileSync(path.join(dir, VERBOSE_NAME), `=== ${new Date().toISOString()} ${what}\n${clean(typeof text === 'string' ? text : JSON.stringify(text, null, 2))}\n\n`, { mode: 0o600 }); } catch { /* see above */ }
    },
    say: (line) => say(clean(line)),
    log: (line) => { record(line); say(clean(line)); },
    // The goal on a line only the runner writes, so that an earlier run's goal
    // can be read back and trusted. On one line, as what the user added is.
    start(when, goal) {
      const stamp = new Date(when).toISOString();
      write(stamp);
      mark(GOAL, goal);
      say(clean(`${stamp}\n${GOAL}${goal}`));
    },
    // The person has the summary from the result; the log gets it here.
    end({ status, success, summary, tripwire, turns, tokens, cost }) {
      record(`\n${status}: ${summary}`);
      const how = status === 'done' ? `done, goal ${success ? 'met' : 'not met'}` : tripwire ? `${status}, emergency stop` : status;
      mark(OUTCOME, `${how} · ${plural(turns, 'turn')} · ${tokens.in} in / ${tokens.out} out${cost !== null ? ` · ${dollars(cost)}` : ''}`);
    },
  };
}

// What the start page says in its terminal is gone when that is closed, and with it why it ended. So it is kept in a file as
// well, with the time of each line: the errors, how it ended, the steps of its runs, and what they waited for. Its own
// addresses are left out, since whoever has one can start a run. Past APP_LOG_MAX it begins anew, and the one before stays.
const APP_LOG_MAX = 5 * 1048576;
function keepAppLog(file = path.join(os.homedir(), '.browser-agent', 'app.log')) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (fs.statSync(file, { throwIfNoEntry: false })?.size > APP_LOG_MAX) fs.renameSync(file, `${file}.old`);
  } catch { /* then it goes on as it is */ }
  const keep = (text) => {
    try { fs.appendFileSync(file, `${new Date().toISOString()} ${clean(text).trim().replace(/(https?:\/\/(?:\d+\.){3}\d+:\d+\/)\S+/g, '$1…')}\n`, { mode: 0o600 }); } catch { /* the terminal has it */ }
  };
  const say = console.error;
  console.error = (...all) => { say.apply(console, all); keep(util.format(...all)); };
  process.on('uncaughtExceptionMonitor', (err, origin) => keep(`${origin}: ${err?.stack || err}`));   // (it only looks on: the program ends as ever)
  keep(`started: ${VERSION}`);
}

// What a run that continues a folder goes on from: every finish line it was
// held to, oldest first, and what the user added while earlier runs worked.
function readBack(dir) {
  const finishLines = [];
  const told = [];
  let text = '';
  try { text = fs.readFileSync(path.join(dir, LOG_NAME), 'utf8'); } catch { /* a new folder */ }
  for (const entry of text.split('\n')) {
    const after = (mark) => (entry.startsWith(mark) && entry.slice(mark.length).trim()) || null;
    const line = after(FINISH);
    if (after(TOLD)) told.push(after(TOLD));
    // A continued run writes the line it starts with again: that is not a change.
    else if (line && line !== finishLines.at(-1)?.line) finishLines.push({ line, why: null });
    else if (after(CHANGED) && finishLines.length > 1) finishLines.at(-1).why = after(CHANGED);
  }
  return { finishLines, told };
}

// What a run folder says about the run that last used it, for whoever lists
// earlier runs (the start page): { goal, started, status, success, tripwire,
// summary, finishLine, told, filled, saved, proof, turns, tokens, cost, files }, or null when the folder
// has no log. A run that never ended (it is still going, or the program was
// ended) has no status. A log written before the outcome line existed gives its
// status and summary, and no success.
function readRun(dir) {
  const file = path.join(dir, LOG_NAME);
  let text;
  try {
    const { size } = fs.statSync(file);
    // (Where a long one starts and where it ends hold what is asked for.)
    text = size <= READ_WHOLE ? fs.readFileSync(file, 'utf8') : `${partOf(file, 0, READ_HEAD)}\n${partOf(file, size - READ_TAIL, READ_TAIL)}`;
  } catch { return null; }
  const lines = text.split('\n');
  const lastStarting = (mark, from = 0, to = lines.length) => { for (let i = to - 1; i >= from; i--) if (lines[i].startsWith(mark)) return i; return -1; };
  const at = lastStarting(GOAL);
  const run = { goal: at < 0 ? '' : lines[at].slice(GOAL.length), started: null, status: null, success: null, tripwire: null, summary: '', finishLine: null, told: [], filled: null, saved: null, proof: null, turns: null, tokens: null, cost: null, files: [] };
  if (at > 0 && /^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(lines[at - 1])) run.started = lines[at - 1];
  const line = lastStarting(FINISH, at + 1);
  if (line >= 0) run.finishLine = lines[line].slice(FINISH.length);
  run.told = lines.slice(at + 1).filter(line => line.startsWith(TOLD)).map(line => line.slice(TOLD.length));
  const back = lastStarting(FILLED, at + 1);
  if (back >= 0) try { run.filled = JSON.parse(lines[back].slice(FILLED.length)); } catch { /* the program was ended while it wrote this */ }
  const listed = lastStarting(LISTED, at + 1);
  if (listed >= 0) try { run.saved = JSON.parse(lines[listed].slice(LISTED.length)); } catch { /* as above */ }
  const said = lastStarting(SAID, at + 1);
  if (said >= 0) run.proof = lines[said].slice(SAID.length);
  let end = lastStarting(OUTCOME, at + 1);
  if (end >= 0) {
    const how = /^(done|stopped|failed)(?:, goal (met|not met))?(, emergency stop)?(?: · (\d+) turns?)?(?: · (\d+) in \/ (\d+) out)?(?: · \$([\d.]+))?$/.exec(lines[end].slice(OUTCOME.length));
    if (how) {
      run.status = how[1];
      run.success = how[1] === 'done' ? how[2] === 'met' : false;
      run.tripwire = how[3] ? 'canary' : null;
      if (how[4]) run.turns = Number(how[4]);
      if (how[5]) run.tokens = { in: Number(how[5]), out: Number(how[6]) };
      if (how[7]) run.cost = Number(how[7]);
    }
  } else end = lines.length;
  // The summary: from the last line that says how the run ended, after an
  // empty line, to the outcome line (or the end of an older log).
  for (let i = end - 1; i > at; i--) {
    const said = /^(done|stopped|failed): /.exec(lines[i]);
    if (!said || lines[i - 1] !== '' || (run.status && said[1] !== run.status)) continue;
    run.status = said[1];
    run.summary = lines.slice(i, end).join('\n').slice(said[0].length).trim();
    break;
  }
  try { run.files = filesIn(dir); } catch { /* the folder went away */ }
  return run;
}

// One line of a run's progress, sorted into what it is, so that a page can show
// the steps as a list instead of as a terminal:
//   { type: 'start', when, goal }
//   { type: 'turn', turn, in, cached, out, cost }       the model replied
//   { type: 'call', tool, args }                         a step it chose; with `skipped`
//                                                        (the step that failed before it), not carried out
//   { type: 'answer', ok, text }                         how the step before it went, or, with
//                                                        no step before it, words of the model's own
//   { type: 'seen', text }                               the words that show that it worked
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
  if ((m = /^ {2}seen on the page: "(.*)"$/.exec(text))) return { type: 'seen', text: m[1].replaceAll('\\"', '"') };
  if (text.startsWith('  ')) return { type: 'answer', ok: !/^(error\b|✋)/.test(text.slice(2)), text: cut(text.slice(2), EVENT_TEXT) };
  if (text.startsWith(FINISH)) return { type: 'finishLine', text: text.slice(FINISH.length) };
  if (text.startsWith(TOLD)) return { type: 'told', text: text.slice(TOLD.length) };
  return { type: 'note', text: cut(text.trim(), EVENT_TEXT) };
}

module.exports = { VERSION, openLog, keepAppLog, readBack, readRun, toEvent, FINISH, CHANGED, TOLD, FILLED, SAID, LISTED };
