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
// The lines: { name, fields, required, key, … } to begin with and for whatever of these has changed,
// { put: n, values, more, page, hand } for a record, new or not, { out: [n, …] } and { back:
// [n, …] }, { renamed: [from, to] }, { dropped: field } and { undropped: field } for a field.
//
// A record has a number that stays its own and is not given again, which is what a job
// goes by. What a run found beside the fields is in `more`, by a name of its own: it stands with its record, and does
// not become a field of all the others until a person says so.
//
// Some fields can be `required`. A record that has nothing for one is incomplete: it stays in the list, and does not
// count. That is worked out from what is in it each time (`lacks`), and not written down, so that nothing is lost by
// requiring a field, or by not doing so any more.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { replaceFile } = require('./files');
const { tableText, columnName } = require('./table');
const { addressesIn, isForEmail } = require('./emails');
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
// Whether a text only says that there is none: a run may have written that, or whoever filled in a table. (Of
// whether a thing is in stock it is the answer.) In a field for email addresses that is any without one, such as "see the contact form".
const NONE = new RegExp(`^[\\s"'([{<*]*(?:${[
  '[-\\u2013\\u2014_.?]*', 'n\\s?[/.]?\\s?a', 'none', 'nil', 'null', 'undefined', 'unknown', 'missing', 'tb[acd]',
  '(?:not?|none|could not|couldn[\'’]t)\\b[^.,;!?\\n]{0,30}\\b(?:find|found|listed|shown|given|provided|specified|stated|disclosed|available|known|published|public)(?: (?:on|in|at|by|from|to|it)\\b[^.,;!?\\n]{0,30})?',
  'not on (?:the |this |its |their )?(?:page|site|website)',
].join('|')})[\\s"')\\]}>*.!]*$`, 'i');
const saysNone = (field, text) => (isForEmail(field) ? !addressesIn(text).length : text.length < 100 && NONE.test(text) && !(text && /stock|avail|status/i.test(field)));
// What a record goes by, of the text in its key field. (Two that both say that there is none are not the same one for that.)
const keyOf = ({ key, values }) => {
  const text = textOf(values[key]);
  if (isForEmail(key)) return addressesIn(text)[0] ?? '';
  return saysNone('', text) ? '' : squash(text).replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
};
// The field that goes by a name: one that there is, or that had it until it got another. So what names a field, such as
// a goal that was saved, or a run that is going, need not be told when a person gives that another name.
const fieldIn = ({ fields, was }, name) => fields.find(field => same(field, name)) ?? fields.find(field => field === was.get(squash(name)));
const textsOf = ({ values, more = {} }) => [...Object.values(values), ...Object.values(more)];
const hasAddress = (record) => textsOf(record).some(text => addressesIn(text).length);
// What a person knows a record by: the text that it goes by, or else the first one that it has.
const labelOf = ({ fields, key }, { values }) => oneLine(keyOf({ key, values }) ? values[key] : fields.map(field => values[field]).find(Boolean)).slice(0, 60);
// Which of these fields a record has nothing for. What a person has typed is taken at its word.
const lacking = (fields, { values, hand }) => fields.filter(field => !values[field] || (!hand.has(field) && saysNone(field, values[field])));

const read = new Map();   // file → { stamp, list }: it is asked for every second

// A list as its lines say: { dir, id, name, fields, required, key, records: Map n → { n, values, more, page, hand },
// lacks: Map n → the required fields that one has nothing for, of those that are incomplete, was: Map a name that a field
// had → the one that it has, next, at, … }, or null when there is none.
function readList(dir) {
  const file = path.join(dir, LOG);
  const stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return null;
  const stamp = `${stat.mtimeMs}:${stat.size}`;
  const known = read.get(file);
  if (known?.stamp === stamp) return known.list;
  const list = { dir, id: path.basename(dir), name: '', fields: [], required: [], key: '', records: new Map(), lacks: new Map(), was: new Map(), next: FIRST, at: stat.mtimeMs, gone: false, source: null, left: [] };
  const out = new Map();
  const dropped = new Map();   // field → what was in it
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }   // empty, or cut off
    if (entry.renamed) {
      const [from, to] = entry.renamed;
      [list.fields, list.required] = [list.fields, list.required].map(fields => fields.map(field => (field === from ? to : field)));
      if (list.key === from) list.key = to;
      for (const [name, field] of list.was) if (field === from) list.was.set(name, to);
      list.was.set(squash(from), to);
      for (const record of [...list.records.values(), ...out.values()]) if (from in record.values) {
        record.values[to] = record.values[from];
        delete record.values[from];
        if (record.hand.delete(from)) record.hand.add(to);
      }
    }
    if (entry.dropped) {
      const field = entry.dropped;
      const texts = [...list.records.values(), ...out.values()].filter(({ values }) => field in values).map(({ n, values: { [field]: text }, hand }) => [n, text, hand.has(field)]);
      dropped.set(field, { at: list.fields.indexOf(field), key: list.key === field, required: list.required.includes(field), texts });
      [list.fields, list.required] = [list.fields, list.required].map(fields => fields.filter(other => other !== field));
      for (const record of [...list.records.values(), ...out.values()]) { delete record.values[field]; record.hand.delete(field); }
    }
    if (dropped.has(entry.undropped)) {
      const field = entry.undropped;
      const { at, key, required, texts } = dropped.get(field);
      list.fields = list.fields.toSpliced(at, 0, field);
      if (required) list.required = [...list.required, field];
      if (key) list.key = field;
      for (const [n, text, hand] of texts) { const record = list.records.get(n) || out.get(n); record.values[field] = text; if (hand) record.hand.add(field); }
    }
    for (const name of ['name', 'fields', 'required', 'key', 'source', 'left', 'gone']) if (entry[name] !== undefined) list[name] = entry[name];
    if (entry.fields || entry.renamed) for (const field of list.fields) list.was.delete(squash(field));   // (a name that another field has now is that one's)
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
  list.required = list.fields.filter(field => list.required.includes(field));
  for (const [n, record] of list.records) { const fields = lacking(list.required, record); if (fields.length) list.lacks.set(n, fields); }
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

  // `rows` are { n, values }, n being left out for those that are to be numbered here. Those that are `required` are
  // fields too. `source` is { text, ext } of what was imported, `from` says which file of the runs folder it was, and
  // `left` are the lines of it that did not add up: { line, text }.
  function create({ name, fields = [], required = [], key, rows = [], source, from, left }) {
    const own = fieldNames([...fields, ...required]);
    const needed = own.filter(field => fieldNames(required).some(other => same(field, other)));
    const id = crypto.randomBytes(5).toString('hex');
    const dir = dirOf(id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (source) replaceFile(path.join(dir, `source${source.ext}`), source.text);
    let n = FIRST - 1;
    write(dir, [
      { name: unusedName(oneLine(name).slice(0, 80) || 'List'), fields: own, ...(needed.length && { required: needed }), key: own.find(field => same(field, key)) ?? guessKey(own), ...(from && { source: from }), ...(left?.length && { left }) },
      ...rows.map(row => ({ put: n = row.n ?? n + 1, values: row.values })),
    ]);
    return readList(dir);
  }

  // Records that were found, or imported: { values, more, page, at }. `page` is the one that showed its email address, and
  // `at` the one that the run was at, which is where a record is from when it has no address. One whose key stands in the list
  // already is that one, and what is new of it takes the place of what was there; but for what a
  // person has typed, which nobody else changes. An empty text says nothing. (`left` as for create.)
  // An incomplete one may have no key to go by: that is the one whose number is given (`n`), or the one that has the same
  // texts as far as both have any. When its key turns out to be that of another, the two are one, and this one goes out.
  // And one that lacks something, and says nothing that another does not say as well, is that other, found with less.
  // Returns { added: [n, …], updated: [{ n, label, changed: [{ name, was, now }] }], unchanged, empty, numbers: what each of
  // `found` is now, in their order, and undefined for an empty one }.
  function add(given, found, { hand = false, left = [] } = {}) {
    const list = get(given);
    const entries = [];
    const now = new Map(list.records);   // as they are with what is added here
    const goesBy = (values) => keyOf({ key: list.key, values });
    const byKey = new Map([...now.values()].map(({ n, values }) => [goesBy(values), n]).filter(([key]) => key));
    const says = (values) => Object.entries(values).filter(([field, text]) => !saysNone(field, text));
    const isIn = (some, values) => some.length > 0 && some.every(([field, text]) => squash(values[field]) === squash(text));
    const isOpen = ({ values, hand }) => !goesBy(values) && lacking(list.required, { values, hand }).length > 0;
    const open = new Set([...list.lacks.keys()].filter(n => isOpen(now.get(n))));
    const byText = new Map();   // field → text → the numbers that have it there, for the fields that were asked for
    const withText = ([field, text]) => {
      if (!byText.has(field)) byText.set(field, Map.groupBy(list.records.values(), ({ values }) => squash(values[field])));
      return [...(byText.get(field).get(squash(text)) ?? []).map(({ n }) => n), ...added].filter(n => now.has(n));
    };
    let next = list.next;
    const [added, updated, numbers] = [[], [], []];
    let [unchanged, empty] = [0, 0];
    for (const { n: number, values: texts = {}, more = {}, page, at } of found) {
      const values = {};
      const extras = {};
      for (const [name, value] of [...Object.entries(texts), ...Object.entries(more)]) {
        const text = textOf(value);
        const field = fieldIn(list, name);
        if (text && field) values[field] ??= text; else if (text && oneLine(name)) extras[oneLine(name).slice(0, 60)] = text;
      }
      if (!Object.keys(values).length) { empty++; numbers.push(undefined); continue; }
      const key = goesBy(values);
      const known = key ? byKey.get(key) : undefined;
      // (A number that is somebody else's, going by the key, is a mistake.)
      const isNumbers = now.has(number) && !(key && goesBy(now.get(number).values) && known !== number);
      const was = isNumbers ? number : [...open].find((n) => { const had = now.get(n).values; return isIn(says(had), values) || isIn(says(values), had); })
        ?? (isOpen({ values, hand: new Set() }) && says(values).length ? withText(says(values)[0]).find(n => isIn(says(values), now.get(n).values)) : undefined);
      const n = known ?? was;
      numbers.push(n ?? next);
      if (n === undefined) {
        entries.push({ put: next, values, ...(Object.keys(extras).length && { more: extras }), ...((page || at) && { page: page || at }), ...(hand && { hand }) });
        now.set(next, { n: next, values, more: extras, hand: new Set(hand ? Object.keys(values) : []) });
        if (key) byKey.set(key, next);
        if (isOpen(now.get(next))) open.add(next);
        added.push(next++);
        continue;
      }
      const last = now.get(n);
      if (n !== was && open.has(was) && !now.get(was).hand.size) {
        for (const [mine, had, there] of [[values, now.get(was).values, last.values], [extras, now.get(was).more, last.more]]) for (const [name, text] of Object.entries(had)) if (!there[name]) mine[name] ??= text;
        entries.push({ out: [was] });
        open.delete(was);
        now.delete(was);
      }
      // (What is there stays when a person has typed it, when the record goes by it, and when the other only says that there is none.)
      const stays = (name, had, text, mine) => had && (mine?.has(name) || (!saysNone(name, had) && (name === list.key || saysNone(name, text))));
      const news = (texts, before, mine) => Object.fromEntries(Object.entries(texts).filter(([name, text]) => (before[name] ?? '') !== text && !stays(name, before[name], text, mine)));
      const [changed, extra] = [news(values, last.values, last.hand), news(extras, last.more)];
      if (!Object.keys(changed).length && !Object.keys(extra).length) { unchanged++; continue; }
      const from = page || (last.page && hasAddress(last) ? '' : at);   // (the page that showed its address stays)
      entries.push({ put: n, values: changed, more: extra, ...(from && { page: from }), ...(hand && { hand }) });
      now.set(n, { ...last, values: { ...last.values, ...changed }, more: { ...last.more, ...extra }, hand: new Set([...last.hand, ...(hand ? Object.keys(changed) : [])]) });
      if (key) byKey.set(key, n);
      if (!isOpen(now.get(n))) open.delete(n);
      const pairs = (texts, before) => Object.entries(texts).map(([name, text]) => ({ name, was: before[name] ?? '', now: text }));
      updated.push({ n, label: labelOf(list, last), changed: [...pairs(changed, last.values), ...pairs(extra, last.more)] });
    }
    write(list.dir, [...entries, ...(left.length ? [{ left: [...list.left, ...left] }] : [])]);
    return { added: added.filter(n => now.has(n)), updated, unchanged, empty, numbers };
  }

  // Texts for records that are there, by their numbers: [n, { field: text }, and the page they are from, if that is known].
  // A field that the list does not have yet is added at its end. What a person has typed stays here too.
  function fill(given, texts, { hand = false } = {}) {
    const list = get(given);
    const called = (name) => fieldIn(list, columnName(name)) ?? columnName(name);
    const fields = fieldNames([...list.fields, ...texts.flatMap(([, values]) => Object.keys(values).map(called))]);
    const inList = (values) => Object.fromEntries(Object.entries(values).map(([name, text]) => [fields.find(field => same(field, called(name))), textOf(text)]).filter(([field]) => field));
    write(list.dir, [
      ...(fields.length > list.fields.length ? [{ fields }] : []),
      ...texts.filter(([n]) => list.records.has(n)).map(([n, values, page]) => {
        const { values: had, hand: mine } = list.records.get(n);
        return { put: n, values: Object.fromEntries(Object.entries(inList(values)).filter(([field]) => hand || !(had[field] && mine.has(field)))), ...(page && { page }), ...(hand && { hand }) };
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
    // Its fields as they are to be: each has a name, `was` is the one that it had until now, if it is there already, and
    // `required` says whether a record needs it. Those in `drop` are taken out. One that is not spoken of stays as it
    // is: it can have come meanwhile.
    fields(list, { rows = [], drop = [] }) {
      const entries = drop.filter(field => list.fields.includes(field)).map(field => ({ dropped: field }));
      let now = list.fields.filter(field => !drop.includes(field));
      const wanted = rows.map(({ was, name, required }) => ({ was: (was && fieldIn({ fields: now, was: list.was }, was)) || null, name: columnName(name), required: Boolean(required) }));
      const names = [...wanted.map(({ name }) => name), ...now.filter(field => !wanted.some(({ was }) => was === field))];
      if (names.some(name => !name)) throw new Error('give each field a name');
      const twice = names.find((name, i) => names.some((other, j) => i !== j && same(other, name)));
      if (twice) throw new Error(`two fields are named ${twice}`);
      if (!names.length) throw new Error('a list needs a field');
      // (Two can change names with each other: then one goes by another in between.)
      const open = wanted.filter(({ was, name }) => was && was !== name).map(({ was, name }) => [was, name]);
      const rename = (from, to) => { entries.push({ renamed: [from, to] }); now = now.map(field => (field === from ? to : field)); };
      while (open.length) {
        const i = open.findIndex(([from, to]) => !now.some(field => field !== from && same(field, to)));
        if (i >= 0) { rename(...open.splice(i, 1)[0]); continue; }
        const between = `${open[0][0]} ${crypto.randomUUID()}`;
        rename(open[0][0], between);
        open[0][0] = between;
      }
      const fields = [...now, ...wanted.filter(({ was }) => !was).map(({ name }) => name)];
      if (fields.length > now.length) entries.push({ fields });
      const isRequired = (field) => wanted.find(({ name }) => name === field)?.required ?? list.required.includes(field);
      const required = fields.filter(isRequired);
      const before = now.filter(field => list.required.includes(wanted.find(({ name }) => name === field)?.was ?? field));
      if (required.join('\n') !== before.join('\n')) entries.push({ required });
      return entries;
    },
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

  // As a table: the fields, and then a column for each thing that some records have beside them. Incomplete records
  // are not in it, and `left` says how many those are.
  function exported(given) {
    const { name, fields, records: all, lacks } = get(given);
    const records = [...all.values()].filter(({ n }) => !lacks.has(n));
    const extras = [...new Set(records.flatMap(({ more }) => Object.keys(more)))].filter(other => !fields.includes(other));
    return { name, text: tableText([...fields, ...extras], records.map(({ values, more }) => ({ ...more, ...values }))), left: lacks.size };
  }

  // Whether `given` names one that was taken away.
  const isGone = (given) => folders().some(({ id, gone }) => gone && id === path.basename(String(given ?? '')));
  // The files that were made into lists, those that were taken away since among them.
  const sources = () => new Set(folders().map(({ source }) => source).filter(Boolean));

  return { all, find, get, create, add, fill, change, exported, sources, isGone };
}

module.exports = { createLists, fieldNames, fieldIn, guessKey, labelOf, textsOf, hasAddress, FOLDER };
