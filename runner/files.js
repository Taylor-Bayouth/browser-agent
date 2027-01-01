'use strict';

// The folder of a run and the files in it: what the folder is called and holds,
// the model's file tools, the notes that runs share, and two things done to files
// in several places.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { safeName } = require('../lib/output');
const { clean, oneLine, plural } = require('./words');

const LOG_NAME = 'run.log';        // the runner's own files in the folder; the model cannot touch them (see ./log.js)
const VERBOSE_NAME = 'verbose.log';
const LIST_LIMIT = 200;            // files named in one list_files answer
const READ_LIMIT = 20000;          // characters of a file shown to the model at once
// How the shortened copy of saved text ends (see KEEP_WRITTEN in ./index.js). A
// model once copied such a copy out of its history into a file, marker and all,
// then took the cut-off text for writes being truncated and rewrote its finished
// report from memory; a write that carries this marker is refused.
const SHORTENED_MARK = 'the file has all of it; only this copy is shortened';

// Write a file whole, so that whoever reads it, and a program cut off half-way,
// finds either the old text or the new one: the new text goes to a file beside
// it, which then takes its place. Readable only by this account, unless `mode`
// says otherwise: goals, settings and tables can be personal.
function replaceFile(file, text, mode = 0o600) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { mode, flush: true });
  fs.renameSync(temp, file);
}

// A part of a file, as text: `length` bytes from `from` on.
function partOf(file, from, length) {
  const fd = fs.openSync(file, 'r');
  try {
    const bytes = Buffer.alloc(length);
    return bytes.subarray(0, fs.readSync(fd, bytes, 0, length, from)).toString('utf8');
  } finally { fs.closeSync(fd); }
}

// The process that a file was written by, if it is still running, or null. A
// file from before the Mac was last started says nothing: the numbers begin again.
function writerOf(file) {
  try {
    if (fs.statSync(file).mtimeMs < Date.now() - os.uptime() * 1000) return null;
    const pid = Number(fs.readFileSync(file, 'utf8'));
    if (!(pid > 0)) return null;
    try { process.kill(pid, 0); } catch (err) { if (err.code !== 'EPERM') return null; }
    return pid;
  } catch { return null; }   // it is gone
}

// A path nothing has yet: "name", or "name (1)", "name (2)", …. The number is one more
// than the highest there, so a higher one is later even when some were deleted. (Whether
// a name is there is asked of the file system: to a Mac, Prices and prices are one.)
function unusedPath(name, extension = '') {
  const numbered = (n) => `${name}${n ? ` (${n})` : ''}${extension}`;
  let there = [];
  try { there = fs.readdirSync(path.dirname(name)); } catch { /* that folder is not there yet */ }
  const numbers = new Set([0, ...there.map(other => Number(/ \((\d{1,9})\)(?=[^()]*$)/.exec(other)?.[1] ?? 0))]);
  return numbered(Math.max(-1, ...[...numbers].filter(n => fs.existsSync(numbered(n)))) + 1);
}

// A path as a person writes it: a leading ~ is the home folder.
const expandHome = (place) => (place === '~' || place.startsWith('~/') ? path.join(os.homedir(), place.slice(1)) : place);

// The folder new runs go in: BROWSER_AGENT_RUNS_DIR, or runs/ in the working folder.
const runsFolder = (env = process.env) => path.resolve(expandHome(env.BROWSER_AGENT_RUNS_DIR || 'runs'));

// Whether a folder is a job's (./job.js), whose runs have folders of their own
// inside it. A run may well save a job.json of its own, next to its log.
const JOB_FILE = 'job.json';
const isJob = (dir) => fs.existsSync(path.join(dir, JOB_FILE)) && !fs.existsSync(path.join(dir, LOG_NAME));

// The files of a run, without the runner's logs.
function filesIn(dir) {
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name !== LOG_NAME && entry.name !== VERBOSE_NAME && !entry.name.startsWith('.'))
    .map(entry => entry.name)
    .sort();
}

// How many files there are and of which types, from their names: the first
// line of a list_files answer, and the folder line of the status.
function folderCount(names) {
  const types = new Map();
  for (const name of names) {
    const type = path.extname(name).toLowerCase() || '(no extension)';
    types.set(type, (types.get(type) || 0) + 1);
  }
  const byType = [...types].sort((a, b) => b[1] - a[1]);
  const shownTypes = byType.slice(0, 12).map(([type, n]) => `${n} ${type}`);
  if (byType.length > 12) shownTypes.push(`${byType.slice(12).reduce((sum, [, n]) => sum + n, 0)} of other types`);
  return `${plural(names.length, 'file')}: ${shownTypes.join(', ')}`;
}

// A name for a folder or a file: the first words of a text, for example "Book a table at Nopa".
function titleOf(text, most = 50) {
  const words = text.normalize('NFC').replace(/\bhttps?:\/\/(www\.)?/gi, '').replace(/[^\p{L}\p{M}\p{N}'&+-]+/gu, ' ').trim();
  return words.length > most ? words.slice(0, most + 1).replace(/\s+\S*$/, '') || words.slice(0, most) : words;
}
// A new folder for a run or a job, under runsDir. When a run was is in its log, and the start
// page sorts by that.
const newRunDir = (goal, runsDir = 'runs') => unusedPath(path.join(runsDir, titleOf(goal) || 'Run'));
// A table that gets more columns is named by them, which is what sets it apart from the one
// it comes from: "Products with price", and then "Products with price and text". (Where that
// gets long, what was added before is left out: "Products with sent".)
function withMore(name, columns) {
  const most = 70;
  const [, first, had] = /^(.*?)(?: with (.+))?$/s.exec(name);
  const all = [had, ...columns].filter(Boolean).join(' and ');
  return `${titleOf(first) || 'Table'} with ${titleOf(all.length > most ? columns.join(' and ') : all, most) || 'more'}`;
}

const lineCount = (text) => (text ? text.replace(/\n$/, '').split('\n').length : 0);
const sizeOf = (bytes) => (bytes < 1024 ? `${bytes} bytes` : bytes < 1048576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1048576).toFixed(1)} MB`);

// Whether two paths lead to one file, asked of the file system and not of how
// the names are spelled: on a Mac, Run.log and run.log are the same file.
function sameFile(a, b) {
  try {
    const [x, y] = [fs.statSync(a, { bigint: true }), fs.statSync(b, { bigint: true })];
    return x.dev === y.dev && x.ino === y.ino;
  } catch { return false; }   // one of them is not there, so they are not one file
}

// Whether a file's last line is unfinished: it is there and holds something, and
// does not end in a line break.
function endsMidLine(file) {
  const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
  return Boolean(size) && partOf(file, size - 1, 1) !== '\n';
}

// The four file tools. Each returns its answer, or throws an Error whose message
// is worded for the model. An answer that goes out of date comes with what the
// conversation needs to cut it back (see show() in ./conversation.js), and with
// the few words of it that go into the log. `onWrite(name, lines, replaced)`
// hears of every file written, with its line count afterwards.
function fileTools(dir, onWrite) {
  const { misfit } = require('./table');   // (here, because that writes tables with replaceFile)
  const locate = (name) => {
    if (typeof name !== 'string' || !name || safeName(name, '') !== name) {
      throw new Error(`"${name}" is not a plain file name. Files live directly in the working folder: use a name such as kettles-under-100.csv`);
    }
    const file = path.join(dir, name);
    // The logs by any spelling (sameFile), and by their own names before they exist.
    for (const log of [LOG_NAME, VERBOSE_NAME]) if (name === log || sameFile(file, path.join(dir, log))) throw new Error(`${log} is the runner's own log; use another name`);
    // Only plain files are the model's: not a folder (the pictures of a burst
    // are in one), and not a link, which could lead out of the working folder.
    const there = fs.lstatSync(file, { throwIfNoEntry: false });
    if (there && !there.isFile()) throw new Error(`"${name}" is not a file in the working folder (it is ${there.isDirectory() ? 'a folder' : 'something else'}); use another name`);
    return file;
  };
  const text = (value) => {
    if (typeof value !== 'string') throw new Error('text must be a string');
    if (value.includes(SHORTENED_MARK)) {
      throw new Error('this text holds a shortened copy from your history (it ends in "… more characters: ' + SHORTENED_MARK + '"), not the real text. ' +
        'The file has the real text: read it with read_file (from_line for a long one) and write from that');
    }
    return value;
  };
  // A row whose columns nobody can tell apart later is refused while the model still has it
  // at hand. `under` is the first line it goes under, when that is in the file already.
  const mustAddUp = (name, body, under = '') => {
    const wrong = /\.csv$/i.test(name) && misfit(`${under}${body}`);
    if (wrong) throw new Error(`nothing was written: ${wrong}\nPut quotes around every value that has a comma in it, such as "Oslo, Norway", and send it again`);
  };
  // Versions a rewrite replaced, kept in .versions/ in the folder (not listed
  // among the files), so no write_file can lose work: NAME.1, NAME.2, …
  const versions = path.join(dir, '.versions');
  const versionPath = (name, n) => path.join(versions, `${name}.${n}`);
  const keepVersion = (name, file) => {
    fs.mkdirSync(versions, { recursive: true });
    let n = 1;
    while (fs.existsSync(versionPath(name, n))) n++;
    fs.copyFileSync(file, versionPath(name, n));
    return n;
  };
  return {
    write_file({ name, text: body }) {
      const file = locate(name);
      mustAddUp(name, text(body));
      // Replacing a file keeps what it held, and says how much changes.
      const had = fs.existsSync(file) ? lineCount(fs.readFileSync(file, 'utf8')) : null;
      const kept = had !== null ? keepVersion(name, file) : null;
      fs.writeFileSync(file, body);
      const lines = lineCount(body);
      onWrite(name, lines, kept !== null);
      if (kept === null) return `wrote ${name} (${plural(lines, 'line')})`;
      return `replaced ${name}: it had ${plural(had, 'line')}, now ${lines}. The version it replaced is kept: read_file with version ${kept} reads it`;
    },
    append_file({ name, text: body }) {
      const file = locate(name);
      const added = text(body).endsWith('\n') ? body : `${body}\n`;
      const [first] = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/[\r\n]/) : [];
      mustAddUp(name, added, first && `${first}\n`);
      // What is added starts on a line of its own: a file left in the middle of
      // a line (a header written without a line break after it) is given the
      // break first, so a first row is never joined to the header.
      fs.appendFileSync(file, endsMidLine(file) ? `\n${added}` : added);
      const lines = lineCount(fs.readFileSync(file, 'utf8'));
      onWrite(name, lines, false);
      return `added ${plural(lineCount(added), 'line')} to ${name} (now ${plural(lines, 'line')})`;
    },
    // Bounded: the count and the types cover every file, the names stop at
    // LIST_LIMIT, so a folder of thousands is still a short answer.
    list_files() {
      const names = filesIn(dir);
      const lines = names.slice(0, LIST_LIMIT).map(name => {
        let size = '';
        try { size = ` (${sizeOf(fs.statSync(path.join(dir, name)).size)})`; } catch { /* gone since it was listed */ }
        return `${clean(name).slice(0, 120)}${size}`;
      });
      if (names.length > LIST_LIMIT) lines.push(`… and ${names.length - LIST_LIMIT} more, not named here`);
      const count = names.length ? folderCount(names) : 'the working folder is empty';
      return {
        text: [count, ...lines].join('\n'), logged: `listed the folder: ${count}`,
        kind: 'folder', short: `ok: ${count} (an older listing of the folder; list_files again for the current one)`,
      };
    },
    // A long file is read in parts, by whole lines, as many as READ_LIMIT
    // characters hold; the answer says which lines it shows and where to go on.
    read_file({ name, from_line: fromLine, version }) {
      let file = locate(name);
      if (version != null) {
        if (!Number.isInteger(version) || version < 1 || !fs.existsSync(versionPath(name, version))) throw new Error(`there is no version ${version} of ${name}`);
        file = versionPath(name, version);
      } else if (!fs.existsSync(file)) {
        const have = filesIn(dir);
        throw new Error(`there is no ${name} in the working folder${have.length ? ` (it holds: ${have.join(', ')})` : ' (it is empty)'}`);
      }
      const body = fs.readFileSync(file, 'utf8');
      if (body.includes('\u0000')) throw new Error(`${name} is not a text file`);
      const start = Number.isInteger(fromLine) && fromLine > 1 ? fromLine : 1;
      const answer = (text) => ({
        text, logged: `read ${name}`,
        kind: 'file', of: version == null ? name : `${name}, version ${version}`, part: start, short: `ok: read ${name} here before (shortened since; read it again to see it)`,
      });
      if (start === 1 && body.length <= READ_LIMIT) return answer(body || '(the file is empty)');
      const all = body.replace(/\n$/, '').split('\n');
      if (start > all.length) throw new Error(`${name} has only ${plural(all.length, 'line')}`);
      const shown = [];
      let used = 0;
      for (let i = start - 1; i < all.length; i++) {
        if (shown.length && used + all[i].length + 1 > READ_LIMIT) break;
        shown.push(all[i]);
        used += all[i].length + 1;
      }
      const end = start + shown.length - 1;
      const more = end < all.length ? `; read_file with from_line ${end + 1} for the rest` : '';
      return answer(`${shown.join('\n')}\n… (lines ${start}–${end} of ${all.length}${more})`);
    },
  };
}

// Notes that runs share (opts.notes): a text file with a line for each, which
// the user can read and change too. The newest NOTES_SHOWN count, so a note that
// turns out wrong is put right by a newer one and in time drops out of sight. A
// note may repeat what a web page said, and reaches every later run, so it is
// kept to one short line.
const NOTES_SHOWN = 30;
const NOTE_LIMIT = 300;            // characters of one note
function readNotes(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { /* none yet */ }
  return text.split('\n').map(line => line.replace(/^\s*[-*]\s+/, '').trim()).filter(line => line && !line.startsWith('#')).slice(-NOTES_SHOWN);
}
function addNote(file, note) {
  const line = oneLine(note).slice(0, NOTE_LIMIT);
  if (!line) throw new Error('note must say something');
  if (readNotes(file).includes(line)) return 'the notes have that already';
  fs.appendFileSync(file, `${endsMidLine(file) ? '\n' : ''}- ${line}\n`);
  return 'added to the notes';
}

module.exports = { LOG_NAME, VERBOSE_NAME, JOB_FILE, LIST_LIMIT, SHORTENED_MARK, replaceFile, partOf, writerOf, unusedPath, expandHome, runsFolder, isJob, newRunDir, withMore, filesIn, folderCount, fileTools, readNotes, addNote };
