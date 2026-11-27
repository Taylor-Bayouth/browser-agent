'use strict';

// Waiting for the page.
//
// After an action the page is read again, but not before it has reacted and
// come to rest. How long that takes is the page's own business: a click that
// changes a word is done within a frame; one that fetches results is done once
// they have arrived and been drawn; one that opens another page is done once
// that page has loaded and drawn itself. So nothing here waits for a set time.
// The page is watched while it reacts, through what Chrome reports, and the
// wait ends as soon as it has gone quiet:
//
//   loading     Page.frameStartedLoading … frameStoppedLoading, for every frame
//               of the tab. A frame that is loading another document is waited
//               for until that document has arrived (frameNavigated) and then
//               until Chrome's own lifecycle events say it has loaded: "load",
//               or "networkAlmostIdle" (at most two connections left open — the
//               line Chrome itself draws for a page that keeps a live connection
//               open, or one whose last picture never arrives). A page restored
//               from the back-forward cache was loaded before.
//   requests    Network.requestWillBeSent … loadingFinished / loadingFailed, for
//               the requests begun after the action (which ones count: below).
//   changes     a MutationObserver and scroll and input listeners in an
//               ISOLATED WORLD of the page (Page.createIsolatedWorld): they share
//               the page's document but not its scripts, so the page cannot see
//               them. Its timekeeping is the page's own: animation frames.
//   dialogs     Page.javascriptDialogOpening. An alert or confirm stops the page
//               until it is answered, so the wait ends at once.
//
// The page has gone quiet when no frame is loading, the document has loaded,
// no request that counts is open, and two animation frames in a row have
// passed with nothing new changing on the page (Playwright's test for "stable":
// the same for two consecutive frames).
//
// "Nothing new": in each frame the watcher notes which nodes changed. A frame
// changes something new when it touches a node the frame before did not, adds
// more nodes than it removes, scrolls something, or carries input. So a page
// that keeps redrawing the same thing in every frame — a ticking clock, a
// moving banner, a number counting up — reads as at rest once that is all it
// does, while a list being drawn a few rows per frame does not.
//
// Which requests count: those over the network (http, https) begun after the
// action, except
//   - streams and messages that are not waited for by their nature: server
//     events (EventSource), beacons sent as a page goes (Ping), prefetches for
//     later, reports about the page's security policy;
//   - a request to an address (origin and path) that already had a request
//     open when the action began: the page's own background traffic — long
//     polling, live updates — which has nothing to do with the action;
//   - a frame's document: the frame's load is followed instead (above). A frame
//     from another site loads in another process, which reports to its own
//     connection, not this one;
//   - a request made by a document that has since been replaced (the page
//     navigated away, a frame went): it belongs to a page that is gone. A page
//     sends such requests as it is left — "keepalive" reports that Chrome
//     carries on for it but never says are finished;
//   - a request a document began while it was still loading, once Chrome has
//     said the document loaded: such a request is part of the load, and Chrome
//     has judged the load done — the network all but quiet ("networkAlmostIdle")
//     or, until it says that, "load". Pages keep connections open from their
//     load (live updates, long polling, a stream of adverts) that would
//     otherwise hold every wait open. The cost: data a page fetches during its
//     load that is still on its way when Chrome says so is not waited for, and
//     the first read of that page may show it before the data has arrived.
// Code, styles and data (stylesheet, script, XHR, fetch) are waited for until
// they have fully arrived; anything else (an image, a font, media) until its
// answer has begun to arrive, by which time the page can lay itself out —
// Playwright's tools for models draw the line in the same place. What decides
// is what comes back: data whose answer turns out to be a picture, a sound, a
// video, a font or a stream (a tracking pixel, an event stream) is laid out,
// or kept open, as those are, and is done once it has begun to arrive.
//
// One bound is kept, for a page that never comes to rest (a request that is
// never answered, a page that changes something new in every frame): the
// allowance the browser connection gives any single request
// (REPLY_GRACE_MS in lib/connect.js). Past it the wait ends, and the outcome
// says what was still going on.

const WORLD_NAME = 'browser-agent';

const NEEDED_IN_FULL = new Set(['Stylesheet', 'Script', 'XHR', 'Fetch']);
const NOT_WAITED_FOR = new Set(['EventSource', 'Ping', 'Prefetch', 'CSPViolationReport', 'WebSocket', 'Document']);
// Answers the page does not read to the end before showing them.
const NOT_READ_TO_THE_END = /^(?:image|audio|video|font)\/|^text\/event-stream\b|^multipart\/x-mixed-replace\b/i;
const LOADED = new Set(['load', 'networkAlmostIdle']);

// ─── In the page ─────────────────────────────────────────────────────────────
//
// Runs in the isolated world, in the tab's own document. Serialised and sent
// with Runtime.evaluate; it must not refer to anything outside itself. It
// keeps one object, globalThis.__browserAgentWatch, in that world (a world
// lives as long as its document; asking for it again gives the same one).
//
// It observes the document, the open shadow roots in it and the documents of
// the frames it may reach (same origin), and counts animation frames. While
// the document is hidden there are no frames: then each turn of the page's
// task queue counts as one.
function pageWatch(inputEvents) {
  const existing = globalThis.__browserAgentWatch;
  if (existing) return existing.arm();

  let armed = false;
  let ticking = false;
  let touched = new Set();      // nodes changed in this frame
  let previous = new Set();     // nodes changed in the frame before
  let grew = false;             // this frame added more nodes than it removed
  let scrolled = false;
  let input = false;
  let sawInput = false;         // input (or a scroll) has reached the page since it was armed
  const inputWaiters = new Set();
  let frames = 0;
  let changes = 0;
  let roots = [];               // the documents and shadow roots being watched
  let seen = new WeakSet();
  const waiters = [];

  const watchFrame = (el) => {
    let doc = null;
    try { doc = el.contentDocument; } catch {}
    if (doc) watchRoot(doc);
  };
  const watchInside = (node) => {
    if (!node || (node.nodeType !== 1 && node.nodeType !== 9 && node.nodeType !== 11)) return;
    const visit = (el) => {
      if (el.shadowRoot) watchRoot(el.shadowRoot);
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') watchFrame(el);
    };
    if (node.nodeType === 1) visit(node);
    const walker = (node.ownerDocument || node).createTreeWalker(node, 1 /* elements */);
    for (let el = walker.nextNode(); el; el = walker.nextNode()) visit(el);
  };
  const observer = new MutationObserver((records) => {
    for (const r of records) {
      changes++;
      touched.add(r.target);
      if (r.type === 'childList') {
        if (r.addedNodes.length > r.removedNodes.length) grew = true;
        for (const n of r.addedNodes) watchInside(n);
      }
    }
  });
  const arrived = () => {
    sawInput = true;
    for (const go of [...inputWaiters]) go();
  };
  const onScroll = () => { scrolled = true; arrived(); };
  const onInput = () => { input = true; arrived(); };
  // A frame that loads (again) has a new document to watch.
  const onLoad = (e) => {
    const t = e.target;
    if (t && (t.tagName === 'IFRAME' || t.tagName === 'FRAME')) watchFrame(t);
  };
  const listen = (root, on) => {
    const target = root.defaultView || root;   // a document's window, or the shadow root itself
    const method = on ? 'addEventListener' : 'removeEventListener';
    target[method]('scroll', onScroll, { capture: true, passive: true });
    for (const type of inputEvents) target[method](type, onInput, { capture: true, passive: true });
    if (root.defaultView) root[method]('load', onLoad, { capture: true });
  };
  function watchRoot(root) {
    if (seen.has(root)) return;
    seen.add(root);
    roots.push(root);
    observer.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
    listen(root, true);
    watchInside(root);
  }

  const report = () => ({ frames, changes, hidden: document.hidden });
  // Frames are counted only while someone is waiting for quiet (changes are
  // noted all along). One tick at a time: a tab that goes into the background
  // mid-wait (a click opened another tab in front of it) has no more frames, so
  // the tick that was waiting for one is replaced by one that does not wait.
  const channel = new MessageChannel();
  let pending = 0;
  function schedule() {
    ticking = true;
    const mine = ++pending;
    const run = () => { if (mine === pending) tick(); };
    if (document.hidden) { channel.port1.onmessage = run; channel.port2.postMessage(0); }
    else requestAnimationFrame(run);
  }
  document.addEventListener('visibilitychange', () => { if (armed && ticking) schedule(); });
  function tick() {
    ticking = false;
    if (!armed) return;
    let fresh = grew || scrolled || input;
    if (!fresh) for (const n of touched) if (!previous.has(n)) { fresh = true; break; }
    previous = touched;
    touched = new Set();
    grew = scrolled = input = false;
    frames++;
    for (let i = waiters.length - 1; i >= 0; i--) {
      const w = waiters[i];
      w.quiet = fresh ? 0 : w.quiet + 1;
      if (w.quiet >= 2) { waiters.splice(i, 1); w.resolve(report()); }
    }
    if (waiters.length) schedule();
  }
  const api = {
    arm() {
      for (const root of roots) listen(root, false);
      observer.disconnect();
      roots = [];
      seen = new WeakSet();
      touched = new Set();
      previous = new Set();
      grew = scrolled = input = false;
      sawInput = false;
      frames = 0;
      changes = 0;
      armed = true;
      watchRoot(document);
      return true;
    },
    // Resolves once two frames in a row have changed nothing new.
    //
    // `expectMs`: the action sent input to the page — a click, a key, the
    // wheel. Real input comes through the system and the browser, not straight
    // to the page, and can arrive after two frames have passed: the page would
    // read as at rest before it had even been touched. So the quiet frames are
    // counted only once the input has arrived (or the page has scrolled) — or
    // once `expectMs` has gone by without it, when it went somewhere the page
    // does not see: a menu the browser draws itself, a frame from another site.
    quiet(expectMs = 0) {
      if (!armed) api.arm();
      return new Promise(resolve => {
        const start = () => {
          waiters.push({ quiet: 0, resolve });
          if (!ticking) schedule();
        };
        if (!(expectMs > 0) || sawInput) return start();
        let timer = null;
        const go = () => { inputWaiters.delete(go); clearTimeout(timer); start(); };
        inputWaiters.add(go);
        timer = setTimeout(go, expectMs);
      });
    },
    disarm() {
      armed = false;
      for (const root of roots) listen(root, false);
      observer.disconnect();
      roots = [];
      seen = new WeakSet();
      for (const w of waiters.splice(0)) w.resolve(report());
      return report();
    },
  };
  globalThis.__browserAgentWatch = api;
  return api.arm();
}

// Input the page may receive from an action: its arrival counts as something
// happening, so the two quiet frames are counted from after it.
// (pointerover: the pointer came onto something — what a hover is.)
const INPUT_EVENTS = ['pointerdown', 'pointerup', 'pointerover', 'mousedown', 'mouseup', 'click', 'keydown', 'keyup', 'input', 'change', 'wheel'];
const ARM = `(${pageWatch.toString()})(${JSON.stringify(INPUT_EVENTS)})`;
const QUIET = (expectMs) => `globalThis.__browserAgentWatch.quiet(${Number(expectMs) > 0 ? Math.round(Number(expectMs)) : 0})`;
const DISARM = 'globalThis.__browserAgentWatch && globalThis.__browserAgentWatch.disarm()';

// ─── In Node ─────────────────────────────────────────────────────────────────

// The address a request is for, without its query: a long poll asks the same
// address again and again with a new query each time.
function addressOf(url) {
  try { const u = new URL(url); return u.origin + u.pathname; } catch { return String(url || ''); }
}

// Reconnecting, a closed tab, a lost connection: the tab this tracker watches
// is gone, and nothing more will come from it.
function isGone(err) {
  const msg = String(err?.message || err || '');
  return /WebSocket|Session closed|Target closed|not attached|ECONNRESET|ECONNREFUSED|No target with given id/i.test(msg);
}

// What one tab is doing, kept up to date from the moment it is attached: its
// open requests, which frames are loading, whether its document has loaded, and
// an open dialog. One tracker per connection (a tab), made by the Session.
class PageActivity {
  constructor(client, { mainFrameId = null, allowance }) {
    this.client = client;
    this.mainFrameId = mainFrameId;
    this.allowance = allowance;
    this.requests = new Map();   // requestId → { address, type, startedAt, answered, done, endedAt }
    this.documents = new Map();  // frameId → { loaderId, events: Set of lifecycle event names }
    this.loads = new Map();      // loaderId → { loadedAt, almostIdleAt }: when (in seq) Chrome said so
    this.replaced = new Set();   // loaderIds of documents that have since been replaced
    this.loading = new Map();    // frameId → { arrived: bool } for frames with a load under way
    this.dialog = null;          // { type, message, url, defaultPrompt } while one is open
    this.seq = 0;                // goes up with everything that matters to a wait
    this.closed = false;
    this.supported = null;       // unknown until attached
    this._wakers = new Set();
    this._listeners = [];
    this._attached = null;
  }

  attach() {
    if (!this._attached) this._attached = this._attach();
    return this._attached;
  }

  async _attach() {
    const c = this.client;
    if (typeof c?.on !== 'function' || typeof c?.Page?.setLifecycleEventsEnabled !== 'function') {
      this.supported = false;
      return;
    }
    const on = (name, fn) => { c.on(name, fn); this._listeners.push([name, fn]); };
    on('Page.javascriptDialogOpening', (p) => {
      this.dialog = { type: p.type, message: p.message, url: p.url, defaultPrompt: p.defaultPrompt };
      this._bump();
    });
    on('Page.javascriptDialogClosed', () => { this.dialog = null; this._bump(); });
    on('Page.lifecycleEvent', (p) => this._lifecycle(p));
    on('Page.frameNavigated', (p) => this._navigated(p));
    on('Page.frameStartedLoading', (p) => { this.loading.set(p.frameId, { arrived: false }); this._bump(); });
    on('Page.frameStoppedLoading', (p) => { this.loading.delete(p.frameId); this._bump(); });
    on('Page.frameDetached', (p) => {
      const doc = this.documents.get(p.frameId);
      if (doc) this.replaced.add(doc.loaderId);
      this.loading.delete(p.frameId);
      this.documents.delete(p.frameId);
      this._bump();
    });
    on('Network.requestWillBeSent', (p) => this._request(p));
    on('Network.responseReceived', (p) => {
      const r = this.requests.get(p.requestId);
      if (!r || r.answered) return;
      r.answered = true;
      r.notReadToTheEnd = NOT_READ_TO_THE_END.test(String(p.response?.mimeType || ''));
      this._bump();
    });
    on('Network.loadingFinished', (p) => this._ended(p.requestId));
    on('Network.loadingFailed', (p) => this._ended(p.requestId));
    on('disconnect', () => this.detach());

    await c.Page.enable();
    try { await c.Network?.enable?.(); } catch {}
    // Switching lifecycle events on also replays what has already happened to
    // the documents in the tab, so a page that loaded before we arrived is known
    // to have loaded.
    await c.Page.setLifecycleEventsEnabled({ enabled: true });
    this.supported = true;
  }

  detach() {
    if (this.closed) return;
    this.closed = true;
    for (const [name, fn] of this._listeners) {
      try { this.client.removeListener(name, fn); } catch {}
    }
    this._listeners = [];
    this._bump();
  }

  _bump() {
    this.seq++;
    for (const wake of [...this._wakers]) wake();
  }

  // Resolves at the next change that matters to a wait, or after `ms`.
  next(ms) {
    return new Promise(resolve => {
      let timer = null;
      const wake = () => { clearTimeout(timer); this._wakers.delete(wake); resolve(); };
      this._wakers.add(wake);
      timer = setTimeout(wake, Math.max(0, ms));
      timer.unref?.();
    });
  }

  // Frame `frameId` now shows document `loaderId`; the one it showed before is gone.
  _document(frameId, loaderId) {
    let doc = this.documents.get(frameId);
    if (!doc || doc.loaderId !== loaderId) {
      if (doc) this.replaced.add(doc.loaderId);
      this.documents.set(frameId, doc = { loaderId, events: new Set() });
    }
    // (A page brought back from the back-forward cache is its old document again.)
    this.replaced.delete(loaderId);
    return doc;
  }

  _lifecycle({ frameId, loaderId, name }) {
    const doc = this._document(frameId, loaderId);
    doc.events.add(name);
    if (LOADED.has(name)) {
      let load = this.loads.get(loaderId);
      if (!load) this.loads.set(loaderId, load = { loadedAt: null, almostIdleAt: null });
      if (load.loadedAt == null) load.loadedAt = this.seq + 1;
      if (name === 'networkAlmostIdle' && load.almostIdleAt == null) load.almostIdleAt = this.seq + 1;
    }
    if (LOADED.has(name) || name === 'init' || name === 'commit') this._bump();
  }

  // Did the document that began this request finish loading after the request
  // began? Then the request was part of its load (see "Which requests count").
  partOfALoad(r) {
    const load = this.loads.get(r.loaderId);
    const end = load ? (load.almostIdleAt ?? load.loadedAt) : null;
    return end != null && r.startedAt < end;
  }

  _navigated({ frame, type }) {
    if (!frame) return;
    if (!frame.parentId) this.mainFrameId = frame.id;
    // The document a loading frame was waiting for has arrived.
    const load = this.loading.get(frame.id);
    if (load) load.arrived = true;
    const doc = this._document(frame.id, frame.loaderId);
    // A page brought back from the back-forward cache loaded the first time
    // round; Chrome sends no new "load" for it.
    if (type === 'BackForwardCacheRestore') doc.events.add('load');
    this._bump();
  }

  _request(p) {
    // Only what goes over the network can keep a page waiting: a blob: or
    // data: address is part of the page already.
    if (!/^https?:/i.test(String(p.request?.url || ''))) return;
    const existing = this.requests.get(p.requestId);
    if (existing) {
      // A redirect: the same request, now for another address.
      existing.address = addressOf(p.request?.url);
      this._bump();
      return;
    }
    this.requests.set(p.requestId, {
      address: addressOf(p.request?.url),
      type: p.type || 'Other',
      loaderId: p.loaderId || null,
      startedAt: this.seq + 1,
      answered: false,
      done: false,
    });
    this._bump();
  }

  _ended(requestId) {
    const r = this.requests.get(requestId);
    if (!r) return;
    r.done = true;
    this.requests.delete(requestId);
    this._bump();
  }

  // A frame's current document: loaded, as far as Chrome has said.
  documentLoaded(frameId = this.mainFrameId) {
    const doc = this.documents.get(frameId);
    if (!doc) return true;                     // nothing known about it: nothing to wait for
    for (const name of doc.events) if (LOADED.has(name)) return true;
    return false;
  }

  // Is a frame of the tab still loading? One that has started loading another
  // document is, until that document has arrived and loaded. (Chrome says it has
  // stopped loading only at "load", which a page with one picture that never
  // arrives never reaches: "networkAlmostIdle" is enough.)
  stillLoading() {
    for (const [frameId, load] of this.loading) {
      if (!load.arrived || !this.documentLoaded(frameId)) return true;
    }
    return false;
  }

  openAddresses() {
    return new Set([...this.requests.values()].filter(r => !r.done).map(r => r.address));
  }

  // Run something in the page's isolated world; never while a dialog is open
  // (the page cannot answer then, and the call would hang until it closes).
  async evaluate(expression, { awaitPromise = false } = {}) {
    if (this.dialog) throw new Error('a dialog is open');
    const frameId = this.mainFrameId;
    const { executionContextId } = await this.client.Page.createIsolatedWorld({ frameId, worldName: WORLD_NAME });
    const { result, exceptionDetails } = await this.client.Runtime.evaluate({
      expression, contextId: executionContextId, awaitPromise, returnByValue: true,
    });
    if (exceptionDetails) throw new Error(exceptionDetails.exception?.description || exceptionDetails.text || 'the page watcher failed');
    return result?.value;
  }

  watch() {
    return new ActionWatch(this);
  }
}

// One wait: armed before an action, settled after it.
class ActionWatch {
  constructor(activity) {
    this.activity = activity;
    this.mark = activity.seq;                         // what happens after this is the action's doing
    this.background = activity.openAddresses();       // addresses the page already had a request open to
    this.document = activity.documents.get(activity.mainFrameId)?.loaderId ?? null;   // the document the action began on
    this.page = null;                                 // what the page-side watcher reported last
    this.stopped = false;
  }

  // Start watching the page itself. Best-effort: a page that cannot be watched
  // (a dialog is open, a document that is going away) is still waited on
  // through what Chrome reports.
  async arm() {
    if (!this.activity.supported || this.activity.dialog) return;
    await this.activity.evaluate(ARM).catch(() => null);
  }

  // Requests that hold the wait open.
  _counted() {
    let n = 0;
    for (const r of this.activity.requests.values()) {
      if (r.done || r.startedAt <= this.mark) continue;
      if (NOT_WAITED_FOR.has(r.type) || this.background.has(r.address)) continue;
      if (this.activity.replaced.has(r.loaderId) || this.activity.partOfALoad(r)) continue;
      if (r.answered && (!NEEDED_IN_FULL.has(r.type) || r.notReadToTheEnd)) continue;
      n++;
    }
    return n;
  }

  // Is anything that the wait must sit out going on? Loading, a document that
  // has not loaded yet, or requests the action started.
  _busy() {
    const a = this.activity;
    return a.stillLoading() || !a.documentLoaded() || this._counted() > 0;
  }

  // Resolves when the page has reacted and come to rest. The outcome says why
  // the wait ended:
  //   'quiet'   the page has come to rest;
  //   'dialog'  the page opened a dialog and is stopped until it is answered;
  //   'gone'    the tab went away (closed, or the session moved to another tab);
  //   'busy'    the allowance ran out while the page was still busy — `still`
  //             says with what;
  //   'unsupported'  the session cannot be watched (a hand-made one).
  // `reacted` says whether the page did anything at all: changed, or loaded
  // another document.
  //
  // `expectInputMs` (see quiet() in the page): the action sent input to the
  // page; wait for it to arrive, for at most this long, before counting quiet
  // frames.
  async settled({ expectInputMs = 0 } = {}) {
    const a = this.activity;
    const start = Date.now();
    const deadline = start + a.allowance;
    const outcome = (reason, extra = {}) => ({
      reason,
      waitedMs: Date.now() - start,
      reacted: (this.page?.changes || 0) > 0 || (a.documents.get(a.mainFrameId)?.loaderId ?? null) !== this.document,
      ...extra,
    });
    if (!a.supported) return outcome('unsupported');

    for (;;) {
      if (a.closed) return outcome('gone');
      if (a.dialog) return outcome('dialog', { dialog: a.dialog });
      if (Date.now() >= deadline) return outcome('busy', { still: this._still() });

      // Something is loading, or requests the action started are still open:
      // wait for the next thing Chrome reports.
      if (this._busy()) {
        await a.next(deadline - Date.now());
        continue;
      }

      // Nothing open: ask the page whether it is still changing. Meanwhile
      // Chrome may report something that matters (a request the page needs, a
      // load, a dialog): then look again from the top. Anything else it reports
      // (background traffic, an image arriving) does not interrupt.
      const asked = this._pageQuiet(expectInputMs);
      let answer;
      for (;;) {
        const got = await Promise.race([asked.then(v => ({ v })), a.next(deadline - Date.now()).then(() => null)]);
        if (got) { answer = got.v; break; }
        if (a.closed || a.dialog || Date.now() >= deadline || this._busy()) { answer = undefined; break; }
      }
      if (answer === undefined) continue;                   // something that matters happened: look again
      if (answer === 'gone') return outcome('gone');
      if (answer === null) {
        // The page could not be asked. When its document is being replaced,
        // Chrome is reporting the load, and that is waited on. Otherwise this
        // is a document the watcher cannot run in (a PDF viewer, an error
        // page): what Chrome reports is all there is to go on, and it says the
        // page is at rest.
        if (this._busy()) continue;
        return outcome('quiet', { watched: false });
      }
      this.page = answer;
      if (this._busy()) continue;
      return outcome('quiet', { frames: answer.frames });
    }
  }

  // Two quiet frames on the page. Resolves with the page-side report; null when
  // the page could not be asked (its document is being replaced: the loading
  // signals take over); 'gone' when the tab has gone.
  async _pageQuiet(expectInputMs = 0) {
    try {
      // The document may be new since the action began (it navigated): the
      // watcher is set up in it first. Then the input plainly arrived — it is
      // what made the page go — and is not waited for in the new document.
      const armedHere = await this.activity.evaluate(`!!globalThis.__browserAgentWatch`);
      if (!armedHere) await this.activity.evaluate(ARM);
      return await this.activity.evaluate(QUIET(armedHere ? expectInputMs : 0), { awaitPromise: true });
    } catch (err) {
      if (isGone(err)) return 'gone';
      return null;
    }
  }

  _still() {
    const a = this.activity;
    const still = [];
    const open = this._counted();
    if (open) still.push(`${open} request${open === 1 ? '' : 's'} open`);
    if (a.stillLoading() || !a.documentLoaded()) still.push('loading');
    if (!still.length) still.push('changing');
    return still;
  }

  // Stop watching the page. Not waited for: while a dialog is open the page
  // cannot answer, and there is nothing to wait for.
  stop() {
    if (this.stopped) return;
    this.stopped = true;
    if (this.activity.supported && !this.activity.dialog && !this.activity.closed) {
      this.activity.evaluate(DISARM).catch(() => {});
    }
  }
}

module.exports = {
  PageActivity, ActionWatch, addressOf, pageWatch,
  WORLD_NAME, NEEDED_IN_FULL, NOT_WAITED_FOR, INPUT_EVENTS,
};
