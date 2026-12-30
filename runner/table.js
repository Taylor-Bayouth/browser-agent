'use strict';

// Tables: a CSV file as a spreadsheet writes it, read into rows and written
// back. A table goes out the way it came in: the same columns in the same order,
// and the same separator (some countries' spreadsheets use a semicolon).
//
// Reading is strict where a guess would put a value in the wrong column. The
// rows of a table are typed into web pages, so a table that does not add up is
// refused, with the line it goes wrong on, before anything is done with it.

const fs = require('fs');
const path = require('path');
const { replaceFile } = require('./files');

// A cell a spreadsheet would run as a formula. What a job fills in comes from
// web pages, and its table is made to be opened in a spreadsheet, so such a cell
// is written with an apostrophe in front, which is taken off again on reading.
// (A phone number such as +1 (555) 010 is not one, and neither is @name.)
const FORMULA = /^(?:=|[+\-@].*[a-z]\()/is;

// The records of a CSV text: { line, cells }, where line is the one it starts on.
function records(text, separator) {
  const cell = new RegExp(`(?:"([^"]*(?:""[^"]*)*)"|((?!")[^${separator}\\r\\n]*))(${separator}|\\r\\n|\\n|\\r|$)`, 'y');
  const found = [];
  let line = 1;
  let record = { line, cells: [] };
  while (cell.lastIndex < text.length || record.cells.length) {
    const match = cell.exec(text);
    if (!match) throw new Error(`line ${record.line} has a quote that is not closed, or text after a closed one`);
    const [all, quoted, plain, end] = match;
    record.cells.push(quoted === undefined ? plain : quoted.replaceAll('""', '"'));
    line += all.replace(/\r\n/g, '\n').split(/[\r\n]/).length - 1;
    if (end !== separator) { found.push(record); record = { line, cells: [] }; }
    // At the very end there is nothing left to match but the end itself.
    if (cell.lastIndex >= text.length && end !== separator) break;
  }
  return found;
}

// Read a table: { columns, separator, rows: [{ n, values }] }. `n` is the number
// a spreadsheet shows beside the row (the header is 1), so that a row named to a
// person is the one they find under that number. Cells missing at the end of a
// row are empty: spreadsheets leave those off.
function readTable(file) {
  const name = path.basename(file);
  const bytes = fs.readFileSync(file);
  if (bytes.subarray(0, 2).toString('latin1') === 'PK') throw new Error(`${name} is a spreadsheet, not a CSV file: export it as CSV (UTF-8)`);
  let text;
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { text = '\u0000'; }
  if (text.includes('\u0000')) throw new Error(`${name} is not UTF-8 text: save it as CSV (UTF-8), or letters such as é would come out wrong`);

  // The separator is the one the header has most of, outside quotes.
  const header = text.replace(/"[^"]*"/g, '').split(/[\r\n]/)[0];
  const separator = [',', ';', '\t'].sort((a, b) => header.split(b).length - header.split(a).length)[0];
  let all;
  try { all = records(text, separator); } catch (err) { throw new Error(`${name}: ${err.message}`); }
  if (!all.length) throw new Error(`${name} is empty`);

  const isEmpty = (cells) => cells.every(value => !value.trim());
  const columns = all[0].cells.map(value => value.trim().replace(/\s+/g, ' '));
  // Empty columns at the end, which spreadsheets like to add.
  while (columns.length && !columns.at(-1) && all.every(({ cells }) => !cells[columns.length - 1]?.trim())) columns.pop();
  const unnamed = columns.indexOf('');
  if (unnamed >= 0) throw new Error(`${name}: column ${unnamed + 1} has no name in the first line`);
  const twice = columns.find((column, i) => columns.findIndex(other => other.toLowerCase() === column.toLowerCase()) < i);
  if (twice) throw new Error(`${name} has two columns named ${twice}`);

  const rows = [];
  for (const [i, { line, cells }] of all.entries()) {
    if (!i || isEmpty(cells)) continue;
    if (!isEmpty(cells.slice(columns.length))) {
      throw new Error(`${name}: line ${line} has ${cells.length} values, and the first line names ${columns.length}. A value with "${separator}" in it needs quotes around it`);
    }
    const values = Object.fromEntries(columns.map((column, c) => {
      const value = cells[c] ?? '';
      return [column, value[0] === "'" && FORMULA.test(value.slice(1)) ? value.slice(1) : value];
    }));
    rows.push({ n: i + 1, values });
  }
  return { columns, separator, rows };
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

module.exports = { readTable, tableText, writeTable, rowRanges, rowNumbers };
