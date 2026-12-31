'use strict';

// Quitting the agent's Chrome once the work in it is through: after a run or a job on
// the start page (./chromes.js), and with --quit-chrome. What became of it is said by a
// name in SAYS, or is null when it was not open.

const { DEFAULT_PROFILE_DIR, mainChromePid, quitChromeProfile } = require('../lib/launch');
const { takeTurn } = require('./turns');

const TURN_MS = 1000;              // how long to wait for the mouse to be free: another run's turn is longer
const SAYS = {
  quit: 'Chrome has quit.',
  before: 'Chrome stays open: it was open before.',
  look: 'Chrome stays open, for you to look at.',
  busy: 'Chrome stays open: another run is going.',
};

// Quit the Chrome on the folder `dir`, but not while a run is going, or waits for its turn.
async function quitInTurn({ dir = DEFAULT_PROFILE_DIR, isOpen = () => mainChromePid(dir), quit = () => quitChromeProfile(dir), turn = takeTurn }) {
  if (!isOpen()) return null;
  let endTurn;
  try { endTurn = await turn({ signal: AbortSignal.timeout(TURN_MS), log() {} }); } catch { return 'busy'; }
  try { await quit(); } finally { endTurn(); }
  return 'quit';
}

// For the command: called before the first run, and what it returns after the last one.
// That Chrome stays open when it was open before, for then it is somebody's, and when
// something is left there to look at.
function quitterOf({ dir = DEFAULT_PROFILE_DIR, isOpen = () => mainChromePid(dir), ...how } = {}) {
  const before = isOpen();
  return async (allWell) => {
    const now = isOpen();
    if (!now) return null;
    if (now === before) return 'before';
    return allWell ? quitInTurn({ dir, isOpen, ...how }) : 'look';
  };
}

module.exports = { quitInTurn, quitterOf, SAYS };
