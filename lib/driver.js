'use strict';

// Where the native browser-input driver lives and which version of it this
// code speaks to. Shared by the executor (which runs it) and preflight (which
// installs and updates it), so the two can never disagree.

const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// The driver is a macOS program. Another platform is refused where the driver
// is started (lib/executors/os.js) and in setup (lib/preflight.js).
const DRIVER_DIR = path.join(ROOT, 'native', 'macos', 'browser-input');
const BIN_PATH = path.join(DRIVER_DIR, 'bin', 'browser-input');
const BUILD_SCRIPT = path.join(DRIVER_DIR, 'build.sh');

// The driver protocol version this checkout needs. Kept in lockstep with
// DRIVER_VERSION in native/macos/browser-input/main.swift. An installed binary
// reporting less is rebuilt by preflight and refused by the executor: an older
// driver does not report which process is in front (version 3), or the Mac's
// double-click interval, which says how long a person's pause is (version 4).
const DRIVER_VERSION = 4;

module.exports = { ROOT, DRIVER_DIR, BIN_PATH, BUILD_SCRIPT, DRIVER_VERSION };
