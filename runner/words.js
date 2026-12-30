'use strict';

// Small things done to words in several places of the runner.

// Page text reaches the terminal and the log (a button's name, a link's label).
// Control characters are removed so a page cannot send escape sequences.
// eslint-disable-next-line no-control-regex
const clean = (text) => String(text ?? '').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

// On one line, with single spaces; and the same as it is compared, in lower case.
const oneLine = (text) => clean(text).replace(/\s+/g, ' ').trim();
const squash = (text) => oneLine(text).toLowerCase();

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// A cost as the model's server reported it, in dollars. One reply is often a
// fraction of a cent, so four places are kept.
const dollars = (amount) => `$${amount.toFixed(4)}`;

module.exports = { clean, oneLine, squash, plural, dollars };
