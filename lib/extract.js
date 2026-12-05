'use strict';

const { collectVisualImages } = require('./visual-images');
const {
  STYLE_PROPS, buildSnapshotMaps, localBounds, getBounds, flowOf, boxesOf, getComputedStyles, stylesAt, styleAt, tagOf, parseSnapshotAttrs,
  onPage, frameMapping, quadBox, intersectBoxes, frameViewOf,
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

// Roles that signal "no semantics" — a focusable element with one of these
// is a custom widget (e.g. <div tabindex="0">). Landmark/region roles are
// intentionally excluded: they're page containers, not click targets.
const NON_SEMANTIC_ROLES = new Set(['generic', 'none', 'presentation', '', undefined, null]);

// 'StaticText' is Chrome-internal (CamelCase); the rest are ARIA lowercase.
// InlineTextBox / LineBreak are sub-runs of StaticText and are omitted.
const TEXT_ROLES = new Set([
  'heading', 'paragraph', 'StaticText', 'caption',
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

// What Chrome says can take the keyboard is something to work, whatever its
// role: that is the browser's own test for a control, and it covers the ones
// with roles of Chrome's own that no list here named (the triangle that opens
// a <details>, a date field, a colour picker: all three were missing from the
// listing), a day in a date picker (a grid cell with a tabindex and nothing
// else), and a plain box a page made into a button.
//
// The exception is a role that says what a part of the page IS: the page and
// its frames, its sections and containers, a run of text, a picture, something
// embedded. Such a node can take the keyboard too (a dialog that is handed the
// focus to hold it, a box that scrolls, a heading a "skip to" link lands on),
// and is still not a control; it is listed as what it is.
const NOT_CONTROL_ROLES = new Set([
  ...TEXT_ROLES, ...GRAPHIC_ROLES, ...CONTAINER_ROLES,
  'LabelText', 'Iframe', 'IframePresentational', 'WebArea', 'document', 'application',
  'Video', 'Audio', 'EmbeddedObject', 'PluginObject', 'toolbar', 'feed', 'log', 'alert', 'note', 'tooltip',
]);

const REGION_SOURCE_URL_PROP = '__browserAgentSourceUrl';
// On a text node: the listed node it sits inside (see linkTextToContainers).
const CONTAINER_PROP = '__browserAgentContainer';
// On any listed node: how it reads — its block, its place in the document and
// where its first line begins (see flowOf in snapshot.js).
const FLOW_PROP = '__browserAgentFlow';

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
// `pointer-events: none` means a click goes through to whatever is behind, so
// such an element is not something to act on. The exception is a control the
// page has DISABLED: the common way to style one is pointer-events: none, and
// it is still what the page shows ("Create account", greyed out until the form
// is filled in). It is listed, marked (disabled); left out, its label came out
// as a line of plain text, with nothing to say it was a button or why it could
// not be pressed.
//
// `opacity:0` is the subtle one. It usually means "invisible" — but some sites
// render a native input transparent and draw the visible control with a sibling
// (some sites do this). Keep that escape hatch only for focusable
// input-like roles; an opacity:0 button or generic click target is not a useful
// visual target and should not be offered to the model.
const TRANSPARENT_INPUT_ROLES = new Set([
  'textbox', 'searchbox', 'combobox', 'checkbox', 'radio', 'switch', 'slider', 'spinbutton',
]);

function isLeanVisible(bbox, style, focusable = false, role = null, disabled = false) {
  if (!bbox || bbox.width === 0 || bbox.height === 0) return false;
  if (!style) return true;
  if (style.display === 'none') return false;
  if (style.visibility === 'hidden') return false;
  if (style['pointer-events'] === 'none' && !disabled) return false;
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

// Can a line break be typed into this node?
//
// Chrome says so for a <textarea> and for anything with role="textbox"
// (`multiline`). It says nothing for an editing area that is not a form field:
// a <div contenteditable>, the <body> of an editor's frame. Those take line
// breaks — Enter starts a new line or paragraph in them — so they are
// multi-line too. An <input> never is, and an element whose author gave it a
// role (a search box) is what that role says.
function isMultiline(node, props, maps) {
  if (props.multiline === true) return true;
  if (props.multiline === false) return false;
  const editable = props.editable === 'richtext' || props.editable === 'plaintext';
  return editable && NON_SEMANTIC_ROLES.has(node.role?.value) && tagOf(node.backendDOMNodeId, maps) !== 'INPUT';
}

// The states of a control, read off its AX properties, onto `out`. A state the
// node does not have is left off; one it has is always true, false or 'mixed'.
// `multiline` is isMultiline()'s answer for the node.
function addStates(out, props, multiline = props.multiline === true) {
  for (const key of ['checked', 'pressed', 'selected', 'expanded']) {
    const state = triState(props[key]);
    if (state !== null) out[key] = state;
  }
  const popup = popupOf(props);
  if (popup) out.haspopup = popup;
  if (multiline) out.multiline = true;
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
// and the fixed length never leaks how long the password is. Such a field is
// also marked `secret`, so that nothing else reads its value back either (see
// "Reading back what was typed" in executors/os.js).
const SECRET_PLACEHOLDER = '••••••';
function safeValue(node, isPassword) {
  const v = node.value?.value;
  if (v == null || v === '') return null;
  return isPassword ? SECRET_PLACEHOLDER : v;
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

// An <object> or <embed> can hold a web page, just as an <iframe> does: one
// that does not say it holds something else. (One that declares a type — a PDF,
// a plugin — is content the page hands to something else to draw, even when
// the browser keeps a document of its own inside it.)
const WEB_PAGE_TYPE = /^(?:text\/html|application\/xhtml\+xml)\b/i;
function holdsWebPage(attrs) {
  const type = String(attrs.type || '').trim();
  return !type || WEB_PAGE_TYPE.test(type);
}

// A background image on one of these is the control's own decoration (the
// magnifying glass in a search field, the arrow of a dropdown). The control is
// listed as what it is; its icon is not a picture to read.
const CONTROL_TAGS = new Set(['A', 'BUTTON', 'INPUT', 'TEXTAREA', 'SELECT']);

// Do two snapshot rectangles [x, y, width, height] share any area?
function rectsOverlap(a, b) {
  if (!a || !b) return false;
  return Math.min(a[0] + a[2], b[0] + b[2]) > Math.max(a[0], b[0])
    && Math.min(a[1] + a[3], b[1] + b[3]) > Math.max(a[1], b[1]);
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

// ─── Text a person cannot see ────────────────────────────────────────────────
//
// Text that is in the page but not drawn where a person could read it is a
// classic way to slip instructions to a model: white on white, one-pixel type,
// pushed off the page. The model is shown what a person would see, so such
// text is left out of the brief (and the listing says how much was left out).
// Each test asks only "is anything a person could read drawn here?", from the
// node's computed styles, its box and the boxes around it. When the answer
// cannot be known from those (text over an image, or over something laid on
// top of the page), the text is kept: leaving out what a person can read would
// be worse than letting through what they cannot.
const HIDDEN_PX = 3;          // type, or a box, smaller than this cannot be read
const HIDDEN_OPACITY = 0.1;   // at most this opaque, all the way up
const HIDDEN_CONTRAST = 1.2;  // a contrast ratio below this (1 is no contrast at all)

// A computed CSS colour as { r, g, b, a }, or null when it is in a form not
// read here (then nothing is judged from it).
function cssColor(value) {
  if (!value) return null;
  if (value === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
  const alpha = (v, pct) => (v === undefined ? 1 : parseFloat(v) / (pct ? 100 : 1));
  const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+)(%?))?\s*\)$/.exec(value);
  if (m) return { r: +m[1], g: +m[2], b: +m[3], a: alpha(m[4], m[5]) };
  // How Chrome writes a colour given in another notation: color(srgb r g b / a), each 0 to 1.
  const srgb = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+)(%?))?\s*\)$/.exec(value);
  if (srgb) return { r: srgb[1] * 255, g: srgb[2] * 255, b: srgb[3] * 255, a: alpha(srgb[4], srgb[5]) };
  return null;
}

// WCAG's contrast ratio between two opaque colours: 1 (none) to 21.
function contrastRatio(p, q) {
  const lum = ({ r, g, b }) => {
    const ch = (v) => { const c = v / 255; return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
    return 0.2126 * ch(r) + 0.7152 * ch(g) + 0.0722 * ch(b);
  };
  const [hi, lo] = [lum(p), lum(q)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const over = (fg, bg) => ({ r: fg.r * fg.a + bg.r * (1 - fg.a), g: fg.g * fg.a + bg.g * (1 - fg.a), b: fg.b * fg.a + bg.b * (1 - fg.a), a: 1 });

// What is painted behind the text of the element at `idx`, as Chrome works it
// out for its own contrast check: every background drawn under that text,
// whichever element draws it, mixed down to one colour (the snapshot's blended
// background colours). Chrome gives it for an element that holds text of its
// own, and gives none when a picture is among what is behind it. Null when it
// gives none, or one that cannot be read here: then it cannot be told.
//
// (This used to be worked out here, from the element's ancestors and a page
// taken to be white. A page that opts into the Mac's dark appearance has a
// dark canvas no element paints, so its white text read as white on white and
// ALL of it was left out; so was text over a dark box drawn by a neighbour
// instead of an ancestor.)
function behindText(doc, idx, maps) {
  const at = doc.__layoutMap.get(idx);
  const stringIdx = at === undefined ? -1 : doc.layout?.blendedBackgroundColors?.[at];
  const colour = stringIdx >= 0 ? cssColor(maps.strings[stringIdx]) : null;
  return colour && colour.a >= 0.99 ? colour : null;
}

// Why a person cannot see this node, or null when they can (or it cannot be
// told). `bbox` is its box on the page. `letters` is false for a picture: a
// picture has no type size and no text colour, so only the tests that are
// about the box apply to it. (They were all applied, and pictures in a box
// with font-size: 0 — the usual way to close the gaps between inline images —
// were left out as "too small to read".)
function hiddenFromPeople(backendId, bbox, maps, letters = true) {
  const hit = maps.byBackendId.get(backendId);
  if (!hit || !bbox) return null;
  const { doc, nodeIdx } = hit;
  const parent = doc.nodes?.parentIndex ?? [];
  // Off the page is off its own document: inside a frame, text above the
  // frame's window is only scrolled out of it.
  const placed = localBounds(doc, nodeIdx, maps);
  if (placed && (placed.x + placed.width <= 0 || placed.y + placed.height <= 0)) return 'outside the page';
  // The element whose text this is: the node itself, or for a run of text the
  // element it is written in.
  const isRun = doc.nodes?.nodeType?.[nodeIdx] === 3 || (maps.strings?.[doc.nodes?.nodeName?.[nodeIdx]] || '') === '#text';
  let at = nodeIdx;
  let own = stylesAt(doc, at, maps);
  if (!own) { at = parent[at]; own = at >= 0 ? stylesAt(doc, at, maps) : null; }
  if (!own) return null;
  const size = parseFloat(own['font-size']);
  if ((letters && Number.isFinite(size) && size < HIDDEN_PX) || bbox.height < HIDDEN_PX) return 'too small to read';

  let opacity = 1;
  for (let i = at; i != null && i >= 0; i = parent[i] < i ? parent[i] : -1) {
    const s = stylesAt(doc, i, maps);
    if (!s) continue;
    const o = parseFloat(s.opacity);
    if (Number.isFinite(o)) opacity *= o;
    // Squeezed into a box too small to show anything: how text is hidden on
    // purpose ("visually hidden", for screen readers only). Text that a box of
    // ordinary size cuts off (a menu that scrolls, a preview that expands) is
    // not hidden: a person can get to it.
    if (/\b(hidden|clip)\b/.test(s.overflow || '')) {
      const box = localBounds(doc, i, maps);
      if (box && (box.width < HIDDEN_PX || box.height < HIDDEN_PX)) return 'clipped away';
    }
  }
  if (opacity <= HIDDEN_OPACITY) return 'transparent';
  if (!letters) return null;

  // Letters that show the background through them (gradient text), or cast a
  // shadow, can be seen whatever colour they are filled with: not judged.
  if (own['background-clip'] === 'text' || (own['text-shadow'] && own['text-shadow'] !== 'none')) return null;
  // The colour the letters are filled with: the text colour, unless the page sets it apart.
  const fill = cssColor(own['-webkit-text-fill-color'] || own.color);
  if (!fill) return null;
  if (fill.a === 0) return 'transparent';
  const back = behindText(doc, isRun && parent[nodeIdx] >= 0 ? parent[nodeIdx] : nodeIdx, maps);
  if (!back) return null;
  return contrastRatio(over(fill, back), back) < HIDDEN_CONTRAST ? 'the same color as its background' : null;
}

// backendNodeIds of every field whose value is a secret, so the element builders
// can keep its value — and the text inside it — out of the brief:
//   - <input type="password">;
//   - a field that the page marks as a password without that type:
//     autocomplete="current-password" / "new-password" (the "show password"
//     toggle turns type into "text" and leaves this in place);
//   - anything whose text is drawn as dots by CSS (-webkit-text-security): a
//     field that is a password field in everything but name, or an editable
//     <div> used as one. This needs `maps` (styles).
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
      if (!tag || tag.startsWith('#')) continue;   // a run of text carries its parent's styles; the parent is the one marked
      const masked = maps && doc.__layoutMap
        ? (styleAt(doc, i, '-webkit-text-security', maps) || 'none') !== 'none'
        : false;
      if (masked) { ids.add(backendIds[i]); continue; }
      if (tag !== 'INPUT' && tag !== 'TEXTAREA') continue;
      const attrs = parseSnapshotAttrs(attributes[i], strings);
      if ((tag === 'INPUT' && (attrs.type || '').toLowerCase() === 'password')
          || PASSWORD_AUTOCOMPLETE.test(attrs.autocomplete || '')) {
        ids.add(backendIds[i]);
      }
    }
  }
  return ids;
}

// ─── A secret in someone else's name ──────────────────────────────────────────
//
// Keeping a secret field's own value out is not enough. Chrome builds the name
// of a heading, a link, a button, a table cell or a row from what is INSIDE it,
// and for a field inside it that means the field's value: a "show password"
// field in a heading gives the heading the name "Wi-Fi key hunter2" (and a real
// password field gives it one dot per character, which tells how long the
// password is). An element named with aria-labelledby gets the same from the
// field it points at.
//
// So the nodes that can carry a secret this way are found by how the page is
// built, not by searching all text for it:
//   - everything the secret field is inside (its ancestors);
//   - everything named after the field, or after something the field is inside
//     (aria-labelledby);
//   - and, since names are built from names, everything those are inside or
//     that is named after those in turn.
// In the name (and value) of each of those, the field's text is replaced by the
// same fixed placeholder the field itself shows.

// DOM side: for each document, which nodes can carry which secret fields.
// Returns Map<backendNodeId of a carrier, Set<backendNodeId of a secret field>>.
function secretCarriers(snapshot, passwordIds) {
  const carriers = new Map();
  if (!passwordIds?.size) return carriers;
  const strings = snapshot.strings || [];
  for (const doc of snapshot.documents || []) {
    const nodes = doc.nodes;
    if (!nodes) continue;
    const backendIds = nodes.backendNodeId ?? [];
    const parentIndex = nodes.parentIndex ?? [];
    const attributes = nodes.attributes ?? [];
    const secretAt = [];
    for (let i = 0; i < backendIds.length; i++) if (passwordIds.has(backendIds[i])) secretAt.push(i);
    if (!secretAt.length) continue;

    // Who is named after whom: id → the nodes whose aria-labelledby lists it.
    const idOf = new Map();          // node index → its id
    const namedAfter = new Map();    // id → node indices
    for (let i = 0; i < backendIds.length; i++) {
      const attrs = parseSnapshotAttrs(attributes[i], strings);
      if (attrs.id) idOf.set(i, attrs.id);
      for (const id of String(attrs['aria-labelledby'] || '').split(/\s+/).filter(Boolean)) {
        if (!namedAfter.has(id)) namedAfter.set(id, []);
        namedAfter.get(id).push(i);
      }
    }

    const carried = new Map();       // node index → Set of secret node indices
    const carry = (i, secret, queue) => {
      let set = carried.get(i);
      if (!set) carried.set(i, set = new Set());
      if (set.has(secret)) return;
      set.add(secret);
      queue.push(i);
    };
    for (const secret of secretAt) {
      // The field itself is where it starts: it is not a carrier of its own
      // value (safeValue deals with that), but what it is inside, and what is
      // named after it, are.
      const queue = [secret];
      for (let at = 0; at < queue.length; at++) {
        const i = queue[at];
        const p = parentIndex[i];
        if (p != null && p >= 0 && p !== i) carry(p, secret, queue);
        const id = idOf.get(i);
        for (const referrer of (id && namedAfter.get(id)) || []) carry(referrer, secret, queue);
      }
    }
    for (const [i, secrets] of carried) {
      carriers.set(backendIds[i], new Set([...secrets].map(s => backendIds[s])));
    }
  }
  return carriers;
}

// Accessibility side: replace each secret field's text in the names and values
// of the nodes that can carry it (in place, before anything is built from the
// tree). `byId` maps the tree's node ids to its nodes.
function hideSecretsInNames(tree, byId, maps) {
  const passwordIds = maps.passwordIds;
  if (!passwordIds?.size || !maps.secretCarriers?.size) return;

  // What each secret field shows: its value, and the text inside it.
  const textOf = new Map();   // backendNodeId of a secret field → Set of strings
  const note = (fieldId, text) => {
    if (typeof text !== 'string' || !text.trim()) return;
    if (!textOf.has(fieldId)) textOf.set(fieldId, new Set());
    textOf.get(fieldId).add(text);
  };
  for (const node of tree.nodes) {
    if (passwordIds.has(node.backendDOMNodeId)) note(node.backendDOMNodeId, node.value?.value);
    const holder = secretHolding(node, byId, maps);
    if (holder != null) note(holder, node.name?.value);
  }
  if (!textOf.size) return;

  const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const node of tree.nodes) {
    // A carrier of other fields' text — or a secret itself, whose own name can
    // be made of its text (an element drawn as dots and named from its content).
    const own = passwordIds.has(node.backendDOMNodeId);
    const fields = maps.secretCarriers.get(node.backendDOMNodeId);
    if (!fields && !own) continue;
    const secrets = [];
    for (const fieldId of fields || []) for (const text of textOf.get(fieldId) || []) secrets.push(text);
    if (own) for (const text of textOf.get(node.backendDOMNodeId) || []) secrets.push(text);
    if (!secrets.length) continue;
    // One pass, longest first, so a placeholder that was put in is never
    // matched again. Spaces inside a secret match any run of whitespace: the
    // name may have been tidied.
    const pattern = new RegExp([...new Set(secrets)]
      .sort((a, b) => b.length - a.length)
      .map(s => s.trim().split(/\s+/).map(escape).join('\\s+'))
      .join('|'), 'g');
    // (A secret field's own value is left alone here: safeValue replaces it whole.)
    for (const part of own && !fields ? [node.name] : [node.name, node.value]) {
      if (typeof part?.value === 'string') part.value = part.value.replace(pattern, SECRET_PLACEHOLDER);
    }
  }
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
//   - a CSS background image on an element with nothing drawn inside it (a
//     <div> used as a picture). An element whose own words sit on top of the
//     background — a list item with a bullet image, a heading or a table cell
//     with an icon — is text with decoration, and is listed as text;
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

    // nodeType 1 is an element and 3 a run of text; a snapshot without node
    // types (a test double) falls back to the node's name.
    const isElement = (i, tag = tagAt(i)) => (nodeType.length ? nodeType[i] === 1 : (!!tag && !tag.startsWith('#')));
    const isText = (i, tag = tagAt(i)) => nodeType[i] === 3 || tag === '#TEXT';
    const rawBox = (i) => { const at = doc.__layoutMap?.get(i); return at === undefined ? null : doc.layout?.bounds?.[at] ?? null; };

    // Pre-pass: which element indices own a <title> child (an svg's name), and
    // which have something drawn inside them: an element, or words of their own
    // that lie within their box. (Words moved out of the box or shrunk to
    // nothing — the old way of putting an image "behind" a label — do not
    // count: there the image is what is shown.)
    const titleParents = new Set();
    const hasContent = new Set();
    for (let i = 0; i < nodeName.length; i++) {
      const p = parentIndex[i];
      if (p == null || p < 0) continue;
      const tag = tagAt(i);
      if (tag === 'TITLE') titleParents.add(p);
      if (isText(i, tag)) { if (rectsOverlap(rawBox(i), rawBox(p))) hasContent.add(p); }
      else if (isElement(i, tag)) hasContent.add(p);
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
      // Only an element has a background. (A run of text is given its parent's
      // styles in the snapshot — background included — so each word under a
      // background used to be reported as an image of its own.)
      const bgUrl = !isGraphic && !isFrame && !isEmbedded && isElement(i, tag) ? cssBackgroundUrl(style) : null;
      const isCssBackground = !!bgUrl;
      if (!isGraphic && !isFrame && !isEmbedded && !isCssBackground) continue;

      const attrs = parseSnapshotAttrs(attributes[i], strings);
      if (attrs['aria-hidden'] === 'true') continue;            // author hid it from a11y → decorative

      if (isCssBackground) {
        if (CONTROL_TAGS.has(tag) || hasControlAncestor(i, parentIndex, tagAt)) continue;
        if (!hasNonRepeatingBackground(style)) continue;
        // A background behind other content (a page or section backdrop, the
        // icon beside a line of text) is decoration; only an element with
        // nothing drawn in it is a picture.
        if (hasContent.has(i)) continue;
      } else if (isGraphic) {
        if (hasAccessibleName(tag, attrs, titleParents.has(i))) continue;
      } else if (embedded.has(i) && (isFrame || holdsWebPage(attrs))) {
        // Same-process iframe (or an <object>/<embed> holding a web page, which
        // is a frame in all but name): its content is in the brief — unless it
        // could not be read, in which case the model must at least be told it
        // is there.
        const frameDoc = documents[embedded.get(i)];
        if (!maps.unreadableDocs?.has(frameDoc)) continue;
      }
      if (hasControlAncestor(i, parentIndex, tagAt)) continue;  // icon/frame inside a link/button

      const bbox = getBounds(backendIds[i], maps);
      if (!bbox || bbox.width === 0 || bbox.height === 0) continue;  // not rendered
      if ((isGraphic || isCssBackground) && isGlyphSized(bbox, style)) continue;
      if (!isPainted(doc, i, parentIndex, maps)) continue;
      const view = frameViewOf(backendIds[i], maps);
      const inViewport = isInViewport(bbox, viewport, view);
      // Filter on the perception band (viewport + one screen of look-ahead);
      // `inViewport` stays the honest on-screen flag. See isInPerceptionBand.
      if (opts.inViewportOnly && !isInPerceptionBand(bbox, viewport, view)) continue;
      // backendNodeId rides along so the caller can register a lookup entry (used
      // to crop a screenshot to this region); it's stripped before the region
      // lands in the brief, like elements/text never expose their node id.
      const region = { role: isCssBackground ? 'image' : REGION_ROLE[tag], bbox, inViewport, backendNodeId: backendIds[i] };
      // What kind of embedded content, when the page says: "application/pdf".
      if (isEmbedded && attrs.type) region.detail = String(attrs.type).trim().toLowerCase();
      // A frame that was not read because of where it is from (see placeFrames).
      const heldBack = embedded.has(i) ? documents[embedded.get(i)]?.__heldBack : null;
      if (heldBack) region.heldBack = heldBack;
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
//   - fetches the frame's accessibility tree;
//   - measures how the frame's own coordinates map onto the page: the frame's
//     <html> element is asked for its four corners as the top page sees them
//     (one DOM.getContentQuads call), and comparing those with its box in its
//     own document gives the mapping (frameMapping in snapshot.js) — borders,
//     padding, nesting, the frame's own scrolling, and a frame that CSS has
//     scaled or rotated, with no arithmetic about any of them. It is stored on
//     the document (`__offset`), where getBounds applies it;
//   - measures the part of the page where the frame SHOWS its content
//     (`__view`): the inside of the <iframe> element (one DOM.getBoxModel
//     call), cut down to what the frame around it shows, and to every box
//     around the element that cuts off what is inside it (overflow). A frame is
//     a window of its own: what is scrolled out of it is not on screen, and a
//     frame that shows nothing — no size, hidden, cut off entirely — is not
//     read at all.
//
// A frame whose tree or position cannot be had (it is not rendered, it went
// away meanwhile) is put in maps.unreadableDocs: its nodes get no position, and
// collectRegions lists the <iframe> itself as an unreadable region instead. So
// is a frame at an address the caller refuses (the `frameRefusal` option of
// performExtract, carried here as maps.frameRefusal — the controller's rule
// about local addresses): it is not read, and its region says why.
// Frames from other sites live in another process and are not in the snapshot
// at all; they are listed as regions as before.
//
// Returns the accessibility trees of the readable frames, in document order.

// The boxes, on the page, that cut off what is inside them around the element
// at `idx`: each thing it is inside whose overflow is not "visible". CSS decides
// which of those apply by how the element is placed: one held to the window
// (position: fixed) is cut off by none of them, and one placed absolutely is
// cut off only by the positioned thing that holds it and what is around that.
// <html> and <body> hand their overflow on to the window itself.
function clipBoxesAround(doc, idx, maps) {
  const parent = doc.nodes?.parentIndex ?? [];
  const names = doc.nodes?.nodeName ?? [];
  const boxes = [];
  let position = styleAt(doc, idx, 'position', maps);
  for (let p = parent[idx], guard = 0; p != null && p >= 0 && guard < 4096; p = parent[p], guard++) {
    if (position === 'fixed') break;
    const parentPosition = styleAt(doc, p, 'position', maps);
    if (position === 'absolute' && (parentPosition === null || parentPosition === 'static')) continue;
    const tag = (maps.strings?.[names[p]] || '').toUpperCase();
    const overflow = styleAt(doc, p, 'overflow', maps);
    if (overflow && overflow !== 'visible' && tag !== 'HTML' && tag !== 'BODY') {
      const box = onPage(doc, localBounds(doc, p, maps));
      if (box) boxes.push(box);
    }
    position = parentPosition;
  }
  return boxes;
}

async function placeFrames(client, snapshot, maps, viewport) {
  const documents = snapshot.documents || [];
  maps.unreadableDocs = new Set();
  if (documents.length < 2) return [];
  const strings = snapshot.strings || [];
  // Geometry queries by node id need the DOM domain switched on.
  try { await client.DOM?.enable?.(); } catch {}

  // The browser reports positions relative to the part of the page that is on
  // screen; adding where that part is gives page coordinates.
  const origin = maps.screenOrigin || { x: viewport.scrollX, y: viewport.scrollY };
  const toPage = (quad) => quad.map((n, i) => n + (i % 2 === 0 ? origin.x : origin.y));
  const isQuad = (q) => Array.isArray(q) && q.length >= 8;

  // Each frame is read once; a frame inside another waits for that one.
  const reading = new Map();
  const read = (doc) => {
    if (!reading.has(doc)) reading.set(doc, readOne(doc));
    return reading.get(doc);
  };

  const readOne = async (doc) => {
    doc.__offset = null;   // until placed
    doc.__view = null;     // shows nothing until measured
    const owner = doc.__owner;   // the element that holds this frame, when the snapshot says
    try {
      if (owner) {
        // What is inside a frame that is not shown is not shown either.
        if (owner.doc !== documents[0]) {
          await read(owner.doc);
          if (owner.doc.__offset === null) return null;
        }
        // A frame hidden by CSS is not read (and not reported: there is nothing to see).
        if (!isPainted(owner.doc, owner.nodeIdx, owner.doc.nodes?.parentIndex ?? [], maps)) return null;
      }

      const refusal = maps.frameRefusal ? await maps.frameRefusal(documentUrl(doc, strings)) : null;
      if (refusal) {
        doc.__heldBack = String(refusal);
        maps.unreadableDocs.add(doc);
        return null;
      }

      // The <html> ELEMENT (node type 1): "<!doctype html>" is a node named
      // "html" too, and it has no box.
      const names = doc.nodes?.nodeName ?? [];
      const types = doc.nodes?.nodeType ?? [];
      const htmlIdx = names.findIndex((n, i) => (strings[n] || '').toUpperCase() === 'HTML' && (!types.length || types[i] === 1));
      const local = htmlIdx >= 0 ? localBounds(doc, htmlIdx, maps) : null;
      const frameId = typeof doc.frameId === 'number' ? strings[doc.frameId] : doc.frameId;
      if (!local || !frameId) throw new Error('frame has no layout');
      // Where it is first, and only then what is in it: a frame that turns out
      // to show nothing (pages are full of those — trackers, placeholders) is
      // never asked for its accessibility tree.
      const measuresWindow = owner && typeof client.DOM.getBoxModel === 'function';
      const [{ quads }, box] = await Promise.all([
        client.DOM.getContentQuads({ backendNodeId: doc.nodes.backendNodeId[htmlIdx] }),
        measuresWindow ? client.DOM.getBoxModel({ backendNodeId: owner.doc.nodes.backendNodeId[owner.nodeIdx] }) : null,
      ]);
      const q = quads?.[0];
      if (!isQuad(q)) throw new Error('frame is not rendered');

      // The part of the page where the frame shows its content.
      let view;
      if (measuresWindow) {
        const inside = box?.model?.content;
        if (!isQuad(inside)) throw new Error('frame is not rendered');
        view = quadBox(toPage(inside));
        if (!(view.width > 0) || !(view.height > 0)) return null;        // no size: shows nothing
        // (A frame around this one that was placed without a measured window
        // — `__view` undefined — cuts nothing off.)
        if (owner.doc !== documents[0] && owner.doc.__view !== undefined) view = intersectBoxes(view, owner.doc.__view);
        for (const cut of view ? clipBoxesAround(owner.doc, owner.nodeIdx, maps) : []) {
          view = intersectBoxes(view, cut);
          if (!view) break;
        }
        if (!view) return null;                                           // cut off entirely: shows nothing
      }

      const mapping = frameMapping(local, toPage(q));
      if (!mapping) throw new Error('frame has no size');

      // How big the frame's own pixels are on the page (1 unless CSS scales it).
      const scaleX = Math.hypot(mapping.ax, mapping.ay);
      const scaleY = Math.hypot(mapping.bx, mapping.by);
      const bodyIdx = names.findIndex((n, i) => (strings[n] || '').toUpperCase() === 'BODY' && (!types.length || types[i] === 1));
      if (view) {
        // A window too small to show one line of the frame's own text shows
        // nothing that can be read — a frame one pixel square, a hairline strip
        // — and is not read. A line is as tall as the frame's text is large.
        const font = fontSizePx(stylesAt(doc, bodyIdx >= 0 ? bodyIdx : htmlIdx, maps));
        if (view.width < font * scaleX || view.height < font * scaleY) return null;

        // How far the frame's content reaches past its window, in its own
        // pixels — what the listing says is "more of this frame", to be
        // scrolled to with a ref from it. A frame whose page cannot scroll
        // (overflow hidden on its <html> or <body>) has nothing more to show.
        const fixed = [htmlIdx, bodyIdx].some(i => i >= 0 && ['hidden', 'clip'].includes(styleAt(doc, i, 'overflow', maps)));
        // The window is measured in CSS pixels; what the snapshot says of the
        // frame's document (how far it is scrolled, how tall its content is)
        // is in the snapshot's own pixels, as its boxes are: device pixels.
        // (They were compared as they came. On a display with two device
        // pixels to one, content that fits its window exactly was twice the
        // window's height, and the listing said there was more below.)
        const windowHeight = quadBox(box.model.content).height / scaleY;
        const snapshotPixels = maps.scale || 1;
        const above = Math.max(0, Math.round((Number(doc.scrollOffsetY) || 0) / snapshotPixels));
        const below = Math.max(0, Math.round((Number(doc.contentHeight) || 0) / snapshotPixels - above - windowHeight));
        if (!fixed && (above > 0 || below > 0)) view.scroll = { above, below, windowHeight: Math.round(windowHeight) };
      }
      const tree = await client.Accessibility.getFullAXTree({ frameId });
      doc.__offset = mapping;
      doc.__view = view;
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
  if (props.focusable === true && !NOT_CONTROL_ROLES.has(role)) return 'focusable';
  const name = node.name?.value;
  if (NON_SEMANTIC_ROLES.has(role) && name?.trim()
      && isCursorClickable(role, name, getComputedStyles(node.backendDOMNodeId, maps))) return 'cursor';
  return null;
}

// Is this AX node a line of text for the listing? Text roles with a name; and a
// NAMED graphic (see GRAPHIC_ROLES), <img> included: an image the page shows is
// listed where it is, by what it shows. (The page's image FILES — addresses,
// hidden images, other sizes — are not in the listing; get_files lists them.
// An <img> line carries the address of its file, hidden, so save_file can be
// given its ref.)
function isTextNode(node, maps) {
  const role = node.role?.value;
  if (!node.name?.value?.trim()) return false;
  return TEXT_ROLES.has(role) || GRAPHIC_ROLES.has(role);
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
  const queue = Array.from(node.childIds || []);
  for (let i = 0; i < queue.length; i++) {
    const child = byId.get(queue[i]);
    if (!child) continue;
    if (child.role?.value === 'option') {
      if (listed.has(child)) return [];   // the options are on the page (an open list): they are listed themselves
      const name = child.name?.value?.trim();
      if (name) names.push(name);
      continue;
    }
    // One at a time: a list handed over as arguments (push(...ids)) overflows
    // the stack once it is long enough — a dropdown with 125,000 options did.
    for (const id of child.childIds || []) queue.push(id);
  }
  return names;
}

// The secret field an accessibility node is inside, as that field's
// backendNodeId, or null. "Inside" is asked both ways, because neither tree has
// everything: what is typed in an <input> hangs under it in the accessibility
// tree, while a plain <span> drawn as dots is not in that tree at all — its
// text is only inside it on the page.
function secretHolding(node, byId, maps) {
  const passwordIds = maps.passwordIds;
  if (!passwordIds?.size) return null;
  for (let p = byId.get(node.parentId), guard = 0; p && guard < 4096; p = byId.get(p.parentId), guard++) {
    if (passwordIds.has(p.backendDOMNodeId)) return p.backendDOMNodeId;
  }
  const hit = maps.byBackendId?.get(node.backendDOMNodeId);
  if (!hit) return null;
  const parent = hit.doc.nodes?.parentIndex ?? [];
  const backendIds = hit.doc.nodes?.backendNodeId ?? [];
  for (let i = parent[hit.nodeIdx], guard = 0; i != null && i >= 0 && guard < 4096; i = parent[i], guard++) {
    if (passwordIds.has(backendIds[i])) return backendIds[i];
  }
  return null;
}

// Is this a line of text that shows a secret: the text inside a secret field,
// or a piece of text that is itself drawn as dots?
function isSecretText(node, byId, maps) {
  if (!maps.passwordIds?.size) return false;
  return maps.passwordIds.has(node.backendDOMNodeId) || secretHolding(node, byId, maps) != null;
}

// Remember, on a node of the brief, which listed node it sits inside: the
// nearest ancestor in the accessibility tree that is itself in the brief. A
// link's label is a text node inside the link; a heading's text is a text node
// inside the heading; a link can sit inside a heading. The listing uses this to
// leave out a line that only repeats what the line for its container already
// says (see reduce.js). Kept non-enumerable: it is not part of the brief's
// content or its hash.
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

// Remember how a listed node reads (see flowOf in snapshot.js). Like the
// container link, it is kept non-enumerable: positions are not part of the
// brief's content or its hash.
function setReadingFlow(out, flow) {
  if (out && flow) Object.defineProperty(out, FLOW_PROP, { value: flow, enumerable: false, configurable: true });
  return out;
}

// ─── Table rows ───────────────────────────────────────────────────────────────
//
// A table says which things belong to one row, and which column each is in. A
// list of lines, one per thing, says neither: a row with an empty cell read as
// a shorter row (so the value after it looked like the one before it), and
// nothing marked where a row ended. So the listing writes a row of a table on
// one line, with a place for every column (see rowLine in reduce.js), and this
// is what finds the rows and the columns:
//   - what is a table, a row and a cell comes from the accessibility tree
//     (Chrome tells a table of data from one that only lays a page out, and
//     ARIA grids are tables too);
//   - which columns a cell takes up comes from its own colspan and rowspan,
//     counted the way HTML lays a table out: a cell that spans rows takes its
//     columns in the rows below as well.
// Nothing here looks at where things are drawn.
const TABLE_ROLES = new Set(['table', 'grid', 'treegrid']);
const CELL_ROLES = new Set(['cell', 'gridcell', 'columnheader', 'rowheader']);

// How many columns or rows a cell spans, from its element, within what HTML
// allows (1000 columns, 65534 rows). A rowspan of 0 means "to the end of this
// part of the table".
const MAX_SPAN = { colspan: 1000, rowspan: 65534 };
function spanOf(node, name, maps) {
  const hit = maps.byBackendId.get(node.backendDOMNodeId);
  if (!hit) return 1;
  const attrs = parseSnapshotAttrs(hit.doc.nodes?.attributes?.[hit.nodeIdx], maps.strings);
  const n = parseInt(attrs[name] ?? attrs[`aria-${name}`], 10);
  if (name === 'rowspan' && n === 0) return Infinity;
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_SPAN[name]) : 1;
}

// The cells of every table in one accessibility tree: Map from a cell's element
// (its backendNodeId) to { row, slot }. `slot` is the column the cell starts in,
// and `row` is one object per row:
//   boxes   the boxes the row's element is inside, itself last (boxesOf)
//   marks   one entry per column of the row, in order: null where a cell of
//           this row starts (or the row has none), '<' where a cell that
//           started to the left reaches, '^' where one from a row above does.
//           Places a wide cell takes up after the row's last cell are left
//           off: colspan="99" is a common way to say "the whole row".
function tableCells(tree, byId, maps, found = new Map()) {
  for (const table of tree.nodes) {
    if (table.ignored || !TABLE_ROLES.has(table.role?.value)) continue;
    // The table's rows in order, each with the part of the table it is in
    // (a header, a body, a footer: spans do not reach from one into the next).
    // A table inside a cell is a table of its own.
    const rows = [];
    const stack = [];
    const below = (node, group) => { const kids = node.childIds || []; for (let k = kids.length - 1; k >= 0; k--) stack.push([kids[k], group]); };
    below(table, table);
    while (stack.length) {
      const [id, group] = stack.pop();
      const kid = byId.get(id);
      if (!kid) continue;
      const role = kid.ignored ? null : kid.role?.value;
      if (TABLE_ROLES.has(role)) continue;
      if (role === 'row') rows.push({ node: kid, group });
      else below(kid, role === 'rowgroup' ? kid : group);
    }

    let reach = [];       // per column: how many more rows a cell from above takes it up
    let group = null;
    for (const { node: rowNode, group: rowGroup } of rows) {
      if (rowGroup !== group) { reach = []; group = rowGroup; }
      const marks = [];
      const row = { boxes: boxesOf(rowNode.backendDOMNodeId, maps), marks };
      let col = 0;
      let wideUntil = 0;  // the cell before this place reaches to here
      const fromAbove = () => { while (reach[col] > 0) { marks[col] = '^'; reach[col]--; col++; } };
      // The row's cells: the nearest cells below it in the tree.
      const down = [...(rowNode.childIds || [])].reverse();
      while (down.length) {
        const cellNode = byId.get(down.pop());
        if (!cellNode) continue;
        const role = cellNode.ignored ? null : cellNode.role?.value;
        if (!CELL_ROLES.has(role)) {
          if (!TABLE_ROLES.has(role) && role !== 'row') for (let k = (cellNode.childIds || []).length - 1; k >= 0; k--) down.push(cellNode.childIds[k]);
          continue;
        }
        fromAbove();
        // Something follows the wide cell before it: its other places are marked.
        for (let c = marks.length; c < Math.min(col, wideUntil); c++) marks[c] = '<';
        const cols = spanOf(cellNode, 'colspan', maps);
        const rowsDown = spanOf(cellNode, 'rowspan', maps);
        marks[col] = null;
        if (rowsDown > 1) for (let k = 0; k < cols; k++) reach[col + k] = rowsDown - 1;
        if (typeof cellNode.backendDOMNodeId === 'number') found.set(cellNode.backendDOMNodeId, { row, slot: col });
        wideUntil = col + cols;
        col = wideUntil;
      }
      // Cells from above that take up columns after the row's own last cell.
      for (; col < reach.length; col++) {
        if (!(reach[col] > 0)) continue;
        for (let c = marks.length; c < Math.min(col, wideUntil); c++) marks[c] = '<';
        marks[col] = '^';
        reach[col]--;
      }
    }
  }
  return found;
}

// The table cell a node of the page is inside (itself included), as tableCells
// gave it, or null: the nearest one going up the document.
function cellHolding(backendId, maps, cells) {
  const hit = maps.byBackendId.get(backendId);
  if (!hit) return null;
  const { doc } = hit;
  const parent = doc.nodes?.parentIndex ?? [];
  const ids = doc.nodes?.backendNodeId ?? [];
  const known = doc.__cellOf || (doc.__cellOf = new Map());
  const passed = [];
  let cell = null;
  for (let i = hit.nodeIdx; i != null && i >= 0; i = parent[i] < i ? parent[i] : -1) {
    if (known.has(i)) { cell = known.get(i); break; }
    passed.push(i);
    if (cells.has(ids[i])) { cell = cells.get(ids[i]); break; }
  }
  for (const i of passed) known.set(i, cell);
  return cell;
}

function readingFlowOf(node) {
  return node?.[FLOW_PROP] || null;
}

// ─── Tree mode builders ───────────────────────────────────────────────────────

function buildTreeInteractive(node, props, bbox, inViewport, ref, isPassword, multiline) {
  const out = { ref, role: node.role?.value };
  const name = node.name?.value;
  if (name) out.name = name;
  out.bbox = bboxArr(bbox);
  if (inViewport) out.inViewport = true;
  const value = safeValue(node, isPassword);
  if (value != null) out.value = value;
  if (isPassword) out.secret = true;
  if (props.url) out.url = props.url;
  return addStates(out, props, multiline);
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
    hideSecretsInNames(axResult, byId, maps);

    // `insideTarget`: this node is inside a click target that is already listed
    // (see the grid-cell case below). Its controls are listed; its words are not.
    function collect(nodeId, insideTarget = false) {
      const node = byId.get(nodeId);
      if (!node) return [];

      const role = node.role?.value;
      const props = flattenProperties(node.properties);
      const id = node.backendDOMNodeId;
      const bbox = getBounds(id, maps);
      const view = frameViewOf(id, maps);
      const inViewport = isInViewport(bbox, viewport, view);

      if (!node.ignored) {
        if (interactiveSource(node, props, interactiveRoles, maps)) {
          const style = getComputedStyles(id, maps);
          if (!isLeanVisible(bbox, style, props.focusable === true, role, props.disabled === true)) return [];
          // Filter on the perception band; `inViewport` stays the on-screen flag.
          if (opts.inViewportOnly && !isInPerceptionBand(bbox, viewport, view)) return [];
          counts.interactive++;
          const ref = `@e${counts.interactive}`;
          lookup[ref] = id;
          const out = buildTreeInteractive(node, props, bbox, inViewport, ref, maps.passwordIds?.has(id), isMultiline(node, props, maps));
          // A click target's content is its label — except for a cell of a
          // table: a cell of a data grid takes focus AND holds controls of its
          // own (a link, a button, a checkbox). Those are listed inside it; its
          // words are already its name.
          if (CELL_ROLES.has(role)) {
            const inside = (node.childIds || []).flatMap(childId => collect(childId, true));
            if (inside.length) out.children = inside;
          }
          return [out];
        }

        if (isTextNode(node, maps)) {
          if (insideTarget) return [];
          if (!bbox || bbox.width === 0 || bbox.height === 0) return [];
          // Filter on the perception band; `inViewport` stays the on-screen flag.
          if (opts.inViewportOnly && !isInPerceptionBand(bbox, viewport, view)) return [];
          if (isSecretText(node, byId, maps)) return [];
          counts.text++;
          const ref = `@t${counts.text}`;
          lookup[ref] = id;
          return [buildTreeText(node, props, bbox, inViewport, ref)];
        }
      }

      const children = (node.childIds || []).flatMap(childId => collect(childId, insideTarget));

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

function buildLeanElement(node, props, ref, bbox, inViewport, isPassword, multiline) {
  const out = { ref, role: node.role?.value ?? null, name: node.name?.value ?? null, bbox, inViewport };
  const value = safeValue(node, isPassword);
  if (value != null) out.value = value;
  if (isPassword) out.secret = true;
  if (props.url) out.url = props.url;
  return addStates(out, props, multiline);
}

// ─── Main extraction ──────────────────────────────────────────────────────────

// ─── A dialog the page shows but hides from the accessibility tree ───────────
//
// Some consent tools draw their dialog inside a wrapper marked
// aria-hidden="true" and make the rest of the page inert. The accessibility
// tree then holds nothing at all: the page reads as empty while a box sits in
// the middle of the screen (measured on cnn.com, December 2026). The page
// contradicts itself — a dialog on screen is the one thing there is to read —
// so what is drawn wins. Chrome's tree gives such nodes no role and no name
// and leaves out some of their text, so the dialog is read from the DOM
// snapshot instead: accessibility nodes are made for what is drawn inside it,
// and join the page's own (see performExtract).
//
// Only this case. Other aria-hidden content stays out of the listing: it is
// mostly the page behind an open dialog, which is hidden rightly, and
// decoration.

const DIALOG_ROLES = new Set(['dialog', 'alertdialog']);
const BUTTON_INPUT_TYPES = new Set(['button', 'submit', 'reset', 'image']);
const oneLine = (text) => String(text || '').replace(/\s+/g, ' ').trim();

// The role an element has without the accessibility tree's help: the one it
// declares, else the one its tag gives it. null: not something to list.
function roleFromDom(tag, attrs) {
  const declared = oneLine(attrs.role).split(' ')[0].toLowerCase();
  if (declared && declared !== 'none' && declared !== 'presentation') return declared;
  if (tag === 'A') return 'href' in attrs ? 'link' : 'generic';
  if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button';
  if (/^H[1-6]$/.test(tag)) return 'heading';
  if (tag === 'TEXTAREA') return 'textbox';
  if (tag === 'SELECT') return 'combobox';
  if (tag === 'IMG') return 'image';
  if (tag === 'INPUT') {
    const type = (attrs.type || 'text').toLowerCase();
    if (type === 'hidden') return null;
    if (type === 'checkbox' || type === 'radio') return type;
    return BUTTON_INPUT_TYPES.has(type) ? 'button' : 'textbox';
  }
  return 'generic';
}

// Accessibility nodes for every dialog of the page that is drawn but sits in
// an aria-hidden part of it. Empty for a page with no such dialog, which is
// nearly every page: the first test is whether the page uses aria-hidden.
function hiddenDialogNodes(snapshot, maps) {
  const doc = snapshot.documents?.[0];
  const nodes = doc?.nodes;
  const strings = maps.strings;
  const hiddenName = strings.indexOf('aria-hidden');
  if (!nodes?.nodeName || hiddenName < 0) return [];

  const count = nodes.nodeName.length;
  const hiders = [];
  for (let i = 0; i < count; i++) {
    const flat = nodes.attributes?.[i];
    if (!flat) continue;
    for (let a = 0; a + 1 < flat.length; a += 2) {
      if (flat[a] === hiddenName && strings[flat[a + 1]] === 'true') { hiders.push(i); break; }
    }
  }
  if (!hiders.length) return [];

  const kids = new Map();
  for (let i = 0; i < count; i++) {
    const p = nodes.parentIndex?.[i];
    if (p == null || p < 0) continue;
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(i);
  }
  const tagAt = (i) => (strings[nodes.nodeName[i]] || '').toUpperCase();
  const attrsAt = (i) => parseSnapshotAttrs(nodes.attributes?.[i], strings);
  const isText = (i) => nodes.nodeType?.[i] === 3;
  // Drawn: it has a box, and is not made invisible by its own style.
  const drawn = (i) => {
    if (!doc.__layoutMap.has(i)) return false;
    const style = stylesAt(doc, i, maps);
    return !style || !(style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0');
  };
  const isDialog = (tag, attrs) => DIALOG_ROLES.has(oneLine(attrs.role).split(' ')[0].toLowerCase())
    || attrs['aria-modal'] === 'true' || (tag === 'DIALOG' && 'open' in attrs);

  const out = [];
  const base = documentUrl(doc, strings);
  // Make the node for DOM node i (and, through it, its subtree). Returns the
  // text drawn inside it, which names a link, a button or a heading.
  const make = (i, parentId, root) => {
    if (isText(i)) {
      const text = doc.__layoutMap.has(i) ? oneLine(strings[nodes.nodeValue?.[i]]) : '';
      if (text) {
        out.push({ nodeId: `drawn-${nodes.backendNodeId[i]}`, parentId, ignored: false, backendDOMNodeId: nodes.backendNodeId[i], childIds: [], properties: [], role: { value: 'StaticText' }, name: { value: text } });
      }
      return text;
    }
    if (nodes.nodeType?.[i] !== 1 || !drawn(i)) return '';
    const tag = tagAt(i);
    const attrs = attrsAt(i);
    // Hidden inside the dialog as well: an icon, a decoration.
    if (i !== root && attrs['aria-hidden'] === 'true') return '';
    const role = roleFromDom(tag, attrs);
    if (!role) return '';
    const node = { nodeId: `drawn-${nodes.backendNodeId[i]}`, parentId, ignored: false, backendDOMNodeId: nodes.backendNodeId[i], childIds: [], properties: [], role: { value: role } };
    out.push(node);
    const inside = oneLine((kids.get(i) || []).map(k => make(k, node.nodeId, root)).join(' '));
    const acts = INTERACTIVE_ROLES.has(role);
    const name = oneLine(attrs['aria-label'])
      || (tag === 'IMG' ? oneLine(attrs.alt) : '')
      || (tag === 'INPUT' ? oneLine(role === 'button' ? attrs.value : attrs.placeholder) : '')
      || (acts || role === 'heading' ? inside : '')
      || oneLine(attrs.title);
    if (name) node.name = { value: name };
    if (acts) node.properties.push({ name: 'focusable', value: { value: true } });
    if (role === 'link' && attrs.href) {
      const url = resolveResourceUrl(attrs.href, base);
      if (url) node.properties.push({ name: 'url', value: { value: url } });
    }
    return inside;
  };

  // The dialogs inside each hidden part, outermost first; one inside another
  // is read as part of it.
  const done = new Set();
  const find = (i) => {
    if (nodes.nodeType?.[i] !== 1 || done.has(i)) return;
    done.add(i);
    if (isDialog(tagAt(i), attrsAt(i))) { if (drawn(i)) make(i, undefined, i); return; }
    for (const k of kids.get(i) || []) find(k);
  };
  for (const i of hiders) find(i);
  return out;
}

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
      // What is painted behind each element's text, as Chrome mixes it for its
      // own contrast check (see behindText). Measured on pages of 1,200 to
      // 3,700 boxes: it adds 1 to 5 ms to a read.
      includeBlendedBackgroundColors: true,
      includeTextColorOpacities: false,
    }),
    Page.getLayoutMetrics(),
  ]);

  // What is on screen. When the page is pinch-zoomed, that is the zoomed-in part
  // (the visual viewport), not the whole of the layout viewport: measured,
  // pinched 2× it is half as wide and half as tall, and wherever the zoom is
  // centred. Unzoomed the two are the same.
  const onScreen = layoutMetrics.cssVisualViewport || layoutMetrics.cssLayoutViewport;
  const viewport = {
    width: onScreen.clientWidth,
    height: onScreen.clientHeight,
    scrollX: onScreen.pageX,
    scrollY: onScreen.pageY,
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
  // Where the part of the page that is on screen begins. Positions the browser
  // reports for a node are relative to it. Normally that is the scroll position;
  // on a page that has been pinch-zoomed and moved, it is somewhere inside the
  // scrolled-to area, and only the "visual viewport" says where.
  maps.screenOrigin = {
    x: layoutMetrics.cssVisualViewport?.pageX ?? viewport.scrollX,
    y: layoutMetrics.cssVisualViewport?.pageY ?? viewport.scrollY,
  };
  // The caller's say on which frames may be read (see placeFrames).
  maps.frameRefusal = typeof opts.frameRefusal === 'function' ? opts.frameRefusal : null;
  // backendNodeIds of fields holding a secret, so the element builders can keep
  // their values out of the brief — a secret must never reach the model.
  maps.passwordIds = collectPasswordIds(snapshotResult, maps);
  // …and the nodes that could carry such a value in their own name.
  maps.secretCarriers = secretCarriers(snapshotResult, maps.passwordIds);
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

  // The page's image files, found first: which <img> nodes are listed there
  // decides whether a named image is also listed as a line of text (isTextNode).
  const visualImages = collectVisualImages(snapshotResult, maps, viewport, opts);

  // A dialog the page draws but hides from its accessibility tree is read
  // from the DOM, and listed with the rest (see hiddenDialogNodes).
  const drawnDialogs = hiddenDialogNodes(snapshotResult, maps);
  if (drawnDialogs.length) trees[0] = { ...trees[0], nodes: [...trees[0].nodes, ...drawnDialogs] };

  // One accessibility tree at a time (the page, then each frame): node ids are
  // only unique within a tree.
  const cells = new Map();   // the cells of the page's tables (see tableCells)
  for (const tree of trees) {
    const byId = new Map();
    for (const n of tree.nodes) byId.set(n.nodeId, n);
    hideSecretsInNames(tree, byId, maps);
    const listed = new Map();       // AX node → the brief node made from it
    const textEntries = [];
    const elementEntries = [];   // the same, for elements (see linkTextToContainers)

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
        const view = frameViewOf(id, maps);
        const inViewport = isInViewport(bbox, viewport, view);
        if (bbox) stats.withBounds++;
        if (inViewport) stats.inViewport++;
        // Filter on the perception band (viewport + one screen of look-ahead) so the
        // model can act on a just-below-the-fold target without a scroll-to-look
        // turn; `inViewport` remains the honest on-screen flag. See isInPerceptionBand.
        const offered = !(opts.inViewportOnly && !isInPerceptionBand(bbox, viewport, view))
          && !(format === 'lean' && !isLeanVisible(bbox, style, props.focusable === true, role, props.disabled === true));
        if (offered) {
          const ref = `@e${elements.length + 1}`;
          lookup[ref] = id;
          let out;
          if (format === 'lean') {
            out = buildLeanElement(node, props, ref, bbox, inViewport, maps.passwordIds?.has(id), isMultiline(node, props, maps));
          } else {
            const isPassword = maps.passwordIds?.has(id);
            out = {
              ref,
              role: role ?? null,
              name: node.name?.value ?? null,
              source,
              value: safeValue(node, isPassword),
              secret: isPassword ? true : null,
              focusable: props.focusable ?? null,
              focused: props.focused ?? null,
              expanded: triState(props.expanded),
              checked: triState(props.checked),
              pressed: triState(props.pressed),
              selected: triState(props.selected),
              haspopup: popupOf(props),
              multiline: isMultiline(node, props, maps) || (props.multiline ?? null),
              required: props.required ?? null,
              invalid: props.invalid ?? null,
              disabled: props.disabled ?? null,
              url: props.url ?? null,
              bbox,
              inViewport,
              computedStyle: style,
            };
          }
          setReadingFlow(out, flowOf(id, maps));
          elements.push(out);
          listed.set(node, out);
          elementEntries.push({ node, out });
        }
      }

      if (isTextNode(node, maps)) {
        stats.textFound++;
        const bbox = getBounds(id, maps);
        const view = frameViewOf(id, maps);
        const inViewport = isInViewport(bbox, viewport, view);
        // Filter on the perception band; `inViewport` stays the on-screen flag.
        if (opts.inViewportOnly && !isInPerceptionBand(bbox, viewport, view)) continue;
        if (format === 'lean' && (!bbox || bbox.width === 0 || bbox.height === 0)) continue;
        // The text inside a password field is the password (or one dot per
        // character of it); so is text that is itself drawn as dots.
        if (isSecretText(node, byId, maps)) continue;
        // Text a person could not see is not shown to the model either.
        const hidden = format === 'lean' ? hiddenFromPeople(id, bbox, maps, !GRAPHIC_ROLES.has(role)) : null;
        if (hidden) {
          stats.hiddenText = (stats.hiddenText || 0) + 1;
          stats.hiddenWhy = { ...(stats.hiddenWhy || {}), [hidden]: ((stats.hiddenWhy || {})[hidden] || 0) + 1 };
          // A few of them, for whoever checks the check (stats are never shown to the model).
          if ((stats.hiddenSamples ||= []).length < 12) stats.hiddenSamples.push({ text: String(node.name?.value || '').slice(0, 80), why: hidden });
          continue;
        }

        const ref = `@t${text.length + 1}`;
        lookup[ref] = id;
        const out = format === 'lean'
          ? { ref, role: textRole(node), name: node.name.value, bbox, inViewport }
          : { ref, role: textRole(node), name: node.name.value, level: null, bbox, inViewport };
        if (typeof props.level === 'number') out.level = props.level;
        // An image listed by its description: the file it shows, for save_file.
        setHiddenSourceUrl(out, maps.imageFileOf?.get(id));
        setReadingFlow(out, flowOf(id, maps));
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
      if (choices.length) {
        out.options = choices;
        // A <select> opens its choices in a menu the browser draws itself, off
        // the page. A dropdown the page builds (a hidden list that it shows on
        // click) opens ON the page, where it is read like anything else.
        if (tagOf(node.backendDOMNodeId, maps) === 'SELECT') out.nativeChoices = true;
      }
    }
    linkTextToContainers(textEntries, byId, listed);
    linkTextToContainers(elementEntries, byId, listed);
    tableCells(tree, byId, maps, cells);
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
    if (regions[i].heldBack) region.heldBack = regions[i].heldBack;
    setHiddenSourceUrl(region, hiddenSourceUrl(regions[i]));
    setReadingFlow(region, flowOf(regions[i].backendNodeId, maps));
    regions[i] = region;
  }
  stats.regionsReturned = regions.length;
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

  // Which row of a table each listed node is in, and which of its columns.
  if (cells.size) {
    for (const list of [elements, text, regions]) {
      for (const out of list) {
        const flow = readingFlowOf(out);
        const id = lookup[out.ref];
        const cell = flow && typeof id === 'number' ? cellHolding(id, maps, cells) : null;
        if (cell) { flow.row = cell.row; flow.slot = cell.slot; }
      }
    }
  }

  stats.elapsedMs = Date.now() - start;
  return { ...base, elements, text, regions, visualImages, lookup, frames: frameOfRefs(lookup, snapshotResult, maps), stats };
}

module.exports = {
  performExtract,
  // exported for testing
  isInViewport, isInPerceptionBand, isLeanVisible, isCursorClickable, isInvalid, popupKind,
  bboxArr,
  collectRegions, collectVisualImages, collectPasswordIds, parseSnapshotAttrs, buildSnapshotMaps, deriveDeviceScale,
  placeFrames, documentTokens,
  hiddenSourceUrl, setHiddenSourceUrl, containerOf, hiddenFromPeople,
  STYLE_PROPS,
  readingFlowOf, setReadingFlow,
};
