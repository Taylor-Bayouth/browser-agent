'use strict';

// The `take_screenshot` action. Not an input action: it captures via the CDP
// client that every Session holds (no mouse or keyboard involved) and hands the
// image back. What happens to the image is the caller's business — lib/browser.js
// writes it to the output directory and offers it to the host, which can pass it
// to a model that reads images.
//
// Captures the whole viewport by default. When the action carries a ref, it
// crops to that element's DOM rectangle — the geometry comes straight from the
// snapshot, so the crop is exact and needs no model-supplied coordinates. A
// link or button also takes in the pictures inside it (picturesInside).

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

// The pictures drawn inside a node, as boxes in page coordinates. A link or a
// button around a picture is often not the size of the picture: an inline link
// around a poster has the box of a line of text. So a crop of such a node also
// takes in the pictures inside it. Asked of Chrome's DOM directly (nothing runs
// in the page); any failure means "none", and the crop is the node's own box.
const PICTURE_TAGS = new Set(['IMG', 'VIDEO', 'CANVAS', 'SVG']);
async function picturesInside(client, backendNodeId) {
  if (typeof backendNodeId !== 'number' || !client?.DOM?.describeNode || !client?.DOM?.getBoxModel || !client?.Page?.getLayoutMetrics) return [];
  try {
    // "Inside" as drawn, not as written: a component's own parts (its shadow
    // root) count, and so does what the page slots into it. A poster is often
    // an <img> the page hands to a tile component whose link holds only a slot.
    const found = [];
    let asked = 0;
    const look = async (id) => {
      if (asked++ >= 12) return;
      const { node } = await client.DOM.describeNode({ backendNodeId: id, depth: -1, pierce: true });
      await walk(node || {});
    };
    const walk = async (n) => {
      for (const child of [...(n.shadowRoots || []), ...(n.children || [])]) {
        if (PICTURE_TAGS.has(String(child.nodeName).toUpperCase())) found.push(child.backendNodeId);
        else await walk(child);
      }
      for (const slotted of n.distributedNodes || []) {
        if (PICTURE_TAGS.has(String(slotted.nodeName).toUpperCase())) found.push(slotted.backendNodeId);
        else await look(slotted.backendNodeId);
      }
    };
    await look(backendNodeId);
    if (!found.length) return [];
    const { cssVisualViewport: view } = await client.Page.getLayoutMetrics();
    const boxes = [];
    for (const id of found.slice(0, 20)) {
      try {
        const { model } = await client.DOM.getBoxModel({ backendNodeId: id });
        const q = model?.border || model?.content;
        if (!q) continue;
        const xs = [q[0], q[2], q[4], q[6]], ys = [q[1], q[3], q[5], q[7]];
        const box = { x: Math.min(...xs) + (view?.pageX || 0), y: Math.min(...ys) + (view?.pageY || 0), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys) };
        if (box.width > 0 && box.height > 0) boxes.push(box);
      } catch { /* not drawn */ }
    }
    return boxes;
  } catch { return []; }
}

const around = (boxes) => {
  const x = Math.min(...boxes.map(b => b.x)), y = Math.min(...boxes.map(b => b.y));
  return { x, y, width: Math.max(...boxes.map(b => b.x + b.width)) - x, height: Math.max(...boxes.map(b => b.y + b.height)) - y };
};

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
// The area a picture of `ref` covers, in page coordinates, or null for the
// visible page.
async function resolveClip(session, ref, brief) {
  let clip = clipForRef(brief, ref);
  // Something to click (@e) that has pictures inside it: the crop takes them in.
  // Not inside a frame, where the node's place on the page is worked out differently.
  if (clip && /^@e/.test(ref)) {
    const node = (brief.elements || []).find(n => n.ref === ref);
    if (!readingFlowOf(node)?.frames?.length) {
      const pictures = await picturesInside(session.client, brief.lookup?.[ref]);
      if (pictures.length) clip = { ...around([clip, ...pictures]), scale: 1 };
    }
  }
  return clip;
}

// The part of the page on screen now, in page coordinates, or null.
async function visibleArea(client) {
  if (typeof client?.Page?.getLayoutMetrics !== 'function') return null;
  try {
    const m = await client.Page.getLayoutMetrics();
    const v = m.cssVisualViewport || m.cssLayoutViewport || {};
    return v.clientWidth > 0 && v.clientHeight > 0 ? { x: v.pageX || 0, y: v.pageY || 0, width: v.clientWidth, height: v.clientHeight } : null;
  } catch { return null; }
}

// Does a crop reach past what is on screen? Only then is it taken with
// captureBeyondViewport, because a page can notice that: Chrome sends it a
// resize event (measured on a test page). A crop of something on screen, or a
// picture of the screen itself, sends nothing the page can see.
function reachesPast(clip, area) {
  if (!clip) return false;
  if (!area) return true;
  const slack = 0.5;
  return clip.x < area.x - slack || clip.y < area.y - slack
    || clip.x + clip.width > area.x + area.width + slack || clip.y + clip.height > area.y + area.height + slack;
}

async function captureImage({ session, ref, brief, encoding } = {}) {
  if (!session?.client) throw new Error('screenshot requires a CDP session');

  // captureScreenshot is a one-shot command (no Page.enable needed) and reads
  // composited pixels — including cross-origin iframe content like CAPTCHAs.
  // captureBeyondViewport lets a clip reach content scrolled off-screen, so a
  // cropped read works without scrolling the element into view first.
  const clip = await resolveClip(session, ref, brief);
  refuseHeldBackFrames(brief, clip);
  const enc = imageEncoding(!!clip, encoding);
  const params = { ...enc.params };
  if (clip) {
    params.clip = clip;
    if (reachesPast(clip, await visibleArea(session.client))) params.captureBeyondViewport = true;
  }

  const { data } = await session.client.Page.captureScreenshot(params);
  if (!data) throw new Error('screenshot: Chrome returned no image data');
  return {
    image: data,
    mimeType: enc.mimeType,
    ext: enc.ext,
    cropped: !!clip,
    // The size of what was captured, in page pixels (null: the visible page).
    width: clip ? Math.round(clip.width) : null,
    height: clip ? Math.round(clip.height) : null,
    ref: ref || null,
  };
}

// Verb handler: the Observation's `detail`. `image` is the raw base64 bytes.
async function screenshot({ session, ref, brief, encoding } = {}) {
  return captureImage({ session, ref, brief, encoding });
}

// The `capture_burst` action: 25 pictures over 5 seconds, one every 0.2 s, of
// the visible page or of one node. For what a single picture taken between two
// model turns misses: a blink in a video, a frame of an animation, a message
// that shows for a second. Measured on a Mac mini, Chrome hands over 16 to 20
// cropped pictures a second through captureScreenshot, so a picture every
// 0.2 s keeps its schedule; each is taken at its due time, and the time it was
// actually taken is returned with it. The pictures are scaled so that their
// long side is at most BURST.longSide pixels, because all of them go to the
// model at once.
const BURST = { frames: 25, intervalMs: 200, longSide: 960, quality: 60 };
const pause = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function captureBurst({ session, ref, brief, encoding, frames = BURST.frames, intervalMs = BURST.intervalMs, sleep = pause } = {}) {
  if (!session?.client) throw new Error('capture_burst requires a CDP session');
  const client = session.client;
  const clip = await resolveClip(session, ref, brief);
  refuseHeldBackFrames(brief, clip);

  // Chrome draws a clip at the screen's pixel density: on a Retina screen a
  // clip 960 page pixels wide comes back 1,920 pixels wide. The density is the
  // ratio of the viewport in screen pixels to the viewport in page pixels.
  const m = typeof client.Page.getLayoutMetrics === 'function' ? await client.Page.getLayoutMetrics() : {};
  const css = m.cssVisualViewport || {};
  const device = m.visualViewport || {};
  const density = css.clientWidth > 0 && device.clientWidth > 0 ? device.clientWidth / css.clientWidth : 1;
  let area = clip;
  if (!area) {
    const v = m.cssVisualViewport || m.visualViewport || {};
    area = { x: v.pageX || 0, y: v.pageY || 0, width: v.clientWidth, height: v.clientHeight };
    if (!(area.width > 0) || !(area.height > 0)) throw new Error('could not measure the visible page');
  }
  const scale = Math.min(1, BURST.longSide / (Math.max(area.width, area.height) * density));
  const png = (encoding || loadConfig().screenshot || {}).format === 'png';
  const params = {
    ...(png ? { format: 'png' } : { format: 'jpeg', quality: BURST.quality }),
    clip: { x: area.x, y: area.y, width: area.width, height: area.height, scale },
    // 25 pictures: beyond the screen only when the crop truly reaches past it
    // (see reachesPast), or the page would get a resize event with each one.
    ...(clip && reachesPast(clip, css.clientWidth > 0 ? { x: css.pageX || 0, y: css.pageY || 0, width: css.clientWidth, height: css.clientHeight } : null) ? { captureBeyondViewport: true } : {}),
  };

  const started = Date.now();
  const shots = [];
  for (let i = 0; i < frames; i++) {
    const wait = started + i * intervalMs - Date.now();
    if (wait > 0) await sleep(wait);
    const atMs = Date.now() - started;
    const { data } = await client.Page.captureScreenshot(params);
    if (!data) throw new Error('capture_burst: Chrome returned no image data');
    shots.push({ image: data, atMs });
  }
  return {
    frames: shots,
    intervalMs,
    mimeType: png ? 'image/png' : 'image/jpeg',
    ext: png ? 'png' : 'jpg',
    cropped: !!clip,
    // The pictures' size in pixels.
    width: Math.round(area.width * scale * density),
    height: Math.round(area.height * scale * density),
    ref: ref || null,
  };
}

module.exports = { screenshot, captureImage, captureBurst, clipForRef, BURST };
