'use strict';

const { EventEmitter } = require('events');
const CDP = require('chrome-remote-interface');
const { getTarget, isControllablePageTarget } = require('./launch');
const { performExtract } = require('./extract');
const { PageActivity } = require('./watch');

// Pure tab-following policy. Given the live page targets and what we last saw,
// decide which target the session should pin to — returns a targetId, or null
// to stay put. Deterministic and cross-platform: it reads CDP's own target
// graph (openerId) instead of guessing from OS window focus.
//
// `pages` must be ordered most recently used first (Session._pages does that),
// so "the newest" below is simply the first match.
//
//   - current tab still open, and it opened a child (openerId === current) that
//     is new since the last look: follow the newest such child. window.open tabs
//     keep openerId so the child can communicate back to its opener — follow
//     regardless of allowFresh. A child that was already open is not followed:
//     the session is on its opener because it was put there (switch_tab).
//   - current still open, no child, but a brand-new target appeared since last
//     poll (e.g. target=_blank rel=noopener, which severs openerId): follow it,
//     when allowFresh is set and once we have a baseline, so the first poll does
//     not. Every page read sets allowFresh (lib/observe.js), so a tab the USER
//     opens with no opener is followed on the next read too; only reconnecting
//     and back() leave it off.
//   - current tab gone (popup/tab closed): return to its opener if still around,
//     else the page used most recently.
function chooseTab({ pages, currentId, openerId, knownIds, allowFresh = true }) {
  pages = (pages || []).filter(isControllablePageTarget);
  if (!pages.length) return null;
  const current = pages.find(p => p.targetId === currentId);
  if (current) {
    const isNew = (p) => !knownIds || !knownIds.size || !knownIds.has(p.targetId);
    const child = pages.find(p => p.openerId === currentId && isNew(p));
    if (child) return child.targetId;
    // A brand-new tab with no openerId link (target=_blank rel=noopener severs it).
    // A click opens such a tab, and it surfaces on the next extract (allowFresh).
    // Every page read passes allowFresh, so one the user opens is followed too.
    // (window.open tabs keep openerId and follow via the child path above
    // regardless of allowFresh.)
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

// Chrome's description of its own protocol, which the client library builds
// its methods from. It is the same for every connection to one browser and
// about 1.3 MB, and the library asks for it again on every connection it
// opens: four at the start of a run, and one for every tab switched to. Here
// it is asked for once per browser, and forgotten if a connection fails (the
// browser at that address may have been replaced).
const protocols = new Map();   // host:port → the protocol (a promise)
function protocolOf(options) {
  if (typeof CDP.Protocol !== 'function') return undefined;
  const key = `${options.host || 'localhost'}:${options.port || 9222}`;
  if (!protocols.has(key)) {
    protocols.set(key, CDP.Protocol({ host: options.host, port: options.port }).catch(() => { protocols.delete(key); return undefined; }));
  }
  return protocols.get(key);
}

async function openClient(options) {
  const protocol = await protocolOf(options);
  try {
    return withDeadline(await CDP(protocol ? { ...options, protocol } : options));
  } catch (err) {
    protocols.delete(`${options.host || 'localhost'}:${options.port || 9222}`);
    throw err;
  }
}

// The page is showing a JavaScript dialog (see Session._watch), so it cannot be
// read until the dialog is answered. `dialog` is what Session.dialog says.
class DialogOpenError extends Error {
  constructor(dialog) {
    super(`the page is showing a ${dialog?.type || 'JavaScript'} dialog`);
    this.dialog = dialog;
  }
}

class Session {
  constructor(client, target, opts) {
    this._client = client;
    this._target = target;
    this._opts = opts;
    this._axEnabled = false;
    // What Chrome draws over the page itself (see _watch): the JavaScript
    // dialog it is showing, and the file chooser it was asked for.
    this._events = new EventEmitter();
    this._dialog = null;
    this._handOver = null;   // files to give the next file chooser (upload_file)
    this._chooser = null;    // what became of the last file chooser the page asked for
    // Tab-following state (see chooseTab + followActiveTab): the targets we've
    // seen so far, and the opener of the tab we're currently pinned to.
    this._knownTargetIds = new Set();
    this._openerId = null;
    this._windowOpenCount = 0;
    this._lastWindowOpen = null;
    // A connection to the browser itself (see _browserClient), and what it told
    // us about the browser's process.
    this._browser = null;
    this._browserPid = null;
    // The private window this session works in (see connect), or null: the
    // browser context it belongs to, and whether this session made it (and so
    // removes it on close).
    this._context = null;
    this._ownsContext = false;
    this._ownTab = null;             // the tab made for this session (see connectToNew)
    // What the tab is doing — loads, requests, a dialog — for waiting on it
    // (lib/watch.js). One per connection: made on first use, and anew for the
    // next tab.
    this._activity = null;
  }

  // Raw CDP client for power users who need direct protocol access.
  get client() { return this._client; }

  // Whether this session works in a private window of its own (see connect).
  get privateWindow() { return this._context !== null; }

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
    return this._useBrowserClient(await openClient({ port: this._port, target: webSocketDebuggerUrl }));
  }

  _useBrowserClient(browser) {
    browser.on?.('disconnect', () => {
      if (this._browser === browser) { this._browser = null; this._browserPid = null; }
    });
    const children = { count: 0, last: null, discovery: null };
    browser.on?.('Target.targetCreated', ({ targetInfo }) => {
      if (targetInfo.type === 'page' && targetInfo.openerId && targetInfo.openerId === this._target.id) {
        children.count++;
        children.last = targetInfo;
      }
    });
    this._childTabs = children;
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
    this._lastBrowserPid = main.id;   // kept when the connection is lost (see browserHasQuit)
    return main.id;
  }

  // Whether the Chrome this session was connected to has quit: asked of the
  // Mac, about the process Chrome said it was. False while that is not known.
  // A connection that fails says the browser cannot be reached; this says why,
  // and that no later step can reach it either.
  browserHasQuit() {
    const pid = this._lastBrowserPid;
    if (!pid) return false;
    try { process.kill(pid, 0); return false; } catch (err) { return err.code === 'ESRCH'; }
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
    // A session in a private window sees only that window's tabs: listing,
    // switching, closing and following a new tab all go through here.
    const mine = (t) => this._context === null || t.browserContextId === this._context;
    return (targetInfos || []).filter(t => isControllablePageTarget(t) && mine(t)).sort((a, b) => order(a) - order(b));
  }

  // Pin the session to a page target. The new connection is made BEFORE the old
  // one is let go, so a failure leaves the session as it was.
  async _pin(page) {
    const client = await openClient({ target: page.targetId, port: this._port });
    const old = this._client;
    this._client = client;
    this._axEnabled = false;
    this._dialog = null;
    this._chooser = null;
    this._watch(client);
    // What was being watched was the old tab.
    this._activity?.detach();
    this._activity = null;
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
    if (!page && this._context !== null) {
      // The plain lookup below takes the tab used most recently, which may be
      // one of the person's own. A private window that has no tab left is gone.
      // Nothing any later step does brings it back: an error that ends the run,
      // not one for the model to try again after.
      throw Object.assign(new Error('the private window this session worked in is gone (closed, or its connection to Chrome was lost)'), { fatal: true });
    }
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

  // ─── What Chrome draws over the page ───────────────────────────────────────
  //
  // Watch a page connection for the two things Chrome draws over a page itself.
  //
  //   A JavaScript dialog: alert, confirm, prompt, and "leave site?" when a page
  //   with unsaved changes is left. While one is open the page answers nothing
  //   — reading it, measuring it, taking a picture of it would each wait until
  //   the dialog is answered. Chrome announces a dialog as it opens and again as
  //   it closes; the session keeps the one that is open (`dialog`), and waits on
  //   the page give way to it (untilDialog). It is answered with the real
  //   keyboard (answer_dialog in lib/executors/os.js), as a person would.
  //
  //   A file chooser. Chrome is asked to hand the page's request for a file to
  //   us instead of showing the Mac's file picker, which nothing here could
  //   operate (Page.setInterceptFileChooserDialog). The request arrives as an
  //   event; it is answered with the files upload_file named (handOverFiles),
  //   and otherwise noted, so the model can be told the page asked for a file.
  //
  // Page.enable is sent and not awaited: the page itself answers it, and a page
  // that is showing a dialog answers only once the dialog has closed. (So a
  // dialog that was already open before this connection was made is never
  // announced. Reading such a page waits until the browser's time limit.)
  _watch(client) {
    if (!client || typeof client.on !== 'function') return;
    const mine = () => this._client === client;
    client.on('Page.windowOpen', (event) => {
      if (!mine()) return;
      this._windowOpenCount++;
      this._lastWindowOpen = { openerId: this._target.id, url: event.url, gesture: event.userGesture };
    });
    client.on('Page.javascriptDialogOpening', (e) => {
      if (!mine()) return;
      this._dialog = { type: e.type, message: e.message ?? '', defaultPrompt: e.defaultPrompt ?? '', url: e.url ?? null };
      this._events.emit('dialog-opened', this._dialog);
    });
    client.on('Page.javascriptDialogClosed', (e) => {
      if (!mine()) return;
      this._dialog = null;
      this._events.emit('dialog-closed', { accepted: e.result === true, text: e.userInput ?? '' });
    });
    client.on('Page.fileChooserOpened', (e) => {
      if (!mine()) return;
      this._answerFileChooser(client, e);
    });
    const quietly = (p) => { if (p && typeof p.catch === 'function') p.catch(() => {}); };
    quietly(client.Page?.enable?.());
    quietly(client.Page?.setInterceptFileChooserDialog?.({ enabled: true }));
  }

  // The JavaScript dialog the page is showing — { type, message, defaultPrompt,
  // url } — or null. `type` is Chrome's: alert, confirm, prompt or beforeunload.
  get dialog() { return this._dialog; }

  // Wait for `promise`, but not past the moment the page opens a dialog: from
  // then on the page answers nothing, so whatever `promise` waits for would
  // arrive only once the dialog has been answered. Resolves { value } or
  // { dialog }, and rejects as `promise` does. When a dialog cuts the wait
  // short, `promise` is left to finish on its own and its outcome is dropped.
  untilDialog(promise) {
    const work = Promise.resolve(promise);
    if (this._dialog) {
      work.catch(() => {});
      return Promise.resolve({ dialog: this._dialog });
    }
    return new Promise((resolve, reject) => {
      const onOpen = (dialog) => { stop(); work.catch(() => {}); resolve({ dialog }); };
      const stop = () => this._events.removeListener('dialog-opened', onOpen);
      this._events.on('dialog-opened', onOpen);
      work.then((value) => { stop(); resolve({ value }); }, (err) => { stop(); reject(err); });
    });
  }

  // Listen for the dialog that is open now to close. Armed when called: call it
  // BEFORE sending the keys that answer the dialog, so that a dialog closing at
  // once is not missed. Returns
  //   answered(limitMs)  how it was answered, { accepted, text }, once it has
  //                      closed (null at once when no dialog was open). The
  //                      allowance starts when THIS is called, which is after
  //                      the keys have gone out: a dialog still open `limitMs`
  //                      later is an error
  //   stop()             stop listening (always call it: in a finally)
  // The listening and the allowance are two steps because the keys can be a
  // long time coming: input waits for as long as the browser is not in front.
  // (They were one: the clock started with the listening, so a wait at that
  // gate of over a minute failed an answer that then went through; and a
  // failure before the answer left a rejection nobody was waiting for, which
  // ends a Node process.)
  watchDialogClose() {
    if (!this._dialog) return { answered: async () => null, stop() {} };
    let outcome;          // set once the dialog has closed
    let settle = null;    // the waiting answered() call, if there is one
    const onClosed = (how) => { outcome = how; stop(); settle?.(); };
    const stop = () => this._events.removeListener('dialog-closed', onClosed);
    this._events.on('dialog-closed', onClosed);
    return {
      stop,
      answered: (limitMs = REPLY_GRACE_MS) => new Promise((resolve, reject) => {
        if (outcome !== undefined) return resolve(outcome);
        const timer = setTimeout(() => {
          settle = null;
          stop();
          reject(new Error(`the dialog was still open after ${Math.round(limitMs / 1000)}s`));
        }, limitMs);
        timer.unref?.();
        settle = () => { clearTimeout(timer); resolve(outcome); };
      }),
    };
  }

  // The two steps in one, for a caller that answers the dialog at once: how the
  // dialog that is open now was answered, once it has closed. Resolves null at
  // once when no dialog is open; rejects when it is still open after `limitMs`.
  dialogClosed(limitMs = REPLY_GRACE_MS) {
    const watch = this.watchDialogClose();
    return watch.answered(limitMs).finally(() => watch.stop());
  }

  // Give these files (absolute paths) to the next file chooser the page asks
  // for; null takes back files that were not handed over yet. What happened is
  // read with fileChooser().
  handOverFiles(files) {
    this._handOver = Array.isArray(files) && files.length ? files.slice() : null;
    this._chooser = null;
  }

  // What became of the last file chooser the page asked for since
  // handOverFiles() was last called: { gave: [paths] } when it was given the
  // files, { asked: true } when nothing had been named for it, { error } when
  // the browser would not take the files — or null when none was asked for.
  fileChooser() { return this._chooser; }

  async _answerFileChooser(client, e) {
    const files = this._handOver;
    this._handOver = null;
    if (!files) { this._chooser = { asked: true, mode: e.mode }; return; }
    try {
      await client.DOM.setFileInputFiles({ files, backendNodeId: e.backendNodeId });
      this._chooser = { gave: files, mode: e.mode };
    } catch (err) {
      this._chooser = { error: err?.message || String(err), mode: e.mode };
    }
  }

  // ─── Tabs ───────────────────────────────────────────────────────────────────

  // The open tabs, most recently used first: { id, url, title, current }.
  async tabs() {
    const pages = await this._pages();
    return pages.map(p => ({ id: p.targetId, url: p.url, title: p.title, current: p.targetId === this._target.id }));
  }

  // Following a tab can pick one a person opened. For cleanup, match one
  // gesture on the source page to one child target created by Chrome. Keep
  // its actual ID even if other tabs later arrive at the same address.
  async watchTabOpen(linkUrl) {
    const openerId = this._target.id;
    let browser, children;
    try {
      browser = await this._browserClient();
      children = this._childTabs;
      // Chrome reports the existing targets before this command completes.
      // The baseline below is taken later, when the input is dispatched.
      children.discovery ??= browser.Target.setDiscoverTargets({ discover: true });
      await children.discovery;
    } catch {
      if (children) children.discovery = null;
      return null;
    }
    let windowsBefore, childrenBefore;
    return {
      dispatched: () => {
        windowsBefore = this._windowOpenCount;
        childrenBefore = children.count;
      },
      openedTab: async () => {
        const event = this._lastWindowOpen;
        const child = children.last;
        if (this._windowOpenCount !== windowsBefore + 1 || children.count !== childrenBefore + 1) return null;
        if (event?.openerId !== openerId || child?.openerId !== openerId || !event.gesture || !event.url) return null;
        if (linkUrl && linkUrl !== event.url) return null;
        try {
          const { targetInfo } = await browser.Target.getTargetInfo({ targetId: child.targetId });
          if (targetInfo.url === event.url && isControllablePageTarget(targetInfo)) return child.targetId;
        } catch { /* the child already closed or the connection was lost */ }
        return null;
      },
    };
  }

  // Make the window of the tab this session is on fill the screen, if it is an
  // ordinary window: Chrome's own window command, which on a Mac is the window's
  // zoom (not full screen in a Space of its own). A window that is already
  // maximized, full screen or minimized is left as it is. The command returns
  // once the window and the page have their new size (measured: the Mac's
  // animation runs inside it), so nothing waits after it. Best-effort: true
  // when the window was changed, false otherwise.
  async maximizeWindow() {
    try {
      const { windowId, bounds } = await this._client.Browser.getWindowForTarget({ targetId: this._target.id });
      if (bounds?.windowState !== 'normal') return false;
      await this._client.Browser.setWindowBounds({ windowId, bounds: { windowState: 'maximized' } });
      return true;
    } catch {
      return false;
    }
  }

  // Minimize the window of the tab this session is on (see lib/step-aside.js).
  // Best-effort: true when Chrome took the command. Chrome's own report of the
  // window's state is not to be trusted afterwards: measured on a Mac, a window
  // minimized from maximized still reads as maximized.
  async minimizeWindow() {
    try {
      const { windowId } = await this._client.Browser.getWindowForTarget({ targetId: this._target.id });
      await this._client.Browser.setWindowBounds({ windowId, bounds: { windowState: 'minimized' } });
      return true;
    } catch {
      return false;
    }
  }

  // Undo minimizeWindow and make the window fill the screen. Chrome refuses to
  // maximize a window that is still coming back from the Dock ("restore it to
  // normal state first"), so that is tried again for up to two seconds.
  async restoreWindow() {
    let windowId;
    try {
      ({ windowId } = await this._client.Browser.getWindowForTarget({ targetId: this._target.id }));
      await this._client.Browser.setWindowBounds({ windowId, bounds: { windowState: 'normal' } });
    } catch {
      return false;
    }
    for (const started = Date.now(); Date.now() - started < 2000;) {
      try {
        await this._client.Browser.setWindowBounds({ windowId, bounds: { windowState: 'maximized' } });
        return true;
      } catch {
        await new Promise(r => setTimeout(r, 100));
      }
    }
    return true;   // back from the Dock, if not filling the screen
  }

  // Put that window at a place on the screen, { left, top, width, height } in
  // points, also when it is minimized or fills the screen. Chrome sizes only an
  // ordinary window, so it is made one first, whatever Chrome says of it (see
  // minimizeWindow). One on its way back from the Dock may not take the place at
  // once: that is tried again for up to two seconds. Best-effort: true once the
  // window is there.
  async placeWindow({ left, top, width, height }) {
    const place = { left: Math.round(left), top: Math.round(top), width: Math.round(width), height: Math.round(height) };
    const isThere = (bounds) => Object.entries(place).every(([side, at]) => Math.abs(bounds[side] - at) <= 2);
    for (const started = Date.now(); Date.now() - started < 2000; await new Promise(r => setTimeout(r, 100))) {
      try {
        const { windowId } = await this._client.Browser.getWindowForTarget({ targetId: this._target.id });
        await this._client.Browser.setWindowBounds({ windowId, bounds: { windowState: 'normal' } });
        await this._client.Browser.setWindowBounds({ windowId, bounds: place });
        if (isThere((await this._client.Browser.getWindowBounds({ windowId })).bounds)) return true;
      } catch { /* not yet, or not at all */ }
    }
    return false;
  }

  // Read and act on another tab from now on, and bring it forward in the
  // window — the browser's own tab switch, as when a person clicks the tab.
  async switchToTab(id) {
    const pages = await this._pages();
    const page = pages.find(p => p.targetId === id);
    if (!page) throw new Error('that tab is no longer open');
    if (page.targetId !== this._target.id) await this._pin(page);
    try { await this._client.Page.bringToFront(); } catch {}
    // What is open now is not "new" to the tab-following that comes after the
    // next action (see chooseTab): it must not pull the session straight back.
    this._knownTargetIds = new Set(pages.map(p => p.targetId));
  }

  // Close a tab. Closing the one this session is on moves the session to the
  // tab used most recently before it, first. The last tab is not closed: that
  // would close the window, and with it the browser this session drives.
  //
  // Chrome answers closeTarget slightly before it drops the tab from its list,
  // so this returns once tabs() no longer shows the tab. The list is polled:
  // Chrome announces targets that go away only after setDiscoverTargets, which
  // is not sent before the first watchTabOpen. A page can refuse to close
  // ("leave this page?"): a tab still listed after two seconds is an error. It
  // stays in the baseline, or the next read would take it for new and move to it.
  async closeTab(id) {
    const pages = await this._pages();
    if (!pages.some(p => p.targetId === id)) throw new Error('that tab is no longer open');
    if (pages.length === 1) throw new Error('it is the only tab, and closing it would close the browser window');
    if (id === this._target.id) await this.switchToTab(pages.find(p => p.targetId !== id).targetId);
    const browser = await this._browserClient();
    await browser.Target.closeTarget({ targetId: id });
    for (const started = Date.now(); Date.now() - started < 2000;) {
      if (!(await this._pages()).some(p => p.targetId === id)) {
        this._knownTargetIds.delete(id);
        return;
      }
      await new Promise(r => setTimeout(r, 25));
    }
    throw new Error('the tab is still open after 2s (its page may be asking whether to leave it)');
  }

  // The address of the page this session is on right now, asked of the browser
  // (after following the tab an action may have opened). Cheap: no page read.
  async currentAddress() {
    try { await this.followActiveTab(true); } catch {}
    return (await this._currentUrlTitle()).url;
  }

  async extract(opts = {}) {
    const mergedOpts = { ...this._opts, ...opts };
    // A page that is showing a dialog cannot be read: every request would wait
    // until the dialog is answered. So a read does not start while one is open,
    // and stops waiting the moment one opens (DialogOpenError).
    const read = async () => {
      if (this._dialog) throw new DialogOpenError(this._dialog);
      const outcome = await this.untilDialog((async () => {
        await this._ensureAxEnabled();
        return performExtract(this._client, mergedOpts);
      })());
      if (outcome.dialog) throw new DialogOpenError(outcome.dialog);
      return outcome.value;
    };
    let result;
    try {
      // Inside the try on purpose: on a dead connection this is the first call
      // to fail, and it must lead to the reconnect below like any other.
      result = await read();
    } catch (err) {
      if (!isConnectionError(err)) throw err;
      await this._reconnect();
      result = await read();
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

  // What the tab this session is on is doing (see lib/watch.js).
  _pageActivity() {
    if (!this._activity || this._activity.client !== this._client) {
      this._activity?.detach();
      this._activity = new PageActivity(this._client, { mainFrameId: this._target?.id, allowance: REPLY_GRACE_MS });
    }
    return this._activity;
  }

  // Start watching the page, just before an action: everything the page does
  // from here on is taken as its reaction. Returns a watch to pass to settle().
  async watch() {
    const activity = this._pageActivity();
    await activity.attach();
    const watch = activity.watch();
    await watch.arm();
    return watch;
  }

  // Wait until the page has reacted to an action and come to rest: until its
  // loads, the requests the action started and its changes on screen are done
  // (lib/watch.js). Without a watch, one is started now: the wait is then for
  // whatever the page is busy with at the moment. Returns the outcome:
  // { reason, waitedMs, reacted, … }.
  async settle({ watch, expectInputMs = 0 } = {}) {
    const w = watch || await this.watch();
    try {
      return await w.settled({ expectInputMs });
    } finally {
      w.stop();
    }
  }

  // Wait until the page this session is on has loaded and come to rest. For a
  // tab just switched to (one a click opened), and for the page a controller
  // starts on.
  untilLoaded() {
    return this.settle();
  }

  // With `keep`, a private window that may stay (see connectToNew) is left open,
  // for a person to go on in.
  async close({ keep = false } = {}) {
    this._activity?.detach();
    this._activity = null;
    // The tab this session made for itself, wherever the session is by now.
    // (Not when it is the last one: see closeTab.)
    if (this._ownTab) { try { await this.closeTab(this._ownTab); } catch {} }
    // A private window this session made goes with it, and with it every cookie,
    // sign-in and history entry made there.
    if (this._ownsContext && this._browser && !(keep && this._opts.keepable)) {
      try { await this._browser.Target.disposeBrowserContext({ browserContextId: this._context }); } catch {}
      this._ownsContext = false;
    }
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

// Instead of attaching to one of the tabs already open, open a new one and work
// there, with either of two options:
//
// opts.ownTab: a tab in the person's ordinary windows, closed with the session.
//
// opts.privateWindow: a window of its own. It is a browser context of its own
// (Chrome's Target.createBrowserContext, what an incognito window is): none of
// the sign-ins, cookies or history of the person's other windows are in it,
// and the session sees only its tabs. It is created by a browser connection the
// session keeps, with disposeOnDetach, so if this program ends without closing
// the session, Chrome removes the window anyway. With opts.keepable it does not:
// close({ keep: true }) can leave it open, and it goes when that Chrome quits.
async function connectToNew(opts) {
  const port = opts.port || 9222;
  const { webSocketDebuggerUrl } = await CDP.Version({ port });
  const browser = await openClient({ port, target: webSocketDebuggerUrl });
  let context = null;
  try {
    if (opts.privateWindow) ({ browserContextId: context } = await browser.Target.createBrowserContext({ disposeOnDetach: !opts.keepable }));
    const { targetId } = await browser.Target.createTarget({ url: 'about:blank', ...(context && { browserContextId: context, newWindow: true }) });
    const target = { id: targetId, url: 'about:blank', title: '', type: 'page' };
    const client = await openClient({ target: targetId, port });
    const session = new Session(client, target, opts);
    session._useBrowserClient(browser);
    session._context = context;
    session._ownsContext = Boolean(context);
    session._ownTab = context ? null : targetId;
    session._watch(client);
    return session;
  } catch (err) {
    if (context) { try { await browser.Target.disposeBrowserContext({ browserContextId: context }); } catch {} }
    try { await browser.close(); } catch {}
    throw err;
  }
}

async function connect(opts = {}) {
  if (opts.privateWindow || opts.ownTab) {
    const own = opts.privateWindow ? 'privateWindow opens a new window' : 'ownTab opens a new tab';
    if (opts.url) throw new Error(`${own}, and url picks a tab that is already open: use one or the other`);
    return connectToNew(opts);
  }
  const target = await getTarget(opts);
  const client = await openClient({ target, port: opts.port || 9222 });
  const session = new Session(client, target, opts);
  session._watch(client);
  return session;
}

module.exports = { connect, Session, chooseTab, withDeadline, DialogOpenError, REPLY_GRACE_MS };
