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

// The ranges that are not the public internet, by what to call them. The range
// arithmetic is Node's own (net.BlockList), which also understands an IPv4
// address written as IPv6 (::ffff:127.0.0.1).
function rangeSet(subnets) {
  const set = new net.BlockList();
  for (const [address, prefix, family] of subnets) set.addSubnet(address, prefix, family);
  return set;
}
const LOCAL_RANGES = [
  ['this computer', rangeSet([['127.0.0.0', 8, 'ipv4'], ['0.0.0.0', 8, 'ipv4'], ['::1', 128, 'ipv6'], ['::', 128, 'ipv6']])],
  ['a private network address', rangeSet([['10.0.0.0', 8, 'ipv4'], ['172.16.0.0', 12, 'ipv4'], ['192.168.0.0', 16, 'ipv4'], ['fc00::', 7, 'ipv6']])],
  ['a link-local address', rangeSet([['169.254.0.0', 16, 'ipv4'], ['fe80::', 10, 'ipv6']])],
  ['a carrier-private address', rangeSet([['100.64.0.0', 10, 'ipv4']])],
];

// Why an IP address is not on the public internet, or null if it is.
function privateIp(ip) {
  const family = net.isIPv4(ip) ? 'ipv4' : net.isIPv6(ip) ? 'ipv6' : null;
  if (!family) return null;
  for (const [why, set] of LOCAL_RANGES) {
    if (set.check(ip, family)) return why;
  }
  return null;
}

// Where the host of `url` leads: { reason, settled }.
//   reason   why it is local or private, as a short phrase; null when it is a
//            public address, or not an http(s) address at all
//   settled  false when the name could not be looked up just now, so nothing is
//            known about it (the browser then reports the failure itself)
// `lookup` is dns.promises.lookup.
async function judgeAddress(url, lookup = dns.promises.lookup) {
  const settled = (reason) => ({ reason, settled: true });
  let parsed;
  try { parsed = new URL(url); } catch { return settled(null); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return settled(null);
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();
  if (!host) return settled(null);
  if (net.isIP(host)) {
    const why = privateIp(host);
    return settled(why ? `${why} (${host})` : null);
  }
  if (host === 'localhost' || host.endsWith('.localhost')) return settled(`this computer (${host})`);
  if (host.endsWith('.local')) return settled(`a computer on the local network (${host})`);
  let addresses;
  try { addresses = await lookup(host, { all: true }); } catch { return { reason: null, settled: false }; }
  for (const entry of Array.isArray(addresses) ? addresses : [addresses]) {
    const why = privateIp(String(entry?.address || ''));
    if (why) return settled(`${why} (${host} is ${entry.address})`);
  }
  return settled(null);
}

// Why the host of `url` is local or private, as a short phrase, or null when it
// is a public address (or not an http(s) address at all, or does not resolve).
async function localAddressReason(url, lookup = dns.promises.lookup) {
  return (await judgeAddress(url, lookup)).reason;
}

// The rule for one controller. `allowLocal: true` lets everything through.
// Each host is looked up once and remembered — once the lookup has given an
// answer. A lookup that fails says nothing about the host, so it is not
// remembered: the host is looked up again the next time it comes up. (A failed
// lookup used to be remembered as "allowed" for as long as the controller lived.)
function createAddressPolicy({ allowLocal = false, lookup } = {}) {
  const known = new Map();
  const reasonFor = async (url) => {
    if (allowLocal) return null;
    let host;
    try { host = new URL(url).host; } catch { return null; }
    if (known.has(host)) return known.get(host);
    const verdict = await judgeAddress(url, lookup);
    if (verdict.settled) known.set(host, verdict.reason);
    return verdict.reason;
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
