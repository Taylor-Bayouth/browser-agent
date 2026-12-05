'use strict';

const crypto = require('crypto');
const { shownUrl } = require('./url');
const { containerOf, hiddenSourceUrl, readingFlowOf } = require('./extract');
const { compareOrder } = require('./snapshot');
const { DEFAULTS } = require('./config');

// Turn a Brief into the page listing a model reads — a deterministic,
// text-formatted rendering. The lookup table is intentionally absent: it stays
// with the snapshot, for the executor.
//
// The listing is read on every step, so every token in it is paid for on every
// step. A line is therefore written as tightly as it can be without losing
// anything the model needs:
//   - one space between the parts of a line (no padding into columns);
//   - plain text carries no role word: `[@t7] "Hello"`. Every other kind of
//     text says what it is (`[@t2] heading "Sign in"`);
//   - a link to the same site as the page is shown as its path, next to the
//     page's own address in the header (shortUrl in url.js);
//   - the page's image FILES (their addresses, hidden images, the other sizes
//     an image comes in) are not part of it: get_files lists them on request.
//     An image the page SHOWS is in the listing where it is, by what it shows
//     — its description as a line of text, or, without one, as a region.
//
// See DESIGN.md § Artifacts § Page listing.

// Compute briefHash from content: url, title and each node's content.
// Ephemeral fields (timestamp, elapsedMs, stats) are excluded by construction —
// they're never read here — and the viewport is left out on purpose (below), so
// re-snapshotting the same page yields the same hash, which is how
// lib/observe.js tells "the page changed" from "nothing happened". `bbox` is
// also dropped: the listing carries no coordinates, so two layouts with identical elements/labels are the
// same as far as the model is concerned, and must hash the same.
function computeBriefHash(brief) {
  // viewport is intentionally excluded: width/height changes on window resize
  // and scrollX/Y changes are already captured via the in-viewport element list
  // (inViewportOnly:true). Including them caused false "page changed" signals
  // on resize, for identical content.
  const stable = {
    url: brief.url,
    title: brief.title,
    // Which documents are loaded (see "Which document a node belongs to" in
    // extract.js): a page that was loaded again is a changed page, even when it
    // reads the same.
    documents: brief.documents,
    elements: brief.elements?.map(e => ({ ...e, bbox: undefined })) ?? [],
    text: brief.text?.map(t => ({ ...t, bbox: undefined })) ?? [],
    // Only a region's role goes in (not its ref, size or position), so a page
    // gaining or losing an unreadable graphic flips the hash.
    regions: brief.regions?.map(r => ({ role: r.role })) ?? [],
    visualImages: brief.visualImages?.map(v => ({
      role: v.role,
      url: v.url,
      source: v.source,
      alt: v.alt,
      title: v.title,
      ariaLabel: v.ariaLabel,
      width: v.width,
      height: v.height,
      visible: v.visible,
    })) ?? [],
  };
  return crypto.createHash('sha256').update(JSON.stringify(stable)).digest('hex').slice(0, 16);
}

// How a snapshot is rendered: includeText, maxTextChars, dedupeText,
// maxListingLines. The defaults are written down once, in lib/config.js.
const DEFAULT_VIEW = DEFAULTS.view;

function bboxFromAny(b) {
  if (!b) return null;
  if (Array.isArray(b)) return { x: b[0], y: b[1], width: b[2], height: b[3] };
  return b;
}

// Reading order.
//
// 1. What is written together is read together. The nodes of one block of text
//    — a paragraph, a table cell, a list item — are listed in the order they
//    are written in the document, which is the order they read in however the
//    lines wrap. (Sorting them by their boxes does not work: a run of text that
//    wraps has a box starting at the paragraph's left edge, so it came out
//    BEFORE the link it follows.) The extractor says which block each node is
//    in and where it comes in the document (flowOf in snapshot.js); a run of
//    nodes that follow one another in the document and share a block is one
//    UNIT here. A node the extractor said nothing about (a hand-made brief) is
//    a unit by itself.
//
// 2. A frame is one unit too: everything inside it is listed together, where
//    the frame is, arranged among itself by these same rules. (Its content
//    used to be mixed, line by line, with whatever lay beside or below the
//    frame on the page.)
//
// 3. Units are arranged by where they are: top to bottom by ROW, left to right
//    within a row. Two units are on the same row when they overlap vertically:
//    a label and the taller field beside it, the cells of a table row. A row is
//    found by sweeping down the page: the first unit starts a row, and each
//    next one joins it if its vertical middle lies inside the band that
//    everything in the row so far shares — or the middle of that band lies
//    inside the unit, which is the same thing seen from the other side (a short
//    cell first, then the tall one beside it). Otherwise it starts the next
//    row. Because the band is what the row's members have in COMMON, something
//    tall (a sidebar) shares a row only with what sits beside its top, and does
//    not swallow the whole page. Within a row a unit is placed by where it
//    STARTS — the beginning of its first line.
//
// (Rows used to be fixed 10-pixel bands of each item's middle. Two things side
// by side whose middles fell either side of a band edge came out in the wrong
// order — a label after its own field.)
//
// Items without a position go last, in the order they came.
function inReadingOrder(items) {
  const placed = [];
  const unplaced = [];
  for (const item of items) {
    const b = bboxFromAny(item.node.bbox);
    if (b && [b.x, b.y, b.width, b.height].every(Number.isFinite)) {
      placed.push({ item, b, flow: readingFlowOf(item.node), seq: placed.length });
    } else unplaced.push(item);
  }
  return arrange(placed, 0).map(p => p.item).concat(unplaced);
}

// Arrange the nodes of one level: the page itself (depth 0), or the content of
// a frame that many frames in. A node's place in the document (flow.order) has
// one entry per frame it is inside, then its own.
function arrange(placed, depth) {
  const units = [];
  const frames = new Map();   // the place of a frame's element → the unit for what is inside it
  const written = placed.filter(p => p.flow)
    .sort((p, q) => compareOrder(p.flow.order, q.flow.order) || (p.seq - q.seq));
  let run = null;
  for (const p of written) {
    if (p.flow.order.length > depth + 1) {
      const key = p.flow.order[depth];
      let unit = frames.get(key);
      if (!unit) {
        unit = { inside: [], view: p.flow.frames?.[depth] || null };
        frames.set(key, unit);
        units.push(unit);
      }
      unit.inside.push(p);
      run = null;   // text before a frame and text after it are separate runs
    } else if (run && run.block === p.flow.block) run.members.push(p);
    else units.push(run = { block: p.flow.block, members: [p] });
  }
  for (const p of placed) if (!p.flow) units.push({ members: [p] });

  for (const unit of units) {
    if (unit.inside) unit.members = arrange(unit.inside, depth + 1);
    const first = unit.members[0];
    // The sections of the page this unit is in, at this level of frames (see
    // SECTION_ROLES in extract.js); a frame is in the sections of its element.
    unit.sections = (unit.inside ? unit.inside[0] : first).flow?.sections?.[depth] || [];
    if (unit.view) {
      // A frame is where it shows its content.
      unit.top = unit.view.y;
      unit.bottom = unit.view.y + unit.view.height;
      unit.left = unit.view.x;
    } else {
      unit.top = Infinity;
      unit.bottom = -Infinity;
      for (const m of unit.members) {
        unit.top = Math.min(unit.top, m.b.y);
        unit.bottom = Math.max(unit.bottom, m.b.y + m.b.height);
      }
      const start = unit.inside ? null : first.flow?.start;
      unit.left = start && Number.isFinite(start.x) ? start.x : first.b.x;
    }
    unit.seq = first.seq;
    // What the unit lists: its own lines, and after a frame whose content
    // reaches past its window, a line that says so (see formatFrameMore).
    unit.items = unit.inside && unit.view?.scroll
      ? [...unit.members, { item: { kind: 'frame-more', node: unit.view.scroll } }]
      : unit.members;
  }
  return inRows(inSections(units, 0));
}

// 4. A section of the page — its navigation, its main content, a header, a
//    dialog — is one unit too: its own lines are arranged among themselves by
//    these same rules, and the section is placed among the rest where its
//    content starts (its top, and its leftmost unit). Sections inside sections
//    (a search box in the header) are arranged the same way, one level down.
//    A page that marks out no sections is arranged exactly as before.
function inSections(units, level) {
  const placed = [];
  const groups = new Map();   // a section → the units inside it
  for (const unit of units) {
    const key = unit.sections[level];
    if (key == null) { placed.push(unit); continue; }
    let group = groups.get(key);
    if (!group) { groups.set(key, group = []); placed.push(group); }
    group.push(unit);
  }
  return placed.map(entry => (Array.isArray(entry) ? asBlock(inSections(entry, level + 1)) : entry));
}

function asBlock(units) {
  if (units.length === 1) return units[0];
  let top = Infinity, bottom = -Infinity, left = Infinity, seq = Infinity;
  for (const u of units) {
    top = Math.min(top, u.top);
    bottom = Math.max(bottom, u.bottom);
    left = Math.min(left, u.left);
    seq = Math.min(seq, u.seq);
  }
  return { items: inRows(units), top, bottom, left, seq, sections: [] };
}

// Lay units out top to bottom by row, left to right within a row (rule 3).
function inRows(units) {
  units = [...units].sort((u, v) => (u.top - v.top) || (u.left - v.left) || (u.seq - v.seq));
  const out = [];
  let row = null;
  const flush = () => {
    if (!row) return;
    row.units.sort((u, v) => (u.left - v.left) || (u.top - v.top) || (u.seq - v.seq));
    for (const unit of row.units) for (const m of unit.items) out.push(m);
  };
  for (const unit of units) {
    const middle = (unit.top + unit.bottom) / 2;
    const rowMiddle = row ? (row.top + row.bottom) / 2 : NaN;
    if (row && ((middle >= row.top && middle <= row.bottom) || (rowMiddle >= unit.top && rowMiddle <= unit.bottom))) {
      row.units.push(unit);
      row.top = Math.max(row.top, unit.top);
      row.bottom = Math.min(row.bottom, unit.bottom);
    } else {
      flush();
      row = { top: unit.top, bottom: unit.bottom, units: [unit] };
    }
  }
  flush();
  return out;
}

// Shorten to at most `max` characters, counting whole characters: cutting by
// UTF-16 units could split an emoji in half and leave a broken character.
function truncate(s, max) {
  if (!max || s.length <= max) return s;
  const chars = Array.from(s);
  if (chars.length <= max) return s;
  return chars.slice(0, max - 1).join('') + '…';
}

// Collapse internal whitespace (newlines, tabs, runs of spaces) to single
// spaces and trim. The listing is addressed line-by-line as `[@ref] …`, so an
// accessible name carrying a raw newline — a wrapped button/link label, a
// textarea value, alt text with hard breaks — would otherwise split one element
// across multiple lines and break the model's ref-to-element attribution.
function cleanName(s) {
  return String(s ?? '').replace(/\s+/g, ' ').trim();
}

const quoted = (s) => `"${s.replace(/"/g, '\\"')}"`;

// Plain-language marker for the AX haspopup token, so the model knows a click
// opens something (and what kind) instead of navigating. "listbox" is shown as
// "list" to stay jargon-free; an unknown or bare "true" token falls back to a
// generic note.
function popupLabel(token) {
  const kind = { menu: 'menu', listbox: 'list', tree: 'tree', grid: 'grid', dialog: 'dialog' }[token];
  return kind ? `(opens ${kind})` : '(opens popup)';
}

// Trailing marker for an element that is in the brief but below the current
// view. The perception band reaches one screen past the fold, so such an element
// is real and actionable (the executor scrolls it into view first) — it just
// isn't on screen yet. The marker makes "not visible right now" explicit so the
// model doesn't assume every line is on screen.
//
// A listing of the whole page (read_page with whole: true) also holds what is
// ABOVE the view, scrolled past; that is marked ↑. Which side a node is on is
// read from its box and the viewport, when both are known.
function foldSuffix(node, vp) {
  if (node.inViewport !== false) return '';
  const b = bboxFromAny(node.bbox);
  return b && vp && Number.isFinite(vp.scrollY) && b.y + b.height <= vp.scrollY ? ' ↑' : ' ↓';
}

// A state is shown only when it is on. The brief carries true / false / 'mixed'
// (see addStates in extract.js); older or hand-made briefs may carry the raw
// tokens, where the string "false" must not count as on.
const isOn = (v) => v === true || v === 'true';
const isMixed = (v) => v === 'mixed';

// The name and the value of an element as the listing shows them.
function shownName(el, view) {
  return truncate(cleanName(el.name), view.maxTextChars);
}
function shownValue(el, view) {
  if (el.value == null || el.value === '') return '';
  return truncate(cleanName(el.value), view.maxTextChars);
}

// The same, worked out once per element for one listing. An editor's value is
// its whole document, and every paragraph inside it asks what the editor's
// line shows (saidByContainer): cleaning and cutting that document again for
// each paragraph made a long document take minutes to list.
function shownOf(el, view, shown) {
  let entry = shown.get(el);
  if (!entry) shown.set(el, entry = { name: shownName(el, view), value: shownValue(el, view) });
  return entry;
}

// The choices of a closed dropdown, as many as fit in one text budget, with a
// count of the rest.
function choicesLabel(options, view) {
  const names = options.map(cleanName).filter(Boolean);
  const shown = [];
  let used = 0;
  for (const name of names) {
    if (shown.length && view.maxTextChars && used + name.length > view.maxTextChars) break;
    shown.push(name);
    used += name.length + 3;
  }
  const rest = names.length - shown.length;
  return `(choices: ${shown.join(' | ')}${rest > 0 ? ` | … ${rest} more` : ''})`;
}

// An address as a line of the listing shows it (shownUrl in url.js), with its
// long parts shortened. A shown form without … is the address itself; one with
// … is remembered in `addresses`, under where it leads from this page
// (addressKey: a path is on this page's site, so the same shortened path on
// another site is a different key and is not expanded there), so navigate and
// save_file can go to the full address. A shortened form already standing for
// another address is not reused: more of it is shown, at worst the whole address.
function addressKey(shown, page) {
  try { return new URL(shown, page || undefined).href; } catch { return shown; }
}
function listedUrl(url, page, addresses) {
  let display = null;
  for (const keep of [12, 32, Infinity]) {
    display = shownUrl(url, page, keep);
    if (!display.includes('…')) return display;
    const taken = addresses?.get(addressKey(display, page));
    if (taken === undefined || taken === url) break;
  }
  if (addresses?.has(addressKey(display, page)) && addresses.get(addressKey(display, page)) !== url) return shownUrl(url, page, Infinity);
  addresses?.set(addressKey(display, page), url);
  return display;
}

// Structural folds: a line left out because another line already says all of
// it, decided by what is inside what (containerOf), never by the site.
//  - A box with no role of its own (generic, group, paragraph) inside a listed
//    link or button, with exactly the link's name: the link's line says it, and
//    clicking the link is clicking it.
//  - A link inside a link (a button inside a button…) with exactly its name and
//    no other address: the same control, listed twice. (YouTube's menu: each
//    entry was a link holding an element with the role link and the same name.)
//  - A heading whose whole content is one link or button with exactly its
//    name: the link's line says it, marked (heading).
// A YouTube result was a heading, holding a link, holding a box, all three with
// the title as their name: three lines, now one.
const QUIET_ROLES = new Set(['generic', 'group', 'paragraph', 'none', 'presentation']);
function foldsOf(merged) {
  const left = new Set();     // nodes whose line is left out
  const headed = new Set();   // elements that are a heading's whole content
  const elements = new Set(merged.filter(m => m.kind === 'e').map(m => m.node));
  for (const { kind, node } of merged) {
    if (kind !== 'e') continue;
    const container = containerOf(node);
    const name = cleanName(node.name);
    if (!container || !name || name !== cleanName(container.name)) continue;
    const sameControl = node.role === container.role && (!node.url || node.url === container.url);
    if (elements.has(container) && (QUIET_ROLES.has(node.role) || sameControl)) left.add(node);
    else if (!elements.has(container) && container.role === 'heading') { left.add(container); headed.add(node); }
  }
  return { left, headed };
}

// Interactive element line: ref, role, name, and state extras. `page` is the
// address of the page the element is on: a link to the same site is shown as
// its path.
function formatInteractive(el, view, shown = new Map(), page = null, vp = null, addresses = null, headed = false) {
  const role = el.role || '?';
  // Truncate like text nodes do: a "stretched-link" card's accessible name is
  // often the entire card's text (hundreds of chars), which bloats tokens and
  // buries the listing — cap it at the same maxTextChars budget.
  const { name: clean, value } = shownOf(el, view, shown);
  const name = clean ? quoted(clean) : '(unnamed)';
  const extras = [];
  // A link or button that is the whole content of a heading (see foldsOf).
  if (headed) extras.push('(heading)');
  // A value of 0 is a value (a slider at its minimum); only "none" is left out.
  if (value !== '') extras.push(`= ${quoted(value)}`);
  if (el.url) extras.push(`-> ${listedUrl(el.url, page, addresses)}`);
  if (isOn(el.checked)) extras.push('(checked)');
  else if (isMixed(el.checked)) extras.push('(partly checked)');
  if (isOn(el.pressed)) extras.push('(pressed)');
  else if (isMixed(el.pressed)) extras.push('(partly pressed)');
  if (isOn(el.selected)) extras.push('(selected)');
  if (isOn(el.expanded)) extras.push('(expanded)');
  // haspopup/invalid may arrive as a boolean (lean) or the raw AX token (full);
  // the "false" string is truthy, so exclude it explicitly.
  if (el.haspopup && el.haspopup !== 'false') extras.push(popupLabel(el.haspopup));
  if (Array.isArray(el.options) && el.options.length) extras.push(choicesLabel(el.options, view));
  if (el.multiline === true) extras.push('(multi-line)');
  if (el.required) extras.push('(required)');
  if (el.invalid && el.invalid !== 'false') extras.push('(invalid)');
  if (el.disabled) extras.push('(disabled)');
  if (el.focused) extras.push('(focused)');
  const suffix = extras.length ? ' ' + extras.join(' ') : '';
  return `[${el.ref}] ${role} ${name}${suffix}${foldSuffix(el, vp)}`;
}

// Plain text: a run of words with no role of its own beyond being text. Its
// line needs no role word — the quotes say it is text.
const isPlainText = (role) => !role || role === 'StaticText';

// Text context line: ref, role (unless it is plain text), truncated name. No
// action extras — @t refs are read-only context, not targets (the validator
// enforces this).
function formatText(t, view, vp = null) {
  const role = isPlainText(t.role) ? '' : `${t.role} `;
  const raw = cleanName(t.name);
  const name = quoted(truncate(raw, view.maxTextChars));
  return `[${t.ref}] ${role}${name}${foldSuffix(t, vp)}`;
}

// Does the line of a text node's container already say what the text node
// says? A link's label sits inside the link; a heading's text inside the
// heading; what is typed in a field inside the field. Listing both doubles the
// line and, for a heading, used to keep the plain-text copy and lose the
// "heading". The comparison is against what the container's line actually
// SHOWS: if its name was cut short and this text lies in the cut-off part, the
// text is kept.
function saidByContainer(t, raw, view, shown) {
  const container = containerOf(t);
  if (!container) return false;
  const line = shownOf(container, view, shown);
  return line.name.includes(raw) || line.value.includes(raw);
}

// Unreadable-region line: something drawn on the page that the accessibility
// tree can't describe — a graphic, a video, embedded content, a frame that
// could not be read. take_screenshot crops to @r for reading; save_file can
// target @r to download the original, when it has a source URL.
function formatRegion(r, view, vp = null) {
  const ref = r.ref || '@r?';
  const role = r.role || 'region';
  const b = bboxFromAny(r.bbox);
  const dims = b ? `${Math.round(b.width)}×${Math.round(b.height)} ` : '';
  const detail = r.detail ? `${cleanName(r.detail)} ` : '';
  // A frame that was not read because of where it is from: there is nothing to
  // read, and no picture of it is taken either.
  if (r.heldBack) {
    return `[${ref}] ${role} ${dims}— from ${cleanName(r.heldBack)}, not a site on the web: its content is not shown${foldSuffix(r, vp)}`;
  }
  const download = r.role === 'embedded' && hiddenSourceUrl(r) ? `, save_file ${ref} to download` : '';
  return `[${ref}] ${role} ${dims}${detail}— unreadable; take_screenshot ${ref} to read${download}${foldSuffix(r, vp)}`;
}

// After the lines of a frame whose content reaches past its window: where the
// rest is, and how to get to it. (scroll with a ref turns the wheel over that
// node, so it is the frame that scrolls.) `more` is { above, below } in the
// frame's own pixels; see placeFrames in extract.js.
function formatFrameMore(more) {
  const where = more.above > 0 && more.below > 0 ? 'above and below' : more.below > 0 ? 'below' : 'above';
  const how = where === 'below' ? 'scroll down' : where === 'above' ? 'scroll up' : 'scroll';
  return `(more of this frame ${where}: ${how} with one of its refs)`;
}

// An image embedded in the page itself (a data: URI) has no address worth
// printing — it IS the image, thousands of characters of it. Say what it is.
function describeDataUri(url) {
  const m = /^data:([^;,]*)/i.exec(url);
  const comma = url.indexOf(',');
  const isBase64 = comma > 0 && /;base64$/i.test(url.slice(0, comma));
  const payload = comma > 0 ? url.length - comma - 1 : 0;
  const bytes = isBase64 ? Math.floor(payload * 3 / 4) : payload;
  const size = bytes < 1024 ? `${bytes} bytes` : `${Math.round(bytes / 1024)} KB`;
  return `(embedded ${m?.[1] || 'image'}, ${size})`;
}

// One image file, as get_files lists it. `page` is the address of the page:
// a file on the same site is shown as its path.
function formatVisualImage(v, view, page = null, addresses = null) {
  const ref = v.ref || '@v?';
  const b = v.width && v.height ? `${Math.round(v.width)}×${Math.round(v.height)} ` : '';
  const label = cleanName(v.alt || v.title || v.ariaLabel || v.id || '');
  const name = label ? `${quoted(truncate(label, view.maxTextChars))} ` : '';
  // Where the address came from matters to a reader in one case only: a CSS
  // background is not an <img> on the page.
  const source = v.source === 'computedStyle' ? 'background ' : '';
  const url = !v.url ? '' : /^data:/i.test(v.url) ? describeDataUri(v.url) : `-> ${listedUrl(v.url, page, addresses)}`;
  const visible = v.visible === false ? '(not visibly rendered) ' : '';
  return `[${ref}] image ${b}${name}${source}${visible}${url}`.trimEnd();
}

// The page's image files, for get_files: one line each, most prominent first
// (the order collectVisualImages gives them), as many as one listing may hold
// (view.maxListingLines), and a count of the rest.
function imageFileLines(brief, viewCfg = {}, addresses = null) {
  const view = { ...DEFAULT_VIEW, ...viewCfg };
  const images = brief?.visualImages ?? [];
  const cap = view.maxListingLines > 0 ? view.maxListingLines : images.length;
  const lines = images.slice(0, cap).map(v => formatVisualImage(v, view, brief.url, addresses));
  if (images.length > cap) lines.push(`… (${images.length - cap} more image files)`);
  return lines;
}

function reduce(brief, viewCfg = {}) {
  const view = { ...DEFAULT_VIEW, ...viewCfg };
  const elements = brief.elements ?? [];
  const text = view.includeText ? (brief.text ?? []) : [];
  const regions = brief.regions ?? [];

  // Merge elements, text, and unreadable regions into one reading-order list so
  // labels sit next to fields and graphics appear where they are on the page.
  const merged = inReadingOrder([
    ...elements.map(node => ({ kind: 'e', node })),
    ...text.map(node => ({ kind: 't', node })),
    ...regions.map(node => ({ kind: 'r', node })),
  ]);

  const lines = [];
  const shown = new Map();   // element → what its line shows (see shownOf)
  const addresses = new Map();   // shown form of an address → the full address (see listedUrl)
  const folds = view.dedupeText ? foldsOf(merged) : { left: new Set(), headed: new Set() };
  let lastText = null; // for consecutive-dedupe; reset by any element so only
                       // directly-adjacent repeats collapse (spatially separated
                       // identical strings — e.g. per-row prices — are kept).
  for (const { kind, node } of merged) {
    if (folds.left.has(node)) continue;
    if (kind === 't') {
      const raw = cleanName(node.name);                    // same normalization formatText uses
      if (!raw) continue;                                  // drop empty/whitespace
      if (view.dedupeText && saidByContainer(node, raw, view, shown)) continue;   // its container's line says it
      if (view.dedupeText && raw === lastText) continue;   // collapse adjacent repeat
      lastText = raw;
      lines.push(formatText(node, view, brief.viewport));
    } else if (kind === 'r') {
      lastText = null;
      lines.push(formatRegion(node, view, brief.viewport));
    } else if (kind === 'frame-more') {
      lastText = null;
      lines.push(formatFrameMore(node));
    } else {
      lastText = null;
      lines.push(formatInteractive(node, view, shown, brief.url, brief.viewport, addresses, folds.headed.has(node)));
    }
  }

  // Cap the listing. A dense page (data grid, infinite feed) can produce
  // hundreds of in-viewport lines, inflating cost and — on a pathological page —
  // risking the context window mid-run. Truncate in reading order (top of the
  // page is what matters most) and tell the model the view was clipped so it can
  // scroll for the rest rather than assume it saw everything.
  //
  // What is on screen is kept first: lines off it (marked ↓ or ↑) are the ones
  // let go, the last of them first, and the lines that stay keep their order.
  // (With sections listed as blocks, a tall sidebar's off-screen lines can come
  // before the main content that is on screen; cutting from the end alone
  // dropped what the model was looking at.)
  const cap = view.maxListingLines;
  if (cap > 0 && lines.length > cap) {
    const offScreen = (line) => / [↓↑]$/.test(line);
    const onScreen = lines.filter(line => !offScreen(line)).length;
    let room = Math.max(0, cap - onScreen);
    let keepOn = Math.min(onScreen, cap);
    const kept = lines.filter((line) => {
      if (offScreen(line)) { if (room > 0) { room--; return true; } return false; }
      if (keepOn > 0) { keepOn--; return true; }
      return false;
    });
    const dropped = lines.length - kept.length;
    lines.length = 0;
    lines.push(...kept, `… (${dropped} more elements not shown — scroll to reveal them)`);
  }

  // Text the page has but does not let people see (see hiddenFromPeople in
  // extract.js) is not in the listing; one line says so, and why.
  const hidden = brief.stats?.hiddenText;
  if (hidden > 0) {
    const why = Object.entries(brief.stats.hiddenWhy || {}).map(([reason, n]) => `${n} ${reason}`).join(', ');
    lines.push(`(${hidden} ${hidden === 1 ? 'piece' : 'pieces'} of text on this page cannot be seen by people${why ? ` (${why})` : ''}, and ${hidden === 1 ? 'is' : 'are'} left out)`);
  }

  return {
    kind: 'page-listing',
    version: '1.0',
    briefHash: brief.briefHash ?? computeBriefHash(brief),
    url: brief.url ?? null,
    title: brief.title ?? null,
    viewport: brief.viewport,
    listing: lines.join('\n'),
    addresses,
  };
}

module.exports = { reduce, computeBriefHash, inReadingOrder, truncate, imageFileLines, formatVisualImage, DEFAULT_VIEW };
