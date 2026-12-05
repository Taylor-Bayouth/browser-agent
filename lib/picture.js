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
  const rgba = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const start = y * (stride + 1);
    const filter = raw[start];
    const line = Buffer.from(raw.subarray(start + 1, start + 1 + stride));
    for (let x = 0; x < stride; x++) {
      const left = x >= channels ? line[x - channels] : 0;
      const up = prev[x];
      const corner = x >= channels ? prev[x - channels] : 0;
      let add = 0;
      if (filter === 1) add = left;
      else if (filter === 2) add = up;
      else if (filter === 3) add = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - corner;
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - corner);
        add = pa <= pb && pa <= pc ? left : pb <= pc ? up : corner;
      }
      line[x] = (line[x] + add) & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      rgba[o] = line[x * channels];
      rgba[o + 1] = line[x * channels + 1];
      rgba[o + 2] = line[x * channels + 2];
      rgba[o + 3] = channels === 4 ? line[x * channels + 3] : 255;
    }
    prev = line;
  }
  return { width, height, rgba };
}

// A picture of the visible page, GLANCE_WIDTH pixels across, or null when one
// cannot be taken (no connection, a dialog in the way, too slow).
async function glance(session, across = GLANCE_WIDTH) {
  const client = session?.client;
  if (!client?.Page?.captureScreenshot || !client.Page.getLayoutMetrics) return null;
  const take = (async () => {
    const m = await client.Page.getLayoutMetrics();
    const css = m.cssVisualViewport || m.cssLayoutViewport || {};
    const device = m.visualViewport || {};
    const width = css.clientWidth, height = css.clientHeight;
    if (!(width > 0) || !(height > 0)) return null;
    // Chrome draws a clip at the screen's pixel density (see captureBurst).
    const density = device.clientWidth > 0 ? device.clientWidth / width : 1;
    const scale = Math.min(1, across / (width * density));
    const { data } = await client.Page.captureScreenshot({
      format: 'png',
      clip: { x: css.pageX || 0, y: css.pageY || 0, width, height, scale },
    });
    return data ? decodePng(Buffer.from(data, 'base64')) : null;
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

module.exports = { glance, changedShare, decodePng, GLANCE_WIDTH, CHANGED };
