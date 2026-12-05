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

const sameKey = (given, key) => {
  if (typeof given !== 'string' || given.length !== key.length) return false;
  return crypto.timingSafeEqual(Buffer.from(given), Buffer.from(key));
};

// One picture of the main display, pointer included, shrunk to FRAME_WIDTH.
// The capture runs as the process that started the server, so the Terminal it
// was started from needs Screen Recording permission.
function captureScreen(dir) {
  const raw = path.join(dir, 'screen.jpg');
  const small = path.join(dir, 'small.jpg');
  const run = (cmd, args) => new Promise((resolve, reject) =>
    execFile(cmd, args, { timeout: 10000 }, (err) => (err ? reject(err) : resolve())));
  return run('/usr/sbin/screencapture', ['-x', '-C', '-m', '-t', 'jpg', raw])
    .then(() => run('/usr/bin/sips', ['-Z', String(FRAME_WIDTH), '-s', 'formatOptions', '60', raw, '--out', small]))
    .then(() => fs.readFileSync(small));
}

// `watch()` says what the run is doing: { running, lines, question }.
// `capture` is replaceable for tests.
function createViewServer({ key, watch, capture, stop } = {}) {
  if (!key) throw new Error('the view page needs a key');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ba-view-'));
  const grab = capture || (() => captureScreen(dir));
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

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://view');
    const send = (status, type, body) => {
      res.writeHead(status, { 'content-type': type, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' });
      res.end(body);
    };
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
        lines: (now.lines || []).slice(-12),
      }));
    }
    if (url.pathname === '/frame.jpg') {
      if (!now.running) return send(409, 'text/plain', 'no run is going');
      try { return send(200, 'image/jpeg', await latestFrame()); }
      catch (err) { return send(503, 'text/plain', `could not take a picture of the screen: ${err?.message || err}`); }
    }
    return send(404, 'text/plain', 'not found');
  });
  server.on('close', () => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* already gone */ } });
  return server;
}

const PAGE = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Browser Agent · watch</title>
<style>
  body { margin: 0; background: #111; color: #ddd; font: 14px/1.4 -apple-system, system-ui, sans-serif; }
  #state { padding: 10px 12px; font-weight: 600; }
  #state.on { color: #7fd17f; }
  #ask { margin: 0 12px 10px; padding: 10px; border: 1px solid #2f6fed; border-radius: 8px; }
  #stop { margin: 0 12px 10px; width: calc(100% - 24px); padding: 12px; font: inherit; font-weight: 700; color: white; background: #c62828; border: 0; border-radius: 8px; }
  img { display: block; width: 100%; height: auto; background: #000; }
  pre { margin: 0; padding: 10px 12px; font: 11px/1.45 ui-monospace, Menlo, monospace; white-space: pre-wrap; word-break: break-word; color: #aaa; }
  [hidden] { display: none !important; }
</style>
<div id="state">Connecting…</div>
<div id="ask" hidden></div>
<button id="stop" hidden>Stop the run</button>
<img id="screen" alt="The Mac's screen" hidden>
<pre id="log"></pre>
<script>
  const key = new URLSearchParams(location.search).get('k');
  const $ = (id) => document.getElementById(id);
  let running = false, shown = null, waiting = false;

  async function status() {
    try {
      const res = await fetch('/status?k=' + encodeURIComponent(key), { cache: 'no-store' });
      const s = await res.json();
      running = s.running;
      $('state').textContent = s.running ? 'A run is going' : 'No run is going. The screen shows here while one is.';
      $('state').className = s.running ? 'on' : '';
      $('stop').hidden = !s.running;
      $('ask').hidden = !s.question;
      $('ask').textContent = s.question ? 'The model asks (answer on the Mac): ' + s.question : '';
      $('log').textContent = s.lines.join('\\n');
      if (!s.running) $('screen').hidden = true;
      if (s.running && !waiting) frame();
    } catch { $('state').textContent = 'Lost touch with browser-agent on the Mac.'; }
    setTimeout(status, 2000);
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

module.exports = { createViewServer, viewKey, lanAddress, KEY_FILE };
