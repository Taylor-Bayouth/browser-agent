'use strict';

// The menu bar icon for a run: `browser-input --status` (see "Status icon" in
// native/macos/browser-input/main.swift). It shows that a run is going and what
// it is doing, and has a Stop item.
//
// Best-effort throughout: a driver built before the icon existed, a missing
// binary or a process that dies only means no icon. The run never waits on it
// for more than READY_MS (1.5 s).

const { spawn } = require('child_process');

const READY_MS = 1500;

class StatusIcon {
  // Start the icon. Resolves to a StatusIcon, or null when there is none.
  //   binPath   the browser-input binary
  //   goal      shown at the top of its menu
  //   onStop    () => void, when Stop is chosen
  static open(binPath, { goal, onStop } = {}) {
    if (!binPath) return Promise.resolve(null);
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(binPath, ['--status'], { stdio: ['pipe', 'pipe', 'ignore'] });
      } catch {
        resolve(null);
        return;
      }
      let ready = false;
      let buffer = '';
      const giveUp = () => {
        if (ready) return;
        ready = true;   // settled
        try { child.kill(); } catch {}
        resolve(null);
      };
      const timer = setTimeout(giveUp, READY_MS);
      child.on('error', () => { clearTimeout(timer); giveUp(); });
      child.on('exit', () => { clearTimeout(timer); giveUp(); });
      child.stdin.on('error', () => {});   // it went away: nothing to tell it
      child.stdout.on('data', (chunk) => {
        buffer += chunk;
        let nl;
        while ((nl = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          let msg;
          try { msg = JSON.parse(line); } catch { continue; }
          if (!ready) {
            clearTimeout(timer);
            // Anything but "ready" means there is no icon. (A driver built
            // before the icon ignores --status and says nothing at all: the
            // wait for it ends after READY_MS.)
            if (msg?.status !== 'ready') { giveUp(); return; }
            ready = true;
            const icon = new StatusIcon(child);
            icon.set({ goal, state: 'working' });
            resolve(icon);
          } else if (msg?.event === 'stop') {
            try { onStop?.(); } catch { /* not the icon's concern */ }
          }
        }
      });
    });
  }

  constructor(child) {
    this._child = child;
    this._last = null;
    this._closed = false;
  }

  // What the icon shows: { goal?, state, detail?, badge? }. state is one of
  // working, asking, waiting, away. Sent only when it changed.
  set(status) {
    if (this._closed) return;
    const line = JSON.stringify(status);
    if (line === this._last) return;
    this._last = line;
    try { this._child.stdin.write(`${line}\n`); } catch {}
  }

  // Take the icon away: closing its input ends it.
  close() {
    if (this._closed) return;
    this._closed = true;
    try { this._child.stdin.end(); } catch {}
    const child = this._child;
    setTimeout(() => { try { child.kill(); } catch {} }, 1000).unref();
  }
}

// What the icon says for the run's state. `hold` is the browser's holdState()
// (why input is being held back, or null); `asking` whether the run is waiting
// for the person's answer.
function iconStatus({ hold, asking, turn }) {
  if (asking) return { state: 'asking', detail: 'Waiting for your answer to its question' };
  if (hold?.reason === 'away') {
    const s = hold.secondsLeft;
    return {
      state: 'away',
      detail: `Put away while you use the Mac: back ${s} s after you stop`,
      badge: `${s}s`,
    };
  }
  if (hold?.reason === 'user-active') return { state: 'waiting', detail: 'Waiting: you are using the mouse or keyboard' };
  if (hold?.reason === 'not-frontmost') return { state: 'waiting', detail: 'Waiting for its Chrome window to be in front' };
  return { state: 'working', detail: turn ? `Working (turn ${turn})` : 'Working' };
}

module.exports = { StatusIcon, iconStatus, READY_MS };
