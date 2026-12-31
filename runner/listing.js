'use strict';

// What the runs folder holds, for the start page (./ui.js) to show: the files, with what
// there is to say of each, the jobs, with how each stands (./job.js), and the earlier runs,
// with what the log of each says of it (./log.js). It only reads.
//
// A file is known by its id: where it is in the runs folder ("Find 40 kettles/kettles.csv"),
// or its whole path when it is somewhere else (a table of the person's own). Only what is on
// the list can be looked into. The table of a job is on it for as long as the job is.

const fs = require('fs');
const path = require('path');
const { JOB_FILE, LOG_NAME, filesIn, isJob, partOf } = require('./files');
const { openTable, readJob, rowRanges, tally } = require('./job');
const { readRun } = require('./log');
const { KEPT, formOf } = require('./options');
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
// says: the table that one it made came from, or that the person chose one somewhere else.
const NOTED = '.files.jsonl';

const namesIn = (dir) => { try { return filesIn(dir); } catch { return []; } };   // it may be gone by now
const statOf = (file) => { try { return fs.statSync(file); } catch { return null; } };
const isTable = (file) => /\.(csv|tsv)$/i.test(file);
const isText = (file) => /\.(md|txt)$/i.test(file);
// (To read a folder such as Desktop, the Terminal needs to be allowed to.)
const whyNot = (err) => (['EPERM', 'EACCES'].includes(err.code) ? 'this Mac does not let the Terminal read it there. Choose it again with "Use a table", or put a copy in another folder' : err.message);

function createListing(runsDir) {
  // What was read of a folder counts until one of the files it was read from has changed:
  // the page asks for all of this every second, and the log of a long run is megabytes.
  // (The stamp is from before the reading: what changes meanwhile is read the next time.)
  const known = new Map();   // name → { files, stamp, entry }
  function entryOf(name, files, read) {
    const last = known.get(name);
    const stamp = (last?.files || files).map(statOf).map(stat => stat && `${stat.mtimeMs}:${stat.size}`).join();
    if (last?.stamp !== stamp) known.set(name, { files, stamp, ...read(last?.entry) });
    return known.get(name).entry;
  }

  // A job as its card shows it: how it stands, what waits for a person, what has
  // changed, and (form) what to fill in to change it.
  function jobEntry(name) {
    const dir = path.join(runsDir, name);
    const own = [path.join(dir, JOB_FILE), path.join(dir, 'rows.jsonl')];
    return entryOf(name, own, () => {
      const job = readJob(dir);
      const { settings, rows, proof, due, changes, error } = job;
      const { each = '' } = settings;
      const inside = path.relative(runsDir, each);
      const numbers = (which) => rows.filter(which).map(({ row }) => row);
      const shown = (some) => some.slice(0, ROWS_SHOWN).map(({ filled, ...row }) => ({ ...row, folder: row.folder && path.join(name, row.folder) }));
      const check = rows.filter(({ status }) => status === 'check');
      const ran = numbers(({ status }) => ['done', 'not done', 'check'].includes(status));
      const before = numbers(row => row.before && row.status === 'done');
      return {
        files: [...own, dir, ...(each ? [isJob(each) ? path.join(each, 'table.csv') : each] : [])],
        entry: {
          name, goal: settings.goal || '', error, due, stands: error ? '' : tally(job),
          // The rows that have had a run, the first of them, and those that were done with the goal as it
          // was before. Unless one of them sent or changed something, they can all be done again.
          tried: ran.length, ran: rowRanges(ran), first: rowRanges(ran.slice(0, ROWS_TRIED)), before: before.length, earlier: rowRanges(before), harmless: !error && !rows.some(({ acted }) => acted),
          proof: proof && { ...proof, others: proof.others.length, some: shown(proof.others) },
          // Without a table there is one run at a time, which is the thing to look at.
          filled: each ? {} : rows[0]?.filled || {}, last: !each && rows[0]?.folder ? path.join(name, rows[0].folder) : null,
          toCheck: check.length, check: shown(check), changes: changes.slice(-ROWS_SHOWN).reverse(), saved: namesIn(dir).filter(isTable),
          form: { ...formOf(settings, KEPT), each: each && !inside.startsWith('..') ? inside : each },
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
      const { summary, finishLine, filled, tokens, files, ...rest } = read;
      return { entry: { name, ...rest, ended: new Date(log.mtimeMs).toISOString(), files: files.length, saved: files } };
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
    } catch (err) { return { entry: { ...facts, error: whyNot(err), ...(err.wrong && { wrong: err.wrong.length, good: err.good }) } }; }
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

  // What is noted of files: their ids, and what is known of each.
  const noted = () => entryOf(NOTED, [path.join(runsDir, NOTED)], () => {
    let text = '';
    try { text = fs.readFileSync(path.join(runsDir, NOTED), 'utf8'); } catch { /* nothing yet */ }
    return { entry: Object.fromEntries(text.split('\n').flatMap((line) => { try { const { file, ...about } = JSON.parse(line); return [[file, about]]; } catch { return []; } })) };
  });

  function list() {
    const known = noted();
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
      ...[...new Set([...Object.keys(known), ...jobs.map(({ form }) => form.each)].filter(path.isAbsolute))].map(id => ({ id })),
    ];
    const facts = (file) => ({ ...factsOf(path.resolve(runsDir, file.id)), ...file });
    // (A job whose table is not there, since someone threw it away, is as old as its settings.)
    const own = (file) => (file.at || file.id !== `${file.job}/table.csv` ? file : { ...file, at: statOf(path.join(runsDir, file.job, JOB_FILE))?.mtimeMs });
    const worth = ({ id, at, rows }) => at && !(rows === 0 && id.endsWith('/changes.csv'));
    const without = ({ saved, ...entry }) => entry;
    return { jobs: jobs.map(without), runs: runs.map(without), files: files.map(facts).map(own).filter(worth).sort((a, b) => b.at - a.at) };
  }

  // The id of a file, and a file by its id, when it is on the list.
  const idOf = (file) => { const id = path.relative(runsDir, file); return id.startsWith('..') ? file : id; };
  const place = (id) => (list().files.some(file => file.id === id) ? path.resolve(runsDir, id) : null);

  // What is in it: the first `most` rows of a table and those numbered in `also`, or a text.
  // Of a table that a job fills in, what it has added (`added`) and how each row went stand
  // apart from what was given.
  function inside(id, most = ROWS_GIVEN, also = []) {
    const file = place(id);
    if (!file) throw new Error('that file is no longer there');
    const size = statOf(file)?.size ?? 0;
    const text = () => ({ text: partOf(file, 0, Math.min(size, TEXT_GIVEN)), cut: size > TEXT_GIVEN });
    if (isText(file)) return text();
    if (!size || size > READ_WHOLE || !isTable(file)) return {};
    try {
      const { columns, rows, news, mended } = openTable(file, runsDir);
      const { column } = noted()[id] || {};
      return {
        columns, mended, empty: columns.map(column => rows.filter(({ values }) => !values[column].trim()).length), count: rows.length,
        added: columns.filter(name => (column ? name === column : news.includes(name))),
        rows: rows.filter(({ n }, i) => i < most || also.includes(n)).map(({ n, values, went }) => ({ n, cells: columns.map(column => values[column].slice(0, CELL_GIVEN)), ...(went && { went }) })),
      };
    } catch (err) { return { error: whyNot(err), wrong: err.wrong?.slice(0, ROWS_SHOWN), ...(!['EPERM', 'EACCES'].includes(err.code) && text()) }; }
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

  return { list, idOf, place, noted, inside, folder, earlier };
}

module.exports = { createListing, NOTED };
