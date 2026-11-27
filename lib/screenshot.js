'use strict';

// The `take_screenshot` action. Not an input action: it captures via the CDP
// client that every Session holds (no mouse or keyboard involved) and hands the
// image back. What happens to the image is the caller's business — lib/browser.js
// writes it to the output directory and offers it to the host, which can pass it
// to a model that reads images.
//
// Captures the whole viewport by default. When the action carries a ref, it
// crops to that element's DOM rectangle — the geometry comes straight from the
// snapshot, so the crop is exact and needs no model-supplied coordinates.

const { loadConfig } = require('./config');
const { readingFlowOf } = require('./extract');
const { intersectBoxes } = require('./snapshot');

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// Pick the capture encoding from config, keyed on whether this is a cropped
// read. `cropped` shots are usually OCR (small text / CAPTCHA), so they get the
// higher quality; full-viewport describes take the cheaper one. Returns the
// captureScreenshot params plus the matching mime/ext for the saved file.
function imageEncoding(cropped, encoding) {
  const cfg = encoding || loadConfig().screenshot || {};
  if (cfg.format === 'png') return { params: { format: 'png' }, mimeType: 'image/png', ext: 'png' };
  const raw = cropped
    ? (Number.isFinite(cfg.croppedQuality) ? cfg.croppedQuality : 92)
    : (Number.isFinite(cfg.quality) ? cfg.quality : 55);
  return { params: { format: 'jpeg', quality: clamp(Math.round(raw), 1, 100) }, mimeType: 'image/jpeg', ext: 'jpg' };
}

// Normalize a brief bbox (array [x,y,w,h] in tree mode, object in flat mode).
function toBox(bbox) {
  if (!bbox) return null;
  return Array.isArray(bbox)
    ? { x: bbox[0], y: bbox[1], width: bbox[2], height: bbox[3] }
    : bbox;
}

// Resolve a ref to a captureScreenshot clip, using the brief the ref was taken
// against. bbox is in page coordinates / CSS px (the same space the clip wants),
// so it maps directly; scale:1 means "no extra zoom". Returns null — i.e. fall
// back to a full-viewport capture — when the ref is absent, unknown, or boxless,
// so a stale or odd ref degrades gracefully instead of failing the action.
//
// A node inside a frame is only where its box says for the part the frame
// shows: what is scrolled out of the frame is not drawn there (something else
// on the page is). So the clip is cut down to what the frame shows of the node,
// and a node the frame shows nothing of cannot be photographed: that is an
// error the model is told about, not a picture of the wrong thing.
function clipForRef(brief, ref) {
  if (!ref || !brief) return null;
  const node = [...(brief.elements || []), ...(brief.text || []), ...(brief.regions || [])]
    .find(n => n.ref === ref);
  const b = toBox(node?.bbox);
  if (!b || b.width <= 0 || b.height <= 0) return null;
  const frames = readingFlowOf(node)?.frames;
  if (frames?.length) {
    const view = frames[frames.length - 1];   // the innermost frame, already cut down to what the outer ones show
    const shown = view ? intersectBoxes(b, view) : null;
    if (!shown) {
      throw new Error(`${ref} is inside a frame and scrolled out of what the frame shows, so there is nothing of it to take a picture of. ` +
        'Scroll the frame until it shows, or click it, and try again');
    }
    return { ...shown, scale: 1 };
  }
  return { x: b.x, y: b.y, width: b.width, height: b.height, scale: 1 };
}

// A frame that is held back (it is at a local address; see placeFrames in
// extract.js) is not read — and must not be seen in a picture either. `clip` is
// the area about to be captured, or null for the visible page.
function refuseHeldBackFrames(brief, clip) {
  const held = (brief?.regions || []).filter(r => r.heldBack);
  if (!held.length) return;
  const vp = brief.viewport;
  const area = clip || (vp ? { x: vp.scrollX, y: vp.scrollY, width: vp.width, height: vp.height } : null);
  for (const region of held) {
    const box = toBox(region.bbox);
    if (area && box && !intersectBoxes(area, box)) continue;
    throw new Error(`the picture was not taken: it would show a frame from ${region.heldBack}, not a site on the web, and that frame's content is held back ` +
      '(local and private addresses are off unless page.allowLocalAddresses is set to true in the settings)');
  }
}

// `encoding` is the `screenshot` config block to use; left out, the file config applies.
async function captureImage({ session, ref, brief, encoding } = {}) {
  if (!session?.client) throw new Error('screenshot requires a CDP session');

  // captureScreenshot is a one-shot command (no Page.enable needed) and reads
  // composited pixels — including cross-origin iframe content like CAPTCHAs.
  // captureBeyondViewport lets a clip reach content scrolled off-screen, so a
  // cropped read works without scrolling the element into view first.
  const clip = clipForRef(brief, ref);
  refuseHeldBackFrames(brief, clip);
  const enc = imageEncoding(!!clip, encoding);
  const params = { ...enc.params };
  if (clip) { params.clip = clip; params.captureBeyondViewport = true; }

  const { data } = await session.client.Page.captureScreenshot(params);
  if (!data) throw new Error('screenshot: Chrome returned no image data');
  return {
    image: data,
    mimeType: enc.mimeType,
    ext: enc.ext,
    cropped: !!clip,
    ref: ref || null,
  };
}

// Verb handler: the Observation's `detail`. `image` is the raw base64 bytes.
async function screenshot({ session, ref, brief, encoding } = {}) {
  return captureImage({ session, ref, brief, encoding });
}

module.exports = { screenshot, captureImage, clipForRef };
