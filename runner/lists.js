'use strict';

// Lists: what a person keeps, as records with fields. One is made on the start page, by
// importing data, or by a run that collects into it (`into`); any can be gone through, a
// run for each record (`each`, see ./job.js).
//
// A list is a folder in .lists/ in the runs folder, by an id that nobody has to know:
//
//   list.jsonl   what has happened to it, a line at a time. It is read from the top, and
//                only ever added to, so a crash can cost no more than the last line, and
//                nothing that was taken out or typed over is lost
//   source.*     what was imported, as it came
//
// The lines: { list, fields, key, … } to begin with and for whatever of these has changed,
// { put: n, values, more, page, hand } for a record, new or not, { out: [n, …] } and { back:
// [n, …] }, { renamed: [from, to] }, { dropped: field } and { undropped: field } for a field.
//
// A record has a number that stays its own and is not given again, which is what a job
// goes by. What a run found beside the fields is in `more`, by a name of its own: it stands with its record, and does
// not become a field of all the others until a person says so.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { replaceFile } = require('./files');
const { tableText, columnName } = require('./table');
const { oneLine, squash } = require('./words');

const FOLDER = '.lists';
const LOG = 'list.jsonl';
const FIRST = 1;

const same = (a, b) => squash(a) === squash(b);
const textOf = (value) => (value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)).trim();
// Names for fields: none twice, and none empty.
function fieldNames(names) {
  const fields = [];
  for (const name of names.map(columnName)) if (name && !fields.some(field => same(field, name))) fields.push(name);
  return fields;
}
// The field that tells one record from another, until a person chooses: the first that is named
// as such a thing is, or else the first there is.
const guessKey = (fields) => [/e-?mail/i, /^(url|link|address|website|web ?site|page)$|\b(url|link)$/i, /\b(id|sku|isbn|code)$/i, /^(phone|mobile)/i]
  .map(kind => fields.find(field => kind.test(field))).find(Boolean) ?? fields[0] ?? '';
const keyOf = (text) => squash(text).replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');

const read = new Map();   // file → { stamp, list }: it is asked for every second

// A list as its lines say: { dir, id, name, fields, key, records: Map n → { n, values, more, page, hand },
// next, at, … }, or null when there is none.
function readList(dir) {
  const file = path.join(dir, LOG);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  const stamp = `${stat.mtimeMs}:${stat.size}`;
  const known = read.get(file);
  if (known?.stamp === stamp) return known.list;
  const list = { dir, id: path.basename(dir), name: '', fields: [], key: '', records: new Map(), next: FIRST, at: stat.mtimeMs, gone: false, source: null, left: [] };
  const out = new Map();
  const dropped = new Map();   // field → what was in it
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }   // empty, or cut off
    if (entry.renamed) {
      const [from, to] = entry.renamed;
      list.fields = list.fields.map(field => (field === from ? to : field));
      if (list.key === from) list.key = to;
      for (const record of [...list.records.values(), ...out.values()]) if (from in record.values) {
        record.values[to] = record.values[from];
        delete record.values[from];
        if (record.hand.delete(from)) record.hand.add(to);
      }
    }
    if (entry.dropped) {
      const field = entry.dropped;
      const texts = [...list.records.values(), ...out.values()].filter(({ values }) => field in values).map(({ n, values: { [field]: text }, hand }) => [n, text, hand.has(field)]);
      dropped.set(field, { at: list.fields.indexOf(field), key: list.key === field, texts });
      list.fields = list.fields.filter(other => other !== field);
      for (const record of [...list.records.values(), ...out.values()]) { delete record.values[field]; record.hand.delete(field); }
    }
    if (dropped.has(entry.undropped)) {
      const field = entry.undropped;
      const { at, key, texts } = dropped.get(field);
      list.fields = list.fields.toSpliced(at, 0, field);
      if (key) list.key = field;
      for (const [n, text, hand] of texts) { const record = list.records.get(n) || out.get(n); record.values[field] = text; if (hand) record.hand.add(field); }
    }
    for (const name of ['name', 'fields', 'key', 'source', 'left', 'gone']) if (entry[name] !== undefined) list[name] = entry[name];
    if (entry.put) {
      const n = entry.put;
      const record = list.records.get(n) || { n, values: {}, more: {}, page: '', hand: new Set() };
      Object.assign(record.values, entry.values);
      if (entry.page) record.page = entry.page;
      for (const [name, text] of Object.entries(entry.more || {})) if (text === '') delete record.more[name]; else record.more[name] = text;
      if (entry.hand) for (const field of Object.keys(entry.values || {})) record.hand.add(field);
      list.records.set(n, record);
      list.next = Math.max(list.next, n + 1);
    }
    for (const n of entry.out || []) if (list.records.has(n)) { out.set(n, list.records.get(n)); list.records.delete(n); }
    for (const n of entry.back || []) if (out.has(n)) { list.records.set(n, out.get(n)); out.delete(n); }
  }
  // (One that came back stands where it stood.)
  list.records = new Map([...list.records].sort(([a], [b]) => a - b));
  if (list.key && !list.fields.includes(list.key)) list.key = guessKey(list.fields);
  read.set(file, { stamp, list });
  return list;
}

function createLists(runsDir) {
  const root = path.join(runsDir, FOLDER);
  const dirOf = (id) => path.join(root, id);
  const isId = (id) => /^[a-z0-9]{6,20}$/.test(id);

  // What is written goes at the end, each line after a break of its own, so that one that was cut
  // off does not run into it.
  function write(dir, entries) {
    if (!entries.length) return;
    const at = new Date().toISOString();
    fs.appendFileSync(path.join(dir, LOG), entries.map(entry => `\n${JSON.stringify({ at, ...entry })}`).join(''), { mode: 0o600, flush: true });
  }

  function folders() {
    let ids = [];
    try { ids = fs.readdirSync(root).filter(isId); } catch { /* none yet */ }
    return ids.map(id => readList(dirOf(id))).filter(Boolean);
  }
  const all = () => folders().filter(({ gone }) => !gone).sort((a, b) => b.at - a.at);
  // One by its id, its folder (whole, or in the runs folder), or its name. Null when there is none.
  function find(given) {
    const text = String(given ?? '').trim();
    if (!text) return null;
    const id = path.basename(text);
    const byId = isId(id) && (id === text || path.resolve(runsDir, text) === dirOf(id)) && readList(dirOf(id));
    return byId && !byId.gone ? byId : all().find(list => same(list.name, text)) ?? null;
  }
  function get(given) {
    const list = find(given);
    if (!list) throw new Error('that list is no longer there');
    return list;
  }
  const unusedName = (name) => {
    const names = all().map(list => list.name);
    for (let i = 1; ; i++) { const tried = i > 1 ? `${name} ${i}` : name; if (!names.some(other => same(other, tried))) return tried; }
  };

  // `rows` are { n, values }, n being left out for those that are to be numbered here. `source` is
  // { text, ext } of what was imported, `from` says which file of the runs folder it was, and `left`
  // are the lines of it that did not add up: { line, text }.
  function create({ name, fields = [], key, rows = [], source, from, left }) {
    const own = fieldNames(fields);
    const id = crypto.randomBytes(5).toString('hex');
    const dir = dirOf(id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (source) replaceFile(path.join(dir, `source${source.ext}`), source.text);
    let n = FIRST - 1;
    write(dir, [
      { name: unusedName(oneLine(name).slice(0, 80) || 'List'), fields: own, key: own.find(field => same(field, key)) ?? guessKey(own), ...(from && { source: from }), ...(left?.length && { left }) },
      ...rows.map(row => ({ put: n = row.n ?? n + 1, values: row.values })),
    ]);
    return readList(dir);
  }

  // Records that were found, or imported: { values, more, page }. One whose key stands in the list
  // already is that one, and what is new of it takes the place of what was there; but for what a
  // person has typed, which nobody else changes. An empty text says nothing. (`left` as for create.)
  // Returns { added: [n, …], updated: [{ n, label, changed: [{ name, was, now }] }], unchanged, empty, count }.
  function add(given, found, { hand = false, left = [] } = {}) {
    const list = get(given);
    const entries = [];
    const byKey = new Map([...list.records.values()].map(({ n, values }) => [keyOf(values[list.key]), n]).filter(([key]) => key));
    const now = new Map();   // of those that this adds or changes: n → { values, more }
    let next = list.next;
    const [added, updated] = [[], []];
    let [unchanged, empty] = [0, 0];
    for (const { values: texts = {}, more = {}, page } of found) {
      const values = {};
      const extras = {};
      for (const [name, value] of [...Object.entries(texts), ...Object.entries(more)]) {
        const text = textOf(value);
        const field = list.fields.find(field => same(field, name));
        if (text && field) values[field] ??= text; else if (text && oneLine(name)) extras[oneLine(name).slice(0, 60)] = text;
      }
      if (!Object.keys(values).length) { empty++; continue; }
      const key = keyOf(values[list.key]);
      const n = key ? byKey.get(key) : undefined;
      if (n === undefined) {
        entries.push({ put: next, values, ...(Object.keys(extras).length && { more: extras }), ...(page && { page }), ...(hand && { hand }) });
        now.set(next, { values, more: extras });
        if (key) byKey.set(key, next);
        added.push(next++);
        continue;
      }
      const had = list.records.get(n);
      const last = now.get(n) || { values: had.values, more: had.more };
      const news = (texts, before, mine) => Object.fromEntries(Object.entries(texts).filter(([name, text]) => (before[name] ?? '') !== text && !(name === list.key && before[name]) && !(before[name] && mine?.has(name))));
      const [changed, extra] = [news(values, last.values, had?.hand), news(extras, last.more)];
      if (!Object.keys(changed).length && !Object.keys(extra).length) { unchanged++; continue; }
      entries.push({ put: n, values: changed, more: extra, ...(page && { page }), ...(hand && { hand }) });
      now.set(n, { values: { ...last.values, ...changed }, more: { ...last.more, ...extra } });
      const pairs = (texts, before) => Object.entries(texts).map(([name, text]) => ({ name, was: before[name] ?? '', now: text }));
      updated.push({ n, label: oneLine(last.values[list.key]).slice(0, 60), changed: [...pairs(changed, last.values), ...pairs(extra, last.more)] });
    }
    write(list.dir, [...entries, ...(left.length ? [{ left: [...list.left, ...left] }] : [])]);
    return { added, updated, unchanged, empty, count: list.records.size + added.length };
  }

  // Texts for records that are there, by their numbers: [n, { field: text }]. A field that the
  // list does not have yet is added at its end. What a person has typed stays here too.
  function fill(given, texts, { hand = false } = {}) {
    const list = get(given);
    const fields = fieldNames([...list.fields, ...texts.flatMap(([, values]) => Object.keys(values))]);
    const inList = (values) => Object.fromEntries(Object.entries(values).map(([name, text]) => [fields.find(field => same(field, columnName(name))), textOf(text)]).filter(([field]) => field));
    write(list.dir, [
      ...(fields.length > list.fields.length ? [{ fields }] : []),
      ...texts.filter(([n]) => list.records.has(n)).map(([n, values]) => {
        const { values: had, hand: mine } = list.records.get(n);
        return { put: n, values: Object.fromEntries(Object.entries(inList(values)).filter(([field]) => hand || !(had[field] && mine.has(field)))), ...(hand && { hand }) };
      }).filter(({ values }) => Object.keys(values).length),
    ]);
  }

  // What a person does to a list on its page.
  const mustBeNew = (list, name) => {
    const field = columnName(name);
    if (!field) throw new Error('give the field a name');
    if (list.fields.some(other => same(other, field))) throw new Error(`there is a field named ${field} already`);
    return field;
  };
  const fieldOf = (list, name) => {
    if (!list.fields.includes(name)) throw new Error(`there is no field named ${name} any more`);
    return name;
  };
  const changes = {
    name(list, { name }) {
      const text = oneLine(name).slice(0, 80);
      if (!text) throw new Error('give the list a name');
      if (find(text) && find(text).id !== list.id) throw new Error(`there is a list named ${text} already`);
      return [{ name: text }];
    },
    // ('' is for a list in which nothing tells them apart: then whatever is found is a record of its own.)
    key: (list, { field }) => [{ key: field && fieldOf(list, field) }],
    addField: (list, { field }) => [{ fields: [...list.fields, mustBeNew(list, field)] }],
    renameField(list, { field, to }) {
      const name = same(field, to) ? columnName(to) : mustBeNew(list, to);
      return [{ renamed: [fieldOf(list, field), name] }];
    },
    dropField: (list, { field }) => [{ dropped: fieldOf(list, field) }],
    restoreField: (list, { field }) => [{ undropped: mustBeNew(list, field) }],
    dropMore(list, { n, more }) {
      if (!list.records.has(n)) throw new Error('that record is no longer there');
      return [{ put: n, values: {}, more: { [more]: '' } }];
    },
    // What some records have beside the fields becomes one.
    promote(list, { more }) {
      const field = mustBeNew(list, more);
      return [{ fields: [...list.fields, field] }, ...[...list.records.values()].filter(record => record.more[more]).map(({ n, more: { [more]: text } }) => ({ put: n, values: { [field]: text }, more: { [more]: '' } }))];
    },
    set(list, { n, field, text }) {
      if (!list.records.has(n)) throw new Error('that record is no longer there');
      return [{ put: n, values: { [fieldOf(list, field)]: textOf(text) }, hand: true }];
    },
    addRecord: (list) => [{ put: list.next, values: {} }],
    out: (list, { records }) => [{ out: records.filter(n => list.records.has(n)) }],
    back: (list, { records }) => [{ back: records }],
    // The lines of what was imported that did not add up have been seen to.
    settle: () => [{ left: [] }],
    // (It stays in its folder, and can be had back.)
    remove: () => [{ gone: true }],
    restore: () => [{ gone: false }],
  };
  function change(id, { what, ...how }) {
    const list = what === 'restore' ? isId(String(id)) && readList(dirOf(id)) : get(id);
    if (!list || !Object.hasOwn(changes, what)) throw new Error('that cannot be done');
    write(list.dir, changes[what](list, how));
    return { n: list.next };
  }

  // As a table: the fields, and then a column for each thing that some records have beside them.
  function exported(given) {
    const list = get(given);
    const records = [...list.records.values()];
    const extras = [...new Set(records.flatMap(({ more }) => Object.keys(more)))].filter(name => !list.fields.includes(name));
    return { name: list.name, text: tableText([...list.fields, ...extras], records.map(({ values, more }) => ({ ...more, ...values }))) };
  }

  // Whether `given` names one that was taken away.
  const isGone = (given) => folders().some(({ id, gone }) => gone && id === path.basename(String(given ?? '')));
  // The files that were made into lists, those that were taken away since among them.
  const sources = () => new Set(folders().map(({ source }) => source).filter(Boolean));

  return { all, find, get, create, add, fill, change, exported, sources, isGone };
}

module.exports = { createLists, fieldNames, guessKey, FOLDER };
