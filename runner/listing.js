'use strict';

// What the runs folder holds, for the start page (./ui.js) to show: the jobs, with how
// each stands (./job.js), and the earlier runs, with what the log of each says of it
// (./log.js). It only reads.

const fs = require('fs');
const path = require('path');
const { JOB_FILE, LOG_NAME, filesIn, isJob, partOf } = require('./files');
const { readJob, tally } = require('./job');
const { readRun } = require('./log');
const { KEPT, formOf } = require('./options');
const { safeName } = require('../lib/output');

const RUNS_LISTED = 60;           // earlier runs, newest first
const ROWS_SHOWN = 5;             // rows to check, and changes, of one job
const FILES_NAMED = 500;          // files of one run
const LOG_SHOWN = 262144;         // bytes of its log: the end of it

const statOf = (file) => { try { return fs.statSync(file); } catch { return null; } };
const isTable = (file) => /\.csv$/i.test(file);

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
      const shown = (some) => some.slice(0, ROWS_SHOWN).map(({ filled, ...row }) => ({ ...row, folder: row.folder && path.join(name, row.folder) }));
      const check = rows.filter(({ status }) => status === 'check');
      return {
        files: each ? [...own, isJob(each) ? path.join(each, 'table.csv') : each] : own,
        entry: {
          name, goal: settings.goal || '', error, due, tried: rows.some(({ status }) => ['done', 'not done', 'check'].includes(status)), stands: error ? '' : tally(job),
          proof: proof && { ...proof, others: proof.others.length, some: shown(proof.others) },
          // Without a table there is one run at a time, which is the thing to look at.
          filled: each ? {} : rows[0]?.filled || {}, last: !each && rows[0]?.folder ? path.join(name, rows[0].folder) : null,
          toCheck: check.length, check: shown(check), changes: changes.slice(-ROWS_SHOWN).reverse(), tables: filesIn(dir).filter(isTable),
          form: { ...formOf(settings, KEPT), each: each && !inside.startsWith('..') ? inside : each },
        },
      };
    });
  }

  function runEntry({ name, log }) {
    return entryOf(name, [path.join(runsDir, name, LOG_NAME)], (before) => {
      const read = log && readRun(path.join(runsDir, name));
      if (!read) return { entry: before || { name, goal: '' } };   // no log there (yet, or any more)
      const { summary, finishLine, filled, tokens, files, ...rest } = read;
      return { entry: { name, ...rest, ended: new Date(log.mtimeMs).toISOString(), files: files.length, tables: files.filter(isTable) } };
    });
  }

  function list() {
    let there = [];
    try { there = fs.readdirSync(runsDir, { withFileTypes: true }).filter(e => !e.name.startsWith('.')); } catch { /* none yet */ }
    const all = there.filter(e => e.isDirectory()).map(({ name }) => ({ name, log: statOf(path.join(runsDir, name, LOG_NAME)) }));
    const jobs = all.filter(({ name, log }) => !log && isJob(path.join(runsDir, name)));
    // By when each was last worked in; a folder with no log (yet), by its name.
    const runs = all.filter(one => !jobs.includes(one)).sort((a, b) => (b.log?.mtimeMs ?? 0) - (a.log?.mtimeMs ?? 0) || a.name.localeCompare(b.name));
    return {
      jobs: jobs.map(({ name }) => jobEntry(name)).sort((a, b) => a.name.localeCompare(b.name)), runs: runs.slice(0, RUNS_LISTED).map(runEntry),
      tables: there.filter(e => e.isFile() && isTable(e.name)).map(e => e.name),   // those the page has made (see /table/column)
    };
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

  return { list, folder, earlier };
}

module.exports = { createListing, isTable };
