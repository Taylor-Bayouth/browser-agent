'use strict';

// Did the page change in a way its text does not show? A video that moved on a
// frame, a map that panned, a canvas game, a picture that swapped: the page's
// listing (and so its hash) reads the same, and an action that did something
// was reported as "the page did not change".
//
// So the controller also looks: a small picture of the visible page before an
// action and after it, compared pixel by pixel. Not a hash of the picture — a
// hash changes when one pixel does, so a blinking text cursor or a spinner
// would count as a change every time. Instead it says what share of the
// picture changed, and a share under CHANGED counts as no change.
//
// The pictures are taken through the same connection as the reading (CDP's
// Page.captureScreenshot of the visible page, never beyond it, which a page
// could notice), are PNG so equal pixels compare equal, and never leave this
// process: they are not saved and not shown to the model.

const zlib = require('zlib');

// Measured on real pages: a blinking text cursor changes 0.002–0.006% of the
// picture at any width from 320 to 960 pixels; one frame step of a near-still
// video, 0–0.06% (consecutive frames are nearly the same picture: catching
// single frames is what capture_burst is for); a 10-second jump in a video,
// 42%. At 320 pixels across an idle video page showed 0.12% of noise that 480
// did not, so 480.
const GLANCE_WIDTH = 480;     // pixels across
const PIXEL_STEP = 24;        // a pixel has changed when a channel moved more than this (of 255)
const CHANGED = 0.002;        // a picture has changed when more than this share of its pixels did: 40 times a caret
const GLANCE_TIMEOUT_MS = 3000;

// Decode a PNG as Chrome writes it: 8 bits per channel, RGB or RGBA, not
// interlaced. Returns { width, height, rgba } or throws.
function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 8 || buf.readUInt32BE(0) !== 0x89504e47) throw new Error('not a PNG');
  let width = 0, height = 0, depth = 0, colorType = 0, interlace = 0;
  const data = [];
  for (let at = 8; at + 8 <= buf.length;) {
    const length = buf.readUInt32BE(at);
    const type = buf.toString('latin1', at + 4, at + 8);
    const body = buf.subarray(at + 8, at + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0); height = body.readUInt32BE(4);
      depth = body[8]; colorType = body[9]; interlace = body[12];
    } else if (type === 'IDAT') data.push(body);
    else if (type === 'IEND') break;
    at += 12 + length;
  }
  if (depth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) {
    throw new Error(`a PNG this does not read (bit depth ${depth}, colour type ${colorType}, interlace ${interlace})`);
  }
  const channels = colorType === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(data));
  const stride = width * channels;
  if (raw.length < height * (stride + 1)) throw new Error('a PNG that ends before its last row');
  const rgba = Buffer.alloc(width * height * 4);
  const none = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const base = y * (stride + 1);
    const filter = raw[base];
    // Each row is undone where it sits in `raw`, from the row above it (already
    // undone); one loop per filter type, not a test of the type on every byte.
    // Writing past 255 into a Uint8Array wraps, which is what PNG wants.
    const line = raw.subarray(base + 1, base + 1 + stride);
    const prev = y ? raw.subarray(base - stride, base) : none;
    if (filter === 1) {
      for (let x = channels; x < stride; x++) line[x] += line[x - channels];
    } else if (filter === 2) {
      for (let x = 0; x < stride; x++) line[x] += prev[x];
    } else if (filter === 3) {
      for (let x = 0; x < channels; x++) line[x] += prev[x] >> 1;
      for (let x = channels; x < stride; x++) line[x] += (line[x - channels] + prev[x]) >> 1;
    } else if (filter === 4) {
      for (let x = 0; x < channels; x++) line[x] += prev[x];
      for (let x = channels; x < stride; x++) {
        const left = line[x - channels], up = prev[x], corner = prev[x - channels];
        const p = left + up - corner;
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - corner);
        line[x] += pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
      }
    } else if (filter !== 0) {
      throw new Error(`a PNG row with an unknown filter type (${filter})`);
    }
    if (channels === 4) rgba.set(line, y * width * 4);
    else {
      for (let x = 0, o = y * width * 4, i = 0; x < width; x++, o += 4, i += 3) {
        rgba[o] = line[i]; rgba[o + 1] = line[i + 1]; rgba[o + 2] = line[i + 2]; rgba[o + 3] = 255;
      }
    }
  }
  return { width, height, rgba };
}

// Shrink a decoded picture to `across` pixels wide by averaging the pixels that
// fall in each new one (a box filter), the way a browser scales an image down.
// Picking every Nth pixel instead would miss a one-pixel text cursor on some
// frames and not others. A picture already that narrow is returned as it is.
// The height follows from the width, so two pictures of a window the same size
// come out the same size, which changedShare needs.
function downscale(img, across) {
  const { width, height, rgba } = img;
  if (!(across >= 1) || width <= across) return img;
  const outW = Math.floor(across);
  const outH = Math.max(1, Math.round(height * outW / width));
  const out = Buffer.alloc(outW * outH * 4);
  // Which new column each source column falls in, and how many fall in each.
  const column = new Int32Array(width);
  const perColumn = new Int32Array(outW);
  for (let x = 0; x < width; x++) {
    column[x] = Math.min(outW - 1, Math.floor(x * outW / width));
    perColumn[column[x]]++;
  }
  const sums = new Int32Array(outW * 4);
  for (let oy = 0; oy < outH; oy++) {
    sums.fill(0);
    const y0 = Math.floor(oy * height / outH), y1 = Math.max(y0 + 1, Math.floor((oy + 1) * height / outH));
    for (let y = y0; y < y1; y++) {
      for (let x = 0, o = y * width * 4; x < width; x++, o += 4) {
        const k = column[x] << 2;
        sums[k] += rgba[o]; sums[k + 1] += rgba[o + 1]; sums[k + 2] += rgba[o + 2]; sums[k + 3] += rgba[o + 3];
      }
    }
    const rows = y1 - y0;
    for (let ox = 0, o = oy * outW * 4, k = 0; ox < outW; ox++, o += 4, k += 4) {
      const n = (perColumn[ox] * rows) || 1;
      out[o] = Math.round(sums[k] / n); out[o + 1] = Math.round(sums[k + 1] / n);
      out[o + 2] = Math.round(sums[k + 2] / n); out[o + 3] = Math.round(sums[k + 3] / n);
    }
  }
  return { width: outW, height: outH, rgba: out };
}

// A picture of the visible page, at most `across` pixels wide, or null when one
// cannot be taken (no connection, a dialog in the way, too slow).
//
// Taken whole and shrunk here, not cropped and scaled by Chrome (a `clip` with
// a scale under 1). Measured: that makes Chrome send the page a real
// pointerleave and mouseleave, then a mouseenter about 25 ms later, so a menu
// that opens on hover closes. A picture with no clip sends the page nothing.
async function glance(session, across = GLANCE_WIDTH) {
  const client = session?.client;
  if (!client?.Page?.captureScreenshot) return null;
  const take = (async () => {
    const { data } = await client.Page.captureScreenshot({ format: 'png', optimizeForSpeed: true });
    return data ? downscale(decodePng(Buffer.from(data, 'base64')), across) : null;
  })();
  let timer;
  const late = new Promise(resolve => { timer = setTimeout(() => resolve(null), GLANCE_TIMEOUT_MS); });
  try { return await Promise.race([take, late]); } catch { return null; } finally { clearTimeout(timer); }
}

// The share of the picture that changed between two glances, 0 to 1; 1 when
// they are not the same size (the window changed); null when either is missing.
function changedShare(before, after, step = PIXEL_STEP) {
  if (!before || !after) return null;
  if (before.width !== after.width || before.height !== after.height) return 1;
  const a = before.rgba, b = after.rgba;
  let changed = 0;
  for (let o = 0; o < a.length; o += 4) {
    if (Math.abs(a[o] - b[o]) > step || Math.abs(a[o + 1] - b[o + 1]) > step || Math.abs(a[o + 2] - b[o + 2]) > step) changed++;
  }
  return changed / (a.length / 4);
}

module.exports = { glance, changedShare, decodePng, downscale, CHANGED };
