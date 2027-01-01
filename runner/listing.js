'use strict';

// What the runs folder holds, for the start page (./ui.js) to show: the lists (./lists.js),
// the files, with what there is to say of each, the jobs, with how each stands (./job.js),
// and the earlier runs, with what the log of each says of it (./log.js). It only reads.
//
// A file is known by its id: where it is in the runs folder ("Find 40 kettles/kettles.csv"),
// or its whole path when it is somewhere else (a table of the person's own). Only what is on
// the list can be looked into. The table of a job is on it for as long as the job is.
//
// A table that a run saved, or that was put here before there were lists, is among the lists too, by the id
// of its file: it is made into one when somebody opens it, and the file stays as it is (`from`).

const fs = require('fs');
const path = require('path');
const { JOB_FILE, LOG_NAME, filesIn, isJob, partOf } = require('./files');
const { FOLDER, createLists } = require('./lists');
const { openTable, readJob, rowRanges, tally } = require('./job');
const { readRun } = require('./log');
const { KEPT, formOf } = require('./options');
const { whoseIs } = require('./table');
const { squash } = require('./words');
const { safeName } = require('../lib/output');

const RUNS_LISTED = 200;          // earlier runs, newest first
const ROWS_SHOWN = 5;             // rows to check, and changes, of one job
const ROWS_TRIED = 3;             // rows to begin with, or to begin again with
const FILES_NAMED = 500;          // files of one run
const FILES_LISTED = 12;          // tables and texts of one run that are on the list by themselves
const LOG_SHOWN = 262144;         // bytes of its log: the end of it
const READ_WHOLE = 4 * 1048576;   // a longer file is not read to see what is in it (this much takes 0.2 s, in the process that moves the mouse)
const ROWS_GIVEN = 500;           // rows of a table to look at,
const CELL_GIVEN = 4000;          // characters of one of its cells,
const TEXT_GIVEN = 100000;        // and bytes of a text
// In the runs folder, a line for each file of which the page knows something that nothing else
// says: the table that one it made came from, and who was given which line of a list, or that
// the person chose one somewhere else.
const NOTED = '.files.jsonl';

const namesIn = (dir) => { try { return filesIn(dir); } catch { return []; } };   // it may be gone by now
const statOf = (file) => { try { return fs.statSync(file); } catch { return null; } };
const isTable = (file) => /\.(csv|tsv)$/i.test(file);
const isText = (file) => /\.(md|txt)$/i.test(file);
// (To read a folder such as Desktop, the Terminal needs to be allowed to.)
const NOT_ALLOWED = ['EPERM', 'EACCES'];
const whyNot = (err) => (NOT_ALLOWED.includes(err.code) ? 'this Mac does not let the Terminal read it there. Import it as a list instead: the page is given what is in it' : err.message);

function createListing(runsDir) {
  // What was read of a folder counts until one of the files it was read from has changed:
  // the page asks for all of this every second, and the log of a long run is megabytes.
  // (The stamp is from before the reading: what changes meanwhile is read the next time.)
  const lists = createLists(runsDir);
  const known = new Map();   // name → { files, stamp, entry }
  function entryOf(name, files, read) {
    const last = known.get(name);
    const stamp = (last?.files || files).map(statOf).map(stat => stat && `${stat.mtimeMs}:${stat.size}`).join();
    if (last?.stamp !== stamp) known.set(name, { files, stamp, ...read(last?.entry) });
    return known.get(name).entry;
  }

  // How the rows of a job went, by its own table: that is there when the one it goes through is gone.
  function wentIn(dir) {
    try { return openTable(path.join(dir, 'table.csv'), runsDir).rows.map(({ went }) => went).filter(Boolean); } catch { return []; }
  }

  // A job as the page of its table shows it: how it stands, what waits for a person, what has
  // changed, and (form) what to fill in to change it. One that is through does not need the table
  // it came from any more: `gone` says that it cannot be run again, since that one is gone, or not what
  // it was. Of one that cannot go on, `left` says how many rows are.
  function jobEntry(name) {
    const dir = path.join(runsDir, name);
    const own = [path.join(dir, JOB_FILE), path.join(dir, 'rows.jsonl')];
    return entryOf(`${name}/${JOB_FILE}`, own, () => {
      const job = readJob(dir);
      const { settings, rows, proof, due, changes, others, moved } = job;
      const { each = '' } = settings;
      const went = each && job.error && !others ? wentIn(dir) : [];
      const left = went.filter(({ status }) => !['done', 'skipped'].includes(status)).length;
      const gone = !settings.every && went.length > 0 && !left;
      const error = gone ? null : job.error;
      const numbers = (which) => rows.filter(which).map(({ row }) => row);
      const shown = (some) => some.slice(0, ROWS_SHOWN).map(({ filled, ...row }) => ({ ...row, folder: row.folder && path.join(name, row.folder) }));
      const check = rows.filter(({ status }) => status === 'check');
      const ran = numbers(({ status }) => ['done', 'not done', 'check'].includes(status));
      const before = numbers(row => row.before);
      const skipped = Object.groupBy(rows.filter(({ status }) => status === 'skipped'), ({ summary }) => summary.replace(/ (row|record) \d+$/, ' another $1'));
      return {
        files: [...own, dir, ...(each ? [isJob(each) ? path.join(each, 'table.csv') : path.dirname(each) === path.join(runsDir, FOLDER) ? path.join(each, 'list.jsonl') : each] : [])],
        entry: {
          name, goal: settings.goal || '', error, others, moved, gone, due, left, stands: went.length ? tally({ settings, rows: went }) : error ? '' : tally(job),
          // The rows that have had a run, whether any was done, the first of them, and those that were done
          // with the goal, or with texts, that have changed since. Unless one of them sent or changed
          // something, they can all be done again.
          tried: ran.length, worked: rows.some(({ status }) => status === 'done'), ran: rowRanges(ran), first: rowRanges(ran.slice(0, ROWS_TRIED)),
          before: before.length, earlier: rowRanges(before), harmless: rows.length > 0 && !rows.some(({ acted }) => acted),
          skipped: Object.entries(skipped).map(([why, some]) => ({ why, n: some.length, rows: rowRanges(some.map(({ row }) => row)) })),
          proof: proof && { ...proof, others: proof.others.length, some: shown(proof.others) },
          // Without a table there is one run at a time, which is the thing to look at.
          filled: each ? {} : rows[0]?.filled || {}, last: !each && rows[0]?.folder ? path.join(name, rows[0].folder) : null,
          toCheck: check.length, check: shown(check), changes: changes.slice(-ROWS_SHOWN).reverse(), saved: namesIn(dir).filter(isTable),
          form: named(formOf(settings, KEPT)),
        },
      };
    });
  }

  // (A folder's own time changes when a file comes or goes.)
  function runEntry({ name, log }) {
    const dir = path.join(runsDir, name);
    return entryOf(name, [path.join(dir, LOG_NAME), dir], (before) => {
      const read = log && readRun(dir);
      if (!read) return { entry: { ...(before || { name, goal: '' }), saved: namesIn(dir) } };   // no log there (yet, or any more)
      const { summary, finishLine, told, filled, tokens, files, saved, ...rest } = read;
      return { entry: { name, ...rest, collected: saved, ended: new Date(log.mtimeMs).toISOString(), files: files.length, saved: files } };
    });
  }

  // What there is to say of a file: when it last changed, and how much is in it.
  const factsOf = (file) => entryOf(file, [file], () => {
    const { mtimeMs: at = 0, size = 0 } = statOf(file) || {};
    const facts = { at, size };
    try {
      if (!at || size > READ_WHOLE) return { entry: { ...facts, ...(at && isTable(file) && { big: true }) } };
      if (isTable(file)) { const { columns, rows } = openTable(file, runsDir); return { entry: { ...facts, rows: rows.length, columns } }; }
      if (!isText(file)) return { entry: facts };
      const text = fs.readFileSync(file, 'utf8');
      return { entry: { ...facts, lines: text.split('\n').filter(line => line.trim()).length, words: text.match(/\S+/g)?.length ?? 0 } };
    } catch (err) {
      // (That it may not be read can change, and nothing about the file tells: it is tried again the next time.)
      const kept = NOT_ALLOWED.includes(err.code) ? { stamp: null } : {};
      return { ...kept, entry: { ...facts, error: whyNot(err), ...(err.wrong && { wrong: err.wrong.length, good: err.good }) } };
    }
  });

  // The files of a run: its tables and texts, each by itself, and the pictures and downloads
  // together. (Those stand `aside` when there is something to read as well.)
  function filesOf({ name, saved }) {
    const own = saved.filter(file => isTable(file) || isText(file)).slice(0, FILES_LISTED);
    const others = saved.filter(file => !own.includes(file));
    const types = [...new Set(others.map(file => path.extname(file).slice(1).toLowerCase()))].filter(Boolean).slice(0, 4).join(', ');
    return [
      ...own.map(file => ({ id: `${name}/${file}`, run: name })),
      ...(others.length ? [{ id: `${name}/${others.length > 1 ? '' : others[0]}`, run: name, aside: own.length > 0, ...(others.length > 1 && { count: others.length, first: others[0], types }) }] : []),
    ];
  }

  // What is noted: { files, lists, given }, the first by the id of each file, the second [id of a list,
  // field] for each field that was given lines of a list, and the third [who, line] for all of those lines.
  const noted = () => entryOf(NOTED, [path.join(runsDir, NOTED)], () => {
    let text = '';
    try { text = fs.readFileSync(path.join(runsDir, NOTED), 'utf8'); } catch { /* nothing yet */ }
    const notes = text.split('\n').flatMap((line) => { try { return [JSON.parse(line)]; } catch { return []; /* empty, or cut off */ } });
    return { entry: { files: Object.fromEntries(notes.filter(({ file }) => file).map(({ file, given, ...about }) => [file, about])), lists: notes.filter(({ list }) => list).map(({ list, column }) => [list, column]), given: notes.flatMap(({ given = [] }) => given) } };
  });

  function list() {
    const known = noted().files;
    let there = [];
    try { there = fs.readdirSync(runsDir, { withFileTypes: true }).filter(e => !e.name.startsWith('.')); } catch { /* none yet */ }
    const all = there.filter(e => e.isDirectory()).map(({ name }) => ({ name, log: statOf(path.join(runsDir, name, LOG_NAME)) }));
    const jobs = all.filter(({ name, log }) => !log && isJob(path.join(runsDir, name))).map(({ name }) => jobEntry(name)).sort((a, b) => a.name.localeCompare(b.name));
    // By when each was last worked in; a folder with no log (yet), by its name.
    const runs = all.filter(({ name }) => !jobs.some(job => job.name === name)).sort((a, b) => (b.log?.mtimeMs ?? 0) - (a.log?.mtimeMs ?? 0) || a.name.localeCompare(b.name)).slice(0, RUNS_LISTED).map(runEntry);
    const files = [
      ...there.filter(e => e.isFile()).map(({ name }) => ({ id: name, ...known[name] })),
      ...jobs.flatMap(({ name, saved }) => [...new Set(['table.csv', ...saved])].map(file => ({ id: `${name}/${file}`, job: name }))),
      ...runs.flatMap(filesOf),
    ];
    // And those that a person chose, or that a job goes through, wherever they are.
    const listed = new Set(files.map(({ id }) => id));
    for (const id of new Set([...Object.keys(known), ...jobs.map(({ form }) => form.each)])) if (id?.includes('/') && !listed.has(id)) files.push({ id, ...(!path.isAbsolute(id) && { run: path.dirname(id) }) });
    const facts = (file) => ({ ...factsOf(path.resolve(runsDir, file.id)), ...file });
    // (A job whose table is not there, since someone threw it away, is as old as its settings.)
    const own = (file) => (file.at || file.id !== `${file.job}/table.csv` ? file : { ...file, at: statOf(path.join(runsDir, file.job, JOB_FILE))?.mtimeMs });
    const worth = ({ id, at, rows }) => at && !(rows === 0 && id.endsWith('/changes.csv'));
    const without = ({ saved, ...entry }) => entry;
    const shown = files.map(facts).map(own).filter(worth).sort((a, b) => b.at - a.at);
    return { jobs: jobs.map(without), runs: runs.map(without), files: shown, lists: allLists(shown) };
  }

  // The lists, and the tables that could be one: { id or file, name, count, fields, at, … }. The count is of complete
  // records. When something is required, that is said as well, and how many are incomplete.
  function allLists(files) {
    const were = lists.sources();
    return [
      ...lists.all().map(({ id, name, fields, required, records, lacks, at, source }) => ({ id, name, fields, count: records.size - lacks.size, at, ...(required.length && { required, incomplete: lacks.size }), ...(source && { from: source }) })),
      ...files.filter(({ id, job, columns, wrong, big }) => !job && !were.has(id) && (columns || wrong || big)).map(({ id, run, columns = [], rows, good, at }) => ({ file: id, name: path.parse(id).name, fields: columns, count: rows ?? good ?? null, run, at })),
    ].sort((a, b) => b.at - a.at);
  }

  // The id of a file or a list, and a file by its id, when it is on the list. (Not one that is not there: a name.)
  function idOf(file) {
    const id = path.relative(runsDir, file);
    return path.dirname(id) === FOLDER ? path.basename(id) : id.startsWith('..') ? file : id;
  }
  // The options of a form, with what they name by its id.
  const named = (form) => ({ ...form, each: form.each && path.isAbsolute(form.each) ? idOf(form.each) : form.each, into: lists.find(form.into)?.id ?? form.into });
  const place = (id) => (list().files.some(file => file.id === id) ? path.resolve(runsDir, id) : null);

  // What is in it: the first `most` rows of a table and those numbered in `also`, or a text.
  // Of a table that a job fills in, what it has added (`added`) and how each row went stand
  // apart from what was given.
  function inside(id, most = ROWS_GIVEN, also = []) {
    const file = place(id);
    if (!file) throw new Error('that file is no longer there');
    const size = statOf(file)?.size ?? 0;
    const text = () => ({ text: partOf(file, 0, Math.min(size, TEXT_GIVEN)), cut: size > TEXT_GIVEN });
    const cell = (value) => (value.length > CELL_GIVEN ? `${value.slice(0, CELL_GIVEN)}…` : value);
    if (isText(file)) return text();
    if (!size || size > READ_WHOLE || !isTable(file)) return {};
    try {
      const { columns, rows, news, mended } = openTable(file, runsDir);
      const { column } = noted().files[id] || {};
      const met = new Set();
      const again = rows.filter(({ values }) => met.size === met.add(whoseIs(values, columns)).size).map(({ n }) => n);   // somebody who was there
      return {
        columns, mended, again, empty: columns.map(column => rows.filter(({ values }) => !values[column].trim()).length), count: rows.length,
        added: columns.filter(name => (column ? name === column : news.some(text => squash(text) === squash(name)))),
        rows: rows.filter(({ n }, i) => i < most || also.includes(n)).map(({ n, values, went }) => ({ n, cells: columns.map(column => cell(values[column])), ...(went && { went }) })),
      };
    } catch (err) { return { error: whyNot(err), wrong: err.wrong?.slice(0, ROWS_GIVEN), ...(!NOT_ALLOWED.includes(err.code) && text()) }; }
  }

  // A folder named by the page, when it is there: one in the runs folder, or the run of a job inside the job's.
  function folder(name) {
    const parts = String(name ?? '').split('/');
    if (parts.length > 1 && !(parts.length === 3 && parts[1] === 'runs' && isJob(path.join(runsDir, parts[0])))) return null;
    if (parts.some(part => !part || safeName(part, '') !== part)) return null;
    const dir = path.join(runsDir, ...parts);
    return statOf(dir)?.isDirectory() ? dir : null;
  }

  // One earlier run: what its log says of it, its files, and the end of its log.
  function earlier(name) {
    const dir = folder(name);
    if (!dir) throw new Error('that earlier run is no longer there');
    const file = path.join(dir, LOG_NAME);
    const log = statOf(file);
    const { files, ...read } = readRun(dir) || { goal: '', files: [] };
    const from = Math.max(0, (log?.size ?? 0) - LOG_SHOWN);
    return {
      name, dir, ...read, ended: log && new Date(log.mtimeMs).toISOString(),
      files: files.slice(0, FILES_NAMED).map(file => ({ name: file, size: statOf(path.join(dir, file))?.size ?? null })), fileCount: files.length,
      log: log ? partOf(file, from, log.size - from) : '', logCut: from > 0,
    };
  }

  return { lists, list, idOf, named, place, noted, inside, folder, earlier };
}

module.exports = { createListing, NOTED };
