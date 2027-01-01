'use strict';

// Email addresses: a run saves only one that stood on a page it saw.
//
// A model that is to find somebody's address, and does not, can work one out from a name and a domain. It looks as
// good as any other, and the mail to it bounces. So the text of the pages is kept while a run goes on, and an address
// that is nowhere in it is left out. That is one plain match, the same for a list as for what a run hands back.

const { oneLine } = require('./words');

const ADDRESS = /[\p{L}\p{N}_][\p{L}\p{N}._%+'-]{0,63}@(?:[\p{L}\p{N}-]{1,63}\.)+\p{L}{2,24}/gu;
const addressesIn = (text) => [...new Set(String(text ?? '').toLowerCase().match(ADDRESS))];

// Whether a field is for email addresses, by its name: Email, E-mail address, work_email, Email 2. ("Intro email" can be one that is to be written.)
const WHOSE = 'work|business|company|contact|office|personal|professional|direct|main|primary|secondary|general|public|press|booking|agent|manager|owner|founder|other';
const FOR_EMAIL = new RegExp(`^(?:(?:${WHOSE}) )?e ?mails?(?: ?address(?:es)?)?(?: ?\\d{1,2})?$`, 'i');
const isForEmail = (field) => FOR_EMAIL.test(oneLine(String(field ?? '').replace(/[_-]+/g, ' ')));

// What a model is told of it at the start, and once more with an address that was left out.
const NO_GUESS = 'Never work an address out, and do not look up one that you did: a search only repeats it.';
const ONLY_SHOWN = `An email address counts only when the text of a page that you opened shows it: the runner checks that, and leaves out any other. ${NO_GUESS}`;

// A text without the addresses in it that are not `known`, and those. What else it says stays.
const WITH_MARKS = new RegExp(`[\\s,;|/<([]{0,5}(?:mailto:)?(${ADDRESS.source})[>)\\]]?`, 'giu');
function onlyKnown(text, known) {
  const out = addressesIn(text).filter(address => !known(address));
  if (!out.length) return { text, out };
  const left = text.replace(WITH_MARKS, (written, address) => (known(address.toLowerCase()) ? written : ''));
  return { text: left.trim().replace(/^[\s,;:|/-]{1,9}|[\s,;:|/-]{1,9}$/g, ''), out };
}

// The text of a page without the marks of its listing, quotes and spaces, since an address can stand there in pieces:
// info@, hart, .example, where a search has in bold what was looked for. Only what is around each @ is kept of it.
const textOf = (listing) => String(listing ?? '').replace(/\[@\w+\]|["\s↑↓\u00ad\u200b]/g, '').toLowerCase().match(/[^@]{0,64}@[^@]{0,255}/g)?.join('') ?? '';

// What a run has seen:
//   add(text, url)   a page, or without an address what the user gave it, or what is in the list already
//   has(address)     whether it stood there
//   where(texts)     the last page that showed an address in these texts, or null
function createSeen() {
  const pages = [];
  return {
    add: (text, url = '') => { pages.push({ text: textOf(text), url }); },
    has: (address) => pages.some(({ text }) => text.includes(address)),
    where: (texts) => texts.flatMap(text => addressesIn(text)).map(address => pages.findLast(({ text, url }) => url && text.includes(address))?.url).find(Boolean) ?? null,
  };
}

module.exports = { NO_GUESS, ONLY_SHOWN, addressesIn, isForEmail, onlyKnown, createSeen };
