'use strict';

// A notification on the Mac, for something found while nobody is looking. The
// texts go in as arguments and not as part of the script: they can come from a
// web page. If it cannot be shown, that is no reason to stop anything.

const { execFile } = require('child_process');

const SCRIPT = ['on run argv', 'display notification (item 1 of argv) with title (item 2 of argv)', 'end run'];

function notify(title, text) {
  if (process.platform !== 'darwin') return;
  execFile('/usr/bin/osascript', [...SCRIPT.flatMap(line => ['-e', line]), text.slice(0, 300), title], () => {});
}

module.exports = { notify };
