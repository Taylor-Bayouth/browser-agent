'use strict';

// Email addresses: what is one, however it is written, and which of them a run has seen.
//
// A model that is to find somebody's address, and does not, can work one out from a name and a domain. It looks as
// good as any other, and the mail to it bounces. So its word is not taken for an address: the runner keeps those
// that came up on the pages, and what a run saves has to be among them.

const { oneLine } = require('./words');

const IN_NAME = "\\p{L}\\p{N}._%+'-";
const HOST = '(?:[\\p{L}\\p{N}-]{1,63}\\.)+\\p{L}{2,24}';
const ADDRESS = new RegExp(`(?:mailto:)?([${IN_NAME}]{1,64})@(${HOST})`, 'giu');

// However people write one that programs are not to find, as an address: jane [at] hart (dot) example, jane at hart
// dot example, jane AT hart.example. ("More info at hart.example" is none: before a real dot, "at" has to be in capitals.)
const inBrackets = (words) => new RegExp(` ?[[({<] ?(?:${words}) ?[\\])}>] ?`, 'giu');
const [AT, DOT] = [inBrackets('at|ät|a|@|arroba'), inBrackets('dot|\\.|punkt|punto|point|ponto')];
const IN_WORDS = new RegExp(`([${IN_NAME}]{1,64}) at ([\\p{L}\\p{N}-]{1,63}(?: dot [\\p{L}\\p{N}-]{1,63})+)`, 'giu');
const IN_CAPITALS = new RegExp(`([${IN_NAME}]{1,64}) AT (?=${HOST})`, 'gu');
// (Single spaces first, and a length to all else: a page can hold a text that is made to take for ever.)
const spelledOut = (text) => String(text ?? '')
  .replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '').replace(/\u2019/g, "'").replace(/[^\S\n]+/g, ' ')   // (what nobody sees, such as where a line may break)
  .replace(/%([2-7][0-9a-f])/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
  .replace(AT, '@').replace(DOT, '.').replace(IN_WORDS, (_, name, host) => `${name}@${host.replace(/ dot /gi, '.')}`)
  .replace(IN_CAPITALS, (written, name) => (/\p{Ll}/u.test(name) ? `${name}@` : written)).replace(/ ?@ /g, '@');   // (and not where all of it is in capitals)

const addressOf = (name, host) => `${name.replace(/\u2019/g, "'").replace(/^[^\p{L}\p{N}_]+/u, '')}@${host}`.toLowerCase();
// The addresses in a text, each once. In a field for addresses (`isForEmail`) whatever is written as one of those ways is one.
const addressesIn = (text, field) => [...new Set([...(isForEmail(field) ? spelledOut(text) : String(text ?? '')).matchAll(ADDRESS)].map(([, name, host]) => addressOf(name, host)))].filter(address => !address.startsWith('@'));
// Whether a field is for email addresses, by its name: Email, E-mail address, work_email, Email 2. ("Intro email" can be one that is to be written.)
const WHOSE = 'work|business|company|contact|office|personal|professional|direct|main|primary|secondary|general|public|press|booking|agent|manager|owner|founder|other';
const FOR_EMAIL = new RegExp(`^(?:(?:${WHOSE}) )?e ?mails?(?: ?address(?:es)?)?(?: ?\\d{1,2})?$`, 'i');
const isForEmail = (field) => FOR_EMAIL.test(oneLine(String(field ?? '').replace(/[_-]+/g, ' ')));

// Those that a page shows. An address can stand there in several pieces that follow each other, such as where a search
// puts what was looked for in bold: info@, hart, .example. Each way to put such pieces together gives one, and that some of these
// are no addresses does no harm: nobody asks for them.
const BEFORE = new RegExp(`(?:[${IN_NAME}]*\\n){0,4}[${IN_NAME}]*$`, 'u');
const AFTER = /^[\p{L}\p{N}.-]*(?:\n[\p{L}\p{N}.-]*){0,5}/u;
const WHOLE = new RegExp(`^${HOST}`, 'u');
function addressesOn(shown) {
  const lines = String(shown ?? '').replace(/\[@\w+\]/g, '');
  const pieces = [...lines.matchAll(/"((?:\\"|[^"\n])*)"/g)].map(([, piece]) => piece).join('\n');
  const found = new Set();
  for (const text of [lines, pieces].map(spelledOut)) {
    for (let at = text.indexOf('@'); at >= 0; at = text.indexOf('@', at + 1)) {
      const names = BEFORE.exec(text.slice(Math.max(0, at - 200), at))[0].split('\n');
      const hosts = AFTER.exec(text.slice(at + 1, at + 300))[0].split('\n');
      const whole = hosts.map((_, i) => WHOLE.exec(hosts.slice(0, i + 1).join(''))?.[0]).filter(Boolean);
      for (const host of whole) names.forEach((_, i) => found.add(addressOf(names.slice(i).join(''), host)));
    }
  }
  return found;
}

// A text without the addresses in it that are not `known`, and those: { text, out }. What else it says stays. A field for
// addresses holds them as they are written to: jane [at] hart [dot] example is jane@hart.example there, and nothing when none is left.
function onlyKnown(text, field, known) {
  const out = [];
  const isOne = isForEmail(field) && addressesIn(text, field).length > 0;
  const left = (isOne ? spelledOut(text) : text).replace(ADDRESS, (written, name, host) => {
    const address = addressOf(name, host);
    if (known(address)) return isOne ? written.replace(/^mailto:/i, '') : written;
    out.push(address);
    return '';
  });
  if (!out.length) return { text: left, out };
  const rest = left.replace(/[[({<]\s*[\])}>]/g, '').replace(/[,;|/]\s*(?=[,;|/]|$)/g, '').replace(/ {2,}/g, ' ').replace(/^[\s,;:|/-]+|[\s,;:|/-]+$/g, '');
  return { text: isOne && !addressesIn(rest).length ? '' : rest, out };
}

// The addresses that a run has come across:
//   given(text)       what the user gave it, in the goal, in a row, or in words
//   shown(text, url)  what a page showed, or a file from there
//   typed(text, url)  what the run is to put into the page at `url` itself. That it comes up on that site then says
//                     nothing, nor on a page that has it in its address: a search repeats what was looked for
//   loaded(url)       an address that the run loads itself, which can have one in it as well
//   has(address)      whether it was given, or came up
//   isOwn(address)    whether the run has typed it, and it came up nowhere else
//   where(texts)      the page that showed the first address in these texts that one did: a page of its own site, or else the last
function createSeen() {
  const seen = new Map();  // address → the page, or '' when the user gave it
  const own = new Map();   // address → the sites that had it from the run
  const siteOf = (url) => { try { return new URL(url).host; } catch { return ''; } };
  const inUrl = (url) => addressesOn(String(url ?? '').replace(/\+/g, ' '));   // (a + there is a space)
  const isEcho = (address, url) => own.has(address) && (own.get(address).has(siteOf(url)) || inUrl(url).has(address));
  const isAtHome = (address, url) => siteOf(url).endsWith(address.slice(address.indexOf('@') + 1));
  const put = (addresses, url) => { for (const address of addresses) if (!seen.has(address)) own.set(address, (own.get(address) ?? new Set()).add(siteOf(url))); };
  return {
    given: (text) => { for (const address of addressesOn(text)) if (!seen.has(address)) seen.set(address, ''); },
    shown: (text, url = '') => { for (const address of addressesOn(text)) if (!isEcho(address, url) && !isAtHome(address, seen.get(address))) seen.set(address, url); },
    typed: (text, url) => put(addressesOn(text), url),
    loaded: (url) => put(inUrl(url), url),
    has: (address) => seen.has(address),
    isOwn: (address) => own.has(address) && !seen.has(address),
    where: (texts) => texts.flatMap(text => addressesIn(text)).map(address => seen.get(address)).find(Boolean) ?? null,
  };
}

module.exports = { addressesIn, addressesOn, isForEmail, onlyKnown, createSeen };
