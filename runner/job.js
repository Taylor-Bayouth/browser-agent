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
const { run } = require('./index');
const { JOB_FILE, replaceFile, unusedPath, runsFolder, isJob, newRunDir } = require('./files');
const { OPTIONS } = require('./options');
const { standInsIn } = require('./standins');
const { readTable, writeTable, rowRanges, rowNumbers } = require('./table');
const { oneLine, squash } = require('./words');

// The settings a job keeps. The others (the model and its key, whether to ask
// before acting) are given each time.
const KEPT = ['goal', ...Object.keys(OPTIONS).filter(name => OPTIONS[name].kept)];
const DEFAULTS = { maxTurns: 100, minutes: 15 };   // for one row
const STATUS = 'run status';                       // the columns a job adds to its table
const SUMMARY = 'run summary';
const FOLDER = 'run folder';
const ADDED = [STATUS, SUMMARY, FOLDER];
const GIVE_UP = 5;                                 // rows in a row not done: then it is not the rows
const YES_TO_ALL = /^\W*yes to all\b/i;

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

// The table a job goes through: a CSV file, or the name or folder of another job,
// whose table it is then. Of a table that a job has written, the rows it has done
// are ready: that is how one job hands on to the next.
function openTable(each, runsDir) {
  if (!each) return { columns: [], separator: ',', rows: [{ n: 2, values: {}, ready: true }] };   // no table: one row, with nothing in it
  const job = [path.resolve(each), path.resolve(runsDir, each)].find(isJob);
  const file = job ? path.join(job, 'table.csv') : path.resolve(each);
  if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error(job ? `the job ${path.basename(job)} has no table yet: run it first` : `there is no table and no job named ${each}`);
  const { columns, separator, rows } = readTable(file);
  const written = ADDED.every(column => columns.includes(column));
  return {
    file, each: job || file, separator,
    columns: columns.filter(column => !written || !ADDED.includes(column)),
    rows: rows.map(row => ({ ...row, ready: !written || row.values[STATUS] === 'done' })),
  };
}

const kept = (options) => Object.fromEntries(KEPT.filter(name => options[name] !== undefined).map(name => [name, options[name]]));

// A job as it stands: its settings, with what this call gives in place of what
// was kept, its table, and how each row is. Opening it only reads.
function openJob(dir, opts = {}) {
  const settings = kept({ ...DEFAULTS, ...(isJob(dir) && JSON.parse(fs.readFileSync(path.join(dir, JOB_FILE), 'utf8'))), ...kept(opts) });
  if (!settings.goal?.trim()) throw new Error(`the job ${path.basename(dir)} needs a goal`);
  const { file, each, columns, separator, rows } = openTable(settings.each, path.dirname(dir));
  const table = path.join(dir, 'table.csv');
  if (file === table) throw new Error('a job cannot take its rows from itself');
  settings.each = each;

  // The columns the job names, as the table spells them.
  const columnOf = (text) => columns.find(column => squash(column) === squash(text));
  const needed = [...new Set([...standInsIn(settings.goal), ...standInsIn(settings.proof)].map((text) => {
    const column = columnOf(text);
    if (!column) throw new Error(`the goal names {{${text}}}, and ${columns.length ? `the table has no such column: it has ${columns.join(', ')}` : 'there is no table'}`);
    return column;
  }))];
  const fill = (settings.fill || []).map(text => columnOf(text) || text);
  const clash = fill.find(column => needed.includes(column));
  if (clash) throw new Error(`${clash} cannot be both given to the run and filled in by it: fill in a column of another name`);
  const taken = ADDED.find(column => columnOf(column) || fill.some(text => squash(text) === column));
  if (taken) throw new Error(`the job writes a column named ${taken} itself: rename the one in the table`);
  const textsOf = (row) => Object.fromEntries((needed.length ? needed : columns).map(column => [column, row.values[column]]));

  const record = openRecord(path.join(dir, 'rows.jsonl'));
  const named = (opts.retry || opts.done) && new Set(opts.retry);   // when rows are named, only those are run
  for (const n of [...opts.retry || [], ...opts.done || []]) if (!rows.some(row => row.n === n)) throw new Error(`there is no row ${n} in the table`);

  // Why a row is not run, if it is not: { status, summary }, or null.
  const keyOf = (row) => JSON.stringify(textsOf(row));
  const firstWith = new Map([...rows].reverse().map(row => [keyOf(row), row.n]));
  const passedOver = (row) => {
    const empty = needed.find(column => !row.values[column].trim());
    const same = firstWith.get(keyOf(row));
    if (!row.ready) return { status: 'waiting', summary: `row ${row.n} is not done yet in ${path.basename(each)}` };
    if (empty) return { status: 'skipped', summary: `${empty} is empty` };
    if (fill.length && fill.every(column => row.values[column]?.trim())) return { status: 'skipped', summary: `${fill.join(', ')} ${fill.length > 1 ? 'are' : 'is'} there already` };
    if (same !== row.n && !settings.readOnly && !named?.has(row.n)) return { status: 'skipped', summary: `the same as row ${same}` };
    return null;
  };

  // What was done, or may have been, stays as it is, until a person says
  // otherwise. A row that was only read is read again when it has changed; for
  // the others a change means that the table was reworked, and that its numbers
  // may stand for other rows than those that were run.
  const settled = (row) => Boolean(record.get(row.n)) && record.get(row.n).status !== 'not done';
  const changeIn = (row) => Object.entries(record.get(row.n)?.given || {}).find(([column, text]) => column in row.values && row.values[column] !== text);
  const reworked = !settings.readOnly && rows.find(row => settled(row) && !named?.has(row.n) && changeIn(row));
  if (reworked) {
    const [column, text] = changeIn(reworked);
    throw new Error(`row ${reworked.n} is not what it was when it was run: ${column} was ${JSON.stringify(text)} and is ${JSON.stringify(reworked.values[column])}. ` +
      `Add new rows at the end and leave the others as they were. To run row ${reworked.n} again as it is now, retry it; for another table, use another job`);
  }

  const isDue = (row) => !passedOver(row) && (named ? named.has(row.n) : !settled(row) || Boolean(settings.readOnly && changeIn(row)));

  // How a row stands. A record without a status is of a run that had begun to
  // change something and never came back to say how it ended.
  const standing = (row) => {
    const entry = record.get(row.n);
    const { status, summary, folder = '', filled = {} } = entry
      ? { status: 'check', summary: 'the program was cut off while it worked on this row', ...entry }
      : passedOver(row) || { status: '', summary: '' };
    return { row: row.n, status, summary, folder, filled };
  };

  return {
    dir, table, settings, fill, rows, record, textsOf, passedOver, isDue, standing,
    label: (row) => (each ? `row ${row.n}${needed.length ? ` (${oneLine(row.values[needed[0]]).slice(0, 40)})` : ''}` : path.basename(dir)),
    save(log) {
      // It is the job's own file, and read-only, so that a spreadsheet asks for
      // another name when changes are saved. One that is not is someone's work.
      if (fs.statSync(table, { throwIfNoEntry: false })?.mode & 0o200) {
        const theirs = unusedPath(path.join(dir, 'table, as you changed it'), '.csv');
        fs.renameSync(table, theirs);
        log(`table.csv was changed by hand. That version is kept as ${theirs}`);
      }
      writeTable(table, {
        columns: [...new Set([...columns, ...fill, ...ADDED])],
        separator,
        rows: rows.map((row) => {
          const { status, summary, folder, filled } = standing(row);
          const texts = fill.map(column => [column, row.values[column]?.trim() ? row.values[column] : filled[column]]);
          return { n: row.n, values: { ...row.values, ...Object.fromEntries(texts), [STATUS]: status, [SUMMARY]: summary, [FOLDER]: folder } };
        }),
      }, 0o444);
    },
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
  const dir = path.join(path.resolve(opts.runsDir || runsFolder()), name);
  if (!isJob(dir) && fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} holds something else already: give the job another name`);
  const made = fs.mkdirSync(dir, { recursive: true });
  const release = takeJob(dir);
  try {
    return await goThrough(openJob(dir, opts), opts);
  } finally {
    release();
    // A first call that was refused leaves nothing behind.
    if (made && !isJob(dir)) try { fs.rmdirSync(dir); } catch { /* it holds something */ }
  }
}

async function goThrough(job, opts) {
  const { dir, table, settings, rows, record, standing, label } = job;
  const log = opts.log || ((line) => console.error(line));
  replaceFile(path.join(dir, JOB_FILE), `${JSON.stringify(settings, null, 2)}\n`);
  for (const n of opts.done || []) record.keep({ row: n, given: job.textsOf(rows.find(row => row.n === n)), ...record.get(n), status: 'done', summary: 'found done by the user' });
  job.save(log);

  for (const row of rows) if (opts.retry?.includes(row.n) && job.passedOver(row)) log(`row ${row.n} is not run: ${job.passedOver(row).summary}`);
  const queue = rows.filter(job.isDue)
    .sort((a, b) => Boolean(record.get(a.n)) - Boolean(record.get(b.n)))   // the rows never run first
    .slice(0, opts.limit);
  let autoApprove = opts.autoApprove;
  let ended = null;
  let cost = null;
  let misses = 0;
  for (const [i, row] of queue.entries()) {
    if (opts.signal?.aborted) { ended = 'stopped by the user'; break; }
    log(`\n=== ${label(row)}, ${i + 1} of ${queue.length}`);
    const folder = newRunDir(settings.each ? `row ${row.n}` : '', path.join(dir, 'runs'));
    const entry = { row: row.n, folder: path.relative(dir, folder), given: job.textsOf(row) };
    let acted = false;
    const result = await run(settings.goal, {
      finishedWhen: `What the goal asks is done${settings.each ? ' for this one row' : ''}.`,
      ...opts, ...settings, fill: job.fill, autoApprove, dir: folder, ownTab: true, values: entry.given,
      notes: path.join(dir, 'notes.md'),
      onAct: settings.readOnly ? undefined : () => { record.keep(entry); acted = true; },
      ask: opts.ask && (async (question) => {
        const more = !settings.readOnly && !autoApprove && i + 1 < queue.length;
        const answer = await opts.ask(`${label(row)}: ${question}${more ? '\n(Answer "yes to all" to go ahead with the rows after this one without being asked.)' : ''}`);
        if (more && YES_TO_ALL.test(answer)) autoApprove = true;
        return answer;
      }),
    });
    const status = result.success ? 'done' : acted ? 'check' : 'not done';
    record.keep({ ...entry, status, summary: oneLine(result.summary), filled: result.filled || {} });
    job.save(log);
    log(`=== ${label(row)}: ${status}`);
    if (result.cost !== null) cost = (cost || 0) + result.cost;
    misses = status === 'done' ? 0 : misses + 1;
    if (opts.signal?.aborted || result.stopChosen) ended = 'stopped by the user';
    else if (result.tripwire) ended = result.summary;
    else if (misses === GIVE_UP) ended = `stopped, because ${GIVE_UP} rows in a row were not done: something may be wrong with all of them. The last one: ${result.summary}`;
    if (ended) break;
  }
  return { dir, table, ended, cost, rows: rows.map(standing) };
}

module.exports = { runJob, rowRanges, rowNumbers, DEFAULTS };
