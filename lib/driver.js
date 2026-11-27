'use strict';

// Where the native browser-input driver lives and which version of it this
// code speaks to. Shared by the executor (which runs it) and preflight (which
// installs and updates it), so the two can never disagree.

const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// One directory per platform. Anything that is not Linux resolves to the macOS
// layout; an unsupported platform is refused where the driver is started.
const NATIVE_OS = process.platform === 'linux' ? 'linux' : 'macos';
const DRIVER_DIR = path.join(ROOT, 'native', NATIVE_OS, 'browser-input');
const BIN_PATH = path.join(DRIVER_DIR, 'bin', 'browser-input');
const BUILD_SCRIPT = path.join(DRIVER_DIR, 'build.sh');

// The driver protocol version this checkout needs. Kept in lockstep with
// DRIVER_VERSION in native/macos/browser-input/main.swift and
// native/linux/browser-input/main.c. An installed binary reporting less is
// rebuilt by preflight and refused by the executor: an older driver does not
// report which process is in front, so the input guard could not work with it.
const DRIVER_VERSION = 3;

module.exports = { ROOT, NATIVE_OS, DRIVER_DIR, BIN_PATH, BUILD_SCRIPT, DRIVER_VERSION };
