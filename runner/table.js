'use strict';

// Tables: a CSV file as a spreadsheet writes it, read into rows and written
// back. A table goes out the way it came in: the same columns in the same order,
// and the same separator (some countries' spreadsheets use a semicolon).
//
// Reading is strict where a guess would put a value in the wrong column. The
// rows of a table are typed into web pages, so a table that does not add up is
// refused, with the line it goes wrong on, before anything is done with it.
//
// A table can be given a column from a list, a line for each row: codes, say, of
// which each is to have one of its own.

const fs = require('fs');
const path = require('path');
const { replaceFile } = require('./files');
const { oneLine, plural, squash } = require('./words');

// A cell a spreadsheet would run as a formula. What a job fills in comes from
// web pages, and its table is made to be opened in a spreadsheet, so such a cell
// is written with an apostrophe in front, which is taken off again on reading.
// (A phone number such as +1 (555) 010 is not one, and neither is @name.)
const FORMULA = /^(?:=|[+\-@].*[a-z]\()/is;

// The text of a file, which a spreadsheet may have saved in some way of its own.
function textOf(file) {
  const name = path.basename(file);
  const bytes = fs.readFileSync(file);
  if (bytes.subarray(0, 2).toString('latin1') === 'PK') throw new Error(`${name} is a spreadsheet, not a CSV file: export it as CSV (UTF-8)`);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = '\u0000'; }
  if (text.includes('\u0000')) throw new Error(`${name} is not UTF-8 text: save it as CSV (UTF-8), or letters such as é would come out wrong`);
  return text;
}

// The separator of a CSV text: the one its first line has most of, outside quotes.
function separatorOf(text) {
  const header = text.replace(/"[^"]*"/g, '').split(/[\r\n]/)[0];
  return [',', ';', '\t'].sort((a, b) => header.split(b).length - header.split(a).length)[0];
}

const isEmpty = (cells) => cells.every(value => !value.trim());

// The records of a CSV text: { text, cells, loose }, where `text` is the record as it stands
// there, and `loose` says of each cell whether it has a space in front and no quotes. (Spaces
// around a cell are not part of it. Those that are stand inside its quotes. A cell may begin
// with a word in quotes and go on after it: then they are letters like any other.)
function records(text, separator) {
  const plainCell = `(?!")[^${separator}\\r\\n]*|"[^"\\r\\n]*"[^${separator}\\r\\n]+`;
  const cell = new RegExp(`(?: *"([^"]*(?:""[^"]*)*)" *|(${plainCell}))(${separator}|\\r\\n|\\n|\\r|$)`, 'y');
  const found = [];
  let from = 0;
  let [cells, loose] = [[], []];
  while (cell.lastIndex < text.length || cells.length) {
    const match = cell.exec(text);
    if (!match) throw new Error(`line ${found.length + 1} has a quote that is not closed, or text after a closed one`);
    const [, quoted, plain, end] = match;
    cells.push(quoted === undefined ? plain.trim() : quoted.replaceAll('""', '"'));
    loose.push(quoted === undefined && /^\s+\S/.test(plain));
    if (end === separator) continue;
    found.push({ text: text.slice(from, cell.lastIndex).trimEnd(), cells, loose });
    // At the very end there is nothing left to match but the end itself.
    if (cell.lastIndex >= text.length) break;
    from = cell.lastIndex;
    [cells, loose] = [[], []];
  }
  return found;
}

// What a value looks like, to show a person how a line came apart without quoting it.
const kindOf = (value) => (!value.trim() ? 'nothing' : /^[^\s,;@]+@[^\s,;@]+\.[^\s,;@.]+$/.test(value) ? 'e-mail address' : /^(https?:\/\/|www\.)\S+$/i.test(value) ? 'link' : /^[\d\s.,$€£%+()/-]+$/.test(value) ? 'number' : 'text');

// Text with commas in it and no quotes around it has come apart. It is put together again where
// the file itself says how it was meant, and only when the record then comes out right. This is
// what the records say of that, the first of them being the names of the columns:
//   width    how many values there are
//   tidy     there is no space after the commas of the first line: a value that has one in
//            front goes on with the text before it
//   numbers  three digits after a comma go on with the number before them, as in 12,500. (Not
//            where two numbers stand side by side in a whole record, as 12 and 500 would)
//   kinds    of each column, what the values in it look like in the whole records, if there are any
function shapeOf([first, ...others], separator) {
  const width = first.cells.length;
  const whole = others.filter(({ cells }) => cells.length <= width).map(({ cells }) => cells);
  const sideBySide = (cells) => cells.some((cell, c) => /^\D?\d{1,3}$/.test(cells[c - 1]) && /^\d{3}(?!\d)/.test(cell));
  // (One or two whole lines among a hundred do not say how the numbers of the others were written, or that a column has none.)
  const few = whole.length * 10 < others.length;
  return {
    width, separator, few, tidy: !first.loose.includes(true), numbers: separator === ',' && whole.filter(sideBySide).length * 50 <= others.length,
    kinds: whole.length < others.length ? first.cells.map((_, c) => new Set(whole.map(cells => cells[c]).filter(Boolean).map(kindOf))) : [],
  };
}

// The values of a record, or null when there are more than the first line has. (An empty one too
// many counts as well: that is what a line looks like whose text has come apart, and whose last
// value is empty.) No address, link or number comes to stand in a column that has something else
// in the whole records, where another has some. (But for 12,500: a record with that was not whole.)
const isOneNumber = (a, b) => /(?<!\d{4}-\d\d)(?:^|[\s$€£~(+>–-])\d{1,3}$/.test(a) && /^\d{3}(?!\d)/.test(b);
function valuesOf({ cells, loose }, { width, separator, few, tidy, numbers, kinds }) {
  if (cells.length <= width) return cells;
  const goesOn = (i) => (loose[i] ? tidy : numbers && isOneNumber(cells[i - 1], cells[i]));
  const values = [];
  for (const [i, cell] of cells.entries()) values.push(i && goesOn(i) ? `${values.pop()}${separator}${loose[i] ? ' ' : ''}${cell}` : cell);
  const astray = (value, c) => {
    const kind = kindOf(value);
    return (kind === 'number' ? !few && kinds[c].size > 0 && !/\d,\d{3}/.test(value) : /address|link/.test(kind)) && !kinds[c].has(kind) && kinds.some(has => has.has(kind));
  };
  return values.length === width && !values.some(astray) ? values : null;
}

// Read a table: { columns, separator, rows: [{ n, values }], mended, wrong }. `n` is the number
// a spreadsheet shows beside the row (the header is 1), so that a row named to a
// person is the one they find under that number. Cells missing at the end of a
// row are empty: spreadsheets leave those off. `mended` are the numbers of the rows that
// had come apart (see shapeOf). Lines that do not add up are `wrong`: with `leaveOut` the
// table comes without them, and else they are an error, which says how many are `good`.
const readTable = (file, how) => parseTable(path.basename(file), textOf(file), how);
function parseTable(name, text, { leaveOut = false } = {}) {
  const separator = separatorOf(text);
  let all;
  try { all = records(text, separator); } catch (err) { throw new Error(`${name}: ${err.message}`); }
  if (!all.length) throw new Error(`${name} is empty`);

  const columns = all[0].cells.map(oneLine);
  // Empty columns at the end, which spreadsheets like to add.
  while (columns.length && !columns.at(-1) && all.every(({ cells }) => !cells[columns.length - 1]?.trim())) columns.pop();
  const unnamed = columns.indexOf('');
  if (unnamed >= 0) throw new Error(`${name}: column ${unnamed + 1} has no name in the first line`);
  const named = new Set();
  const twice = columns.find(column => named.size === named.add(column.toLowerCase()).size);
  if (twice) throw new Error(`${name} has two columns named ${twice}`);

  // A comma at the end of every line but the first is how the file was written, and no value.
  const others = all.slice(1).filter(({ cells }) => !isEmpty(cells));
  const width = all[0].cells.length;
  const ended = ({ cells, loose }) => cells.length === width + 1 && !cells.at(-1) && !loose.includes(true) && !cells.some((cell, c) => c && isOneNumber(cells[c - 1], cell));
  if (others.length > 2 && others.every(ended)) for (const { cells } of others) cells.pop();

  const shape = shapeOf(all, separator);
  const rows = [];
  const mended = [];
  const wrong = [];
  for (const [i, record] of all.entries()) {
    if (!i || isEmpty(record.cells) || record.text === all[0].text) continue;   // (who writes a table in parts may write its first line again)
    const cells = valuesOf(record, shape);
    if (!cells) { wrong.push({ line: i + 1, ...record }); continue; }
    if (cells !== record.cells) mended.push(i + 1);
    const values = Object.fromEntries(columns.map((column, c) => {
      const value = cells[c] ?? '';
      return [column, value[0] === "'" && FORMULA.test(value.slice(1)) ? value.slice(1) : value];
    }));
    rows.push({ n: i + 1, values });
  }
  const out = wrong.map(({ line, cells, text }) => ({ line, values: cells.length, text }));
  if (wrong.length && !leaveOut) {
    const [{ line, cells }] = wrong;
    throw Object.assign(new Error(`${name}: line ${line} has ${cells.length} values, and the first line names ${columns.length} (${columns.join(', ')}). A value with "${separator}" in it needs quotes around it. ` +
      `Line ${line} is: ${cells.slice(0, 20).map(kindOf).join(', ')}. That goes for ${wrong.length} of ${plural(wrong.length + rows.length, 'line')}`),
      { wrong: out, good: rows.length });
  }
  return { columns, separator, rows, mended, wrong: out };
}

// What is wrong with the rows of a CSV text, or null. Nothing is put together again here: a
// spreadsheet would not do that either. (A row whose last value is empty and was left off can
// have the right number of values and a text that has come apart: that one has a space after
// one of its commas, and none after another.)
function misfit(text) {
  const separator = separatorOf(text);
  let all;
  try { all = records(text, separator); } catch (err) { return err.message; }
  const [first, ...others] = all;
  const uneven = ({ loose, text }) => separator === ',' && loose.includes(true) && !first.loose.includes(true) && /,[^\s,"]/.test(text.replace(/"[^"]*"/g, '""'));
  const wrong = others.find(record => record.cells.length > first.cells.length || uneven(record));
  if (!wrong) return null;
  const what = wrong.cells.length > first.cells.length ? `has ${wrong.cells.length} values, and the first line names ${first.cells.length}` : 'has a space after some of its commas and not after others, as a text does that they cut in two';
  return `a row ${what}: ${wrong.text.slice(0, 80)}`;
}

// A text as the name of a column, which stands in a goal between braces.
const columnName = (text) => oneLine(String(text ?? '').replace(/[{}]/g, ''));

// One text with the lines of a list, and what stands over them: { heading, lines }. They may be
// all on one line, have a comma after each, or stand in a table: of that it takes the first
// column that is different in nearly every row and does not just number them. A text with a
// comma in it, such as "Oslo, Norway", is a line all the same.
//
// What stands over codes or links is not to be handed out as one of them. It has a small letter
// or a space in it that none of them has, or no digit, as most of them do, and is as long as none
// of them: "Voucher code", "Batch 2". (There may be two such lines: a title, and a heading.)
function listIn(text) {
  let rows = [];
  try { rows = records(text, separatorOf(text)).map(({ cells }) => cells).filter(cells => !isEmpty(cells)); } catch { /* no table: a quote is one like any other letter */ }
  const isProse = /, /.test(text) && !/,\S|[;\t\d]|:\/\//.test(text);
  if (rows.length === 1 && !isProse && !rows[0].some(cell => /\s/.test(cell))) rows = rows[0].map(cell => [cell]);
  else if (rows.every(cells => !cells.slice(1).some(Boolean))) rows = rows.map(([cell]) => [cell]);
  else if (isProse || rows.some(cells => cells.length !== rows[0].length)) rows = [];
  if (!rows.length) rows = text.split(/[\r\n]+/).map(line => [line.trim()]).filter(([line]) => line);
  if (!rows.length) return { heading: '', lines: [] };

  const kinds = rows[0].map((_, c) => new Set(rows.map(cells => cells[c])).size);
  const different = [...kinds.keys()].filter(c => kinds[c] * 10 > Math.max(...kinds) * 9);
  const own = different.find(c => rows.slice(1).some(cells => kindOf(cells[c]) !== 'number')) ?? different[0];
  const number = /\d|:\/\//;
  const isOver = ([first, ...others]) => {
    const alone = (sign) => sign.test(first[own]) && !others.some(cells => sign.test(cells[own]));
    const most = (sign) => others.filter(cells => sign.test(cells[own])).length * 2 > others.length;
    return (others.length > 1 && (alone(/[a-z]/) || alone(/\s/)) && most(/[A-Z\d]/))
      || (most(number) && (alone(/\s/) || (!number.test(first.join()) && (first.length > 1 || !others.some(cells => cells[own].length === first[own].length)))));
  };
  let heading = '';
  while (isOver(rows)) heading = rows.shift()[own];
  // One further down, over a second batch, is no code either, and nor is a total under them: it has a small letter
  // or a space in it, as hardly any other line has.
  const share = (sign) => rows.filter(cells => sign.test(cells[own])).length / rows.length;
  const odd = share(number) > 0.5 ? [/\s/, /[a-z]/].filter(sign => share(sign) < 0.1) : [];
  rows = rows.filter(cells => !odd.some(sign => sign.test(cells[own])));
  return { heading, lines: rows.map(cells => cells[own]).filter(Boolean) };
}

// The lines of a list, which is one or more texts, each with the name of the file it is from,
// if it is from one: { name, lines }. What it is called stands over it, or else it goes by its
// file, or by what is in it. A line that is there twice counts once.
function readList(texts) {
  const parts = texts.map(({ text }) => listIn(text.replace(/^\ufeff/, '')));
  const lines = [...new Set(parts.flatMap(({ lines }) => lines))];
  const heading = parts.map(({ heading }) => heading).find(text => text && !/\d/.test(text));   // ("Batch 2" is no name for all of them)
  const file = path.parse(texts.find(({ name }) => name)?.name ?? '').name.replace(/[\s\d_.()-]+$/, '');
  // (A table may have a link or a text in it. This is another.)
  const [some = ''] = lines;
  const kind = kindOf(some) === 'link' ? 'own link' : /\s/.test(some) ? 'own text' : 'code';
  return { name: columnName(heading) || columnName(file) || kind, lines };
}

// Whose row it is: by the e-mail address in it, and by the first word of the name, if there is a
// column for that, since several people may share an address. Or else by all of its texts.
function whoseIs(values, columns) {
  const texts = columns.map(column => values[column]);
  const mail = texts.find(text => kindOf(text) === 'e-mail address')?.toLowerCase();
  // ("Name" before "Outlet name". Where no column is called that, the first text of the row will do: "Contact", "Reviewer".)
  const [names = columns.find(column => kindOf(values[column]) === 'text')] = columns.filter(column => /name/i.test(column)).sort((a, b) => a.length - b.length);
  return mail ? `${squash(values[names]).split(' ')[0]} ${mail}`.trim() : JSON.stringify(texts);
}
// Who has which of these lines (a Set) already, in a table that was given a column of them.
const linesIn = ({ columns, rows }, column, lines) => rows.filter(({ values }) => lines.has(values[column]))
  .map(({ values }) => [whoseIs(values, columns.filter(other => other !== column)), values[column]]);

// The table with one more column, in which each row has a line of the list to itself, as
// far as they go: { columns, separator, rows, name, got, short, twice }. `got` are the lines
// that were given out, and `short` is how many rows there was none left for. Nobody is given
// two: a row that repeats another gets none, and neither does somebody who was there (`twice`
// of them). A column of that name is gone on with: what is in it stays. `given` says who has
// a line already, as linesIn() does, the newest last: they keep it, and nobody else gets it.
function withList({ columns, separator, rows }, list, given = []) {
  const name = columns.find(column => column.toLowerCase() === list.name.toLowerCase()) ?? list.name;
  const others = columns.filter(column => column !== name);
  const there = rows.filter(({ values }) => values[name]);
  const met = new Set(there.map(({ values }) => whoseIs(values, others)));
  const taken = new Set(there.map(({ values }) => values[name]));
  const owner = new Map(given.map(([who, line]) => [line, who]));
  const has = new Map([...owner].filter(([line]) => !taken.has(line)).map(([line, who]) => [who, line]));
  const left = list.lines.filter(line => !owner.has(line) && !taken.has(line)).values();
  const got = [];
  let [short, twice] = [0, 0];
  const lineFor = (who) => {
    if (met.has(who)) { twice++; return ''; }
    met.add(who);
    const line = has.get(who) ?? left.next().value;
    if (line) got.push(line); else short++;
    return line ?? '';
  };
  const all = rows.map(({ n, values }) => ({ n, values: { ...values, [name]: values[name] || lineFor(whoseIs(values, others)) } }));
  return { columns: [...new Set([...columns, name])], separator, name, got, short, twice, rows: all };
}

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

// The text of a table: `rows` are objects with a value for each column. A value with any
// separator in it has quotes, or the first line would not say which one is meant. It starts
// with a byte order mark when it needs one: without it Excel shows é as Ã©.
function tableText(columns, rows, separator = ',') {
  const cell = (value) => {
    const plain = String(value ?? '');
    const safe = FORMULA.test(plain) ? `'${plain}` : plain;
    return /["\r\n,;\t]|^\s|\s$/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
  };
  const text = [columns, ...rows.map(row => columns.map(column => row[column]))].map(cells => `${cells.map(cell).join(separator)}\n`).join('');
  return /[^\u0000-\u007f]/.test(text) ? `\ufeff${text}` : text;
}

// Write a table that has the shape readTable gives. An empty line of the table it
// came from keeps its place, so that a row has the same number in both.
function writeTable(file, { columns, separator, rows }, mode) {
  const lines = [];
  for (const { n, values } of rows) lines[n - 2] = values;
  replaceFile(file, tableText(columns, Array.from(lines, values => values || {}), separator), mode);
}

module.exports = { readTable, parseTable, tableText, writeTable, misfit, columnName, readList, linesIn, whoseIs, withList, rowRanges, rowNumbers };
