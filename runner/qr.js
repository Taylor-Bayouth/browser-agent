'use strict';

// A QR code for a short text, so that a phone's camera can open the address
// of the page for watching a run (see ./view.js and Settings on the start
// page) without anyone typing a key off a screen.
//
// Only what an address needs: bytes (not the denser modes for digits or
// capitals), error correction level M, and the sizes the standard calls
// versions 1 to 10, which hold up to 213 bytes. ISO/IEC 18004 is the standard.

// For each version at level M: error-correction codewords in a block, then how
// many blocks there are and the data codewords in each, then how many more
// blocks there are that hold one data codeword more.
const BLOCKS = [null,
  [10, 1, 16, 0], [16, 1, 28, 0], [26, 1, 44, 0], [18, 2, 32, 0], [24, 2, 43, 0],
  [16, 4, 27, 0], [18, 4, 31, 0], [22, 2, 38, 2], [22, 3, 36, 2], [26, 4, 43, 1],
];
// Where the small squares that keep a reader aligned are centred, each way.
const ALIGNMENT = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]];
const MAX_VERSION = BLOCKS.length - 1;

// The eight patterns one of which is laid over the data, so that it has no
// large blank areas and nothing that looks like a corner square.
const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => (x * y) % 2 + (x * y) % 3 === 0,
  (x, y) => ((x * y) % 2 + (x * y) % 3) % 2 === 0,
  (x, y) => ((x + y) % 2 + (x * y) % 3) % 2 === 0,
];

// Multiplication in the field the error correction works in (GF(256), with
// the polynomial x^8 + x^4 + x^3 + x^2 + 1).
function times(a, b) {
  let product = 0;
  for (let bit = 7; bit >= 0; bit--) {
    product = (product << 1) ^ ((product >>> 7) * 0x11d);
    product ^= ((b >>> bit) & 1) * a;
  }
  return product;
}

// The error-correction codewords for one block of data: the remainder of the
// data divided by the polynomial whose roots are the first `count` powers of 2.
function correction(data, count) {
  const divisor = new Array(count).fill(0);
  divisor[count - 1] = 1;
  let root = 1;
  for (let i = 0; i < count; i++) {
    for (let j = 0; j < count; j++) {
      divisor[j] = times(divisor[j], root);
      if (j + 1 < count) divisor[j] ^= divisor[j + 1];
    }
    root = times(root, 2);
  }
  const rest = new Array(count).fill(0);
  for (const byte of data) {
    const factor = byte ^ rest.shift();
    rest.push(0);
    for (let i = 0; i < count; i++) rest[i] ^= times(divisor[i], factor);
  }
  return rest;
}

// The text as the codewords the code carries, in the order they are drawn:
// the data and its error correction, each block's a column at a time. Null
// when the text is longer than the largest size here holds.
function codewords(text) {
  const bytes = [...Buffer.from(String(text), 'utf8')];
  let version = 1;
  const room = (v) => BLOCKS[v][1] * BLOCKS[v][2] + BLOCKS[v][3] * (BLOCKS[v][2] + 1);
  // 4 bits say "bytes", and 8 or 16 say how many.
  const needs = (v) => 4 + (v < 10 ? 8 : 16) + bytes.length * 8;
  while (version <= MAX_VERSION && needs(version) > room(version) * 8) version++;
  if (version > MAX_VERSION) return null;

  const bits = [];
  const put = (value, length) => { for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  put(4, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) put(byte, 8);
  const capacity = room(version) * 8;
  put(0, Math.min(4, capacity - bits.length));
  while (bits.length % 8) bits.push(0);
  // What is left is filled with these two bytes, turn about.
  for (let pad = 0xec; bits.length < capacity; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((byte, bit) => (byte << 1) | bit, 0));

  const [extra, short, size, long] = BLOCKS[version];
  const blocks = [];
  for (let i = 0, at = 0; i < short + long; i++) {
    const length = size + (i < short ? 0 : 1);
    const block = data.slice(at, at + length);
    blocks.push({ data: block, extra: correction(block, extra) });
    at += length;
  }
  const out = [];
  for (let i = 0; i <= size; i++) for (const block of blocks) if (i < block.data.length) out.push(block.data[i]);
  for (let i = 0; i < extra; i++) for (const block of blocks) out.push(block.extra[i]);
  return { version, bytes: out };
}

// How hard a finished pattern would be to read, by the standard's four rules:
// the pattern with the lowest score is the one that is used.
function penalty(grid) {
  const size = grid.length;
  let score = 0;
  const lines = [];
  for (let i = 0; i < size; i++) lines.push(grid[i], grid.map(row => row[i]));
  for (const line of lines) {
    // Five or more in a row of one colour.
    for (let i = 1, run = 1; i <= size; i++) {
      if (i < size && line[i] === line[i - 1]) { run++; continue; }
      if (run >= 5) score += run - 2;
      run = 1;
    }
    // Anything that looks like the middle of a corner square.
    const drawn = line.join('');
    for (const like of ['10111010000', '00001011101']) {
      for (let at = drawn.indexOf(like); at >= 0; at = drawn.indexOf(like, at + 1)) score += 40;
    }
  }
  // Squares of four of one colour.
  for (let y = 0; y < size - 1; y++) {
    for (let x = 0; x < size - 1; x++) {
      const colour = grid[y][x];
      if (colour === grid[y][x + 1] && colour === grid[y + 1][x] && colour === grid[y + 1][x + 1]) score += 3;
    }
  }
  // Far from half dark, half light.
  const dark = grid.reduce((sum, row) => sum + row.reduce((a, b) => a + b, 0), 0);
  score += (Math.ceil(Math.abs(dark * 20 - size * size * 10) / (size * size)) - 1) * 10;
  return score;
}

// The code for `text`: its rows from the top, each a string of '1' (a dark
// square) and '0' (a light one). The blank margin a reader needs around it
// (four squares wide) is for whoever draws it. Null when the text is too long.
function qrCode(text) {
  const coded = codewords(text);
  if (!coded) return null;
  const { version, bytes } = coded;
  const size = 17 + 4 * version;
  const grid = Array.from({ length: size }, () => new Array(size).fill(0));
  // The squares that are part of the frame, and never carry data.
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
  const frame = (x, y, dark) => { grid[y][x] = dark ? 1 : 0; fixed[y][x] = true; };

  // The two dotted lines that give a reader the size of a square.
  for (let i = 0; i < size; i++) { frame(6, i, i % 2 === 0); frame(i, 6, i % 2 === 0); }
  // The three corner squares, each with a light border.
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        const ring = Math.max(Math.abs(dx), Math.abs(dy));
        if (x >= 0 && x < size && y >= 0 && y < size) frame(x, y, ring !== 2 && ring !== 4);
      }
    }
  }
  // The small squares, wherever a corner square is not.
  const centres = ALIGNMENT[version];
  centres.forEach((cy, i) => centres.forEach((cx, j) => {
    const last = centres.length - 1;
    if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) frame(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }));
  // Which size this is, twice, from version 7 up: 6 bits and 12 that correct them.
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i++) rest = (rest << 1) ^ ((rest >>> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i++) {
      const dark = (bits >>> i) & 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      frame(a, b, dark);
      frame(b, a, dark);
    }
  }
  // How it is corrected and which mask it has, twice: 5 bits and 10 that
  // correct them. Level M is 00.
  const format = (mask) => {
    let rest = mask;
    for (let i = 0; i < 10; i++) rest = (rest << 1) ^ ((rest >>> 9) * 0x537);
    const bits = ((mask << 10) | rest) ^ 0x5412;
    const bit = (i) => (bits >>> i) & 1;
    for (let i = 0; i <= 5; i++) frame(8, i, bit(i));
    frame(8, 7, bit(6));
    frame(8, 8, bit(7));
    frame(7, 8, bit(8));
    for (let i = 9; i < 15; i++) frame(14 - i, 8, bit(i));
    for (let i = 0; i < 8; i++) frame(size - 1 - i, 8, bit(i));
    for (let i = 8; i < 15; i++) frame(8, size - 15 + i, bit(i));
    frame(8, size - 8, true);
  };
  format(0);   // marks its squares as the frame's, before the data goes around them

  // The data: up and down the code in strips two squares wide, from the
  // bottom right, around everything that is the frame's.
  let at = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const y = ((right + 1) & 2) === 0 ? size - 1 - step : step;
        if (fixed[y][x]) continue;
        if (at < bytes.length * 8) grid[y][x] = (bytes[at >>> 3] >>> (7 - (at & 7))) & 1;
        at++;
      }
    }
  }

  // Each mask in turn; the one that reads best stays.
  const flip = (mask) => {
    for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fixed[y][x] && MASKS[mask](x, y)) grid[y][x] ^= 1;
  };
  let best = 0;
  let least = Infinity;
  for (let mask = 0; mask < MASKS.length; mask++) {
    flip(mask);
    format(mask);
    const score = penalty(grid);
    if (score < least) { least = score; best = mask; }
    flip(mask);
  }
  flip(best);
  format(best);
  return grid.map(row => row.join(''));
}

module.exports = { qrCode };
