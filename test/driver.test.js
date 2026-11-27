'use strict';

// Tests of the native browser-input drivers themselves. No input is sent to the
// machine by either part.
//
//  1. The Linux driver's own logic — its JSON, the guard, typing, scrolling —
//     compiled against a stand-in for X11 (test/native/) that plays a scripted
//     desktop and logs the input it is asked to send. Runs wherever there is a C
//     compiler, so it can be checked on a Mac. It does NOT show that the driver
//     works on a real Linux desktop; only a real X11 session can.
//
//  2. The macOS driver's read-only answers (which key a shortcut is on other
//     keyboard layouts, which app is in front, how it handles bad input), and
//     that its guard refuses input for a process that is not in front. Runs on
//     macOS when the driver is built.

const assert = require('assert');
const { execFileSync, spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { BIN_PATH, DRIVER_VERSION } = require('../lib/driver');

let passed = 0, failed = 0, skipped = 0;
function test(name, fn) {
  try { fn(); console.log('  ✓', name); passed++; }
  catch (err) { console.error('  ✗', name); console.error('   ', err.message); failed++; }
}

// Run a driver binary on a list of commands. Returns { replies, events }:
// the JSON replies from stdout, and the "EVENT …" lines the stand-in logs.
function drive(bin, commands, env = {}) {
  const input = commands.map(c => (typeof c === 'string' ? c : JSON.stringify(c))).join('\n') + '\n';
  const r = spawnSync(bin, [], { input, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 60000 });
  if (r.error) throw r.error;
  const replies = r.stdout.split('\n').filter(Boolean).map(line => JSON.parse(line));   // every line must be valid JSON
  const events = r.stderr.split('\n').filter(l => l.startsWith('EVENT ')).map(l => l.slice(6));
  return { replies, events };
}

// ─── 1. Linux driver logic, against the stand-in desktop ─────────────────────

function linuxSuite() {
  console.log('\nLinux driver logic (compiled against a stand-in for X11; no input is sent):');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-agent-linux-driver-'));
  const bin = path.join(dir, 'browser-input');
  const root = path.resolve(__dirname, '..');
  const build = spawnSync('cc', [
    '-std=c11', '-Wall', '-Wextra', '-Wno-unused-parameter', '-Werror', '-O1',
    '-I', path.join(root, 'test', 'native', 'x11-stub'),
    '-o', bin,
    path.join(root, 'native', 'linux', 'browser-input', 'main.c'),
    path.join(root, 'test', 'native', 'fake-x11.c'),
    '-lm',
  ], { encoding: 'utf8' });
  if (build.error) {
    console.log('  (skipped: no C compiler found)');
    skipped++;
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  }

  try {
    test('the driver compiles without warnings', () => {
      assert.strictEqual(build.status, 0, build.stderr);
    });
    if (build.status !== 0) return;

    const PID = 4242;   // the stand-in's active window belongs to this process
    const fast = { delayMsMin: 0, delayMsMax: 0, settleMs: 0 };

    test('it reports the version this code expects', () => {
      const { replies } = drive(bin, [{ id: '1', op: 'version' }]);
      // "wheel": X11 turns the wheel in whole notches, so the executor measures them.
      assert.deepStrictEqual(replies[0], { id: '1', ok: true, data: { version: DRIVER_VERSION, wheel: 'notches' } });
    });

    test('frontapp names the process of the active window', () => {
      const { replies } = drive(bin, [{ id: '1', op: 'frontapp' }]);
      assert.deepStrictEqual(replies[0].data, { wmClass: 'Google-chrome', wmInstance: 'google-chrome', pid: PID, name: 'Example' });
    });

    test('a window title with quotes, backslashes and line breaks still gives valid JSON', () => {
      const title = 'He said "hi" \\ and\nleft\t! ","pid":1,"x":"';
      const { replies } = drive(bin, [{ id: '1', op: 'frontapp' }], { FAKE_ACTIVE_TITLE: title });
      assert.strictEqual(replies[0].data.name, title, 'the title comes back exactly, as one string');
      assert.strictEqual(replies[0].data.pid, PID, 'and cannot overwrite the process id');
    });

    test('a request id with a quote in it is echoed safely; bad input gets an error, not a crash', () => {
      const { replies } = drive(bin, [{ id: 'q"x', op: 'ping' }, 'not json', { id: '3', op: 'nope' }, { id: '4', op: 'ping' }]);
      assert.strictEqual(replies[0].id, 'q"x');
      assert.strictEqual(replies[1].ok, false);
      assert.match(replies[2].error, /unknown op: nope/);
      assert.strictEqual(replies[3].ok, true, 'it kept running');
    });

    test('typing: every kind of character, with a line break as the Return key and a tab as text', () => {
      const { replies, events } = drive(bin, [{ id: '1', op: 'type', text: 'aé😀\n\tz\u001b', ...fast, pid: PID }]);
      assert.deepStrictEqual(events, [
        'key 0x61',         // a
        'key 0xe9',         // é (Latin-1 keysym)
        'key 0x101f600',    // 😀 (Unicode keysym)
        'key 0xff0d',       // line break → Return
        'key 0x1000009',    // tab → the character, not the focus-moving Tab key
        'key 0x7a',         // z
      ], 'the escape character has no key and is left out');
      assert.deepStrictEqual(replies[0].data, { typed: 7, total: 7 });
    });

    test('typing: escaped characters in the command are decoded (\\u00e9, surrogate pairs, \\r\\n as one break)', () => {
      const raw = '{"id":"1","op":"type","text":"\\u00e9\\ud83d\\ude00a\\r\\nb","delayMsMin":0,"delayMsMax":0,"settleMs":0}';
      const { replies, events } = drive(bin, [raw]);
      assert.deepStrictEqual(events, ['key 0xe9', 'key 0x101f600', 'key 0x61', 'key 0xff0d', 'key 0x62']);
      assert.deepStrictEqual(replies[0].data, { typed: 5, total: 5 });
    });

    test('a command far longer than 64 KB arrives whole, and the next one is still read correctly', () => {
      const text = '\u0001'.repeat(70000);   // characters with no key: nothing to send, so this is quick
      const { replies } = drive(bin, [{ id: 'long', op: 'type', text, ...fast }, { id: 'after', op: 'ping' }]);
      assert.deepStrictEqual(replies[0], { id: 'long', ok: true, data: { typed: 70000, total: 70000 } });
      assert.deepStrictEqual(replies[1], { id: 'after', ok: true, data: { pong: true } });
    });

    test('the guard: input for a process that does not have the active window is refused, nothing sent', () => {
      for (const cmd of [
        { op: 'click', x: 300, y: 200 }, { op: 'key', key: 'a' }, { op: 'type', text: 'hi', ...fast },
        { op: 'scroll', dy: -100 }, { op: 'scrollGesture', dy: -100, durationMs: 20 }, { op: 'move', x: 5, y: 5 }, { op: 'down' },
      ]) {
        const { replies, events } = drive(bin, [{ id: '1', ...cmd, pid: 7 }]);
        assert.strictEqual(replies[0].ok, false, cmd.op);
        assert.strictEqual(replies[0].code, 'not-frontmost', cmd.op);
        assert.strictEqual(replies[0].data.front.pid, PID);
        assert.deepStrictEqual(events, [], `${cmd.op}: nothing was sent`);
      }
    });

    test('the guard: a click or scroll is refused when the window under the pointer is another process\'s', () => {
      for (const cmd of [{ op: 'click', x: 300, y: 200 }, { op: 'scroll', dy: -100, x: 300, y: 200 }, { op: 'down', x: 300, y: 200 }]) {
        const { replies, events } = drive(bin, [{ id: '1', ...cmd, pid: PID }], { FAKE_UNDER_PID: '555' });
        assert.strictEqual(replies[0].code, 'not-over-window', cmd.op);
        assert.strictEqual(replies[0].data.owner.pid, 555);
        assert.deepStrictEqual(events, [], `${cmd.op}: nothing was sent`);
      }
    });

    test('the guard does not refuse when no window under the pointer states its process (it cannot tell)', () => {
      const { replies, events } = drive(bin, [{ id: '1', op: 'click', x: 300, y: 200, pid: PID }], { FAKE_UNDER_PID: '0' });
      assert.strictEqual(replies[0].ok, true);
      assert.deepStrictEqual(events, ['button 1 at 300,200']);
    });

    test('a click names its point: the pointer is put there before the button goes down', () => {
      const { events } = drive(bin, [{ id: '1', op: 'click', x: 640, y: 360, pid: PID, moveSpeedPxPerSec: 1e9 }], { FAKE_POINTER: '10,10' });
      assert.deepStrictEqual(events, ['button 1 at 640,360']);
    });

    test('typing stops when the window loses focus, and says how far it got', () => {
      const { replies, events } = drive(bin, [{ id: '1', op: 'type', text: 'abcdefgh', ...fast, pid: PID }], { FAKE_LOSE_FOCUS_AFTER_KEYS: '3' });
      assert.strictEqual(events.length, 3, 'three characters went out, then it stopped');
      assert.strictEqual(replies[0].code, 'not-frontmost');
      assert.deepStrictEqual({ typed: replies[0].data.typed, total: replies[0].data.total, done: replies[0].data.done }, { typed: 3, total: 8, done: 3 });
    });

    test('scroll: each direction presses the right wheel button, and never further than asked', () => {
      const count = (cmd) => {
        const { events } = drive(bin, [{ id: '1', op: 'scroll', dx: 0, dy: 0, ...cmd }]);
        const buttons = [...new Set(events.map(e => e.split(' ')[1]))];
        return { button: buttons.join(','), notches: events.length };
      };
      // Negative = down / right (the same convention as the macOS driver).
      assert.deepStrictEqual(count({ dy: -680 }), { button: '5', notches: 12 }, 'down: 12 notches of 53 px is 636, not more than 680');
      assert.deepStrictEqual(count({ dy: 680 }), { button: '4', notches: 12 }, 'up');
      assert.deepStrictEqual(count({ dx: -200 }), { button: '7', notches: 3 }, 'right');
      assert.deepStrictEqual(count({ dx: 200 }), { button: '6', notches: 3 }, 'left');
      assert.deepStrictEqual(count({ dy: -10 }), { button: '5', notches: 1 }, 'a small scroll is still one notch');
      assert.deepStrictEqual(count({ dy: -680, notchPx: 100 }), { button: '5', notches: 6 }, 'the caller can state the notch size');
    });

    test('scroll: a distance that is not a usable number is refused', () => {
      const { replies, events } = drive(bin, ['{"id":"1","op":"scroll","dy":1e300}', '{"id":"2","op":"scrollGesture","dy":-1e300}']);
      assert.ok(replies.every(r => r.ok === false && /finite dx and dy/.test(r.error)));
      assert.deepStrictEqual(events, []);
    });

    test('a scroll gesture stops part-way when the pointer is moved off the spot', () => {
      const { replies, events } = drive(bin,
        [{ id: '1', op: 'scrollGesture', dx: 0, dy: -530, durationMs: 60, jitterPx: 0, x: 50, y: 50, pid: PID }],
        { FAKE_POINTER_DRIFT_AFTER_BUTTONS: '2' });
      assert.strictEqual(replies[0].code, 'pointer-moved');
      assert.ok(replies[0].data.done > 0 && replies[0].data.done < 1, `stopped at ${replies[0].data.done}`);
      assert.ok(events.length < 10, 'not all ten notches went out');
    });

    test('raise looks for the window of the process it is given', () => {
      const { replies, events } = drive(bin, [{ id: '1', op: 'raise', pid: PID }, { id: '2', op: 'raise', pid: 9 }, { id: '3', op: 'raise' }]);
      assert.deepStrictEqual(replies.map(r => r.ok ? r.data.raised : r.error), [true, false, 'raise requires pid']);
      assert.strictEqual(events.length, 1);
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ─── 2. macOS driver: read-only answers and the guard ────────────────────────

function macSuite() {
  console.log('\nmacOS driver (read-only answers; no input is sent):');
  if (process.platform !== 'darwin') { console.log('  (skipped: not macOS)'); skipped++; return; }
  if (!fs.existsSync(BIN_PATH)) { console.log('  (skipped: the driver is not built — bash native/macos/browser-input/build.sh)'); skipped++; return; }
  const ask = (...commands) => drive(BIN_PATH, commands).replies;

  test('it reports the version this code expects', () => {
    assert.deepStrictEqual(ask({ id: '1', op: 'version' })[0].data, { version: DRIVER_VERSION, wheel: 'pixels' });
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

linuxSuite();
macSuite();
console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed${skipped ? ` (${skipped} group${skipped > 1 ? 's' : ''} skipped)` : ''}`);
if (failed > 0) process.exitCode = 1;
