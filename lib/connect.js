'use strict';

const CDP = require('chrome-remote-interface');
const { getTarget, isControllablePageTarget } = require('./launch');
const { performExtract } = require('./extract');
const { loadConfig } = require('./config');

// Pure tab-following policy. Given the live page targets and what we last saw,
// decide which target the session should pin to — returns a targetId, or null
// to stay put. Deterministic and cross-platform: it reads CDP's own target
// graph (openerId) instead of guessing from OS window focus.
//
// `pages` must be ordered most recently used first (Session._pages does that),
// so "the newest" below is simply the first match.
//
//   - current tab still open, and it opened a child (openerId === current):
//     follow the newest child. window.open tabs keep openerId so the child can
//     communicate back to its opener — follow regardless of allowFresh.
//   - current still open, no child, but a brand-new target appeared since last
//     poll (e.g. target=_blank rel=noopener, which severs openerId): follow it,
//     but ONLY right after we acted (allowFresh) and once we have a baseline — so
//     neither the first poll nor a tab the USER opens during idle polling yanks
//     the session away.
//   - current tab gone (popup/tab closed): return to its opener if still around,
//     else the page used most recently.
function chooseTab({ pages, currentId, openerId, knownIds, allowFresh = true }) {
  pages = (pages || []).filter(isControllablePageTarget);
  if (!pages.length) return null;
  const current = pages.find(p => p.targetId === currentId);
  if (current) {
    const child = pages.find(p => p.openerId === currentId);
    if (child) return child.targetId;
    // A brand-new tab with no openerId link (target=_blank rel=noopener severs it).
    // Such a tab is opened by a click, so it surfaces on the very next post-action
    // extract — follow it only then (allowFresh). During idle no-change polling
    // allowFresh is false, so a background tab the user opens mid-wait can't steal
    // the session. (window.open tabs keep openerId and follow via the child path
    // above regardless of allowFresh.)
    if (allowFresh && knownIds && knownIds.size) {
      const fresh = pages.find(p => p.targetId !== currentId && !knownIds.has(p.targetId));
      if (fresh) return fresh.targetId;
    }
    return null;
  }
  const opener = openerId && pages.find(p => p.targetId === openerId);
  return (opener || pages[0]).targetId;
}

function isConnectionError(err) {
  const msg = err?.message || '';
  return (
    msg.includes('WebSocket') ||
    msg.includes('ECONNREFUSED') ||
    msg.includes('ECONNRESET') ||
    msg.includes('Session closed') ||
    msg.includes('Protocol error') ||
    err?.code === 'ECONNREFUSED' ||
    err?.code === 'ECONNRESET'
  );
}

// How long one request to the browser may go unanswered. The same allowance the
// input driver gets (lib/executors/os.js): long enough for a slow page, short
// enough that a page stuck in a script does not hang the caller for ever.
const REPLY_GRACE_MS = 60000;

// Give every command sent through a CDP client a deadline. The library itself
// has none: a command to a page that never answers (a script that never
// returns, a renderer that has hung) would wait for ever. Every domain method
// (client.Page.navigate, …) goes through client.send, so wrapping that one
// function covers them all.
function withDeadline(client, limitMs = REPLY_GRACE_MS) {
  const send = client.send.bind(client);
  client.send = function (method, ...rest) {
    // Callback style is passed through untouched; this code base awaits.
    if (rest.some(a => typeof a === 'function')) return send(method, ...rest);
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(new Error(
          `the browser did not answer ${method} within ${Math.round(limitMs / 1000)}s ` +
          '(the page may be frozen, or the tab has stopped responding)'
        ));
      }, limitMs);
      timer.unref?.();
    });
    return Promise.race([send(method, ...rest), late]).finally(() => clearTimeout(timer));
  };
  return client;
}

async function openClient(options) {
  return withDeadline(await CDP(options));
}

class Session {
  constructor(client, target, opts) {
    this._client = client;
    this._target = target;
    this._opts = opts;
    this._axEnabled = false;
    // Tab-following state (see chooseTab + followActiveTab): the targets we've
    // seen so far, and the opener of the tab we're currently pinned to.
    this._knownTargetIds = new Set();
    this._openerId = null;
    // A connection to the browser itself (see _browserClient), and what it told
    // us about the browser's process.
    this._browser = null;
    this._browserPid = null;
  }

  // Raw CDP client for power users who need direct protocol access.
  get client() { return this._client; }

  get _port() { return this._opts.port || 9222; }

  async _ensureAxEnabled() {
    if (!this._axEnabled) {
      await this._client.Accessibility.enable();
      this._axEnabled = true;
    }
  }

  // A connection to the browser as a whole, not to one tab. It outlives every
  // tab, so it can still say which tabs exist after the tab this session was on
  // has closed, and it is the only kind of connection that answers questions
  // about the browser process. Opened on first use.
  async _browserClient() {
    if (this._browser) return this._browser;
    const { webSocketDebuggerUrl } = await CDP.Version({ port: this._port });
    const browser = await openClient({ port: this._port, target: webSocketDebuggerUrl });
    browser.on('disconnect', () => {
      if (this._browser === browser) { this._browser = null; this._browserPid = null; }
    });
    this._browser = browser;
    return browser;
  }

  // The process id of the Chrome this session is connected to, as Chrome itself
  // reports it. The input executor ties every click and key to this process: it
  // must be the frontmost app, and own the window under the pointer. Asking the
  // browser on OUR debugging connection is what makes it the right Chrome — a
  // lookup by app name would match any Chrome that is running.
  async browserPid() {
    if (this._browserPid) return this._browserPid;
    const browser = await this._browserClient();
    const { processInfo } = await browser.SystemInfo.getProcessInfo();
    const main = (processInfo || []).find(p => p.type === 'browser');
    if (!main || !Number.isInteger(main.id) || main.id <= 0) {
      throw new Error('the browser did not report its own process id');
    }
    this._browserPid = main.id;
    return main.id;
  }

  // The page targets that can be controlled, most recently used first, each
  // with its opener. Two lists are combined because neither has both facts:
  // Target.getTargets knows who opened what but comes in no useful order; the
  // HTTP list (/json/list) is ordered by last use but leaves the opener out.
  async _pages() {
    const browser = await this._browserClient();
    const [{ targetInfos }, listed] = await Promise.all([
      browser.Target.getTargets(),
      CDP.List({ port: this._port }),
    ]);
    const rank = new Map(listed.map((t, i) => [t.id, i]));
    const order = (t) => (rank.has(t.targetId) ? rank.get(t.targetId) : Number.MAX_SAFE_INTEGER);
    return (targetInfos || []).filter(isControllablePageTarget).sort((a, b) => order(a) - order(b));
  }

  // Pin the session to a page target. The new connection is made BEFORE the old
  // one is let go, so a failure leaves the session as it was.
  async _pin(page) {
    const client = await openClient({ target: page.targetId, port: this._port });
    const old = this._client;
    this._client = client;
    this._axEnabled = false;
    this._openerId = page.openerId || null;
    this._target = { id: page.targetId, url: page.url, title: page.title, type: page.type };
    try { await old?.close(); } catch {}
  }

  // The connection to our tab was lost. Attach again: to the same tab if it is
  // still there, otherwise where chooseTab says a closed tab leads (its opener,
  // else the page used most recently).
  async _reconnect() {
    let page = null;
    try {
      const pages = await this._pages();
      page = pages.find(p => p.targetId === this._target.id);
      if (!page) {
        const id = chooseTab({ pages, currentId: this._target.id, openerId: this._openerId, knownIds: this._knownTargetIds, allowFresh: false });
        page = pages.find(p => p.targetId === id) || null;
        // A different tab: start the "what is new since last time" baseline afresh.
        this._knownTargetIds = new Set(pages.map(p => p.targetId));
      }
    } catch { /* the browser connection is down too — fall through to a plain lookup */ }
    if (!page) {
      const target = await getTarget(this._opts);
      page = { targetId: target.id, url: target.url, title: target.title, type: target.type };
      this._knownTargetIds = new Set();
    }
    await this._pin(page);
  }

  // Re-pin the session to the tab where the last action actually landed. A click
  // that opens a new tab leaves the CDP session bound to the original tab, so
  // every later extract reads a stale page; and a tab that was closed leaves it
  // bound to nothing. The live target graph is read over the browser connection
  // — which still answers when our own tab is gone — and chooseTab decides where
  // to go. Returns true if it switched.
  async followActiveTab(allowFresh = true) {
    let pages;
    try {
      pages = await this._pages();
    } catch {
      return false;
    }
    const currentId = this._target.id;
    const desiredId = chooseTab({ pages, currentId, openerId: this._openerId, knownIds: this._knownTargetIds, allowFresh });
    if (process.env.BROWSER_AGENT_DEBUG_TABS) {
      const all = pages.map(t => `${(t.url || '').slice(0, 40)}${t.targetId === currentId ? '*' : ''}${this._knownTargetIds.has(t.targetId) ? '' : '+'}${t.openerId ? `<${t.openerId.slice(0, 6)}` : ''}`);
      console.error(`[tabs] allowFresh=${allowFresh} current=${currentId.slice(0, 6)} desired=${desiredId ? desiredId.slice(0, 6) : 'stay'} | ${all.join('  ')}`);
    }
    // Refresh the baseline every poll so "appeared since last time" stays honest.
    this._knownTargetIds = new Set(pages.map(p => p.targetId));

    if (!desiredId || desiredId === currentId) return false;
    const desired = pages.find(p => p.targetId === desiredId);

    // The desired tab (often a short-lived popup) may have vanished between the
    // listing and the connect — if so, stay where we are.
    try {
      await this._pin(desired);
    } catch {
      // The baseline rebuild above already recorded desiredId as "seen", so a
      // transient connect failure (a tab chooseTab picked but couldn't attach to)
      // would otherwise leave it stuck in knownIds and never look "fresh" again.
      // Drop it so the next poll can retry instead of stranding it.
      this._knownTargetIds.delete(desiredId);
      return false;
    }
    await this._ensureAxEnabled();
    return true;
  }

  // The address of the page this session is on right now, asked of the browser
  // (after following the tab an action may have opened). Cheap: no page read.
  async currentAddress() {
    try { await this.followActiveTab(true); } catch {}
    return (await this._currentUrlTitle()).url;
  }

  async extract(opts = {}) {
    const mergedOpts = { ...this._opts, ...opts };
    let result;
    try {
      // Inside the try on purpose: on a dead connection this is the first call
      // to fail, and it must lead to the reconnect below like any other.
      await this._ensureAxEnabled();
      result = await performExtract(this._client, mergedOpts);
    } catch (err) {
      if (!isConnectionError(err)) throw err;
      await this._reconnect();
      await this._ensureAxEnabled();
      result = await performExtract(this._client, mergedOpts);
    }
    // Refresh url/title from the live target rather than the connect-time
    // snapshot — an in-page navigation changes them, which would otherwise
    // leave every brief reporting the original URL (and feed a stale value
    // into briefHash). Out-of-page (no Runtime.evaluate), so the no-footprint
    // guarantee holds. Falls back to the cached target on any error.
    const { url, title } = await this._currentUrlTitle();
    result.url = url;
    result.title = title;
    return result;
  }

  async _currentUrlTitle() {
    try {
      const { targetInfo } = await this._client.Target.getTargetInfo({ targetId: this._target.id });
      if (targetInfo) {
        this._target.url = targetInfo.url;
        this._target.title = targetInfo.title;
        return { url: targetInfo.url, title: targetInfo.title };
      }
    } catch {}
    return { url: this._target.url, title: this._target.title };
  }

  // Brief pause after an action so the next snapshot isn't taken mid-mutation.
  // This is deliberately small — the wait-for-change in lib/observe.js
  // (controlled by config.page.pollMs) does the real "wait until the page
  // actually changes" work. Defaults come from config.settle; opts override.
  async settle(opts = {}) {
    const cfg = loadConfig().settle;
    const start = Date.now();
    const afterActionMs = opts.afterActionMs ?? cfg.afterActionMs;
    const maxMs = opts.maxMs ?? cfg.maxMs;
    await new Promise(r => setTimeout(r, Math.min(afterActionMs, maxMs)));
    return Date.now() - start;
  }

  async close() {
    if (this._browser) {
      const browser = this._browser;
      this._browser = null;
      try { await browser.close(); } catch {}
    }
    if (this._client) {
      try { await this._client.close(); } catch {}
      this._client = null;
    }
  }
}

async function connect(opts = {}) {
  const target = await getTarget(opts);
  const client = await openClient({ target, port: opts.port || 9222 });
  return new Session(client, target, opts);
}

module.exports = { connect, Session, chooseTab, withDeadline, REPLY_GRACE_MS };
