'use strict';

// Page commands that are not mouse or keyboard input: loading a URL, history
// back, and the geometry used to aim a click. They go over the session's CDP
// client. Everything that IS mouse or keyboard input lives in ./os.js and goes
// through the browser-input driver.

// Loading a URL and going back do not wait here for the page to load: the
// executor watches every action's effect on the page and waits until it has
// loaded and come to rest, on Chrome's own signals (lib/watch.js, started
// before the action, so a load is seen from its first moment).

// Navigate the current tab to a URL via CDP. A bare host like "example.com" gets
// an https:// scheme prepended so the model doesn't have to remember it.
//
// Only http/https are allowed. The navigate target can originate from page text
// the model just read (prompt injection: a hostile page says "go to ..."), so we
// must not let it steer the browser into local files or privileged pages —
// file:// (read the user's disk), chrome://, about:, view-source:, data:, etc.
const ALLOWED_SCHEMES = new Set(['http:', 'https:']);
function normalizeUrl(url) {
  let u = String(url || '').trim();
  if (!u) throw new Error('navigate requires a url');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) u = 'https://' + u;
  let parsed;
  try { parsed = new URL(u); } catch { throw new Error(`invalid url: ${url}`); }
  if (!ALLOWED_SCHEMES.has(parsed.protocol)) {
    throw new Error(`refusing to navigate to "${parsed.protocol}" — only http/https are allowed`);
  }
  return parsed.href;
}

// Page.navigate answers once the navigation has started or failed; the load
// itself is waited for by the executor (see above).
async function navigate({ session, url }) {
  const u = normalizeUrl(url);
  const client = session.client;
  await client.Page.enable();
  const result = await client.Page.navigate({ url: u });
  // Page.navigate reports a load that failed (no such host, refused, no network)
  // in its reply, not as an error — and Chrome then shows its own error page.
  // That is not "loaded": tell the model what happened.
  if (result?.errorText) {
    // net::ERR_ABORTED is not a failure to reach the address: the load was
    // called off, which is what happens when the address is a download.
    if (result.errorText === 'net::ERR_ABORTED') {
      throw new Error(`${u} did not open as a page (the load was called off — it may be a download; use save_file for files)`);
    }
    throw new Error(`could not load ${u}: ${result.errorText}`);
  }
}

// Go back one entry in the tab's session history (the browser Back button). Used
// to return to a previous page. The executor waits for it like any load; a page
// brought back from the back-forward cache counts as loaded at once (it fires
// no new load event).
//
// When there's no history in this tab but other page tabs are open, we close
// the tab instead of throwing. followActiveTab then re-pins the session to the
// opener (or the newest remaining tab) on the next extract — this is the natural
// recovery when a new tab was opened for a detail page and the model wants to
// go back to the listing.
//
// Throws (non-fatal) only when there's nowhere to go: no history and no other
// tabs, so the model is told and picks something else.
async function back({ session }) {
  const client = session.client;
  await client.Page.enable();
  const { currentIndex, entries } = await client.Page.getNavigationHistory();
  if (!Array.isArray(entries) || currentIndex <= 0) {
    const targetId = session._target?.id;
    if (targetId) {
      try {
        const { targetInfos } = await client.Target.getTargets();
        const others = (targetInfos || []).filter(t => t.type === 'page' && t.targetId !== targetId);
        if (others.length > 0) {
          await client.Target.closeTarget({ targetId });
          if (typeof session.followActiveTab === 'function') await session.followActiveTab(false);
          return;
        }
      } catch {}
    }
    throw new Error("cannot go back — no previous page in this tab's history");
  }
  await client.Page.navigateToHistoryEntry({ entryId: entries[currentIndex - 1].id });
}

// Roles whose value is free-text the user edits — the only nodes where a
// "clear before type" (select-all) is meaningful and safe. Gating clear on
// these prevents a stray clear:true on a button from issuing a page-wide
// Cmd/Ctrl+A. `combobox` is included: an editable combobox (autocomplete) holds
// a text value. What a page does with Select All is its own business, though —
// some fields keep it for themselves and move the keyboard away — so `type`
// checks where the keyboard is afterwards ("Where the keyboard is", os.js).
const TEXT_INPUT_ROLES = new Set(['textbox', 'searchbox', 'combobox', 'spinbutton']);
function isTextInput(node) {
  if (!node) return false;
  if (TEXT_INPUT_ROLES.has(node.role)) return true;
  // A node carrying a string `value` is a filled field even if its role is a
  // custom/non-semantic one (some sites label inputs only via aria).
  return typeof node.value === 'string';
}

// ─── Click targeting ──────────────────────────────────────────────────────────

// A bbox center is the wrong aim point for two real shapes: a large container
// whose center sits over a non-interactive child, and a multi-line inline link
// whose center falls in the gap between its line boxes. DOM.getContentQuads
// returns the element's actual hit polygon(s) — one rect per line box — so we
// can aim inside the real, visible geometry. Coordinates come back relative to
// the visible page (scroll already applied), which is what the os executor's
// pageToScreen converts into screen coordinates. (DOM.getNodeForLocation wants
// document coordinates instead; see probePoint.)
function quadToRect(q) {
  const xs = [q[0], q[2], q[4], q[6]];
  const ys = [q[1], q[3], q[5], q[7]];
  const x = Math.min(...xs), y = Math.min(...ys);
  return { x, y, width: Math.max(...xs) - x, height: Math.max(...ys) - y };
}

function intersectRect(r, vw, vh) {
  const x1 = Math.max(0, r.x), y1 = Math.max(0, r.y);
  const x2 = Math.min(r.x + r.width, vw), y2 = Math.min(r.y + r.height, vh);
  return { x: x1, y: y1, width: Math.max(0, x2 - x1), height: Math.max(0, y2 - y1) };
}

// All content quads clamped to the viewport, largest visible area first (zero-area
// rects dropped) — one rect per line box. We keep the whole list, not just the
// best one, so the occlusion probe below can spread candidate aim points across
// every line box. Empty when no part of the element is inside the viewport:
// there is then nowhere on the visible page to aim, and the caller must say so
// rather than aim outside it (a point outside the page is the browser's own
// toolbar, another window, or the Dock).
function visibleQuadRects(quads, vw, vh) {
  if (!Array.isArray(quads) || !Number.isFinite(vw) || !Number.isFinite(vh)) return [];
  const rects = [];
  for (const q of quads) {
    if (!Array.isArray(q) || q.length < 8) continue;
    const rect = intersectRect(quadToRect(q), vw, vh);
    if (rect.width * rect.height > 0) rects.push(rect);
  }
  rects.sort((a, b) => (b.width * b.height) - (a.width * a.height));
  return rects;
}

// The single largest visible quad-rect. Aim-point selection lives in
// candidatePoints + the occlusion probe, not here.
function bestQuadRect(quads, vw, vh) {
  return visibleQuadRects(quads, vw, vh)[0] || null;
}

// Candidate aim points for the visible quad-rects, best (largest) first:
//   - the center of each rect — handles a multi-line link by aiming at a real
//     line box instead of the empty gap between its lines;
//   - plus a quincunx (4 inset corners) of the LARGEST rect — so a target whose
//     center is painted over by an overlapping sibling (a "stretched-link" card,
//     a heading drawn across a full-card link) is still reachable at a corner the
//     sibling doesn't cover.
// Corners are inset 25% so a point never lands on a 1px border shared with a
// neighbor. Capped so a pathological element can't blow the hit-test budget.
const MAX_CLICK_CANDIDATES = 8;
// Each point carries the rect it was taken from, so a caller that nudges the
// aim (humanized jitter) can keep it inside that rect.
function candidatePoints(rects) {
  const pts = [];
  const push = (x, y, rect) => { if (pts.length < MAX_CLICK_CANDIDATES) pts.push({ x, y, rect }); };
  if (!rects.length) return pts;
  const big = rects[0];
  push(big.x + big.width / 2, big.y + big.height / 2, big);     // best-quad center
  const ix = big.width * 0.25, iy = big.height * 0.25;
  push(big.x + ix, big.y + iy, big);                             // quincunx corners
  push(big.x + big.width - ix, big.y + iy, big);
  push(big.x + ix, big.y + big.height - iy, big);
  push(big.x + big.width - ix, big.y + big.height - iy, big);
  for (let i = 1; i < rects.length; i++) {                       // remaining line boxes
    push(rects[i].x + rects[i].width / 2, rects[i].y + rects[i].height / 2, rects[i]);
  }
  return pts;
}

// Resolve a ref to a viewport-relative aim point that is BOTH inside the element's
// real geometry AND actually clickable (top-most) there. Returns
// { x, y, rect, width, height, scrollX, scrollY, backendNodeId, source }, all in
// CSS pixels relative to the top-left of the visible page; `rect` is the visible
// rectangle the point lies in.
//
// Everything is read from the LIVE page at click time, never from the snapshot:
// DOM.getContentQuads for geometry, then several candidate points (see
// candidatePoints) probed with DOM.getNodeForLocation, returning the first that
// resolves to the target. A target whose CENTER is occluded by an overlapping
// sibling is still clickable at another point; only when EVERY candidate is
// covered is it reported "covered".
//
// It throws (non-fatal — the model is told and can react) when:
//   - the element no longer exists, or is not rendered: the page changed after
//     it was read. The snapshot's coordinates are NOT used instead: on a page
//     that has changed they belong to some other element, or to no page at all;
//   - no part of it is on the visible page even after scrolling it into view;
//   - an overlay covers every candidate point.
// Fail-open is limited to the occlusion probe: if the hit-test itself cannot
// decide, the best-quad center is used unverified.
// `scrollBarPts`: how thick the Mac draws an overlaid scroll bar, in screen
// points (the driver's "scroller" op; 0 when scroll bars sit beside the page
// instead of over it). While the page scrolls along an axis, that bar appears
// over the page's edge — the bottom one for scrolling sideways, the right one
// for scrolling up and down — and takes the clicks there: measured, right after
// a scroll a click 16 px from the bottom edge went to the bar, one 18 px up to
// the button (the Mac's bar is 17 points). So that band of the edge is not
// aimed at; what is visible only inside it is not clickable.
async function clickablePoint({ session, brief, ref, scrollBarPts = 0 }) {
  const client = session.client;
  const backendNodeId = brief.lookup?.[ref];
  if (typeof backendNodeId !== 'number') {
    throw new Error(`${ref} cannot be located on the page: read the page again and use a ref from the new listing`);
  }

  await client.DOM.enable();
  await client.DOM.getDocument();
  // Best-effort: what decides is whether the quads end up on the visible page.
  try { await client.DOM.scrollIntoViewIfNeeded({ backendNodeId }); } catch {}

  // Read scroll/viewport AFTER any scroll so they line up with the quads, which
  // are post-scroll and relative to the visible page.
  const m = await client.Page.getLayoutMetrics();
  const lv = m.cssLayoutViewport || m.layoutViewport || {};
  const vv = m.cssVisualViewport || m.visualViewport || {};
  const vw = vv.clientWidth ?? lv.clientWidth;
  const vh = vv.clientHeight ?? lv.clientHeight;
  const scrollX = vv.pageX ?? lv.pageX ?? 0;
  const scrollY = vv.pageY ?? lv.pageY ?? 0;
  if (!(vw > 0) || !(vh > 0)) throw new Error('could not measure the visible page (the browser reported no viewport size)');

  let quads;
  try {
    ({ quads } = await client.DOM.getContentQuads({ backendNodeId }));
  } catch (err) {
    throw new Error(
      `${ref} is no longer on the page, or is not shown — the page changed after it was read. ` +
      'Read the page again and use a ref from the new listing'
    );
  }

  // The band along the edges where an overlaid scroll bar appears, in CSS px.
  const zoom = (vv.zoom > 0 ? vv.zoom : 1) * (vv.scale > 0 ? vv.scale : 1);
  const bar = scrollBarPts > 0 ? scrollBarPts / zoom : 0;
  const content = m.cssContentSize || m.contentSize || {};
  const usableWidth = vw - (bar && content.height > vh ? bar : 0);
  const usableHeight = vh - (bar && content.width > vw ? bar : 0);
  const rects = visibleQuadRects(quads, usableWidth, usableHeight);
  if (!rects.length) {
    throw new Error(
      `${ref} is not on the visible part of the page and could not be scrolled into view ` +
      '(it may be hidden, collapsed, or inside a closed section, or only a sliver of it shows at the edge). Read the page again'
    );
  }

  const aim = await pickHittablePoint({ client, backendNodeId, ref, rects, scrollX, scrollY });
  return {
    x: aim.x, y: aim.y,
    rect: aim.rect,
    width: aim.rect.width, height: aim.rect.height,
    scrollX, scrollY, backendNodeId, source: 'quad',
  };
}

// Probe one point: is the node painted at (x,y) the target, inside its subtree, or
// an ancestor of it (the target is a styled child of the painted node)? Returns
// { verdict, hitId } where verdict is true (clickable here), false (covered here),
// or null (the hit-test couldn't decide — off-surface, OOPIF, describeNode threw).
//
// (x, y) is a point on the visible page; `scroll` is how far the page is
// scrolled. DOM.getNodeForLocation takes DOCUMENT coordinates — the point as if
// the page were not scrolled — so the two are added. (Measured: on a page
// scrolled 1,400 px it finds nothing at a button's on-screen position and finds
// the button at that position plus the scroll offset.)
async function probePoint(client, targetId, x, y, scroll = { x: 0, y: 0 }) {
  let hit;
  try {
    hit = await client.DOM.getNodeForLocation({
      x: Math.round(x + scroll.x), y: Math.round(y + scroll.y), includeUserAgentShadowDOM: false,
    });
  } catch { return { verdict: null, hitId: null }; }
  const hitId = hit?.backendNodeId;
  if (typeof hitId !== 'number') return { verdict: null, hitId: null };
  if (hitId === targetId) return { verdict: true, hitId };
  try {
    if (await subtreeContains(client, targetId, hitId)) return { verdict: true, hitId };  // hit is inside target
    if (await subtreeContains(client, hitId, targetId)) return { verdict: true, hitId };  // target is inside hit
  } catch { return { verdict: null, hitId }; }
  return { verdict: false, hitId };
}

// Pick the first candidate point that actually hit-tests to the target. Fails
// OPEN — returns the best-quad center unverified — when the hit-test machinery is
// absent (test double) or never returns a verdict (every probe off-surface).
// Throws a non-fatal "covered" error only when the machinery works yet NO point
// resolves to the target: a genuine overlay that has to be dismissed. The common
// case (center is clickable) costs a single getNodeForLocation round-trip.
async function pickHittablePoint({ client, backendNodeId, ref, rects, scrollX = 0, scrollY = 0 }) {
  const points = candidatePoints(rects);
  const center = points[0];
  const d = await diagnoseClickTarget({ client, backendNodeId, rects, scrollX, scrollY });
  if (d.status === 'clear' || d.status === 'partial') return d.point;
  if (d.status !== 'covered') return center;   // machinery never decided → fail open

  throw new Error(
    `click target ${ref} is covered at (${Math.round(center.x)},${Math.round(center.y)}) by ${d.coveredBy || 'another element'} — ` +
    `dismiss or scroll past the overlay, then retry`
  );
}

// Non-throwing variant used by the debug overlay. Same candidate order and
// hit-test semantics as pickHittablePoint, but returns the diagnosis instead of
// choosing/failing the action.
async function diagnoseClickTarget({ client, backendNodeId, rects, scrollX = 0, scrollY = 0 }) {
  const points = candidatePoints(rects);
  const center = points[0] || null;
  if (!center) return { status: 'unknown', detail: 'no visible click candidates', point: null };
  if (typeof client.DOM?.getNodeForLocation !== 'function') {
    return { status: 'unknown', detail: 'hit-test unavailable', point: center };
  }

  let sawVerdict = false, coveredById = null;
  for (let i = 0; i < points.length; i++) {
    const p = points[i];
    const { verdict, hitId } = await probePoint(client, backendNodeId, p.x, p.y, { x: scrollX, y: scrollY });
    if (verdict === true) {
      return {
        status: i === 0 ? 'clear' : 'partial',
        detail: i === 0 ? 'center hits target' : 'center covered; alternate point hits target',
        point: p,
      };
    }
    if (verdict === false) {
      sawVerdict = true;
      if (coveredById == null) coveredById = hitId;
    }
  }

  if (!sawVerdict) {
    return { status: 'unknown', detail: 'hit-test returned no usable verdict', point: center };
  }

  const coveredBy = coveredById != null ? await describeNodeForError(client, coveredById) : 'another element';
  return { status: 'covered', detail: `covered by ${coveredBy}`, point: center, coveredBy };
}

// ─── Hit-test verification ──────────────────────────────────────────────────────

// Walk the (pierced) subtree of `rootBackendId` looking for `needleBackendId`.
// Pure CDP — no page JS — so it preserves the no-footprint perception contract.
//
// `pseudoElements` MUST be traversed: getNodeForLocation can paint a node's own
// ::before/::after over its click point (some sites draw a decorative ::after
// across the whole control). Without this branch that pseudo
// reads as a foreign occluder and clickablePoint throws a bogus "covered" — even
// though a real click sails through to the element. Rooting the walk at the
// target keeps this tight: only the target's OWN decoration is absolved; a
// genuine overlay's pseudo lives outside this subtree and still reports covered.
async function subtreeContains(client, rootBackendId, needleBackendId) {
  // Content the page slots into the subtree counts as inside it too: a link in
  // a component's shadow root that holds only a <slot> draws, and is clicked
  // through, the <img> the page put into that slot (a poster tile). The slotted
  // node is not the link's child in the DOM, so describeNode lists it only as
  // one of the slot's distributedNodes, by id; each is described in turn.
  // Bounded, so a page of nested slots cannot keep this going.
  const pending = [rootBackendId];
  const asked = new Set();
  while (pending.length && asked.size < 12) {
    const id = pending.shift();
    if (asked.has(id)) continue;
    asked.add(id);
    const { node } = await client.DOM.describeNode({ backendNodeId: id, depth: -1, pierce: true });
    let found = false;
    (function walk(n) {
      if (!n || found) return;
      if (n.backendNodeId === needleBackendId) { found = true; return; }
      for (const k of n.children || []) walk(k);
      if (n.contentDocument) walk(n.contentDocument);
      for (const sr of n.shadowRoots || []) walk(sr);
      for (const pe of n.pseudoElements || []) walk(pe);
      for (const slotted of n.distributedNodes || []) {
        if (slotted.backendNodeId === needleBackendId) { found = true; return; }
        if (typeof slotted.backendNodeId === 'number') pending.push(slotted.backendNodeId);
      }
    })(node);
    if (found) return true;
  }
  return false;
}

// Build a short, human-readable label for the node intercepting a click, for
// the error the agent sees ("...covered by <div id=cookie-wall>").
async function describeNodeForError(client, backendNodeId) {
  try {
    const { node } = await client.DOM.describeNode({ backendNodeId });
    const tag = String(node.localName || node.nodeName || 'element').toLowerCase();
    const attrs = node.attributes || [];
    const get = (name) => {
      for (let i = 0; i + 1 < attrs.length; i += 2) if (attrs[i] === name) return attrs[i + 1];
      return null;
    };
    const id = get('id'), aria = get('aria-label'), cls = get('class');
    let s = `<${tag}`;
    if (id) s += ` id="${id}"`;
    else if (aria) s += ` aria-label="${aria}"`;
    else if (cls) s += ` class="${String(cls).split(/\s+/).slice(0, 2).join(' ')}"`;
    return s + '>';
  } catch {
    return 'another element';
  }
}

module.exports = {
  navigate, back, normalizeUrl,
  clickablePoint, diagnoseClickTarget, isTextInput,
  // exported for testing
  bestQuadRect, visibleQuadRects, candidatePoints, quadToRect, intersectRect,
};
