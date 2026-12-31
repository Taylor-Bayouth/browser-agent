'use strict';

// Step aside: get the agent's Chrome out of a person's way while they use the
// Mac, and bring it back once they have stopped.
//
// While on, it asks the input driver every `pollMs` how long it has been since
// the person last touched the mouse or keyboard (the driver leaves out the
// agent's own input). As soon as they have:
//   1. `away` is true: the controller's calls and the input gate wait, and
//   2. `hide()` is called (the controller minimizes the window).
// Once the person has been quiet for `resumeAfterMs`, `restore()` is called
// (the window is restored, made to fill the screen, and brought to the front),
// `away` goes back to false, and everything that waited carries on.
//
// A browser that works beside a window of the host's own does not cover the
// screen, and is not put away: it only holds. `beside()` says where the person
// is: 'here' in one of the two windows, and then it carries on sooner, after
// BESIDE_MS; 'busy' when they are in the middle of something there, such as
// writing, and then it does not (it would come to the front, and the next letters
// go to a web page); 'elsewhere' in another app; or null when the two are not side
// by side after all.
//
// While the agent waits for the person (a question, a page to sign in on) the
// browser is theirs: from pause() to resume() it is neither put away nor brought
// back, whatever they do.
//
// Settings: executor.stepAsideOnUserInput and executor.stepAsideResumeSeconds.
// CLI: browser-agent --step-aside, --step-aside-seconds <n>.

// Input this recent counts as the person using the Mac, unless it was before this
// began to look: the click that started the run is not that. Long enough that a
// poll never misses it.
const ACTIVE_WITHIN_MS = 1000;
const POLL_MS = 250;
const BESIDE_MS = 3000;            // long enough to read a line and move on, or to reach for the mouse again

class StepAside {
  constructor({ idle, hide, restore, beside = () => null, resumeAfterMs, pollMs = POLL_MS, activeWithinMs = ACTIVE_WITHIN_MS, log = () => {}, now = Date.now }) {
    this._idle = idle;
    this._hide = hide;
    this._restore = restore;
    this._beside = beside;
    this._resumeAfterMs = resumeAfterMs;
    this._pollMs = pollMs;
    this._activeWithinMs = activeWithinMs;
    this._log = log;
    this._now = now;
    this._away = false;
    this._hidden = false;
    this._waitMs = resumeAfterMs;    // how long the person has to be quiet now
    this._waiters = [];
    this._timer = null;
    this._polling = null;
    this._stopped = false;
    this._paused = false;
    this._quietMs = 0;
    this._from = -Infinity;          // when it began to look
  }

  // True from the moment the person's input is seen until the browser carries on.
  get away() { return this._away; }

  // While away: whether the window was put away, or only holds where it is.
  get hidden() { return this._hidden; }

  // While away: whole seconds until the browser carries on, if the person
  // stays quiet from now on.
  get secondsLeft() {
    return Math.max(0, Math.ceil((this._waitMs - this._quietMs) / 1000));
  }

  start() {
    if (this._timer || this._stopped) return;
    this._from = this._now();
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
    try { await this._restore({ toFront: false, hidden: this._hidden }); } catch { /* best-effort */ }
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
    // Set first: an input already on its way is refused by the driver once
    // the window goes, and the refusal must find the controller away.
    const began = !this._away && quietMs < this._activeWithinMs && this._now() - quietMs >= this._from;
    if (began) this._away = true;
    if (!this._away) return;
    let where = null;
    if (!this._hidden) {
      try { where = await this._beside(); } catch { /* not known: then it goes */ }
      if (this._paused) { if (began) this._back(); return; }
      this._hidden = !where;
    }
    this._waitMs = where && where !== 'elsewhere' ? Math.max(this._activeWithinMs, Math.min(this._resumeAfterMs, BESIDE_MS)) : this._resumeAfterMs;
    const seconds = `${this._waitMs / 1000} s without input`;
    if (began) this._log(`you are using the Mac: the browser ${where ? `waits, and carries on after ${seconds}` : `is put away, and comes back after ${seconds}`}`);
    if (began && this._hidden) {
      try { await this._hide(); } catch { /* best-effort: the gate still waits */ }
      return;
    }
    if (quietMs < this._waitMs || where === 'busy') return;
    try { await this._restore({ toFront: true, hidden: this._hidden }); } catch { /* best-effort */ }
    if (this._stopped) return;
    this._log(this._hidden ? 'no input for a while: the browser is back, carrying on' : 'no input for a while: carrying on');
    this._back();
  }

  _back() {
    this._away = false;
    this._hidden = false;
    const waiters = this._waiters;
    this._waiters = [];
    for (const go of waiters) go();
  }
}

module.exports = { StepAside, ACTIVE_WITHIN_MS, POLL_MS, BESIDE_MS };
