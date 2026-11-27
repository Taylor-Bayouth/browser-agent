'use strict';

// Reading the page for a model: one settled snapshot ("brief") rendered as a
// compact text listing — plus the waiting that makes a snapshot worth reading:
// following the tab an action opened, letting a page that has only just
// navigated fill in, and, after an action, holding on until the page actually
// reflects it.

const { reduce, computeBriefHash } = require('./reduce');
const { waitUntilLoaded } = require('./executors/page');
const { cleanUrl } = require('./url');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// One snapshot of the tab the session should be looking at. `readOpts` are
// passed on to the page reader (see performExtract): the controller uses them
// to say which frames may be read.
async function snapshot(session, allowFreshTab = true, readOpts = {}) {
  // Re-pin to the tab where the last action landed first, so a new-tab
  // navigation is what we perceive (not the stale tab the click started on).
  // allowFreshTab gates following a brand-new no-opener tab (see chooseTab in
  // lib/connect.js): true right after an action, false while idle-polling so a
  // tab the user opens in the background can't hijack the session.
  if (session.followActiveTab) {
    let switched = false;
    // Best-effort: a tab-follow failure must not break the read, but swallowing
    // it silently leaves a later wrong-tab snapshot undiagnosable — surface it.
    try { switched = await session.followActiveTab(allowFreshTab); }
    catch (err) { console.error(`[browser-agent] tab-follow failed: ${err?.message || err}`); }
    // A switch lands us on a tab that may still be loading (a click that opened
    // a new tab, an OAuth popup). Without this the snapshot is taken with a
    // blank/stale url+title. Bounded and best-effort — never blocks.
    if (switched) {
      try { await waitUntilLoaded(session.client); } catch {}
    }
  }
  const brief = await session.extract({ ...readOpts, format: 'lean', inViewportOnly: true });
  brief.briefHash = brief.briefHash ?? computeBriefHash(brief);
  return brief;
}

// A count or a duration from config, or 0 when it is not a usable number. The
// loops below are bounded by these values, so a string or NaN from a config file
// must mean "do not wait", never "wait forever".
function bound(value) {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function nodeCount(brief) {
  return (brief.elements?.length || 0) + (brief.text?.length || 0) + (brief.regions?.length || 0);
}

function isSparse(brief, pageCfg) {
  return nodeCount(brief) < bound(pageCfg.sparsePageMinNodes);
}

// Did the view move? The content hash deliberately ignores the scroll position,
// so a scroll that brings no new node into the listing would otherwise look
// like "nothing happened".
function scrolled(brief, after) {
  const vp = brief.viewport || {};
  const moved = (now, then) => Number.isFinite(now) && Number.isFinite(then) && now !== then;
  return moved(vp.scrollX, after.scrollX) || moved(vp.scrollY, after.scrollY);
}

// Read the page.
//
// `after` is { hash, url, scrollX, scrollY } of the snapshot an action was just
// taken against. When given (and page.waitForChange is on) the read waits for
// the page to differ from that snapshot — different content, or a view that has
// scrolled — re-checking every page.pollMs for up to page.maxNoChangePolls
// polls. `changed` is false only when the wait ran out with the page still
// identical: the action had no visible effect, which the model needs to be told.
//
// A page that has just navigated can be read before it has filled in; when the
// URL moved and the snapshot is near-empty, it is re-read a few times
// (page.maxSparsePageRetries × page.sparsePageRetryMs) before being returned.
async function readPage(session, pageCfg = {}, after = null, readOpts = {}) {
  let brief = await snapshot(session, true, readOpts);
  let changed = true;

  if (after && after.hash != null && pageCfg.waitForChange !== false) {
    const maxPolls = bound(pageCfg.maxNoChangePolls);
    let polls = 0;
    while (brief.briefHash === after.hash && !scrolled(brief, after)) {
      if (polls >= maxPolls) { changed = false; break; }
      polls++;
      await sleep(bound(pageCfg.pollMs));
      // Idle poll: do NOT follow a brand-new tab here (see snapshot()).
      brief = await snapshot(session, false, readOpts);
    }
  }

  const prevUrl = after ? cleanUrl(after.url, { max: 0 }) : null;
  const curUrl = cleanUrl(brief.url, { max: 0 });
  const maxRetries = bound(pageCfg.maxSparsePageRetries);
  if (maxRetries && prevUrl && curUrl && prevUrl !== curUrl) {
    for (let i = 0; i < maxRetries && isSparse(brief, pageCfg); i++) {
      await sleep(bound(pageCfg.sparsePageRetryMs));
      brief = await snapshot(session, false, readOpts);
    }
  }

  return { brief, changed };
}

// One-line summary of where the viewport sits in the document, so the model can
// decide whether scrolling will reveal anything (it scrolls blind otherwise).
function scrollSummary(vp) {
  if (!vp) return '';
  const dims = `${vp.width || '?'}x${vp.height || '?'}`;
  const { scrollY, height, contentHeight } = vp;
  // Only claim there is nothing to scroll when the page's height is known.
  if (!Number.isFinite(contentHeight) || !Number.isFinite(height) || !contentHeight || !height) return dims;
  if (contentHeight <= height + 1) {
    return `${dims}, whole page fits in view (nothing to scroll)`;
  }
  const maxScroll = contentHeight - height;
  const pct = Math.round(Math.min(1, Math.max(0, scrollY / maxScroll)) * 100);
  const where = scrollY <= 1 ? 'at top, more below'
    : scrollY >= maxScroll - 1 ? 'at bottom'
    : 'more above and below';
  return `${dims}, scrolled ${Math.round(scrollY)}/${Math.round(contentHeight)}px (${pct}%, ${where})`;
}

// Render a snapshot for a model: a small header and the ref listing. `text` is
// ready to put in a message as-is; the fields are there for hosts that want to
// lay it out themselves. The lookup table (ref → node) is not part of this: it
// stays with the snapshot, inside the controller.
function renderPage(brief, viewCfg = {}) {
  const view = reduce(brief, viewCfg);
  const url = cleanUrl(view.url);
  const header = [
    url ? `URL: ${url}` : null,
    view.title ? `Title: ${view.title}` : null,
    `Viewport: ${scrollSummary(view.viewport)}`,
  ].filter(Boolean).join('\n');
  const listing = view.listing || '(nothing readable on screen)';
  return {
    url: view.url,
    title: view.title,
    viewport: view.viewport,
    listing: view.listing,
    briefHash: view.briefHash,
    text: `${header}\n\nRefs (a ref keeps naming the same thing while it is on the page):\n${listing}`,
  };
}

module.exports = { snapshot, readPage, renderPage, scrollSummary, isSparse };
