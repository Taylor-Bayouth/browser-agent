'use strict';

// The settings file (.env), changed in place: the start page's Settings writes
// what the person chose into the same file the `browser-agent` command reads,
// so there is one place the settings live.
//
// Only the lines of the settings that change are touched. Every other line, a
// comment or a setting this program does not know, stays as it was. The file
// is written whole to a new file that then takes the old one's place, readable
// only by this account: it holds the API key.

const fs = require('fs');
const { parseEnv } = require('util');

// A value as a line of the file holds it: plain when it can be, in quotes when
// it has a space, a # or a quote in it.
function written(value) {
  if (/^[\w./:@%+,-]*$/.test(value)) return value;
  // In double quotes a backslash-n would be read back as a line break.
  for (const quote of ["'", '"', '`']) {
    if (!value.includes(quote) && !(quote === '"' && value.includes('\\'))) return `${quote}${value}${quote}`;
  }
  throw new Error('that value cannot be kept in the settings file: it uses every kind of quote');
}

// Set, or with an empty value take out, each setting named in `changes`
// ({ NAME: value }) in the file, which is made if it is not there. A setting
// that the file has switched off as a comment ("# NAME=…", as in .env.example)
// takes that line's place. Throws, and writes nothing, when a value could not
// be read back from the file as it was given.
function saveSettings(file, changes) {
  let target = file;
  let text = '';
  try {
    target = fs.realpathSync(file);   // a link to the file is followed, not replaced
    text = fs.readFileSync(target, 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw new Error(`the settings in ${file} could not be read: ${err.message}`);
  }
  const lines = text.split('\n');
  for (const [name, given] of Object.entries(changes)) {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error(`"${name}" is not the name of a setting`);
    const value = given == null ? '' : String(given);
    if (/[\r\n]/.test(value)) throw new Error('a setting is one line');
    const on = new RegExp(`^\\s*(?:export\\s+)?${name}\\s*=`);
    const at = lines.flatMap((line, i) => (on.test(line) ? [i] : []));
    // A name set twice is left set once.
    for (const i of at.slice(1).reverse()) lines.splice(i, 1);
    if (!value) {
      if (at.length) lines.splice(at[0], 1);
      continue;
    }
    const line = `${name}=${written(value)}`;
    const off = lines.findIndex(l => new RegExp(`^\\s*#\\s*(?:export\\s+)?${name}\\s*=`).test(l));
    if (at.length) lines[at[0]] = line;
    else if (off >= 0) lines[off] = line;
    else if (lines.at(-1) === '') lines.splice(lines.length - 1, 0, line);
    else lines.push(line);
  }
  const next = lines.join('\n').replace(/\n*$/, '\n');
  const read = parseEnv(next);
  for (const [name, given] of Object.entries(changes)) {
    const value = given == null ? '' : String(given);
    if ((read[name] ?? '') !== value) throw new Error(`the value for ${name} cannot be kept in the settings file as it was typed`);
  }
  const temp = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temp, next, { mode: 0o600 });
  fs.renameSync(temp, target);
}

module.exports = { saveSettings };
