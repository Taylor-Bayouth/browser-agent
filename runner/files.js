'use strict';

// Two small things done to files in several places of the runner.

const fs = require('fs');

// Write a file whole, so that whoever reads it, and a program cut off half-way,
// finds either the old text or the new one: the new text goes to a file beside
// it, which then takes its place. Readable only by this account, unless `mode`
// says otherwise: goals, settings and tables can be personal.
function replaceFile(file, text, mode = 0o600) {
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, text, { mode, flush: true });
  fs.renameSync(temp, file);
}

// A path nothing has yet: "name", or "name (2)", "name (3)", …
function unusedPath(name, extension = '') {
  let file = `${name}${extension}`;
  for (let n = 2; fs.existsSync(file); n++) file = `${name} (${n})${extension}`;
  return file;
}

module.exports = { replaceFile, unusedPath };
