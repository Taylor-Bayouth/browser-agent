'use strict';

// The image FILES a page uses — what `save_file @v…` can download. Read from
// the DOM snapshot only (no script runs in the page).
//
// An image URL is taken from the places a page actually names one, each read
// the way that place is written:
//   - <img>, <source>, <input type="image">, SVG <image>, and <embed>/<object>
//     of an image type: the URL attributes (src, href, data, lazy-loading
//     data-…src), whole value = one URL; and srcset lists, parsed as srcset;
//   - <video poster>;
//   - <link rel="icon" / as="image">, and the <meta> tags whose content is an
//     image address (og:image, twitter:image and the like — not the ones that
//     describe that image, such as og:image:width);
//   - the URL the browser chose for an <img> (currentSrc);
//   - CSS background images, from the computed style.
// It does NOT search attribute text for things that look like URLs. That found
// "http://www.w3.org/2000/svg" (an XML namespace, in every inline SVG) and cut
// data: URIs off at their first comma.
//
// The result is the same for the same page every time: every node is looked at,
// in document order, and nothing depends on how long the scan took.

const {
  getBounds, getComputedStyles, parseSnapshotAttrs, isInViewport, isInPerceptionBand, frameViewOf,
  documentUrl, resolveResourceUrl, cssUrls,
} = require('./snapshot');

function readSparseString(strings, rare, index) {
  const offset = rare?.index?.indexOf(index);
  return offset == null || offset < 0 ? '' : strings[rare.value[offset]];
}

// Visible enough to count as shown: it has a box and is not hidden by its own
// style. (An image hidden this way is still listed, marked as not shown.)
function isShown(bbox, style) {
  if (!bbox || bbox.width === 0 || bbox.height === 0) return false;
  if (!style) return true;
  if (style.display === 'none') return false;
  if (style.visibility === 'hidden') return false;
  if (style.opacity === '0') return false;
  return true;
}

// The URLs in a srcset value ("a.png 1x, b.png 2x", "a.png 480w, b.png 800w").
// Candidates are separated by commas, but a URL may itself contain commas (a
// data: URI does), so the list is read as the HTML standard reads it: skip
// separators, take everything up to the next space as the URL, then skip the
// descriptor up to the next comma.
function srcsetUrls(value) {
  const out = [];
  const text = String(value || '');
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /[\s,]/.test(text[i])) i++;
    let j = i;
    while (j < text.length && !/\s/.test(text[j])) j++;
    let url = text.slice(i, j);
    // A URL that runs straight into a comma ("a.png,b.png") ends at it.
    const endedByComma = url.endsWith(',');
    url = url.replace(/,+$/, '');
    if (url) out.push(url);
    i = j;
    if (!endedByComma) {
      while (i < text.length && text[i] !== ',') i++;   // the descriptor
    }
  }
  return out;
}

const URL_ATTRS = new Set(['src', 'href', 'xlink:href', 'data', 'poster']);
const isSrcsetAttr = (name) => /srcset$/.test(name);

// Lazy-loading scripts keep an image's real address in a data-… attribute until
// it is needed. A name ending in "src" (data-src, data-lazy-src) says what it
// holds. Other names in use for this (data-original, data-image, data-…url)
// are used for other things too — a link to the product's page, a flag — so
// those count only when their value names an image file.
const isLazySourceAttr = (name) => /^data-[\w-]*src$/.test(name);
const isLazyFileAttr = (name) => /^data-[\w-]*(?:original|url|image)$/.test(name);

// Does this address name an image file: an embedded image, or a path ending in
// a file type browsers show as an image?
const IMAGE_FILE_TYPE = /\.(?:apng|avif|bmp|cur|gif|ico|jfif|jpe?g|pjp(?:eg)?|png|svg|tiff?|webp)$/i;
function namesImageFile(value) {
  const text = String(value || '').trim();
  if (/^data:image\//i.test(text)) return true;
  return IMAGE_FILE_TYPE.test(text.split(/[?#]/)[0]);
}

// The <meta> names whose content IS an image address. The same vocabularies
// have names that only describe that image (og:image:width, og:image:type,
// og:image:alt, twitter:image:alt): their content is a number or a sentence,
// not an address.
const META_IMAGE_NAMES = new Set([
  'og:image', 'og:image:url', 'og:image:secure_url',   // Open Graph
  'twitter:image', 'twitter:image:src',                // Twitter cards
  'image', 'thumbnailurl', 'thumbnail',                // schema.org itemprop, search thumbnails
  'msapplication-tileimage',                           // pinned-site tiles
]);
const META_TILE_LOGO = /^msapplication-(?:square|wide)\d+x\d+logo$/;
function isMetaImageName(value) {
  const name = String(value || '').trim().toLowerCase();
  return META_IMAGE_NAMES.has(name) || META_TILE_LOGO.test(name);
}

// The image URLs a node's attributes name, as [url, attributeName] pairs, by tag.
function attributeImageUrls(tag, attrs) {
  const out = [];
  const single = (name) => { const v = String(attrs[name] || '').trim(); if (v) out.push([v, name]); };
  const each = (test, read) => {
    for (const [name, value] of Object.entries(attrs)) {
      if (test(name)) for (const url of read(value)) out.push([url, name]);
    }
  };
  const one = (value) => { const v = String(value || '').trim(); return v ? [v] : []; };
  const type = String(attrs.type || '').toLowerCase();

  if (tag === 'IMG' || tag === 'SOURCE' || tag === 'IMAGE' || (tag === 'INPUT' && type === 'image')) {
    // <source> also serves audio and video; only its image forms count.
    if (tag === 'SOURCE' && type && !type.startsWith('image/')) return out;
    if (tag === 'SOURCE' && !type && !('srcset' in attrs)) return out;
    each(name => URL_ATTRS.has(name) && name !== 'poster' && name !== 'data', one);
    each(isLazySourceAttr, one);
    each(isLazyFileAttr, (value) => one(value).filter(namesImageFile));
    each(isSrcsetAttr, srcsetUrls);
  } else if (tag === 'VIDEO') {
    single('poster');
  } else if ((tag === 'EMBED' || tag === 'OBJECT') && type.startsWith('image/')) {
    single(tag === 'EMBED' ? 'src' : 'data');
  } else if (tag === 'LINK') {
    const rel = String(attrs.rel || '').toLowerCase();
    if (/\bicon\b|image/.test(rel) || String(attrs.as || '').toLowerCase() === 'image') {
      single('href');
      each(isSrcsetAttr, srcsetUrls);
    }
  } else if (tag === 'META') {
    if ([attrs.name, attrs.property, attrs.itemprop].some(isMetaImageName)) single('content');
  }
  return out;
}

function visualImageHints(attrs) {
  const out = {};
  for (const [from, to] of [
    ['alt', 'alt'],
    ['title', 'title'],
    ['id', 'id'],
    ['class', 'class'],
    ['role', 'role'],
    ['aria-label', 'ariaLabel'],
    ['name', 'name'],
    ['property', 'property'],
  ]) {
    if (attrs[from]) out[to] = attrs[from];
  }
  return out;
}

// Only web addresses and embedded images are image files; anything else a page
// might put in these attributes (javascript:, blob:, about:) is not.
function isImageAddress(url) {
  return /^https?:\/\//i.test(url) || /^data:image\//i.test(url);
}

// Every image file the page uses, most prominent first: images that are shown
// come before ones that are not, larger before smaller (by the area they are
// drawn at), and equal ones in address order — so the same page always gives
// the same list. An address used in several places is listed once, as its most
// prominent use. How many of them the listing prints is the listing's decision
// (reduce.js).
//
// Also notes, in maps.imageFileOf, the file each node shows (node id →
// address), so that an image listed by its description — a line of text in the
// listing — can be saved by its own ref. The file a node shows is the one the
// browser chose for it (currentSrc) when it says; else the one its src names;
// else the first it names in any other way.
function collectVisualImages(snapshot, maps, viewport, opts = {}) {
  const strings = snapshot.strings || [];
  const byUrl = new Map();
  maps.imageFileOf = new Map();
  const shownRank = new Map();   // node id → how sure it is that its file is the one shown (lower is surer)
  const rankOf = (image) => (image.kind === 'currentSourceURL' ? 0 : image.attribute === 'src' ? 1 : 2);
  const area = (image) => (image.visible ? (image.width || 0) * (image.height || 0) : 0);
  const add = (rawUrl, image) => {
    const sourceUrl = resolveResourceUrl(rawUrl, image.documentURL);
    if (!sourceUrl || !isImageAddress(sourceUrl)) return;
    const rank = rankOf(image);
    if (!(shownRank.get(image.backendNodeId) <= rank)) {
      shownRank.set(image.backendNodeId, rank);
      maps.imageFileOf.set(image.backendNodeId, sourceUrl);
    }
    const next = { ...image, sourceUrl };
    const existing = byUrl.get(sourceUrl);
    if (!existing || area(next) > area(existing)) byUrl.set(sourceUrl, next);
  };

  for (const doc of snapshot.documents || []) {
    const nodes = doc.nodes;
    if (!nodes) continue;
    const nodeName = nodes.nodeName ?? [];
    const backendIds = nodes.backendNodeId ?? [];
    const attributes = nodes.attributes ?? [];
    const baseUrl = documentUrl(doc, strings);

    for (let i = 0; i < nodeName.length; i++) {
      const tag = (typeof nodeName[i] === 'number' ? (strings[nodeName[i]] || '') : '').toUpperCase();
      if (!tag || tag.startsWith('#')) continue;
      const attrs = parseSnapshotAttrs(attributes[i], strings);
      const candidates = attributeImageUrls(tag, attrs);
      const currentSourceURL = readSparseString(strings, nodes.currentSourceURL, i);
      const bbox = getBounds(backendIds[i], maps);
      // Styles are read only for nodes that have a box: a background image is
      // drawn on one.
      const style = bbox ? getComputedStyles(backendIds[i], maps) : null;
      const backgrounds = style ? cssUrls(style['background-image']) : [];
      if (!candidates.length && !currentSourceURL && !backgrounds.length) continue;
      const view = frameViewOf(backendIds[i], maps);
      if (opts.inViewportOnly && bbox && !isInPerceptionBand(bbox, viewport, view)) continue;

      const baseImage = {
        kind: 'domAttribute',
        nodeName: tag,
        backendNodeId: backendIds[i],
        documentURL: baseUrl,
        width: bbox?.width ? Math.round(bbox.width) : undefined,
        height: bbox?.height ? Math.round(bbox.height) : undefined,
        visible: isShown(bbox, style),
        inViewport: isInViewport(bbox, viewport, view),
        hints: visualImageHints(attrs),
      };
      for (const [url, attribute] of candidates) add(url, { ...baseImage, attribute });
      if (currentSourceURL) add(currentSourceURL, { ...baseImage, kind: 'currentSourceURL' });
      for (const url of backgrounds) add(url, { ...baseImage, kind: 'computedStyle', attribute: 'background-image' });
    }
  }

  const images = [...byUrl.values()].sort((a, b) =>
    (Number(b.visible) - Number(a.visible)) || (area(b) - area(a))
    || (a.sourceUrl < b.sourceUrl ? -1 : a.sourceUrl > b.sourceUrl ? 1 : 0));
  return opts.maxVisualImages > 0 ? images.slice(0, opts.maxVisualImages) : images;
}

module.exports = { collectVisualImages, srcsetUrls, attributeImageUrls };
