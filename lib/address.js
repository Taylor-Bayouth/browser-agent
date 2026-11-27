'use strict';

// Which addresses the browser may be sent to.
//
// A page the model reads can ask it to open or download "http://localhost:…" or
// "http://192.168.1.1/". Those are not on the web: they are services on this
// computer and its network — a router's admin page, a local model server, the
// browser's own debugging port. So by default the tools that take an address
// (navigate, save_file) refuse local and private ones, and a page that is
// reached some other way (a link, a redirect) is not shown to the model.
// `page.allowLocalAddresses: true` switches this off, for work on local sites.
//
// "Local" is decided from the address the name actually resolves to, not from
// how it is spelled: a public-looking name can point at 127.0.0.1.

const dns = require('dns');
const net = require('net');

function ipv4Parts(ip) {
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
}

// Why an IPv4 address is not on the public internet, or null if it is.
function privateIPv4(ip) {
  const p = ipv4Parts(ip);
  if (!p) return null;
  const [a, b] = p;
  if (a === 127) return 'this computer';
  if (a === 0) return 'this computer';
  if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'a private network address';
  if (a === 169 && b === 254) return 'a link-local address';
  if (a === 100 && b >= 64 && b <= 127) return 'a carrier-private address';
  return null;
}

function privateIPv6(ip) {
  const lower = ip.toLowerCase();
  if (lower === '::1' || lower === '::') return 'this computer';
  // An IPv4 address written as IPv6 (::ffff:127.0.0.1).
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (mapped) return privateIPv4(mapped[1]);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16), lo = parseInt(mappedHex[2], 16);
    return privateIPv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  if (/^f[cd]/.test(lower)) return 'a private network address';      // fc00::/7
  if (/^fe[89ab]/.test(lower)) return 'a link-local address';        // fe80::/10
  return null;
}

function privateIp(ip) {
  return net.isIPv4(ip) ? privateIPv4(ip) : net.isIPv6(ip) ? privateIPv6(ip) : null;
}

// Why the host of `url` is local or private, as a short phrase, or null when it
// is a public address (or not an http(s) address at all, or does not resolve —
// the browser then reports that itself). `lookup` is dns.promises.lookup.
async function localAddressReason(url, lookup = dns.promises.lookup) {
  let parsed;
  try { parsed = new URL(url); } catch { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host) return null;
  if (net.isIP(host)) {
    const why = privateIp(host);
    return why ? `${why} (${host})` : null;
  }
  if (host === 'localhost' || host.endsWith('.localhost')) return `this computer (${host})`;
  if (host.endsWith('.local')) return `a computer on the local network (${host})`;
  let addresses;
  try { addresses = await lookup(host, { all: true }); } catch { return null; }
  for (const entry of Array.isArray(addresses) ? addresses : [addresses]) {
    const why = privateIp(String(entry?.address || ''));
    if (why) return `${why} (${host} is ${entry.address})`;
  }
  return null;
}

// The rule for one controller. `allowLocal: true` lets everything through.
// Each host is looked up once and remembered.
function createAddressPolicy({ allowLocal = false, lookup } = {}) {
  const known = new Map();
  const reasonFor = async (url) => {
    if (allowLocal) return null;
    let host;
    try { host = new URL(url).host; } catch { return null; }
    if (!known.has(host)) known.set(host, await localAddressReason(url, lookup));
    return known.get(host);
  };
  return {
    allowLocal,
    // null when the address may be used, otherwise why it is local.
    reasonFor,
    // Throws (an ordinary error the model is told about) when it may not be used.
    async assertAllowed(url, doing = 'open') {
      const why = await reasonFor(url);
      if (!why) return;
      throw new Error(
        `refusing to ${doing} ${url}: it is ${why}, not a site on the web. ` +
        'Local and private addresses are off unless page.allowLocalAddresses is set to true in the settings'
      );
    },
  };
}

module.exports = { createAddressPolicy, localAddressReason, privateIp };
