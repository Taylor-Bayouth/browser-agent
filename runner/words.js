'use strict';

// Small things done to words in several places of the runner.

// Page text reaches the terminal and the log (a button's name, a link's label).
// Control characters are removed so a page cannot send escape sequences.
// eslint-disable-next-line no-control-regex
const clean = (text) => String(text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

// On one line, with single spaces; and the same as it is compared, in lower case.
const oneLine = (text) => clean(text).replace(/\s+/g, ' ').trim();
const squash = (text) => oneLine(text).toLowerCase();

// Whether two texts say the same, however they are written: capitals, spaces and a
// last full stop do not count, and $1,299.00 is $1299. When in doubt they differ:
// a change that is missed is worse than one too many.
const plain = (text) => squash(text).replace(/(\d),(?=\d{3}(?!\d))/g, '$1').replace(/(\d)\.0+(?![\d.])/g, '$1').replace(/\s*\.$/, '');
const sameText = (a, b) => plain(a) === plain(b);

// A date and time here, as a folder's name or a spreadsheet can have it. The
// Finder shows a colon as a slash, so names have a dot instead.
const two = (n) => String(n).padStart(2, '0');
const localTime = (date, colon = ':') => `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}${colon}${two(date.getMinutes())}`;

// How long is left, as a clock shows it: 1:24, 5:59:59.
function countDown(ms) {
  const s = Math.ceil(ms / 1000);
  const [hours, minutes] = [Math.floor(s / 3600), Math.floor(s / 60) % 60];
  return `${hours ? `${hours}:${two(minutes)}` : minutes}:${two(s % 60)}`;
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// A cost as the model's server reported it, in dollars. One reply is often a
// fraction of a cent, so four places are kept.
const dollars = (amount) => `$${amount.toFixed(4)}`;

module.exports = { clean, oneLine, squash, sameText, localTime, countDown, plural, dollars };
