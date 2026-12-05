'use strict';

// Where screenshots and downloads are written.
//
// File names can come from a URL the page supplied, so they are untrusted: each
// one is reduced to a plain base name, kept inside the output directory, and
// never allowed to overwrite a file that is already there.

const fs = require('fs');
const path = require('path');

// The longest single file name common filesystems accept (APFS, ext4, NTFS), in
// bytes. Names are shortened to fit, keeping the extension.
const MAX_NAME_BYTES = 255;

function byteLength(s) {
  return Buffer.byteLength(s, 'utf8');
}

// Cut `s` from the end until it fits in `maxBytes`, without splitting a
// character. A character is at least one byte, so anything past `maxBytes`
// characters is dropped in one step first: a page can supply a name of any
// length, and trimming it one character at a time would stall.
function fitBytes(s, maxBytes) {
  const chars = Array.from(s.slice(0, maxBytes));
  while (chars.length && byteLength(chars.join('')) > maxBytes) chars.pop();
  return chars.join('');
}

// Reduce an arbitrary string to a safe base name: no directory part, no control
// or reserved characters, no invisible format characters, no leading dots
// (hidden files, "." and ".."), and
// short enough for the filesystem — with room left for a "-N" de-duplication
// suffix (`reserveBytes`).
function safeName(name, fallback = 'file', reserveBytes = 0) {
  let base = String(name ?? '').replace(/\\/g, '/');
  base = base.slice(base.lastIndexOf('/') + 1);
  // eslint-disable-next-line no-control-regex
  base = base
    .replace(/\p{Cf}/gu, '')                          // invisible format characters, e.g. text-direction overrides that disguise an extension
    .replace(/[\u0000-\u001f\u007f<>:"|?*]/g, '_')
    .replace(/^[.\s]+/, '')
    .replace(/[.\s]+$/, '');
  if (!base) base = fallback;
  const budget = MAX_NAME_BYTES - reserveBytes;
  if (byteLength(base) > budget) {
    const ext = path.extname(base);
    const extFits = ext && byteLength(ext) < budget;
    base = extFits ? fitBytes(base.slice(0, -ext.length), budget - byteLength(ext)) + ext : fitBytes(base, budget);
  }
  return base;
}

// Write `data` into `dir` under a name derived from `name`, creating the
// directory if needed. If the name is taken, "-2", "-3", … is added before the
// extension. Returns the absolute path written.
function writeOutput(dir, name, data) {
  const root = path.resolve(dir);
  fs.mkdirSync(root, { recursive: true });
  // Room for a suffix as long as the number of files that could already exist.
  const reserve = byteLength(`-${fs.readdirSync(root).length + 2}`);
  const base = safeName(name, 'file', reserve);
  const ext = path.extname(base);
  const stem = ext ? base.slice(0, -ext.length) : base;
  for (let n = 1; ; n++) {
    const candidate = path.join(root, n === 1 ? base : `${stem}-${n}${ext}`);
    // Belt and braces: safeName already removed every directory part.
    if (path.dirname(candidate) !== root) throw new Error(`refusing to write outside ${root}`);
    try {
      // 'wx' fails if the file exists, so a concurrent writer can't be overwritten.
      fs.writeFileSync(candidate, data, { flag: 'wx' });
      return candidate;
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;
    }
  }
}

// An error from the file system names the file by where it is on this disk
// (its path and dest). A model is told a file's name, never its location: this
// is the error's message with each such path cut down to the name.
function withoutLocation(err) {
  return [err?.path, err?.dest].filter(p => typeof p === 'string' && p)
    .reduce((text, p) => text.split(p).join(path.basename(p)), String(err?.message || err));
}

module.exports = { writeOutput, safeName, withoutLocation };
