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

module.exports = { cleanUrl, shortUrl };
