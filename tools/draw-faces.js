#!/usr/bin/env node
'use strict';

// Draws assets/faces.svg, the picture of the faces in the README, from the
// faces themselves (lib/faces.js):
//
//   node tools/draw-faces.js
//
// Run it again when a face is added or changed; a test fails until the picture
// has every face there is.

const fs = require('fs');
const path = require('path');
const { SIZE, COLORS, GROUND, BODY, EYES, FACE_WORDS } = require('../lib/faces');

const ACROSS = 6;
const FACE = 88;          // px a side
const CELL = { w: 148, h: 146 };

function drawFaces() {
  const names = Object.keys(EYES);
  const face = (name, i) => {
    const x = (i % ACROSS) * CELL.w + (CELL.w - FACE) / 2;
    const y = Math.floor(i / ACROSS) * CELL.h + 8;
    return `  <g transform="translate(${x} ${y})"><use href="#tile"/><path fill="${COLORS.ground}" transform="scale(${FACE / SIZE})" d="${EYES[name]}"/>` +
      `<text x="${FACE / 2}" y="${FACE + 24}">${FACE_WORDS[name]}</text></g>`;
  };
  const w = CELL.w * ACROSS;
  const h = Math.ceil(names.length / ACROSS) * CELL.h - 8;
  // The words are a middle grey, which can be read on a white page and on a dark one.
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="The faces of Browser Agent: ${names.map(name => FACE_WORDS[name].toLowerCase()).join(', ')}">
  <style>text { font: 13px -apple-system, "Segoe UI", system-ui, sans-serif; text-anchor: middle; fill: #6e7f82; }</style>
  <defs><g id="tile"><g transform="scale(${FACE / SIZE})"><path fill="${COLORS.ground}" d="${GROUND}"/><path fill="${COLORS.body}" d="${BODY}"/></g></g></defs>
${names.map(face).join('\n')}
</svg>
`;
}

if (require.main === module) {
  const file = path.join(__dirname, '..', 'assets', 'faces.svg');
  fs.writeFileSync(file, drawFaces());
  console.error(`drew ${Object.keys(EYES).length} faces in ${path.relative(process.cwd(), file)}`);
}

module.exports = { drawFaces };
