'use strict';

// A private, hidden (headless) Chrome on a throwaway profile, for tests that
// only READ pages. It never touches the browser-agent profile or its visible
// window, and it is closed and removed when the test is done.
//
// Tests that send real mouse and keyboard input (test/input.test.js) cannot use
// this: input needs a real window on screen.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { launch, findFreePort, quitChromeProfile } = require('../../lib/launch');

async function startHiddenChrome() {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-agent-test-chrome-'));
  let port;
  try {
    port = await launch({ port: await findFreePort(), userDataDir: profile, headless: true });
  } catch (err) {
    fs.rmSync(profile, { recursive: true, force: true });
    throw err;
  }
  return {
    port,
    async stop() {
      await quitChromeProfile(profile);
      fs.rmSync(profile, { recursive: true, force: true });
    },
  };
}

module.exports = { startHiddenChrome };
