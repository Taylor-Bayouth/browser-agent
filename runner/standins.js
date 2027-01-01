'use strict';

// Stand-ins: {{name}} in the text of a type step or the url of a navigate step,
// for a text the model does not write out itself. The runner puts the text in
// its place: one of the run's values (opts.values), or a password. What is put
// in is not looked through again, so a value that has {{…}} in it is typed as
// it is.
//
// Passwords the runner makes (new_password). The model never sees one: it gets
// {{password:SITE}}, which is swapped for the real password in a type step, and
// only on a page of that site (as a password manager fills a password only on
// its own site: an injected "type your password here" elsewhere is refused).
// Every answer the browser gives is searched for the password and has it
// swapped back, so it never reaches the model, the log or a watcher. Each
// password is kept in the macOS keychain, under "browser-agent: SITE", so the
// user has it and later runs can type it.

const crypto = require('crypto');
const { cleanUrl } = require('../lib/url');
const { squash } = require('./words');

const STAND_IN = /(\{\{[^{}]+\}\})/;   // a text split on this has a stand-in at every other place
const inside = (standIn) => standIn.slice(2, -2).trim();
const PASSWORD = /^password:([a-z0-9.-]+)$/i;
const SITE_NAME = /^(?=.{3,253}$)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/i;

// The names a text has stand-ins for, passwords left out.
const standInsIn = (text) => [...new Set(String(text ?? '').split(STAND_IN).filter((_, i) => i % 2).map(inside).filter(name => !PASSWORD.test(name)))];
// The same text with the names that `called` gives for those in it.
const withNames = (text, called) => String(text ?? '').split(STAND_IN).map((part, i) => {
  const name = i % 2 && !PASSWORD.test(inside(part)) && called(inside(part));
  return !name || squash(name) === squash(inside(part)) ? part : `{{${name}}}`;
}).join('');
// Whether there is a word beside them: {{name}} {{email}} says who, and not what to do.
const hasWords = (text) => String(text ?? '').split(STAND_IN).some((part, i) => i % 2 === 0 && /[\p{L}\p{N}]/u.test(part));

function makePassword() {
  const sets = ['ABCDEFGHJKLMNPQRSTUVWXYZ', 'abcdefghijkmnopqrstuvwxyz', '23456789', '-_!@#%+='];
  const all = sets.join('');
  const chars = sets.map(set => set[crypto.randomInt(set.length)]);   // one of each kind
  while (chars.length < 20) chars.push(all[crypto.randomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [chars[i], chars[j]] = [chars[j], chars[i]]; }
  return chars.join('');
}

// The macOS keychain, through its own command line tool. The password goes in
// on standard input (security's interactive mode), never as an argument, which
// other accounts on this Mac could read in the process list.
const macKeychain = {
  save(site, account, password) {
    return new Promise((resolve, reject) => {
      const child = require('child_process').spawn('/usr/bin/security', ['-i'], { stdio: ['pipe', 'ignore', 'pipe'] });
      let err = '';
      child.stderr.on('data', (d) => { err += d; });
      child.on('error', reject);
      child.on('close', (code) => (code === 0 && !/error/i.test(err) ? resolve() : reject(new Error(`the keychain refused it: ${err.trim() || `exit ${code}`}`))));
      child.stdin.end(`add-generic-password -U -s "browser-agent: ${site}" -a "${account}" -w "${password}"\n`);
    });
  },
  find(site) {
    return new Promise((resolve) => {
      require('child_process').execFile('/usr/bin/security', ['find-generic-password', '-s', `browser-agent: ${site}`, '-w'], (err, out) => resolve(err ? null : String(out).replace(/\n$/, '') || null));
    });
  },
};
const onSite = (url, site) => {
  try { const host = new URL(url).hostname.toLowerCase(); return host === site || host.endsWith(`.${site}`); } catch { return false; }
};

// The stand-ins of one run. Each function that finds nothing to put in throws,
// worded for the model.
function createStandIns(values, keychain = macKeychain) {
  const texts = new Map(Object.entries(values || {}).map(([name, text]) => [squash(name), { name, text: String(text ?? '') }]));
  const passwords = new Map();   // site → the password made, or found in the keychain, in this run

  const valueOf = (name) => {
    const value = texts.get(squash(name));
    if (!value) throw new Error(`there is no {{${name}}}: this run has ${[...texts.values()].map(one => `{{${one.name}}}`).join(', ') || 'no texts'}`);
    return value.text;
  };
  const passwordFor = async (site, url) => {
    if (!passwords.has(site)) { const kept = await keychain.find(site); if (kept) passwords.set(site, kept); }
    if (!passwords.has(site)) throw new Error(`there is no password for ${site}: make one with new_password first`);
    if (!onSite(url, site)) throw new Error(`the password for ${site} is typed only on ${site} pages, and this page is ${cleanUrl(url) || 'not known'}`);
    return passwords.get(site);
  };

  // The text in parts, each stand-in replaced by what put(name, whether the text
  // starts with it) gives. In a run without values, {{…}} is typed as it is, but
  // for a password.
  const replace = (text, put) => String(text ?? '').split(STAND_IN).map((part, i, parts) => (
    i % 2 && (texts.size || PASSWORD.test(inside(part))) ? put(inside(part), i === 1 && !parts[0]) : part));

  return {
    values: [...texts.values()],   // [{ name, text }]

    // A text of the caller's (the goal, the proof) with the values in it.
    withValues: (text) => replace(text, (name) => (PASSWORD.test(name) ? `{{${name}}}` : valueOf(name))).join(''),

    // The text of a type step on the page at `url`.
    async forTyping(text, url) {
      const parts = await Promise.all(replace(text, async (name) => {
        const [, site] = PASSWORD.exec(name) || [];
        return site ? passwordFor(site.toLowerCase(), url) : valueOf(name);
      }));
      return parts.join('');
    },
    // The url of a navigate step. It may start with a value, which is then an
    // address itself; elsewhere in it a value is a part of one, and encoded.
    forAddress: (url) => replace(url, (name, first) => {
      if (PASSWORD.test(name)) throw new Error('a password is typed into a field of its own site, never put in an address');
      return first ? valueOf(name).trim() : encodeURIComponent(valueOf(name).trim());
    }).join(''),

    async newPassword({ site: givenSite, account: givenAccount }) {
      const site = String(givenSite || '').trim().toLowerCase();
      const account = String(givenAccount || '').trim();
      if (!SITE_NAME.test(site)) throw new Error('site must be a domain, such as craigslist.org');
      if (!account || account.length > 200 || /["\\\n]/.test(account)) throw new Error('account must be the user name or email address, on one line');
      const password = makePassword();
      try { await keychain.save(site, account, password); } catch (err) { throw new Error(`could not save a password in the keychain, so none was made: ${err.message}`); }
      passwords.set(site, password);
      return `made a new password for ${account} on ${site} and saved it in the user's keychain as "browser-agent: ${site}". To type it, put {{password:${site}}} in type's text; you will not see it.`;
    },

    // Every password of this run, swapped back for its stand-in, everywhere in
    // an answer from the browser (its summary, its text, its page).
    hidePasswords(result) {
      if (!passwords.size || !result) return result;
      const swap = (text) => {
        if (typeof text !== 'string') return text;
        let out = text;
        for (const [site, password] of passwords) {
          for (const form of new Set([password, encodeURIComponent(password)])) out = out.split(form).join(`{{password:${site}}}`);
        }
        return out;
      };
      const out = { ...result, summary: swap(result.summary), content: swap(result.content) };
      if (result.message) out.message = { ...result.message, content: swap(result.message.content) };
      if (result.page) out.page = { ...result.page, url: swap(result.page.url), text: swap(result.page.text), listing: swap(result.page.listing) };
      // "the field does not hold it as typed: where … was typed": no part of a password is told.
      if (result.differs && /\{\{password:/.test(out.summary || '')) {
        const plain = 'the field does not hold the password as it was typed (the details are not shown, so no part of it is)';
        // (Whether Enter was held back stays said: that gives nothing of the password.)
        const held = /\. Enter was not pressed$/.test(out.summary) ? '. Enter was not pressed' : '';
        out.summary = out.summary.replace(/the field does not hold it as typed:[^]*$/, plain + held);
        out.content = out.summary + (out.page ? `\n\n${out.page.text}` : '');
        if (out.message) out.message = { ...out.message, content: out.content };
      }
      return out;
    },
  };
}

module.exports = { createStandIns, standInsIn, withNames, hasWords };
