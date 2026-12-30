'use strict';

// Jobs: one goal, done for each row of a table.
//
//   const { runJob } = require('browser-agent/runner/job');
//   await runJob('prices', { each: 'products.csv', fill: ['price'], readOnly: true,
//     goal: 'Find {{product}} on shop.example and read its price', model, apiKey });
//
// A run is one conversation, and one that goes through a thousand rows loses
// track of which it has done. So every row is a run of its own (./index.js), in
// a folder and a browser tab of its own, and what the runs share is in the job's
// folder:
//
//   job.json     the goal and the settings
//   table.csv    the table that was given, with what the runs filled in and how
//                each row stands. Another job can take it from there: `each` is
//                a file, or the name of a job
//   notes.md     what one run leaves for the next (add_note)
//   runs/        the folder of each row's run
//   rows.jsonl   what has happened to each row, a line at a time
//
// A job can be stopped, or cut off, at any moment; the same call carries on. The
// one thing it must never do is a thing twice. So a row is on record as begun
// before its first step that can change something on a site, and from then on
// only a person's word (`retry`, `done`) moves it. How a row can stand:
//
//   done       the goal was met
//   not done   it was not, and nothing was changed: the next call tries again
//   check      it was not, or the program was cut off, after the run had begun
//              to change things. It may have been done: a person has to look
//   skipped    not run, for the reason in its summary
//   waiting    the job it comes from has not done it
//   (empty)    not reached yet

const fs = require('fs');
const path = require('path');
const { run, runsFolder, newRunDir, isJob, squash, standInsIn, JOB_FILE } = require('./index');
const { replaceFile, unusedPath } = require('./files');
const { readTable, tableText } = require('./table');

// The settings a job keeps. The others (the model and its key, whether to ask
// before acting) are given each time.
const KEPT = ['goal', 'each', 'fill', 'proof', 'readOnly', 'signedIn', 'images', 'maxTurns', 'minutes'];
const DEFAULTS = { maxTurns: 100, minutes: 15 };   // for one row
const STATUS = 'run status';                       // the columns a job adds to its table
const SUMMARY = 'run summary';
const FOLDER = 'run folder';
const GIVE_UP = 5;                                 // rows in a row not done: then it is not the rows
const YES_TO_ALL = /^\W*yes to all\b/i;

// The settings among some options, those that are given.
const kept = (options) => Object.fromEntries(KEPT.filter(name => options[name] !== undefined).map(name => [name, options[name]]));

// "14,27-30" for [14, 27, 28, 29, 30], and back.
function rowRanges(numbers) {
  const parts = [];
  for (const n of [...numbers].sort((a, b) => a - b)) {
    if (parts.at(-1)?.[1] === n - 1) parts.at(-1)[1] = n;
    else parts.push([n, n]);
  }
  return parts.map(([from, to]) => (from === to ? `${from}` : `${from}-${to}`)).join(',');
}
function rowNumbers(ranges) {
  return String(ranges).split(',').flatMap((part) => {
    const [, from, to = from] = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(part) || [];
    if (!from || Number(to) < Number(from)) throw new Error(`"${part.trim()}" does not name rows: use their numbers, such as 14,27-30`);
    return Array.from({ length: to - from + 1 }, (_, i) => Number(from) + i);
  });
}

// One process at a time works on a job: two would both take the next row.
function takeJob(dir) {
  const file = path.join(dir, 'running');
  try { fs.writeFileSync(file, `${process.pid}`, { flag: 'wx' }); } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const pid = Number(fs.readFileSync(file, 'utf8'));
    let alive = pid > 0;
    try { process.kill(pid, 0); } catch (gone) { alive = gone.code === 'EPERM'; }
    if (alive) throw new Error(`this job is running already (process ${pid}). If it is not, delete ${file}`);
    fs.writeFileSync(file, `${process.pid}`);   // left by a program that was cut off
  }
  return () => fs.rmSync(file, { force: true });
}

// The record: a line for each thing that happened to a row, the newest counting.
// Every line begins with its line break, so that one cut off by a crash does not
// run into the next.
function openRecord(file) {
  const rows = new Map();
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  for (const line of text.split('\n')) {
    try { const entry = JSON.parse(line); rows.set(entry.row, entry); } catch { /* empty, or cut off */ }
  }
  return {
    get: (n) => rows.get(n),
    keep(entry) {
      fs.appendFileSync(file, `\n${JSON.stringify({ at: new Date().toISOString(), ...entry })}`, { mode: 0o600, flush: true });
      rows.set(entry.row, entry);
    },
  };
}

// The table a job goes through: a CSV file, or the table of another job, of
// which the rows it has done are ready.
function openTable(each, runsDir) {
  if (!each) return { each, columns: [], separator: ',', rows: [{ n: 2, values: {}, ready: true }] };   // no table: one row, with nothing in it
  const from = [path.resolve(each), path.resolve(runsDir, each)].find(isJob);
  if (!from) {
    if (!fs.statSync(each, { throwIfNoEntry: false })?.isFile()) throw new Error(`there is no table and no job named ${each}`);
    const table = readTable(each);
    return { each: path.resolve(each), ...table, rows: table.rows.map(row => ({ ...row, ready: true })) };
  }
  const file = path.join(from, 'table.csv');
  if (!fs.existsSync(file)) throw new Error(`the job ${path.basename(from)} has no table yet: run it first`);
  const { columns, separator, rows } = readTable(file);
  return {
    each: from, name: path.basename(from), separator,
    columns: columns.filter(column => ![STATUS, SUMMARY, FOLDER].includes(column)),
    rows: rows.map(row => ({ ...row, ready: row.values[STATUS] === 'done' })),
  };
}

// Run a job, or carry on with it, until each row that is due has had its run or
// something stops it. Throws when it cannot start: then no row was run.
//
//   name       the job's name, which is its folder in runsDir
//   goal       what to do for a row. {{column}} stands for the row's text there:
//              the run is given the texts the goal names, or all of them when it
//              names none. A row without a text the goal names is skipped
//   each       the table: a CSV file, or the name or folder of another job.
//              Without one the goal is done once
//   fill       columns for the run to fill in. A text already there stays, and a
//              row that has them all is skipped
//   proof, readOnly, signedIn, images, maxTurns, minutes   as for run(). The
//              limits are for one row (default 100 turns, 15 minutes)
//   limit      at most this many rows now
//   retry      numbers of rows to run again, whatever became of them
//   done       numbers of rows a person found to be done. With this or retry, no
//              other rows are run
//
// The settings above the last three are kept: a later call needs only the name,
// and what it does give replaces what was kept. All other options go to run().
//
// Returns { dir, table, rows: [{ row, status, summary, folder, filled }], ended,
// cost }. `ended` says why it stopped before it was through, or is null.
async function runJob(name, opts = {}) {
  if (typeof name !== 'string' || !name.trim() || name.startsWith('.') || path.basename(name) !== name) throw new Error('a job needs a plain name, such as prices');
  const runsDir = path.resolve(opts.runsDir || runsFolder());
  const dir = path.join(runsDir, name);
  if (!isJob(dir) && fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} holds something else already: give the job another name`);
  fs.mkdirSync(dir, { recursive: true });
  const release = takeJob(dir);
  try {
    return await passOver(dir, runsDir, opts);
  } finally { release(); }
}

async function passOver(dir, runsDir, opts) {
  const log = opts.log || ((line) => console.error(line));
  const jobFile = path.join(dir, JOB_FILE);
  const job = kept({ ...DEFAULTS, ...(isJob(dir) ? JSON.parse(fs.readFileSync(jobFile, 'utf8')) : {}), ...kept(opts) });
  if (!job.goal?.trim()) throw new Error(`the job ${path.basename(dir)} needs a goal`);
  const source = openTable(job.each, runsDir);
  if (source.each === dir) throw new Error('a job cannot take its rows from itself');
  const { columns, rows } = source;

  // The columns the job names, as the table spells them.
  const columnOf = (text) => columns.find(column => squash(column) === squash(text));
  const needed = [...new Set([...standInsIn(job.goal), ...standInsIn(job.proof)].map((text) => {
    const column = columnOf(text);
    if (!column) throw new Error(`the goal names {{${text}}}, and ${columns.length ? `the table has no such column: it has ${columns.join(', ')}` : 'there is no table'}`);
    return column;
  }))];
  const fill = (job.fill || []).map(text => columnOf(text) || text);
  const clash = fill.find(column => needed.includes(column));
  if (clash) throw new Error(`${clash} cannot be both given to the run and filled in by it: fill in a column of another name`);
  const taken = [STATUS, SUMMARY, FOLDER].find(column => columnOf(column) || fill.some(text => squash(text) === column));
  if (taken) throw new Error(`the job writes a column named ${taken} itself: rename the one in the table`);
  const textsOf = (row) => Object.fromEntries((needed.length ? needed : columns).map(column => [column, row.values[column]]));

  // The rows that are due. Reading a row again costs little; anything else that
  // was begun stays as it was. If such a row has changed since, the table was
  // reworked, and its numbers may stand for other rows than those that were run.
  const record = openRecord(path.join(dir, 'rows.jsonl'));
  const named = (opts.retry || opts.done) && new Set(opts.retry);
  for (const n of [...opts.retry || [], ...opts.done || []]) if (!rows.some(row => row.n === n)) throw new Error(`there is no row ${n} in the table`);
  const changeOf = (row) => Object.entries(record.get(row.n)?.given || {}).find(([column, text]) => column in row.values && row.values[column] !== text);
  const isDue = (row) => (named ? named.has(row.n) : !record.get(row.n) || record.get(row.n).status === 'not done' || (job.readOnly && Boolean(changeOf(row))));
  const reworked = job.readOnly ? null : rows.find(row => !isDue(row) && changeOf(row));
  if (reworked) {
    const [column, text] = changeOf(reworked);
    throw new Error(`row ${reworked.n} is not what it was when it was run: ${column} was ${JSON.stringify(text)} and is ${JSON.stringify(reworked.values[column])}. ` +
      `Add new rows at the end and leave the others as they were. To run row ${reworked.n} again as it is now, retry it; for another table, use another job`);
  }

  // Why a row is not run, if it is not: { status, summary }, or nothing.
  const first = new Map();   // the texts of a row → its number, for finding the same row twice
  const passedBy = new Map(rows.map((row) => {
    const texts = JSON.stringify(textsOf(row));
    const same = first.get(texts);
    if (!same) first.set(texts, row.n);
    const empty = needed.find(column => !row.values[column].trim());
    return [row.n, !row.ready ? { status: 'waiting', summary: `the job ${source.name} has not done row ${row.n}` }
      : empty ? { status: 'skipped', summary: `${empty} is empty` }
      : fill.length && fill.every(column => row.values[column]?.trim()) ? { status: 'skipped', summary: `${fill.join(', ')} ${fill.length > 1 ? 'are' : 'is'} there already` }
      : same && job.each && !job.readOnly && !named?.has(row.n) ? { status: 'skipped', summary: `the same as row ${same}` } : null];
  }));

  // How a row stands. A record without a status is of a run that had begun to
  // change something and never came back to say how it ended.
  const standing = (row) => {
    const entry = record.get(row.n);
    if (entry) return { status: 'check', summary: 'the program was cut off while it worked on this row', filled: {}, ...entry };
    return { status: '', summary: '', folder: '', filled: {}, ...passedBy.get(row.n) };
  };
  const table = path.join(dir, 'table.csv');
  const writeTable = () => {
    const out = [];
    for (const row of rows) {
      const { status, summary, folder, filled } = standing(row);
      const texts = fill.map(column => [column, row.values[column]?.trim() ? row.values[column] : filled[column]]);
      out[row.n - 2] = { ...row.values, ...Object.fromEntries(texts), [STATUS]: status, [SUMMARY]: summary, [FOLDER]: folder };
    }
    // It is the job's own file, and read-only, so that a spreadsheet asks for
    // another name when changes are saved. One that is not is someone's work.
    if (fs.statSync(table, { throwIfNoEntry: false })?.mode & 0o200) {
      const theirs = unusedPath(path.join(dir, 'table, as you changed it'), '.csv');
      fs.renameSync(table, theirs);
      log(`table.csv was changed by hand. That version is kept as ${theirs}`);
    }
    // An empty line of the table that was given keeps its place, so that a row
    // has the same number in every table.
    replaceFile(table, tableText([...new Set([...columns, ...fill, STATUS, SUMMARY, FOLDER])], Array.from(out, line => line || {}), source.separator), 0o444);
  };

  replaceFile(jobFile, `${JSON.stringify({ ...job, each: source.each }, null, 2)}\n`);
  for (const n of opts.done || []) record.keep({ row: n, given: textsOf(rows.find(row => row.n === n)), ...record.get(n), status: 'done', summary: 'found done by the user' });
  writeTable();

  const label = (row) => (job.each ? `row ${row.n}${needed.length ? ` (${row.values[needed[0]].replace(/\s+/g, ' ').trim().slice(0, 40)})` : ''}` : path.basename(dir));
  for (const n of named || []) if (passedBy.get(n)) log(`row ${n} is not run: ${passedBy.get(n).summary}`);
  const due = rows.filter(row => isDue(row) && !passedBy.get(row.n));
  due.sort((a, b) => Boolean(record.get(a.n)) - Boolean(record.get(b.n)));   // the rows never run first
  const queue = due.slice(0, opts.limit ?? due.length);
  let autoApprove = opts.autoApprove;
  let ended = null;
  let cost = null;
  let misses = 0;
  for (const [i, row] of queue.entries()) {
    if (opts.signal?.aborted) { ended = 'stopped by the user'; break; }
    log(`\n=== ${label(row)}, ${i + 1} of ${queue.length}`);
    const folder = newRunDir(job.each ? `row ${row.n}` : '', path.join(dir, 'runs'));
    const entry = { row: row.n, folder: path.relative(dir, folder), given: textsOf(row) };
    let acted = false;
    const result = await run(job.goal, {
      finishedWhen: `What the goal asks is done${job.each ? ' for this one row' : ''}.`,
      ...opts, ...job, fill, autoApprove, dir: folder, ownTab: true, values: entry.given,
      notes: path.join(dir, 'notes.md'),
      onAct: job.readOnly ? undefined : () => { record.keep(entry); acted = true; },
      ask: opts.ask && (async (question) => {
        const more = !job.readOnly && !autoApprove && i + 1 < queue.length;
        const answer = await opts.ask(`${label(row)}: ${question}${more ? '\n(Answer "yes to all" to go ahead with the rows after this one without being asked.)' : ''}`);
        if (more && YES_TO_ALL.test(answer)) autoApprove = true;
        return answer;
      }),
    });
    const status = result.success ? 'done' : acted ? 'check' : 'not done';
    record.keep({ ...entry, status, summary: result.summary.replace(/\s+/g, ' ').trim(), filled: result.filled || {} });
    writeTable();
    log(`=== ${label(row)}: ${status}`);
    if (result.cost !== null) cost = (cost || 0) + result.cost;
    misses = status === 'done' ? 0 : misses + 1;
    if (opts.signal?.aborted || result.stopChosen) ended = 'stopped by the user';
    else if (result.tripwire) ended = result.summary;
    else if (misses === GIVE_UP) ended = `stopped, because ${GIVE_UP} rows in a row were not done: something may be wrong with all of them. The last one: ${result.summary}`;
    if (ended) break;
  }

  return {
    dir, table, ended, cost,
    rows: rows.map((row) => { const { status, summary, folder, filled } = standing(row); return { row: row.n, status, summary, folder, filled }; }),
  };
}

module.exports = { runJob, rowRanges, rowNumbers, DEFAULTS };
