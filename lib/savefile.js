'use strict';

// The `save_file` action: download the real bytes behind a URL and hand them
// back. The URL is either given directly — typically one the model got from
// get_files, or a link it sees in the listing (a path such as /files/q3.pdf is
// resolved against the page) — or comes from the ref of an image ([@t…] image
// line, [@r…] unreadable region, [@v…] image file from get_files), in which
// case the image's own source URL is used. lib/browser.js writes the bytes to
// the output directory.
//
// Download strategy (no page JS):
//   data:        decode the URI directly.
//   loaded:      Page.getResourceContent reads the page's cached bytes — exact
//                original, no CSP/CORS check (the page already loaded it).
//   cold:        Network.loadNetworkResource re-fetches in page context; this IS
//                subject to the page's CSP, so a cold cross-origin URL may fail —
//                the error tells the model to navigate to it first.

const { hiddenSourceUrl } = require('./extract');

// Bound how much a single save_file can pull. The url can come from page content
// the model just read, so an unbounded fetch is a memory/DoS foot-gun; 12 MB
// comfortably covers real images/PDFs.
const MAX_DOWNLOAD_BYTES = 12 * 1024 * 1024;
const mb = (n) => Math.round(n / (1024 * 1024));

// Magic-byte sniff → mime + extension. Reliable regardless of URL/headers.
function sniff(buf) {
  const hex = buf.slice(0, 12).toString('hex');
  if (hex.startsWith('89504e47')) return { mime: 'image/png', ext: 'png' };
  if (hex.startsWith('ffd8ff')) return { mime: 'image/jpeg', ext: 'jpg' };
  if (hex.startsWith('47494638')) return { mime: 'image/gif', ext: 'gif' };
  if (buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP') {
    return { mime: 'image/webp', ext: 'webp' };
  }
  const head = buf.slice(0, 512).toString('utf8');
  if (/^\s*(?:<\?xml[^>]*>\s*)?<svg[\s>]/i.test(head)) return { mime: 'image/svg+xml', ext: 'svg' };
  if (hex.startsWith('25504446')) return { mime: 'application/pdf', ext: 'pdf' };
  // A web page: what a "file" link gives back when it wants a sign-in first.
  if (/^\s*(?:<!doctype html|<html[\s>])/i.test(head)) return { mime: 'text/html', ext: 'html' };
  return { mime: null, ext: null };
}

function extFromUrl(url) {
  try {
    const ext = (new URL(url).pathname.split('.').pop() || '').toLowerCase();
    return /^[a-z0-9]{1,8}$/.test(ext) ? ext : null;
  } catch {
    return null;
  }
}

const sameType = (a, b) => a === b || (new Set(['jpg', 'jpeg']).has(a) && new Set(['jpg', 'jpeg']).has(b));

// Fetch the bytes behind a URL. Returns { buf, contentType } — contentType is
// what the server said the bytes are, when it was asked — or throws saying why
// not: the server's status when it answered with an error, the network error
// when it did not answer.
async function download(client, frameId, url, maxBytes) {
  // Primary: already-loaded bytes from cache — exact original, no CSP check.
  try {
    const { content, base64Encoded } = await client.Page.getResourceContent({ frameId, url });
    if (content != null) return { buf: Buffer.from(content, base64Encoded ? 'base64' : 'utf8'), contentType: null };
  } catch {}
  // Fallback: re-fetch in page context (subject to CSP; works same-origin).
  // includeCredentials:false — a model-supplied url shouldn't ride the user's
  // cookies to an arbitrary endpoint; genuinely same-origin page assets are served
  // by the getResourceContent path above (with the page's own auth).
  let res;
  try {
    await client.Network.enable();
    res = await client.Network.loadNetworkResource({
      frameId, url, options: { disableCache: false, includeCredentials: false },
    });
  } catch {
    return null;
  }
  const resource = res.resource || {};
  if (!resource.success || !resource.stream) {
    const status = resource.httpStatusCode;
    // The server answered, with an error: say which. (This used to be reported
    // as "may not be loaded yet", whatever the status.)
    if (status >= 400) {
      const err = new Error(`the server answered ${status} for ${url}`);
      err.httpStatus = status;
      throw err;
    }
    if (resource.netErrorName) throw new Error(`could not fetch ${url} (${resource.netErrorName})`);
    return null;
  }
  const headers = resource.headers || {};
  const typeHeader = Object.keys(headers).find(k => k.toLowerCase() === 'content-type');
  let buf = Buffer.alloc(0), eof = false;
  try {
    while (!eof) {
      const c = await client.IO.read({ handle: resource.stream });
      buf = Buffer.concat([buf, Buffer.from(c.data, c.base64Encoded ? 'base64' : 'utf8')]);
      eof = c.eof;
      // Stop accumulating once over the cap — the caller rejects on size, so
      // there's no point streaming a huge resource fully into memory first.
      if (maxBytes && buf.length > maxBytes) break;
    }
  } finally {
    await client.IO.close({ handle: resource.stream }).catch(() => {});
  }
  return { buf, contentType: typeHeader ? String(headers[typeHeader]).split(';')[0].trim().toLowerCase() : null };
}

async function downloadResource({ session, client, brief, url, maxBytes = MAX_DOWNLOAD_BYTES } = {}) {
  client = client || session?.client;
  if (!client) throw new Error('downloadResource requires a CDP session');
  if (!url || typeof url !== 'string') throw new Error('downloadResource requires a url');

  let buf, resolvedUrl, contentType = null;
  if (url.startsWith('data:')) {
    const comma = url.indexOf(',');
    if (comma < 0) throw new Error('downloadResource: malformed data: URL');
    const isB64 = /;base64/i.test(url.slice(5, comma));
    const payload = url.slice(comma + 1);
    try {
      buf = isB64
        ? Buffer.from(payload, 'base64')
        : Buffer.from(decodeURIComponent(payload), 'utf8');
    } catch {
      throw new Error('downloadResource: malformed data: URL');
    }
    contentType = url.slice(5, comma).split(';')[0].trim().toLowerCase() || null;
    resolvedUrl = '(data URI)';
  } else {
    let parsed;
    try { parsed = new URL(url, brief?.url || undefined); }
    catch { throw new Error(`downloadResource: invalid url "${url}"`); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      throw new Error(`downloadResource refuses "${parsed.protocol}" — only http(s) and data: URLs are allowed`);
    }
    resolvedUrl = parsed.href;
    const { frameTree } = await client.Page.getFrameTree();
    const got = await download(client, frameTree.frame.id, resolvedUrl, maxBytes);
    if (got) ({ buf, contentType } = got);
  }
  if (!buf || !buf.length) throw new Error(`downloadResource: could not download ${resolvedUrl}`);
  if (buf.length > maxBytes) throw new Error(`downloadResource: ${resolvedUrl} exceeds the ${mb(maxBytes)}MB limit`);

  // What the bytes ARE: their own signature first, then what the server said,
  // then — only when neither says — what the address's ending suggests.
  const sniffed = sniff(buf);
  const urlExt = url.startsWith('data:') ? null : extFromUrl(resolvedUrl);
  const mimeType = sniffed.mime || contentType || null;
  let ext = sniffed.ext || (mimeType === 'text/html' ? 'html' : null) || urlExt;

  // The address promised one kind of file and a web page came back: a sign-in
  // page, an error page, a "click here to download" page. It is saved as what
  // it is, and the model is told — it used to be reported as the promised file.
  let note = null;
  if (mimeType === 'text/html' && urlExt && !['html', 'htm', 'xhtml', 'php', 'asp', 'aspx', 'jsp'].includes(urlExt)) {
    note = `the address returned a web page, not a .${urlExt} file — it may need signing in, or lead to the file from a page`;
  }

  let filename = url.startsWith('data:') ? 'file' : (decodeName(new URL(resolvedUrl).pathname.split('/').pop()) || 'file');
  const named = /\.(\w+)$/.exec(filename);
  if (!named && ext) filename = `${filename}.${ext}`;
  // A name whose ending contradicts the bytes gets the true ending.
  else if (named && sniffed.ext && !sameType(named[1].toLowerCase(), sniffed.ext)) filename = `${filename.slice(0, named.index)}.${sniffed.ext}`;
  // So does a web page that came back for another kind of file, when only the
  // server's answer says it is one (the note above): q3.pdf is saved as q3.html.
  else if (named && note) filename = `${filename.slice(0, named.index)}.html`;
  return { bytes: buf, filename, mimeType, ext, sourceUrl: resolvedUrl, note };
}

function decodeName(name) {
  try { return decodeURIComponent(name || ''); } catch { return name || ''; }
}

// The source URL behind an image ref: an image file from get_files (@v) carries
// its URL; an image listed by its description (@t) and an unreadable region
// (@r) may carry a hidden one (an <img> src or a CSS background). Returns null
// when the node has no downloadable source.
function sourceUrlForRef(brief, ref) {
  if (!ref || !brief) return null;
  const node = [...(brief.visualImages || []), ...(brief.text || []), ...(brief.regions || [])].find(n => n.ref === ref);
  if (!node) return null;
  return hiddenSourceUrl(node) || node.url || null;
}

async function saveFile({ session, brief, url, ref, addresses } = {}) {
  if (!session?.client) throw new Error('save_file requires a CDP session');
  const hasUrl = typeof url === 'string' && url.trim() !== '';
  if (!hasUrl && !ref) throw new Error('save_file requires a url (use get_files or a visible link to find one) or the ref of an image line');
  let target = hasUrl ? url.trim() : null;
  if (!target) {
    target = sourceUrlForRef(brief, ref);
    if (!target) throw new Error(`save_file: ${ref} has no downloadable source; use take_screenshot ${ref} to capture it instead`);
  }

  // The address may come from the page the model just read; local and private
  // ones are refused unless allowed (see lib/address.js). An address relative to
  // the page is resolved first, so it is judged as what will be fetched.
  if (addresses && !target.startsWith('data:')) {
    let absolute = target;
    try { absolute = new URL(target, brief?.url || undefined).href; } catch {}
    await addresses.assertAllowed(absolute, 'download');
  }

  let downloaded;
  try {
    downloaded = await downloadResource({ session, brief, url: target, maxBytes: MAX_DOWNLOAD_BYTES });
  } catch (err) {
    const message = err?.message || String(err);
    if (/could not download/.test(message)) {
      throw new Error(`save_file: could not download ${target} — it may not be loaded yet, or the page's CSP blocked the fetch. Navigate to it first, then save_file.`);
    }
    if (err?.httpStatus) throw new Error(`save_file: ${message}${err.httpStatus === 401 || err.httpStatus === 403 ? ' — it may need signing in' : ''}`);
    throw new Error(message.replace(/^downloadResource/, 'save_file'));
  }
  const { bytes, filename, mimeType, ext, sourceUrl, note } = downloaded;
  return { bytes, filename, mimeType, ext, sourceUrl, size: bytes.length, ...(note ? { note } : {}) };
}

module.exports = { saveFile, downloadResource, sourceUrlForRef, sniff, MAX_DOWNLOAD_BYTES };
