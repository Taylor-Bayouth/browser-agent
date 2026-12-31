'use strict';

// The window of the start page: a Chrome of its own, dark, that shows this one page
// and has no tabs and no address bar. The page can then place its window on the
// screen, which it cannot as a tab: on the left while the Chrome of a run is beside
// it, and as it was once that has quit (see "The window" in ./ui.html).
//
// It is never the Chrome that a model works in, and it has no debugging port: the
// page can start runs, so nothing may get at it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { readConfig } = require('../lib/config');
const { BIN_PATH } = require('../lib/driver');
const { mainChromePid, openChrome, quitChromeProfile } = require('../lib/launch');
const { giveFrontTo } = require('../lib/preflight');
const { replaceFile } = require('./files');

const DARK = '#061a1e';            // the ground of the page when it is dark (--bg)

const inHome = (name) => path.join(os.homedir(), '.browser-agent', name);
const pidOfWindow = () => Number(mainChromePid(inHome('window'))) || null;

// Bring the windows of a process to the front. Whether that worked: the first time
// there is no driver yet to do it with.
async function raise(pid) {
  try {
    const driver = readConfig().executor.binPath || BIN_PATH;
    return Boolean(pid) && fs.existsSync(driver) && await giveFrontTo(driver, [pid]);
  } catch { return false; }
}
const raiseWindow = () => raise(pidOfWindow());

// Open it, in place of the one that was there before, whose page is of no use any
// more. The address lets whoever has it start a run, and what a program is started
// with can be read by everyone on the Mac: so Chrome is given a file that only this
// account can read, and that goes on to the address.
async function openWindow(address) {
  await quitChromeProfile(inHome('window'));
  const start = inHome('start.html');
  fs.mkdirSync(path.dirname(start), { recursive: true });
  replaceFile(start, `<!doctype html><meta charset="utf-8"><title>Browser Agent</title><script>location.replace(${JSON.stringify(address)})</script>\n`);
  await raise(await openChrome({ userDataDir: inHome('window'), app: pathToFileURL(start).href, themeColor: DARK, dark: true, executablePath: readConfig().chrome.executablePath }));
}

// Close it, for a program that ends now.
function closeWindow() {
  const pid = pidOfWindow();
  if (pid) try { process.kill(pid, 'SIGTERM'); } catch { /* it is gone */ }
}

module.exports = { openWindow, raiseWindow, closeWindow, pidOfWindow, raise };
