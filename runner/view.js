'use strict';

// A page for watching a run from a phone on the same Wi-Fi: pictures of this
// Mac's screen, a few a second, and the run's latest steps, and one control: an
// emergency Stop. Stopping is the only thing it can do — it cannot start a run,
// answer a question or make the browser act — so the worst anyone holding the
// key can do with it is stop a run. Everything else stays with the start page,
// which is reachable from this computer only.
//
// It is the one part of the runner that is reachable from other devices, so:
//   - it is off unless VIEW_PORT is set;
//   - every request must carry a key, kept in ~/.browser-agent/view-key (only
//     this account can read it) so the address stays the same between starts;
//   - the screen is captured only while a run is going and someone has the
//     page open. With no run going it shows nothing of the screen.
// It is plain HTTP: anyone on the same network who sees the traffic sees the
// pictures and the key. Fine on a home network, not on a shared one.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');
const { COLORS, GROUND, BODY, EYES } = require('../lib/faces');

const KEY_FILE = path.join(os.homedir(), '.browser-agent', 'view-key');
const FRAME_WIDTH = 1280;     // pixels across; enough for a phone, small over Wi-Fi
const FRAME_FRESH_MS = 350;   // a picture younger than this is given again, not retaken

// The key in the file, or a new one written there.
function viewKey(file = KEY_FILE) {
  try {
    const key = fs.readFileSync(file, 'utf8').trim();
    if (/^[0-9a-f]{32,}$/.test(key)) return key;
  } catch { /* none yet */ }
  const key = crypto.randomBytes(20).toString('hex');
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${key}\n`, { mode: 0o600 });
  return key;
}

// This Mac's address on the local network, for the address to print.
function lanAddress() {
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    if (!/^en\d/.test(name)) continue;
    const v4 = (list || []).find(a => a.family === 'IPv4' && !a.internal);
    if (v4) return v4.address;
  }
  return null;
}

// Whether the key given is the key. Both are hashed first and the hashes
// compared in constant time: two hashes are always the same length, so no key
// of any length or characters can make the comparison itself fail. (Comparing
// the keys directly threw on a wrong key of the same length in characters but
// not in bytes, and that one request, from anyone on the network, ended the
// server and the run in it.)
const hashed = (text) => crypto.createHash('sha256').update(text).digest();
const sameKey = (given, key) => typeof given === 'string' && crypto.timingSafeEqual(hashed(given), hashed(key));

// One picture of the main display, pointer included, shrunk to FRAME_WIDTH.
// The capture runs as the process that started the server, so the Terminal it
// was started from needs Screen Recording permission. The two programs work on
// files, which are removed as soon as the picture is read: a picture of the
// screen is not left on the disk between requests, or after the server.
function captureScreen(dir) {
  const raw = path.join(dir, 'screen.jpg');
  const small = path.join(dir, 'small.jpg');
  const run = (cmd, args) => new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout: 10000 }, (err) => (err ? reject(err) : resolve())));
  return run('/usr/sbin/screencapture', ['-x', '-C', '-m', '-t', 'jpg', raw])
    .then(() => run('/usr/bin/sips', ['-Z', String(FRAME_WIDTH), '-s', 'formatOptions', '60', raw, '--out', small]))
    .then(() => fs.readFileSync(small))
    .finally(() => { for (const file of [raw, small]) fs.rmSync(file, { force: true }); });
}

// `watch()` says what the run is doing: { running, lines, question, face, says }.
// `face` is a name in lib/faces.js and `says` its words; both can be left out.
// `capture` is replaceable for tests.
function createViewServer({ key, watch, capture, stop } = {}) {
  if (!key) throw new Error('the view page needs a key');
  // The folder the capture programs work in: made when the first picture is
  // taken, and removed when the server closes or the process ends.
  let dir = null;
  const grab = capture || (() => captureScreen(dir ??= fs.mkdtempSync(path.join(os.tmpdir(), 'ba-view-'))));
  const removeDir = () => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); };
  let frame = null;        // { at, bytes }
  let taking = null;       // the capture under way, shared by everyone asking

  const latestFrame = async () => {
    if (frame && Date.now() - frame.at < FRAME_FRESH_MS) return frame.bytes;
    if (!taking) {
      taking = grab()
        .then(bytes => { frame = { at: Date.now(), bytes }; return bytes; })
        .finally(() => { taking = null; });
    }
    return taking;
  };

  const answer = async (req, res) => {
    const send = (status, type, body) => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
      res.end(body);
    };
    let url;
    try { url = new URL(req.url, 'http://view'); } catch { return send(400, 'text/plain', 'not an address this page has'); }
    const stopping = req.method === 'POST' && url.pathname === '/stop';
    if (req.method !== 'GET' && !stopping) return send(405, 'text/plain', 'this page can only show, and stop a run');
    if (!sameKey(url.searchParams.get('k'), key)) return send(403, 'text/plain', 'Open the address browser-agent printed, with its key.');
    if (stopping) {
      req.resume();
      const was = !!watch().running;
      if (was) stop?.();
      return send(200, 'application/json', JSON.stringify({ stopped: was }));
    }

    const now = watch();
    if (url.pathname === '/') return send(200, 'text/html; charset=utf-8', PAGE);
    if (url.pathname === '/status') {
      return send(200, 'application/json', JSON.stringify({
        running: !!now.running,
        question: now.question || null,
        face: now.face || 'working',
        says: now.says || null,
        lines: (now.lines || []).slice(-12),
      }));
    }
    // What the model was given, and its scratchpad: the note on every step.
    if (url.pathname === '/prompt') {
      return send(200, 'application/json', JSON.stringify({ id: now.id ?? null, prompt: now.prompt || null }));
    }
    if (url.pathname === '/notes') {
      // `from` and `next` count every note of the run, the ones already let go included.
      const notes = now.notes || [];
      const base = now.notesFrom || 0;
      const from = Math.max(base, Number(url.searchParams.get('from')) || 0);
      return send(200, 'application/json', JSON.stringify({ id: now.id ?? null, finishLine: now.finishLine || null, notes: notes.slice(Math.min(notes.length, from - base)), next: base + notes.length }));
    }
    if (url.pathname === '/frame.jpg') {
      if (!now.running) return send(409, 'text/plain', 'no run is going');
      try { return send(200, 'image/jpeg', await latestFrame()); }
      catch (err) { return send(503, 'text/plain', `could not take a picture of the screen: ${err?.message || err}`); }
    }
    return send(404, 'text/plain', 'not found');
  };

  // Whatever a request holds, it gets an answer and nothing more. Nothing that
  // goes wrong in answering one may end the process: it has a run going in it,
  // and this is the one server other devices can reach.
  const server = http.createServer((req, res) => {
    answer(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end();
    });
  });
  process.once('exit', removeDir);
  server.on('close', () => { process.removeListener('exit', removeDir); removeDir(); });
  return server;
}

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Browser Agent · watch</title>
<style>
  body { margin: 0; background: #061a1e; color: #d5e4e6; font: 14px/1.4 -apple-system, system-ui, sans-serif; }
  #top { display: flex; align-items: center; gap: 12px; padding: 12px; }
  /* The face: the logo, whose eyes show what the run is doing (lib/faces.js). */
  #face { width: 52px; height: 52px; flex: none; }
  #eyes { transform-box: fill-box; transform-origin: center; transition: transform .08s ease-in; }
  .shut #eyes { transform: scaleY(.07); }
  #state { font-weight: 600; font-size: 16px; color: #a9c3c7; }
  #state.on { color: #fff; }
  #ask { margin: 0 12px 10px; padding: 10px; border: 1px solid ${COLORS.ground}; border-radius: 8px; }
  #stop { margin: 0 12px 10px; width: calc(100% - 24px); padding: 12px; font: inherit; font-weight: 700; color: white; background: #c62828; border: 0; border-radius: 8px; }
  img { display: block; width: 100%; height: auto; background: #000; }
  pre { margin: 0; padding: 10px 12px; font: 11px/1.45 ui-monospace, Menlo, monospace; white-space: pre-wrap; word-break: break-word; color: #a9c3c7; }
  nav { display: flex; position: sticky; top: 0; background: #061a1e; border-bottom: 1px solid #17383f; z-index: 1; }
  nav button { flex: 1; padding: 10px 0; font: inherit; font-weight: 600; color: #86a2a7; background: none; border: 0; border-bottom: 2px solid transparent; }
  nav button.on { color: #fff; border-bottom-color: ${COLORS.ground}; }
  h2 { margin: 14px 12px 6px; font-size: 13px; color: #fff; }
  .note { margin: 0 12px; padding: 8px 0; border-bottom: 1px solid #17383f; }
  .note b { color: ${COLORS.ground}; font-weight: 600; }
  .note .what { color: #86a2a7; font-family: ui-monospace, Menlo, monospace; font-size: 11px; word-break: break-all; }
  #finish { margin: 10px 12px; padding: 8px 10px; border: 1px solid #2a525a; border-radius: 8px; }
  @media (prefers-reduced-motion: reduce) { #eyes { transition: none; } .shut #eyes { transform: none; } }
  [hidden] { display: none !important; }
</style>
<nav><button id="tab-watch" class="on">Watch</button><button id="tab-prompt">Prompt</button><button id="tab-notes">Notes</button></nav>
<div id="top">
  <svg id="face" viewBox="0 0 512 512" aria-hidden="true"><path fill="${COLORS.ground}" d="${GROUND}"/><path fill="${COLORS.body}" d="${BODY}"/><path id="eyes" fill="${COLORS.ground}" d="${EYES.working}"/></svg>
  <div id="state" role="status">Connecting…</div>
</div>
<div id="ask" hidden></div>
<button id="stop" hidden>Stop the run</button>
<section id="watch">
  <img id="screen" alt="The Mac's screen" hidden>
  <pre id="log"></pre>
</section>
<section id="prompt" hidden>
  <h2>The goal</h2><pre id="goal"></pre>
  <h2>The opening message</h2><pre id="opening"></pre>
  <h2>The standing instructions</h2><pre id="instructions"></pre>
</section>
<section id="notes" hidden>
  <div id="finish"></div>
  <div id="noteList"></div>
</section>
<script>
  const key = new URLSearchParams(location.search).get('k');
  const $ = (id) => document.getElementById(id);
  let running = false, shown = null, waiting = false;

  // The face for what the run is doing, behind a blink.
  const EYES = ${JSON.stringify(EYES)};
  let looks = 'working';
  function look(name) {
    if (name === looks || !EYES[name]) return;
    looks = name;
    $('face').classList.add('shut');
    setTimeout(() => { $('eyes').setAttribute('d', EYES[looks]); $('face').classList.remove('shut'); }, 90);
  }

  async function status() {
    try {
      const res = await fetch('/status?k=' + encodeURIComponent(key), { cache: 'no-store' });
      const s = await res.json();
      running = s.running;
      const says = s.says || (s.running ? 'A run is going' : 'No run is going. The screen shows here while one is.');
      if ($('state').textContent !== says) $('state').textContent = says;
      look(s.face);
      $('state').className = s.running ? 'on' : '';
      $('stop').hidden = !s.running;
      $('ask').hidden = !s.question;
      $('ask').textContent = s.question ? 'The model asks (answer on the Mac): ' + s.question : '';
      $('log').textContent = s.lines.join('\\n');
      if (!s.running) $('screen').hidden = true;
      if (s.running && !waiting) frame();
    } catch { $('state').textContent = 'Lost touch with browser-agent on the Mac.'; }
    setTimeout(status, running && !document.hidden ? 1000 : 2000);
  }

  // The next picture is asked for once the last one has arrived.
  async function frame() {
    if (!running) { waiting = false; return; }
    waiting = true;
    try {
      const res = await fetch('/frame.jpg?k=' + encodeURIComponent(key) + '&n=' + Date.now(), { cache: 'no-store' });
      if (res.ok) {
        const url = URL.createObjectURL(await res.blob());
        $('screen').src = url;
        $('screen').hidden = false;
        if (shown) URL.revokeObjectURL(shown);
        shown = url;
      }
    } catch {}
    setTimeout(frame, document.hidden ? 2000 : 150);
  }

  // Tabs: what the screen shows, what the model was given, and its notes.
  let tab = 'watch', promptOf = null, notesOf = null, noteNext = 0;
  for (const name of ['watch', 'prompt', 'notes']) {
    $('tab-' + name).onclick = () => {
      tab = name;
      for (const other of ['watch', 'prompt', 'notes']) {
        $(other).hidden = other !== name;
        $('tab-' + other).className = other === name ? 'on' : '';
      }
      if (name === 'prompt') loadPrompt();
      if (name === 'notes') loadNotes();
    };
  }
  async function loadPrompt() {
    try {
      const res = await fetch('/prompt?k=' + encodeURIComponent(key), { cache: 'no-store' });
      const { id, prompt } = await res.json();
      if (id === promptOf && prompt) return;
      promptOf = prompt ? id : null;
      $('goal').textContent = prompt ? prompt.goal : 'No run has started since browser-agent was started.';
      $('opening').textContent = prompt ? prompt.opening : '';
      $('instructions').textContent = prompt ? prompt.instructions : '';
    } catch {}
  }
  async function loadNotes() {
    try {
      const res = await fetch('/notes?k=' + encodeURIComponent(key) + '&from=' + noteNext, { cache: 'no-store' });
      const s = await res.json();
      if (s.id !== notesOf) { notesOf = s.id; noteNext = 0; $('noteList').textContent = ''; if (s.next) return loadNotes(); }
      $('finish').textContent = s.finishLine ? 'Finish line: ' + s.finishLine : 'No finish line set yet.';
      for (const n of s.notes) {
        const div = document.createElement('div');
        div.className = 'note';
        const head = document.createElement('b');
        head.textContent = 'Turn ' + n.turn + (n.tool ? ' · ' + n.tool : ' · said');
        div.append(head);
        if (n.what) { const w = document.createElement('div'); w.className = 'what'; w.textContent = n.what; div.append(w); }
        if (n.memo) { const m = document.createElement('div'); m.textContent = n.memo; div.append(m); }
        $('noteList').prepend(div);   // newest first
      }
      noteNext = s.next;
    } catch {}
  }
  setInterval(() => { if (tab === 'notes') loadNotes(); if (tab === 'prompt' && !promptOf) loadPrompt(); }, 3000);

  // The one control: stop the run, after a confirming tap.
  $('stop').onclick = async () => {
    if (!confirm('Stop the run now?')) return;
    $('stop').disabled = true;
    try { await fetch('/stop?k=' + encodeURIComponent(key), { method: 'POST' }); } catch {}
    $('stop').disabled = false;
  };

  status();
</script>
`;

module.exports = { createViewServer, viewKey, lanAddress };
