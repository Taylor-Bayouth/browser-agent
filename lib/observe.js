'use strict';

// Reading the page for a model: one snapshot ("brief") rendered as a compact
// text listing, taken once the page is worth reading. The waiting itself is
// done elsewhere, on the page's own signals (lib/watch.js): after an action by
// the executor (lib/execute.js), and here only when the session has just moved
// to another tab — one an action opened — which may still be loading.

const { reduce, computeBriefHash } = require('./reduce');
const { cleanUrl } = require('./url');

// One snapshot of the tab the session should be looking at. `readOpts` are
// passed on to the page reader (see performExtract): the controller uses them
// to say which frames may be read.
async function snapshot(session, allowFreshTab = true, readOpts = {}) {
  // Re-pin to the tab where the last action landed first, so a new-tab
  // navigation is what we perceive (not the stale tab the click started on).
  // allowFreshTab lets a brand-new tab with no opener be followed (see
  // chooseTab in lib/connect.js). Every page read passes true (readPage,
  // below), so a tab the person opens by hand while a run works is followed
  // on the next read too: nothing here can tell it from one the page opened
  // with rel=noopener.
  if (session.followActiveTab) {
    let switched = false;
    // Best-effort: a tab-follow failure must not break the read, but swallowing
    // it silently leaves a later wrong-tab snapshot undiagnosable — surface it.
    try { switched = await session.followActiveTab(allowFreshTab); }
    catch (err) { console.error(`[browser-agent] tab-follow failed: ${err?.message || err}`); }
    // A tab just switched to may still be loading (a click that opened a new
    // tab, an OAuth popup): wait until it has loaded and come to rest, as an
    // action's result is waited for. Best-effort: a failed wait still reads.
    if (switched && typeof session.untilLoaded === 'function') {
      try { await session.untilLoaded(); } catch {}
    }
  }
  const brief = await session.extract({ ...readOpts, format: 'lean', inViewportOnly: true });
  brief.briefHash = brief.briefHash ?? computeBriefHash(brief);
  return brief;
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
// `after` is { hash, scrollX, scrollY } of the snapshot an action was just
// taken against. By the time this runs, the executor has waited for the page
// to react to the action and come to rest, so the page is read once.
// `changed` is false when it reads exactly as before and its view has not
// moved: the action had no visible effect, which the model needs to be told.
// With page.waitForChange off nothing was waited for, so nothing is claimed:
// `changed` is true.
async function readPage(session, pageCfg = {}, after = null, readOpts = {}) {
  const brief = await snapshot(session, true, readOpts);
  const waited = pageCfg.waitForChange !== false;
  const changed = !after || after.hash == null || !waited || brief.briefHash !== after.hash || scrolled(brief, after);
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
    addresses: view.addresses,
    text: `${header}\n\nRefs (a ref keeps naming the same thing while it is on the page):\n${listing}`,
  };
}

module.exports = { snapshot, readPage, renderPage };
