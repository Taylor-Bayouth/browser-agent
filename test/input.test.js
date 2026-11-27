'use strict';

// Real-input integration test for the executor (the browser-input driver).
//
// Drives the REAL executor against a live Chrome tab — so the real OS-level
// driver moves the real cursor and presses real keys — then reads the page back
// over CDP to confirm each input arrived. It checks what the unit tests (which
// use a fake driver) cannot: that click, type, press and scroll physically reach
// the page through the OS, that they land where they were aimed (also at 125%
// zoom, and on a button half cut off by the window's bottom edge), that the
// driver itself refuses input meant for a process that is not in front, and
// that nothing is sent through CDP's Input domain.
//
// Every piece of input is tied to the browser-agent Chrome's own process id
// (the executor's gate and the driver's guard both check it), so it cannot land
// in another app or in a personal Chrome.
//
// THIS MOVES THE REAL MOUSE AND TYPES ON THE REAL KEYBOARD for a few seconds.
// It needs:
//   - Chrome running on the browser-agent profile        (npm run launch)
//   - the driver built      (native/macos/browser-input/build.sh)
//   - Accessibility permission for the app running this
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
const os = require('os');
const http = require('http');
const path = require('path');
const CDP = require('chrome-remote-interface');

const { isRunning, debugPortForProfile } = require('../lib/launch');
const { connect, REPLY_GRACE_MS } = require('../lib/connect');
const { createExecutor } = require('../lib/execute');
const { openBrowser } = require('../lib/browser');
const { loadConfig } = require('../lib/config');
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
  #area   { display: block; margin: 60px; width: 320px; height: 90px; font-size: 16px; }
  #sel    { display: block; margin: 20px 60px; font-size: 16px; }
  #wide   { width: 4000px; height: 1px; }
  #spacer { height: 2400px; }
  #farbtn { display: block; margin: 60px; padding: 12px 24px; font-size: 16px; }
  /* Pinned to the window, 44 px tall, its lower half below the bottom edge:
     it cannot be scrolled into view, so only its top half can be clicked. */
  #cut    { position: fixed; left: 420px; bottom: -22px; height: 44px; padding: 0 24px; font-size: 16px; }
</style></head><body>
  <button id="btn">Near Button</button>
  <input id="inp" aria-label="Test field" value="old value">
  <textarea id="area" aria-label="Notes"></textarea>
  <select id="sel" aria-label="Fruit"><option>Apple</option><option>Banana</option><option>Cherry</option></select>
  <!-- A frame from the same site: its button is read and clicked like any other. -->
  <iframe id="fr" style="display:block;margin:20px 60px;border:4px solid teal;width:300px;height:80px"
    srcdoc="<body style='margin:12px'><button onclick='parent.__log.clicks.push(&quot;framebtn&quot;); parent.__log.clickY.push(0)'>Frame Button</button></body>"></iframe>
  <div id="wide"></div>
  <div id="spacer"></div>
  <button id="farbtn">Far Down Button</button>
  <button id="cut">Cut Off Button</button>
  <script>
    const log = window.__log = { clicks: [], clickY: [], keys: [], codes: [], moves: 0, wheels: 0, untrusted: 0 };
    const seen = (e) => { if (!e.isTrusted) log.untrusted++; };
    addEventListener('mousemove', (e) => { seen(e); log.moves++; }, true);
    addEventListener('wheel',     (e) => { seen(e); log.wheels++; }, { capture: true, passive: true });
    addEventListener('click',     (e) => { seen(e); log.clicks.push(e.target.id); log.clickY.push(e.clientY); }, true);
    addEventListener('keydown',   (e) => { seen(e); log.keys.push(e.key); log.codes.push(e.code); }, true);
  </script>
</body></html>`;

// A second page, for the tools that came with dialogs, tabs and files: a menu
// that opens on hover, buttons that ask a question, two fields, a file field,
// and a page that asks before it is left (window.guard).
const TOOLS_PAGE = `<!doctype html>
<html><head><meta charset="utf-8"><title>browser-agent tools test</title><style>
  html, body { margin: 0; }
  body { font: 16px/1.6 sans-serif; padding: 40px; }
  #menu { display: inline-block; position: relative; padding: 8px 16px; border: 1px solid #888; }
  #menu .items { display: none; position: absolute; left: 0; top: 100%; background: #fff; border: 1px solid #888; padding: 8px 16px; white-space: nowrap; }
  #menu:hover .items { display: block; }
  button, input { display: block; margin: 18px 0; font-size: 16px; }
</style></head><body>
  <div id="menu">Products<div class="items"><a href="#widgets" id="widgets">Widgets</a></div></div>
  <button id="ask">Delete everything</button>
  <button id="name">Change name</button>
  <input id="first" aria-label="First field">
  <input id="second" aria-label="Second field">
  <input type="file" id="file" aria-label="Attachment">
  <button id="pinch">Pinch target</button>
  <iframe id="terms" style="display:block;width:320px;height:120px;border:1px solid #888"
    srcdoc="<body style='font:14px sans-serif;margin:8px'>${Array.from({ length: 20 }, (_, i) => `<p>Clause ${i + 1}</p>`).join('')}</body>"></iframe>
  <p id="out">nothing yet</p>
  <script>
    const log = window.__tools = { untrusted: 0 };
    const seen = (e) => { if (!e.isTrusted) log.untrusted++; };
    for (const type of ['mousemove', 'mousedown', 'click', 'keydown', 'change', 'input']) addEventListener(type, seen, true);
    const out = (text) => { document.getElementById('out').textContent = text; };
    document.getElementById('ask').onclick = () => out('confirm -> ' + confirm('Delete everything?'));
    document.getElementById('name').onclick = () => out('prompt -> ' + JSON.stringify(prompt('Your name?', 'guest')));
    document.getElementById('widgets').onclick = (e) => { e.preventDefault(); out('clicked Widgets'); };
    document.getElementById('pinch').onclick = () => out('clicked the pinch target');
    document.getElementById('file').onchange = (e) => out('file -> ' + [...e.target.files].map(f => f.name + ':' + f.size).join(','));
    addEventListener('beforeunload', (e) => { if (window.guard) { e.preventDefault(); e.returnValue = ''; } });
  </script>
</body></html>`;

const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
// See the dropdown test.
const MENU_MOMENT_MS = 500;
const act = (verb, ref, args = {}) => ({ kind: 'action', verb, ref, args });

async function pageState(session) {
  const { result } = await session.client.Runtime.evaluate({
    expression: `JSON.stringify({
      log: window.__log,
      value: document.getElementById('inp').value,
      notes: document.getElementById('area').value,
      fruit: document.getElementById('sel').value,
      active: document.activeElement ? document.activeElement.id : null,
      focused: document.hasFocus(),
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
      innerHeight: window.innerHeight,
    })`,
    returnByValue: true,
  });
  return JSON.parse(result.value);
}

// Re-read until `ok(value)` holds. Between reads the page is given the chance
// to come to rest, judged by its own signals as the library judges it after an
// action (session.settle: lib/watch.js), so the test invents no timings of its
// own. Gives up after the allowance the library gives one answer from the
// browser. Returns the last value read either way.
async function until(read, ok, session) {
  const deadline = Date.now() + REPLY_GRACE_MS;
  for (;;) {
    const value = await read();
    if (ok(value) || Date.now() >= deadline) return value;
    await session.settle();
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

// true once OUR Chrome process is the frontmost app, judged by the executor's
// own input gate; otherwise the gate's reason (e.g. which app is in front).
async function chromeFrontmost(probe, pid) {
  try { await osExec.ensureInputSafe(probe, { pid, wait: false }); return true; }
  catch (err) { return err.message; }
}

// PID of the frontmost application as macOS itself reports it — an answer that
// does not come from the driver, to check the driver's against. Via the system's
// own `lsappinfo`; null when it can't be determined.
function frontmostPid() {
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
    return skip('the browser-input driver is not built', 'Build it: bash native/macos/browser-input/build.sh');
  }

  // A second connection to the driver that sends NO input: it answers the
  // permission check, brings Chrome forward, and reports where the real cursor
  // ended up.
  const probe = osExec.createInputClient(osExec.DEFAULT_BIN);
  await probe.init();
  const { trusted } = await probe.send({ op: 'axtrusted' });
  if (!trusted) {
    await probe.close();
    return skip('the driver is not allowed to send input', 'Grant Accessibility to the app running this.');
  }

  const cfg = loadConfig();
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end(req.url.startsWith('/tools') ? TOOLS_PAGE : FIXTURE);
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const fixtureUrl = `http://127.0.0.1:${server.address().port}/`;

  let session, exec, ran = false, zoomed = false, ourPid = null;
  try {
    // Chrome can be alive with zero tabs; connect() needs a page target.
    const pages = (await CDP.List({ port })).filter(t => t.type === 'page');
    if (!pages.length) await CDP.New({ port });
    session = await connect({ port });

    // The process id of the Chrome we are connected to, as that Chrome reports
    // it. All input below is tied to it: the executor's gate waits for this
    // process to be frontmost, and the driver refuses anything else.
    ourPid = await session.browserPid();
    await probe.send({ op: 'raise', pid: ourPid });
    const front = await until(() => chromeFrontmost(probe, ourPid), v => v === true, session);
    if (front !== true) {
      skip(`the browser-agent Chrome could not be brought to the front — ${front}`,
        'Wake and unlock the screen (a real mouse move or key press), then re-run.');
      return;
    }

    // Belt and braces: the system's own answer to "which process is in front"
    // must agree with the driver's — now, and before every action.
    const oursInFront = () => frontmostPid() === ourPid;
    if (!oursInFront()) {
      skip('macOS and the driver disagree about which app is in front',
        'Start Chrome with `npm run launch` and make sure no other window is in front, then re-run.');
      return;
    }

    console.log('\nreal-input integration tests (browser-input driver):');
    ran = true;
    const cdpInputUsed = watchCdpInput(session.client);
    // The test page is served from this computer, so local addresses are allowed
    // for this run (they are off by default; see lib/address.js).
    exec = createExecutor({ ...cfg.executor, allowLocalAddresses: true });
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
    // Wait for a scroll to come to rest: two equal readings in a row.
    const atRest = async (axis) => {
      let last = null;
      return until(state, s => { const still = s[axis] === last; last = s[axis]; return still; }, session);
    };

    await testAsync('navigate: the page loads, and the next key press reaches the page, not the address bar', async () => {
      // Through the executor, so the visible address-bar typing runs if it is
      // configured — that is what used to leave the keyboard focus up there.
      const obs = await run(act('navigate', null, { url: fixtureUrl }), await extract());
      assert.strictEqual(obs.status, 'ok', obs.error);
      const loaded = await until(state, s => s && s.log, session);
      assert.ok(loaded.focused, 'the page has the keyboard focus after loading');

      const press = await run(act('press', null, { key: 'ArrowDown' }), await extract());
      assert.strictEqual(press.status, 'ok', press.error);
      const st = await until(state, s => s.log.keys.includes('ArrowDown'), session);
      assert.ok(st.log.keys.includes('ArrowDown'), `the page did not receive the key (it saw ${JSON.stringify(st.log.keys)})`);
      await session.client.Runtime.evaluate({ expression: 'window.scrollTo(0, 0); window.__log.keys = []; window.__log.codes = []' });
      await atRest('scrollY');
    });

    await testAsync('scroll: a real wheel moves the page down, then back up', async () => {
      const before = (await state()).scrollY;
      const down = await run(act('scroll', null, { direction: 'down' }), await extract());
      assert.strictEqual(down.status, 'ok', down.error);
      const afterDown = await until(state, s => s.scrollY > before, session);
      assert.ok(afterDown.scrollY > before, `page did not scroll down (scrollY ${before} → ${afterDown.scrollY})`);
      assert.ok(afterDown.log.wheels > 0, 'the page saw no wheel events');

      const up = await run(act('scroll', null, { direction: 'up' }), await extract());
      assert.strictEqual(up.status, 'ok', up.error);
      const afterUp = await until(state, s => s.scrollY < afterDown.scrollY, session);
      assert.ok(afterUp.scrollY < afterDown.scrollY, `page did not scroll back up (scrollY ${afterDown.scrollY} → ${afterUp.scrollY})`);

      // Smooth scrolling keeps the page moving for a moment after the last wheel
      // event. Let it come to rest so the next test does not start on a page
      // that is still in motion.
      await atRest('scrollY');
    });

    await testAsync('scroll: right moves the page right, and left moves it back', async () => {
      const before = (await state()).scrollX;
      const right = await run(act('scroll', null, { direction: 'right' }), await extract());
      assert.strictEqual(right.status, 'ok', right.error);
      const afterRight = await until(state, s => s.scrollX > before, session);
      assert.ok(afterRight.scrollX > before, `page did not scroll right (scrollX ${before} → ${afterRight.scrollX})`);
      await atRest('scrollX');

      const left = await run(act('scroll', null, { direction: 'left' }), await extract());
      assert.strictEqual(left.status, 'ok', left.error);
      const afterLeft = await until(state, s => s.scrollX < afterRight.scrollX, session);
      assert.ok(afterLeft.scrollX < afterRight.scrollX, `page did not scroll back left (scrollX ${afterRight.scrollX} → ${afterLeft.scrollX})`);
      await session.client.Runtime.evaluate({ expression: 'window.scrollTo(0, 0)' });
      await atRest('scrollX');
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
      const st = await until(state, s => s.log.clicks.includes('btn'), session);
      assert.deepStrictEqual(st.log.clicks, ['btn'], 'exactly one click, on the button');
      assert.ok(st.log.moves > 1, `expected the cursor to travel across the page (page saw ${st.log.moves} mousemove events)`);

      // The physical cursor is now resting on the button.
      const fresh = element(await extract(), 'Near Button');
      const b = bboxOf(fresh);
      const topLeft = await osExec.pageToScreen(session, b.x, b.y, { inputClient: probe, pid: ourPid });
      const bottomRight = await osExec.pageToScreen(session, b.x + b.width, b.y + b.height, { inputClient: probe, pid: ourPid });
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
      const field = element(brief, 'Test field');
      assert.ok(field, 'text field not found in brief');
      await session.client.Runtime.evaluate({ expression: 'window.__log.keys = []; window.__log.codes = []' });
      const obs = await run(act('type', field.ref, { text: TEXT }), brief);
      assert.strictEqual(obs.status, 'ok', obs.error);
      const st = await until(state, s => s.value === TEXT, session);
      assert.strictEqual(st.value, TEXT, 'the old value was replaced by the typed text');
      assert.strictEqual(st.active, 'inp', 'the field holds focus');
      assert.ok(st.log.clicks.includes('inp'), 'focus came from a real click on the field');
      assert.ok(st.log.keys.length >= TEXT.length, 'each character arrived as its own key event');

      // Each character is the key that produces it, so the page sees that key's
      // own code — not one code for everything. (Which code a letter has depends
      // on the keyboard layout; that the space bar is "Space", and that different
      // letters come from different keys, does not.)
      const typed = st.log.keys.map((key, i) => ({ key, code: st.log.codes[i] })).filter(k => k.key.length === 1);
      const codeOf = (ch) => typed.find(k => k.key === ch)?.code;
      assert.strictEqual(codeOf(' '), 'Space');
      const letterCodes = new Set([...'helodriv'].map(codeOf));
      assert.strictEqual(letterCodes.size, 8, `8 different letters must come from 8 different keys (saw ${[...letterCodes].join(', ')})`);
    });

    await testAsync('type with clear:false appends instead of replacing', async () => {
      const brief = await extract();
      const field = element(brief, 'Test field');
      const obs = await run(act('type', field.ref, { text: '!', clear: false }), brief);
      assert.strictEqual(obs.status, 'ok', obs.error);
      const st = await until(state, s => s.value.length > TEXT.length, session);
      assert.strictEqual(st.value, TEXT + '!');
    });

    await testAsync('type: a line break is the Enter key — a new line in a multi-line field, refused in a single-line one', async () => {
      let brief = await extract();
      const notes = element(brief, 'Notes');
      assert.ok(notes, 'the multi-line field was not found in the brief');
      assert.strictEqual(notes.multiline, true, 'the listing marks it as multi-line');
      const obs = await run(act('type', notes.ref, { text: 'line one\nline two' }), brief);
      assert.strictEqual(obs.status, 'ok', obs.error);
      const st = await until(state, s => s.notes.includes('two'), session);
      assert.strictEqual(st.notes, 'line one\nline two');

      brief = await extract();
      const single = element(brief, 'Test field');
      const refused = await run(act('type', single.ref, { text: 'a\nb' }), brief);
      assert.strictEqual(refused.status, 'error');
      assert.match(refused.error, /line break/);
      assert.strictEqual((await state()).value, TEXT + '!', 'nothing was typed into the single-line field');
    });

    await testAsync('click: a button inside a frame is read, and the click lands on it', async () => {
      const brief = await extract();
      const inFrame = element(brief, 'Frame Button');
      assert.ok(inFrame, 'the button inside the frame is not in the brief');
      const obs = await run(act('click', inFrame.ref), brief);
      assert.strictEqual(obs.status, 'ok', obs.error);
      const st = await until(state, s => s.log.clicks.includes('framebtn'), session);
      assert.ok(st.log.clicks.includes('framebtn'), 'the frame\'s button did not receive the click');
    });

    await testAsync('dropdown: its choices are listed; click, arrow keys and Enter choose one', async () => {
      const brief = await extract();
      const fruit = element(brief, 'Fruit');
      assert.ok(fruit, 'the dropdown is not in the brief');
      assert.deepStrictEqual(fruit.options, ['Apple', 'Banana', 'Cherry']);
      assert.strictEqual(fruit.value, 'Apple');
      for (const step of [act('click', fruit.ref), act('press', null, { key: 'ArrowDown' }), act('press', null, { key: 'ArrowDown' }), act('press', null, { key: 'Enter' })]) {
        const obs = await run(step, brief);
        assert.strictEqual(obs.status, 'ok', obs.error);
        // The menu macOS draws for a dropdown needs a moment to open and to take
        // each key, and nothing on the page says when it is ready (the library
        // does not wait for it: the model is told the menu is open, and its next
        // turn comes later). So this test, sending keys back to back, gives it
        // one: a pause of the test's own, not a library setting.
        await new Promise(r => setTimeout(r, MENU_MOMENT_MS));
      }
      const st = await until(state, s => s.fruit === 'Cherry', session);
      assert.strictEqual(st.fruit, 'Cherry');
    });

    await testAsync('press: a real Enter key reaches the page', async () => {
      const obs = await run(act('press', null, { key: 'Enter' }), await extract());
      assert.strictEqual(obs.status, 'ok', obs.error);
      const st = await until(state, s => s.log.keys[s.log.keys.length - 1] === 'Enter', session);
      assert.strictEqual(st.log.keys[st.log.keys.length - 1], 'Enter');
    });

    await testAsync('click: a target far below the fold is brought into view, then really clicked', async () => {
      const brief = await extract();
      const far = element(brief, 'Far Down Button');
      assert.ok(far, 'Far Down Button not found in brief');
      const obs = await run(act('click', far.ref), brief);
      assert.strictEqual(obs.status, 'ok', obs.error);
      const st = await until(state, s => s.log.clicks.includes('farbtn'), session);
      assert.ok(st.log.clicks.includes('farbtn'), 'the far button was not clicked');
    });

    await testAsync('click: a button half cut off by the bottom edge is clicked on the half that shows', async () => {
      const brief = await extract();
      const cut = element(brief, 'Cut Off Button');
      assert.ok(cut, 'Cut Off Button not found in brief');
      const obs = await run(act('click', cut.ref), brief);
      assert.strictEqual(obs.status, 'ok', obs.error);
      const st = await until(state, s => s.log.clicks.includes('cut'), session);
      const at = st.log.clicks.lastIndexOf('cut');
      assert.ok(at >= 0, 'the cut-off button was not clicked');
      assert.ok(st.log.clickY[at] < st.innerHeight, `the click landed inside the window (y ${st.log.clickY[at]} of ${st.innerHeight})`);
      assert.ok(st.log.clickY[at] >= st.innerHeight - 22, 'on the visible half of the button');
    });

    await testAsync('click: at 125% page zoom the click still lands on its target', async () => {
      const zoom = async () => (await session.client.Page.getLayoutMetrics()).cssVisualViewport.zoom;
      const zoomKey = async (key) => {
        if (!oursInFront()) throw new Error('stopped: the browser-agent Chrome is no longer the frontmost app');
        await osExec.ensureInputSafe(probe, { pid: ourPid });
        await probe.send({ op: 'key', key, modifiers: ['cmd'], pid: ourPid });
      };
      const before = await zoom();
      zoomed = true;                      // reset in the finally block, whatever happens
      await zoomKey('=');
      await until(zoom, z => z > before, session);
      await zoomKey('=');
      const now = await until(zoom, z => z >= before * 1.2, session);
      assert.ok(now > before, `the page did not zoom in (zoom ${before} → ${now})`);

      await session.client.Runtime.evaluate({ expression: 'window.scrollTo(0, 0); window.__log.clicks = []; window.__log.clickY = []' });
      await atRest('scrollY');
      const brief = await extract();
      const btn = element(brief, 'Near Button');
      const obs = await run(act('click', btn.ref), brief);
      assert.strictEqual(obs.status, 'ok', obs.error);
      const st = await until(state, s => s.log.clicks.length > 0, session);
      assert.deepStrictEqual(st.log.clicks, ['btn'], `at zoom ${now} the click must land on the button`);
    });

    {
      await testAsync('the driver itself refuses input for a process that is not in front, or aimed outside its window', async () => {
        // Process 1 is never the frontmost app. Nothing may be sent.
        const keysBefore = (await state()).log.keys.length;
        await assert.rejects(() => probe.send({ op: 'key', key: 'a', pid: 1 }), (err) => err.code === 'not-frontmost');
        // The top-left corner of the screen is the menu bar, not our window.
        await assert.rejects(() => probe.send({ op: 'click', x: 2, y: 2, pid: ourPid }), (err) => err.code === 'not-over-window');
        assert.strictEqual((await state()).log.keys.length, keysBefore, 'no key reached the page');
      });

      await testAsync('the driver notices when another app comes to the front, and again when Chrome returns', async () => {
        // The same long-running driver process is asked throughout: its answer
        // used to freeze at whatever was in front when it started.
        assert.strictEqual((await probe.send({ op: 'frontapp' })).pid, ourPid);
        execFileSync('open', ['-a', 'Finder']);
        try {
          const away = await until(() => probe.send({ op: 'frontapp' }), f => f.pid !== ourPid, session);
          assert.notStrictEqual(away.pid, ourPid, 'the driver still believes Chrome is in front');
          assert.strictEqual(away.pid, frontmostPid(), 'the driver and macOS name the same process');
          // And it refuses to type for Chrome while Chrome is not in front.
          await assert.rejects(() => probe.send({ op: 'key', key: 'a', pid: ourPid }), (err) => err.code === 'not-frontmost');
          assert.match(await chromeFrontmost(probe, ourPid), /not the frontmost app/);
        } finally {
          await probe.send({ op: 'raise', pid: ourPid });
        }
        const back = await until(() => probe.send({ op: 'frontapp' }), f => f.pid === ourPid, session);
        assert.strictEqual(back.pid, ourPid, 'the driver did not notice Chrome coming back');
      });
    }

    await testAsync('refs last: two tool calls written from one page read both land, though the first changes the page', async () => {
      // Through the whole controller, as a host uses it. The first click makes
      // the page add a line at the top, which moves everything below it; the
      // second call was written before that happened, from the first listing.
      await session.client.Runtime.evaluate({ expression: `
        window.scrollTo(0, 0);
        document.getElementById('btn').addEventListener('click', () => {
          const p = document.createElement('p');
          p.textContent = 'The first click added this line.';
          p.style.margin = '60px';
          document.body.prepend(p);
        }, { once: true });` });
      await atRest('scrollY');
      const browser = await openBrowser({
        session, preflight: false,
        outputDir: fs.mkdtempSync(path.join(os.tmpdir(), 'browser-agent-input-')),
        config: { page: { allowLocalAddresses: true } },
      });
      try {
        const call = (name, args) => {
          if (!oursInFront()) throw new Error('stopped: the browser-agent Chrome is no longer the frontmost app');
          return browser.call({ id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
        };
        const first = await browser.observe();
        const refOf = (text, role, name) => {
          const m = new RegExp(`\\[(@e\\d+)\\]\\s+${role}\\s+"${name}"`).exec(text);
          assert.ok(m, `${role} "${name}" is not in the listing`);
          return m[1];
        };
        const near = refOf(first.text, 'button', 'Near Button');
        const field = refOf(first.text, 'textbox', 'Test field');
        const before = (await state()).log.clicks.length;

        const one = await call('click', { ref: near });
        assert.strictEqual(one.ok, true, one.content);
        assert.match(one.page.text, /The first click added this line\./, 'the page changed');
        assert.strictEqual(refOf(one.page.text, 'textbox', 'Test field'), field, 'the field is still the same ref in the new listing');
        assert.strictEqual(refOf(one.page.text, 'button', 'Near Button'), near);

        const two = await call('click', { ref: field });   // the ref from the FIRST listing
        assert.strictEqual(two.ok, true, two.content);
        const st = await until(state, s => s.active === 'inp', session);
        assert.strictEqual(st.active, 'inp', 'the second click landed on the field it named, where the field is now');
        assert.deepStrictEqual(st.log.clicks.slice(before), ['btn', 'inp'], 'two clicks: the button, then the field');
      } finally {
        await browser.close();
      }
    });

    await testAsync('every event the page received was real input, and none came over CDP', async () => {
      const st = await state();
      assert.strictEqual(st.log.untrusted, 0, 'the page saw untrusted events');
      assert.deepStrictEqual(cdpInputUsed, [], 'the CDP Input domain was used');
    });
    // ── Dialogs, hover, key combinations, files and tabs, through the whole
    // controller, on the tools page. ──
    const toolsUrl = `${fixtureUrl}tools`;
    const toolsState = async () => {
      const { result } = await session.client.Runtime.evaluate({
        expression: `JSON.stringify({ out: document.getElementById('out')?.textContent, active: document.activeElement?.id || null,
          first: document.getElementById('first')?.value, untrusted: window.__tools?.untrusted, path: location.pathname })`,
        returnByValue: true,
      });
      return JSON.parse(result.value);
    };
    await session.client.Page.navigate({ url: toolsUrl });
    await until(toolsState, s => s.out === 'nothing yet', session);
    const uploads = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-agent-uploads-'));
    fs.writeFileSync(path.join(uploads, 'note.txt'), 'hello upload\n');
    const tools = await openBrowser({
      session, preflight: false,
      outputDir: fs.mkdtempSync(path.join(os.tmpdir(), 'browser-agent-input-')),
      config: { page: { allowLocalAddresses: true }, upload: { dir: uploads } },
    });
    const use = (name, args = {}) => {
      if (!oursInFront()) throw new Error('stopped: the browser-agent Chrome is no longer the frontmost app');
      return tools.call({ id: `call_${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
    };
    const refIn = (text, role, name) => {
      const m = new RegExp(`\\[(@e\\d+)\\] ${role} "${name}"`).exec(text);
      assert.ok(m, `${role} "${name}" is not in the listing:\n${text}`);
      return m[1];
    };
    try {
      await testAsync('dialogs: a real click opens a confirmation, and answer_dialog answers it with the real keyboard', async () => {
        const page = await tools.observe();
        const clicked = await use('click', { ref: refIn(page.text, 'button', 'Delete everything') });
        assert.strictEqual(clicked.ok, true, clicked.content);
        assert.strictEqual(clicked.page?.dialog?.type, 'confirm', clicked.content);
        assert.match(clicked.page.text, /a question to confirm: "Delete everything\?"/);
        const answered = await use('answer_dialog', { accept: false });
        assert.strictEqual(answered.ok, true, answered.content);
        assert.match(answered.summary, /answered the dialog: Cancel/);
        assert.strictEqual((await toolsState()).out, 'confirm -> false');
      });

      await testAsync('dialogs: a question is answered with typed text, then OK', async () => {
        const page = await tools.observe();
        const clicked = await use('click', { ref: refIn(page.text, 'button', 'Change name') });
        assert.strictEqual(clicked.page?.dialog?.type, 'prompt', clicked.content);
        const answered = await use('answer_dialog', { accept: true, text: 'Ada Lovelace' });
        assert.strictEqual(answered.ok, true, answered.content);
        assert.match(answered.summary, /OK, with "Ada Lovelace"/);
        assert.strictEqual((await toolsState()).out, 'prompt -> "Ada Lovelace"');
      });

      await testAsync('hover: the real pointer rests on a menu, the menu opens, and its item can then be clicked', async () => {
        const page = await tools.observe();
        assert.ok(!/link "Widgets"/.test(page.text), 'the menu is closed to begin with');
        const hovered = await use('hover', { ref: page.text.match(/\[(@t\d+)\] "Products"/)?.[1] });
        assert.strictEqual(hovered.ok, true, hovered.content);
        const widgets = refIn(hovered.page.text, 'link', 'Widgets');
        const clicked = await use('click', { ref: widgets });
        assert.strictEqual(clicked.ok, true, clicked.content);
        assert.strictEqual((await until(toolsState, s => s.out === 'clicked Widgets', session)).out, 'clicked Widgets');
      });

      await testAsync('keys: Shift+Tab moves back a field; Command+a selects all; a command to Chrome is refused', async () => {
        const page = await tools.observe();
        assert.strictEqual((await use('type', { ref: refIn(page.text, 'textbox', 'First field'), text: 'one' })).ok, true);
        assert.strictEqual((await use('type', { ref: refIn(page.text, 'textbox', 'Second field'), text: 'two' })).ok, true);
        const back = await use('press', { key: 'Tab', modifiers: ['Shift'] });
        assert.strictEqual(back.ok, true, back.content);
        assert.strictEqual((await until(toolsState, s => s.active === 'first', session)).active, 'first');
        assert.strictEqual((await use('press', { key: 'a', modifiers: ['Command'] })).ok, true);
        assert.strictEqual((await use('press', { key: 'Backspace' })).ok, true);
        assert.strictEqual((await until(toolsState, s => s.first === '', session)).first, '', 'select all, then delete, emptied the field');
        const quit = await use('press', { key: 'q', modifiers: ['Command'] });
        assert.strictEqual(quit.ok, false);
        assert.match(quit.content, /not to the page/);
        assert.ok(await session.browserPid(), 'Chrome is still running');
      });

      await testAsync('upload: a real click on a file field, and the file from the upload folder is given', async () => {
        const page = await tools.observe();
        const field = refIn(page.text, 'button', 'Attachment');
        const given = await use('upload_file', { ref: field, file: 'note.txt' });
        assert.strictEqual(given.ok, true, given.content);
        assert.match(given.summary, /gave "note\.txt" to/);
        assert.strictEqual((await until(toolsState, s => s.out.startsWith('file'), session)).out, 'file -> note.txt:13');
        const outside = await use('upload_file', { ref: field, file: '../../etc/hosts' });
        assert.strictEqual(outside.ok, false);
        assert.match(outside.content, /not in the upload folder|no file/);
      });

      await testAsync('scroll with a ref inside a frame scrolls the frame, not the page', async () => {
        const page = await tools.observe();
        assert.match(page.text, /\(more of this frame below: scroll down with one of its refs\)/);
        const clause = page.text.match(/\[(@t\d+)\] "Clause 1"/)?.[1];
        assert.ok(clause, page.text);
        const pageY = async () => (await session.client.Runtime.evaluate({ expression: 'window.scrollY', returnByValue: true })).result.value;
        const frameY = async () => (await session.client.Runtime.evaluate({ expression: 'document.getElementById("terms").contentWindow.scrollY', returnByValue: true })).result.value;
        const before = await pageY();
        const scrolled = await use('scroll', { ref: clause, direction: 'down' });
        assert.strictEqual(scrolled.ok, true, scrolled.content);
        assert.ok((await until(frameY, y => y > 0, session)) > 0, 'the frame scrolled');
        assert.strictEqual(await pageY(), before, 'the page did not');
        assert.match(scrolled.page.text, /\(more of this frame above/);
      });

      await testAsync('pinch-zoom: a real click still lands on its target', async () => {
        await session.client.Runtime.evaluate({ expression: 'window.scrollTo(0, 0)' });
        await session.client.Emulation.setPageScaleFactor({ pageScaleFactor: 1.6 });
        try {
          await new Promise(r => setTimeout(r, 300));
          const page = await tools.observe();
          const clicked = await use('click', { ref: refIn(page.text, 'button', 'Pinch target') });
          assert.strictEqual(clicked.ok, true, clicked.content);
          assert.strictEqual((await until(toolsState, s => s.out === 'clicked the pinch target', session)).out, 'clicked the pinch target');
        } finally {
          await session.client.Emulation.setPageScaleFactor({ pageScaleFactor: 1 });
        }
      });

      await testAsync('every event the tools page received was real input', async () => {
        assert.strictEqual((await toolsState()).untrusted, 0);
      });

      await testAsync('tabs: list the tabs, switch to a second one, and close it again', async () => {
        const second = await CDP.New({ port, url: `${toolsUrl}-second` });
        try {
          await new Promise(r => setTimeout(r, 500));
          const listed = await use('list_tabs');
          assert.strictEqual(listed.ok, true, listed.content);
          const line = listed.summary.split('\n').find(l => l.includes('/tools-second'));
          assert.ok(line && !line.startsWith('*'), `the new tab is listed, and not the one being read:\n${listed.summary}`);
          const number = Number(line.match(/tab (\d+)/)[1]);
          const moved = await use('switch_tab', { tab: number });
          assert.strictEqual(moved.ok, true, moved.content);
          assert.match(moved.page.text, /\/tools-second/);
          const closed = await use('close_tab', { tab: number });
          assert.strictEqual(closed.ok, true, closed.content);
          assert.match(closed.summary, /closed tab \d+, and moved to tab \d+/);
          assert.ok(!(await CDP.List({ port })).some(t => t.id === second.id), 'the tab is gone');
        } finally {
          if ((await CDP.List({ port })).some(t => t.id === second.id)) await CDP.Close({ port, id: second.id });
        }
      });

      await testAsync('"leave this page?": navigate stops at the question, and Leave lets it go on', async () => {
        await tools.observe();
        await session.client.Runtime.evaluate({ expression: 'window.guard = true' });
        const asked = await use('navigate', { url: fixtureUrl });
        assert.strictEqual(asked.page?.dialog?.type, 'beforeunload', asked.content);
        const left = await use('answer_dialog', { accept: true });
        assert.strictEqual(left.ok, true, left.content);
        assert.match(left.summary, /answered the dialog: Leave/);
        assert.strictEqual((await until(toolsState, s => s.path === '/', session)).path, '/', 'the browser went on to the page asked for');
      });
    } finally {
      await tools.close();
    }

  } finally {
    // Chrome remembers zoom per site, so put it back (Cmd+0) — but only by
    // sending a key to our own Chrome; the driver refuses otherwise.
    if (zoomed && ourPid) {
      try {
        await probe.send({ op: 'raise', pid: ourPid });
        await osExec.ensureInputSafe(probe, { pid: ourPid });
        await probe.send({ op: 'key', key: '0', modifiers: ['cmd'], pid: ourPid });
      } catch (err) {
        console.error(`  (could not reset the page zoom: ${err.message} — press Cmd+0 in the test Chrome)`);
      }
    }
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
