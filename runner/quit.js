'use strict';

// Quitting the agent's Chrome when the command is through (--quit-chrome). Called
// before the first run. It returns what to call after the last one: that quits
// Chrome, and says what was done.
//
// Chrome stays open when it was open before, when something is left to look at, and
// while another run uses it or waits for it.

const { DEFAULT_PROFILE_DIR, mainChromePid, quitChromeProfile } = require('../lib/launch');
const { takeTurn } = require('./turns');

const TURN_MS = 1000;              // how long to wait for the mouse to be free: another run's turn is longer

function quitterOf({ isOpen = () => mainChromePid(DEFAULT_PROFILE_DIR), quit = () => quitChromeProfile(DEFAULT_PROFILE_DIR), turn = takeTurn } = {}) {
  const wasOpen = Boolean(isOpen());
  return async (allWell) => {
    if (!isOpen()) return null;
    if (wasOpen) return 'Chrome stays open: it was open before.';
    if (!allWell) return 'Chrome stays open, for you to look at.';
    let endTurn;
    try { endTurn = await turn({ signal: AbortSignal.timeout(TURN_MS), log() {} }); } catch { return 'Chrome stays open: another run uses it.'; }
    try { await quit(); } finally { endTurn(); }
    return 'Chrome has quit.';
  };
}

module.exports = { quitterOf };
