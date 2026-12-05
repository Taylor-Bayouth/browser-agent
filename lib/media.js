'use strict';

// On-demand file discovery, invisible by construction.
//
// File links are not always obvious in the perception listing. When the model
// needs to find one, get_files scans for it here, using only DevTools DOM reads —
// DOM.querySelectorAll / getAttributes. No JavaScript runs in the page, nothing
// mutates, no events fire: the same out-of-process channel perception uses.
//
// Per-node reads (vs parsing a DOMSnapshot's column tables) are a deliberate
// choice: a few more protocol calls in exchange
// for code that's obvious to read and debug.

// File extensions get_files treats as "downloadable". Images are intentionally
// absent; save_file can still save an image URL when the page exposes one.
const FILE_EXTS = new Set([
  'pdf', 'csv', 'tsv', 'xls', 'xlsx', 'doc', 'docx', 'ppt', 'pptx',
  'zip', 'gz', 'tar', 'rtf', 'txt', 'md', 'json', 'xml', 'epub',
]);

// A file link is one that says so: it carries a `download` attribute, or its
// address ends in a file extension. The page itself is asked for exactly those
// (CSS selectors), so every one of them is found however many ordinary links
// surround it. (The scan used to take the first 400 links of any kind and look
// for files among those: on a long page the files further down were missed.)
const FILE_SELECTORS = [
  'a[download]',
  ...['a[href', 'embed[src', 'object[data', 'iframe[src'].flatMap(open =>
    [...FILE_EXTS].flatMap(ext => [`${open}$=".${ext}" i]`, `${open}*=".${ext}?" i]`, `${open}*=".${ext}#" i]`])),
];

function attrMap(flat) {
  const m = {};
  for (let i = 0; i + 1 < (flat || []).length; i += 2) m[flat[i]] = flat[i + 1];
  return m;
}

function absUrl(raw, base) {
  try { return new URL(raw, base || undefined).href; } catch { return null; }
}

function extOf(url) {
  try {
    const ext = (new URL(url).pathname.split('.').pop() || '').toLowerCase();
    return /^[a-z0-9]{1,5}$/.test(ext) ? ext : null;
  } catch { return null; }
}

function basenameOf(url) {
  try {
    const name = new URL(url).pathname.split('/').filter(Boolean).pop() || '';
    return decodeURIComponent(name) || null;
  } catch { return null; }
}

// One scan setup: register the document and return a scoped querySelectorAll plus
// the page URL (for resolving relative links).
async function begin(client) {
  await client.DOM.enable();
  const { root } = await client.DOM.getDocument({});
  const rootId = root.nodeId;
  const baseUrl = root.documentURL || null;
  const query = async (selector) => {
    try {
      const { nodeIds } = await client.DOM.querySelectorAll({ nodeId: rootId, selector });
      return nodeIds || [];
    } catch { return []; }
  };
  return { baseUrl, query };
}

async function attrsOf(client, nodeId) {
  try { return attrMap((await client.DOM.getAttributes({ nodeId })).attributes); }
  catch { return {}; }
}

async function scanFiles(client) {
  if (!client) return [];
  const { baseUrl, query } = await begin(client);
  const ids = await query(FILE_SELECTORS.join(', '));
  const seen = new Set();
  const out = [];
  for (const nodeId of ids) {
    const a = await attrsOf(client, nodeId);
    // A link with a `download` attribute and no address (a script makes the
    // file when it is clicked) has nothing to pass to save_file. (Its missing
    // address used to be resolved as the text "undefined".)
    const raw = a.href || a.src || a.data;
    if (!raw) continue;
    const url = absUrl(raw, baseUrl);
    if (!url || seen.has(url)) continue;
    // Only what save_file can fetch is worth listing: a web address or an
    // embedded file. A blob: address lives inside the page and cannot be fetched.
    if (!/^(?:https?|data):/i.test(url)) continue;
    const ext = extOf(url);
    const isFile = a.download != null || (ext && FILE_EXTS.has(ext));
    if (!isFile) continue;
    seen.add(url);
    // A `download` attribute with a value is the name the page gives the file.
    out.push({ url, filename: (a.download || '').trim() || basenameOf(url) || 'file', ext: ext || null });
  }
  return out;
}

// ── Verb handlers ─────────────────────────────────────────────────────────────
// Format a scan into one compact, capped block: the answer to get_files. The
// model reads it and passes a chosen URL to save_file. Capped so a large
// downloads page can't flood the answer.

const FILE_LIST_CAP = 20;

// A file's name is the page's to choose (its `download` attribute, or the end
// of its address, where %0A decodes to a line break). It is shown on one line
// and in quotes, as every name from a page is: as it came, a name could start
// a line of its own in the answer, in the controller's voice.
const named = (name) => `"${String(name).replace(/\s+/g, ' ').trim().replace(/"/g, '\\"')}"`;

function formatFiles(files) {
  if (!files.length) return 'No downloadable files found on this page.';
  const shown = files.slice(0, FILE_LIST_CAP).map((f, i) =>
    `  ${i + 1}. ${named(f.filename)}${f.ext ? ` (.${f.ext})` : ''} — ${f.url}`);
  const more = files.length > FILE_LIST_CAP ? `\n  …and ${files.length - FILE_LIST_CAP} more` : '';
  return `Found ${files.length} file(s):\n${shown.join('\n')}${more}\n` +
         `Pass one of these URLs to save_file to save it.`;
}

async function getFiles({ session } = {}) {
  const files = await scanFiles(session?.client);
  return { summary: formatFiles(files), count: files.length };
}

module.exports = { scanFiles, getFiles };
