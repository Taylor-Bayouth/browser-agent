'use strict';

// The Chromes beside the start page (./ui.js), each on a folder of its own
// (./profiles.js):
//
//   the one a run works in. It quits once the run, or the whole job, is through
//   those that did not quit then, because there is a page in them for the person to
//   look at: where a run did not get done what it was to do, one that it left for
//   them, or what was open there before it. They stay until the person closes them,
//   or until another run there is through
//   the one the person signs in with, which is theirs alone
//
// The page makes room for them on the screen, if it has a window that it can place
// (./window.js). Where the room is, it says with each of its requests: lookAt() keeps
// that, and `beside` hands it to a run, which puts its own window there.

const { readConfig } = require('../lib/config');
const { mainChromePid, openChrome, pagesOpenIn, quitChromeProfile } = require('../lib/launch');
const { chromeFolder, nameOf } = require('./profiles');
const { quitInTurn } = require('./quit');
const { raise } = require('./window');

const LOOK_MS = 1500;              // how often it is looked whether one that stayed open still is
const IN_SIGHT_MS = 5000;          // a page in sight asks for news more often than this,
const GONE_MS = 90000;             // and one out of sight more often than this: Chrome lets it once a minute
const ROOM = { width: 500, height: 300 };   // the least that a Chrome window needs
const NOWHERE = { at: 0, place: null, writing: false, hidden: true };

const isOfTheWeb = (url) => /^https?:/.test(url);

//   chrome     { open, quit, pidOf, pagesIn, raise }: what it does with a Chrome
//              (default: those of ../lib/launch.js, and ./window.js)
//   turn       as takeTurn() in ./turns.js
//   windowPid  gives the process of the page's own window, or null
//   before     what handOver() gave, of the server that this one takes the place of
function createChromes({
  chrome = { open: openChrome, quit: quitChromeProfile, pidOf: mainChromePid, pagesIn: pagesOpenIn, raise },
  turn, windowPid = () => null, before = {},
} = {}) {
  let used = null;                                 // { dir, name, before }: the one a run works in
  const left = new Map(before.left);               // folder → whose: those that stayed open
  let signing = before.signing || null;            // { profile, dir, opening }
  let closing = null;                              // while one quits, or makes way for another

  // One such thing at a time, and nothing else is begun until it is over (settled).
  function inTurn(work) {
    const done = Promise.resolve(closing).then(work);
    const over = done.catch(() => {}).then(() => { if (closing === over) closing = null; });
    closing = over;
    return done;
  }
  // Quit one that stayed open. False when it could not be: a run is going in some other program.
  async function quit(dir) {
    const became = await quitInTurn({ dir, turn, isOpen: () => chrome.pidOf(dir), quit: () => chrome.quit(dir) });
    if (became !== 'busy') left.delete(dir);
    return became !== 'busy';
  }

  // The page's window, as the page last said it was: the place on the screen that is free beside
  // it, whether the person is writing in it, and whether it is out of sight. A page in a tab,
  // which cannot make room, says nothing of the kind.
  let seen = NOWHERE;
  function lookAt({ 'x-beside': beside, 'x-writing': writing, 'x-hidden': hidden }) {
    if (beside === undefined) return;
    const [left, top, width, height] = beside.split(',').map(Number);
    const place = [left, top].every(Number.isFinite) && width >= ROOM.width && height >= ROOM.height ? { left, top, width, height } : null;
    seen = { at: Date.now(), place, writing: writing === '1', hidden: hidden === '1' };
  }
  const isThere = () => Boolean(seen.place) && Date.now() - seen.at < GONE_MS;
  const isInSight = () => isThere() && !seen.hidden && Date.now() - seen.at < IN_SIGHT_MS;
  // A run works beside the page from when the person has that in sight, and stays there. One that
  // the clock starts while they are at something else has the screen to itself, and gets out of
  // their way when they need it (see ../lib/step-aside.js).
  let together = false;
  const beside = {
    place: () => ((together = isInSight() || (together && isThere())) ? seen.place : null),
    pid: windowPid,
    busy: () => isThere() && seen.writing,
  };

  // A run with these options begins, or a job with the first of its rows.
  function begin(options) {
    if (used) return;
    const dir = chromeFolder(options);
    together = false;
    used = { dir, name: nameOf(options), before: left.has(dir) ? null : chrome.pidOf(dir) };   // (its process, if it is open)
  }
  // It is through. `allWell` says that nothing in it is left to look at.
  function end({ allWell }) {
    if (!used) return;
    const { dir, name, before } = used;
    used = null;
    left.delete(dir);
    inTurn(async () => {
      const isOurs = !before || chrome.pidOf(dir) !== before;
      const pages = allWell && isOurs ? [] : await chrome.pagesIn(dir);
      // (null: it does not say what is open in it.)
      if (pages === null || pages.some(isOfTheWeb) || !(await quit(dir))) left.set(dir, name);
    }).catch((err) => { left.set(dir, name); console.error(err); });
  }

  // One that the person has closed is not open any more. On a Mac a Chrome is still there when its
  // last window is closed: that is quit.
  let looking = false;
  const watching = setInterval(async () => {
    if (looking || closing) return;
    looking = true;
    for (const dir of [...left.keys()]) {
      const pages = await chrome.pagesIn(dir).catch(() => null);
      if (pages?.length === 0 && dir !== used?.dir && !closing) await inTurn(() => quit(dir)).catch(() => {});
    }
    looking = false;
  }, LOOK_MS);
  watching.unref();

  // One who has quit that Chrome is through with signing in.
  function isSigning() {
    if (signing && !signing.opening && !chrome.pidOf(signing.dir)) signing = null;
    return signing !== null;
  }
  // Open a Chrome for the person to sign in with, on the folder of a profile. What a run has left
  // open there quits first.
  async function signIn(profile) {
    if (used) throw new Error('a run is going: stop it first, or let it end');
    if (isSigning()) throw new Error(`you are signing in to ${nameOf(signing)} already: press Done there first`);
    const dir = chromeFolder({ profile });
    const mine = signing = { profile, dir, opening: true };
    try {
      await inTurn(async () => {
        if (!await quit(dir)) throw new Error('a run is going in another program: wait until it has ended');
        const { themeColor, executablePath } = readConfig().chrome;
        await chrome.raise(await chrome.open({ userDataDir: dir, restore: true, place: isInSight() ? seen.place : undefined, themeColor, executablePath }));
      });
      mine.opening = false;
    } catch (err) { signing = null; throw err; }
  }
  async function endSigning() {
    const mine = isSigning() ? signing : null;
    if (mine) await inTurn(() => chrome.quit(mine.dir));
    if (signing === mine) signing = null;
  }

  // Quit those that stayed open, but for one that a run works in by now.
  const closeLeft = () => inTurn(async () => {
    for (const dir of [...left.keys()]) if (dir !== used?.dir && !await quit(dir)) throw new Error('a run is going in another program: wait until it has ended');
  });

  return {
    beside, lookAt, begin, end, signIn, endSigning, isSigning, closeLeft,
    // The page's window is closed, or shows another page.
    gone: () => { seen = NOWHERE; },
    isGone: () => seen === NOWHERE,
    // Resolves once none is quitting any more.
    settled: async () => { while (closing) await closing; },
    isBusy: () => Boolean(closing) || isSigning(),
    // What the page is told: whom the person signs in as, those that stayed open, and whether
    // there is any to make room for.
    shown: () => ({
      signing: isSigning() ? { profile: signing.profile, name: nameOf(signing) } : null,
      left: [...left].filter(([dir]) => dir !== used?.dir).map(([, name]) => name),
      beside: Boolean(used || closing || left.size || signing),
    }),
    // For the server that takes the place of this one.
    handOver: () => ({ left: [...left], signing: isSigning() ? signing : null }),
    stopWatching: () => clearInterval(watching),
  };
}

module.exports = { createChromes };
