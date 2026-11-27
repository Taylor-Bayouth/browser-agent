'use strict';

const { collectVisualImages } = require('./visual-images');
const {
  STYLE_PROPS, buildSnapshotMaps, localBounds, getBounds, getComputedStyles, stylesAt, tagOf, parseSnapshotAttrs,
  isInViewport, isInPerceptionBand, documentUrl, resolveResourceUrl, cssBackgroundUrl, fontSizePx,
} = require('./snapshot');

// Lowercase ARIA roles. CDP emits 'StaticText' etc. in CamelCase for
// Chrome-internal roles; ARIA roles are all lowercase.
const INTERACTIVE_ROLES = new Set([
  'button', 'link', 'textbox', 'combobox', 'checkbox',
  'radio', 'menuitem', 'menuitemcheckbox', 'menuitemradio',
  'tab', 'searchbox', 'slider', 'spinbutton', 'switch',
  'treeitem', 'option', 'columnheader', 'rowheader',
]);

// Roles that are a click target only when the author made them focusable. A
// date picker's days are grid cells with a tabindex and a click handler and
// nothing else — no button inside. A grid cell that cannot take focus is plain
// table content and stays text.
const FOCUSABLE_INTERACTIVE_ROLES = new Set(['gridcell']);

// Roles that signal "no semantics" — a focusable element with one of these
// is a custom widget (e.g. <div tabindex="0">). Landmark/region roles are
// intentionally excluded: they're page containers, not click targets.
const NON_SEMANTIC_ROLES = new Set(['generic', 'none', 'presentation', '', undefined, null]);

// 'StaticText' is Chrome-internal (CamelCase); the rest are ARIA lowercase.
// InlineTextBox / LineBreak are sub-runs of StaticText and are omitted.
const TEXT_ROLES = new Set([
  'heading', 'paragraph', 'StaticText', 'label', 'caption',
  'listitem', 'term', 'definition', 'blockquote', 'code',
]);

// A graphic that HAS an accessible name: a chart drawn on a <canvas
// aria-label="Revenue">, an <svg role="img">, a <div role="img">. The name is
// all the listing can say about it, so it is listed as a line of text in its
// place (and can be screenshotted by that ref). 'Canvas' is Chrome-internal,
// like 'StaticText'. A plain <img> is left out: it is a file, and is listed
// with its alt text among the page's images ([@v…]).
const GRAPHIC_ROLES = new Set(['image', 'Canvas', 'graphics-document']);

// Roles preserved as structural parents in tree mode. Everything else is
// pass-through: the node is skipped but its descendants bubble up.
const CONTAINER_ROLES = new Set([
  'RootWebArea',
  'main', 'navigation', 'banner', 'complementary', 'contentinfo',
  'region', 'search', 'form',
  'article', 'section', 'list', 'listitem', 'group', 'figure',
  'dialog', 'alertdialog', 'tabpanel', 'tablist', 'menu', 'menubar',
  'radiogroup', 'listbox', 'tree', 'treegrid', 'grid', 'table',
  'row', 'rowgroup', 'sectionheader', 'sectionfooter', 'status',
]);

const REGION_SOURCE_URL_PROP = '__browserAgentSourceUrl';
// On a text node: the listed node it sits inside (see linkTextToContainers).
const CONTAINER_PROP = '__browserAgentContainer';

// Tags whose rendered content the accessibility tree cannot describe: a
// <canvas> is raw pixels, an <img> is a bitmap, an <svg> is vector paint. When
// one of these carries information and has no accessible name, the AX-tree
// listing is silent about it and the agent is blind. We surface these as
// "unreadable regions" so the model can choose to take_screenshot. This is a
// deterministic structural fact ("a nameless graphic is rendered here"), NOT a
// heuristic guess about whether content is "missing" — we report, the model
// decides. nodeName is uppercase for HTML (CANVAS/IMG) and lowercase for the
// XML-cased SVG element, so all comparisons uppercase first.
//
// <iframe> is in REGION_ROLE but NOT OPAQUE_TAGS: it isn't opaque by accessible
// name, it's opaque when its content could not be read — it lives out-of-process
// (a cross-origin OOPIF), so that document never reaches this snapshot, or it is
// in the snapshot but its accessibility tree or position could not be had.
// collectRegions detects that separately. Only <iframe> is handled — legacy
// <frame>/<frameset> are deliberately out of scope.
//
// EMBEDDED_TAGS are content the page hands to something else to draw: a video,
// a plugin, the PDF viewer (a PDF opened in a tab is one <embed>). Name or no
// name, nothing of what they show is in the accessibility tree.
const OPAQUE_TAGS = new Set(['CANVAS', 'IMG', 'SVG']);
const EMBEDDED_TAGS = new Set(['VIDEO', 'EMBED', 'OBJECT']);
const REGION_ROLE = { CANVAS: 'canvas', IMG: 'image', SVG: 'graphic', IFRAME: 'iframe', VIDEO: 'video', EMBED: 'embedded', OBJECT: 'embedded' };

// ─── Pure helpers ────────────────────────────────────────────────────────────

function flattenProperties(properties) {
  const result = {};
  if (!properties) return result;
  for (const prop of properties) result[prop.name] = prop.value?.value ?? null;
  return result;
}

// Device-pixel → CSS-pixel scale, derived WITHOUT injecting JS into the page.
// getLayoutMetrics reports the same viewport/content box in both device pixels
// (layoutViewport / visualViewport / contentSize) and CSS pixels (the css*
// variants), so their ratio is exactly window.devicePixelRatio (display scale ×
// page zoom) — the value we'd otherwise have to Runtime.evaluate. The css* fields
// were added precisely because the originals are device-pixel, so the ratio is
// reliable; we try the most stable pairs first and fall back to 1 (no scaling).
function deriveDeviceScale(m) {
  if (!m) return 1;
  const pairs = [
    [m.contentSize?.width, m.cssContentSize?.width],
    [m.visualViewport?.clientWidth, m.cssVisualViewport?.clientWidth],
    [m.layoutViewport?.clientWidth, m.cssLayoutViewport?.clientWidth],
  ];
  for (const [dev, css] of pairs) {
    if (dev > 0 && css > 0) {
      const s = dev / css;
      if (Number.isFinite(s) && s > 0) return s;
    }
  }
  return 1;
}

// Discard elements that have a bbox but aren't actually reachable: hidden via
// CSS, pointer-events:none, or zero-area.
//
// `opacity:0` is the subtle one. It usually means "invisible" — but some sites
// render a native input transparent and draw the visible control with a sibling
// (some sites do this). Keep that escape hatch only for focusable
// input-like roles; an opacity:0 button or generic click target is not a useful
// visual target and should not be offered to the model.
const TRANSPARENT_INPUT_ROLES = new Set([
  'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton',
]);

function isLeanVisible(bbox, style, focusable = false, role = null) {
  if (!bbox || bbox.width === 0 || bbox.height === 0) return false;
  if (!style) return true;
  if (style.display === 'none') return false;
  if (style.visibility === 'hidden') return false;
  if (style['pointer-events'] === 'none') return false;
  if (style.opacity === '0' && !(focusable && TRANSPARENT_INPUT_ROLES.has(role))) return false;
  return true;
}

// A node with no interactive role and no focusability can still be a click
// target: sites routinely attach onclick to a plain <div>/<span> and signal it
// only with `cursor: pointer` (often plus an aria-label for the name). We treat
// a *named*, non-semantic, pointer-cursored node as interactive.
//
// Name-gated on purpose, for two reasons:
//   1. `cursor` is an INHERITED CSS property — every descendant of a clickable
//      region also computes `cursor:pointer`. Requiring an accessible name keeps
//      us to the labelled targets (icon buttons, aria-label'd divs) instead of
//      dragging in every nested wrapper span.
//   2. A node that has an accessible name is, by that fact, not `ignored` in the
//      AX tree — so the name gate also keeps us clear of ignored nodes for free.
// Clickable containers that carry visible *text* rather than a label are reached
// instead via their @t text node (click accepts @t refs), so they don't need
// this path.
function isCursorClickable(role, name, style) {
  return NON_SEMANTIC_ROLES.has(role)
    && typeof name === 'string' && name.trim() !== ''
    && style?.cursor === 'pointer';
}

function bboxArr(b) {
  return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)];
}

// AX `invalid` is a TOKEN, not a boolean: "false" (the overwhelmingly common
// case) | "true" | "grammar" | "spelling". The "false" string is itself truthy,
// so a naive `if (props.invalid)` would flag every field — test against it
// explicitly. Any non-false token means the control failed validation, which is
// a direct, reliable signal for form-filling (far better than hoping a nearby
// error string happened to surface as a @t node).
function isInvalid(v) {
  return v != null && v !== false && v !== 'false';
}

// AX `hasPopup` is also a token: "false" (no popup) | "true" | "menu" |
// "listbox" | "tree" | "grid" | "dialog". Same "false"-is-a-truthy-string trap
// as isInvalid. Returns the popup kind to surface — so the model knows a click
// opens something, and what — or null when the element opens nothing.
function popupKind(v) {
  if (v == null || v === false || v === 'false') return null;
  return v === true ? 'true' : String(v);
}

// The property is spelled `hasPopup` in what Chrome sends. (It was read as
// `haspopup` here, so no element was ever marked as opening a menu.)
function popupOf(props) {
  return popupKind(props.hasPopup ?? props.haspopup);
}

// AX `checked` and `pressed` are tokens too — "true" | "false" | "mixed", as
// STRINGS — and `selected` / `expanded` are booleans. Read as-is, the string
// "false" is truthy: every checkbox and radio button came out as ticked.
// Returns true, false, 'mixed', or null when the node has no such state.
function triState(v) {
  if (v === true || v === 'true') return true;
  if (v === false || v === 'false') return false;
  if (v === 'mixed') return 'mixed';
  return null;
}

// The states of a control, read off its AX properties, onto `out`. A state the
// node does not have is left off; one it has is always true, false or 'mixed'.
function addStates(out, props) {
  for (const key of ['checked', 'pressed', 'selected', 'expanded']) {
    const state = triState(props[key]);
    if (state !== null) out[key] = state;
  }
  const popup = popupOf(props);
  if (popup) out.haspopup = popup;
  if (props.multiline === true) out.multiline = true;
  if (props.required === true) out.required = true;
  if (isInvalid(props.invalid)) out.invalid = true;
  if (props.disabled === true) out.disabled = true;
  if (props.focused === true) out.focused = true;
  return out;
}

// A password field's value must never reach the model. Chrome hands the value of
// an <input type="password"> over as one dot per character, and the value of a
// field that only LOOKS like one (see collectPasswordIds) in the clear. Either
// way the field gets a fixed placeholder when it is non-empty, so the model
// still knows it was filled (and need not re-type) without seeing the secret —
// and the fixed length never leaks how long the password is.
function safeValue(node, isPassword) {
  const v = node.value?.value;
  if (v == null || v === '') return null;
  return isPassword ? '••••••' : v;
}

// ─── Unreadable-region detection ───────────────────────────────────────────────
//
// Source of truth is the DOMSnapshot, not the AX tree: the very nodes we care
// about (a chart canvas, an alt-less image) are exactly the ones the AX tree
// drops or marks ignored, so we read tags + attributes straight from the DOM.
// Accessible-name semantics are honoured the way the platform defines them.

// Does this graphic already carry an accessible name (so its content is not
// "unreadable")? Mirrors how the platform names these elements:
//   - aria-label / aria-labelledby name any element.
//   - <img>: the presence of an `alt` attribute — even alt="" — is the author
//     declaring intent (alt="" means "decorative, skip me"); only a *missing*
//     alt is an unnamed image.
//   - <svg>: a child <title> element is its accessible name.
function hasAccessibleName(tag, attrs, hasTitleChild) {
  if (attrs['aria-label']?.trim()) return true;
  if (attrs['aria-labelledby']?.trim()) return true;
  if (tag === 'IMG' && 'alt' in attrs) return true;
  if (tag === 'SVG' && hasTitleChild) return true;
  return false;
}

// Walk parentIndex up to the document root, reporting whether the node sits
// inside a link or button. Such a graphic is the control's icon — the control
// is the named, actionable thing and is already listed — so we don't surface
// the icon as its own region. parentIndex is per-document; the guard bounds a
// malformed (cyclic) tree.
function hasControlAncestor(idx, parentIndex, tagAt) {
  let p = parentIndex[idx];
  for (let guard = 0; p != null && p >= 0 && guard < 4096; guard++) {
    const t = tagAt(p);
    if (t === 'A' || t === 'BUTTON') return true;
    p = parentIndex[p];
  }
  return false;
}

function isControlTag(tag) {
  return tag === 'A' || tag === 'BUTTON';
}

function hiddenSourceUrl(node) {
  return node?.[REGION_SOURCE_URL_PROP] || null;
}

function setHiddenSourceUrl(node, url) {
  if (!node || !url) return node;
  Object.defineProperty(node, REGION_SOURCE_URL_PROP, {
    value: url,
    enumerable: false,
    configurable: true,
  });
  return node;
}

function hasNonRepeatingBackground(style) {
  const repeat = String(style?.['background-repeat'] || '').toLowerCase();
  if (!repeat) return false;
  return repeat.split(',').every(layer => layer.includes('no-repeat'));
}

// A graphic no bigger than the text around it is a glyph — a bullet, a chevron,
// a status dot, an emoji image — not a picture with something to read. "The
// text around it" is the node's own font size (inherited from its parent), so
// the yardstick follows the page: both sides must be under two lines' worth of
// that size. Telling the model to screenshot each of those is noise.
const GLYPH_EMS = 2;
function isGlyphSized(bbox, style) {
  const limit = fontSizePx(style) * GLYPH_EMS;
  return !bbox || (bbox.width < limit && bbox.height < limit);
}

// Is the node at `idx` drawn at all? `visibility` is inherited, so the node's
// own computed value settles it. `opacity` is not: a transparent ancestor hides
// everything inside it while each descendant still computes opacity 1, so the
// ancestors are checked too.
function isPainted(doc, idx, parentIndex, maps) {
  const own = stylesAt(doc, idx, maps);
  if (own?.visibility === 'hidden' || own?.visibility === 'collapse') return false;
  for (let i = idx, guard = 0; i != null && i >= 0 && guard < 4096; i = parentIndex[i], guard++) {
    if (stylesAt(doc, i, maps)?.opacity === '0') return false;
  }
  return true;
}

// backendNodeIds of every field whose value is a secret, so the element builders
// can keep its value — and the text inside it — out of the brief:
//   - <input type="password">;
//   - a field that the page marks as a password without that type:
//     autocomplete="current-password" / "new-password" (the "show password"
//     toggle turns type into "text" and leaves this in place);
//   - a field whose text is drawn as dots by CSS (-webkit-text-security) —
//     a password field in everything but name. This needs `maps` (styles).
// One cheap pass over the same node tables collectRegions walks.
const PASSWORD_AUTOCOMPLETE = /\b(?:current|new)-password\b/i;
function collectPasswordIds(snapshot, maps = null) {
  const ids = new Set();
  const strings = snapshot.strings || [];
  for (const doc of snapshot.documents || []) {
    const nodes = doc.nodes;
    if (!nodes) continue;
    const nodeName = nodes.nodeName ?? [];
    const backendIds = nodes.backendNodeId ?? [];
    const attributes = nodes.attributes ?? [];
    for (let i = 0; i < nodeName.length; i++) {
      const tag = (typeof nodeName[i] === 'number' ? (strings[nodeName[i]] || '') : '').toUpperCase();
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') continue;
      const attrs = parseSnapshotAttrs(attributes[i], strings);
      const masked = maps && doc.__layoutMap
        ? (stylesAt(doc, i, maps)?.['-webkit-text-security'] || 'none') !== 'none'
        : false;
      if ((tag === 'INPUT' && (attrs.type || '').toLowerCase() === 'password')
          || PASSWORD_AUTOCOMPLETE.test(attrs.autocomplete || '')
          || masked) {
        ids.add(backendIds[i]);
      }
    }
  }
  return ids;
}

// The address of the file behind a region, for save_file — when it has one.
function regionSourceUrl({ tag, attrs, bgUrl, baseUrl }) {
  if (bgUrl) return resolveResourceUrl(bgUrl, baseUrl);
  if (tag === 'IMG') return resolveResourceUrl(attrs.currentSrc || attrs.src, baseUrl);
  if (tag === 'VIDEO') return resolveResourceUrl(attrs.src, baseUrl);
  if (tag === 'EMBED' || tag === 'OBJECT') {
    const raw = String((tag === 'EMBED' ? attrs.src : attrs.data) || '').trim();
    // A PDF opened in a tab is shown by one <embed> that points nowhere: the
    // document itself is the file.
    if ((!raw || raw === 'about:blank') && /pdf/i.test(attrs.type || '')) return baseUrl;
    return /^https?:/i.test(resolveResourceUrl(raw, baseUrl) || '') ? resolveResourceUrl(raw, baseUrl) : null;
  }
  return null;
}

// Scan the DOMSnapshot for content the listing can't speak to:
//   - rendered, unnamed canvas/img/svg graphics;
//   - a CSS background image on an element with nothing inside it (a <div> used
//     as a picture);
//   - video, embedded and plugin content (a PDF in a tab is one of these);
//   - iframes whose content could not be read: a cross-origin frame, whose
//     document lives in another process and is absent from the snapshot, or a
//     same-process one listed in maps.unreadableDocs.
// Returns region descriptors { role, bbox, inViewport, backendNodeId, detail? }
// in document order. `maps` is the snapshot index built by buildSnapshotMaps
// (also carries the dpr scale and the frame offsets).
function collectRegions(snapshot, maps, viewport, opts) {
  const strings = snapshot.strings;
  const regions = [];
  const documents = snapshot.documents || [];
  for (const doc of documents) {
    const nodes = doc.nodes;
    if (!nodes) continue;
    const nodeName = nodes.nodeName ?? [];
    const nodeType = nodes.nodeType ?? [];
    const parentIndex = nodes.parentIndex ?? [];
    const backendIds = nodes.backendNodeId ?? [];
    const attributes = nodes.attributes ?? [];
    const tagAt = (i) => (typeof nodeName[i] === 'number' ? (strings[nodeName[i]] || '') : '').toUpperCase();
    const baseUrl = documentUrl(doc, strings);

    // Pre-pass: which element indices own a <title> child (an svg's name), and
    // which have an element inside them at all.
    const titleParents = new Set();
    const hasElementChild = new Set();
    for (let i = 0; i < nodeName.length; i++) {
      const p = parentIndex[i];
      if (p == null || p < 0) continue;
      const tag = tagAt(i);
      if (tag === 'TITLE') titleParents.add(p);
      // nodeType 1 is an element; a snapshot without node types (a test double)
      // falls back to "has a tag name that is not a text or comment node".
      if (nodeType.length ? nodeType[i] === 1 : (tag && !tag.startsWith('#'))) hasElementChild.add(p);
    }

    // contentDocumentIndex (RareIntegerData: a sparse {index, value}) maps an
    // iframe node to the document embedded for it in THIS snapshot — a
    // same-process frame, read along with the page. An <iframe> missing from it
    // is cross-origin (out-of-process, document absent) or unloaded.
    const embedded = new Map();
    const cd = nodes.contentDocumentIndex;
    for (let k = 0; k < (cd?.index?.length ?? 0); k++) embedded.set(cd.index[k], cd.value?.[k]);

    for (let i = 0; i < nodeName.length; i++) {
      const tag = tagAt(i);
      const isGraphic = OPAQUE_TAGS.has(tag);
      const isEmbedded = EMBEDDED_TAGS.has(tag);
      const isFrame = tag === 'IFRAME';   // <iframe> only — legacy <frame> is out of scope
      const style = stylesAt(doc, i, maps);
      const bgUrl = !isGraphic && !isFrame && !isEmbedded ? cssBackgroundUrl(style) : null;
      const isCssBackground = !!bgUrl;
      if (!isGraphic && !isFrame && !isEmbedded && !isCssBackground) continue;

      const attrs = parseSnapshotAttrs(attributes[i], strings);
      if (attrs['aria-hidden'] === 'true') continue;            // author hid it from a11y → decorative

      if (isCssBackground) {
        if (isControlTag(tag) || hasControlAncestor(i, parentIndex, tagAt)) continue;
        if (!hasNonRepeatingBackground(style)) continue;
        // A background behind other content (a page or section backdrop) is
        // decoration; only an element with nothing in it is a picture.
        if (hasElementChild.has(i)) continue;
      } else if (isGraphic) {
        if (hasAccessibleName(tag, attrs, titleParents.has(i))) continue;
      } else if (isFrame && embedded.has(i)) {
        // Same-process iframe: its content is in the brief — unless it could
        // not be read, in which case the model must at least be told it is there.
        const frameDoc = documents[embedded.get(i)];
        if (!maps.unreadableDocs?.has(frameDoc)) continue;
      }
      if (hasControlAncestor(i, parentIndex, tagAt)) continue;  // icon/frame inside a link/button

      const bbox = getBounds(backendIds[i], maps);
      if (!bbox || bbox.width === 0 || bbox.height === 0) continue;  // not rendered
      if ((isGraphic || isCssBackground) && isGlyphSized(bbox, style)) continue;
      if (!isPainted(doc, i, parentIndex, maps)) continue;
      const inViewport = isInViewport(bbox, viewport);
      // Filter on the perception band (viewport + one screen of look-ahead);
      // `inViewport` stays the honest on-screen flag. See isInPerceptionBand.
      if (opts.inViewportOnly && !isInPerceptionBand(bbox, viewport)) continue;
      // backendNodeId rides along so the caller can register a lookup entry (used
      // to crop a screenshot to this region); it's stripped before the region
      // lands in the brief, like elements/text never expose their node id.
      const region = { role: isCssBackground ? 'image' : REGION_ROLE[tag], bbox, inViewport, backendNodeId: backendIds[i] };
      // What kind of embedded content, when the page says: "application/pdf".
      if (isEmbedded && attrs.type) region.detail = String(attrs.type).trim().toLowerCase();
      setHiddenSourceUrl(region, regionSourceUrl({ tag, attrs, bgUrl, baseUrl }));
      regions.push(region);
    }
  }
  return regions;
}

// ─── Frames ───────────────────────────────────────────────────────────────────
//
// A page's accessibility tree stops at each <iframe>: what is inside is a
// separate tree, asked for by frame. The DOM snapshot, by contrast, already
// holds one document per same-process frame — but with every node positioned
// relative to its own frame.
//
// So for each frame document in the snapshot, placeFrames
//   - fetches the frame's accessibility tree, and
//   - measures where the frame's content sits on the page: the frame's <html>
//     element is asked for its position as the top page sees it (one
//     DOM.getContentQuads call), and the difference from its position in its
//     own document is the frame's offset — borders, padding, nesting and the
//     frame's own scrolling included, with no arithmetic about any of them.
// The offset is stored on the document (`__offset`), where getBounds applies it.
//
// A frame whose tree or position cannot be had (it is not rendered, it went
// away meanwhile) is put in maps.unreadableDocs: its nodes get no position, and
// collectRegions lists the <iframe> itself as an unreadable region instead.
// Frames from other sites live in another process and are not in the snapshot
// at all; they are listed as regions as before.
//
// Returns the accessibility trees of the readable frames, in document order.
async function placeFrames(client, snapshot, maps, viewport) {
  const documents = snapshot.documents || [];
  maps.unreadableDocs = new Set();
  if (documents.length < 2) return [];
  const strings = snapshot.strings || [];
  // Geometry queries by node id need the DOM domain switched on.
  try { await client.DOM?.enable?.(); } catch {}

  const read = async (doc) => {
    doc.__offset = null;   // until placed
    try {
      // The <html> ELEMENT (node type 1): "<!doctype html>" is a node named
      // "html" too, and it has no box.
      const names = doc.nodes?.nodeName ?? [];
      const types = doc.nodes?.nodeType ?? [];
      const htmlIdx = names.findIndex((n, i) => (strings[n] || '').toUpperCase() === 'HTML' && (!types.length || types[i] === 1));
      const local = htmlIdx >= 0 ? localBounds(doc, htmlIdx, maps) : null;
      const frameId = typeof doc.frameId === 'number' ? strings[doc.frameId] : doc.frameId;
      if (!local || !frameId) throw new Error('frame has no layout');
      const [{ quads }, tree] = await Promise.all([
        client.DOM.getContentQuads({ backendNodeId: doc.nodes.backendNodeId[htmlIdx] }),
        client.Accessibility.getFullAXTree({ frameId }),
      ]);
      const q = quads?.[0];
      if (!Array.isArray(q) || q.length < 8) throw new Error('frame is not rendered');
      // The quad is relative to the visible page; add the page's scroll to get
      // page coordinates, then subtract where <html> is in its own document.
      doc.__offset = {
        x: Math.min(q[0], q[2], q[4], q[6]) + viewport.scrollX - local.x,
        y: Math.min(q[1], q[3], q[5], q[7]) + viewport.scrollY - local.y,
      };
      return tree;
    } catch (err) {
      if (process.env.BROWSER_AGENT_DEBUG_FRAMES) console.error(`[frames] could not read a frame: ${err?.message || err}`);
      maps.unreadableDocs.add(doc);
      return null;
    }
  };
  const trees = await Promise.all(documents.slice(1).map(read));
  return trees.filter(t => t && Array.isArray(t.nodes));
}

// ─── Which document a node belongs to ─────────────────────────────────────────
//
// A node is named, towards Chrome, by a number (its backendNodeId). That number
// identifies it only within the page as loaded: a new page can run in a new
// process, where node numbers start again from the same small values — so "node
// 57" on the page that was read and "node 57" on the page that is open now can
// be two different elements.
//
// What tells them apart is the document. Every time a frame loads a new
// document it gets a new loader id; the same document — however much its
// content changes, and through in-page navigation — keeps it. So each document
// in the snapshot gets a token, "<frameId>:<loaderId>", and a node's identity
// is its document's token plus its number. The controller uses that to give an
// element the same ref for as long as it exists (RefSpace in lib/browser.js),
// and to refuse a ref whose document is no longer the one that is open.
//
// Reading a page takes several requests, and a frame can load a new document
// between two of them. So the frames are asked which document they hold both
// before and after the read, and a document gets a token only when its frame
// gave the same answer both times. Otherwise the token is '' — "cannot say" —
// and the controller treats that snapshot's nodes as new.

// Which document each frame holds right now: frame id → loader id. Null when
// the session cannot be asked (a hand-made one).
async function frameLoaders(Page) {
  if (typeof Page?.getFrameTree !== 'function') return null;
  const { frameTree } = await Page.getFrameTree();
  const loaders = new Map();
  (function walk(tree) {
    if (!tree) return;
    if (tree.frame?.id) loaders.set(tree.frame.id, tree.frame.loaderId || '');
    for (const child of tree.childFrames || []) walk(child);
  })(frameTree);
  return loaders;
}

// One token per snapshot document, in snapshot order (index 0 is the page).
// `before` and `after` are frameLoaders() from either side of the read.
function documentTokens(snapshot, before, after) {
  const strings = snapshot.strings || [];
  return (snapshot.documents || []).map(doc => {
    const frameId = typeof doc.frameId === 'number' ? strings[doc.frameId] : doc.frameId;
    const loader = frameId ? before?.get(frameId) : null;
    return loader && after?.get(frameId) === loader ? `${frameId}:${loader}` : '';
  });
}

// For every ref that names a node inside a frame: which document (an index into
// the tokens above). Refs in the page's own document are left out.
function frameOfRefs(lookup, snapshot, maps) {
  const index = new Map((snapshot.documents || []).map((doc, i) => [doc, i]));
  const frames = {};
  for (const [ref, id] of Object.entries(lookup)) {
    if (typeof id !== 'number') continue;
    const at = index.get(maps.byBackendId.get(id)?.doc) ?? 0;
    if (at > 0) frames[ref] = at;
  }
  return frames;
}

// ─── What a node is ───────────────────────────────────────────────────────────

// Is this AX node something to act on? Returns why ('role' | 'focusable' |
// 'cursor'), or null. `style` is looked up only for the one case that needs it.
function interactiveSource(node, props, interactiveRoles, maps) {
  const role = node.role?.value;
  if (interactiveRoles.has(role)) return 'role';
  if (props.focusable === true && (NON_SEMANTIC_ROLES.has(role) || FOCUSABLE_INTERACTIVE_ROLES.has(role))) return 'focusable';
  const name = node.name?.value;
  if (NON_SEMANTIC_ROLES.has(role) && name?.trim()
      && isCursorClickable(role, name, getComputedStyles(node.backendDOMNodeId, maps))) return 'cursor';
  return null;
}

// Is this AX node a line of text for the listing? Text roles with a name; and a
// NAMED graphic that is not a plain <img> (see GRAPHIC_ROLES).
function isTextNode(node, maps) {
  const role = node.role?.value;
  if (!node.name?.value?.trim()) return false;
  if (TEXT_ROLES.has(role)) return true;
  return GRAPHIC_ROLES.has(role) && tagOf(node.backendDOMNodeId, maps) !== 'IMG';
}

// The role shown for a text line. Chrome's internal 'Canvas' reads as 'canvas'.
function textRole(node) {
  const role = node.role?.value ?? null;
  return role === 'Canvas' ? 'canvas' : role;
}

// The choices of a dropdown that is closed. A closed <select> has its options
// in the accessibility tree but not on the page — they have no position, so
// they are not listed and cannot be clicked. Their names are attached to the
// dropdown itself, so the model can see what there is to choose from.
function closedChoices(node, byId, listed) {
  const names = [];
  const queue = [...(node.childIds || [])];
  for (let i = 0; i < queue.length; i++) {
    const child = byId.get(queue[i]);
    if (!child) continue;
    if (child.role?.value === 'option') {
      if (listed.has(child)) return [];   // the options are on the page (an open list): they are listed themselves
      const name = child.name?.value?.trim();
      if (name) names.push(name);
      continue;
    }
    queue.push(...(child.childIds || []));
  }
  return names;
}

// Is this node inside a field whose value is a secret?
function insideSecret(node, byId, passwordIds) {
  if (!passwordIds?.size) return false;
  for (let p = byId.get(node.parentId), guard = 0; p && guard < 4096; p = byId.get(p.parentId), guard++) {
    if (passwordIds.has(p.backendDOMNodeId)) return true;
  }
  return false;
}

// Remember, on a text node of the brief, which listed node it sits inside: the
// nearest ancestor in the accessibility tree that is itself in the brief. A
// link's label is a text node inside the link; a heading's text is a text node
// inside the heading. The listing uses this to leave out a text line that only
// repeats what the line for its container already says (see reduce.js). Kept
// non-enumerable: it is not part of the brief's content or its hash.
function linkTextToContainers(textEntries, byId, listed) {
  for (const { node, out } of textEntries) {
    for (let p = byId.get(node.parentId), guard = 0; p && guard < 4096; p = byId.get(p.parentId), guard++) {
      const container = listed.get(p);
      if (container) {
        Object.defineProperty(out, CONTAINER_PROP, { value: container, enumerable: false, configurable: true });
        break;
      }
    }
  }
}

function containerOf(textNode) {
  return textNode?.[CONTAINER_PROP] || null;
}

// ─── Tree mode builders ───────────────────────────────────────────────────────

function buildTreeInteractive(node, props, bbox, inViewport, ref, isPassword) {
  const out = { ref, role: node.role?.value };
  const name = node.name?.value;
  if (name) out.name = name;
  out.bbox = bboxArr(bbox);
  if (inViewport) out.inViewport = true;
  const value = safeValue(node, isPassword);
  if (value != null) out.value = value;
  if (props.url) out.url = props.url;
  return addStates(out, props);
}

function buildTreeText(node, props, bbox, inViewport, ref) {
  const out = { ref, role: textRole(node), name: node.name.value };
  if (bbox) out.bbox = bboxArr(bbox);
  if (inViewport) out.inViewport = true;
  if (typeof props.level === 'number') out.level = props.level;
  return out;
}

// `trees` is the page's accessibility tree followed by one per readable frame.
// Each frame's content is added under the root as an { role: 'iframe' } node.
function buildTree(trees, maps, viewport, opts) {
  const counts = { interactive: 0, text: 0 };
  const lookup = {};

  const interactiveRoles = opts.interactiveRoles
    ? new Set(opts.interactiveRoles)
    : INTERACTIVE_ROLES;
  const containerRoles = opts.containerRoles
    ? new Set(opts.containerRoles)
    : CONTAINER_ROLES;

  function buildOne(axResult) {
    const byId = new Map();
    for (const n of axResult.nodes) byId.set(n.nodeId, n);

    function collect(nodeId) {
      const node = byId.get(nodeId);
      if (!node) return [];

      const role = node.role?.value;
      const props = flattenProperties(node.properties);
      const id = node.backendDOMNodeId;
      const bbox = getBounds(id, maps);
      const inViewport = isInViewport(bbox, viewport);

      if (!node.ignored) {
        if (interactiveSource(node, props, interactiveRoles, maps)) {
          const style = getComputedStyles(id, maps);
          if (!isLeanVisible(bbox, style, props.focusable === true, role)) return [];
          // Filter on the perception band; `inViewport` stays the on-screen flag.
          if (opts.inViewportOnly && !isInPerceptionBand(bbox, viewport)) return [];
          counts.interactive++;
          const ref = `@e${counts.interactive}`;
          lookup[ref] = id;
          return [buildTreeInteractive(node, props, bbox, inViewport, ref, maps.passwordIds?.has(id))];
        }

        if (isTextNode(node, maps)) {
          if (!bbox || bbox.width === 0 || bbox.height === 0) return [];
          // Filter on the perception band; `inViewport` stays the on-screen flag.
          if (opts.inViewportOnly && !isInPerceptionBand(bbox, viewport)) return [];
          if (insideSecret(node, byId, maps.passwordIds)) return [];
          counts.text++;
          const ref = `@t${counts.text}`;
          lookup[ref] = id;
          return [buildTreeText(node, props, bbox, inViewport, ref)];
        }
      }

      const children = (node.childIds || []).flatMap(collect);

      if (!node.ignored && containerRoles.has(role)) {
        if (children.length === 0) return [];
        if (children.length === 1 && !node.name?.value) return children;
        const out = { role };
        if (node.name?.value) out.name = node.name.value;
        out.children = children;
        return [out];
      }

      return children;
    }

    const roots = axResult.nodes.filter(n => !n.parentId);
    if (!roots.length) return null;
    const root = roots.reduce((a, b) =>
      (b.childIds?.length || 0) > (a.childIds?.length || 0) ? b : a
    );
    return collect(root.nodeId)[0] || null;
  }

  let tree = buildOne(trees[0]);
  for (const frameTree of trees.slice(1)) {
    const content = buildOne(frameTree);
    if (!content) continue;
    const frame = { role: 'iframe', children: content.children && !content.ref ? content.children : [content] };
    if (!tree) tree = { role: 'RootWebArea', children: [frame] };
    else if (Array.isArray(tree.children)) tree.children.push(frame);
    else tree = { role: 'RootWebArea', children: [tree, frame] };
  }
  return { tree, counts, lookup };
}

// ─── Flat mode builders ───────────────────────────────────────────────────────

function buildLeanElement(node, props, ref, bbox, inViewport, isPassword) {
  const out = { ref, role: node.role?.value ?? null, name: node.name?.value ?? null, bbox, inViewport };
  const value = safeValue(node, isPassword);
  if (value != null) out.value = value;
  if (props.url) out.url = props.url;
  return addStates(out, props);
}

// ─── Main extraction ──────────────────────────────────────────────────────────

async function performExtract(client, opts = {}) {
  const start = Date.now();
  const format = opts.format || (opts.tree ? 'tree' : opts.lean ? 'lean' : 'full');
  if (!['tree', 'lean', 'full'].includes(format)) {
    throw new Error(`unknown extract format "${format}" (expected: tree, lean, full)`);
  }

  // The caller (Session) enables the Accessibility domain once and caches that,
  // so we don't re-enable it on every snapshot here. Direct callers of
  // performExtract must enable it themselves.
  const { Accessibility, DOMSnapshot, Page } = client;

  // Which document each frame holds, asked again once everything is read (see
  // "Which document a node belongs to").
  const loadersBefore = await frameLoaders(Page);
  const [axResult, snapshotResult, layoutMetrics] = await Promise.all([
    Accessibility.getFullAXTree(),
    DOMSnapshot.captureSnapshot({
      computedStyles: STYLE_PROPS,
      includeDOMRects: false,
      includeBlendedBackgroundColors: false,
      includeTextColorOpacities: false,
    }),
    Page.getLayoutMetrics(),
  ]);

  const viewport = {
    width: layoutMetrics.cssLayoutViewport.clientWidth,
    height: layoutMetrics.cssLayoutViewport.clientHeight,
    scrollX: layoutMetrics.cssLayoutViewport.pageX,
    scrollY: layoutMetrics.cssLayoutViewport.pageY,
    // Full scrollable document size — lets the consumer report scroll position
    // and whether more content lies above/below the current view.
    contentWidth: layoutMetrics.cssContentSize?.width ?? null,
    contentHeight: layoutMetrics.cssContentSize?.height ?? null,
  };

  const maps = buildSnapshotMaps(snapshotResult);

  // Snapshot bounds are in DEVICE pixels; normalise to CSS pixels by dividing by
  // the device-pixel ratio (display scale × page zoom). We derive that ratio from
  // getLayoutMetrics — which already reports the same boxes in both unit systems —
  // instead of reading window.devicePixelRatio via Runtime.evaluate, so the
  // perception pass injects NO script into the page (the no-footprint contract).
  // Defaults to 1 on a 1:1 display; dump it with BROWSER_AGENT_DEBUG_COORDS=1 to confirm
  // on a Retina/scaled display.
  maps.scale = deriveDeviceScale(layoutMetrics);
  // backendNodeIds of fields holding a secret, so the element builders can keep
  // their values out of the brief — a secret must never reach the model.
  maps.passwordIds = collectPasswordIds(snapshotResult, maps);
  if (process.env.BROWSER_AGENT_DEBUG_COORDS) console.error(`[extract] bounds scale = ${maps.scale}`);

  // What is inside the page's same-process frames: their trees, and where their
  // content sits on the page. The page's own tree comes first.
  const trees = [axResult, ...await placeFrames(client, snapshotResult, maps, viewport)];
  // Every node number in this snapshot has now been read.
  const loadersAfter = loadersBefore ? await frameLoaders(Page) : null;
  const totalAXNodes = trees.reduce((n, t) => n + t.nodes.length, 0);

  const base = {
    schemaVersion: '2.0',
    url: null,    // populated by Session from target info
    title: null,
    timestamp: new Date().toISOString(),
    viewport,
    // The documents this snapshot was read from, as tokens; `frames` (added
    // below) says which one a ref's node is in when it is not the first.
    documents: documentTokens(snapshotResult, loadersBefore, loadersAfter),
  };

  if (format === 'tree') {
    const { tree, counts, lookup } = buildTree(trees, maps, viewport, opts);
    return {
      ...base,
      tree,
      lookup,
      frames: frameOfRefs(lookup, snapshotResult, maps),
      stats: {
        totalAXNodes,
        interactiveReturned: counts.interactive,
        textReturned: counts.text,
        elapsedMs: Date.now() - start,
      },
    };
  }

  // full / lean flat mode
  const interactiveRoles = opts.interactiveRoles ? new Set(opts.interactiveRoles) : INTERACTIVE_ROLES;

  const stats = { totalAXNodes, interactiveFound: 0, textFound: 0, withBounds: 0, inViewport: 0, returned: 0 };
  const lookup = {};
  const elements = [];
  const text = [];

  // One accessibility tree at a time (the page, then each frame): node ids are
  // only unique within a tree.
  for (const tree of trees) {
    const byId = new Map();
    for (const n of tree.nodes) byId.set(n.nodeId, n);
    const listed = new Map();       // AX node → the brief node made from it
    const textEntries = [];

    for (const node of tree.nodes) {
      if (node.ignored) continue;
      const props = flattenProperties(node.properties);
      const id = node.backendDOMNodeId;
      const role = node.role?.value;

      const source = interactiveSource(node, props, interactiveRoles, maps);
      if (source) {
        stats.interactiveFound++;
        const bbox = getBounds(id, maps);
        const style = getComputedStyles(id, maps);
        const inViewport = isInViewport(bbox, viewport);
        if (bbox) stats.withBounds++;
        if (inViewport) stats.inViewport++;
        // Filter on the perception band (viewport + one screen of look-ahead) so the
        // model can act on a just-below-the-fold target without a scroll-to-look
        // turn; `inViewport` remains the honest on-screen flag. See isInPerceptionBand.
        const offered = !(opts.inViewportOnly && !isInPerceptionBand(bbox, viewport))
          && !(format === 'lean' && !isLeanVisible(bbox, style, props.focusable === true, role));
        if (offered) {
          const ref = `@e${elements.length + 1}`;
          lookup[ref] = id;
          let out;
          if (format === 'lean') {
            out = buildLeanElement(node, props, ref, bbox, inViewport, maps.passwordIds?.has(id));
          } else {
            const isPassword = maps.passwordIds?.has(id);
            out = {
              ref,
              role: role ?? null,
              name: node.name?.value ?? null,
              source,
              value: safeValue(node, isPassword),
              focusable: props.focusable ?? null,
              focused: props.focused ?? null,
              expanded: triState(props.expanded),
              checked: triState(props.checked),
              pressed: triState(props.pressed),
              selected: triState(props.selected),
              haspopup: popupOf(props),
              multiline: props.multiline ?? null,
              required: props.required ?? null,
              invalid: props.invalid ?? null,
              disabled: props.disabled ?? null,
              url: props.url ?? null,
              bbox,
              inViewport,
              computedStyle: style,
            };
          }
          elements.push(out);
          listed.set(node, out);
        }
      }

      if (isTextNode(node, maps)) {
        stats.textFound++;
        const bbox = getBounds(id, maps);
        const inViewport = isInViewport(bbox, viewport);
        // Filter on the perception band; `inViewport` stays the on-screen flag.
        if (opts.inViewportOnly && !isInPerceptionBand(bbox, viewport)) continue;
        if (format === 'lean' && (!bbox || bbox.width === 0 || bbox.height === 0)) continue;
        // The text inside a password field is the password (or one dot per
        // character of it).
        if (insideSecret(node, byId, maps.passwordIds)) continue;

        const ref = `@t${text.length + 1}`;
        lookup[ref] = id;
        const out = format === 'lean'
          ? { ref, role: textRole(node), name: node.name.value, bbox, inViewport }
          : { ref, role: textRole(node), name: node.name.value, level: null, bbox, inViewport };
        if (typeof props.level === 'number') out.level = props.level;
        text.push(out);
        // A node can be both (a focusable heading): the element is the container.
        if (!listed.has(node)) listed.set(node, out);
        textEntries.push({ node, out });
      }
    }

    // A closed dropdown says what it offers.
    for (const [node, out] of listed) {
      const role = node.role?.value;
      if (role !== 'combobox' && role !== 'listbox') continue;
      const choices = closedChoices(node, byId, listed);
      if (choices.length) out.options = choices;
    }
    linkTextToContainers(textEntries, byId, listed);
  }
  stats.returned = elements.length;

  // Rendered graphics and embedded content the listing above can't speak to
  // (charts, maps, scanned text, CAPTCHAs, video, PDFs, unreadable frames). Each
  // gets an @r ref + lookup entry so the model can take_screenshot(@rN) and have
  // the capture cropped to its bbox. take_screenshot and save_file accept @r;
  // click/type/read_text reject it.
  const regions = collectRegions(snapshotResult, maps, viewport, opts);
  for (let i = 0; i < regions.length; i++) {
    const ref = `@r${i + 1}`;
    lookup[ref] = regions[i].backendNodeId;
    const region = { ref, role: regions[i].role, bbox: regions[i].bbox, inViewport: regions[i].inViewport };
    if (regions[i].detail) region.detail = regions[i].detail;
    setHiddenSourceUrl(region, hiddenSourceUrl(regions[i]));
    regions[i] = region;
  }
  stats.regionsReturned = regions.length;
  const visualImages = collectVisualImages(snapshotResult, maps, viewport, opts);
  for (let i = 0; i < visualImages.length; i++) {
    const ref = `@v${i + 1}`;
    lookup[ref] = visualImages[i].sourceUrl;
    const visual = {
      ref,
      role: 'image',
      url: visualImages[i].sourceUrl,
      source: visualImages[i].kind,
      nodeName: visualImages[i].nodeName,
      width: visualImages[i].width,
      height: visualImages[i].height,
      visible: visualImages[i].visible,
      inViewport: visualImages[i].inViewport,
      alt: visualImages[i].hints?.alt,
      title: visualImages[i].hints?.title,
      ariaLabel: visualImages[i].hints?.ariaLabel,
      id: visualImages[i].hints?.id,
      class: visualImages[i].hints?.class,
    };
    setHiddenSourceUrl(visual, visualImages[i].sourceUrl);
    visualImages[i] = visual;
  }
  stats.visualImagesReturned = visualImages.length;
  stats.framesRead = trees.length - 1;

  stats.elapsedMs = Date.now() - start;
  return { ...base, elements, text, regions, visualImages, lookup, frames: frameOfRefs(lookup, snapshotResult, maps), stats };
}

module.exports = {
  performExtract,
  // exported for testing
  flattenProperties, isInViewport, isInPerceptionBand, isLeanVisible, isCursorClickable, isInvalid, popupKind, popupOf, triState,
  safeValue, bboxArr,
  collectRegions, collectVisualImages, collectPasswordIds, parseSnapshotAttrs, hasAccessibleName, buildSnapshotMaps, deriveDeviceScale,
  placeFrames, isGlyphSized, documentTokens, frameLoaders,
  hiddenSourceUrl, setHiddenSourceUrl, containerOf,
  INTERACTIVE_ROLES, TEXT_ROLES, GRAPHIC_ROLES, CONTAINER_ROLES, NON_SEMANTIC_ROLES, STYLE_PROPS, TRANSPARENT_INPUT_ROLES,
  OPAQUE_TAGS, EMBEDDED_TAGS, REGION_ROLE,
};
