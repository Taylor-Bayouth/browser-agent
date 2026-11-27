'use strict';

// Unit tests for the browser-control core: the page listing (reduce), the
// validator, the executor driven by a fake browser-input driver, the OpenAI tool
// interface, and the controller that ties them together. No Chrome, no network,
// no model, and no real mouse or keyboard; launch tests stub CDP/process
// discovery rather than touching a real browser.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { reduce, computeBriefHash } = require('../lib/reduce');
const { validate } = require('../lib/validate');
const registry = require('../lib/actions');
const { createExecutor } = require('../lib/execute');
const { loadConfig, deepMerge, dropMistyped, assertDriverOnly, DEFAULTS, ConfigError } = require('../lib/config');
const { normalizeUrl, back, clickablePoint, bestQuadRect } = require('../lib/executors/page');
const osExec = require('../lib/executors/os');
const { collectRegions, collectPasswordIds, buildSnapshotMaps, hiddenSourceUrl, setHiddenSourceUrl } = require('../lib/extract');
const { toolDefinitions, parseToolCall, toAction, toolAnswer } = require('../lib/tools');
const { openBrowser, RefSpace } = require('../lib/browser');
const { readPage, renderPage } = require('../lib/observe');
const { writeOutput, safeName } = require('../lib/output');

// ─── tiny sequential runner ──────────────────────────────────────────────────
// Sequential matters: every executor shares the injected fake driver hook, so
// tests must not run concurrently.

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  ✓', name); passed++; }
  catch (err) { console.error('  ✗', name); console.error('   ', err.stack || err.message); failed++; }
}

// ─── fixtures ────────────────────────────────────────────────────────────────

// A fresh brief each call so refs stay valid every turn. bbox uses the array
// form to also exercise bboxArr→obj normalization.
function makeBrief(overrides = {}) {
  return {
    schemaVersion: '2.0',
    url: 'http://example.test/',
    title: 'Example',
    timestamp: '2026-01-01T00:00:00Z',
    viewport: { width: 1000, height: 800, scrollX: 0, scrollY: 0 },
    elements: [{ ref: '@e1', role: 'textbox', name: 'Search', bbox: [100, 200, 300, 40] }],
    text: [{ ref: '@t1', role: 'heading', name: 'Welcome', bbox: [100, 50, 300, 30] }],
    lookup: { '@e1': 111, '@t1': 222 },
    stats: {},
    ...overrides,
  };
}

// ─── fake browser-input driver ───────────────────────────────────────────────
// Stands in for the native helper process, so the real os executor runs end to
// end with no binary, no Accessibility permission, and no real mouse or
// keyboard. `ops` records the input it was asked to send (move, click, type,
// key, scroll, …); `probes` records the read-only safety checks (frontapp,
// idle, webarea). Pass `{ [op]: fn }` to make one op answer differently or throw.
const PROBE_OPS = new Set(['ping', 'version', 'frontapp', 'idle', 'webarea', 'pos', 'axtrusted']);
function makeFakeDriver(overrides = {}) {
  const ops = [];
  const probes = [];
  return {
    ops,
    probes,
    async init() {},
    async close() {},
    async send(cmd) {
      (PROBE_OPS.has(cmd.op) ? probes : ops).push(cmd);
      if (overrides[cmd.op]) return overrides[cmd.op](cmd);
      if (cmd.op === 'frontapp') return { bundleId: 'com.google.Chrome', name: 'Google Chrome' };
      if (cmd.op === 'idle') return { userIdleMs: Number.MAX_SAFE_INTEGER };  // nobody at the keyboard
      return {};
    },
  };
}

// Every executor built in this file gets a fake driver — the real helper is
// never spawned. `lastDriver` is the one handed to the most recently built
// executor (tests run sequentially); a test that needs a driver that
// misbehaves queues it with nextDriver() before the executor is created.
let lastDriver = null;
let queuedDriver = null;
osExec.createInputClient = () => {
  lastDriver = queuedDriver || makeFakeDriver();
  queuedDriver = null;
  return lastDriver;
};
function nextDriver(overrides) {
  queuedDriver = makeFakeDriver(overrides);
  return queuedDriver;
}

// Input ops a driver received, filtered by op name.
const sent = (driver, op) => driver.ops.filter(o => o.op === op);

// Executor options for tests: humanize off, so there is no random aim jitter
// and no humanlike pauses — input lands on exact, assertable coordinates.
const TEST_EXECUTOR = { humanize: { enabled: false } };

// Fake CDP session. It carries only what the os executor READS to aim input —
// viewport metrics and window bounds, set so a viewport point maps to the same
// screen point — and it has no CDP `Input` domain at all: input must reach the
// page through the driver, never through CDP.
function makeFakeSession(briefQueue) {
  const calls = [];
  const settleArgs = [];
  let extractCount = 0;
  const client = {
    DOM: {
      enable: async () => {},
      getDocument: async () => {},
    },
    Page: {
      bringToFront: async () => {},
      getLayoutMetrics: async () => ({
        cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1000, clientHeight: 800 },
        cssVisualViewport: { clientWidth: 1000, clientHeight: 800 },
      }),
    },
    Target: { getTargets: async () => ({ targetInfos: [{ targetId: 'T1', type: 'page' }] }) },
    Browser: {
      getWindowForTarget: async () => ({ windowId: 1 }),
      // A window exactly the size of the viewport at the screen origin: no
      // browser-chrome offset, so screen coordinates equal viewport coordinates.
      getWindowBounds: async () => ({ bounds: { left: 0, top: 0, width: 1000, height: 800 } }),
    },
    Runtime: {
      evaluate: async (p) => { calls.push(['evaluate', p]); return { result: {} }; },
    },
  };
  return {
    _target: { id: 'T1' },
    client,
    calls,
    settleArgs,
    get extractCount() { return extractCount; },
    async extract() {
      const b = briefQueue[Math.min(extractCount, briefQueue.length - 1)];
      extractCount++;
      return typeof b === 'function' ? b() : b;   // function ⇒ fresh brief per call
    },
    async settle(opts) { settleArgs.push(opts); return 0; },
    async close() {},
  };
}

function action(verb, extra = {}) {
  const { args = {}, ...rest } = extra;
  return { kind: 'action', verb, args, ...rest };
}

// An OpenAI Chat Completions tool call, exactly as a model emits one.
let callSeq = 0;
function toolCall(name, args = {}) {
  return { id: `call_${++callSeq}`, type: 'function', function: { name, arguments: JSON.stringify(args) } };
}

// A second page, different from makeBrief()'s, for "the action changed the page".
function resultsBrief(overrides = {}) {
  return makeBrief({
    url: 'http://example.test/results',
    title: 'Results',
    elements: [{ ref: '@e1', role: 'link', name: 'First result', bbox: [100, 300, 200, 20] }],
    text: [{ ref: '@t1', role: 'heading', name: 'Results', bbox: [100, 50, 300, 30] }],
    lookup: { '@e1': 333, '@t1': 444 },
    ...overrides,
  });
}

// Controller config for tests: no real waiting, humanize off.
const TEST_CONFIG = {
  page: { inResults: true, waitForChange: true, pollMs: 0, maxNoChangePolls: 1, maxSparsePageRetries: 0 },
  settle: { afterActionMs: 0, maxMs: 0 },
  executor: TEST_EXECUTOR,
};

const scratchDirs = [];
function scratchDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-agent-test-'));
  scratchDirs.push(dir);
  return dir;
}

// A controller over a fake session + fake driver. `briefs` is the sequence of
// snapshots extract() returns (the last one repeats); pass functions so each
// extract gets a fresh object, as a real one does.
async function openTestBrowser(briefs, opts = {}) {
  const session = makeFakeSession(briefs);
  const browser = await openBrowser({
    session,
    preflight: false,
    outputDir: opts.outputDir || scratchDir(),
    pageInResults: opts.pageInResults,
    config: deepMerge(TEST_CONFIG, opts.config || {}),
  });
  return { browser, session, driver: lastDriver };
}

// ─── suites ──────────────────────────────────────────────────────────────────

async function reduceSuite() {
  console.log('\nreduce:');

  await test('interleaves @e and @t in reading order without coordinates', () => {
    const v = reduce(makeBrief(), { includeText: true });
    const lines = v.listing.split('\n');
    assert.ok(lines[0].includes('@t1'), 'heading (y=50) sorts first');
    assert.ok(lines[1].includes('@e1'), 'textbox (y=200) sorts second');
    assert.ok(!/\(\d+,\d+\)/.test(v.listing), 'no coords expected');
  });

  await test('includeText:false drops @t lines', () => {
    const v = reduce(makeBrief(), { includeText: false });
    assert.ok(!v.listing.includes('@t1'));
    assert.ok(v.listing.includes('@e1'));
  });

  await test('marks the focused element and carries url/title', () => {
    const brief = makeBrief({
      url: 'http://example.test/x',
      title: 'X',
      elements: [{ ref: '@e1', role: 'textbox', name: 'Search', bbox: [100, 200, 300, 40], focused: true }],
    });
    const v = reduce(brief, {});
    assert.match(v.listing, /\(focused\)/, 'focused marker present');
    assert.strictEqual(v.url, 'http://example.test/x');
    assert.strictEqual(v.title, 'X');
  });

  await test('cleans noisy link URLs in the listing', () => {
    const brief = makeBrief({
      elements: [{
        ref: '@e1',
        role: 'link',
        name: 'Result',
        url: `https://example.test/path?q=keep&utm_campaign=nope&gs_lcrp=${'x'.repeat(800)}#frag`,
        bbox: [100, 200, 300, 40],
      }],
      text: [],
      lookup: { '@e1': 111 },
    });
    const listing = reduce(brief, {}).listing;
    assert.match(listing, /https:\/\/example\.test\/path\?q=keep/);
    assert.ok(!listing.includes('utm_campaign'), 'tracking param should be dropped');
    assert.ok(!listing.includes('gs_lcrp'), 'google boilerplate param should be dropped');
    assert.ok(!listing.includes('#frag'), 'fragment should be dropped');
  });

  await test('dedupeText collapses consecutive identical text', () => {
    const brief = makeBrief({
      elements: [],
      text: [
        { ref: '@t1', role: 'paragraph', name: 'Same', bbox: [0, 10, 50, 10] },
        { ref: '@t2', role: 'paragraph', name: 'Same', bbox: [0, 20, 50, 10] },
        { ref: '@t3', role: 'paragraph', name: 'Other', bbox: [0, 30, 50, 10] },
      ],
      lookup: {},
    });
    const v = reduce(brief, { dedupeText: true });
    assert.strictEqual((v.listing.match(/Same/g) || []).length, 1, 'adjacent identical collapses');
    assert.ok(v.listing.includes('Other'));
  });

  await test('bbox-less nodes do not throw and order deterministically', () => {
    const brief = makeBrief({
      elements: [{ ref: '@e1', role: 'button', name: 'A' }, { ref: '@e2', role: 'link', name: 'B' }],
      text: [], lookup: { '@e1': 1, '@e2': 2 },
    });
    assert.strictEqual(reduce(brief, {}).listing, reduce(brief, {}).listing);
  });

  await test('computeBriefHash: stable on content, ignores bbox, changes on name', () => {
    const a = makeBrief();
    assert.strictEqual(computeBriefHash(a), computeBriefHash(makeBrief()));
    const moved = makeBrief({ elements: [{ ref: '@e1', role: 'textbox', name: 'Search', bbox: [9, 9, 1, 1] }] });
    assert.strictEqual(computeBriefHash(a), computeBriefHash(moved), 'bbox excluded from hash');
    const renamed = makeBrief({ elements: [{ ref: '@e1', role: 'textbox', name: 'Find', bbox: [100, 200, 300, 40] }] });
    assert.notStrictEqual(computeBriefHash(a), computeBriefHash(renamed), 'name change busts hash');
  });

  await test('renders unreadable regions in reading order with an @r ref + crop hint', () => {
    const brief = makeBrief({
      elements: [],
      text: [{ ref: '@t1', role: 'heading', name: 'Sales', bbox: [0, 10, 100, 20] }],
      regions: [{ ref: '@r1', role: 'canvas', bbox: [0, 100, 640, 480], inViewport: true }],
    });
    const v = reduce(brief, { includeText: true });
    const lines = v.listing.split('\n');
    assert.ok(lines[0].includes('@t1'), 'heading (y=10) sorts above the canvas (y=100)');
    const region = lines.find(l => l.includes('[@r1]'));
    assert.ok(region, 'region line present with its @r ref');
    assert.ok(region.includes('canvas') && region.includes('640×480'), 'role and dimensions shown');
    assert.ok(region.includes('take_screenshot @r1'), 'points the model at a cropped screenshot of this ref');
    assert.ok(!/\(\d+,\d+\)/.test(region), 'region line omits coordinates');
  });

  await test('computeBriefHash: regions bust the hash, position does not', () => {
    const without = makeBrief({ regions: [] });
    const withCanvas = makeBrief({ regions: [{ role: 'canvas', bbox: [0, 0, 10, 10], inViewport: true }] });
    assert.notStrictEqual(computeBriefHash(without), computeBriefHash(withCanvas), 'gaining a region re-prompts');
    const moved = makeBrief({ regions: [{ role: 'canvas', bbox: [500, 500, 10, 10], inViewport: true }] });
    assert.strictEqual(computeBriefHash(withCanvas), computeBriefHash(moved), 'region bbox excluded from hash');
  });

  await test('collapses internal whitespace so a multi-line name stays on one line', () => {
    const brief = makeBrief({
      // a wrapped button label / alt text with hard line breaks and tabs
      elements: [{ ref: '@e1', role: 'button', name: 'Add\n   to\t cart', bbox: [10, 10, 80, 30] }],
      text: [{ ref: '@t1', role: 'paragraph', name: 'line one\nline two', bbox: [10, 60, 200, 40] }],
      lookup: { '@e1': 1, '@t1': 2 },
    });
    const listing = reduce(brief, { includeText: true }).listing;
    assert.strictEqual(listing.split('\n').length, 2, 'two nodes ⇒ exactly two lines (no embedded newline)');
    assert.ok(listing.includes('"Add to cart"'), 'whitespace runs collapse to single spaces');
    assert.ok(listing.includes('"line one line two"'), 'text node names collapse too');
  });

  await test('truncates an over-long interactive name (stretched-link cards)', () => {
    const long = 'x'.repeat(500);
    const brief = makeBrief({
      elements: [{ ref: '@e1', role: 'link', name: long, bbox: [10, 10, 80, 30] }],
      text: [], lookup: { '@e1': 1 },
    });
    const line = reduce(brief, { includeText: false, maxTextChars: 200 }).listing;
    assert.ok(line.includes('…'), 'long name is ellipsized');
    assert.ok(line.length < long.length, 'rendered line is shorter than the raw name');
  });

  await test('surfaces required and invalid form-field states', () => {
    const brief = makeBrief({
      elements: [{ ref: '@e1', role: 'textbox', name: 'Email', required: true, invalid: true, bbox: [10, 10, 200, 30] }],
      text: [], lookup: { '@e1': 1 },
    });
    const listing = reduce(brief, { includeText: false }).listing;
    assert.match(listing, /\(required\)/, 'required marker present');
    assert.match(listing, /\(invalid\)/, 'invalid marker present');
  });

  await test('does not flag the AX "false" invalid token (full-mode raw value)', () => {
    // full-mode briefs carry the raw AX token; "false" is a truthy string and
    // must NOT render as (invalid).
    const brief = makeBrief({
      elements: [{ ref: '@e1', role: 'textbox', name: 'Email', invalid: 'false', bbox: [10, 10, 200, 30] }],
      text: [], lookup: { '@e1': 1 },
    });
    assert.ok(!reduce(brief, { includeText: false }).listing.includes('(invalid)'), '"false" token is not invalid');
  });

  await test('marks a popup-opening control, and an element below the fold with ↓', () => {
    const brief = makeBrief({
      elements: [
        { ref: '@e1', role: 'button', name: 'Account', haspopup: 'menu', bbox: [10, 10, 80, 30], inViewport: true },
        { ref: '@e2', role: 'button', name: 'Load more', bbox: [10, 1500, 80, 30], inViewport: false },
      ],
      text: [], lookup: { '@e1': 1, '@e2': 2 },
    });
    const lines = reduce(brief, { includeText: false }).listing.split('\n');
    const account = lines.find(l => l.includes('@e1'));
    const loadMore = lines.find(l => l.includes('@e2'));
    assert.match(account, /\(opens menu\)/, 'haspopup token rendered in plain language');
    assert.ok(!account.endsWith('↓'), 'on-screen element gets no fold marker');
    assert.ok(loadMore.endsWith('↓'), 'below-fold element marked with ↓');
  });

  await test('haspopup: "listbox" reads as "opens list", "dialog" as "opens dialog", "false" shows nothing', () => {
    const brief = makeBrief({
      elements: [
        { ref: '@e1', role: 'combobox', name: 'State', haspopup: 'listbox', bbox: [10, 10, 80, 30] },
        { ref: '@e2', role: 'button', name: 'Settings', haspopup: 'dialog', bbox: [10, 50, 80, 30] },
        { ref: '@e3', role: 'button', name: 'Plain', haspopup: 'false', bbox: [10, 90, 80, 30] },
      ],
      text: [], lookup: { '@e1': 1, '@e2': 2, '@e3': 3 },
    });
    const listing = reduce(brief, { includeText: false }).listing;
    assert.match(listing, /\(opens list\)/);
    assert.match(listing, /\(opens dialog\)/);
    assert.ok(!/Plain.*opens/.test(listing), '"false" haspopup opens nothing');
  });
}

// Build a one-document DOMSnapshot from a compact node spec. Each node is
// { tag, parent, backend, attrs?: {name:val}, bounds?: [x,y,w,h], style?: {} }.
// Strings are interned into the shared table the way captureSnapshot returns them.
const SNAPSHOT_STYLE_PROPS = [
  'cursor', 'display', 'visibility', 'opacity', 'pointer-events',
  'position', 'z-index', 'background-color', 'background-image',
  'background-repeat', 'color',
  'font-size', 'font-weight', 'border-radius', 'overflow',
];

function makeSnapshot(nodeSpecs) {
  const strings = [];
  const intern = (s) => { let i = strings.indexOf(s); if (i < 0) { i = strings.length; strings.push(s); } return i; };
  const nodeName = [], parentIndex = [], backendNodeId = [], attributes = [];
  const layoutNodeIndex = [], bounds = [], styles = [];
  const cdIndex = [];   // contentDocumentIndex.index — iframes with an embedded (same-process) doc
  nodeSpecs.forEach((n, i) => {
    nodeName.push(intern(n.tag));
    parentIndex.push(n.parent ?? -1);
    backendNodeId.push(n.backend);
    const flat = [];
    for (const [k, val] of Object.entries(n.attrs || {})) { flat.push(intern(k)); flat.push(intern(String(val))); }
    attributes.push(flat);
    if (n.bounds) {
      layoutNodeIndex.push(i);
      bounds.push(n.bounds);
      styles.push(SNAPSHOT_STYLE_PROPS.map(prop => prop in (n.style || {}) ? intern(String(n.style[prop])) : -1));
    }
    if (n.contentDoc) cdIndex.push(i);
  });
  return {
    strings,
    documents: [{
      nodes: { nodeName, parentIndex, backendNodeId, attributes, contentDocumentIndex: { index: cdIndex, value: cdIndex.map(() => 0) } },
      layout: { nodeIndex: layoutNodeIndex, bounds, styles },
    }],
  };
}

async function regionSuite() {
  console.log('\ncollectRegions:');
  const viewport = { width: 1000, height: 2000, scrollX: 0, scrollY: 0 };

  await test('surfaces unnamed canvas/img; skips named, hidden, nested, titled, zero-size', () => {
    const snapshot = makeSnapshot([
      { tag: 'DIV',    parent: -1, backend: 100 },
      { tag: 'CANVAS', parent: 0,  backend: 101, bounds: [10, 10, 200, 100] },               // ✓ unnamed canvas
      { tag: 'IMG',    parent: 0,  backend: 102, attrs: { alt: 'product' }, bounds: [10, 120, 50, 50] }, // ✗ alt present
      { tag: 'IMG',    parent: 0,  backend: 103, bounds: [10, 180, 50, 50] },                // ✓ alt-less img
      { tag: 'BUTTON', parent: 0,  backend: 104, bounds: [10, 240, 40, 40] },
      { tag: 'svg',    parent: 4,  backend: 105, bounds: [12, 242, 16, 16] },                // ✗ icon inside button
      { tag: 'svg',    parent: 0,  backend: 106, bounds: [10, 300, 80, 80] },                // ✗ has <title> child
      { tag: 'title',  parent: 6,  backend: 107 },
      { tag: 'CANVAS', parent: 0,  backend: 108, attrs: { 'aria-hidden': 'true' }, bounds: [10, 400, 300, 200] }, // ✗ aria-hidden
      { tag: 'CANVAS', parent: 0,  backend: 109, bounds: [10, 620, 0, 0] },                  // ✗ zero-area
    ]);
    const maps = buildSnapshotMaps(snapshot);
    const regions = collectRegions(snapshot, maps, viewport, {});
    assert.deepStrictEqual(regions.map(r => r.role), ['canvas', 'image'], 'only the two unnamed graphics surface');
    assert.deepStrictEqual(regions[0].bbox, { x: 10, y: 10, width: 200, height: 100 }, 'canvas bbox in CSS px');
    assert.strictEqual(regions[0].inViewport, true);
    assert.strictEqual(regions[0].backendNodeId, 101, 'carries node id for lookup + crop');
    assert.strictEqual(regions[1].backendNodeId, 103);
  });

  await test('cross-origin iframe (no embedded doc) → an iframe region; same-origin does not', () => {
    const snapshot = makeSnapshot([
      { tag: 'DIV',    parent: -1, backend: 300 },
      { tag: 'IFRAME', parent: 0,  backend: 301, bounds: [0, 0, 400, 300] },                                  // ✓ cross-origin: no content doc in snapshot
      { tag: 'IFRAME', parent: 0,  backend: 302, bounds: [0, 320, 400, 300], contentDoc: true },              // ✗ same-origin: doc embedded + already extracted
      { tag: 'IFRAME', parent: 0,  backend: 303, attrs: { 'aria-hidden': 'true' }, bounds: [0, 700, 400, 300] }, // ✗ hidden from a11y
    ]);
    const maps = buildSnapshotMaps(snapshot);
    const regions = collectRegions(snapshot, maps, viewport, {});
    assert.deepStrictEqual(regions.map(r => r.role), ['iframe'], 'only the cross-origin iframe surfaces');
    assert.strictEqual(regions[0].backendNodeId, 301);
  });

  await test('aria-label names a graphic; inViewportOnly drops off-screen regions', () => {
    const snapshot = makeSnapshot([
      { tag: 'CANVAS', parent: -1, backend: 200, attrs: { 'aria-label': 'Revenue chart' }, bounds: [0, 0, 100, 100] }, // ✗ named
      { tag: 'CANVAS', parent: -1, backend: 201, bounds: [0, 5000, 100, 100] },              // off-screen (y beyond viewport)
    ]);
    const maps = buildSnapshotMaps(snapshot);
    assert.strictEqual(collectRegions(snapshot, maps, viewport, {}).length, 1, 'off-screen still listed without the filter');
    assert.strictEqual(collectRegions(snapshot, maps, viewport, { inViewportOnly: true }).length, 0, 'inViewportOnly drops it');
  });

  await test('surfaces URL-backed CSS backgrounds and filters layout/control backgrounds', () => {
    const snapshot = makeSnapshot([
      { tag: 'DIV', parent: -1, backend: 400 },
      { tag: 'DIV', parent: 0, backend: 401, bounds: [10, 10, 100, 100], style: {
        'background-image': 'url("https://cdn.test/profile.jpg")',
        'background-repeat': 'no-repeat',
      } }, // ✓ profile/photo-style CSS image
      { tag: 'DIV', parent: 0, backend: 402, bounds: [10, 130, 100, 100], style: {
        'background-image': 'url("https://cdn.test/tile.png")',
        'background-repeat': 'repeat',
      } }, // ✗ true repeating background
      { tag: 'BUTTON', parent: 0, backend: 403, bounds: [10, 250, 100, 100], style: {
        'background-image': 'url("https://cdn.test/icon.png")',
        'background-repeat': 'no-repeat',
      } }, // ✗ control background/icon
      { tag: 'DIV', parent: 0, backend: 404, bounds: [10, 370, 24, 24], style: {
        'background-image': 'url("https://cdn.test/tiny.png")',
        'background-repeat': 'no-repeat',
      } }, // ✗ tiny icon-ish background
      { tag: 'DIV', parent: 0, backend: 405, bounds: [10, 430, 100, 100], style: {
        'background-image': 'linear-gradient(red, blue)',
        'background-repeat': 'no-repeat',
      } }, // ✗ no URL
    ]);
    const maps = buildSnapshotMaps(snapshot);
    const regions = collectRegions(snapshot, maps, viewport, {});
    assert.deepStrictEqual(regions.map(r => r.role), ['image']);
    assert.strictEqual(regions[0].backendNodeId, 401);
    assert.strictEqual(hiddenSourceUrl(regions[0]), 'https://cdn.test/profile.jpg');
    assert.ok(!Object.keys(regions[0]).includes('__browserAgentSourceUrl'), 'source URL stays out of serialized region metadata');
  });

  await test('collectPasswordIds: finds <input type=password>, ignores other inputs/tags', () => {
    const snapshot = makeSnapshot([
      { tag: 'INPUT', parent: -1, backend: 1, attrs: { type: 'password' } },  // ✓ password
      { tag: 'INPUT', parent: -1, backend: 2, attrs: { type: 'text' } },      // ✗ text input
      { tag: 'INPUT', parent: -1, backend: 3 },                               // ✗ no type
      { tag: 'DIV',   parent: -1, backend: 4, attrs: { type: 'password' } },  // ✗ not an input
    ]);
    const ids = collectPasswordIds(snapshot);
    assert.ok(ids.has(1), 'password input is collected');
    assert.ok(!ids.has(2) && !ids.has(3) && !ids.has(4), 'everything else is excluded');
  });
}

async function screenshotSuite() {
  console.log('\nscreenshot (crop):');
  const { screenshot } = require('../lib/screenshot');

  const fakeSession = () => {
    const calls = [];
    return { calls, client: { Page: { captureScreenshot: async (p) => { calls.push(p); return { data: 'BASE64PNG' }; } } } };
  };

  await test('no ref → whole viewport, no clip', async () => {
    const s = fakeSession();
    const out = await screenshot({ session: s, brief: makeBrief() });
    assert.strictEqual(s.calls[0].clip, undefined, 'no clip param');
    assert.strictEqual(s.calls[0].captureBeyondViewport, undefined);
    assert.strictEqual(out.cropped, false);
    assert.strictEqual(out.image, 'BASE64PNG', 'the captured image is handed back');
  });

  await test('region ref → clip from its bbox, captureBeyondViewport on (off-screen ok)', async () => {
    const s = fakeSession();
    const brief = makeBrief({
      regions: [{ ref: '@r1', role: 'canvas', bbox: { x: 5, y: 600, width: 640, height: 480 }, inViewport: false }],
    });
    const out = await screenshot({ session: s, brief, ref: '@r1' });
    assert.deepStrictEqual(s.calls[0].clip, { x: 5, y: 600, width: 640, height: 480, scale: 1 });
    assert.strictEqual(s.calls[0].captureBeyondViewport, true, 'off-screen graphic captured without scrolling');
    assert.strictEqual(out.cropped, true);
    assert.strictEqual(out.ref, '@r1');
  });

  await test('element ref with array bbox is normalized to a clip', async () => {
    const s = fakeSession();
    const out = await screenshot({ session: s, brief: makeBrief(), ref: '@e1' });  // bbox [100,200,300,40]
    assert.deepStrictEqual(s.calls[0].clip, { x: 100, y: 200, width: 300, height: 40, scale: 1 });
    assert.strictEqual(out.cropped, true);
  });

  await test('unknown/boxless ref degrades to a full-viewport capture', async () => {
    const s = fakeSession();
    const out = await screenshot({ session: s, brief: makeBrief(), ref: '@r9' });
    assert.strictEqual(s.calls[0].clip, undefined);
    assert.strictEqual(out.cropped, false);
  });

  await test('quality tiers by ref: a cropped read is higher quality than a whole-page look', async () => {
    const s1 = fakeSession();
    const out1 = await screenshot({ session: s1, brief: makeBrief() });   // no ref → whole viewport
    const s2 = fakeSession();
    const brief = makeBrief({ regions: [{ ref: '@r1', role: 'canvas', bbox: { x: 0, y: 0, width: 100, height: 100 }, inViewport: true }] });
    await screenshot({ session: s2, brief, ref: '@r1' });                  // ref → cropped read
    assert.strictEqual(s1.calls[0].format, 'jpeg');
    assert.strictEqual(s2.calls[0].format, 'jpeg');
    assert.ok(s2.calls[0].quality > s1.calls[0].quality, 'cropped read encoded at higher quality than a full-page look');
    assert.strictEqual(out1.mimeType, 'image/jpeg');
    assert.strictEqual(out1.ext, 'jpg');
  });
}

async function osGateSuite() {
  console.log('\nos backend (input gate):');
  const { ensureInputSafe, pageToScreen } = require('../lib/executors/os');

  // Minimal fake of the browser-input helper client: send() answers the gate
  // probes. Deliberately NO `Page` domain — the real helper is a JSON-RPC client
  // over the Swift binary, not a CDP client, so ensureInputSafe must never reach
  // for `.Page` (foregrounding lives in pageToScreen, which holds the CDP client).
  const fakeClient = (overrides = {}) => ({
    idleGuard: { enabled: false, thresholdMs: 0 },
    send: async ({ op }) => (op === 'frontapp' ? { bundleId: 'com.google.Chrome' } : {}),
    ...overrides,
  });

  await test('passes once Chrome is frontmost, using only the helper protocol (no CDP Page)', async () => {
    const calls = [];
    const client = fakeClient({
      send: async ({ op }) => { calls.push(op); return op === 'frontapp' ? { bundleId: 'com.google.Chrome' } : {}; },
    });
    await ensureInputSafe(client);   // must resolve without ever touching client.Page
    assert.ok(calls.includes('frontapp'), 'checked Chrome is frontmost');
  });

  await test('aborts (wait:false) when Chrome is not the frontmost app', async () => {
    const client = fakeClient({
      send: async ({ op }) => (op === 'frontapp' ? { bundleId: 'com.apple.Terminal', name: 'Terminal' } : {}),
    });
    await assert.rejects(() => ensureInputSafe(client, { wait: false }), /not the frontmost app/);
  });

  // Foregrounding the followed tab moved here from the input gate: pageToScreen
  // holds the CDP client (session.client, with a real Page domain), so this is
  // where the pinned target's window is actually raised before input lands.
  const screenSession = (over = {}) => ({
    _target: { id: 'T1' },
    client: {
      Page: {
        bringToFront: over.bringToFront || (async () => {}),
        getLayoutMetrics: async () => ({
          cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1000, clientHeight: 800 },
          cssVisualViewport: { clientWidth: 1000, clientHeight: 800 },
        }),
      },
      Target: { getTargets: async () => ({ targetInfos: [{ targetId: 'T1', type: 'page' }] }) },
      Browser: {
        getWindowForTarget: async () => ({ windowId: 1 }),
        getWindowBounds: async () => ({ bounds: { left: 0, top: 0, width: 1000, height: 900 } }),
      },
    },
  });

  await test('pageToScreen raises the pinned target window before converting coords', async () => {
    let raised = false;
    const session = screenSession({ bringToFront: async () => { raised = true; } });
    await pageToScreen(session, 100, 100, { viewportRelative: true });
    assert.ok(raised, 'brought the pinned target window to front so input lands on it');
  });

  await test('pageToScreen still maps coords when the raise fails (best-effort)', async () => {
    const session = screenSession({ bringToFront: async () => { throw new Error('detached target'); } });
    const screen = await pageToScreen(session, 100, 100, { viewportRelative: true });
    assert.ok(Number.isFinite(screen.x) && Number.isFinite(screen.y), 'coordinate mapping proceeds despite a failed raise');
  });

  await test('pageToScreen falls back when native viewport origin is unavailable', async () => {
    const session = screenSession();
    const inputClient = { send: async () => { throw new Error('old helper'); } };
    const screen = await pageToScreen(session, 100, 100, { viewportRelative: true, inputClient });
    assert.deepStrictEqual(screen, { x: 100, y: 200 });
  });

  if (process.platform === 'darwin') {
    await test('pageToScreen prefers macOS AXWebArea origin when available', async () => {
      const session = screenSession();
      const inputClient = { send: async ({ op }) => {
        assert.strictEqual(op, 'webarea');
        return { x: 10, y: 20, width: 1000, height: 800, source: 'macos-ax-webarea' };
      } };
      const screen = await pageToScreen(session, 100, 100, { viewportRelative: true, inputClient });
      assert.deepStrictEqual(screen, { x: 110, y: 120 });
    });
  }
}

async function validateSuite() {
  console.log('\nvalidate:');

  await test('accepts well-formed click/type/scroll/press/wait', () => {
    const { ok, errors } = validate([
      action('click', { ref: '@e1' }),
      action('type', { ref: '@e1', args: { text: 'hi' } }),
      action('scroll', { args: { direction: 'down' } }),
      action('press', { args: { key: 'Enter' } }),
      action('wait', { args: { ms: 10 } }),
    ], { '@e1': 111 }, registry);
    assert.strictEqual(errors.length, 0, JSON.stringify(errors));
    assert.strictEqual(ok.length, 5);
  });

  await test('click accepts both @e and @t targets', () => {
    const lookup = { '@e1': 111, '@t1': 222 };
    const { ok, errors } = validate([
      action('click', { ref: '@e1' }),
      action('click', { ref: '@t1' }),
    ], lookup, registry);
    assert.strictEqual(errors.length, 0, JSON.stringify(errors));
    assert.strictEqual(ok.length, 2);
  });

  await test('rejects wrong ref type, unknown action, missing arg, bad/absent ref', () => {
    const lookup = { '@e1': 111, '@t1': 222 };
    const cases = [
      [action('type', { ref: '@t1', args: { text: 'x' } }), /requires ref type/],  // type is @e-only
      [action('frobnicate', { ref: '@e1' }), /unknown action/],
      [action('type', { ref: '@e1', args: {} }), /missing required arg "text"/],
      [action('click', { ref: '@e9' }), /not on the current page/],
      [action('click'), /requires a ref/],
      [action('click', { ref: 'the search box' }), /is not a ref/],
      [action('scroll', { args: {} }), /missing required arg "direction"/],
      [action('wait', { args: {} }), /missing required arg "ms"/],
    ];
    for (const [act, re] of cases) {
      const { ok, errors } = validate([act], lookup, registry);
      assert.strictEqual(ok.length, 0);
      assert.match(errors[0].error, re);
    }
  });

  await test('names that only exist on Object.prototype are not actions', () => {
    for (const verb of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      const { ok, errors } = validate([action(verb)], {}, registry);
      assert.strictEqual(ok.length, 0, `${verb} must not validate`);
      assert.match(errors[0].error, /unknown action/);
    }
  });

  await test('enum args are checked, without regard to case', () => {
    const good = validate([
      action('scroll', { args: { direction: 'Down' } }),
      action('press', { args: { key: 'enter' } }),
      action('press', { args: { key: 'ArrowDown' } }),
    ], {}, registry);
    assert.strictEqual(good.errors.length, 0, JSON.stringify(good.errors));

    const badDirection = validate([action('scroll', { args: { direction: 'sideways' } })], {}, registry);
    assert.match(badDirection.errors[0].error, /"direction" must be one of up, down, left, right/);
    const badKey = validate([action('press', { args: { key: 'F5' } })], {}, registry);
    assert.match(badKey.errors[0].error, /"key" must be one of Enter, Tab, Escape/);
  });

  await test('a ref missing its "@" is repaired; a ref on a ref-less action is dropped', () => {
    const fix = action('click', { ref: 'e1' });
    const drop = action('press', { ref: '@e1', args: { key: 'Tab' } });
    const { ok, errors } = validate([fix, drop], { '@e1': 111 }, registry);
    assert.strictEqual(errors.length, 0, JSON.stringify(errors));
    assert.strictEqual(ok[0].ref, '@e1');
    assert.ok(!('ref' in ok[1]), 'press takes no ref');
  });

  await test('tolerates extra args', () => {
    const { ok } = validate([action('press', { args: { key: 'Enter', bogus: 1 } })], {}, registry);
    assert.strictEqual(ok.length, 1);
  });

  await test('take_screenshot: optional ref — accepts @e/@t/@r, valid with none', () => {
    const lookup = { '@e1': 111, '@t1': 222, '@r1': 333 };
    for (const ref of ['@e1', '@t1', '@r1']) {
      const { ok, errors } = validate([action('take_screenshot', { ref })], lookup, registry);
      assert.strictEqual(ok.length, 1, `${ref} accepted: ${JSON.stringify(errors)}`);
    }
    const { ok } = validate([action('take_screenshot')], lookup, registry);
    assert.strictEqual(ok.length, 1, 'no ref is valid — full-viewport capture');
  });

  await test('save_file accepts a url, or an image ref (@v / @r)', () => {
    const lookup = { '@e1': 111, '@r1': 333, '@v1': 'https://cdn.test/cat.jpg' };
    for (const ref of ['@r1', '@v1']) {
      const { ok, errors } = validate([action('save_file', { ref })], lookup, registry);
      assert.strictEqual(ok.length, 1, `${ref} accepted: ${JSON.stringify(errors)}`);
    }
    assert.strictEqual(validate([action('save_file', { args: { url: 'https://x.test/a.pdf' } })], lookup, registry).ok.length, 1);
    assert.match(validate([action('save_file', { ref: '@e1' })], lookup, registry).errors[0].error, /requires ref type @v or @r/);
  });

  await test('take_screenshot: a present-but-unknown ref is rejected', () => {
    const { ok, errors } = validate([action('take_screenshot', { ref: '@r9' })], { '@r1': 333 }, registry);
    assert.strictEqual(ok.length, 0);
    assert.match(errors[0].error, /not on the current page/);
  });

  await test('only visual actions accept an @r ref; click/read_text reject it', () => {
    const lookup = { '@r1': 333 };
    for (const verb of ['click', 'read_text']) {
      const { ok, errors } = validate([action(verb, { ref: '@r1' })], lookup, registry);
      assert.strictEqual(ok.length, 0, `${verb} must reject @r`);
      assert.match(errors[0].error, /requires ref type/);
    }
  });

  await test('malformed action records an error instead of throwing', () => {
    const { ok, errors } = validate([null, 'bad'], {}, registry);
    assert.strictEqual(ok.length, 0);
    assert.strictEqual(errors.length, 2);
    assert.match(errors[0].error, /action must be an object/);
  });

  await test('non-array actions payload records an error instead of throwing', () => {
    const { ok, errors } = validate({ verb: 'click', args: {} }, {}, registry);
    assert.strictEqual(ok.length, 0);
    assert.strictEqual(errors.length, 1);
    assert.match(errors[0].error, /actions must be an array/);
  });
}

async function executeSuite() {
  console.log('\nexecute (os executor, fake driver):');

  await test('click moves the cursor to the bbox center, then clicks, through the driver', async () => {
    const session = makeFakeSession([makeBrief()]);
    const exec = createExecutor(TEST_EXECUTOR, { afterActionMs: 0, maxMs: 0 });
    const [obs] = await exec.execute([action('click', { ref: '@e1' })], session, makeBrief());
    assert.strictEqual(obs.status, 'ok', obs.error);
    assert.deepStrictEqual(lastDriver.ops.map(o => o.op), ['move', 'click']);
    const [move] = sent(lastDriver, 'move');
    assert.strictEqual(move.x, 250);  // 100 + 300/2
    assert.strictEqual(move.y, 220);  // 200 + 40/2
    assert.strictEqual(sent(lastDriver, 'click')[0].button, 'left');
  });

  await test('click on a @t text node moves the cursor to its bbox center', async () => {
    const session = makeFakeSession([makeBrief()]);
    const exec = createExecutor(TEST_EXECUTOR, { afterActionMs: 0, maxMs: 0 });
    const [obs] = await exec.execute([action('click', { ref: '@t1' })], session, makeBrief());
    assert.strictEqual(obs.status, 'ok', obs.error);
    assert.deepStrictEqual(lastDriver.ops.map(o => o.op), ['move', 'click']);
    const [move] = sent(lastDriver, 'move');
    assert.strictEqual(move.x, 250);  // @t1 bbox [100,50,300,30] → 100 + 300/2
    assert.strictEqual(move.y, 65);   // 50 + 30/2
  });

  await test('type clicks the field to focus it, then types through the driver', async () => {
    const session = makeFakeSession([makeBrief()]);
    const exec = createExecutor(TEST_EXECUTOR, {});
    const [obs] = await exec.execute([action('type', { ref: '@e1', args: { text: 'hello' } })], session, makeBrief());
    assert.strictEqual(obs.status, 'ok', obs.error);
    // Real focus comes from a real click on the field; the text follows as keystrokes.
    assert.deepStrictEqual(lastDriver.ops.map(o => o.op), ['move', 'click', 'key', 'type']);
    assert.strictEqual(sent(lastDriver, 'move')[0].x, 250);
    assert.strictEqual(sent(lastDriver, 'type')[0].text, 'hello');
  });

  await test('type with submit:true presses Enter through the driver after typing', async () => {
    const session = makeFakeSession([makeBrief()]);
    const exec = createExecutor(TEST_EXECUTOR, {});
    const [obs] = await exec.execute([action('type', { ref: '@e1', args: { text: 'hello', submit: true } })], session, makeBrief());
    assert.strictEqual(obs.status, 'ok', obs.error);
    const tail = lastDriver.ops.slice(-2);
    assert.strictEqual(tail[0].op, 'type');
    assert.deepStrictEqual({ op: tail[1].op, key: tail[1].key }, { op: 'key', key: 'enter' });
  });

  await test('press sends one key through the driver, under the driver\'s own name for it', async () => {
    // The tool definition uses DOM key names; the driver knows them as
    // enter/tab/escape/backspace/space/up/down/left/right/home/end/pageup/pagedown.
    const expected = {
      Enter: 'enter', Tab: 'tab', Escape: 'escape', Backspace: 'backspace', Space: 'space',
      ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
      Home: 'home', End: 'end', PageUp: 'pageup', PageDown: 'pagedown',
    };
    assert.deepStrictEqual(Object.keys(expected), registry.press.argEnums.key, 'every key the tool offers is covered here');
    for (const [key, driverName] of Object.entries(expected)) {
      const session = makeFakeSession([makeBrief()]);
      const exec = createExecutor(TEST_EXECUTOR, {});
      const [obs] = await exec.execute([action('press', { args: { key } })], session, makeBrief());
      assert.strictEqual(obs.status, 'ok', obs.error);
      assert.strictEqual(lastDriver.ops.length, 1);
      assert.deepStrictEqual({ op: lastDriver.ops[0].op, key: lastDriver.ops[0].key }, { op: 'key', key: driverName }, key);
    }
  });

  await test('scroll down parks the cursor at the viewport center and sends a downward wheel', async () => {
    const session = makeFakeSession([makeBrief()]);
    const exec = createExecutor(TEST_EXECUTOR, {});
    const [obs] = await exec.execute([action('scroll', { args: { direction: 'down' } })], session, makeBrief());
    assert.strictEqual(obs.status, 'ok', obs.error);
    assert.deepStrictEqual(lastDriver.ops.map(o => o.op), ['move', 'scroll']);
    const [move] = sent(lastDriver, 'move');
    assert.strictEqual(move.x, 500);
    assert.strictEqual(move.y, 400);
    const [wheel] = sent(lastDriver, 'scroll');
    // OS wheel sign is the gesture direction: negative dy moves the content down.
    assert.ok(wheel.dy < 0, 'down scrolls with a negative OS wheel delta');
    assert.strictEqual(wheel.dx, 0);
  });

  await test('unknown scroll direction is an error observation with no wheel sent', async () => {
    const session = makeFakeSession([makeBrief()]);
    const exec = createExecutor(TEST_EXECUTOR, {});
    const [obs] = await exec.execute([action('scroll', { args: { direction: 'sideways' } })], session, makeBrief());
    assert.strictEqual(obs.status, 'error');
    assert.match(obs.error, /unknown scroll direction/);
    assert.strictEqual(sent(lastDriver, 'scroll').length + sent(lastDriver, 'scrollGesture').length, 0);
  });

  await test('read_text returns a node\'s full name and sends no input', async () => {
    const session = makeFakeSession([makeBrief()]);
    const exec = createExecutor(TEST_EXECUTOR, {});
    const [obs] = await exec.execute([action('read_text', { ref: '@t1' })], session, makeBrief());
    assert.strictEqual(obs.status, 'ok', obs.error);
    assert.deepStrictEqual(obs.detail, { text: 'Welcome' });
    assert.strictEqual(lastDriver.ops.length, 0, 'reading is not input');
  });

  await test('read_text falls back to the node\'s HTML, tag-stripped, when it has no name', async () => {
    const brief = makeBrief({ text: [{ ref: '@t1', role: 'generic', name: '', bbox: [0, 0, 10, 10] }] });
    const session = makeFakeSession([brief]);
    session.client.DOM.getOuterHTML = async ({ backendNodeId }) => {
      assert.strictEqual(backendNodeId, 222);
      return { outerHTML: '<div><p>First &amp; second</p><script>x()</script><br>third</div>' };
    };
    const exec = createExecutor(TEST_EXECUTOR, {});
    const [obs] = await exec.execute([action('read_text', { ref: '@t1' })], session, brief);
    assert.strictEqual(obs.detail.text, 'First & second third');
  });

  await test('the input gate is checked before input is sent', async () => {
    const session = makeFakeSession([makeBrief()]);
    const exec = createExecutor(TEST_EXECUTOR, { afterActionMs: 0, maxMs: 0 });
    await exec.execute([action('click', { ref: '@e1' })], session, makeBrief());
    assert.ok(lastDriver.probes.some(o => o.op === 'frontapp'), 'confirmed Chrome is frontmost');
    assert.ok(lastDriver.probes.some(o => o.op === 'idle'), 'confirmed the human is not using the machine');
  });

  await test('input is refused, with nothing sent, while Chrome is not frontmost', async () => {
    const session = makeFakeSession([makeBrief()]);
    // frontmostTimeoutMs bounds the gate's wait so the refusal surfaces at once.
    nextDriver({ frontapp: () => ({ bundleId: 'com.apple.Terminal', name: 'Terminal' }) });
    const exec = createExecutor({ ...TEST_EXECUTOR, frontmostTimeoutMs: 1 }, { afterActionMs: 0, maxMs: 0 });
    await assert.rejects(
      () => exec.execute([action('click', { ref: '@e1' })], session, makeBrief()),
      /has not been frontmost/
    );
    assert.strictEqual(lastDriver.ops.length, 0, 'no input reached another application');
  });

  await test('no mouse or keyboard input is ever sent over CDP', async () => {
    const session = makeFakeSession([makeBrief()]);
    // Any touch of CDP's Input domain would be the removed synthetic-input route.
    const touched = [];
    session.client.Input = new Proxy({}, {
      get: (_target, method) => { touched.push(String(method)); return async () => {}; },
    });
    const exec = createExecutor(TEST_EXECUTOR, { afterActionMs: 0, maxMs: 0 });
    const brief = makeBrief();
    const obs = [];
    for (const act of [
      action('click', { ref: '@e1' }),
      action('type', { ref: '@e1', args: { text: 'hi', submit: true } }),
      action('press', { args: { key: 'Tab' } }),
      action('scroll', { args: { direction: 'down' } }),
    ]) obs.push(...await exec.execute([act], session, brief));
    assert.ok(obs.every(o => o.status === 'ok'), JSON.stringify(obs.map(o => o.error)));
    assert.deepStrictEqual(touched, [], 'the CDP Input domain must never be used');
    assert.deepStrictEqual(
      [...new Set(lastDriver.ops.map(o => o.op))].sort(),
      ['click', 'key', 'move', 'scroll', 'type'],
      'every input went through the driver'
    );
  });

  await test('no source file sends input over CDP (the removed route stays removed)', () => {
    // Static guard: CDP's Input domain (Input.dispatchMouseEvent,
    // Input.dispatchKeyEvent, Input.insertText, Input.synthesize*) is the
    // synthetic-input route this project no longer has.
    const root = path.resolve(__dirname, '..');
    const cdpInput = /\bInput\s*\.\s*(dispatch|insertText|synthesize)/;
    const isScript = (name) => /\.(js|mjs|cjs)$/.test(name);
    const offenders = [];
    const check = (full) => {
      if (cdpInput.test(fs.readFileSync(full, 'utf8'))) offenders.push(path.relative(root, full));
    };
    const scan = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) scan(full);
        else if (isScript(entry.name)) check(full);
      }
    };
    for (const dir of ['lib', 'tools', 'examples']) scan(path.join(root, dir));
    for (const name of fs.readdirSync(root)) {
      if (isScript(name)) check(path.join(root, name));
    }
    assert.deepStrictEqual(offenders, []);
  });

  await test('no source file connects to a model (the core stays browser-only)', () => {
    // Static guard for the other removed thing: model connection code. Only the
    // example is allowed to load a model client or name a model endpoint.
    const root = path.resolve(__dirname, '..');
    const modelCode = /require\(\s*['"](openai|@anthropic-ai\/sdk|@google\/genai|ollama)['"]\s*\)|api\.openai\.com|api\.anthropic\.com|generativelanguage\.googleapis\.com|chat\/completions|_API_KEY/;
    const isScript = (name) => /\.(js|mjs|cjs)$/.test(name);
    const offenders = [];
    const check = (full) => {
      if (modelCode.test(fs.readFileSync(full, 'utf8'))) offenders.push(path.relative(root, full));
    };
    const scan = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) scan(full);
        else if (isScript(entry.name)) check(full);
      }
    };
    for (const dir of ['lib', 'tools']) scan(path.join(root, dir));
    for (const name of fs.readdirSync(root)) {
      if (isScript(name)) check(path.join(root, name));
    }
    assert.deepStrictEqual(offenders, []);
  });

  await test('wait sleeps without sending input and still settles', async () => {
    const session = makeFakeSession([makeBrief()]);
    const exec = createExecutor(TEST_EXECUTOR, { afterActionMs: 0, maxMs: 0 });
    const [obs] = await exec.execute([action('wait', { args: { ms: 1 } })], session, makeBrief());
    assert.strictEqual(obs.status, 'ok', obs.error);
    assert.deepStrictEqual(obs.detail, { waitedMs: 1 });
    assert.strictEqual(lastDriver.ops.length, 0, 'wait sends no input');
    assert.deepStrictEqual(session.settleArgs[0], { afterActionMs: 0, maxMs: 0 });
  });

  await test('wait rejects unreasonable durations', async () => {
    const session = makeFakeSession([makeBrief()]);
    const exec = createExecutor(TEST_EXECUTOR, {});
    const [obs] = await exec.execute([action('wait', { args: { ms: 30001 } })], session, makeBrief());
    assert.strictEqual(obs.status, 'error');
    assert.match(obs.error, /wait\.ms/);
    assert.strictEqual(session.settleArgs.length, 0, 'rejected wait does not settle');
  });

  await test('settle receives the caller\'s settle config', async () => {
    const session = makeFakeSession([makeBrief()]);
    const exec = createExecutor(TEST_EXECUTOR, { afterActionMs: 321, maxMs: 999 });
    await exec.execute([action('press', { args: { key: 'Tab' } })], session, makeBrief());
    assert.deepStrictEqual(session.settleArgs[0], { afterActionMs: 321, maxMs: 999 });
  });

  await test('invalid ref yields an error observation, not a throw, and sends no input', async () => {
    const session = makeFakeSession([makeBrief()]);
    const exec = createExecutor(TEST_EXECUTOR, {});
    const [obs] = await exec.execute([action('click', { ref: '@e9' })], session, makeBrief());
    assert.strictEqual(obs.status, 'error');
    assert.match(obs.error, /not found in brief/);
    assert.strictEqual(lastDriver.ops.length, 0);
  });

  await test('an action name can never reach the driver\'s lifecycle methods', async () => {
    const session = makeFakeSession([makeBrief()]);
    const exec = createExecutor(TEST_EXECUTOR, {});
    for (const verb of ['init', 'close', 'waitUntilReady', 'name', 'handlers', 'constructor']) {
      const [obs] = await exec.execute([action(verb)], session, makeBrief());
      assert.strictEqual(obs.status, 'error', `${verb} must not run`);
      assert.match(obs.error, /is not implemented/);
    }
  });

  await test('a leftover request for the removed cdp backend is refused, not silently ignored', () => {
    assert.throws(() => createExecutor({ backend: 'cdp' }, {}), /cdp input backend was removed/);
    // The old default spelled out is still accepted.
    assert.doesNotThrow(() => createExecutor({ backend: 'os', ...TEST_EXECUTOR }, {}));
  });
}

async function targetingSuite() {
  console.log('\nclick targeting & hit-test:');

  // A CDP client that serves content quads + layout metrics, for the precise
  // (non-fallback) clickablePoint path.
  function quadSession({ quads, layout }) {
    return {
      client: {
        DOM: {
          enable: async () => {},
          getDocument: async () => {},
          scrollIntoViewIfNeeded: async () => {},
          getContentQuads: async () => ({ quads }),
        },
        Page: { getLayoutMetrics: async () => layout },
      },
    };
  }
  const layout1k = { cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 1000, clientHeight: 800 } };

  await test('bestQuadRect picks the largest viewport-visible quad', () => {
    const small = [0, 0, 20, 0, 20, 20, 0, 20];        // 20×20 at origin
    const big   = [100, 100, 400, 100, 400, 300, 100, 300]; // 300×200
    const r = bestQuadRect([small, big], 1000, 800);
    assert.deepStrictEqual(r, { x: 100, y: 100, width: 300, height: 200 });
  });

  await test('bestQuadRect clamps a quad to the visible viewport', () => {
    const offBottom = [0, 700, 200, 700, 200, 1200, 0, 1200]; // extends past vh=800
    const r = bestQuadRect([offBottom], 1000, 800);
    assert.deepStrictEqual(r, { x: 0, y: 700, width: 200, height: 100 });
  });

  await test('clickablePoint aims at the content-quad center (viewport coords)', async () => {
    const quad = [10, 10, 110, 10, 110, 50, 10, 50]; // rect x10 y10 w100 h40
    const session = quadSession({ quads: [quad], layout: layout1k });
    const pt = await clickablePoint({ session, brief: makeBrief(), ref: '@e1' });
    assert.strictEqual(pt.source, 'quad');
    assert.strictEqual(pt.x, 60);  // 10 + 100/2
    assert.strictEqual(pt.y, 30);  // 10 + 40/2
  });

  await test('clickablePoint falls back to bbox center when quads unavailable', async () => {
    // No Page domain ⇒ precise path is skipped, bbox-center fallback is used.
    const session = { client: { DOM: { enable: async () => {}, getDocument: async () => {} } } };
    const pt = await clickablePoint({ session, brief: makeBrief(), ref: '@e1' });
    assert.strictEqual(pt.source, 'bbox');
    assert.strictEqual(pt.x, 250); // 100 + 300/2 - scroll(0)
    assert.strictEqual(pt.y, 220); // 200 + 40/2 - scroll(0)
  });

  // A CDP client for the occlusion probe folded into clickablePoint: getContentQuads
  // serves geometry, getNodeForLocation reports the topmost backendNodeId at a
  // point, describeNode returns a (pierced) subtree keyed by id. topmostAt(x,y)
  // lets a test vary the painted node by position — simulating a sibling that
  // covers only PART of the target's quad.
  function occlusionSession({ quads, layout, topmostAt, trees }) {
    return {
      client: {
        DOM: {
          enable: async () => {}, getDocument: async () => {}, scrollIntoViewIfNeeded: async () => {},
          getContentQuads: async () => ({ quads }),
          getNodeForLocation: async ({ x, y }) => ({ backendNodeId: topmostAt(x, y) }),
          describeNode: async ({ backendNodeId }) =>
            ({ node: trees[backendNodeId] || { backendNodeId, children: [] } }),
        },
        Page: { getLayoutMetrics: async () => layout },
      },
    };
  }
  // One 100×40 quad at (10,10): center (60,30); quincunx corners at x∈{35,85}, y∈{20,40}.
  const oneQuad = [10, 10, 110, 10, 110, 50, 10, 50];

  await test('clickablePoint returns the center when it hit-tests to the target', async () => {
    const session = occlusionSession({ quads: [oneQuad], layout: layout1k, topmostAt: () => 111, trees: {} });
    const pt = await clickablePoint({ session, brief: makeBrief(), ref: '@e1' });
    assert.strictEqual(pt.x, 60);
    assert.strictEqual(pt.y, 30);
  });

  await test('clickablePoint accepts a descendant of the target as the hit', async () => {
    const trees = { 111: { backendNodeId: 111, children: [{ backendNodeId: 999, children: [] }] } };
    const session = occlusionSession({ quads: [oneQuad], layout: layout1k, topmostAt: () => 999, trees });
    const pt = await clickablePoint({ session, brief: makeBrief(), ref: '@e1' });
    assert.strictEqual(pt.x, 60);   // 999 ∈ target subtree ⇒ center is accepted
    assert.strictEqual(pt.y, 30);
  });

  await test('clickablePoint accepts the target\'s own ::after pseudo-element as the hit', async () => {
    // Regression: some sites paint a decorative ::after pseudo-element
    // across the whole control, so getNodeForLocation returns that pseudo at every
    // candidate point. The pseudo lives in the target's `pseudoElements` (not
    // `children`), so the subtree walk must descend into it — otherwise the
    // element's own decoration reads as a foreign overlay and we throw a bogus
    // "covered" on a link that clicks fine.
    const trees = {
      111: { backendNodeId: 111, children: [], pseudoElements: [{ backendNodeId: 333, pseudoType: 'after', children: [] }] },
    };
    const session = occlusionSession({ quads: [oneQuad], layout: layout1k, topmostAt: () => 333, trees });
    const pt = await clickablePoint({ session, brief: makeBrief(), ref: '@e1' });
    assert.strictEqual(pt.x, 60);   // 333 ∈ target's pseudoElements ⇒ center is accepted
    assert.strictEqual(pt.y, 30);
  });

  await test('clickablePoint skips a covered center and clicks a clear corner', async () => {
    // An overlay (222) paints over only the center; the rest of the quad is the target.
    const trees = { 111: { backendNodeId: 111, children: [] }, 222: { backendNodeId: 222, children: [] } };
    const topmostAt = (x, y) => (x === 60 && y === 30) ? 222 : 111;
    const session = occlusionSession({ quads: [oneQuad], layout: layout1k, topmostAt, trees });
    const pt = await clickablePoint({ session, brief: makeBrief(), ref: '@e1' });
    assert.ok(!(pt.x === 60 && pt.y === 30), 'must not return the covered center');
    assert.strictEqual(pt.x, 35);   // first quincunx corner that resolves to the target
    assert.strictEqual(pt.y, 20);
  });

  await test('clickablePoint throws "covered" only when every candidate is covered', async () => {
    const trees = {
      111: { backendNodeId: 111, children: [] },                 // target subtree: no 222
      222: { backendNodeId: 222, nodeName: 'DIV', attributes: ['id', 'cookie-wall'], children: [] },
    };
    const session = occlusionSession({ quads: [oneQuad], layout: layout1k, topmostAt: () => 222, trees });
    await assert.rejects(
      () => clickablePoint({ session, brief: makeBrief(), ref: '@e1' }),
      /covered .*cookie-wall/
    );
  });

  await test('clickablePoint fails open (best-quad center) when hit-testing is unavailable', async () => {
    // Geometry present but no getNodeForLocation ⇒ aim at the center, no "covered".
    const session = quadSession({ quads: [oneQuad], layout: layout1k });
    const pt = await clickablePoint({ session, brief: makeBrief(), ref: '@e1' });
    assert.strictEqual(pt.x, 60);
    assert.strictEqual(pt.y, 30);
  });

  // Select-all is the platform accelerator: Cmd+A on macOS, Ctrl+A elsewhere.
  const isSelectAll = (o) => o.op === 'key' && o.key === 'a'
    && Array.isArray(o.modifiers) && (o.modifiers.includes('cmd') || o.modifiers.includes('ctrl'));

  await test('type clears the field by default (select-all before typing)', async () => {
    const session = makeFakeSession([makeBrief()]); // @e1 role 'textbox'
    const exec = createExecutor(TEST_EXECUTOR, {});
    await exec.execute([action('type', { ref: '@e1', args: { text: 'hi' } })], session, makeBrief());
    const names = lastDriver.ops.map(o => o.op);
    const selectAllAt = lastDriver.ops.findIndex(isSelectAll);
    assert.ok(selectAllAt >= 0, 'expected a select-all before typing');
    assert.ok(selectAllAt < names.indexOf('type'), 'select-all comes before the text');
    assert.strictEqual(sent(lastDriver, 'type')[0].text, 'hi');
  });

  await test('type with clear:false appends (no select-all)', async () => {
    const session = makeFakeSession([makeBrief()]);
    const exec = createExecutor(TEST_EXECUTOR, {});
    await exec.execute([action('type', { ref: '@e1', args: { text: 'hi', clear: false } })], session, makeBrief());
    assert.ok(!lastDriver.ops.some(isSelectAll), 'no select-all when clear:false');
    assert.strictEqual(sent(lastDriver, 'type')[0].text, 'hi');
  });

  await test('type does not select-all a non-text element', async () => {
    const brief = makeBrief({ elements: [{ ref: '@e1', role: 'button', name: 'Go', bbox: [100, 200, 80, 30] }] });
    const session = makeFakeSession([brief]);
    const exec = createExecutor(TEST_EXECUTOR, {});
    await exec.execute([action('type', { ref: '@e1', args: { text: 'hi' } })], session, brief);
    assert.ok(!lastDriver.ops.some(isSelectAll), 'button role is not cleared');
  });
}

async function withLaunchMocks({ pids = [], commands = {}, livePorts = [] }, fn) {
  const childProcess = require('child_process');
  const CDP = require('chrome-remote-interface');
  const launchPath = require.resolve('../lib/launch');
  const oldExecFileSync = childProcess.execFileSync;
  const oldList = CDP.List;
  delete require.cache[launchPath];

  childProcess.execFileSync = (cmd, args, opts) => {
    if (cmd === 'pgrep') {
      if (!pids.length) throw new Error('no process');
      return `${pids.join('\n')}\n`;
    }
    if (cmd === 'ps') {
      const pid = args[args.indexOf('-p') + 1];
      if (commands[pid]) return commands[pid];
      throw new Error(`unknown pid ${pid}`);
    }
    return oldExecFileSync(cmd, args, opts);
  };
  CDP.List = async ({ port }) => {
    if (livePorts.includes(Number(port))) return [];
    throw new Error(`no CDP on ${port}`);
  };

  try {
    return await fn(require('../lib/launch'));
  } finally {
    childProcess.execFileSync = oldExecFileSync;
    CDP.List = oldList;
    delete require.cache[launchPath];
  }
}

async function launchSuite() {
  console.log('\nlaunch:');

  await test('remoteDebuggingPortFromCommand parses Chrome command lines', () => {
    const { remoteDebuggingPortFromCommand } = require('../lib/launch');
    assert.strictEqual(remoteDebuggingPortFromCommand('chrome --remote-debugging-port=9223 --user-data-dir=/tmp/p'), 9223);
    assert.strictEqual(remoteDebuggingPortFromCommand('chrome --remote-debugging-port 9333'), 9333);
    assert.strictEqual(remoteDebuggingPortFromCommand('chrome --remote-debugging-port=0'), null);
    assert.strictEqual(remoteDebuggingPortFromCommand('chrome'), null);
  });

  await test('profile ownership is tied to the same debug port', async () => {
    if (process.platform === 'win32') return;
    await withLaunchMocks({
      pids: ['101', '102'],
      commands: {
        101: 'Google Chrome --user-data-dir=/tmp/browser-agent-profile --remote-debugging-port=9223',
        102: 'Google Chrome --type=renderer --user-data-dir=/tmp/browser-agent-profile --remote-debugging-port=9223',
      },
      livePorts: [9222, 9223],
    }, async ({ isOwnChrome, debugPortForProfile }) => {
      assert.strictEqual(await debugPortForProfile('/tmp/browser-agent-profile'), 9223);
      assert.strictEqual(await isOwnChrome(9223, '/tmp/browser-agent-profile'), true);
      assert.strictEqual(await isOwnChrome(9222, '/tmp/browser-agent-profile'), false);
    });
  });

  await test('launch reuses an existing browser-agent profile on a non-default port', async () => {
    if (process.platform === 'win32') return;
    await withLaunchMocks({
      pids: ['201'],
      commands: {
        201: 'Google Chrome --user-data-dir=/tmp/browser-agent-profile --remote-debugging-port=9224',
      },
      livePorts: [9224],
    }, async ({ launch }) => {
      assert.strictEqual(await launch({ port: 9222, userDataDir: '/tmp/browser-agent-profile' }), 9224);
    });
  });
}

async function backSuite() {
  console.log('\nback + history:');
  const historyClient = ({ currentIndex, entries, onNavigate } = {}) => ({
    Page: {
      enable: async () => {},
      getNavigationHistory: async () => ({ currentIndex, entries }),
      navigateToHistoryEntry: async ({ entryId }) => { onNavigate && onNavigate(entryId); },
    },
    // readyState 'complete' lets waitUntilLoaded short-circuit (bfcache restore).
    Runtime: { evaluate: async () => ({ result: { value: 'complete' } }) },
  });

  await test('back navigates to the previous history entry', async () => {
    let toEntry = null;
    const session = { client: historyClient({
      currentIndex: 2,
      entries: [{ id: 10 }, { id: 11 }, { id: 12 }],
      onNavigate: (id) => { toEntry = id; },
    }) };
    await back({ session });
    assert.strictEqual(toEntry, 11);  // entries[currentIndex - 1]
  });

  await test('back throws (non-fatal) when there is no previous page and no other tabs', async () => {
    const session = { client: historyClient({ currentIndex: 0, entries: [{ id: 10 }] }) };
    await assert.rejects(() => back({ session }), /no previous page/);
  });

  await test('back closes the tab and follows when no history but other tabs exist', async () => {
    let closedId = null;
    let followed = false;
    const session = {
      client: {
        ...historyClient({ currentIndex: 0, entries: [{ id: 10 }] }),
        Target: {
          getTargets: async () => ({ targetInfos: [
            { type: 'page', targetId: 'tab-A' },
            { type: 'page', targetId: 'tab-B' },
          ]}),
          closeTarget: async ({ targetId }) => { closedId = targetId; },
        },
      },
      _target: { id: 'tab-A' },
      followActiveTab: async () => { followed = true; },
    };
    await back({ session });   // must not throw
    assert.strictEqual(closedId, 'tab-A', 'closed the no-history tab');
    assert.ok(followed, 'followActiveTab called to re-pin the session');
  });

  await test('back validates with no ref or args', () => {
    const { ok, errors } = validate([action('back')], {}, registry);
    assert.strictEqual(errors.length, 0, JSON.stringify(errors));
    assert.strictEqual(ok.length, 1);
  });

  await test('the driver backend has a handler for exactly the actions the executor forwards to it', () => {
    // read_page is answered by the controller and wait by the executor itself;
    // every other action in the registry needs a handler, or it would fail at
    // run time as "not implemented".
    const upstream = new Set(['read_page', 'wait']);
    const backend = osExec.create({});
    for (const verb of Object.keys(registry)) {
      if (upstream.has(verb)) continue;
      assert.strictEqual(typeof backend.handlers[verb], 'function', `handler for ${verb}`);
    }
    assert.deepStrictEqual(Object.keys(backend.handlers).filter(v => !(v in registry)), [], 'no handler without an action');
  });
}

async function normalizeUrlSuite() {
  console.log('\nnormalizeUrl (scheme allowlist):');

  await test('prepends https:// to a bare host', () => {
    assert.strictEqual(normalizeUrl('example.com'), 'https://example.com/');
  });

  await test('keeps an explicit http/https url', () => {
    assert.strictEqual(normalizeUrl('http://example.com/x'), 'http://example.com/x');
  });

  await test('rejects non-web schemes (file/chrome/about/view-source)', () => {
    for (const u of ['file:///etc/passwd', 'chrome://settings', 'about:blank', 'view-source:http://x']) {
      assert.throws(() => normalizeUrl(u), `${u} should be rejected`);
    }
  });

  await test('rejects an empty url', () => {
    assert.throws(() => normalizeUrl('   '), /requires a url/);
  });
}

async function configSuite() {
  console.log('\nconfig:');
  const missing = path.join(os.tmpdir(), 'missing-browser-agent-config.json');

  await test('deepMerge preserves sibling defaults and skips undefined overrides', () => {
    const merged = deepMerge(DEFAULTS, {
      page: { maxNoChangePolls: 7, pollMs: undefined },
      view: { maxTextChars: 80 },
    });
    assert.strictEqual(merged.page.maxNoChangePolls, 7);
    assert.strictEqual(merged.page.pollMs, DEFAULTS.page.pollMs);
    assert.strictEqual(merged.page.waitForChange, DEFAULTS.page.waitForChange);
    assert.strictEqual(merged.view.maxTextChars, 80);
    assert.deepStrictEqual(merged.executor, DEFAULTS.executor, 'untouched sections keep their defaults');
  });

  await test('env overrides do not mutate DEFAULTS across reloads', () => {
    const oldChromePath = process.env.BROWSER_AGENT_CHROME_PATH;
    try {
      process.env.BROWSER_AGENT_CHROME_PATH = '/opt/test/chrome';
      const overridden = loadConfig({ path: missing, reload: true });
      assert.strictEqual(overridden.chrome.executablePath, '/opt/test/chrome');

      delete process.env.BROWSER_AGENT_CHROME_PATH;
      const fresh = loadConfig({ path: missing, reload: true });
      assert.strictEqual(fresh.chrome.executablePath, DEFAULTS.chrome.executablePath);
    } finally {
      if (oldChromePath === undefined) delete process.env.BROWSER_AGENT_CHROME_PATH;
      else process.env.BROWSER_AGENT_CHROME_PATH = oldChromePath;
      loadConfig({ path: missing, reload: true });
    }
  });

  await test('the config holds browser settings only: nothing about models', () => {
    assert.deepStrictEqual(Object.keys(DEFAULTS).sort(), ['chrome', 'executor', 'output', 'page', 'screenshot', 'settle', 'view']);
    assert.ok(!/model|provider|api.?key|reflect|report/i.test(JSON.stringify(DEFAULTS)), 'no model settings in the defaults');
    const shipped = JSON.parse(fs.readFileSync(path.resolve(__dirname, '..', 'browser-agent.config.json'), 'utf8'));
    for (const key of Object.keys(shipped)) assert.ok(key in DEFAULTS, `shipped config section "${key}" is a known section`);
  });

  await test('leftover model/loop sections and typos are reported, not silently carried', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-agent-config-'));
    const file = path.join(dir, 'old.json');
    const written = [];
    const origWrite = process.stderr.write;
    process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
    try {
      fs.writeFileSync(file, JSON.stringify({ models: { primary: { provider: 'openai' } }, loop: { maxSteps: 9 }, veiw: {} }));
      const cfg = loadConfig({ path: file, reload: true });
      const out = written.join('');
      assert.match(out, /"models" is ignored: browser-agent no longer connects to a model/);
      assert.match(out, /"loop" is ignored/);
      assert.match(out, /unknown section "veiw"/);
      assert.deepStrictEqual(cfg.page, DEFAULTS.page, 'defaults stand');
    } finally {
      process.stderr.write = origWrite;
      fs.rmSync(dir, { recursive: true, force: true });
      loadConfig({ path: missing, reload: true });
    }
  });

  await test('there is no input backend to select: defaults carry none, and cdp is refused', () => {
    assert.ok(!('backend' in DEFAULTS.executor), 'no executor.backend default');
    const oldExecutor = process.env.BROWSER_AGENT_EXECUTOR;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-agent-config-'));
    try {
      delete process.env.BROWSER_AGENT_EXECUTOR;

      // A config file that still selects the removed backend fails explicitly…
      const cdpFile = path.join(dir, 'cdp.json');
      fs.writeFileSync(cdpFile, JSON.stringify({ executor: { backend: 'cdp' } }));
      assert.throws(() => loadConfig({ path: cdpFile, reload: true }), (err) =>
        err instanceof ConfigError && /cdp input backend was removed/.test(err.message));

      // …and the rejected config is not left behind in the cache.
      assert.ok(!('backend' in loadConfig({ path: missing, reload: true }).executor));

      // The old env var is refused the same way, even when the file says "os".
      const osFile = path.join(dir, 'os.json');
      fs.writeFileSync(osFile, JSON.stringify({ executor: { backend: 'os' } }));
      process.env.BROWSER_AGENT_EXECUTOR = 'cdp';
      assert.throws(() => loadConfig({ path: missing, reload: true }), ConfigError);
      assert.throws(() => loadConfig({ path: osFile, reload: true }), ConfigError);
      assert.throws(() => assertDriverOnly({}), ConfigError);

      // The old default, spelled out, still loads.
      delete process.env.BROWSER_AGENT_EXECUTOR;
      assert.doesNotThrow(() => loadConfig({ path: osFile, reload: true }));
      process.env.BROWSER_AGENT_EXECUTOR = 'os';
      assert.doesNotThrow(() => loadConfig({ path: missing, reload: true }));
    } finally {
      if (oldExecutor === undefined) delete process.env.BROWSER_AGENT_EXECUTOR;
      else process.env.BROWSER_AGENT_EXECUTOR = oldExecutor;
      fs.rmSync(dir, { recursive: true, force: true });
      loadConfig({ path: missing, reload: true });
    }
  });

  await test('invalid config JSON fails explicitly', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-agent-config-'));
    const file = path.join(dir, 'bad.json');
    try {
      fs.writeFileSync(file, '{ bad json');
      assert.throws(() => loadConfig({ path: file, reload: true }), ConfigError);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
      loadConfig({ path: missing, reload: true });
    }
  });
}

async function saveFileSuite() {
  console.log('\nsave_file:');
  const { saveFile } = require('../lib/savefile');
  const session = { client: {} };

  await test('non-base64 data URIs are percent-decoded', async () => {
    const out = await saveFile({ session, brief: {}, url: 'data:text/plain,hello%20world%21' });
    assert.strictEqual(out.bytes.toString('utf8'), 'hello world!');
    assert.strictEqual(out.size, 12);
  });

  await test('an image ref is saved from its own source: @v by url, @r by hidden source', async () => {
    const region = setHiddenSourceUrl({ ref: '@r1', role: 'image', bbox: [0, 0, 10, 10] }, 'data:text/plain,from-region');
    const brief = {
      regions: [region],
      visualImages: [{ ref: '@v1', role: 'image', url: 'data:text/plain,from-visual' }],
    };
    assert.strictEqual((await saveFile({ session, brief, ref: '@r1' })).bytes.toString('utf8'), 'from-region');
    assert.strictEqual((await saveFile({ session, brief, ref: '@v1' })).bytes.toString('utf8'), 'from-visual');
  });

  await test('needs a url or a ref, and says what to do when a ref has no source', async () => {
    await assert.rejects(() => saveFile({ session, brief: {} }), /requires a url .* or the ref of an image line/);
    const brief = { regions: [{ ref: '@r1', role: 'canvas', bbox: [0, 0, 10, 10] }] };
    await assert.rejects(() => saveFile({ session, brief, ref: '@r1' }), /@r1 has no downloadable source; use take_screenshot @r1/);
  });

  await test('only http(s) and data: URLs are fetched', async () => {
    const withFrames = { client: { Page: { getFrameTree: async () => ({ frameTree: { frame: { id: 'F' } } }) } } };
    for (const url of ['file:///etc/passwd', 'chrome://settings', 'javascript:alert(1)']) {
      await assert.rejects(() => saveFile({ session: withFrames, brief: { url: 'https://example.test/' }, url }), /only http\(s\) and data: URLs are allowed/);
    }
  });
}

async function toolsSuite() {
  console.log('\ntools (OpenAI schema):');

  await test('chat format: one function definition per action, from the registry', () => {
    const defs = toolDefinitions('chat');
    assert.deepStrictEqual(defs.map(d => d.function.name), Object.keys(registry));
    for (const def of defs) {
      assert.strictEqual(def.type, 'function');
      assert.deepStrictEqual(Object.keys(def).sort(), ['function', 'type']);
      assert.ok(def.function.description.length > 0, `${def.function.name} has a description`);
      const p = def.function.parameters;
      assert.strictEqual(p.type, 'object');
      assert.strictEqual(p.additionalProperties, false);
      assert.ok(Array.isArray(p.required));
      for (const name of p.required) assert.ok(name in p.properties, `${def.function.name}: required "${name}" is a property`);
      for (const prop of Object.values(p.properties)) assert.ok(['string', 'number', 'boolean'].includes(prop.type));
    }
    assert.strictEqual(toolDefinitions().length, defs.length, 'chat is the default format');
    assert.ok(defs.every(d => !('strict' in d.function)), 'strict is an OpenAI-only extension; chat definitions do not ask for it');
  });

  await test('parameters carry refs, optional args and enums as the registry declares them', () => {
    const byName = Object.fromEntries(toolDefinitions('chat').map(d => [d.function.name, d.function.parameters]));
    assert.deepStrictEqual(byName.click.required, ['ref']);
    assert.match(byName.click.properties.ref.description, /@e or @t/);
    assert.deepStrictEqual(byName.type.required, ['ref', 'text'], 'clear and submit are optional');
    assert.deepStrictEqual(Object.keys(byName.type.properties), ['ref', 'text', 'clear', 'submit']);
    assert.strictEqual(byName.type.properties.clear.type, 'boolean');
    assert.deepStrictEqual(byName.take_screenshot.required, [], 'ref is optional for take_screenshot');
    assert.ok('ref' in byName.take_screenshot.properties);
    assert.deepStrictEqual(byName.scroll.properties.direction.enum, ['up', 'down', 'left', 'right']);
    assert.deepStrictEqual(byName.press.properties.key.enum, registry.press.argEnums.key);
    assert.deepStrictEqual(byName.read_page, { type: 'object', properties: {}, required: [], additionalProperties: false });
    assert.ok(!('intent' in byName.click.properties), 'no bookkeeping args: only what the action needs');
  });

  await test('responses format: the same definitions, flat', () => {
    const chat = toolDefinitions('chat');
    const flat = toolDefinitions('responses');
    assert.strictEqual(flat.length, chat.length);
    flat.forEach((def, i) => {
      assert.strictEqual(def.type, 'function');
      assert.strictEqual(def.strict, false, 'the Responses API treats a function as strict unless told otherwise');
      assert.strictEqual(def.function, undefined);
      assert.strictEqual(def.name, chat[i].function.name);
      assert.deepStrictEqual(def.parameters, chat[i].function.parameters);
    });
    assert.throws(() => toolDefinitions('grpc'), /unknown tool format/);
  });

  await test('parseToolCall reads both OpenAI call shapes, string or object arguments', () => {
    assert.deepStrictEqual(
      parseToolCall({ id: 'call_1', type: 'function', function: { name: 'click', arguments: '{"ref":"@e3"}' } }),
      { id: 'call_1', format: 'chat', name: 'click', args: { ref: '@e3' }, error: null });
    assert.deepStrictEqual(
      parseToolCall({ id: 'call_2', type: 'function', function: { name: 'press', arguments: { key: 'Enter' } } }),
      { id: 'call_2', format: 'chat', name: 'press', args: { key: 'Enter' }, error: null });
    assert.deepStrictEqual(
      parseToolCall({ type: 'function_call', id: 'fc_1', call_id: 'call_3', name: 'scroll', arguments: '{"direction":"down"}' }),
      { id: 'call_3', format: 'responses', name: 'scroll', args: { direction: 'down' }, error: null });
    assert.deepStrictEqual(parseToolCall({ name: 'back' }), { id: null, format: 'chat', name: 'back', args: {}, error: null });
    assert.deepStrictEqual(parseToolCall({ id: 'c', function: { name: 'back', arguments: '' } }).args, {});
  });

  await test('parseToolCall never throws: a malformed call comes back with error, id and format intact', () => {
    const bad = parseToolCall({ id: 'call_9', type: 'function', function: { name: 'click', arguments: '{"ref": ' } });
    assert.match(bad.error, /arguments for "click" are not valid JSON/);
    assert.strictEqual(bad.id, 'call_9');
    assert.strictEqual(bad.name, 'click');
    assert.match(parseToolCall({ id: 'c', function: { name: 'click', arguments: '[1,2]' } }).error, /must be a JSON object/);
    assert.match(parseToolCall({ id: 'c', function: { name: 'click', arguments: '"@e1"' } }).error, /must be a JSON object/);
    assert.match(parseToolCall({ id: 'c', function: {} }).error, /no function name/);
    assert.strictEqual(parseToolCall({ type: 'function_call', call_id: 'r1' }).format, 'responses');
    for (const junk of [null, undefined, 'click', 42, []]) assert.match(parseToolCall(junk).error, /must be an object/);
  });

  await test('toAction lifts ref out of the arguments; toolAnswer matches the call\'s format', () => {
    assert.deepStrictEqual(toAction('type', { ref: '@e1', text: 'hi' }), { kind: 'action', verb: 'type', args: { text: 'hi' }, ref: '@e1' });
    assert.deepStrictEqual(toAction('back', {}), { kind: 'action', verb: 'back', args: {} });
    assert.deepStrictEqual(toolAnswer('chat', 'call_1', 'ok: done'), { role: 'tool', tool_call_id: 'call_1', content: 'ok: done' });
    assert.deepStrictEqual(toolAnswer('responses', 'call_1', 'ok: done'), { type: 'function_call_output', call_id: 'call_1', output: 'ok: done' });
  });
}

async function outputSuite() {
  console.log('\noutput (screenshots and downloads on disk):');

  await test('safeName reduces any string to a plain base name', () => {
    assert.strictEqual(safeName('../../etc/passwd'), 'passwd');
    assert.strictEqual(safeName('a/b\\c.txt'), 'c.txt');
    assert.strictEqual(safeName('..'), 'file');
    assert.strictEqual(safeName(''), 'file');
    assert.strictEqual(safeName('.bashrc'), 'bashrc', 'never a hidden file');
    assert.strictEqual(safeName('re:port?.pdf'), 're_port_.pdf');
    assert.strictEqual(safeName('line\nbreak.txt'), 'line_break.txt');
    assert.strictEqual(safeName('trailing. '), 'trailing');
  });

  await test('safeName shortens over-long names to fit the filesystem, keeping the extension', () => {
    const long = `${'x'.repeat(400)}.pdf`;
    const out = safeName(long);
    assert.ok(Buffer.byteLength(out) <= 255, `fits: ${Buffer.byteLength(out)} bytes`);
    assert.ok(out.endsWith('.pdf'));
    const wide = safeName(`${'é'.repeat(200)}.png`);   // 2 bytes per character
    assert.ok(Buffer.byteLength(wide) <= 255);
    assert.ok(wide.endsWith('.png'));
  });

  await test('writeOutput creates the directory, never overwrites, and stays inside it', () => {
    const dir = path.join(scratchDir(), 'nested', 'out');
    const first = writeOutput(dir, 'report.pdf', 'one');
    const second = writeOutput(dir, 'report.pdf', 'two');
    const third = writeOutput(dir, '../../report.pdf', 'three');
    assert.strictEqual(path.basename(first), 'report.pdf');
    assert.strictEqual(path.basename(second), 'report-2.pdf');
    assert.strictEqual(path.basename(third), 'report-3.pdf');
    for (const p of [first, second, third]) assert.strictEqual(path.dirname(p), path.resolve(dir), 'written inside the output directory');
    assert.strictEqual(fs.readFileSync(first, 'utf8'), 'one', 'the first file was not overwritten');
    assert.strictEqual(fs.readFileSync(third, 'utf8'), 'three');
  });
}

async function observeSuite() {
  console.log('\nobserve (reading the page):');
  const page = { waitForChange: true, pollMs: 0, maxNoChangePolls: 3, maxSparsePageRetries: 2, sparsePageRetryMs: 0, sparsePageMinNodes: 2 };

  await test('a plain read takes one snapshot and reports it as-is', async () => {
    const session = makeFakeSession([makeBrief]);
    const { brief, changed } = await readPage(session, page, null);
    assert.strictEqual(session.extractCount, 1);
    assert.strictEqual(changed, true);
    assert.strictEqual(brief.briefHash, computeBriefHash(makeBrief()));
  });

  await test('after an action, waits until the page differs from what was acted on', async () => {
    const before = makeBrief();
    const session = makeFakeSession([makeBrief, makeBrief, resultsBrief]);   // unchanged twice, then changed
    const { brief, changed } = await readPage(session, page, { hash: computeBriefHash(before), url: before.url });
    assert.strictEqual(changed, true);
    assert.strictEqual(brief.title, 'Results');
    assert.strictEqual(session.extractCount, 3);
  });

  await test('gives up after maxNoChangePolls re-checks and says the page did not change', async () => {
    const before = makeBrief();
    const session = makeFakeSession([makeBrief]);
    const { changed } = await readPage(session, page, { hash: computeBriefHash(before), url: before.url });
    assert.strictEqual(changed, false);
    assert.strictEqual(session.extractCount, 1 + page.maxNoChangePolls);
  });

  await test('waitForChange:false reads once, even right after an action', async () => {
    const before = makeBrief();
    const session = makeFakeSession([makeBrief]);
    await readPage(session, { ...page, waitForChange: false }, { hash: computeBriefHash(before), url: before.url });
    assert.strictEqual(session.extractCount, 1);
  });

  await test('a near-empty page right after a navigation is re-read until it fills in', async () => {
    const before = makeBrief();
    const empty = () => makeBrief({ url: 'http://example.test/results', title: '', elements: [], text: [], lookup: {} });
    const session = makeFakeSession([empty, empty, resultsBrief]);
    const { brief } = await readPage(session, page, { hash: computeBriefHash(before), url: before.url });
    assert.strictEqual(brief.title, 'Results', 'returned the filled-in page');
    assert.strictEqual(session.extractCount, 3);
  });

  await test('a near-empty page is NOT re-read when the URL did not move', async () => {
    const before = makeBrief();
    const empty = () => makeBrief({ elements: [], text: [], lookup: {} });   // same url as before
    const session = makeFakeSession([empty]);
    await readPage(session, page, { hash: computeBriefHash(before), url: before.url });
    assert.strictEqual(session.extractCount, 1);
  });

  await test('renderPage: a header and the ref listing, ready for a model', () => {
    const view = renderPage({ ...makeBrief(), viewport: { width: 1000, height: 800, scrollX: 0, scrollY: 0, contentHeight: 4000 } }, {});
    assert.match(view.text, /^URL: http:\/\/example\.test\/\nTitle: Example\nViewport: 1000x800, scrolled 0\/4000px \(0%, at top, more below\)\n\nRefs \(valid only until your next action\):\n/);
    assert.ok(view.text.includes('[@e1]') && view.text.includes('[@t1]'));
    assert.strictEqual(view.listing.split('\n').length, 2);
    assert.strictEqual(view.url, 'http://example.test/');
    assert.ok(!('lookup' in view), 'the ref → node table stays out of what the model sees');
  });
}

async function browserSuite() {
  console.log('\nbrowser (the controller a host drives):');

  await test('offers every action as an OpenAI tool definition, in both formats', async () => {
    const { browser } = await openTestBrowser([makeBrief]);
    assert.deepStrictEqual(browser.tools.map(t => t.function.name), Object.keys(registry));
    assert.strictEqual(browser.tools, browser.toolsFor('chat'), 'definitions are built once');
    assert.deepStrictEqual(browser.toolsFor('responses').map(t => t.name), Object.keys(registry));
    await browser.close();
  });

  await test('observe returns the page as text with refs to act on', async () => {
    const { browser } = await openTestBrowser([makeBrief]);
    const page = await browser.observe();
    assert.strictEqual(page.title, 'Example');
    assert.match(page.text, /\[@e1\]\s+textbox\s+"Search"/);
    assert.match(page.text, /\[@t1\]\s+heading\s+"Welcome"/);
    await browser.close();
  });

  await test('a tool call is carried out through the driver and answered in the call\'s format', async () => {
    const { browser, driver } = await openTestBrowser([makeBrief, resultsBrief]);
    await browser.observe();
    const call = toolCall('click', { ref: '@e1' });
    const result = await browser.call(call);
    assert.strictEqual(result.ok, true, result.content);
    assert.deepStrictEqual(driver.ops.map(o => o.op), ['move', 'click'], 'the real executor ran');
    assert.strictEqual(result.summary, 'ok: clicked "Search"');
    assert.deepStrictEqual(Object.keys(result.message), ['role', 'tool_call_id', 'content']);
    assert.strictEqual(result.message.role, 'tool');
    assert.strictEqual(result.message.tool_call_id, call.id);
    assert.strictEqual(result.message.content, result.content);
    await browser.close();
  });

  await test('the result of a page-changing call carries the fresh page listing', async () => {
    const { browser } = await openTestBrowser([makeBrief, resultsBrief]);
    await browser.observe();
    const result = await browser.call(toolCall('click', { ref: '@e1' }));
    assert.ok(result.content.startsWith('ok: clicked "Search"\n\nURL: http://example.test/results\nTitle: Results\n'));
    assert.match(result.content, /"First result"/);
    assert.strictEqual(result.page.title, 'Results');
    assert.strictEqual(result.summary.includes('First result'), false, 'the summary is the outcome alone');
    await browser.close();
  });

  await test('a Responses-API call gets a Responses-API answer', async () => {
    const { browser } = await openTestBrowser([makeBrief, resultsBrief]);
    await browser.observe();
    const result = await browser.call({ type: 'function_call', call_id: 'call_r1', name: 'click', arguments: '{"ref":"@e1"}' });
    assert.strictEqual(result.ok, true, result.content);
    assert.deepStrictEqual(Object.keys(result.message), ['type', 'call_id', 'output']);
    assert.strictEqual(result.message.type, 'function_call_output');
    assert.strictEqual(result.message.call_id, 'call_r1');
    await browser.close();
  });

  await test('read_page answers with the current page', async () => {
    const { browser, driver } = await openTestBrowser([makeBrief]);
    const result = await browser.call(toolCall('read_page'));
    assert.strictEqual(result.ok, true);
    assert.match(result.content, /^ok: read the page\n\nURL: http:\/\/example\.test\//);
    assert.strictEqual(driver.ops.length, 0, 'reading sends no input');
    await browser.close();
  });

  await test('refs are never reused: a ref from an older listing is refused once the page has changed', async () => {
    const { browser, driver } = await openTestBrowser([makeBrief, resultsBrief]);
    const first = await browser.observe();
    assert.match(first.text, /\[@e1\]/);
    const clicked = await browser.call(toolCall('click', { ref: '@e1' }));
    // The new page also has a first element — but it must NOT be called @e1 again.
    assert.match(clicked.page.text, /\[@e2\]\s+link\s+"First result"/);
    assert.ok(!/\[@e1\]/.test(clicked.page.text) && !/\[@t1\]/.test(clicked.page.text), 'old ref numbers do not reappear');

    const opsBefore = driver.ops.length;
    const stale = await browser.call(toolCall('click', { ref: '@e1' }));   // written against the old listing
    assert.strictEqual(stale.ok, false);
    assert.match(stale.content, /ref "@e1" is not on the current page/);
    assert.strictEqual(driver.ops.length, opsBefore, 'nothing was clicked');

    const fresh = await browser.call(toolCall('click', { ref: '@e2' }));
    assert.strictEqual(fresh.ok, true, fresh.content);
    await browser.close();
  });

  await test('two calls written against one listing: the second is refused if the first changed the page', async () => {
    const { browser, driver } = await openTestBrowser([makeBrief, resultsBrief]);
    await browser.observe();
    // What a model emits when it batches: both composed before seeing any result.
    const batch = [toolCall('click', { ref: '@e1' }), toolCall('click', { ref: '@t1' })];
    const results = [];
    for (const call of batch) results.push(await browser.call(call));
    assert.strictEqual(results[0].ok, true);
    assert.strictEqual(results[1].ok, false, 'the second click must not land on the new page');
    assert.strictEqual(sent(driver, 'click').length, 1);
    await browser.close();
  });

  await test('an unchanged page keeps its refs', async () => {
    const { browser } = await openTestBrowser([makeBrief]);
    const a = await browser.observe();
    const b = await browser.observe();
    assert.strictEqual(a.text, b.text);
    const typed = await browser.call(toolCall('press', { key: 'Tab' }));   // page identical afterwards
    assert.match(typed.page.text, /\[@e1\]/);
    assert.match(typed.summary, /the page did not change$/);
    await browser.close();
  });

  await test('RefSpace: new snapshots get never-issued numbers; identical ones keep theirs', () => {
    const refs = new RefSpace();
    const hashed = (b) => { b.briefHash = computeBriefHash(b); return b; };
    const a1 = refs.apply(hashed(makeBrief()));
    assert.deepStrictEqual(Object.keys(a1.lookup), ['@e1', '@t1']);
    const b = refs.apply(hashed(resultsBrief()));
    assert.deepStrictEqual(Object.keys(b.lookup), ['@e2', '@t2']);
    assert.deepStrictEqual(b.lookup, { '@e2': 333, '@t2': 444 }, 'targets follow their refs');
    assert.strictEqual(b.elements[0].ref, '@e2');
    const b2 = refs.apply(hashed(resultsBrief()));
    assert.deepStrictEqual(Object.keys(b2.lookup), ['@e2', '@t2'], 'same page, same refs');
    const a2 = refs.apply(hashed(makeBrief()));
    assert.deepStrictEqual(Object.keys(a2.lookup), ['@e3', '@t3'], 'coming back to an earlier page still gets new numbers');
    const withRegion = refs.apply(hashed(makeBrief({
      regions: [{ ref: '@r1', role: 'canvas', bbox: [0, 0, 5, 5] }],
      visualImages: [{ ref: '@v1', role: 'image', url: 'https://cdn.test/a.png' }],
      lookup: { '@e1': 111, '@t1': 222, '@r1': 9, '@v1': 'https://cdn.test/a.png' },
    })));
    assert.deepStrictEqual(Object.keys(withRegion.lookup), ['@e4', '@t4', '@r1', '@v1']);
    assert.strictEqual(withRegion.regions[0].ref, '@r1');
  });

  await test('with pageInResults off: results are short, and refs expire until the page is read again', async () => {
    const { browser, session, driver } = await openTestBrowser([makeBrief], { pageInResults: false });
    await browser.observe();
    const extractsBefore = session.extractCount;
    const first = await browser.call(toolCall('click', { ref: '@e1' }));
    assert.strictEqual(first.content, 'ok: clicked "Search"');
    assert.strictEqual(first.page, null);
    assert.strictEqual(session.extractCount, extractsBefore, 'no re-read was made');

    const expired = await browser.call(toolCall('click', { ref: '@e1' }));
    assert.strictEqual(expired.ok, false);
    assert.match(expired.content, /ref @e1 has expired/);
    assert.strictEqual(sent(driver, 'click').length, 1);

    const refless = await browser.call(toolCall('press', { key: 'Enter' }));
    assert.strictEqual(refless.ok, true, 'a ref-less action still runs');

    await browser.observe();
    const again = await browser.call(toolCall('click', { ref: '@e1' }));
    assert.strictEqual(again.ok, true, again.content);
    await browser.close();
  });

  await test('reads do not expire refs', async () => {
    const { browser } = await openTestBrowser([makeBrief], { pageInResults: false });
    await browser.observe();
    assert.strictEqual((await browser.call(toolCall('read_text', { ref: '@t1' }))).ok, true);
    assert.strictEqual((await browser.call(toolCall('get_files'))).ok, false, 'fake page cannot list files — an error, not a throw');
    assert.strictEqual((await browser.call(toolCall('click', { ref: '@e1' }))).ok, true, 'refs still valid after reads');
    await browser.close();
  });

  await test('problems a model can fix come back as error results, with nothing sent', async () => {
    const { browser, driver } = await openTestBrowser([makeBrief]);
    await browser.observe();
    const cases = [
      [toolCall('launch_missiles'), /^error: unknown tool "launch_missiles" \(available: read_page, click/],
      [toolCall('toString'), /^error: unknown tool "toString"/],
      [toolCall('click', { ref: '@e99' }), /^error: ref "@e99" is not on the current page/],
      [toolCall('click', {}), /^error: "click" requires a ref/],
      [toolCall('type', { ref: '@e1' }), /^error: missing required arg "text"/],
      [toolCall('scroll', { direction: 'diagonal' }), /^error: arg "direction" must be one of/],
      [{ id: 'call_bad', type: 'function', function: { name: 'click', arguments: '{oops' } }, /^error: arguments for "click" are not valid JSON/],
    ];
    for (const [call, re] of cases) {
      const result = await browser.call(call);
      assert.strictEqual(result.ok, false);
      assert.match(result.content, re);
      assert.strictEqual(result.message.tool_call_id, call.id, 'the call is still answered');
    }
    assert.strictEqual(driver.ops.length, 0, 'no input was sent for any of them');
    await browser.close();
  });

  await test('an action that fails mid-way is an error result that still shows the page', async () => {
    nextDriver({ click: () => { throw new Error('covered by sticky nav'); } });
    const { browser } = await openTestBrowser([makeBrief]);
    await browser.observe();
    const result = await browser.call(toolCall('click', { ref: '@e1' }));
    assert.strictEqual(result.ok, false);
    assert.match(result.content, /^error: clicked "Search" — failed: covered by sticky nav\n\nURL: /);
    assert.ok(result.page, 'the model sees where things stand');
    await browser.close();
  });

  await test('a fatal driver error is thrown, not turned into a retryable result', async () => {
    nextDriver({ frontapp: () => ({ bundleId: 'com.apple.Terminal', name: 'Terminal' }) });
    const { browser, driver } = await openTestBrowser([makeBrief], { config: { executor: { frontmostTimeoutMs: 1 } } });
    await browser.observe();
    await assert.rejects(() => browser.call(toolCall('click', { ref: '@e1' })), /has not been frontmost/);
    assert.strictEqual(driver.ops.length, 0);
    await browser.close();
  });

  await test('type then press: two calls against one listing both run', async () => {
    const { browser, driver } = await openTestBrowser([makeBrief], { pageInResults: false });
    await browser.observe();
    const typed = await browser.call(toolCall('type', { ref: '@e1', text: 'apples' }));
    const pressed = await browser.call(toolCall('press', { key: 'Enter' }));
    assert.strictEqual(typed.summary, 'ok: typed "apples" into "Search"');
    assert.strictEqual(pressed.summary, 'ok: pressed Enter');
    assert.deepStrictEqual(sent(driver, 'key').map(o => o.key), ['a', 'enter']);
    await browser.close();
  });

  await test('take_screenshot writes the image to the output directory and keeps bytes out of the text', async () => {
    const outputDir = scratchDir();
    const { browser, session, driver } = await openTestBrowser([makeBrief], { outputDir });
    const png = Buffer.from('not really a png');
    session.client.Page.captureScreenshot = async () => ({ data: png.toString('base64') });
    await browser.observe();
    const result = await browser.call(toolCall('take_screenshot'));
    assert.strictEqual(result.ok, true, result.content);
    assert.strictEqual(path.dirname(result.image.path), outputDir);
    assert.deepStrictEqual(fs.readFileSync(result.image.path), png);
    assert.strictEqual(result.image.base64, png.toString('base64'), 'the image is offered to the host');
    assert.strictEqual(result.image.mimeType, 'image/jpeg');
    assert.ok(result.content.includes(path.basename(result.image.path)), 'the model is told the file name');
    assert.ok(!result.content.includes(outputDir), 'the local path stays out of what the model reads');
    assert.ok(!result.content.includes(png.toString('base64')), 'image bytes never go into the text');
    assert.strictEqual(result.page, null, 'a screenshot does not change the page');
    assert.strictEqual(driver.ops.length, 0);
    const second = await browser.call(toolCall('take_screenshot'));
    assert.notStrictEqual(second.image.path, result.image.path, 'a second shot does not overwrite the first');
    await browser.close();
  });

  await test('save_file writes the download to the output directory', async () => {
    const outputDir = scratchDir();
    const { browser } = await openTestBrowser([makeBrief], { outputDir });
    await browser.observe();
    const result = await browser.call(toolCall('save_file', { url: 'data:text/plain,hello%20file' }));
    assert.strictEqual(result.ok, true, result.content);
    assert.strictEqual(fs.readFileSync(result.file.path, 'utf8'), 'hello file');
    assert.strictEqual(path.dirname(result.file.path), outputDir);
    assert.strictEqual(result.file.size, 10);
    assert.strictEqual(result.content, 'ok: saved file (unknown type, 10 bytes)');
    assert.ok(!result.content.includes(outputDir), 'the local path stays out of what the model reads');
    const none = await browser.call(toolCall('save_file', {}));
    assert.strictEqual(none.ok, false);
    assert.match(none.content, /save_file requires a url/);
    await browser.close();
  });

  await test('read_text returns the whole text, up to the size of a full page listing', async () => {
    const long = 'word '.repeat(60).trim();   // 299 characters, longer than a listing line allows
    const brief = () => makeBrief({ text: [{ ref: '@t1', role: 'paragraph', name: long, bbox: [100, 50, 300, 30] }] });
    const { browser } = await openTestBrowser([brief]);
    const page = await browser.observe();
    assert.ok(!page.text.includes(long), 'the listing line is shortened');
    const full = await browser.call(toolCall('read_text', { ref: '@t1' }));
    assert.ok(full.content.endsWith(long), 'read_text gets past the shortening');
    await browser.close();

    const small = await openTestBrowser([brief], { config: { view: { maxListingLines: 2, maxTextChars: 50 } } });
    await small.browser.observe();
    const clipped = await small.browser.call(toolCall('read_text', { ref: '@t1' }));
    assert.match(clipped.content, /… \(199 more characters not shown\)$/);
    await small.browser.close();
  });

  await test('wait re-reads the page straight away instead of also waiting for it to differ', async () => {
    const { browser, session } = await openTestBrowser([makeBrief], { config: { page: { maxNoChangePolls: 5 } } });
    await browser.observe();
    const before = session.extractCount;
    const result = await browser.call(toolCall('wait', { ms: 1 }));
    assert.strictEqual(result.summary, 'ok: waited 1 ms');
    assert.strictEqual(session.extractCount, before + 1, 'one read, no polling');
    await browser.close();
  });

  await test('the first call of a session works without an explicit observe', async () => {
    const { browser, driver } = await openTestBrowser([makeBrief]);
    const result = await browser.call(toolCall('scroll', { direction: 'down' }));
    assert.strictEqual(result.ok, true, result.content);
    assert.strictEqual(sent(driver, 'scroll').length, 1);
    await browser.close();
  });

  await test('close stops the driver, and closes only a session it opened itself', async () => {
    let driverClosed = 0;
    let sessionClosed = 0;
    const driver = nextDriver();
    driver.close = async () => { driverClosed++; };
    const { browser, session } = await openTestBrowser([makeBrief]);
    session.close = async () => { sessionClosed++; };
    await browser.call(toolCall('read_page'));
    await browser.close();
    assert.strictEqual(driverClosed, 1);
    assert.strictEqual(sessionClosed, 0, 'the host passed this session in, so the host closes it');
  });
}

async function safetySuite() {
  console.log('\nsafety (calls that must not go wrong):');

  await test('calls made at the same time still run one at a time', async () => {
    const { browser, driver } = await openTestBrowser([makeBrief, resultsBrief]);
    await browser.observe();
    // Not awaited one by one: both are in flight together, as a host that runs
    // parallel tool calls concurrently would do.
    const [first, second] = await Promise.all([
      browser.call(toolCall('click', { ref: '@e1' })),
      browser.call(toolCall('click', { ref: '@t1' })),
    ]);
    assert.strictEqual(first.ok, true, first.content);
    assert.strictEqual(second.ok, false, 'the second was checked against the page the first left behind');
    assert.match(second.content, /is not on the current page/);
    assert.deepStrictEqual(driver.ops.map(o => o.op), ['move', 'click'], 'one move, one click — no interleaving');
    await browser.close();
  });

  await test('observe and call share the same queue', async () => {
    const { browser } = await openTestBrowser([makeBrief, resultsBrief]);
    await browser.observe();
    const [clicked, page] = await Promise.all([browser.call(toolCall('click', { ref: '@e1' })), browser.observe()]);
    assert.strictEqual(clicked.ok, true);
    assert.strictEqual(page.title, 'Results', 'the read ran after the click, not during it');
    await browser.close();
  });

  await test('a ref is refused until this controller has shown a listing', async () => {
    const { browser, driver } = await openTestBrowser([makeBrief]);
    const blind = await browser.call(toolCall('click', { ref: '@e1' }));   // @e1 exists, but was never shown
    assert.strictEqual(blind.ok, false);
    assert.match(blind.content, /no page listing has been read\. Call read_page first/);
    assert.strictEqual(driver.ops.length, 0);

    // A ref-less first action takes a snapshot for itself — that still shows nothing.
    const hidden = await openTestBrowser([makeBrief], { pageInResults: false });
    assert.strictEqual((await hidden.browser.call(toolCall('press', { key: 'Tab' }))).ok, true);
    assert.match((await hidden.browser.call(toolCall('click', { ref: '@e1' }))).content, /no page listing has been read/);
    await hidden.browser.close();

    assert.strictEqual((await browser.call(toolCall('read_page'))).ok, true);
    assert.strictEqual((await browser.call(toolCall('click', { ref: '@e1' }))).ok, true);
    await browser.close();
  });

  await test('the read_page tool renews expired refs, as observe() does', async () => {
    const { browser } = await openTestBrowser([makeBrief], { pageInResults: false });
    await browser.observe();
    await browser.call(toolCall('click', { ref: '@e1' }));
    assert.match((await browser.call(toolCall('click', { ref: '@e1' }))).content, /has expired/);
    assert.match((await browser.call(toolCall('take_screenshot', { ref: '@e1' }))).content, /has expired/, 'optional refs expire too');
    assert.strictEqual((await browser.call(toolCall('read_page'))).ok, true);
    assert.strictEqual((await browser.call(toolCall('click', { ref: '@e1' }))).ok, true);
    await browser.close();
  });

  await test('after a fatal driver error part-way through an action, refs are expired', async () => {
    // Chrome is in front for the first gate check and gone for the rest: the
    // action starts, then the driver gives up fatally.
    let checks = 0;
    nextDriver({ frontapp: () => (++checks > 1 ? { bundleId: 'com.apple.Terminal', name: 'Terminal' } : { bundleId: 'com.google.Chrome' }) });
    const { browser } = await openTestBrowser([makeBrief], { config: { executor: { frontmostTimeoutMs: 1 } } });
    await browser.observe();
    await assert.rejects(() => browser.call(toolCall('type', { ref: '@e1', text: 'x' })), /has not been frontmost/);
    checks = -1000;   // Chrome is back in front
    const after = await browser.call(toolCall('click', { ref: '@e1' }));
    assert.strictEqual(after.ok, false, 'the page may have been touched: the old listing no longer counts');
    assert.match(after.content, /has expired/);
    await browser.close();
  });

  await test('a call on a closed controller throws instead of starting the driver again', async () => {
    const { browser, driver } = await openTestBrowser([makeBrief]);
    await browser.observe();
    await browser.close();
    await assert.rejects(() => browser.call(toolCall('click', { ref: '@e1' })), /controller is closed/);
    await assert.rejects(() => browser.observe(), /controller is closed/);
    assert.strictEqual(driver.ops.length, 0);
    await browser.close();   // closing twice is harmless
  });

  await test('close waits for a call that is already running', async () => {
    const { browser, driver } = await openTestBrowser([makeBrief, resultsBrief]);
    await browser.observe();
    const inFlight = browser.call(toolCall('click', { ref: '@e1' }));
    await browser.close();
    assert.strictEqual((await inFlight).ok, true);
    assert.strictEqual(sent(driver, 'click').length, 1);
  });

  await test('if the page cannot be read after an action, the call is still answered', async () => {
    const { browser, session } = await openTestBrowser([makeBrief]);
    await browser.observe();
    session.extract = async () => { throw new Error('Target closed'); };
    const result = await browser.call(toolCall('click', { ref: '@e1' }));
    assert.strictEqual(result.ok, true, 'the click itself went through');
    assert.match(result.content, /^ok: clicked "Search" — but the page could not be read afterwards: Target closed$/);
    assert.strictEqual(result.page, null);
    const next = await browser.call(toolCall('click', { ref: '@e1' }));
    assert.match(next.content, /has expired/, 'no fresh listing, so the refs stay expired');
    assert.match((await browser.call(toolCall('read_page'))).content, /^error: could not read the page: Target closed$/);
    await browser.close();
  });

  await test('if a screenshot or download cannot be written, that is an answer, not a crash', async () => {
    const blocked = path.join(scratchDir(), 'not-a-directory');
    fs.writeFileSync(blocked, 'a file where the output directory should be');
    const { browser, session } = await openTestBrowser([makeBrief], { outputDir: blocked });
    session.client.Page.captureScreenshot = async () => ({ data: Buffer.from('img').toString('base64') });
    await browser.observe();
    const shot = await browser.call(toolCall('take_screenshot'));
    assert.strictEqual(shot.ok, false);
    assert.match(shot.content, /^error: took a screenshot of the visible page, but the file could not be saved: /);
    const file = await browser.call(toolCall('save_file', { url: 'data:text/plain,x' }));
    assert.match(file.content, /but the file could not be saved/);
    await browser.close();
  });

  await test('errors are answered in the Responses format too', async () => {
    const { browser } = await openTestBrowser([makeBrief]);
    const result = await browser.call({ type: 'function_call', call_id: 'call_r9', name: 'no_such_tool', arguments: '{}' });
    assert.strictEqual(result.ok, false);
    assert.deepStrictEqual(Object.keys(result.message), ['type', 'call_id', 'output']);
    assert.strictEqual(result.message.call_id, 'call_r9');
    assert.match(result.message.output, /^error: unknown tool "no_such_tool"/);
    await browser.close();
  });

  await test('a screenshot of a ref with no box says it is of the visible page', async () => {
    const brief = () => makeBrief({ regions: [{ ref: '@r1', role: 'canvas', inViewport: true }], lookup: { '@e1': 111, '@t1': 222, '@r1': 9 } });
    const { browser, session } = await openTestBrowser([brief]);
    session.client.Page.captureScreenshot = async () => ({ data: Buffer.from('img').toString('base64') });
    await browser.observe();
    const result = await browser.call(toolCall('take_screenshot', { ref: '@r1' }));
    assert.match(result.content, /^ok: took a screenshot of the visible page and saved it as screenshot\.jpg$/);
    await browser.close();
  });

  await test('scroll aims at the middle of the live viewport, even when the listing is out of date', async () => {
    // The page has already scrolled 800px since this listing was read.
    const { browser, session, driver } = await openTestBrowser([makeBrief], { pageInResults: false });
    await browser.observe();
    session.client.Page.getLayoutMetrics = async () => ({
      cssLayoutViewport: { pageX: 0, pageY: 800, clientWidth: 1000, clientHeight: 800 },
      cssVisualViewport: { clientWidth: 1000, clientHeight: 800 },
    });
    await browser.call(toolCall('scroll', { direction: 'down' }));
    await browser.call(toolCall('scroll', { direction: 'down' }));
    assert.deepStrictEqual(sent(driver, 'move').map(m => [m.x, m.y]), [[500, 400], [500, 400]], 'never above or below the window');
    await browser.close();
  });

  await test('read_text on a field returns what is typed in it, not its label', async () => {
    const brief = () => makeBrief({ elements: [{ ref: '@e1', role: 'textbox', name: 'Message', value: 'Dear team, the full text of the draft', bbox: [100, 200, 300, 40] }] });
    const { browser } = await openTestBrowser([brief]);
    await browser.observe();
    const result = await browser.call(toolCall('read_text', { ref: '@e1' }));
    assert.strictEqual(result.content, 'ok: text of "Message":\nDear team, the full text of the draft');
    await browser.close();
  });

  await test('screenshot settings passed to openBrowser reach the capture', async () => {
    const { browser, session } = await openTestBrowser([makeBrief], { config: { screenshot: { format: 'png' } } });
    const params = [];
    session.client.Page.captureScreenshot = async (p) => { params.push(p); return { data: Buffer.from('img').toString('base64') }; };
    await browser.observe();
    const result = await browser.call(toolCall('take_screenshot'));
    assert.strictEqual(params[0].format, 'png');
    assert.strictEqual(result.image.mimeType, 'image/png');
    assert.ok(result.image.path.endsWith('.png'));
    await browser.close();
  });

  await test('RefSpace: a snapshot handed in twice is renumbered once', () => {
    const refs = new RefSpace();
    const hashed = (b) => { b.briefHash = computeBriefHash(b); return b; };
    refs.apply(hashed(makeBrief()));
    const cached = hashed(resultsBrief());
    refs.apply(cached);
    assert.deepStrictEqual(Object.keys(cached.lookup), ['@e2', '@t2']);
    refs.apply(cached);   // the same object again, as a caching session would return it
    assert.deepStrictEqual(Object.keys(cached.lookup), ['@e2', '@t2'], 'not shifted a second time');
    const next = refs.apply(hashed(makeBrief()));
    assert.deepStrictEqual(Object.keys(next.lookup), ['@e3', '@t3'], 'and the counter did not fall behind');
  });

  await test('a view that scrolled counts as changed, even when the listing reads the same', async () => {
    const scrolledBrief = () => makeBrief({ viewport: { width: 1000, height: 800, scrollX: 0, scrollY: 640 } });
    const { browser, session } = await openTestBrowser([makeBrief, scrolledBrief], { config: { page: { maxNoChangePolls: 5 } } });
    await browser.observe();
    const before = session.extractCount;
    const result = await browser.call(toolCall('scroll', { direction: 'down' }));
    assert.strictEqual(result.summary, 'ok: scrolled down', 'not reported as "did not change"');
    assert.strictEqual(session.extractCount, before + 1, 'and no waiting for a change that already happened');
    await browser.close();
  });

  await test('a non-numeric wait setting means "do not wait", never "wait forever"', async () => {
    const before = makeBrief();
    const session = makeFakeSession([makeBrief]);
    const page = { waitForChange: true, pollMs: 'soon', maxNoChangePolls: 'three', maxSparsePageRetries: 'some', sparsePageRetryMs: null };
    const { changed } = await readPage(session, page, { hash: computeBriefHash(before), url: before.url });
    assert.strictEqual(changed, false);
    assert.strictEqual(session.extractCount, 1);
  });

  await test('reading follows the tab an action opened, but not a tab that appears while waiting', async () => {
    const before = makeBrief();
    const session = makeFakeSession([makeBrief, makeBrief, resultsBrief]);
    const follows = [];
    session.followActiveTab = async (allowFresh) => { follows.push(allowFresh); return false; };
    await readPage(session, { waitForChange: true, pollMs: 0, maxNoChangePolls: 3 }, { hash: computeBriefHash(before), url: before.url });
    assert.deepStrictEqual(follows, [true, false, false], 'fresh tabs are followed only on the first read after the action');
  });

  await test('the viewport line claims "nothing to scroll" only when the page height is known', () => {
    const line = (viewport) => renderPage({ ...makeBrief(), viewport }, {}).text.split('\n')[2];
    assert.strictEqual(line({ width: 1000, height: 800, scrollY: 0, contentHeight: 700 }), 'Viewport: 1000x800, whole page fits in view (nothing to scroll)');
    assert.strictEqual(line({ width: 1000, height: 800, scrollY: 0 }), 'Viewport: 1000x800', 'unknown height: say nothing about scrolling');
    assert.strictEqual(line({ width: 1000, height: 800, scrollY: 3200, contentHeight: 4000 }), 'Viewport: 1000x800, scrolled 3200/4000px (100%, at bottom)');
    assert.strictEqual(line({ width: 1000, height: 800, scrollY: 1600, contentHeight: 4000 }), 'Viewport: 1000x800, scrolled 1600/4000px (50%, more above and below)');
  });

  await test('config values of the wrong type are dropped with a warning, in files and in options', async () => {
    const written = [];
    const origWrite = process.stderr.write;
    process.stderr.write = (chunk) => { written.push(String(chunk)); return true; };
    let browser;
    try {
      const cleaned = dropMistyped({ page: { maxNoChangePolls: 'three', pollMs: 5 }, settle: 'fast', chrome: { executablePath: '/x' } });
      assert.deepStrictEqual(cleaned, { page: { pollMs: 5 }, chrome: { executablePath: '/x' } });
      ({ browser } = await openTestBrowser([makeBrief], { config: { view: { maxTextChars: 'lots' } } }));
      const page = await browser.observe();
      assert.match(page.text, /\[@e1\]/, 'the default was used instead');
    } finally {
      process.stderr.write = origWrite;
      if (browser) await browser.close();
    }
    const out = written.join('');
    assert.match(out, /"page\.maxNoChangePolls" should be a number, got string/);
    assert.match(out, /"settle" should be an object/);
    assert.match(out, /"view\.maxTextChars" should be a number, got string/);
  });

  await test('file names: invisible direction-changing characters are removed, huge names are handled at once', () => {
    assert.strictEqual(safeName('invoice‮fdp.exe'), 'invoicefdp.exe', 'a right-to-left override cannot disguise the extension');
    const huge = safeName(`${'x'.repeat(300000)}.pdf`);
    assert.ok(Buffer.byteLength(huge) <= 255 && huge.endsWith('.pdf'));
    const emoji = safeName(`${'😀'.repeat(200)}.png`);
    assert.ok(Buffer.byteLength(emoji) <= 255 && emoji.endsWith('.png'));
    assert.ok(!/�/.test(emoji) && Buffer.from(emoji, 'utf8').toString('utf8') === emoji, 'no character was cut in half');
  });
}

// ─── main ────────────────────────────────────────────────────────────────────

(async () => {
  try {
    await reduceSuite();
    await regionSuite();
    await screenshotSuite();
    await osGateSuite();
    await validateSuite();
    await executeSuite();
    await targetingSuite();
    await configSuite();
    await launchSuite();
    await saveFileSuite();
    await backSuite();
    await normalizeUrlSuite();
    await toolsSuite();
    await outputSuite();
    await observeSuite();
    await browserSuite();
    await safetySuite();
  } finally {
    for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
  }
  console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
})();
