'use strict';

// Tables: a CSV file as a spreadsheet writes it, read into rows and written
// back. A table goes out the way it came in: the same columns in the same order,
// and the same separator (some countries' spreadsheets use a semicolon).
//
// Reading is strict where a guess would put a value in the wrong column. The
// rows of a table are typed into web pages, so a table that does not add up is
// refused, with the line it goes wrong on, before anything is done with it.
//
// A table can be given a column from a list, a line for each row: promo codes,
// say, of which everyone is to have one of their own.

const fs = require('fs');
const path = require('path');
const { replaceFile } = require('./files');
const { plural } = require('./words');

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

// The records of a CSV text: { line, cells, loose }, where line is the one it starts on,
// and `loose` says of each cell whether it has a space in front and no quotes. (Spaces
// around a cell are not part of it. Those that are stand inside its quotes.)
function records(text, separator) {
  const cell = new RegExp(`(?: *"([^"]*(?:""[^"]*)*)" *|((?!")[^${separator}\\r\\n]*))(${separator}|\\r\\n|\\n|\\r|$)`, 'y');
  const found = [];
  let line = 1;
  let record = { line, cells: [], loose: [] };
  while (cell.lastIndex < text.length || record.cells.length) {
    const match = cell.exec(text);
    if (!match) throw new Error(`line ${record.line} has a quote that is not closed, or text after a closed one`);
    const [all, quoted, plain, end] = match;
    record.cells.push(quoted === undefined ? plain.trim() : quoted.replaceAll('""', '"'));
    record.loose.push(quoted === undefined && /^\s+\S/.test(plain));
    line += all.replace(/\r\n/g, '\n').split(/[\r\n]/).length - 1;
    if (end !== separator) { found.push(record); record = { line, cells: [], loose: [] }; }
    // At the very end there is nothing left to match but the end itself.
    if (cell.lastIndex >= text.length && end !== separator) break;
  }
  return found;
}

// The values of a record, or null when there are more than `width`. Text with commas in it
// and no quotes around it has come apart: in a file whose first line has no spaces after
// its commas (`tidy`), a value that has one in front goes on with the text before it. That
// counts only when the record comes out right then.
function valuesOf({ cells, loose }, { width, separator, tidy }) {
  if (isEmpty(cells.slice(width))) return cells;
  const joined = [];
  for (const [i, cell] of cells.entries()) joined.push(i && loose[i] ? `${joined.pop()}${separator} ${cell}` : cell);
  return tidy && joined.length >= width && isEmpty(joined.slice(width)) ? joined : null;
}

// What a value looks like, to show a person how a line came apart without quoting it.
const kindOf = (value) => (!value.trim() ? 'nothing' : /^\S+@\S+\.\S+$/.test(value) ? 'e-mail address' : /^(https?:\/\/|www\.)\S+$/i.test(value) ? 'link' : /^[\d\s.,$€£%+()/-]+$/.test(value) ? 'number' : 'text');

// Read a table: { columns, separator, rows: [{ n, values }] }. `n` is the number
// a spreadsheet shows beside the row (the header is 1), so that a row named to a
// person is the one they find under that number. Cells missing at the end of a
// row are empty: spreadsheets leave those off.
function readTable(file) {
  const name = path.basename(file);
  const text = textOf(file);
  const separator = separatorOf(text);
  let all;
  try { all = records(text, separator); } catch (err) { throw new Error(`${name}: ${err.message}`); }
  if (!all.length) throw new Error(`${name} is empty`);

  const columns = all[0].cells.map(value => value.trim().replace(/\s+/g, ' '));
  // Empty columns at the end, which spreadsheets like to add.
  while (columns.length && !columns.at(-1) && all.every(({ cells }) => !cells[columns.length - 1]?.trim())) columns.pop();
  const unnamed = columns.indexOf('');
  if (unnamed >= 0) throw new Error(`${name}: column ${unnamed + 1} has no name in the first line`);
  const twice = columns.find((column, i) => columns.findIndex(other => other.toLowerCase() === column.toLowerCase()) < i);
  if (twice) throw new Error(`${name} has two columns named ${twice}`);

  const shape = { width: columns.length, separator, tidy: !all[0].loose.includes(true) };
  const rows = [];
  const wrong = [];
  for (const [i, record] of all.entries()) {
    if (!i || isEmpty(record.cells)) continue;
    const cells = valuesOf(record, shape);
    if (!cells) { wrong.push(record); continue; }
    const values = Object.fromEntries(columns.map((column, c) => {
      const value = cells[c] ?? '';
      return [column, value[0] === "'" && FORMULA.test(value.slice(1)) ? value.slice(1) : value];
    }));
    rows.push({ n: i + 1, values });
  }
  if (wrong.length) {
    const [{ line, cells }] = wrong;
    throw new Error(`${name}: line ${line} has ${cells.length} values, and the first line names ${columns.length} (${columns.join(', ')}). A value with "${separator}" in it needs quotes around it. ` +
      `Line ${line} is: ${cells.slice(0, 20).map(kindOf).join(', ')}. That goes for ${wrong.length} of ${plural(wrong.length + rows.length, 'line')}`);
  }
  return { columns, separator, rows };
}

// What is wrong with the rows of a CSV text, or null. Nothing is put together again here:
// a spreadsheet would not do that either.
function misfit(text) {
  let all;
  try { all = records(text, separatorOf(text)); } catch (err) { return err.message; }
  const [first, ...others] = all;
  const wrong = others.find(({ cells }) => !isEmpty(cells.slice(first.cells.length)));
  return wrong ? `a row has ${wrong.cells.length} values, and the first line names ${first.cells.length}: ${wrong.cells.join(',').slice(0, 80)}` : null;
}

// The lines of a list that is in one or more files: { name, lines }. Of a file with more
// columns it takes the first that is different in every row. What the list is called
// stands over it, or else it is the file's name. (A heading over codes or links has no
// digit in it, as most of those do, and is as long as none of them: "Promotion code".)
// A line that is there twice counts once.
function readList(files) {
  let name = path.parse(files[0]).name.replace(/[\s\d_.()-]+$/, '') || 'line';
  const lines = new Set();
  for (const file of files) {
    const text = textOf(file);
    const rows = records(text, separatorOf(text)).map(({ cells }) => cells).filter(cells => !isEmpty(cells));
    const width = rows.every(cells => cells.length === rows[0].length) ? rows[0]?.length : 0;
    const own = Array.from({ length: width }, (_, c) => c).find(c => new Set(rows.map(cells => cells[c])).size === rows.length) ?? 0;
    const all = width ? rows.map(cells => cells[own]) : text.split(/[\r\n]+/).map(line => line.trim()).filter(Boolean);
    const [first, ...others] = all;
    const codes = others.filter(line => /\d|:\/\//.test(line)).length * 2 > others.length;
    if (codes && !/\d|:\/\//.test(first) && (width > 1 || !others.some(line => line.length === first.length))) name = all.shift();
    for (const line of all) if (line) lines.add(line);
  }
  if (!lines.size) throw new Error(`there is nothing in ${files.map(file => path.basename(file)).join(', ')}`);
  return { name: name.replace(/[{}]/g, ''), lines: [...lines] };
}

// The table with one more column, in which each row has a line of the list to itself, as
// far as they go: { columns, separator, rows, name }. Nobody is given two: a row that
// repeats another gets none, and neither does one with an e-mail address that was there.
function withList({ columns, separator, rows }, list) {
  let { name } = list;
  for (let n = 2; columns.some(column => column.toLowerCase() === name.toLowerCase()); n++) name = `${list.name} ${n}`;
  const left = list.lines.values();
  const met = new Set();
  return {
    columns: [...columns, name], separator, name,
    rows: rows.map(({ n, values }) => {
      const texts = columns.map(column => values[column]);
      const who = texts.find(text => kindOf(text) === 'e-mail address')?.toLowerCase() ?? JSON.stringify(texts);
      const line = met.has(who) ? '' : left.next().value ?? '';
      met.add(who);
      return { n, values: { ...values, [name]: line } };
    }),
  };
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

// The text of a table: `rows` are objects with a value for each column. It
// starts with a byte order mark when it needs one: without it Excel shows é as Ã©.
function tableText(columns, rows, separator = ',') {
  const cell = (value) => {
    const plain = String(value ?? '');
    const safe = FORMULA.test(plain) ? `'${plain}` : plain;
    return safe.includes(separator) || /["\r\n]|^\s|\s$/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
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

module.exports = { readTable, tableText, writeTable, misfit, readList, withList, rowRanges, rowNumbers };
