'use strict';

// Reading a DOMSnapshot (CDP DOMSnapshot.captureSnapshot): where a node is,
// how it is styled, what its attributes are. Shared by the page reader
// (extract.js) and the image finder (visual-images.js).

// The computed styles the snapshot is asked for. New entries go at the END: a
// node's styles come back as a list in this order.
const STYLE_PROPS = [
  'cursor', 'display', 'visibility', 'opacity', 'pointer-events',
  'position', 'z-index', 'background-color', 'background-image',
  'background-repeat', 'color',
  'font-size', 'font-weight', 'border-radius', 'overflow',
  // How a field's text is drawn. Anything but "none" masks it with dots: the
  // field is a password field in all but its type (see collectPasswordIds).
  '-webkit-text-security',
];

// Build the cross-reference tables we use to resolve AX nodes → layout data.
//
// DOMSnapshot returns parallel arrays inside each document, optimized for wire
// size, not for lookup. To find the bbox for an AX node we need three hops:
//
//     backendNodeId ─(byBackendId)→ (doc, nodeIdx)
//                       (nodeIdx) ─(doc.__layoutMap)→ layoutIdx
//                              (layoutIdx) → doc.layout.bounds[layoutIdx]
//
// We precompute both indexes once per snapshot. Stashing `__layoutMap` on the
// document object is a deliberate (cheap) mutation — these objects are local
// to this call and discarded immediately after.
function buildSnapshotMaps(snapshot) {
  const byBackendId = new Map();
  for (const doc of snapshot.documents) {
    const ids = doc.nodes?.backendNodeId ?? [];
    for (let i = 0; i < ids.length; i++) byBackendId.set(ids[i], { doc, nodeIdx: i });
    // Not every node has a layout entry (display:none, detached, etc.). The
    // layoutMap lets getBounds() bail out cleanly with `undefined` instead of
    // scanning the layout arrays linearly.
    const layoutMap = new Map();
    const layoutNodeIndex = doc.layout?.nodeIndex ?? [];
    for (let j = 0; j < layoutNodeIndex.length; j++) layoutMap.set(layoutNodeIndex[j], j);
    doc.__layoutMap = layoutMap;
  }
  // styleIndexMap: STYLE_PROPS[i] → i. Snapshot styles are returned as parallel
  // arrays in the same order we requested them, so this is a simple zip.
  const styleIndexMap = Object.fromEntries(STYLE_PROPS.map((p, i) => [p, i]));
  return { byBackendId, styleIndexMap, strings: snapshot.strings };
}

// A node's box inside ITS OWN document, in CSS pixels.
//
// DOMSnapshot.captureSnapshot reports layout bounds in DEVICE pixels, but the
// rest of the pipeline (viewport, executor, pageToScreen) works in CSS pixels.
// On a Retina / scaled display (devicePixelRatio > 1) the raw bounds are thus
// dpr× too large and offset dpr× from the origin — boxes inflate and drift
// down-right proportional to position. Divide by the snapshot scale to bring
// bounds back into CSS-pixel space. `maps.scale` defaults to 1 (no-op) on
// ordinary 1:1 displays.
function localBounds(doc, nodeIdx, maps) {
  const layoutIdx = doc.__layoutMap.get(nodeIdx);
  if (layoutIdx === undefined) return null;
  const b = doc.layout?.bounds?.[layoutIdx];
  if (!b) return null;
  const s = maps.scale || 1;
  return { x: b[0] / s, y: b[1] / s, width: b[2] / s, height: b[3] / s };
}

// A node's box on the PAGE (the top document's coordinates), in CSS pixels, or
// null when it has none.
//
// The snapshot holds one document per frame, and a node's bounds are relative
// to its own document. A node inside a frame is therefore moved by where that
// frame's document sits on the page (`doc.__offset`, measured by the page
// reader — see placeFrames in extract.js). The top document has no offset. A
// frame that could not be placed has `__offset: null`: its nodes have no known
// position, so they have no box.
function getBounds(backendNodeId, maps) {
  const hit = maps.byBackendId.get(backendNodeId);
  if (!hit) return null;
  const box = localBounds(hit.doc, hit.nodeIdx, maps);
  if (!box) return null;
  const offset = hit.doc.__offset;
  if (offset === undefined) return box;
  if (offset === null) return null;
  return { x: box.x + offset.x, y: box.y + offset.y, width: box.width, height: box.height };
}

function stylesAt(doc, nodeIdx, maps) {
  const layoutIdx = doc.__layoutMap.get(nodeIdx);
  if (layoutIdx === undefined) return null;
  const styleValues = doc.layout?.styles?.[layoutIdx];
  if (!styleValues) return null;
  const result = {};
  for (const prop of STYLE_PROPS) {
    const stringIdx = styleValues[maps.styleIndexMap[prop]];
    result[prop] = stringIdx >= 0 ? maps.strings[stringIdx] : null;
  }
  return result;
}

function getComputedStyles(backendNodeId, maps) {
  const hit = maps.byBackendId.get(backendNodeId);
  return hit ? stylesAt(hit.doc, hit.nodeIdx, maps) : null;
}

// The uppercased tag name of the node behind a backendNodeId ('' if unknown).
// nodeName is uppercase for HTML (CANVAS/IMG) and lowercase for XML-cased
// elements such as <svg>, so everything is compared uppercased.
function tagOf(backendNodeId, maps) {
  const hit = maps.byBackendId.get(backendNodeId);
  if (!hit) return '';
  const idx = hit.doc.nodes?.nodeName?.[hit.nodeIdx];
  return (typeof idx === 'number' ? (maps.strings[idx] || '') : '').toUpperCase();
}

// DOMSnapshot stores a node's attributes as a flat [nameIdx, valueIdx, …] array
// of indices into the shared strings table. Decode to a lowercased name→value map.
function parseSnapshotAttrs(attrIdxs, strings) {
  const out = {};
  if (!Array.isArray(attrIdxs)) return out;
  for (let i = 0; i + 1 < attrIdxs.length; i += 2) {
    const name = strings[attrIdxs[i]];
    if (typeof name === 'string') out[name.toLowerCase()] = strings[attrIdxs[i + 1]] ?? '';
  }
  return out;
}

function isInViewport(bbox, vp) {
  if (!bbox) return false;
  const x = bbox.x - vp.scrollX;
  const y = bbox.y - vp.scrollY;
  return x + bbox.width > 0 && x < vp.width && y + bbox.height > 0 && y < vp.height;
}

// The perception band — what `inViewportOnly` actually filters on. It is the
// real viewport PLUS one extra viewport-height of look-ahead below the fold.
//
// Why a band and not just the viewport:
//   The fold is an accident of the user's window height, and it costs a whole
//   model turn whenever a target sits just past it: the model can't see it,
//   calls `scroll`, the page is read again, THEN it acts. Pulling one
//   screen of below-fold content into the brief lets the model find that target
//   on the first turn and skip the scroll-to-look round-trip.
//
// Why the spill is measured in viewport-heights, not in a fixed element count:
//   A scroll reveals exactly one viewport-height of new content, so "one scroll
//   of look-ahead" IS one viewport-height — by definition. An element-count cap
//   can't express that: 60 elements is ~100px on a dense feed (saves no scroll)
//   or thousands of px on a sparse page (overshoots wildly). A height tracks the
//   user's actual window (see `viewport.height`, derived from the layout metrics
//   in performExtract) and self-scales to it.
//
// Why the floor is the true viewport and is NEVER clipped:
//   The viewport is a strict subset of the band (every on-screen element passes
//   the band test too), so this can only ADD below-fold elements — it can never
//   drop something the user can see. The `maxListingLines` cap in reduce.js is
//   the pathological-page seatbelt, and because it truncates in reading order it
//   sheds the lowest (spill) lines first, so visible content stays protected.
//
// Why the spill is downward-only:
//   A page is entered at the top and read/acted on top-to-bottom, so the
//   useful look-ahead is what's coming next (below), never what's above. We
//   extend the bottom edge by vp.height and leave the top edge at the viewport.
//
// Note the asymmetry with `isInViewport`: a spilled element is genuinely
// off-screen (`inViewport:false`), so the hit-test can't verify it yet — it
// shows as `unknown` in the debug overlay and the executor still scrolls it in
// (clickablePoint → scrollIntoViewIfNeeded) before clicking. The band governs
// what the model is OFFERED, not what is verified.
function isInPerceptionBand(bbox, vp) {
  if (!bbox) return false;
  const x = bbox.x - vp.scrollX;
  const y = bbox.y - vp.scrollY;
  return x + bbox.width > 0 && x < vp.width && y + bbox.height > 0 && y < vp.height * 2;
}

function documentUrl(doc, strings) {
  const raw = doc?.documentURL;
  return typeof raw === 'number' ? strings[raw] : raw || null;
}

function resolveResourceUrl(raw, base) {
  if (!raw) return null;
  if (/^data:/i.test(raw)) return raw;
  try { return new URL(raw, base || undefined).href; } catch { return null; }
}

// Every url(...) in a CSS value, quotes removed. (A value can hold several: a
// list of background layers, or image-set() candidates.)
function cssUrls(value) {
  const out = [];
  const text = String(value || '');
  const re = /\burl\(\s*(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|([^)]*?))\s*\)/gi;
  let m;
  while ((m = re.exec(text))) {
    const url = (m[1] ?? m[2] ?? m[3] ?? '').replace(/\\(.)/g, '$1').trim();
    if (url) out.push(url);
  }
  return out;
}

// The first image URL of a computed background-image, or null.
function cssBackgroundUrl(style) {
  const value = String(style?.['background-image'] || '').trim();
  if (!value || value === 'none') return null;
  return cssUrls(value)[0] || null;
}

// The size of the text around a node, in CSS pixels: its computed font-size
// (inherited from its parent), or the browser's default when it is unknown.
const DEFAULT_FONT_PX = 16;
function fontSizePx(style) {
  const px = parseFloat(style?.['font-size']);
  return Number.isFinite(px) && px > 0 ? px : DEFAULT_FONT_PX;
}

module.exports = {
  STYLE_PROPS,
  buildSnapshotMaps, localBounds, getBounds, getComputedStyles, stylesAt, tagOf, parseSnapshotAttrs,
  isInViewport, isInPerceptionBand,
  documentUrl, resolveResourceUrl, cssUrls, cssBackgroundUrl, fontSizePx,
};
