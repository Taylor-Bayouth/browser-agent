'use strict';

// Real-input integration test for the executor (the browser-input driver).
//
// Drives the REAL executor against a live Chrome tab — so the real OS-level
// driver moves the real cursor and presses real keys — then reads the page back
// over CDP to confirm each input arrived. It checks what the unit tests (which
// use a fake driver) cannot: that click, type, press and scroll physically reach
// the page through the OS, and that nothing is sent through CDP's Input domain.
//
// THIS MOVES THE REAL MOUSE AND TYPES ON THE REAL KEYBOARD for a few seconds.
// It needs:
//   - Chrome running on the browser-agent profile        (npm run launch)
//   - the driver built      (native/<macos|linux>/browser-input/build.sh)
//   - macOS: Accessibility permission for the app running this;
//     Linux: a reachable X11 display
//   - a screen that is awake and unlocked, so Chrome can be the frontmost app
//     (a running screen saver counts as locked, and ignores simulated input)
// When one of these is missing it skips cleanly and says which.
//
//   npm run launch && BROWSER_AGENT_E2E=1 node test/input.test.js
//   (or: npm run test:e2e — runs all browser tests)
//
// Page JS (Runtime.evaluate) is used here only by the TEST, to observe what the
// page received. The executor under test sends its input through the driver.

const assert = require('assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const http = require('http');
const CDP = require('chrome-remote-interface');

const { isRunning, debugPortForProfile, mainChromePid, DEFAULT_PROFILE_DIR } = require('../lib/launch');
const { connect } = require('../lib/connect');
const { createExecutor } = require('../lib/execute');
const { loadConfig } = require('../lib/config');
const { navigate } = require('../lib/executors/page');
const osExec = require('../lib/executors/os');

let passed = 0, failed = 0;
async function testAsync(name, fn) {
  try { await fn(); console.log('  ✓', name); passed++; }
  catch (err) { console.error('  ✗', name); console.error('   ', err.message); failed++; }
}

function skip(why, how) {
  console.log(`\nreal-input tests: skipped (${why})`);
  if (how) console.log(`  ${how}`);
  console.log('');
}

// Generous margins so the aim point (and its humanize jitter) stays well inside
// each control. The page records every input event it receives, and whether it
// was trusted, so the test can read back exactly what arrived.
const FIXTURE = `<!doctype html>
<html><head><meta charset="utf-8"><title>browser-agent input test</title><style>
  html, body { margin: 0; }
  body { font: 16px/1.6 sans-serif; }
  #btn    { display: block; margin: 60px; padding: 12px 24px; font-size: 16px; }
  #inp    { display: block; margin: 60px; width: 320px; font-size: 16px; }
  #spacer { height: 2400px; }
  #farbtn { display: block; margin: 60px; padding: 12px 24px; font-size: 16px; }
</style></head><body>
  <button id="btn">Near Button</button>
  <input id="inp" aria-label="Test field" value="old value">
  <div id="spacer"></div>
  <button id="farbtn">Far Down Button</button>
  <script>
    const log = window.__log = { clicks: [], keys: [], moves: 0, wheels: 0, untrusted: 0 };
    const seen = (e) => { if (!e.isTrusted) log.untrusted++; };
    addEventListener('mousemove', (e) => { seen(e); log.moves++; }, true);
    addEventListener('wheel',     (e) => { seen(e); log.wheels++; }, { capture: true, passive: true });
    addEventListener('click',     (e) => { seen(e); log.clicks.push(e.target.id); }, true);
    addEventListener('keydown',   (e) => { seen(e); log.keys.push(e.key); }, true);
  </script>
</body></html>`;

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
const act = (verb, ref, args = {}) => ({ kind: 'action', verb, ref, args });

async function pageState(session) {
  const { result } = await session.client.Runtime.evaluate({
    expression: `JSON.stringify({
      log: window.__log,
      value: document.getElementById('inp').value,
      active: document.activeElement ? document.activeElement.id : null,
      scrollY: Math.round(window.scrollY),
    })`,
    returnByValue: true,
  });
  return JSON.parse(result.value);
}

// Re-read until `ok(value)` holds. Paced by the run's own settle config (re-read
// every settle.afterActionMs, give up at settle.maxMs) — the same "how long may
// the page take to reflect an action" budget the agent loop uses, so the test
// invents no timings of its own. Returns the last value read either way.
async function until(read, ok, settle) {
  const deadline = Date.now() + settle.maxMs;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() >= deadline) return value;
    await new Promise(r => setTimeout(r, settle.afterActionMs));
  }
}

// Record any use of CDP's Input domain on this client. That domain is the
// synthetic-input route this project no longer has, so the list must stay empty.
function watchCdpInput(client) {
  const used = [];
  const input = client.Input || {};
  for (const name of Object.keys(input)) {
    if (typeof input[name] !== 'function') continue;
    const original = input[name];
    input[name] = (...args) => { used.push(name); return original.apply(input, args); };
  }
  return used;
}

// true once Chrome is the frontmost app, judged by the executor's own input
// gate; otherwise the gate's reason (e.g. which app is in front).
async function chromeFrontmost(probe) {
  try { await osExec.ensureInputSafe(probe, { wait: false }); return true; }
  catch (err) { return err.message; }
}

// PID of the frontmost application, or null when it can't be determined. macOS
// only, via the system's own `lsappinfo`.
function frontmostPid() {
  if (process.platform !== 'darwin') return null;
  try {
    const asn = execFileSync('lsappinfo', ['front'], { encoding: 'utf8' }).trim();
    const info = execFileSync('lsappinfo', ['info', asn], { encoding: 'utf8' });
    const m = info.match(/\bpid = (\d+)/);
    return m ? Number(m[1]) : null;
  } catch {
    return null;
  }
}

const bboxOf = (node) => {
  const b = node.bbox;
  return Array.isArray(b) ? { x: b[0], y: b[1], width: b[2], height: b[3] } : b;
};

(async () => {
  // Opt-in: this test takes over the mouse and keyboard. Gate it behind the same
  // flag as the other browser tests so it never runs by accident.
  if (!process.env.BROWSER_AGENT_E2E) {
    return skip('set BROWSER_AGENT_E2E=1 to run them');
  }
  // Prefer the port the browser-agent Chrome is actually on (launch picks a
  // free one when 9222 is taken); fall back to the default.
  const port = (await debugPortForProfile()) || 9222;
  if (!(await isRunning(port))) {
    return skip(`Chrome not running on port ${port}`,
      'Run `npm run launch`, then `BROWSER_AGENT_E2E=1 node test/input.test.js`.');
  }
  if (!fs.existsSync(osExec.DEFAULT_BIN)) {
    return skip('the browser-input driver is not built',
      `Build it: bash native/${process.platform === 'linux' ? 'linux' : 'macos'}/browser-input/build.sh`);
  }

  // A second connection to the driver that sends NO input: it answers the
  // permission check, brings Chrome forward, and reports where the real cursor
  // ended up.
  const probe = osExec.createInputClient(osExec.DEFAULT_BIN);
  await probe.init();
  const { trusted } = await probe.send({ op: 'axtrusted' });
  if (!trusted) {
    await probe.close();
    return skip('the driver is not allowed to send input',
      'macOS: grant Accessibility to the app running this. Linux: run inside an X11/Xwayland session.');
  }

  const cfg = loadConfig();
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(FIXTURE);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const fixtureUrl = `http://127.0.0.1:${server.address().port}/`;

  let session, exec, ran = false;
  try {
    // Chrome can be alive with zero tabs; connect() needs a page target.
    const pages = (await CDP.List({ port })).filter(t => t.type === 'page');
    if (!pages.length) await CDP.New({ port });
    session = await connect({ port });
    await navigate({ session, url: fixtureUrl });   // waits for load + network idle

    // The driver only sends input to a frontmost Chrome, so bring ours forward
    // the way preflight does (PID-targeted — never a personal Chrome).
    const pid = mainChromePid(DEFAULT_PROFILE_DIR);
    if (pid) await probe.send({ op: 'raise', pid: Number(pid) });
    const front = await until(() => chromeFrontmost(probe), v => v === true, cfg.settle);
    if (front !== true) {
      skip(`Chrome could not be brought to the front — ${front}`,
        'Wake and unlock the screen (a real mouse move or key press), then re-run.');
      return;
    }

    // The executor's gate checks that *a* Chrome is frontmost, by bundle id. A
    // personal Chrome in the same login session shares that id, and this test
    // must never click or type into it. So on macOS it also requires the
    // frontmost app to be OUR Chrome process — now, and before every action.
    // (Elsewhere the PID can't be read here, so the gate's check stands alone.)
    const ourPid = pid ? Number(pid) : null;
    const oursInFront = () => process.platform !== 'darwin' || (ourPid !== null && frontmostPid() === ourPid);
    if (!oursInFront()) {
      skip('the frontmost Chrome is not the browser-agent one',
        'Start it with `npm run launch` and make sure no other Chrome window is in front, then re-run.');
      return;
    }

    console.log('\nreal-input integration tests (browser-input driver):');
    ran = true;
    const cdpInputUsed = watchCdpInput(session.client);
    exec = createExecutor(cfg.executor, cfg.settle);
    await exec.init();

    // Unfiltered by default: these tests must find their target wherever the
    // page happens to be scrolled; the executor brings it into view itself.
    const extract = (inViewportOnly = false) => session.extract({ format: 'lean', inViewportOnly });
    // Send one action through the real executor — but only while our own Chrome
    // is still the app in front.
    const run = async (action, brief) => {
      if (!oursInFront()) throw new Error('stopped: the browser-agent Chrome is no longer the frontmost app');
      const [obs] = await exec.execute([action], session, brief);
      return obs;
    };
    const element = (brief, name) => (brief.elements || []).find(e => norm(e.name) === name);
    const state = () => pageState(session);

    await testAsync('scroll: a real wheel moves the page down, then back up', async () => {
      const before = (await state()).scrollY;
      const down = await run(act('scroll', null, { direction: 'down' }), await extract());
      assert.strictEqual(down.status, 'ok', down.error);
      const afterDown = await until(state, s => s.scrollY > before, cfg.settle);
      assert.ok(afterDown.scrollY > before, `page did not scroll down (scrollY ${before} → ${afterDown.scrollY})`);
      assert.ok(afterDown.log.wheels > 0, 'the page saw no wheel events');

      const up = await run(act('scroll', null, { direction: 'up' }), await extract());
      assert.strictEqual(up.status, 'ok', up.error);
      const afterUp = await until(state, s => s.scrollY < afterDown.scrollY, cfg.settle);
      assert.ok(afterUp.scrollY < afterDown.scrollY, `page did not scroll back up (scrollY ${afterDown.scrollY} → ${afterUp.scrollY})`);

      // Smooth scrolling keeps the page moving for a moment after the last wheel
      // event. Let it come to rest (two equal readings in a row) so the next
      // test does not start on a page that is still in motion.
      let last = afterUp.scrollY;
      await until(state, s => { const still = s.scrollY === last; last = s.scrollY; return still; }, cfg.settle);
    });

    await testAsync('click: the real cursor travels to the button and the click lands on it', async () => {
      // scroll left the cursor parked at the viewport center, so reaching the
      // button means real travel across the page.
      await session.client.Runtime.evaluate({ expression: 'window.__log.moves = 0' });
      const brief = await extract();
      const btn = element(brief, 'Near Button');
      assert.ok(btn, 'Near Button not found in brief');
      const obs = await run(act('click', btn.ref), brief);
      assert.strictEqual(obs.status, 'ok', obs.error);
      const st = await until(state, s => s.log.clicks.includes('btn'), cfg.settle);
      assert.deepStrictEqual(st.log.clicks, ['btn'], 'exactly one click, on the button');
      assert.ok(st.log.moves > 1, `expected the cursor to travel across the page (page saw ${st.log.moves} mousemove events)`);

      // The physical cursor is now resting on the button.
      const fresh = element(await extract(), 'Near Button');
      const b = bboxOf(fresh);
      const topLeft = await osExec.pageToScreen(session, b.x, b.y, { inputClient: probe });
      const bottomRight = await osExec.pageToScreen(session, b.x + b.width, b.y + b.height, { inputClient: probe });
      const pos = await probe.send({ op: 'pos' });
      assert.ok(
        pos.x >= topLeft.x && pos.x <= bottomRight.x && pos.y >= topLeft.y && pos.y <= bottomRight.y,
        `real cursor (${Math.round(pos.x)},${Math.round(pos.y)}) is not on the button ` +
        `[${Math.round(topLeft.x)},${Math.round(topLeft.y)} – ${Math.round(bottomRight.x)},${Math.round(bottomRight.y)}]`
      );
    });

    const TEXT = 'hello driver';

    await testAsync('type: a real click focuses the field and real keys replace its content', async () => {
      const brief = await extract();
      const field = (brief.elements || []).find(e => e.role === 'textbox');
      assert.ok(field, 'text field not found in brief');
      const keysBefore = (await state()).log.keys.length;
      const obs = await run(act('type', field.ref, { text: TEXT }), brief);
      assert.strictEqual(obs.status, 'ok', obs.error);
      const st = await until(state, s => s.value === TEXT, cfg.settle);
      assert.strictEqual(st.value, TEXT, 'the old value was replaced by the typed text');
      assert.strictEqual(st.active, 'inp', 'the field holds focus');
      assert.ok(st.log.clicks.includes('inp'), 'focus came from a real click on the field');
      assert.ok(st.log.keys.length - keysBefore >= TEXT.length, 'each character arrived as its own key event');
    });

    await testAsync('type with clear:false appends instead of replacing', async () => {
      const brief = await extract();
      const field = (brief.elements || []).find(e => e.role === 'textbox');
      const obs = await run(act('type', field.ref, { text: '!', clear: false }), brief);
      assert.strictEqual(obs.status, 'ok', obs.error);
      const st = await until(state, s => s.value.length > TEXT.length, cfg.settle);
      assert.strictEqual(st.value, TEXT + '!');
    });

    await testAsync('press: a real Enter key reaches the page', async () => {
      const obs = await run(act('press', null, { key: 'Enter' }), await extract());
      assert.strictEqual(obs.status, 'ok', obs.error);
      const st = await until(state, s => s.log.keys[s.log.keys.length - 1] === 'Enter', cfg.settle);
      assert.strictEqual(st.log.keys[st.log.keys.length - 1], 'Enter');
    });

    await testAsync('click: a target far below the fold is brought into view, then really clicked', async () => {
      const brief = await extract();
      const far = element(brief, 'Far Down Button');
      assert.ok(far, 'Far Down Button not found in brief');
      const obs = await run(act('click', far.ref), brief);
      assert.strictEqual(obs.status, 'ok', obs.error);
      const st = await until(state, s => s.log.clicks.includes('farbtn'), cfg.settle);
      assert.ok(st.log.clicks.includes('farbtn'), 'the far button was not clicked');
    });

    await testAsync('every event the page received was real input, and none came over CDP', async () => {
      const st = await state();
      assert.strictEqual(st.log.untrusted, 0, 'the page saw untrusted events');
      assert.deepStrictEqual(cdpInputUsed, [], 'the CDP Input domain was used');
    });
  } finally {
    if (exec) await exec.close();
    if (session) await session.close();
    server.close();
    server.closeAllConnections?.();   // don't let Chrome's keep-alive hold the process open
    await probe.close();
  }

  if (!ran) return;
  console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})().catch(err => {
  console.error('real-input tests: fatal:', err?.stack || err);
  process.exit(1);
});
