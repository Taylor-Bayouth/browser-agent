'use strict';

// Tests of the native browser-input driver itself. No input is sent to the
// machine: these ask the driver its read-only questions (which key a shortcut
// is on other keyboard layouts, which app is in front, how it handles bad
// input) and check that its guard refuses input for a process that is not in
// front. They run on macOS when the driver is built.

const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');

const { BIN_PATH, DRIVER_VERSION } = require('../lib/driver');

let passed = 0, failed = 0, skipped = 0;
function test(name, fn) {
  try { fn(); console.log('  ✓', name); passed++; }
  catch (err) { console.error('  ✗', name); console.error('   ', err.message); failed++; }
}

// Run the driver on a list of commands and return its replies.
function drive(bin, commands) {
  const input = commands.map(c => (typeof c === 'string' ? c : JSON.stringify(c))).join('\n') + '\n';
  const r = spawnSync(bin, [], { input, encoding: 'utf8', timeout: 60000 });
  if (r.error) throw r.error;
  return r.stdout.split('\n').filter(Boolean).map(line => JSON.parse(line));   // every line must be valid JSON
}

// ─── macOS driver: read-only answers and the guard ───────────────────────────

function macSuite() {
  console.log('\nmacOS driver (read-only answers; no input is sent):');
  if (process.platform !== 'darwin') { console.log('  (skipped: not macOS)'); skipped++; return; }
  if (!fs.existsSync(BIN_PATH)) { console.log('  (skipped: the driver is not built — bash native/macos/browser-input/build.sh)'); skipped++; return; }
  const ask = (...commands) => drive(BIN_PATH, commands);

  test('it reports the version this code expects', () => {
    assert.deepStrictEqual(ask({ id: '1', op: 'version' })[0].data, { version: DRIVER_VERSION });
  });

  test('idle reports the Mac\'s double-click interval, the person\'s own setting', () => {
    const { doubleClickMs } = ask({ id: '1', op: 'idle' })[0].data;
    assert.ok(Number.isInteger(doubleClickMs) && doubleClickMs > 0, `doubleClickMs = ${doubleClickMs}`);
    // When the slider in System Settings has been moved, the setting is stored
    // here, in seconds; untouched, the Mac uses its own default (not stored).
    let stored = null;
    try { stored = Number(execFileSync('defaults', ['read', '-g', 'com.apple.mouse.doubleClickThreshold'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })); } catch {}
    if (Number.isFinite(stored)) assert.strictEqual(doubleClickMs, Math.round(stored * 1000));
  });

  test('frontapp agrees with macOS about which process is in front', () => {
    const asn = execFileSync('lsappinfo', ['front'], { encoding: 'utf8' }).trim();
    const pid = Number((execFileSync('lsappinfo', ['info', asn], { encoding: 'utf8' }).match(/\bpid = (\d+)/) || [])[1]);
    const front = ask({ id: '1', op: 'frontapp' })[0].data;
    assert.strictEqual(front.pid, pid);
    assert.ok(front.name, 'and names it');
  });

  // Which key carries a character is read from the keyboard layout. A layout can
  // be asked about by name without switching to it, so nobody's settings change.
  const key = (char, modifiers, layout) => ask({ id: '1', op: 'keycode', char, modifiers, layout })[0].data;
  const has = (layout) => ask({ id: '1', op: 'keycode', char: 'a', layout })[0].ok;

  test('US layout: letters, digits and shifted characters are on their usual keys', () => {
    if (!has('com.apple.keylayout.US')) return;
    assert.strictEqual(key('a', ['cmd'], 'com.apple.keylayout.US').shortcutKey, 0);
    assert.deepStrictEqual(key('A', [], 'com.apple.keylayout.US'), { shortcutKey: 0, typingKey: 0, typingShift: true, typingOption: false });
    assert.deepStrictEqual(key('@', [], 'com.apple.keylayout.US'), { typingKey: 19, typingShift: true, typingOption: false });
    assert.strictEqual(key('=', ['cmd'], 'com.apple.keylayout.US').shortcutKey, 24);
  });

  test('French layout: Command-A is the key that types "a" there — not the one that would be Command-Q', () => {
    if (!has('com.apple.keylayout.French')) return;
    const a = key('a', ['cmd'], 'com.apple.keylayout.French');
    assert.strictEqual(a.shortcutKey, 12, 'on AZERTY "a" is where a US keyboard has Q');
    assert.strictEqual(key('q', ['cmd'], 'com.apple.keylayout.French').shortcutKey, 0);
    assert.deepStrictEqual(key('é', [], 'com.apple.keylayout.French'), { shortcutKey: 19, typingKey: 19, typingShift: false, typingOption: false });
  });

  test('Dvorak – QWERTY ⌘: letters are typed on Dvorak keys but shortcuts stay on QWERTY keys', () => {
    if (!has('com.apple.keylayout.DVORAK-QWERTYCMD')) return;
    const l = key('l', ['cmd'], 'com.apple.keylayout.DVORAK-QWERTYCMD');
    assert.strictEqual(l.typingKey, 35);
    assert.strictEqual(l.shortcutKey, 37);
  });

  test('a layout without Latin letters still resolves shortcuts, and types Latin letters as text', () => {
    if (!has('com.apple.keylayout.Russian')) return;
    const a = key('a', ['cmd'], 'com.apple.keylayout.Russian');
    assert.strictEqual(typeof a.shortcutKey, 'number');
    assert.strictEqual(a.typingKey, undefined, 'no key on this layout types "a"');
  });

  test('bad input is answered with an error and the driver keeps running', () => {
    const replies = ask('not json', '{"id":"2","op":"scroll","dy":1e99}', { id: '3', op: 'move', x: 'a' }, { id: '4', op: 'nope' }, { id: '5', op: 'ping' });
    assert.deepStrictEqual(replies.map(r => r.ok), [false, false, false, false, true]);
    assert.match(replies[1].error, /finite dx and dy/);
  });

  test('the guard refuses input for a process that is not in front, before anything is sent', () => {
    // Process 1 is never the frontmost app, so each of these is refused.
    const replies = ask(
      { id: '1', op: 'key', key: 'a', pid: 1 }, { id: '2', op: 'type', text: 'hello', pid: 1 },
      { id: '3', op: 'click', x: 400, y: 400, pid: 1 }, { id: '4', op: 'scroll', dy: -100, x: 400, y: 400, pid: 1 },
      { id: '5', op: 'move', x: 400, y: 400, pid: 1 }
    );
    for (const r of replies) {
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.code, 'not-frontmost');
      assert.strictEqual(r.data.done, 0);
    }
    assert.strictEqual(replies[1].data.typed, 0);
  });
}

macSuite();
console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed${skipped ? ` (${skipped} group${skipped > 1 ? 's' : ''} skipped)` : ''}`);
if (failed > 0) process.exitCode = 1;
