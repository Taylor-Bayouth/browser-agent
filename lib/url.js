'use strict';

// Prompt-facing URL cleanup. Keep semantically useful query params (e.g. `q`)
// but remove common tracking/search boilerplate and cap long tails.
const NOISY_URL_PARAMS = new Set([
  // Ad-click IDs (one per vendor; per-click, never change page content).
  'dclid', 'fbclid', 'gclid', 'gbraid', 'wbraid', 'igshid', 'mc_cid', 'mc_eid', 'msclkid',
  'yclid', 'twclid', 'ttclid', 'li_fat_id', 'epik', 'rdt_cid', 'sccid', 'irclickid', 'gad_source',
  // Professional-network / job-site link trackers (pure per-link IDs; don't change page content).
  // LinkedIn: trk= on every share/apply link. Job boards: refid/trackingid/sessionredirect.
  'trk', 'refid', 'trackingid', 'sessionredirect',
  // Email/marketing trackers (per-recipient identifiers; don't affect content).
  'mkt_tok', '_hsenc', '_hsmi', '_openstat', 'vero_id', 'oly_anon_id', 'oly_enc_id', 's_cid', 'srsltid',
  // Common Google/Search boilerplate. Keep `q`, `tbm`, `tbs`, and content-bearing
  // params like `hl`/`gl`. `sstk` is a per-request signed token — stripping it
  // also keeps re-issued identical searches from looking novel to revisit detection.
  'ei', 'gs_lcrp', 'gs_lp', 'ie', 'oq', 'sca_esv', 'sclient', 'sourceid', 'sxsrf', 'uact', 'ved',
  'biw', 'bih', 'sstk', 'sa', 'dpr', 'aqs', 'rlz', 'gs_ssp', 'cad', 'usg',
]);

// Drop the tracking and boilerplate parameters from a parsed URL, in place.
function dropNoise(u) {
  for (const key of [...u.searchParams.keys()]) {
    const lower = key.toLowerCase();
    if (lower.startsWith('utm_') || NOISY_URL_PARAMS.has(lower) || u.searchParams.get(key) === '') {
      u.searchParams.delete(key);
    }
  }
}

const maxOf = (opts) => (typeof opts === 'number' ? opts : (opts?.max ?? 500));
const capped = (text, max) => (max > 0 && text.length > max ? `${text.slice(0, Math.max(0, max - 3))}...` : text);

function cleanUrl(url, opts = {}) {
  if (!url) return null;
  let clean;
  try {
    const u = new URL(String(url));
    u.hash = '';
    dropNoise(u);
    clean = u.toString();
  } catch {
    const raw = String(url);
    const hash = raw.indexOf('#');
    clean = hash === -1 ? raw : raw.slice(0, hash);
  }
  return capped(clean, maxOf(opts));
}

// An address as the page listing shows it, next to the address of the page it
// is on (`base`).
//
// A link to the same site as the page — the same scheme, host and port — is
// shown as its path, with its query and its #fragment: "/wiki/Foo",
// "/search?q=fox", "/wiki/Web_browser#History". The page's own address is in
// the listing's header, and the WHATWG URL rules resolve such a path against
// it to the very same link, which is what navigate does with one (see
// lib/browser.js). The fragment is kept because on a path it is often the
// whole difference: a link to a section of the page itself. The same
// parameters are dropped as cleanUrl drops.
//
// Anything else — another site, another scheme, a page whose own address is
// unknown — is shown whole, as cleanUrl shows it.
function shortUrl(url, base, opts = {}) {
  if (!url) return null;
  let u, page;
  try {
    u = new URL(String(url));
    page = new URL(String(base));
  } catch {
    return cleanUrl(url, opts);
  }
  const web = (x) => x.protocol === 'http:' || x.protocol === 'https:';
  if (!web(u) || !web(page) || u.origin !== page.origin) return cleanUrl(url, opts);
  dropNoise(u);
  return capped(`${u.pathname}${u.search}${u.hash}`, maxOf(opts));
}

// The address as the page listing shows it: a link to the same site as its
// path (with its query and #fragment), anything else whole; then every long
// part shortened with …. A query value longer than VALUE_MAX characters keeps
// its first `keep`; a path segment longer than SEGMENT_MAX keeps 2 × keep; a
// long #fragment, or a long parameter with no "=", keeps `keep`. Nothing is
// left out and nothing is guessed about which parts matter (tracking
// parameters included: leaving them out made two different links read the
// same), so a shown form without … IS the address. Each shortened form is
// remembered with the full address behind it (listedUrl in reduce.js), and
// navigate and save_file go to the full address when given it (lib/browser.js).
const VALUE_MAX = 24;
const SEGMENT_MAX = 64;
function plainForm(url, base) {
  let u, page;
  try { u = new URL(String(url)); } catch { return String(url); }
  try { page = new URL(String(base)); } catch { page = null; }
  const web = (x) => x.protocol === 'http:' || x.protocol === 'https:';
  if (page && web(u) && web(page) && u.origin === page.origin) return `${u.pathname}${u.search}${u.hash}`;
  return u.href;
}
function shownUrl(url, base, keep = 12) {
  const short = url ? plainForm(url, base) : null;
  if (!short || keep === Infinity) return short;
  const cut = (part, max, n) => (Array.from(part).length > max ? `${Array.from(part).slice(0, n).join('')}…` : part);
  const hash = short.indexOf('#');
  const body = hash === -1 ? short : short.slice(0, hash);
  const fragment = hash === -1 ? '' : short.slice(hash);
  const q = body.indexOf('?');
  const path = q === -1 ? body : body.slice(0, q);
  const query = q === -1 ? '' : body.slice(q + 1);
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/[^/]*/i.exec(path)?.[0] || '';
  const segments = path.slice(scheme.length).split('/').map(seg => cut(seg, SEGMENT_MAX, keep * 2));
  const params = query ? query.split('&').map(pair => {
    const eq = pair.indexOf('=');
    return eq === -1 ? cut(pair, VALUE_MAX, keep) : `${pair.slice(0, eq)}=${cut(pair.slice(eq + 1), VALUE_MAX, keep)}`;
  }) : [];
  return `${scheme}${segments.join('/')}${params.length ? `?${params.join('&')}` : ''}${cut(fragment, VALUE_MAX, keep)}`;
}

module.exports = { cleanUrl, shortUrl, shownUrl };
