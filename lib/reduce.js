'use strict';

const crypto = require('crypto');
const { cleanUrl } = require('./url');
const { containerOf, hiddenSourceUrl } = require('./extract');
const { DEFAULTS } = require('./config');

// Turn a Brief into the page listing a model reads — a deterministic,
// text-formatted rendering. The lookup table is intentionally absent: it stays
// with the snapshot, for the executor.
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

// The share of the listing that image-file lines ([@v…]) may take: the most
// prominent images, up to this fraction of view.maxListingLines. They are an
// appendix to the page's content, so they scale with the listing's budget
// instead of having a count of their own.
const IMAGE_SHARE = 0.04;

function bboxFromAny(b) {
  if (!b) return null;
  if (Array.isArray(b)) return { x: b[0], y: b[1], width: b[2], height: b[3] };
  return b;
}

// Reading order: top to bottom by ROW, left to right within a row.
//
// Two things are on the same row when they overlap vertically: a label and the
// taller field next to it, an icon and its caption. A row is found by sweeping
// down the page: the first thing starts a row, and each next thing joins it if
// its vertical middle lies inside the band that everything in the row so far
// shares; otherwise it starts the next row. Because the band is what the row's
// members have in COMMON, something tall (a sidebar) shares a row only with
// what sits beside its top, and does not swallow the whole page.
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
    if (b && [b.x, b.y, b.width, b.height].every(Number.isFinite)) placed.push({ item, b });
    else unplaced.push(item);
  }
  placed.sort((p, q) => (p.b.y - q.b.y) || (p.b.x - q.b.x));

  const out = [];
  let row = null;
  const flush = () => {
    if (!row) return;
    row.members.sort((p, q) => (p.b.x - q.b.x) || (p.b.y - q.b.y));
    for (const m of row.members) out.push(m.item);
  };
  for (const p of placed) {
    const top = p.b.y, bottom = p.b.y + p.b.height, middle = (top + bottom) / 2;
    if (row && middle >= row.top && middle <= row.bottom) {
      row.members.push(p);
      row.top = Math.max(row.top, top);
      row.bottom = Math.min(row.bottom, bottom);
    } else {
      flush();
      row = { top, bottom, members: [p] };
    }
  }
  flush();
  return out.concat(unplaced);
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
function foldSuffix(node) {
  return node.inViewport === false ? ' ↓' : '';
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

// Interactive element line: ref, role, name, and state extras.
function formatInteractive(el, view) {
  const role = (el.role || '?').padEnd(10);
  // Truncate like text nodes do: a "stretched-link" card's accessible name is
  // often the entire card's text (hundreds of chars), which bloats tokens and
  // buries the listing — cap it at the same maxTextChars budget.
  const clean = shownName(el, view);
  const name = clean ? quoted(clean) : '(unnamed)';
  const extras = [];
  // A value of 0 is a value (a slider at its minimum); only "none" is left out.
  const value = shownValue(el, view);
  if (value !== '') extras.push(`= ${quoted(value)}`);
  if (el.url) extras.push(`-> ${cleanUrl(el.url)}`);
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
  const suffix = extras.length ? '  ' + extras.join(' ') : '';
  return `[${el.ref}]  ${role}  ${name}${suffix}${foldSuffix(el)}`;
}

// Text context line: ref, role, truncated name. No action extras — @t refs are
// read-only context, not targets (the validator enforces this).
function formatText(t, view) {
  const role = (t.role || 'text').padEnd(10);
  const raw = cleanName(t.name);
  const name = quoted(truncate(raw, view.maxTextChars));
  return `[${t.ref}]  ${role}  ${name}${foldSuffix(t)}`;
}

// Does the line of a text node's container already say what the text node
// says? A link's label sits inside the link; a heading's text inside the
// heading; what is typed in a field inside the field. Listing both doubles the
// line and, for a heading, used to keep the plain-text copy and lose the
// "heading". The comparison is against what the container's line actually
// SHOWS: if its name was cut short and this text lies in the cut-off part, the
// text is kept.
function saidByContainer(t, raw, view) {
  const container = containerOf(t);
  if (!container) return false;
  return shownName(container, view).includes(raw) || shownValue(container, view).includes(raw);
}

// Unreadable-region line: something drawn on the page that the accessibility
// tree can't describe — a graphic, a video, embedded content, a frame that
// could not be read. take_screenshot crops to @r for reading; save_file can
// target @r to download the original, when it has a source URL.
function formatRegion(r, view) {
  const ref = r.ref || '@r?';
  const role = (r.role || 'region').padEnd(10);
  const b = bboxFromAny(r.bbox);
  const dims = b ? `${Math.round(b.width)}×${Math.round(b.height)} ` : '';
  const detail = r.detail ? `${cleanName(r.detail)} ` : '';
  const download = r.role === 'embedded' && hiddenSourceUrl(r) ? `, save_file ${ref} to download` : '';
  return `[${ref}]  ${role}  ${dims}${detail}— unreadable; take_screenshot ${ref} to read${download}${foldSuffix(r)}`;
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

function formatVisualImage(v, view) {
  const ref = v.ref || '@v?';
  const b = v.width && v.height ? `${Math.round(v.width)}×${Math.round(v.height)} ` : '';
  const label = cleanName(v.alt || v.title || v.ariaLabel || v.id || '');
  const name = label ? `${quoted(truncate(label, view.maxTextChars))} ` : '';
  // Where the address came from matters to a reader in one case only: a CSS
  // background is not an <img> on the page.
  const source = v.source === 'computedStyle' ? 'background ' : '';
  const url = !v.url ? '' : /^data:/i.test(v.url) ? describeDataUri(v.url) : `-> ${cleanUrl(v.url)}`;
  const visible = v.visible === false ? '(not visibly rendered) ' : '';
  return `[${ref}]  image       ${b}${name}${source}${visible}${url}`.trimEnd();
}

function reduce(brief, viewCfg = {}) {
  const view = { ...DEFAULT_VIEW, ...viewCfg };
  const elements = brief.elements ?? [];
  const text = view.includeText ? (brief.text ?? []) : [];
  const regions = brief.regions ?? [];
  const visualImages = brief.visualImages ?? [];

  // Merge elements, text, and unreadable regions into one reading-order list so
  // labels sit next to fields and graphics appear where they are on the page.
  const merged = inReadingOrder([
    ...elements.map(node => ({ kind: 'e', node })),
    ...text.map(node => ({ kind: 't', node })),
    ...regions.map(node => ({ kind: 'r', node })),
  ]);

  const lines = [];
  let lastText = null; // for consecutive-dedupe; reset by any element so only
                       // directly-adjacent repeats collapse (spatially separated
                       // identical strings — e.g. per-row prices — are kept).
  for (const { kind, node } of merged) {
    if (kind === 't') {
      const raw = cleanName(node.name);                    // same normalization formatText uses
      if (!raw) continue;                                  // drop empty/whitespace
      if (view.dedupeText && saidByContainer(node, raw, view)) continue;   // its container's line says it
      if (view.dedupeText && raw === lastText) continue;   // collapse adjacent repeat
      lastText = raw;
      lines.push(formatText(node, view));
    } else if (kind === 'r') {
      lastText = null;
      lines.push(formatRegion(node, view));
    } else {
      lastText = null;
      lines.push(formatInteractive(node, view));
    }
  }

  // The page's image files, most prominent first — as many as their share of
  // the listing allows.
  const imageCap = view.maxListingLines > 0 ? Math.ceil(view.maxListingLines * IMAGE_SHARE) : visualImages.length;
  for (const node of visualImages.slice(0, imageCap)) lines.push(formatVisualImage(node, view));
  if (visualImages.length > imageCap) {
    lines.push(`… (${visualImages.length - imageCap} smaller or hidden images not listed)`);
  }

  // Cap the listing. A dense page (data grid, infinite feed) can produce
  // hundreds of in-viewport lines, inflating cost and — on a pathological page —
  // risking the context window mid-run. Truncate in reading order (top of the
  // page is what matters most) and tell the model the view was clipped so it can
  // scroll for the rest rather than assume it saw everything.
  const cap = view.maxListingLines;
  if (cap > 0 && lines.length > cap) {
    const dropped = lines.length - cap;
    lines.length = cap;
    lines.push(`… (${dropped} more elements not shown — scroll to reveal them)`);
  }

  return {
    kind: 'page-listing',
    version: '1.0',
    briefHash: brief.briefHash ?? computeBriefHash(brief),
    url: brief.url ?? null,
    title: brief.title ?? null,
    viewport: brief.viewport,
    listing: lines.join('\n'),
  };
}

module.exports = { reduce, computeBriefHash, inReadingOrder, truncate, DEFAULT_VIEW };
