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
  // How letters are painted, for telling text a person cannot see (see
  // hiddenFromPeople in extract.js): the colour they are filled with (the text
  // colour, unless a page sets it apart), whether the background shows through
  // them instead (background-clip: text), and whether they cast a shadow.
  '-webkit-text-fill-color', 'background-clip', 'text-shadow',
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
  for (const [docIndex, doc] of snapshot.documents.entries()) {
    doc.__index = docIndex;
    const ids = doc.nodes?.backendNodeId ?? [];
    for (let i = 0; i < ids.length; i++) byBackendId.set(ids[i], { doc, nodeIdx: i });
    // Not every node has a layout entry (display:none, detached, etc.). The
    // layoutMap lets getBounds() bail out cleanly with `undefined` instead of
    // scanning the layout arrays linearly.
    const layoutMap = new Map();
    const layoutNodeIndex = doc.layout?.nodeIndex ?? [];
    for (let j = 0; j < layoutNodeIndex.length; j++) layoutMap.set(layoutNodeIndex[j], j);
    doc.__layoutMap = layoutMap;
    // Which element of this document holds each embedded document (an <iframe>
    // and the page inside it), so a frame's content can be put in its place.
    const embedded = doc.nodes?.contentDocumentIndex;
    for (let k = 0; k < (embedded?.index?.length ?? 0); k++) {
      const child = snapshot.documents[embedded.value?.[k]];
      if (child && child !== doc) child.__owner = { doc, nodeIdx: embedded.index[k] };
    }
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
  return cssBox(doc.layout?.bounds?.[layoutIdx], maps);
}

// A snapshot rectangle [x, y, width, height] (device pixels) as a CSS-pixel box.
function cssBox(b, maps) {
  if (!b) return null;
  const s = maps.scale || 1;
  return { x: b[0] / s, y: b[1] / s, width: b[2] / s, height: b[3] / s };
}

// A box inside `doc`, moved to where it is on the PAGE; null when the document
// is a frame that could not be placed. (See getBounds.)
//
// `doc.__offset` is how the frame's own coordinates map onto the page (see
// frameMapping): for an ordinary frame a plain shift; for one that is scaled or
// rotated by CSS, each corner of the box is mapped and the box around the four
// results is returned.
function onPage(doc, box) {
  if (!box) return null;
  const map = doc.__offset;
  if (map === undefined) return box;
  if (map === null) return null;
  if (map.ax === 1 && map.ay === 0 && map.bx === 0 && map.by === 1) {
    return { x: box.x + map.x, y: box.y + map.y, width: box.width, height: box.height };
  }
  const corner = (px, py) => ({
    x: map.x + px * map.ax + py * map.bx,
    y: map.y + px * map.ay + py * map.by,
  });
  const corners = [
    corner(box.x, box.y), corner(box.x + box.width, box.y),
    corner(box.x + box.width, box.y + box.height), corner(box.x, box.y + box.height),
  ];
  const xs = corners.map(c => c.x), ys = corners.map(c => c.y);
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

// How a frame's own coordinates map onto the page, from one measurement: where
// a box of the frame — `local`, in the frame's coordinates — is on the page, as
// the four corners the browser reports (top-left, top-right, bottom-right,
// bottom-left; `quad` is in page coordinates). A point p of the frame is then at
//     (x, y) + p.x · (ax, ay) + p.y · (bx, by)
// which covers a frame that is moved, scaled, rotated or skewed. Returns null
// when the box has no width or no height: nothing can be measured from it.
function frameMapping(local, quad) {
  if (!local || !(local.width > 0) || !(local.height > 0)) return null;
  const ax = (quad[2] - quad[0]) / local.width;
  const ay = (quad[3] - quad[1]) / local.width;
  const bx = (quad[6] - quad[0]) / local.height;
  const by = (quad[7] - quad[1]) / local.height;
  if (![ax, ay, bx, by].every(Number.isFinite)) return null;
  return {
    ax, ay, bx, by,
    x: quad[0] - local.x * ax - local.y * bx,
    y: quad[1] - local.x * ay - local.y * by,
  };
}

// The box around the four corners of a quad [x1, y1, … x4, y4].
function quadBox(quad) {
  const xs = [quad[0], quad[2], quad[4], quad[6]], ys = [quad[1], quad[3], quad[5], quad[7]];
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

// The part two boxes share, or null when they share nothing.
function intersectBoxes(a, b) {
  if (!a || !b) return null;
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  const right = Math.min(a.x + a.width, b.x + b.width), bottom = Math.min(a.y + a.height, b.y + b.height);
  return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : null;
}

// For a node inside a frame: the part of the page where that frame shows its
// content — the frame's window, cut down to what its own frame shows of it, and
// so on outwards (measured by placeFrames in extract.js). Undefined for a node
// of the page itself.
function frameViewOf(backendNodeId, maps) {
  return maps.byBackendId.get(backendNodeId)?.doc.__view;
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
  return onPage(hit.doc, localBounds(hit.doc, hit.nodeIdx, maps));
}

// ─── Where a node sits in the flow of the page ───────────────────────────────
//
// A node's box says where it is, but not how it reads. A run of text that wraps
// has a box that begins at the left edge of its paragraph, on the line where
// the run starts — even when the run starts in the middle of that line, after
// a link. Sorted by its box, it lands before the link it follows.
//
// What reads in order is the DOCUMENT: inside one block of text — a paragraph,
// a table cell, a list item — the words, links and fields come one after
// another exactly as they are written. So each node is given
//
//   block   the nearest box at or above it that starts a block of its own (a
//           paragraph, a cell, a flex item…). Text, links and other inline
//           content share the block they are written in.
//   order   its place in the document. What is inside a frame comes where the
//           frame's element is: its place is the frame element's, followed by
//           its own place inside the frame.
//   start   where its first line begins. For a run of text, the first of the
//           line boxes Chrome lists for it (`textBoxes`, part of every
//           snapshot); for a link or other inline element that wraps, where its
//           content begins; for anything else, its own box.
//   frames  for a node inside a frame: the frames it is inside, outermost
//           first, each as the box where that frame shows its content.
//   boxes   the elements its block is inside, outermost first and the block
//           itself last, each as its place in its document; one such list per
//           entry of `order` (for a node inside a frame: first the boxes of the
//           frame's element, last its own).
//   clip    the part of the page that the boxes around it leave it to show in
//           (see clipTables); null when nothing cuts it off.
//
// The listing keeps the nodes of one block together, in document order; keeps
// what the page put in one box together (a card, a column, a table row, a
// cell); and arranges the boxes inside a box by where they are (see
// inReadingOrder in reduce.js).

function nodeNameAt(doc, i, strings) {
  const idx = doc.nodes?.nodeName?.[i];
  return typeof idx === 'number' ? (strings[idx] || '') : '';
}

// One computed style of the node at `i`; null when the node has no box or the
// snapshot does not say. (stylesAt reads them all; this reads one, for passes
// over every node.)
function styleAt(doc, i, prop, maps) {
  const layoutIdx = doc.__layoutMap.get(i);
  if (layoutIdx === undefined) return null;
  const stringIdx = doc.layout?.styles?.[layoutIdx]?.[maps.styleIndexMap[prop]];
  return stringIdx >= 0 ? (maps.strings[stringIdx] ?? null) : null;
}

function displayAt(doc, i, maps) {
  return styleAt(doc, i, 'display', maps);
}

// Per node of one document: its block, and where its first line begins (a raw
// snapshot rectangle, or null). Worked out once per document, in two passes.
function flowTables(doc, maps) {
  if (doc.__flow) return doc.__flow;
  const strings = maps.strings || [];
  const count = doc.nodes?.nodeName?.length ?? 0;
  const parent = doc.nodes?.parentIndex ?? [];
  const types = doc.nodes?.nodeType ?? [];
  const bounds = doc.layout?.bounds ?? [];

  // What kind of box each node makes.
  //   'text'    a run of text;
  //   'inline'  an element that flows with the text and can wrap across lines
  //             (display: inline), or that has no box of its own (display:
  //             contents, a shadow root): its content stands in for it;
  //   'atom'    an element that sits in a line of text as one piece (an image,
  //             a field, display: inline-block and the like);
  //   'block'   anything else with a box: it starts a block of its own.
  const kind = new Array(count);
  for (let i = 0; i < count; i++) {
    const name = nodeNameAt(doc, i, strings);
    if (types[i] === 3 || name === '#text') { kind[i] = 'text'; continue; }
    const hasBox = doc.__layoutMap.has(i);
    const display = hasBox ? displayAt(doc, i, maps) : null;
    if (!hasBox || display === 'contents' || display === 'inline') kind[i] = 'inline';
    else if (typeof display === 'string' && display.startsWith('inline')) kind[i] = 'atom';
    else kind[i] = 'block';
  }

  // The block of each node: itself when it starts one, else its parent's.
  // (Nodes are listed parents first.)
  const block = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    const p = parent[i];
    block[i] = kind[i] === 'block' || !(p >= 0 && p < i) ? i : block[p];
  }

  // The first line box of each run of text.
  const firstLine = new Map();   // layout index → index into textBoxes
  const boxes = doc.textBoxes;
  for (let k = 0; k < (boxes?.layoutIndex?.length ?? 0); k++) {
    const layoutIdx = boxes.layoutIndex[k];
    const seen = firstLine.get(layoutIdx);
    if (seen === undefined || boxes.start[k] < boxes.start[seen]) firstLine.set(layoutIdx, k);
  }

  // Where each node starts. Going backwards, every node is settled before its
  // parent, and of an inline element's children the earliest is handed up last
  // — so the element starts where its first piece of content does.
  const start = new Array(count).fill(null);
  for (let i = count - 1; i >= 0; i--) {
    const layoutIdx = doc.__layoutMap.get(i);
    if (kind[i] === 'text') {
      const line = layoutIdx === undefined ? undefined : firstLine.get(layoutIdx);
      start[i] = line !== undefined ? boxes.bounds[line] : (layoutIdx === undefined ? null : bounds[layoutIdx] ?? null);
    } else if (kind[i] !== 'inline') {
      start[i] = layoutIdx === undefined ? null : bounds[layoutIdx] ?? null;
    }
    const p = parent[i];
    if (start[i] && p >= 0 && p < i && kind[p] === 'inline') start[p] = start[i];
  }

  doc.__flow = { block, start };
  return doc.__flow;
}

// The place of a document in the page: empty for the page itself; for a frame,
// the place of the element that holds it.
function placeOfDocument(doc) {
  if (doc.__orderPath) return doc.__orderPath;
  const path = [];
  const seen = new Set([doc]);
  for (let owner = doc.__owner; owner && !seen.has(owner.doc); owner = owner.doc.__owner) {
    seen.add(owner.doc);
    path.unshift(owner.nodeIdx);
  }
  doc.__orderPath = path;
  return path;
}

// The frames a document is inside, outermost first, each as the part of the
// page where it shows its content (see frameViewOf).
function framesAround(doc) {
  const views = [];
  const seen = new Set();
  for (let d = doc; d && d.__owner && !seen.has(d); d = d.__owner.doc) {
    seen.add(d);
    views.unshift(d.__view ?? null);
  }
  return views;
}

// ─── What cuts a node off ────────────────────────────────────────────────────
//
// A box that does not let its content show outside itself (overflow other than
// visible: a list that scrolls, a panel folded shut) cuts off whatever of its
// content lies outside it. That content still has a box where it WOULD be, so
// by its box alone a link scrolled out of a side panel looks as if it were on
// the page above the panel. For each node this gives the part of the page that
// such boxes leave it (`own`): null when nothing cuts it, a box with no area
// when nothing of it can show.
//
// Which boxes cut a node follows CSS: a box cuts what is laid out inside it; an
// absolutely positioned element is laid out in its nearest positioned ancestor,
// so the boxes between the two do not cut it; a fixed one is laid out in the
// window. The page's own <html> and <body> hand their overflow to the window.
// One pass down the document (parents come before children).
function clipTables(doc, maps) {
  if (doc.__clip) return doc.__clip;
  const strings = maps.strings || [];
  const count = doc.nodes?.nodeName?.length ?? 0;
  const parent = doc.nodes?.parentIndex ?? [];
  const types = doc.nodes?.nodeType ?? [];
  const own = new Array(count).fill(null);      // what cuts the node itself
  const inside = new Array(count).fill(null);   // what cuts the content laid out in it
  const lifted = new Array(count).fill(null);   // what cuts absolutely positioned content laid out in it or above
  for (let i = 0; i < count; i++) {
    const p = parent[i];
    const up = p >= 0 && p < i;
    const name = nodeNameAt(doc, i, strings);
    // A run of text is laid out where its element is (the snapshot gives it
    // its element's styles, which say nothing about the text itself).
    const text = types[i] === 3 || name === '#text';
    const position = text ? null : styleAt(doc, i, 'position', maps);
    own[i] = !up || position === 'fixed' ? null : position === 'absolute' ? lifted[p] : inside[p];
    const overflow = text ? null : styleAt(doc, i, 'overflow', maps);
    const tag = name.toUpperCase();
    const box = overflow && overflow !== 'visible' && tag !== 'HTML' && tag !== 'BODY' ? onPage(doc, localBounds(doc, i, maps)) : null;
    inside[i] = box ? (own[i] ? sharedBox(own[i], box) : box) : own[i];
    lifted[i] = position && position !== 'static' ? inside[i] : (up ? lifted[p] : null);
  }
  doc.__clip = { own };
  return doc.__clip;
}

// The part two boxes share; a box with no area when they share nothing.
function sharedBox(a, b) {
  return intersectBoxes(a, b) || { x: Math.max(a.x, b.x), y: Math.max(a.y, b.y), width: 0, height: 0 };
}

// The elements a block is inside, outermost first, the block itself last: the
// way up the document from it. Nodes are listed parents first, so a parent's
// index is below its child's, and the walk ends at the document. Worked out
// once per block.
function boxChain(doc, blockIdx) {
  const made = doc.__chains || (doc.__chains = new Map());
  let chain = made.get(blockIdx);
  if (chain) return chain;
  const parent = doc.nodes?.parentIndex ?? [];
  chain = [];
  for (let i = blockIdx; i != null && i >= 0; i = parent[i] < i ? parent[i] : -1) chain.push(i);
  chain.reverse();
  made.set(blockIdx, chain);
  return chain;
}

// The boxes of the frames a document is inside: for each, the boxes of the
// element that holds it, outermost frame first. Empty for the page itself.
function boxesAround(doc, maps) {
  if (doc.__boxesAround) return doc.__boxesAround;
  const levels = [];
  const seen = new Set([doc]);
  for (let owner = doc.__owner; owner && !seen.has(owner.doc); owner = owner.doc.__owner) {
    seen.add(owner.doc);
    levels.unshift(boxChain(owner.doc, flowTables(owner.doc, maps).block[owner.nodeIdx]));
  }
  doc.__boxesAround = levels;
  return levels;
}

// The boxes an element of the page is inside, itself last, in its own document
// (see flowOf): for a table row, which is listed as one line (rowsOf in
// extract.js). Null for a node that is not in the snapshot.
function boxesOf(backendNodeId, maps) {
  const hit = maps.byBackendId.get(backendNodeId);
  if (!hit) return null;
  return boxChain(hit.doc, flowTables(hit.doc, maps).block[hit.nodeIdx]);
}

// Which of two places in the document comes first (see flowOf): negative when
// `a` does, positive when `b` does, 0 when they are the same place.
function compareOrder(a, b) {
  const shared = Math.min(a.length, b.length);
  for (let i = 0; i < shared; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

// How the node behind a backendNodeId reads: { block, order, start, frames, boxes } as
// described above, or null for a node that is not in the snapshot.
function flowOf(backendNodeId, maps) {
  const hit = maps.byBackendId.get(backendNodeId);
  if (!hit) return null;
  const { doc, nodeIdx } = hit;
  const tables = flowTables(doc, maps);
  return {
    block: `${doc.__index}:${tables.block[nodeIdx]}`,
    order: [...placeOfDocument(doc), nodeIdx],
    start: onPage(doc, cssBox(tables.start[nodeIdx], maps)),
    frames: framesAround(doc),
    boxes: [...boxesAround(doc, maps), boxChain(doc, tables.block[nodeIdx])],
    clip: clipTables(doc, maps).own[nodeIdx],
  };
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

// `view` is given for a node inside a frame: the part of the page where the
// frame shows its content (frameViewOf). Such a node is on screen only where it
// is inside that part too — a frame is a window of its own, and what is
// scrolled out of it cannot be seen however the page is scrolled. `view: null`
// is a frame that shows nothing.
function isInViewport(bbox, vp, view) {
  if (!bbox) return false;
  if (view === null || (view !== undefined && !intersectBoxes(bbox, view))) return false;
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
//
// For a node inside a frame (`view`, as for isInViewport) the same holds one
// level down: it is offered when it is in the part of the frame that shows, or
// within one more height of that part below it — what one scroll of the frame
// would bring in — and not otherwise, however close it would be on the page.
function isInPerceptionBand(bbox, vp, view) {
  if (!bbox) return false;
  if (view === null) return false;
  if (view !== undefined && !intersectBoxes(bbox, { x: view.x, y: view.y, width: view.width, height: view.height * 2 })) return false;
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
  buildSnapshotMaps, localBounds, getBounds, flowOf, boxesOf, compareOrder, getComputedStyles, stylesAt, styleAt, tagOf, parseSnapshotAttrs,
  onPage, frameMapping, quadBox, intersectBoxes, frameViewOf,
  isInViewport, isInPerceptionBand,
  documentUrl, resolveResourceUrl, cssUrls, cssBackgroundUrl, fontSizePx,
};
