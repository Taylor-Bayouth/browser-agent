'use strict';

// Jobs: one goal, done for each row of a table, once or on a clock.
//
//   const { runJob, watchJob } = require('browser-agent/runner/job');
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
//                a file, the name of a job, or a list (./lists.js). What is filled in
//                for the records of a list goes into the list as well
//   changes.csv  what was filled in differently the next time, a row for each
//                change. It only grows, so a job that takes it acts on each once
//   notes.md     what one run leaves for the next (add_note)
//   runs/        the folder of each row's run
//   rows.jsonl   what has happened to each row, a line at a time. The two tables
//                are written from it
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
//
// Going through the rows once is a pass. In a new one every row is as if it had
// never been run, but for those to check. A person can ask for one (`again`). The
// clock (`every`) begins one by itself only where nothing can go wrong by doing
// it again: when the job only reads, or has no table, so that the goal is one
// thing that is wanted each time. For any other job the clock brings only what is
// new: rows that were added, and rows for which the job before has found
// something else.

const fs = require('fs');
const path = require('path');
const { setTimeout: sleep } = require('timers/promises');
const { run } = require('./index');
const { JOB_FILE, replaceFile, writerOf, unusedPath, expandHome, runsFolder, isJob } = require('./files');
const { FOLDER: LISTS, createLists, fieldIn } = require('./lists');
const { notify } = require('./notify');
const { OPTIONS, KEPT, spanOf } = require('./options');
const { chromeFolder } = require('./profiles');
const { standInsIn, withNames, hasWords } = require('./standins');
const { readTable, writeTable, rowRanges, rowNumbers } = require('./table');
const { localTime, oneLine, sameText, squash } = require('./words');

// The settings of a job, which it keeps. The others are given each time: the key, and
// above all whether to go ahead without asking.
const SETTINGS = ['goal', ...KEPT];
const DEFAULTS = { maxTurns: 100, minutes: 15 };   // for one row of a table
const STATUS = 'run status';                       // the columns a job adds to its table,
const PROOF = 'run proof';                          // (of these one only when it changes things)
const SUMMARY = 'run summary';
const FOLDER = 'run folder';
const OWN = [STATUS, PROOF, SUMMARY, FOLDER];
const ADDED = [STATUS, SUMMARY, FOLDER];           // what tells a table that a job has written: an earlier version had no proof
const CHANGE = ['changed', 'was', 'now', 'when'];  // and those of changes.csv, after the table's own
const GIVE_UP = 5;                                 // rows in a row not done: then it is not the rows
const WORDS = { done: 'done', check: 'to check', 'not done': 'not done', skipped: 'skipped', waiting: 'waiting for the table before', '': 'left' };
const YES_TO_ALL = /^\W*yes to all\b/i;
const STOPPED = 'stopped by the user';
const LOOK_MS = 1000;                              // how often a wait looks at the clock: a Mac that slept is late

// One process at a time works on a job: two would both take the next row.
function takeJob(dir) {
  const file = path.join(dir, 'running');
  try { fs.writeFileSync(file, `${process.pid}`, { flag: 'wx' }); } catch (err) {
    if (err.code !== 'EEXIST') throw err;
    const pid = writerOf(file);
    if (pid) throw new Error(`this job is running already (process ${pid}). If it is not, delete ${file}`);
    fs.writeFileSync(file, `${process.pid}`);   // left by a program that was cut off
  }
  return () => fs.rmSync(file, { force: true });
}

// The record: a line for each thing that happened to a row, the newest counting,
// and one for each pass that began. Every line begins with its line break, so that
// one cut off by a crash does not run into the next. `called` says what a column that it
// names is called now.
function openRecord(file, called = (name) => name) {
  const inNames = (texts) => texts && Object.fromEntries(Object.entries(texts).map(([name, text]) => [CHANGE.includes(name) ? name : called(name), text]));
  const record = {
    began: null,           // when the pass that is going began
    rows: new Map(),       // number → what the record says of the row in this pass (or before, if it is to be checked)
    filled: new Map(),     // number → of each column that was filled in, the last time it was, in whichever pass
    tried: new Map(),      // number → when it was last run
    changes: [],           // { row: its number, values: the row of changes.csv }
    keep(entry) {
      const line = { at: new Date().toISOString(), ...entry };
      fs.appendFileSync(file, `\n${JSON.stringify(line)}`, { mode: 0o600, flush: true });
      take(line);
    },
  };
  const take = (line) => {
    if (line.goal) for (const entry of record.rows.values()) entry.before = true;   // it has another goal from here on
    if (line.pass) for (const [n, entry] of record.rows) if (entry.status !== 'check') record.rows.delete(n);
    if (line.pass || !record.began) record.began = Date.parse(line.at);
    if (!line.row) return;
    // Without a status it is of a run that had begun to change something, and
    // that has not come back to say how it ended.
    const entry = { status: 'check', summary: 'the program was cut off while it worked on this row', ...line, given: inNames(line.given), filled: inNames(line.filled) };
    record.rows.set(line.row, entry);
    record.tried.set(line.row, Date.parse(line.at));
    if (entry.status === 'done') record.filled.set(line.row, { ...record.filled.get(line.row), ...Object.fromEntries(Object.keys(entry.filled || {}).map(column => [column, entry])) });
    record.changes.push(...(line.changes || []).map(values => ({ row: line.row, values: { ...inNames(values), changed: called(values.changed) } })));
  };
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  for (const line of text.split('\n')) {
    try { take(JSON.parse(line)); } catch { /* empty, or cut off */ }
  }
  return record;
}

function settingsOf(dir) {
  const file = path.join(dir, JOB_FILE);
  try { return isJob(dir) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}; } catch (err) { throw new Error(`${file} cannot be read: ${err.message}`); }
}
// Of the options of a call, those the job keeps, and those that only pass through it.
const kept = (options) => Object.fromEntries(SETTINGS.filter(name => options[name] !== undefined).map(name => [name, options[name]]));
// What the runs of a job are asked for.
const asked = ({ goal, fill = [] }) => JSON.stringify([goal, fill]);
const passing = (options) => Object.fromEntries(Object.entries(options).filter(([name]) => !SETTINGS.includes(name)));

// The table a job goes through: a CSV file, or the name or folder of another job,
// whose table it is then. Of a table that a job has written, the rows it has done
// are ready: that is how one job hands on to the next. `news` are the columns the
// job before fills in, which are the ones that can change without the table being
// another, and `went` says of a row how that job's run of it went. In a table of
// changes no row repeats another: a price can go back to what it was.
//
// Or it is a list (`list` is its id), by its id, its folder or its name. Its records keep their numbers
// whatever is done to the others, so nothing in it can have moved, and one whose text was put right is the
// same one still. `typed` are the fields of a record that a person has typed, and `lacks` those that it is to have
// and has nothing for, when it is incomplete. `columnOf` is the column that goes by a name: in a list, and in what a job
// has made of one, a field that got another name is the same one still.
function openTable(each, runsDir) {
  if (!each) return { columns: [], separator: ',', rows: [{ n: 2, values: {}, ready: true }], news: [], columnOf: () => undefined };   // no table: one row, with nothing in it
  const places = [path.resolve(expandHome(each)), path.resolve(runsDir, each)];
  const job = places.map(place => (path.basename(place) === 'table.csv' ? path.dirname(place) : place)).find(isJob);
  const named = createLists(runsDir).find(each);
  const byId = named?.id === path.basename(each);   // (an id is of nothing else, whatever lies where the program was started)
  const file = job ? path.join(job, 'table.csv') : byId ? null : places.find(place => fs.statSync(place, { throwIfNoEntry: false })?.isFile());
  const list = !file && named;
  if (list) {
    const { dir, id, name, fields, records, lacks } = list;
    const values = ({ n, values }) => Object.fromEntries(fields.map(field => [field, lacks.get(n)?.includes(field) ? '' : values[field] ?? '']));   // (one can say that there is none)
    return { file: null, each: dir, list: id, name, separator: ',', mended: [], columns: fields, rows: [...records.values()].map(record => ({ n: record.n, values: values(record), ready: true, typed: record.hand, lacks: lacks.get(record.n) })), news: fields, columnOf: (name) => fieldIn(list, name) };
  }
  if (!file && createLists(runsDir).isGone(each)) throw new Error('the list it goes through was taken away');
  if (!file || !fs.existsSync(file)) throw new Error(job ? `the job ${path.basename(job)} has no table yet: run it first` : `there is no list, table or job named ${each}`);
  const { columns, separator, rows, mended } = readTable(file);
  const written = ADDED.every(column => columns.includes(column));
  const { fill: news = [], each: before = '' } = settingsOf(path.dirname(file));
  const origin = path.basename(path.dirname(before)) === LISTS && createLists(runsDir).find(before);
  const first = path.basename(path.dirname(before)) === LISTS ? 1 : 0;   // (records are counted from 1, and the rows of a file from 2)
  // (One that had every text the job fills in already was skipped, and is as good as done.)
  const isReady = ({ values }) => !written || values[STATUS] === 'done' || (values[STATUS] === 'skipped' && news.length > 0 && news.every(name => values[columns.find(column => squash(column) === squash(name))]?.trim()));
  return {
    file, each: job || file, separator, mended,
    columns: columns.filter(column => !written || !OWN.includes(column)),
    rows: rows.map(row => ({
      ...row, n: row.n - first, ready: isReady(row),
      went: written ? { status: row.values[STATUS], proof: row.values[PROOF] || '', summary: row.values[SUMMARY], folder: row.values[FOLDER] } : undefined,
    })),
    news,
    ofChanges: CHANGE.every(column => columns.includes(column)),
    columnOf: (name) => columns.find(column => squash(column) === squash(name)) ?? (origin ? fieldIn(origin, name) : undefined),
  };
}

// Whether a record is incomplete, and nothing that it lacks is filled in: then there is nothing to do for it yet.
const isIncomplete = ({ lacks }, fill) => Boolean(lacks) && !lacks.some(field => fill.some(name => squash(name) === squash(field)));

// The columns a job names, as its table spells them, or as they were when they were filled in
// `before`: those in its goal, whose texts a row needs, and those a row's run fills in.
function columnsNamed({ goal, proof, fill: asked = [] }, columns, before) {
  const columnOf = (text, some = columns) => some.find(column => squash(column) === squash(text));
  const needed = [...new Set([...standInsIn(goal), ...standInsIn(proof)].map((text) => {
    const column = columnOf(text);
    if (!column) throw new Error(`the goal names {{${text}}}, and ${columns.length ? `the table has no such column: it has ${columns.join(', ')}` : 'there is no table'}`);
    return column;
  }))];
  if (needed.length && !hasWords(goal)) throw new Error(`the goal only names columns. Say what to do with them, such as: Look up {{${needed[0]}}}`);
  const fill = asked.map(text => columnOf(text) || columnOf(text, before) || text);
  const clash = fill.find(column => needed.includes(column));
  if (clash) throw new Error(`${clash} cannot be both given to the run and filled in by it: fill in a column of another name`);
  const taken = OWN.find(column => columnOf(column) || fill.some(text => squash(text) === column));
  if (taken) throw new Error(`the job writes a column named ${taken} itself: rename the one in the table`);
  return { needed, fill };
}

// The tables a job writes are its own, and read-only, so that a spreadsheet asks for
// another name when changes are saved. One that is not is someone's work.
function writeOwn(dir, name, table, log) {
  const file = path.join(dir, `${name}.csv`);
  if (fs.statSync(file, { throwIfNoEntry: false })?.mode & 0o200) {
    const theirs = unusedPath(path.join(dir, `${name}, as you changed it`), '.csv');
    fs.renameSync(file, theirs);
    log(`${name}.csv was changed by hand. That version is kept as ${theirs}`);
  }
  writeTable(file, table, 0o444);
}

// A job as it stands: its settings, with what this call gives in place of what
// was kept, its table, and how each row is. Opening it only reads.
function openJob(dir, opts = {}) {
  const before = settingsOf(dir);
  const given = kept({ ...before, ...kept(opts) });
  for (const name of Object.keys(given)) if (!String(given[name])) delete given[name];   // given as nothing, to take it out
  if (!given.goal?.trim()) throw new Error(`the job ${path.basename(dir)} needs a goal`);
  if (spanOf(given.every) === undefined) throw new Error(`every must ${OPTIONS.every.must}`);
  const { file, each, list, name: called = path.basename(each ?? ''), columns, separator, rows, news, ofChanges, columnOf } = openTable(given.each, path.dirname(dir));
  if (file && path.dirname(file) === dir) throw new Error('a job cannot take its rows from itself');
  // (What was asked, and what is on record, can have names in it that fields had until they got others.)
  const inNames = ({ goal, proof, fill, ...others }) => kept({ ...others, goal: goal && withNames(goal, columnOf), proof: proof && withNames(proof, columnOf), fill: fill?.map(name => columnOf(name) ?? name) });
  const [had, settings] = [inNames(before), inNames(given)];
  settings.each = each;
  const record = openRecord(path.join(dir, 'rows.jsonl'), (name) => columnOf(name) ?? name);
  const { needed, fill } = columnsNamed(settings, columns, [...record.filled.values()].flatMap(Object.keys));
  // What this job has filled in stands in the list, and is no text that was there already.
  if (list) for (const row of rows) for (const [column, last] of Object.entries(record.filled.get(row.n) || {})) {
    if (fill.includes(column) && !row.typed.has(column) && row.values[column] && sameText(row.values[column], last.filled[column])) row.values[column] = '';
  }
  // What the run of a row is told: all of it, but for what it is to fill in.
  const pick = (names) => (row) => Object.fromEntries(names.map(column => [column, row.values[column]]));
  const told = columns.filter(column => !fill.includes(column));
  const toldOf = pick(told);
  // What a row goes by, in the record and among the others: the texts that the goal names, or all of
  // them when it names none. Whoever two rows have the address of is one person, whatever else they say.
  const textsOf = pick(needed.length ? needed : columns);

  // Another table can be the one it had under another name, or with more in it. Then some row that was
  // run stands in it as it did. Beside the rows of any other, what was done would be somebody else's.
  const isSame = ({ n, values }) => record.rows.has(n) && Object.entries(record.rows.get(n).given || {}).every(([column, text]) => column in values && sameText(values[column], text));
  if (had.each && each && had.each !== each && record.rows.size && !rows.some(isSame)) throw new Error(`${path.basename(dir)} has gone through ${createLists(path.dirname(dir)).find(had.each)?.name ?? path.basename(had.each)}, and none of the rows it has done stand in ${called} as they did. For another list, start a new goal`);

  const answered = [...opts.retry || [], ...opts.done || []];       // the rows a person has named,
  const named = (opts.retry || opts.done) && new Set(opts.retry);   // and then only those are run
  for (const n of answered) if (!rows.some(row => row.n === n)) throw new Error(list ? `there is no record ${n} in ${called}` : `there is no row ${n} in the table`);

  // Why a row is not run, if it is not: { status, summary }, or null.
  const noun = list ? 'record' : 'row';
  const keyOf = (row) => JSON.stringify([textsOf(row), ofChanges && row.n]);
  // (Of one that says something else beside those texts, it is said which they are: a person may want it done as well.)
  const rowAt = new Map(rows.map(row => [row.n, row]));
  const sameAs = (row, n) => {
    const other = rowAt.get(n);
    const isAll = !other || told.every(column => sameText(row.values[column], other.values[column]));
    return isAll ? `the same as ${noun} ${n}` : `the same ${needed.join(' and ')} as ${noun} ${n}`;
  };
  const firstWith = new Map(rows.filter(row => !isIncomplete(row, fill)).reverse().map(row => [keyOf(row), row.n]));
  // (One that was done comes before the others, also when it is not there any more: a row above it may have been taken out.)
  if (!opts.again) for (const [n, { status, given }] of record.rows) if (['done', 'check'].includes(status)) firstWith.set(JSON.stringify([given, ofChanges && n]), n);
  const passedOver = (row) => {
    const empty = needed.find(column => !row.values[column].trim());
    const same = firstWith.get(keyOf(row));
    if (!row.ready && row.went.status === 'skipped') return { status: 'skipped', summary: `it was skipped in ${path.basename(each)}` };
    if (!row.ready) return { status: 'waiting', summary: `row ${row.n} is not done yet in ${path.basename(each)}` };
    if (isIncomplete(row, fill)) return { status: 'skipped', summary: `it is incomplete: ${row.lacks.join(' and ')} ${row.lacks.length > 1 ? 'are' : 'is'} missing` };
    if (empty) return { status: 'skipped', summary: `${empty} is empty` };
    if (fill.length && fill.every(column => row.values[column]?.trim())) return { status: 'skipped', summary: `${fill.join(', ')} ${fill.length > 1 ? 'are' : 'is'} there already` };
    if (same !== row.n && !settings.readOnly && !named?.has(row.n)) return { status: 'skipped', summary: sameAs(row, same) };
    return null;
  };

  // The texts of a row that are not what they were when it was run. Those that the job before
  // fills in may change: that is news.
  const changedIn = (row, entry) => Object.keys(entry?.given || {}).filter(column => column in row.values && !sameText(row.values[column], entry.given[column]));
  const isNews = (column) => news.some(text => squash(text) === squash(column));

  // What was done for a row stands under its number, so it has to be the same row still. Where
  // what a row had stands in some row now, the rows were moved: what was done would stand beside
  // others, or be done for them once more. Where it does not, a text was put right. Then a person
  // says what is to become of it: what was written for it may have been read and found good. (On a
  // clock nobody is there to be asked. A row whose run took no step that can change something is run
  // again there, and a job that only looks reads what is there each time.)
  const isHarmless = (entry) => settings.readOnly || entry?.touched === false;
  const isRun = (entry) => entry?.status === 'check' || (entry?.status === 'done' && !opts.again);
  const isNew = (row, entry) => changedIn(row, entry).some(column => !isNews(column) || row.typed?.has(column));
  const isOther = (row, entry = record.rows.get(row.n)) => isRun(entry) && isNew(row, entry);
  const looks = settings.readOnly && spanOf(settings.every);
  const others = looks || list ? [] : rows.filter(row => !answered.includes(row.n) && isOther(row));
  // (And those past the end: where a row was taken out, the last one has another number.)
  const past = looks || list ? [] : [...record.rows].filter(([n, entry]) => isRun(entry) && !rows.some(row => row.n === n)).map(([n]) => ({ n, values: {} }));
  if (others.length || past.length) {
    // A row that is what it was when it was run is no place where another has moved to: two can share an address.
    const places = rows.filter(row => !['done', 'check'].includes(record.rows.get(row.n)?.status) || isNew(row, record.rows.get(row.n)));
    const textsIn = (values, names) => JSON.stringify(names.map(name => squash(values[name])));
    const now = new Map();   // names of columns → what those rows have there
    const isThere = ({ given }) => {
      const names = Object.keys(given).filter(name => !isNews(name));   // (what the job before writes can be new for all of them)
      if (!now.has(names.join())) now.set(names.join(), new Set(places.map(({ values }) => textsIn(values, names))));
      return names.length > 0 && now.get(names.join()).has(textsIn(given, names));
    };
    const all = [...others, ...past];
    const moved = all.some(row => isThere(record.rows.get(row.n)));
    const open = spanOf(settings.every) ? others.filter(row => !isHarmless(record.rows.get(row.n))) : others;
    const [row] = moved ? all : named ? [] : open;   // (one can be settled while another is still open)
    if (row) {
      const { given } = record.rows.get(row.n);
      const column = Object.keys(given).find(text => !isNews(text) && !sameText(row.values[text], given[text]));
      throw Object.assign(new Error(`row ${row.n} is not what it was when it was run: ${column} was ${JSON.stringify(given[column])} and is ${JSON.stringify(row.values[column]) ?? 'gone'}. ` +
        (moved ? 'What was done goes by the numbers of the rows, and they have moved: put them back as they were, and add new ones at the end' : 'Leave it as done, or run it again as it is now')),
      { others: moved ? null : rowRanges(open.map(({ n }) => n)), moved });
    }
  }

  // What the record says of a row, while it holds: a row that was done is due again when its texts
  // have changed, if that does no harm, or on a clock, which is there to keep up with the job
  // before. Anywhere else it has been done, and stays so. One to check waits for a person all the same.
  // (In a list a person may put a text right at any time. Nothing is sent once more for that.)
  const entryOf = (row) => {
    const entry = record.rows.get(row.n);
    const mayAgain = list ? isHarmless(entry) || (spanOf(settings.every) && !isNew(row, entry)) : spanOf(settings.every) || (isHarmless(entry) && !isOther(row));
    return entry?.status === 'done' && mayAgain && changedIn(row, entry).length ? undefined : entry;
  };
  const isDue = (row) => !passedOver(row) && (named ? named.has(row.n) : !entryOf(row) || (entryOf(row).status === 'not done' && !opts.byClock));

  // A row with the texts it was done with, which may be others by now: those are what was sent.
  const asDone = (row) => {
    const entry = entryOf(row);
    return ['done', 'check'].includes(entry?.status) && changedIn(row, entry).length ? { ...row, values: { ...row.values, ...entry.given } } : row;
  };

  // What was filled in for a row, each column when it last was, as long as it is the same row. It
  // stays in the table until it is read anew, and what is read anew is held against it.
  const lastFilled = (row) => Object.fromEntries(Object.entries(record.filled.get(row.n) || {})
    .filter(([, last]) => !changedIn(row, last).length).map(([column, { filled }]) => [column, filled[column]]));
  const changes = (row, filled) => {
    const before = lastFilled(row);
    return Object.keys(filled).filter(column => column in before && !sameText(before[column], filled[column]))
      .map(column => ({ row: row.n, column, was: before[column], now: filled[column] }));
  };
  // (A row goes by its first text, as it does for whoever looks at the table.)
  const label = (row) => {
    const text = oneLine(row.values[columns.find(column => row.values[column]?.trim())]).slice(0, 40);
    return each ? `${noun} ${row.n}${text && ` (${text})`}` : path.basename(dir);
  };
  const standing = (row) => {
    const entry = entryOf(row);
    const { status = '', summary = '', folder = '', proof = null } = entry || passedOver(row) || {};
    // (Of one that a person found to be done nothing is known of what its run did.)
    const acted = status === 'check' || (status === 'done' && entry.proof !== null);
    const then = asDone(row);
    const before = status === 'done' && (Boolean(entry.before) || then !== row);
    return { row: row.n, label: label(then), status, summary, folder, proof, filled: { ...lastFilled(then), ...entry?.filled }, acted, before };
  };
  // What the pages said when rows were done: the words that came up for most of them, for
  // how many, and the rows for which it was something else, or nothing. Numbers and a row's
  // own texts make no difference: "Order 1001 placed" and "Order 1002 placed" are the same.
  // Null when no row changed anything. (Nor does a row count that a person found done.)
  const proofs = () => {
    const done = rows.map(row => [row, standing(row)]).filter(([row, { status }]) => status === 'done' && entryOf(row).proof !== undefined);
    const kindsBy = (textsOf) => {
      const kinds = new Map();
      for (const [row, stands] of done) {
        const own = Object.values(textsOf(asDone(row))).map(squash).filter(text => text.length > 1).sort((a, b) => b.length - a.length);
        const kind = own.reduce((words, text) => words.replaceAll(text, '…'), squash(stands.proof)).replace(/\d+/g, '#');
        if (!kinds.has(kind)) kinds.set(kind, []);
        kinds.get(kind).push(stands);
      }
      return [...kinds.values()].sort((a, b) => b.length - a.length);
    };
    // (A page can greet someone by a name that the goal does not. But "new" in some column is no name:
    // the rest of a row counts as its own only where more rows were told the same that way.)
    const [named, whole] = [textsOf, toldOf].map(kindsBy);
    const [most, ...others] = whole[0]?.length > named[0]?.length ? whole : named;
    return [most, ...others].flat().some(row => row?.proof != null) ? { words: most[0].proof || '', rows: most.length, others: others.flat() } : null;
  };

  return {
    dir, file, list, called, settings, fill, rows, record, asksElse: Boolean(had.goal) && asked(had) !== asked(settings), textsOf, toldOf, isOther, passedOver, isDue, changes, label, standing, proofs,
    save(log) {
      const stands = rows.map(row => [row, standing(row)]);
      // (What was filled in for the goal as it was before stays, in a column of its own.)
      const all = [...new Set([...fill, ...stands.flatMap(([, { filled }]) => Object.keys(filled))])];
      writeOwn(dir, 'table', {
        separator, columns: [...new Set([...columns, ...all, ...(settings.readOnly ? ADDED : OWN)])],
        rows: stands.map(([row, { status, summary, folder, proof, filled }]) => {
          const { values: had } = asDone(row);
          const texts = all.map(column => [column, had[column]?.trim() ? had[column] : filled[column]]);
          return { n: row.n + (list ? 1 : 0), values: { ...had, ...Object.fromEntries(texts), [STATUS]: status, [PROOF]: proof || '', [SUMMARY]: summary, [FOLDER]: folder } };
        }),
      }, log);
      if (!record.changes.length && !(settings.every && fill.length)) return;
      const own = [...columns, ...record.changes.flatMap(({ values }) => Object.keys(values))].filter(column => !CHANGE.includes(column));
      writeOwn(dir, 'changes', { separator, columns: [...new Set([...own, ...CHANGE])], rows: record.changes.map(({ values }, i) => ({ n: i + 2, values })) }, log);
    },
  };
}

// How a job stands, for whoever lists jobs (the start page). It only reads, and
// does not throw: `error` says why the job could not start, or is null. If rows are not what
// they were when they were run, `others` names those that a person can settle (done, retry),
// and `moved` says that they stand under other numbers now.
//
// Returns { settings, rows and proof (as runJob() does), due, changes: [{ label, column,
// was, now, when }], error, others, moved }: `due` is how many rows a call would run now, and
// the changes are all there ever were, oldest first.
function readJob(dir) {
  let settings = {};
  try {
    settings = settingsOf(dir);
    const job = openJob(dir);
    return {
      settings: job.settings, rows: job.rows.map(job.standing), proof: job.proofs(), due: job.rows.filter(job.isDue).length, error: null, others: null, moved: false,
      changes: job.record.changes.map(({ row, values }) => ({ label: job.label({ n: row, values }), column: values.changed, was: values.was, now: values.now, when: values.when })),
    };
  } catch (err) { return { settings, rows: [], proof: null, due: 0, changes: [], error: err.message, others: err.others ?? null, moved: Boolean(err.moved) }; }
}

// The same in a few words, of what readJob() or runJob() has returned: "12 done, 2 to
// check, 3 left", or without a table, of which there is one run, how that one ended.
function tally({ settings, rows }) {
  if (!settings.each) return rows[0]?.status || 'not run yet';
  const counts = Object.entries(WORDS).map(([status, said]) => [rows.filter(row => row.status === status).length, said]);
  return counts.filter(([n]) => n).map(([n, said]) => `${n} ${said}`).join(', ') || 'there is nothing in it yet';
}

// Run a job, or carry on with it, until each row that is due has had its run or
// something stops it. Throws when it cannot start: then no row was run.
//
//   name       the job's name, which is its folder in runsDir
//   goal       what to do for a row. {{column}} stands for the row's text there.
//              The run is told all of the row, but for what it is to fill in. A row
//              without a text the goal names is skipped, and so is one in which
//              those are the same as in another, unless the job only reads
//   each       the table: a list, a CSV file, or the name or folder of another job.
//              Without one the goal is done once
//   fill       columns for the run to fill in. A text already there stays, and a
//              row that has them all is skipped
//   proof, readOnly, signedIn, profile, images, maxTurns, minutes   as for run().
//              With a table the limits are for one row, and lower (100 turns, 15 minutes)
//   every      the clock, such as '6h': a call does what is due by then, and says
//              when the next is (see watchJob). 0 takes the job off it. A person is
//              told of what fill finds to be different, or without it of what came
//              of each time
//   again      begin a new pass now
//   limit      at most this many rows now. 0 runs none: the job is there then, for
//              another to take its table
//   retry      numbers of rows to run again, whatever became of them
//   done       numbers of rows a person found to be done. With this or retry, no
//              other rows are run
//
// The settings above the last four are kept: a later call needs only the name,
// and what it does give replaces what was kept (an empty text takes it out). A
// call with one of the last four is for this once, and the clock does not count.
// All other options go to run(), and what the user says to one row's run (`hear`)
// is said to those after it as well. `run` is called in its place when it is given:
// (goal, options, { label, at, of }), the last being what the row is called, and
// which it is of how many.
//
// Returns { dir, table, settings, rows: [{ row, label, status, summary, folder, proof,
// filled, acted, before }], ran, proof, changes: [{ row, column, was, now }], ended, cost, next }.
// `acted` says that something was sent or changed for the row, as far as is known, and `before`
// that it was done with the goal, or with texts, that have changed since. `ran` are the numbers
// of the rows that were run now. `proof` is what the pages said when
// rows were done, { words, rows, others }: the words that came up for most, for how many,
// and the rows with something else; or null. `ended` says why it stopped before it was
// through, or is null; `next` is when it is due again, as a Date, or null when it is not.
async function runJob(name, opts = {}) {
  if (typeof name !== 'string' || !name.trim() || name.startsWith('.') || path.basename(name) !== name) throw new Error('a job needs a plain name, such as prices');
  const dir = path.join(path.resolve(opts.runsDir || runsFolder()), name);
  if (!isJob(dir) && fs.existsSync(dir) && fs.readdirSync(dir).length) throw new Error(`${dir} holds something else already: give the job another name`);
  const made = fs.mkdirSync(dir, { recursive: true });
  const release = takeJob(dir);
  try {
    catchUp(opts.each ?? settingsOf(dir).each, path.dirname(dir));
    const job = openJob(dir, opts);
    if (opts.limit !== 0 && !opts.done) chromeFolder(job.settings);   // a profile that is not there is refused before a row is begun
    return await goThrough(job, opts);
  } finally {
    release();
    // A first call that was refused leaves nothing behind.
    if (made && !isJob(dir)) try { fs.rmdirSync(dir); } catch { /* it holds something */ }
  }
}

// Before a job goes through the table of another: what was put right since in the one that this other goes
// through, such as an address, is put in its table as well. A job that is through has nobody else to do that.
function catchUp(each, runsDir) {
  let release;
  try {
    const dir = each && openTable(each, runsDir).each;
    if (!dir || !isJob(dir)) return;
    release = takeJob(dir);
    catchUp(settingsOf(dir).each, path.dirname(dir));
    const job = openJob(dir);
    if (job.file && fs.statSync(job.file).mtimeMs > fs.statSync(path.join(dir, 'table.csv')).mtimeMs) job.save(() => {});
  } catch { /* it is at work, or cannot go on: its table is as it is */ } finally { release?.(); }
}

// What was filled in for a record goes into its list, where nothing was, with the page `from` that showed its email
// address: that the list is gone, or cannot be written, does not stop the job, which has it on its own record.
function keepIn({ dir, list, called }, { n, values }, filled, from, log) {
  const found = Object.entries(filled).filter(([column]) => !values[column]?.trim());
  try { if (found.length) createLists(path.dirname(dir)).fill(list, [[n, Object.fromEntries(found), from]]); } catch (err) { log(`what was found could not be put in ${called}: ${err.message}`); }
}

async function goThrough(job, opts) {
  const { dir, settings, rows, record, standing, label } = job;
  const log = opts.log || ((line) => console.error(line));
  const tell = (text) => (opts.notify || notify)(path.basename(dir), text);   // nobody may be looking
  replaceFile(path.join(dir, JOB_FILE), `${JSON.stringify(settings, null, 2)}\n`);
  // What was done with the goal as it was before stays done, and is known apart from now on.
  if (job.asksElse && record.rows.size) record.keep({ goal: settings.goal });

  const looked = Date.now();
  const once = opts.again || opts.retry || opts.done || opts.limit != null;
  const every = once ? 0 : spanOf(settings.every);
  const repeats = settings.readOnly || !settings.each;
  const nextTime = () => (repeats ? record.began : looked) + every;
  // (One in which nothing was run is begun anew: a job can be set up before it is run.)
  if (!record.rows.size || opts.again || (every && repeats && looked >= nextTime())) record.keep({ pass: true });

  for (const n of opts.done || []) {
    const row = rows.find(row => row.n === n);
    const { status, folder, filled } = standing(row);
    const was = record.rows.get(n);
    // (What was to be checked was done with the texts it had then. One that was put right since is
    // done as it is now, and what came of it stays.)
    const settled = was?.status === 'done' ? { ...was, changes: undefined } : { row: n, folder, filled, status: 'done', summary: 'found done by the user' };
    record.keep({ ...settled, given: status === 'check' && !job.isOther(row) ? was.given : job.textsOf(row) });
  }
  job.save(log);

  for (const row of rows) if (opts.retry?.includes(row.n) && job.passedOver(row)) log(`row ${row.n} is not run: ${job.passedOver(row).summary}`);
  // Whose turn was longest ago comes first, and so do the rows never run: when a
  // pass is cut short, the next begins where it ended.
  const turn = (row) => record.tried.get(row.n) || 0;
  const queue = rows.filter(job.isDue).sort((a, b) => turn(a) - turn(b)).slice(0, opts.limit);
  const changes = [];
  const ran = [];
  const told = [];   // what the user has said meanwhile
  let { autoApprove } = opts;
  let ended = opts.signal?.aborted ? STOPPED : null;
  let gaveUp = false;
  let misses = 0;
  let cost = null;
  for (const [i, row] of queue.entries()) {
    if (ended) break;
    const folder = unusedPath(path.join(dir, 'runs', `${localTime(new Date(), '.')}${settings.each ? ` row ${row.n}` : ''}`));
    log(`\n=== ${label(row)}, ${i + 1} of ${queue.length}`);
    const entry = { row: row.n, folder: path.relative(dir, folder), given: job.textsOf(row) };
    let acted = false;
    let heard = 0;
    const result = await (opts.run || run)(settings.goal, {
      finishedWhen: `What the goal asks is done${settings.each ? ' for this one row' : ''}.`,
      ...(settings.each && DEFAULTS), ...passing(opts), ...settings, runsDir: path.dirname(dir), fill: job.fill, found: Boolean(job.list), autoApprove, dir: folder, ownTab: true, values: job.toldOf(row),
      notes: path.join(dir, 'notes.md'),
      onAct: settings.readOnly ? undefined : () => { record.keep(entry); acted = true; },
      hear: opts.hear && (() => { told.push(...opts.hear()); return told.slice(heard, heard = told.length); }),
      ask: opts.ask && (async (question) => {
        const more = !settings.readOnly && !autoApprove && i + 1 < queue.length;
        const answer = await opts.ask(`${label(row)}: ${question}${more ? '\n(Answer "yes to all" to go ahead with the rows after this one without being asked.)' : ''}`);
        if (more && YES_TO_ALL.test(answer)) autoApprove = true;
        return answer;
      }),
    }, { label: label(row), at: i + 1, of: queue.length });
    const status = result.success ? 'done' : acted ? 'check' : 'not done';
    // Of a run that did not get there, what it did find; and of one that did, what
    // has changed since the last that did. (A row that a person has run again is put
    // right, and that is no news. On a job with a clock it is: there the site is watched.)
    const filled = Object.fromEntries(Object.entries(result.filled || {}).filter(([, text]) => text || result.success));
    const changed = result.success && (settings.every || !opts.retry) ? job.changes(row, filled) : [];
    record.keep({
      ...entry, status, summary: oneLine(result.summary), filled, proof: result.proof, touched: acted,
      changes: changed.map(({ column, was, now }) => ({ ...row.values, changed: column, was, now, when: localTime(new Date()) })),
    });
    ran.push(row.n);
    if (job.list) keepIn(job, row, filled, result.filledFrom, log);
    job.save(log);
    const read = Object.entries(filled).map(([column, text]) => `${column}: ${oneLine(text) || '(empty)'}`).join(', ');
    log(`=== ${label(row)}: ${status}${read && ` · ${read}`}${status === 'done' ? '' : `: ${oneLine(result.summary)}`}`);
    if (changed.length) {
      const words = changed.map(({ column, was, now }) => `${column} was ${was || '(empty)'} and is ${now || '(empty)'}`).join(', ');
      log(`=== ${label(row)}: ${words}`);
      tell(settings.each ? `${label(row)}: ${words}` : words);
      changes.push(...changed);
    }
    if (result.cost !== null) cost = (cost || 0) + result.cost;
    misses = status === 'done' ? 0 : misses + 1;
    if (opts.signal?.aborted || result.stopChosen) ended = STOPPED;
    else if (result.tripwire) ended = result.summary;
    else if (misses === GIVE_UP) {
      gaveUp = true;
      ended = `stopped, because ${GIVE_UP} rows in a row were not done: something may be wrong with all of them. The last one: ${result.summary}`;
    }
  }

  // Reading that was given up can be tried again by the clock. Anything else that
  // ended before it was through is for a person, as are these rows.
  const next = every && (!ended || (gaveUp && repeats)) ? new Date(nextTime()) : null;
  const left = queue.map(standing).filter(({ status }) => status === 'check' || (status === 'not done' && !(next && repeats)));
  if (ended !== STOPPED && (ended || left.length)) {
    tell(settings.each ? [ended, left.length && `Look at row ${rowRanges(left.map(({ row }) => row))}`].filter(Boolean).join('. ') : `${left[0].status}: ${left[0].summary}`);
  } else if (every && ran.length && !job.fill.length) {
    // With nothing written down there is nothing to hold against the time before.
    const now = rows.filter(({ n }) => ran.includes(n)).map(standing);
    const how = tally({ settings, rows: now });
    tell(settings.each ? how : how === 'done' ? now[0].summary : `${how}: ${now[0].summary}`);
  }
  return { dir, table: path.join(dir, 'table.csv'), settings, rows: rows.map(standing), ran, proof: job.proofs(), changes, ended, cost, next };
}

// Keep at a job that has a clock (`every`): run it, wait until it is due again,
// and so on, until it is stopped. Without a clock it is run once, as by runJob.
// `onPass` is given the result of each time, and the last one is returned. While it
// waits, `onWait` hears every second how many milliseconds are left, and then 0.
//
// Nothing goes on between two times: the job can be run by hand meanwhile, and
// after a restart it waits for the same moment as before.
async function watchJob(name, opts = {}) {
  let result = await runJob(name, opts);
  for (;;) {
    opts.onPass?.(result);
    if (!result.next) return result;
    while (!opts.signal?.aborted && Date.now() < +result.next) {
      const left = result.next - Date.now();
      opts.onWait?.(left);
      await sleep(left % LOOK_MS || LOOK_MS, null, { signal: opts.signal }).catch(() => {});
    }
    opts.onWait?.(0);
    if (opts.signal?.aborted) return { ...result, ran: [], changes: [], ended: STOPPED, next: null };
    result = await runDue(name, opts, result);
  }
}

// Run a job whose time has come: `last` is what came of it the last time. It goes by
// what the job has kept, and not by what the first call gave: a person may have
// changed it since, or taken it off the clock. Nothing is thrown. What is in the way
// may be gone the next time: a table that is being saved, or a row that someone is
// running again by hand.
async function runDue(name, opts, last) {
  try { return await runJob(name, { ...passing(opts), byClock: true }); } catch (err) {
    (opts.notify || notify)(name, `It could not start: ${err.message}`);
    return { ...last, ran: [], changes: [], ended: err.message, next: new Date(Date.now() + spanOf(last.settings.every)) };
  }
}

module.exports = { runJob, watchJob, runDue, readJob, openTable, isIncomplete, tally, rowRanges, rowNumbers, DEFAULTS };
