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
function clipForRef(brief, ref) {
  if (!ref || !brief) return null;
  const node = [...(brief.elements || []), ...(brief.text || []), ...(brief.regions || [])]
    .find(n => n.ref === ref);
  const b = toBox(node?.bbox);
  if (!b || b.width <= 0 || b.height <= 0) return null;
  return { x: b.x, y: b.y, width: b.width, height: b.height, scale: 1 };
}

// `encoding` is the `screenshot` config block to use; left out, the file config applies.
async function captureImage({ session, ref, brief, encoding } = {}) {
  if (!session?.client) throw new Error('screenshot requires a CDP session');

  // captureScreenshot is a one-shot command (no Page.enable needed) and reads
  // composited pixels — including cross-origin iframe content like CAPTCHAs.
  // captureBeyondViewport lets a clip reach content scrolled off-screen, so a
  // cropped read works without scrolling the element into view first.
  const clip = clipForRef(brief, ref);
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
