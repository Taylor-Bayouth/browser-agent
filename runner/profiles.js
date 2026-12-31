'use strict';

// Whose sign-ins a run works with. Each is a folder that a Chrome of its own runs
// on, in ~/.browser-agent:
//
//   guest             the guest browser, where nothing is signed in. A run has a
//                     private window there, and nothing of it stays (signedIn:
//                     false, or --private)
//   profile           the main profile: what a run works in when it is told nothing
//   profiles/<name>   those a person made on the start page (profile, or --profile)
//
// The person signs in themselves, in a Chrome without a debugging port, where
// neither this program nor another can see what they type (openChrome in
// ../lib/launch.js). What is in a folder is Chrome's own: it is not read here, and
// no folder is ever thrown away. That is done in the Finder.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pagesOpenIn, quitChromeProfile } = require('../lib/launch');

const GUEST = 'Guest Browser';
const MAIN = 'Main profile';
const LONGEST = 40;                // characters of a name

const inHome = (...names) => path.join(os.homedir(), '.browser-agent', ...names);
const isFolder = (dir) => { try { return fs.statSync(dir).isDirectory(); } catch { return false; } };

// What there is to choose from: the names of those that were made, and what the
// other two are called. The main one is there once something has worked in it (hasMain).
function listProfiles() {
  let names = [];
  try { names = fs.readdirSync(inHome('profiles')).filter(name => !name.startsWith('.') && isFolder(inHome('profiles', name))); } catch { /* none was made yet */ }
  return { guest: GUEST, main: MAIN, hasMain: isFolder(inHome('profile')), names: names.sort((a, b) => a.localeCompare(b, 'en', { numeric: true })) };
}

// The folder of the Chrome that a run with these options works in. A profile that
// is not there is refused: a run that found itself signed out would go on all the same.
function chromeFolder({ signedIn, profile } = {}) {
  if (signedIn === false) return inHome('guest');
  if (!profile) return inHome('profile');
  const { names } = listProfiles();
  if (!names.includes(profile)) throw new Error(`there is no profile named ${profile}${names.length ? `, only ${names.join(', ')}` : '. They are made on the start page'}`);
  return inHome('profiles', profile);
}
const nameOf = ({ signedIn, profile }) => (signedIn === false ? GUEST : profile || MAIN);

// Make a profile, and give its name as it is now. It is the folder's name, so an é
// loses its accent: the list of what runs on a Mac, which says whose a Chrome is,
// may write such a letter in another way (see profileOwner in ../lib/launch.js).
function makeProfile(given) {
  const name = String(given ?? '').normalize('NFD').replace(/\p{M}/gu, '').replace(/\s+/g, ' ').trim();
  if (!name) throw new Error('give the profile a name, such as Socials');
  if (!/^[a-z0-9][a-z0-9 ._,&+()'@-]*$/i.test(name) || name.includes('--') || name.length > LONGEST) throw new Error(`the name of a profile is up to ${LONGEST} plain letters, digits and spaces`);
  const there = [GUEST, MAIN, ...listProfiles().names].find(other => other.toLowerCase() === name.toLowerCase());
  if (there) throw new Error(`there is one named ${there} already`);
  fs.mkdirSync(inHome('profiles', name), { recursive: true, mode: 0o700 });
  return name;
}

// The guest browser is a new one for every run: should its Chrome still be open with
// something in it, left for the person to look at, it quits first.
async function clearGuest({ pages = pagesOpenIn, quit = quitChromeProfile } = {}) {
  const open = await pages(inHome('guest'));
  if (!open || open.length) await quit(inHome('guest'));
}

module.exports = { listProfiles, chromeFolder, nameOf, makeProfile, clearGuest };
