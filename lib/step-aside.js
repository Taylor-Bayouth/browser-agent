'use strict';

// Step aside: get the agent's Chrome out of a person's way while they use the
// Mac, and bring it back once they have stopped.
//
// While on, it asks the input driver every `pollMs` how long it has been since
// the person last touched the mouse or keyboard (the driver leaves out the
// agent's own input). As soon as they have:
//   1. `hide()` is called (the controller minimizes the window), and
//   2. `away` is true: the controller's calls and the input gate wait.
// Once the person has been quiet for `resumeAfterMs`, `restore()` is called
// (the window is restored, made to fill the screen, and brought to the front),
// `away` goes back to false, and everything that waited carries on.
//
// While the agent waits for the person (a question, a page to sign in on) the
// browser is theirs: from pause() to resume() it is neither put away nor brought
// back, whatever they do.
//
// Settings: executor.stepAsideOnUserInput and executor.stepAsideResumeSeconds.
// CLI: browser-agent --step-aside, --step-aside-seconds <n>.

// Input this recent counts as the person using the Mac. Long enough that a poll
// never misses it, short enough that input from before the run (the Enter that
// started it) does not count.
const ACTIVE_WITHIN_MS = 1000;
const POLL_MS = 250;

class StepAside {
  constructor({ idle, hide, restore, resumeAfterMs, pollMs = POLL_MS, activeWithinMs = ACTIVE_WITHIN_MS, log = () => {}, now = Date.now }) {
    this._idle = idle;
    this._hide = hide;
    this._restore = restore;
    this._resumeAfterMs = resumeAfterMs;
    this._pollMs = pollMs;
    this._activeWithinMs = activeWithinMs;
    this._log = log;
    this._now = now;
    this._away = false;
    this._waiters = [];
    this._timer = null;
    this._polling = null;
    this._stopped = false;
    this._paused = false;
    this._quietMs = 0;
  }

  // True from the moment the person's input is seen until the window is back.
  get away() { return this._away; }

  // While away: whole seconds until the browser comes back, if the person
  // stays quiet from now on.
  get secondsLeft() {
    return Math.max(0, Math.ceil((this._resumeAfterMs - this._quietMs) / 1000));
  }

  start() {
    if (this._timer || this._stopped) return;
    const tick = async () => {
      await this.poll();
      if (!this._stopped) this._timer = setTimeout(tick, this._pollMs);
    };
    this._timer = setTimeout(tick, 0);
  }

  // Stop watching. Anything waiting is let go; the window is restored (not
  // brought forward) if it was put away, so a run that ends never leaves it
  // minimized.
  async stop() {
    this._stopped = true;
    clearTimeout(this._timer);
    this._timer = null;
    await this.comeBack();
  }

  // Leave the browser to the person, until resume(). Resolves once a look that
  // was under way is over, and moves nothing any more.
  async pause() {
    this._paused = true;
    await this._polling;
  }
  resume() { this._paused = false; }

  // Bring the window back now, if it was put away, without raising it.
  async comeBack() {
    await this._polling;
    if (!this._away) return;
    try { await this._restore({ toFront: false }); } catch { /* best-effort */ }
    this._back();
  }

  // Resolves once the window is back (at once when it is not away). Resolves
  // true when it had to wait.
  whileAway() {
    if (!this._away) return Promise.resolve(false);
    return new Promise(resolve => this._waiters.push(() => resolve(true)));
  }

  // Check now, instead of at the next tick. Safe to call at any time: a check
  // already under way is shared.
  poll() {
    if (this._stopped) return Promise.resolve();
    if (!this._polling) {
      this._polling = this._check().finally(() => { this._polling = null; });
    }
    return this._polling;
  }

  async _check() {
    let state;
    try { state = await this._idle(); } catch { return; }
    const quietMs = Number(state?.userIdleMs);
    if (!Number.isFinite(quietMs) || this._paused) return;
    this._quietMs = quietMs;
    if (!this._away && quietMs < this._activeWithinMs) {
      // Set first: an input already on its way is refused by the driver once
      // the window goes, and the refusal must find the controller away.
      this._away = true;
      this._log(`you are using the Mac: the browser is put away, and comes back after ${this._resumeAfterMs / 1000} s without input`);
      try { await this._hide(); } catch { /* best-effort: the gate still waits */ }
    } else if (this._away && quietMs >= this._resumeAfterMs) {
      try { await this._restore({ toFront: true }); } catch { /* best-effort */ }
      if (this._stopped) return;
      this._log('no input for a while: the browser is back, carrying on');
      this._back();
    }
  }

  _back() {
    this._away = false;
    const waiters = this._waiters;
    this._waiters = [];
    for (const go of waiters) go();
  }
}

module.exports = { StepAside, ACTIVE_WITHIN_MS, POLL_MS };
