'use strict';

// Tests of the page reader: what the model is told about a page.
//
//  1. Without a browser. The reader is given what Chrome would report — an
//     accessibility tree and a DOM snapshot — built here from a short
//     description of a page. This is where the wording of Chrome's answers
//     matters (a checkbox's state arrives as the STRING "false"), so the canned
//     data uses the exact shapes Chrome sends.
//
//  2. In a real Chrome (hidden, on a throwaway profile; opt-in with
//     BROWSER_AGENT_E2E=1, like test/test.js): the same things, on a real page,
//     including content inside frames.

const assert = require('assert');
const fs = require('fs');
const http = require('http');
const path = require('path');

const { performExtract, STYLE_PROPS, documentTokens } = require('../lib/extract');
const { RefSpace, documentStillOpen } = require('../lib/browser');
const { reduce, computeBriefHash, inReadingOrder, truncate } = require('../lib/reduce');
const { collectVisualImages, srcsetUrls } = require('../lib/visual-images');
const { buildSnapshotMaps } = require('../lib/snapshot');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  ✓', name); passed++; }
  catch (err) { console.error('  ✗', name); console.error('   ', err.stack || err.message); failed++; }
}

// ─── A page, as Chrome would report it ───────────────────────────────────────
//
// buildPage(kids, opts) takes a tree of plain descriptions and returns a fake
// CDP client that answers the three questions the reader asks. One node:
//
//   tag      the element ('DIV' if left out)          attrs   its attributes
//   box      [x, y, width, height] in ITS document     style   computed styles
//   role / name / value / props / ignored             its accessibility node
//            (a node with no role and no name has none: it is DOM only)
//   kids     children
//   frame    { id, at: [x, y], kids, unrendered?, noTree? } — the document
//            embedded in this <iframe>; `at` is where its content sits on the page
//
// opts: viewport { width, height, scrollX, scrollY }, contentHeight.
function buildPage(kids, opts = {}) {
  const viewport = { width: 1000, height: 800, scrollX: 0, scrollY: 0, ...(opts.viewport || {}) };
  const strings = [];
  const intern = (s) => { let i = strings.indexOf(s); if (i < 0) { i = strings.length; strings.push(s); } return i; };
  let nextBackend = 100;
  let nextAx = 1;
  const documents = [];
  const trees = {};        // frameId → { nodes }
  const frameQuads = {};   // backendNodeId of a frame's <html> → quad, or an Error

  function buildDoc(rootKids, { frameId, url }) {
    const doc = {
      documentURL: intern(url), frameId: intern(frameId),
      nodes: { nodeName: [], nodeType: [], parentIndex: [], backendNodeId: [], attributes: [], contentDocumentIndex: { index: [], value: [] } },
      layout: { nodeIndex: [], bounds: [], styles: [] },
    };
    const docIndex = documents.length;
    documents.push(doc);
    const ax = [];

    const addDom = (tag, parent, attrs, box, style, type = 1) => {
      const index = doc.nodes.nodeName.length;
      const backend = nextBackend++;
      doc.nodes.nodeName.push(intern(tag));
      doc.nodes.nodeType.push(type);
      doc.nodes.parentIndex.push(parent);
      doc.nodes.backendNodeId.push(backend);
      const flat = [];
      for (const [k, v] of Object.entries(attrs || {})) { flat.push(intern(k)); flat.push(intern(String(v))); }
      doc.nodes.attributes.push(flat);
      if (box) {
        doc.layout.nodeIndex.push(index);
        doc.layout.bounds.push(box);
        doc.layout.styles.push(STYLE_PROPS.map(prop => (style && prop in style ? intern(String(style[prop])) : -1)));
      }
      return { index, backend };
    };

    const d = addDom('#document', -1, {}, null, null, 9);
    addDom('html', d.index, {}, null, null, 10);                        // the doctype: a node NAMED html
    const html = addDom('HTML', d.index, {}, [0, 0, 1000, 3000], {});
    const rootAx = { nodeId: String(nextAx++), role: { value: 'RootWebArea' }, name: { value: 'page' }, childIds: [], backendDOMNodeId: d.backend, ignored: false };
    ax.push(rootAx);

    const walk = (n, parentDom, parentAx) => {
      const dom = addDom(n.tag || 'DIV', parentDom, n.attrs, n.box, n.style);
      n.backend = dom.backend;
      let axNode = parentAx;
      if (n.role !== undefined || n.name !== undefined) {
        axNode = {
          nodeId: String(nextAx++), parentId: parentAx.nodeId,
          role: { value: n.role },
          ...(n.name != null ? { name: { value: n.name } } : {}),
          ...(n.value !== undefined ? { value: { value: n.value } } : {}),
          properties: Object.entries(n.props || {}).map(([name, value]) => ({ name, value: { value } })),
          childIds: [], backendDOMNodeId: dom.backend, ignored: !!n.ignored,
        };
        parentAx.childIds.push(axNode.nodeId);
        ax.push(axNode);
      }
      if (n.frame) {
        const child = buildDoc(n.frame.kids || [], { frameId: n.frame.id, url: n.frame.url || 'https://example.test/frame' });
        doc.nodes.contentDocumentIndex.index.push(dom.index);
        doc.nodes.contentDocumentIndex.value.push(child.docIndex);
        if (n.frame.unrendered) frameQuads[child.htmlBackend] = new Error('Could not compute content quads.');
        else {
          const [x, y] = n.frame.at;
          const l = x - viewport.scrollX, t = y - viewport.scrollY;
          frameQuads[child.htmlBackend] = [l, t, l + 300, t, l + 300, t + 200, l, t + 200];
        }
        if (n.frame.noTree) delete trees[n.frame.id];
      }
      for (const k of n.kids || []) walk(k, dom.index, axNode);
    };
    for (const k of rootKids) walk(k, html.index, rootAx);
    trees[frameId] = { nodes: ax };
    return { docIndex, htmlBackend: html.backend };
  }

  buildDoc(kids, { frameId: 'MAIN', url: 'https://example.test/' });
  const snapshot = { documents, strings };
  const asked = [];
  const client = {
    asked,
    snapshot,
    Accessibility: {
      getFullAXTree: async ({ frameId } = {}) => {
        asked.push(`tree:${frameId || 'MAIN'}`);
        const tree = trees[frameId || 'MAIN'];
        if (!tree) throw new Error('Frame with the given frameId is not found.');
        return tree;
      },
    },
    DOMSnapshot: { captureSnapshot: async () => snapshot },
    DOM: {
      enable: async () => {},
      getContentQuads: async ({ backendNodeId }) => {
        const q = frameQuads[backendNodeId];
        if (!q) throw new Error('No node with given id found');
        if (q instanceof Error) throw q;
        return { quads: [q] };
      },
    },
    Page: {
      getLayoutMetrics: async () => ({
        cssLayoutViewport: { clientWidth: viewport.width, clientHeight: viewport.height, pageX: viewport.scrollX, pageY: viewport.scrollY },
        cssContentSize: { width: viewport.width, height: opts.contentHeight ?? 3000 },
      }),
    },
  };
  // opts.loaders: which document each frame holds, as { frameId: loaderId } — or
  // a function giving that for the 1st, 2nd, … time it is asked.
  if (opts.loaders) {
    let asks = 0;
    client.Page.getFrameTree = async () => {
      const now = typeof opts.loaders === 'function' ? opts.loaders(asks++) : opts.loaders;
      const [main, ...rest] = Object.entries(now);
      return { frameTree: { frame: { id: main[0], loaderId: main[1] }, childFrames: rest.map(([id, loaderId]) => ({ frame: { id, loaderId } })) } };
    };
  }
  return client;
}

// Read a described page; returns { brief, listing, lines }.
async function read(kids, opts = {}) {
  const client = buildPage(kids, opts);
  const brief = await performExtract(client, { format: opts.format || 'lean', inViewportOnly: opts.inViewportOnly });
  const listing = brief.elements ? reduce(brief, opts.view || {}).listing : '';
  return { brief, listing, lines: listing.split('\n').filter(Boolean), client };
}

// Short forms for common nodes. A control's visible label is a StaticText node
// inside it, exactly as Chrome reports it.
const textIn = (name, box) => ({ role: 'StaticText', name, tag: '#text', box });
const button = (name, box, extra = {}) => ({ tag: 'BUTTON', role: 'button', name, box, props: { focusable: true, invalid: 'false', ...(extra.props || {}) }, kids: [textIn(name, box)], ...extra, ...(extra.props ? { props: { focusable: true, invalid: 'false', ...extra.props } } : {}) });
const checkbox = (name, box, checked) => ({ tag: 'INPUT', attrs: { type: 'checkbox' }, role: 'checkbox', name, box, props: { checked, focusable: true, invalid: 'false' } });
const field = (name, box, value, extra = {}) => ({
  tag: 'INPUT', role: 'textbox', name, box, value,
  props: { multiline: false, focusable: true, invalid: 'false', ...(extra.props || {}) },
  attrs: extra.attrs, style: extra.style,
  // What is typed in a field is a text node inside it.
  kids: value ? [{ role: 'generic', name: '', kids: [textIn(extra.inner ?? value, box)] }] : [],
});

// A page for the refs test: things that are added, relabelled and reused, a
// frame, and enough height to scroll something out of the listing.
const REFS_PAGE = `<!doctype html><html><head><title>Refs</title><style>body{font:16px sans-serif;margin:20px}</style></head><body>
<h1>Orders</h1>
<button id="add">Add row</button> <button id="follow">Follow</button>
<ul id="list"><li><a href="#alice">Alice</a></li></ul>
<iframe src="/inner" width="300" height="220"></iframe>
<div style="height:5200px"></div>
<button>Far below</button>
<script>
  document.getElementById('add').onclick = () => {
    const li = document.createElement('li');
    li.innerHTML = '<a href="#bob">Bob</a>';
    document.getElementById('list').prepend(li);
  };
  document.getElementById('follow').onclick = (e) => { e.target.textContent = 'Following'; };
</script></body></html>`;

// ─── 1. Without a browser ────────────────────────────────────────────────────

async function offlineSuite() {
  console.log('\npage reader (canned Chrome data, no browser):');

  await test('checkboxes and radio buttons: only the ticked ones say so', async () => {
    // Chrome reports the state as a STRING: "true", "false" or "mixed".
    const { brief, lines } = await read([
      checkbox('Ticked', [10, 10, 20, 20], 'true'),
      checkbox('Unticked', [10, 40, 20, 20], 'false'),
      checkbox('Some', [10, 70, 20, 20], 'mixed'),
      { tag: 'INPUT', attrs: { type: 'radio' }, role: 'radio', name: 'A', box: [10, 100, 20, 20], props: { checked: 'true', focusable: true } },
      { tag: 'INPUT', attrs: { type: 'radio' }, role: 'radio', name: 'B', box: [10, 130, 20, 20], props: { checked: 'false', focusable: true } },
    ]);
    assert.deepStrictEqual(brief.elements.map(e => e.checked), [true, false, 'mixed', true, false]);
    assert.deepStrictEqual(lines.map(l => l.replace(/\s+/g, ' ')), [
      '[@e1] checkbox "Ticked" (checked)',
      '[@e2] checkbox "Unticked"',
      '[@e3] checkbox "Some" (partly checked)',
      '[@e4] radio "A" (checked)',
      '[@e5] radio "B"',
    ]);
  });

  await test('toggle buttons, expanded sections and selected items are read from their own states', async () => {
    const { lines } = await read([
      button('Bold', [10, 10, 60, 20], { props: { pressed: 'true' } }),
      button('Italic', [80, 10, 60, 20], { props: { pressed: 'false' } }),
      button('Details', [10, 40, 60, 20], { props: { expanded: true } }),
      button('More', [80, 40, 60, 20], { props: { expanded: false } }),
      { tag: 'DIV', role: 'tab', name: 'Overview', box: [10, 70, 60, 20], props: { selected: true, focusable: true } },
      { tag: 'DIV', role: 'tab', name: 'Reviews', box: [80, 70, 60, 20], props: { selected: false, focusable: true } },
    ]);
    const states = Object.fromEntries(lines.map(l => [l.match(/"([^"]+)"/)[1], (l.match(/\([^)]*\)/g) || []).join(' ')]));
    assert.deepStrictEqual(states, { Bold: '(pressed)', Italic: '', Details: '(expanded)', More: '', Overview: '(selected)', Reviews: '' });
  });

  await test('"opens a menu" is shown (Chrome spells the property hasPopup)', async () => {
    const { brief, lines } = await read([
      button('Account', [10, 10, 80, 20], { props: { hasPopup: 'menu', expanded: false } }),
      button('Pick a date', [10, 40, 80, 20], { props: { hasPopup: 'dialog' } }),
      button('Plain', [10, 70, 80, 20], { props: { hasPopup: 'false' } }),
    ]);
    assert.deepStrictEqual(brief.elements.map(e => e.haspopup), ['menu', 'dialog', undefined]);
    assert.match(lines[0], /\(opens menu\)/);
    assert.match(lines[1], /\(opens dialog\)/);
    assert.doesNotMatch(lines[2], /opens/);
  });

  await test('a label is listed once: not again as the text inside its link, button or heading', async () => {
    const { lines } = await read([
      { tag: 'H1', role: 'heading', name: 'Welcome back', box: [0, 0, 1000, 40], props: { level: 1 }, kids: [textIn('Welcome back', [0, 0, 180, 40])] },
      { tag: 'A', role: 'link', name: 'Home', box: [10, 50, 50, 20], props: { focusable: true, url: 'https://example.test/home' }, kids: [textIn('Home', [10, 50, 50, 20])] },
      button('Sign in', [70, 50, 60, 20]),
      { tag: 'P', role: 'paragraph', kids: [textIn('Free delivery on every order.', [10, 80, 300, 20])] },
    ]);
    assert.deepStrictEqual(lines.map(l => l.replace(/\s+/g, ' ')), [
      '[@t1] heading "Welcome back"',                            // the heading keeps its role
      '[@e1] link "Home" -> https://example.test/home',
      '[@e2] button "Sign in"',
      '[@t5] StaticText "Free delivery on every order."',       // text with nothing listed around it stays
    ]);
  });

  await test('text inside a link that the link\'s own name does not say is kept', async () => {
    const { lines } = await read([
      { tag: 'A', role: 'link', name: 'Open profile', box: [10, 10, 200, 20], props: { focusable: true }, kids: [textIn('Taylor B.', [10, 10, 80, 20])] },
    ]);
    assert.strictEqual(lines.length, 2);
    assert.match(lines[1], /StaticText\s+"Taylor B\."/);
  });

  await test('text hidden by a shortened name is not lost', async () => {
    // A card that is one big link: its name is all of its text, cut to 40 here.
    const name = 'Blue cotton shirt, long sleeves, slim fit — $20 — Free shipping today';
    const { lines } = await read([
      { tag: 'A', role: 'link', name, box: [10, 10, 300, 100], props: { focusable: true }, kids: [
        textIn('Blue cotton shirt', [10, 10, 200, 20]),
        textIn('Free shipping today', [10, 80, 200, 20]),
      ] },
    ], { view: { maxTextChars: 40 } });
    assert.strictEqual(lines.length, 2, lines.join('\n'));
    assert.match(lines[0], /link\s+"Blue cotton shirt, long sleeves, slim f…"/);
    assert.match(lines[1], /"Free shipping today"/, 'it lay in the part of the name that was cut off');
  });

  await test('what is typed in a field is shown as its value, not again as text', async () => {
    const { lines } = await read([field('City', [10, 10, 200, 20], 'Lisbon')]);
    assert.deepStrictEqual(lines.map(l => l.replace(/\s+/g, ' ')), ['[@e1] textbox "City" = "Lisbon"']);
  });

  await test('a secret never reaches the listing: password fields, however they are marked', async () => {
    const { brief, listing } = await read([
      // Chrome already hands a real password field over as dots — one per character.
      field('Password', [10, 10, 200, 20], '•••••••', { attrs: { type: 'password' } }),
      // "Show password" turned it into a text field; the page still says what it is.
      field('Shown password', [10, 40, 200, 20], 'visible1', { attrs: { type: 'text', autocomplete: 'current-password' } }),
      field('New password', [10, 70, 200, 20], 'visible2', { attrs: { autocomplete: 'section-a new-password' } }),
      // A text field drawn as dots by CSS: the value arrives in the clear.
      field('PIN', [10, 100, 200, 20], 's3cret', { style: { '-webkit-text-security': 'disc' }, inner: '••••••' }),
      field('Email', [10, 130, 200, 20], 'me@example.test'),
    ]);
    const everything = JSON.stringify(brief) + listing;
    for (const secret of ['•••••••', 'visible1', 'visible2', 's3cret']) {
      assert.ok(!everything.includes(secret), `"${secret}" leaked`);
    }
    assert.deepStrictEqual(brief.elements.map(e => e.value), ['••••••', '••••••', '••••••', '••••••', 'me@example.test'],
      'a filled secret field shows a fixed placeholder, the same length for all');
    assert.deepStrictEqual(brief.text.map(t => t.name), ['me@example.test'], 'and the text inside a secret field is not in the snapshot either');
    assert.strictEqual(listing.split('\n').length, 5, 'one line per field');
  });

  await test('a slider at 0 shows its value', async () => {
    const { lines } = await read([{ tag: 'INPUT', role: 'slider', name: 'Volume', value: 0, box: [10, 10, 200, 20], props: { focusable: true } }]);
    assert.match(lines[0], /slider\s+"Volume"\s+= "0"/);
  });

  await test('a multi-line field is marked, so text with line breaks can be typed into it', async () => {
    const { brief, lines } = await read([
      { tag: 'TEXTAREA', role: 'textbox', name: 'Message', box: [10, 10, 200, 80], props: { multiline: true, focusable: true } },
      { tag: 'INPUT', role: 'textbox', name: 'Subject', box: [10, 100, 200, 20], props: { multiline: false, focusable: true } },
    ]);
    assert.deepStrictEqual(brief.elements.map(e => e.multiline), [true, undefined]);
    assert.match(lines[0], /\(multi-line\)/);
    assert.doesNotMatch(lines[1], /multi-line/);
  });

  await test('a closed dropdown lists its choices; an open list\'s options are listed themselves', async () => {
    const option = (name, selected, box) => ({ tag: 'OPTION', role: 'option', name, box, props: { selected, focusable: true } });
    const { brief, lines } = await read([
      { tag: 'SELECT', role: 'combobox', name: 'Country', value: 'Belgium', box: [10, 10, 200, 20], props: { expanded: false, hasPopup: 'menu', focusable: true },
        kids: [{ role: 'MenuListPopup', name: '', kids: [option('Austria', false), option('Belgium', true), option('Chile', false)] }] },
      { tag: 'DIV', role: 'listbox', name: 'Size', box: [10, 40, 200, 60], props: { focusable: true },
        kids: [option('Small', false, [10, 40, 200, 20]), option('Large', true, [10, 60, 200, 20])] },
    ]);
    assert.deepStrictEqual(brief.elements[0].options, ['Austria', 'Belgium', 'Chile']);
    assert.match(lines[0], /combobox\s+"Country"\s+= "Belgium" \(opens menu\) \(choices: Austria \| Belgium \| Chile\)/);
    assert.strictEqual(lines.filter(l => l.includes('choices:')).length, 1, 'only the closed one carries a list of choices');
    assert.ok(lines.some(l => /option\s+"Small"/.test(l)));
    assert.ok(lines.some(l => /option\s+"Large"\s+\(selected\)/.test(l)));
  });

  await test('a long list of choices is cut to what fits, with a count of the rest', async () => {
    const names = Array.from({ length: 60 }, (_, i) => `Country number ${i + 1}`);
    const { lines } = await read([
      { tag: 'SELECT', role: 'combobox', name: 'Country', value: names[0], box: [10, 10, 200, 20], props: { focusable: true },
        kids: [{ role: 'MenuListPopup', name: '', kids: names.map(name => ({ tag: 'OPTION', role: 'option', name, props: { selected: false } })) }] },
    ]);
    const m = lines[0].match(/\(choices: (.*) \| … (\d+) more\)/);
    assert.ok(m, lines[0]);
    assert.strictEqual(m[1].split(' | ').length + Number(m[2]), 60);
  });

  await test('date-picker days: a grid cell that can take focus is a click target; one that cannot is text', async () => {
    const cell = (name, box, props) => ({ tag: 'TD', role: 'gridcell', name, box, props, kids: [textIn(name, box)] });
    const { brief, lines } = await read([
      cell('14', [10, 10, 30, 30], { selected: true, focusable: true }),
      cell('15', [50, 10, 30, 30], { focusable: true }),
      cell('16', [90, 10, 30, 30], {}),
    ]);
    assert.deepStrictEqual(brief.elements.map(e => `${e.role}:${e.name}`), ['gridcell:14', 'gridcell:15']);
    assert.match(lines[0], /gridcell\s+"14"\s+\(selected\)/);
    assert.match(lines[2], /StaticText\s+"16"/);
  });

  await test('a named chart or drawing is listed by its name, where it is; an unnamed one as unreadable', async () => {
    const { lines } = await read([
      { tag: 'CANVAS', attrs: { 'aria-label': 'Revenue by month' }, role: 'Canvas', name: 'Revenue by month', box: [10, 10, 300, 150] },
      { tag: 'svg', attrs: { role: 'img', 'aria-label': 'Route map' }, role: 'image', name: 'Route map', box: [10, 170, 300, 150] },
      { tag: 'DIV', attrs: { role: 'img', 'aria-label': 'Seating plan' }, role: 'image', name: 'Seating plan', box: [10, 330, 300, 150] },
      { tag: 'IMG', attrs: { alt: 'Team photo', src: 'https://example.test/team.jpg' }, role: 'image', name: 'Team photo', box: [10, 490, 300, 150] },
      { tag: 'CANVAS', box: [10, 650, 300, 150] },
    ]);
    assert.deepStrictEqual(lines.map(l => l.replace(/\s+/g, ' ')), [
      '[@t1] canvas "Revenue by month"',
      '[@t2] image "Route map"',
      '[@t3] image "Seating plan"',
      '[@r1] canvas 300×150 — unreadable; take_screenshot @r1 to read',
      // The <img> is a file: it is listed with its alt text among the images.
      '[@v1] image 300×150 "Team photo" -> https://example.test/team.jpg',
    ]);
  });

  await test('video and embedded content are reported; a PDF can be downloaded from its line', async () => {
    const { brief, lines } = await read([
      { tag: 'VIDEO', attrs: { src: '/clip.mp4' }, box: [10, 10, 320, 180] },
      { tag: 'EMBED', attrs: { type: 'application/pdf', src: '/report.pdf' }, box: [10, 200, 600, 400] },
      { tag: 'OBJECT', attrs: { data: '/thing.bin' }, box: [10, 610, 100, 50] },
    ]);
    assert.deepStrictEqual(brief.regions.map(r => [r.role, r.detail]), [['video', undefined], ['embedded', 'application/pdf'], ['embedded', undefined]]);
    assert.match(lines[0], /video\s+320×180 — unreadable; take_screenshot @r1 to read/);
    assert.match(lines[1], /embedded\s+600×400 application\/pdf — unreadable; take_screenshot @r2 to read, save_file @r2 to download/);
  });

  await test('a PDF opened in a tab: the one embedded viewer is reported, and its file is the page itself', async () => {
    const { hiddenSourceUrl } = require('../lib/extract');
    const { brief } = await read([{ tag: 'EMBED', attrs: { type: 'application/pdf', src: 'about:blank' }, box: [0, 0, 1000, 800] }]);
    assert.strictEqual(brief.regions.length, 1);
    assert.strictEqual(hiddenSourceUrl(brief.regions[0]), 'https://example.test/');
  });

  await test('no "unreadable" line for glyph-sized icons, hidden graphics, or a backdrop behind content', async () => {
    const photo = { 'background-image': 'url("https://cdn.test/a.jpg")', 'background-repeat': 'no-repeat' };
    const { brief } = await read([
      { tag: 'IMG', box: [10, 10, 16, 16] },                                           // ✗ an icon the size of the text
      { tag: 'IMG', box: [10, 40, 40, 40], style: { 'font-size': '32px' } },           // ✗ still glyph-sized next to 32px text
      { tag: 'IMG', box: [10, 90, 40, 40], style: { 'font-size': '16px' } },           // ✓ a picture next to 16px text
      { tag: 'CANVAS', box: [10, 140, 200, 100], style: { visibility: 'hidden' } },    // ✗ hidden
      { tag: 'DIV', style: { opacity: '0' }, box: [10, 250, 300, 120], kids: [
        { tag: 'CANVAS', box: [10, 250, 200, 100], style: { opacity: '1' } },          // ✗ inside something transparent
      ] },
      { tag: 'DIV', box: [0, 400, 1000, 300], style: photo, kids: [                    // ✗ a backdrop: it has content in it
        { tag: 'P', kids: [textIn('Over the backdrop', [10, 410, 200, 20])] },
      ] },
      { tag: 'DIV', box: [10, 720, 200, 60], style: photo },                           // ✓ an empty element used as a picture
    ]);
    assert.deepStrictEqual(brief.regions.map(r => [r.role, r.bbox.y]), [['image', 90], ['image', 720]]);
  });

  // ── frames ──

  const frameKids = () => [
    { tag: 'P', role: 'paragraph', kids: [textIn('Card number', [8, 8, 100, 20])] },
    field('Card', [8, 30, 200, 24], ''),
    button('Pay now', [8, 60, 80, 24]),
  ];

  await test('content inside a same-site frame is read, and placed where it is on the page', async () => {
    const { brief, lines, client } = await read([
      { tag: 'P', role: 'paragraph', kids: [textIn('Before the frame', [20, 20, 200, 20])] },
      { tag: 'IFRAME', role: 'Iframe', name: '', box: [40, 100, 314, 214], frame: { id: 'CHILD', at: [52, 112], kids: frameKids() } },
      { tag: 'P', role: 'paragraph', kids: [textIn('After the frame', [20, 340, 200, 20])] },
    ]);
    assert.ok(client.asked.includes('tree:CHILD'), 'the frame\'s own accessibility tree was asked for');
    const pay = brief.elements.find(e => e.name === 'Pay now');
    // In its own document the button is at (8, 60); the frame's content starts at (52, 112) on the page.
    assert.deepStrictEqual([pay.bbox.x, pay.bbox.y, pay.bbox.width, pay.bbox.height], [60, 172, 80, 24]);
    assert.strictEqual(typeof brief.lookup[pay.ref], 'number');
    assert.deepStrictEqual(lines.map(l => l.replace(/\s+/g, ' ').replace(/^\[@\w+\] /, '')), [
      'StaticText "Before the frame"',
      'StaticText "Card number"',
      'textbox "Card"',
      'button "Pay now"',
      'StaticText "After the frame"',
    ], 'in reading order, between what is above and below the frame; the frame is not "unreadable"');
    assert.strictEqual(brief.regions.length, 0);
    assert.strictEqual(brief.stats.framesRead, 1);
  });

  await test('every document in a snapshot says which load it is, and frame nodes say which document they are in', async () => {
    const kids = [
      button('Save', [20, 20, 80, 24]),
      { tag: 'IFRAME', role: 'Iframe', name: '', box: [40, 100, 314, 214], frame: { id: 'CHILD', at: [52, 112], kids: frameKids() } },
    ];
    const { brief } = await read(kids, { loaders: { MAIN: 'L1', CHILD: 'M1' } });
    assert.deepStrictEqual(brief.documents, ['MAIN:L1', 'CHILD:M1']);
    const save = brief.elements.find(e => e.name === 'Save');
    const pay = brief.elements.find(e => e.name === 'Pay now');
    assert.strictEqual(brief.frames[pay.ref], 1, 'the frame\'s button is in the second document');
    assert.ok(!(save.ref in brief.frames), 'the page\'s own nodes are not listed: they are in the first');
    // Tree format carries the same.
    const tree = await read(kids, { loaders: { MAIN: 'L1', CHILD: 'M1' }, format: 'tree' });
    assert.deepStrictEqual(tree.brief.documents, ['MAIN:L1', 'CHILD:M1']);
    assert.ok(Object.values(tree.brief.frames).includes(1));
  });

  await test('a document replaced while the page was being read gets no token; nor does anything when Chrome cannot be asked', async () => {
    const kids = [
      button('Save', [20, 20, 80, 24]),
      { tag: 'IFRAME', role: 'Iframe', name: '', box: [40, 100, 314, 214], frame: { id: 'CHILD', at: [52, 112], kids: frameKids() } },
    ];
    // The frame loaded a new document between the first and the last request of the read.
    const moved = await read(kids, { loaders: (n) => ({ MAIN: 'L1', CHILD: n === 0 ? 'M1' : 'M2' }) });
    assert.deepStrictEqual(moved.brief.documents, ['MAIN:L1', ''], 'only the document that stayed put is vouched for');
    // The page itself did.
    const gone = await read(kids, { loaders: (n) => ({ MAIN: n === 0 ? 'L1' : 'L2', CHILD: 'M1' }) });
    assert.deepStrictEqual(gone.brief.documents, ['', 'CHILD:M1']);
    // A session with no such request (a hand-made one).
    const mute = await read(kids);
    assert.deepStrictEqual(mute.brief.documents, ['', '']);
    assert.deepStrictEqual(documentTokens({ documents: [{ frameId: 'A' }], strings: [] }, new Map([['A', 'L']]), new Map([['A', 'L']])), ['A:L']);
    assert.deepStrictEqual(documentTokens({ documents: [{ frameId: 'A' }], strings: [] }, new Map([['A', 'L']]), null), ['']);
  });

  await test('a frame inside a frame is read too', async () => {
    const { brief } = await read([
      { tag: 'IFRAME', role: 'Iframe', name: '', box: [0, 100, 600, 400], frame: { id: 'OUTER', at: [10, 110], kids: [
        button('Outer button', [0, 0, 100, 20]),
        { tag: 'IFRAME', role: 'Iframe', name: '', box: [0, 40, 300, 200], frame: { id: 'INNER', at: [15, 155], kids: [button('Inner button', [5, 5, 100, 20])] } },
      ] } },
    ]);
    const at = (name) => { const e = brief.elements.find(el => el.name === name); return [e.bbox.x, e.bbox.y]; };
    assert.deepStrictEqual(at('Outer button'), [10, 110]);
    assert.deepStrictEqual(at('Inner button'), [20, 160]);
  });

  await test('on a scrolled page a frame\'s content is still placed in page coordinates', async () => {
    const { brief } = await read([
      { tag: 'IFRAME', role: 'Iframe', name: '', box: [40, 1500, 314, 214], frame: { id: 'CHILD', at: [52, 1512], kids: frameKids() } },
    ], { viewport: { scrollY: 1400 } });
    const pay = brief.elements.find(e => e.name === 'Pay now');
    assert.deepStrictEqual([pay.bbox.x, pay.bbox.y], [60, 1572]);
    assert.strictEqual(pay.inViewport, true);
  });

  await test('a frame that cannot be read is reported as unreadable instead of silently missing', async () => {
    for (const broken of [{ noTree: true }, { unrendered: true }]) {
      const { brief, lines } = await read([
        { tag: 'IFRAME', role: 'Iframe', name: '', box: [40, 100, 314, 214], frame: { id: 'CHILD', at: [52, 112], kids: frameKids(), ...broken } },
      ]);
      assert.ok(!brief.elements.some(e => e.name === 'Pay now'), 'nothing from it is listed at a made-up position');
      assert.deepStrictEqual(lines.map(l => l.replace(/\s+/g, ' ')), ['[@r1] iframe 314×214 — unreadable; take_screenshot @r1 to read']);
    }
  });

  await test('a frame from another site (not in the snapshot at all) is reported as unreadable', async () => {
    const { lines } = await read([{ tag: 'IFRAME', role: 'Iframe', name: '', attrs: { src: 'https://other.test/' }, box: [40, 100, 400, 300] }]);
    assert.deepStrictEqual(lines.map(l => l.replace(/\s+/g, ' ')), ['[@r1] iframe 400×300 — unreadable; take_screenshot @r1 to read']);
  });

  await test('tree format includes frame content as well', async () => {
    const { brief } = await read([
      button('Top button', [0, 0, 100, 20]),
      { tag: 'IFRAME', role: 'Iframe', name: '', box: [40, 100, 314, 214], frame: { id: 'CHILD', at: [52, 112], kids: frameKids() } },
    ], { format: 'tree' });
    const names = [];
    (function walk(n) { if (!n) return; if (n.ref) names.push(n.name); (n.children || []).forEach(walk); })(brief.tree);
    assert.deepStrictEqual(names, ['Top button', 'Card number', 'Card', 'Pay now']);
  });

  // ── reading order ──

  const order = (boxes) => inReadingOrder(Object.entries(boxes).map(([name, bbox]) => ({ node: { name, bbox } }))).map(i => i.node.name);

  await test('reading order: a label comes before the taller field beside it', () => {
    // Middles at 116 and 114: the old fixed 10-pixel rows put the field first.
    assert.deepStrictEqual(order({ field: [200, 100, 300, 28], label: [20, 108, 100, 16] }), ['label', 'field']);
    assert.deepStrictEqual(order({ label: [20, 108, 100, 16], field: [200, 100, 300, 28] }), ['label', 'field']);
  });

  await test('reading order: rows top to bottom, left to right within a row', () => {
    assert.deepStrictEqual(order({
      c: [10, 200, 50, 20], a: [10, 10, 50, 20], b: [100, 12, 50, 20], d: [100, 198, 50, 26],
    }), ['a', 'b', 'c', 'd']);
  });

  await test('reading order: something tall shares a row only with what is beside its top', () => {
    assert.deepStrictEqual(order({
      sidebar: [0, 0, 200, 1000],
      title: [220, 10, 400, 40],
      first: [220, 100, 400, 20],
      second: [220, 140, 400, 20],
    }), ['sidebar', 'title', 'first', 'second']);
  });

  await test('reading order: things without a position go last, and nothing is dropped', () => {
    assert.deepStrictEqual(order({ lost: null, a: [0, 50, 10, 10], b: [0, 10, 10, 10] }), ['b', 'a', 'lost']);
  });

  await test('shortening counts whole characters: an emoji is never cut in half', () => {
    const cut = truncate('😀😀😀😀😀😀', 4);
    assert.strictEqual(cut, '😀😀😀…');
    assert.strictEqual(Buffer.from(cut, 'utf8').toString('utf8'), cut);
    assert.strictEqual(truncate('short', 10), 'short');
  });

  // ── image files ──

  const images = async (kids, opts) => (await read(kids, opts)).brief.visualImages;

  await test('image files: each place a page names an image is read the way it is written', async () => {
    const svgData = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='10' height='10'%3E%3Crect width='10' height='10'/%3E%3C/svg%3E";
    const list = await images([
      { tag: 'IMG', attrs: { src: '/photo.jpg', alt: 'A photo', srcset: '/photo-1x.jpg 1x, /photo-2x.jpg 2x' }, box: [0, 0, 400, 300] },
      { tag: 'IMG', attrs: { src: svgData, alt: 'Inline drawing' }, box: [0, 310, 100, 100] },
      { tag: 'svg', attrs: { xmlns: 'http://www.w3.org/2000/svg', 'xmlns:xlink': 'http://www.w3.org/1999/xlink' }, box: [0, 420, 100, 100], kids: [
        { tag: 'image', attrs: { href: '/embedded.png' }, box: [0, 420, 100, 100] },
      ] },
      { tag: 'DIV', box: [0, 530, 200, 100], style: { 'background-image': 'url("/hero.webp"), linear-gradient(red, blue)' } },
      { tag: 'VIDEO', attrs: { poster: '/poster.jpg', src: '/clip.mp4' }, box: [0, 640, 200, 100] },
      { tag: 'META', attrs: { property: 'og:image', content: 'https://cdn.test/share.png' } },
      { tag: 'LINK', attrs: { rel: 'icon', href: '/favicon.ico' } },
      { tag: 'A', attrs: { href: 'https://example.test/not-an-image.png' }, box: [0, 750, 100, 20] },
      { tag: 'SOURCE', attrs: { src: '/audio.mp3', type: 'audio/mpeg' } },
    ]);
    const urls = list.map(i => i.url);
    assert.deepStrictEqual(new Set(urls), new Set([
      'https://example.test/photo.jpg', 'https://example.test/photo-1x.jpg', 'https://example.test/photo-2x.jpg',
      svgData,
      'https://example.test/embedded.png',
      'https://example.test/hero.webp',
      'https://example.test/poster.jpg',
      'https://cdn.test/share.png',
      'https://example.test/favicon.ico',
    ]));
    assert.ok(!urls.some(u => /^https?:\/\/www\.w3\.org\//.test(u)), 'an XML namespace is not an image');
    assert.ok(!urls.some(u => u === 'data:image/svg+xml'), 'an embedded image is kept whole, not cut at its first comma');
  });

  await test('srcset lists are split the way browsers split them', () => {
    assert.deepStrictEqual(srcsetUrls('a.png 1x, b.png 2x'), ['a.png', 'b.png']);
    assert.deepStrictEqual(srcsetUrls('a.png 480w,\n  b.png 800w'), ['a.png', 'b.png']);
    assert.deepStrictEqual(srcsetUrls('a.png, b.png 2x'), ['a.png', 'b.png']);
    assert.deepStrictEqual(srcsetUrls('a.png,b.png 2x'), ['a.png,b.png'], 'a comma inside an address belongs to it');
    assert.deepStrictEqual(srcsetUrls('data:image/png;base64,AAAA 1x, c.png 2x'), ['data:image/png;base64,AAAA', 'c.png']);
    assert.deepStrictEqual(srcsetUrls(''), []);
  });

  await test('image files: shown before hidden, larger before smaller, and the same every time', async () => {
    const kids = () => [
      { tag: 'IMG', attrs: { src: '/small.png' }, box: [0, 0, 50, 50] },
      { tag: 'IMG', attrs: { src: '/hidden.png' }, box: [0, 60, 900, 900], style: { visibility: 'hidden' } },
      { tag: 'IMG', attrs: { src: '/large.png' }, box: [0, 100, 400, 300] },
      { tag: 'IMG', attrs: { src: '/medium.png' }, box: [0, 500, 200, 100] },
      { tag: 'IMG', attrs: { src: '/large.png' }, box: [0, 700, 20, 20] },   // the same file again, small: listed once
    ];
    const names = (list) => list.map(i => i.url.split('/').pop());
    const first = await images(kids());
    assert.deepStrictEqual(names(first), ['large.png', 'medium.png', 'small.png', 'hidden.png']);
    assert.deepStrictEqual([first[0].width, first[0].height], [400, 300], 'as its most prominent use');
    assert.deepStrictEqual(names(await images(kids())), names(first));
  });

  await test('image files: a page with very many still gives the same list on every read', async () => {
    // The scan used to stop after 150 ms of clock time, so a large page listed
    // whichever images it got to — and looked "changed" on every read.
    const kids = () => Array.from({ length: 3000 }, (_, i) => ({ tag: 'IMG', attrs: { src: `/img/${i}.png`, alt: `Image ${i}` }, box: [0, i * 10, 10 + (i % 97), 10] }));
    const a = await read(kids());
    const b = await read(kids());
    assert.strictEqual(a.brief.visualImages.length, 3000, 'every image is found');
    assert.strictEqual(computeBriefHash(a.brief), computeBriefHash(b.brief));
  });

  await test('the listing gives image files a share of its lines, most prominent first, and says how many are left', async () => {
    const kids = Array.from({ length: 100 }, (_, i) => ({ tag: 'IMG', attrs: { src: `/img/${i}.png` }, box: [0, i * 30, 20 + i, 20] }));
    const { lines } = await read(kids, { view: { maxListingLines: 500 } });   // 4% of 500 lines = 20 image lines
    const imageLines = lines.filter(l => l.startsWith('[@v'));
    assert.strictEqual(imageLines.length, 20);
    assert.match(imageLines[0], /img\/99\.png/, 'the largest first');
    assert.strictEqual(lines[lines.length - 1], '… (80 smaller or hidden images not listed)');
  });

  await test('an embedded image is described, not printed', async () => {
    const data = `data:image/png;base64,${'A'.repeat(4000)}`;
    const { lines } = await read([{ tag: 'IMG', attrs: { src: data, alt: 'Chart' }, box: [0, 0, 200, 100] }]);
    assert.strictEqual(lines[0].replace(/\s+/g, ' '), '[@v1] image 200×100 "Chart" (embedded image/png, 3 KB)');
  });
}

// ─── 2. In a real Chrome ─────────────────────────────────────────────────────

const INNER_PAGE = `<!doctype html><html><body style="margin:0;font:14px sans-serif">
<p>Inner text</p><button id="in">Inner Button</button>
<iframe id="nested" style="display:block;margin:10px;border:3px solid red;width:200px;height:60px" srcdoc="<body style='margin:0'><button>Nested Button</button></body>"></iframe>
</body></html>`;

// Six hundred ordinary links, then the files.
const FILES_PAGE = `<!doctype html><html><body>
${Array.from({ length: 600 }, (_, i) => `<a href="/page/${i}">Page ${i}</a>`).join('\n')}
<a href="/reports/annual.pdf">Annual report</a>
<a href="/data/Export.CSV?year=2026">Data</a>
<a href="/get?id=7" download="invoice-7.pdf">Invoice</a>
<a href="/about.html">About</a>
</body></html>`;

async function browserSuite() {
  if (!process.env.BROWSER_AGENT_E2E) {
    console.log('\npage reader in a real Chrome: skipped (set BROWSER_AGENT_E2E=1 to run them).');
    return;
  }
  const { startHiddenChrome } = require('./helpers/hidden-chrome');
  const { connect } = require('../lib/connect');
  const { clickablePoint } = require('../lib/executors/page');
  let chrome;
  try { chrome = await startHiddenChrome(); }
  catch (err) { console.log(`\npage reader in a real Chrome: skipped (could not start Chrome: ${err.message})`); return; }

  console.log('\npage reader in a real Chrome (hidden, throwaway profile):');
  const page = fs.readFileSync(path.resolve(__dirname, 'fixture-reader.html'), 'utf8');
  const server = http.createServer((req, res) => {
    if (req.url === '/') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(page); }
    if (req.url === '/inner') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(INNER_PAGE); }
    if (req.url === '/files') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(FILES_PAGE); }
    if (req.url === '/refs') { res.writeHead(200, { 'Content-Type': 'text/html' }); return res.end(REFS_PAGE); }
    res.writeHead(404); res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${server.address().port}`;

  let session;
  try {
    session = await connect({ port: chrome.port });
    await session.client.Page.enable();
    await session.client.Page.navigate({ url: `${origin}/` });
    await new Promise(r => setTimeout(r, 1200));
    await session.client.Runtime.evaluate({ expression: 'document.getElementById("c3").indeterminate = true' });

    const readNow = async () => {
      const brief = await session.extract({ format: 'lean' });
      const lines = reduce(brief, {}).listing.split('\n').map(l => l.replace(/\s+/g, ' ').replace(origin, 'ORIGIN'));
      return { brief, lines };
    };
    const line = (lines, re) => lines.find(l => re.test(l));

    await test('states: ticked, unticked and partly ticked boxes, radio buttons, a pressed toggle', async () => {
      const { lines } = await readNow();
      assert.match(line(lines, /checkbox "Ticked"/), /\(checked\)$/);
      assert.doesNotMatch(line(lines, /checkbox "Unticked"/), /checked/);
      assert.match(line(lines, /checkbox "Mixed"/), /\(partly checked\)$/);
      assert.match(line(lines, /radio "Radio A"/), /\(checked\)$/);
      assert.doesNotMatch(line(lines, /radio "Radio B"/), /checked/);
      assert.match(line(lines, /button "Bold"/), /\(pressed\)$/);
      assert.match(line(lines, /button "Menu"/), /\(opens menu\)$/);
    });

    await test('each label once; the heading stays a heading', async () => {
      const { lines } = await readNow();
      for (const label of ['Heading One', 'Home', 'Plain Button', 'Bold', 'Menu']) {
        assert.strictEqual(lines.filter(l => l.includes(`"${label}"`)).length, 1, `"${label}" should be listed once`);
      }
      assert.ok(line(lines, /heading "Heading One"/));
    });

    await test('fields: a slider at 0, a multi-line field, and no secret anywhere', async () => {
      const { brief, lines } = await readNow();
      assert.match(line(lines, /slider "Slider"/), /= "0"$/);
      assert.match(line(lines, /textbox "Notes"/), /\(multi-line\)$/);
      const all = JSON.stringify(brief) + lines.join('\n');
      for (const secret of ['s3cret', 'hunter2', 'visible1']) assert.ok(!all.includes(secret), `"${secret}" leaked`);
      for (const name of ['Masked', 'Pw', 'Shown pw']) assert.match(line(lines, new RegExp(`textbox "${name}"`)), /= "••••••"$/);
    });

    await test('a closed dropdown lists its choices; focusable grid cells are click targets', async () => {
      const { lines } = await readNow();
      assert.match(line(lines, /combobox "Country"/), /= "Belgium" \(opens menu\) \(choices: Austria \| Belgium \| Chile\)$/);
      assert.match(line(lines, /gridcell "14"/), /\(selected\)$/);
      assert.ok(line(lines, /gridcell "15"/));
      assert.ok(line(lines, /StaticText "16"/), 'a cell that cannot take focus is plain text');
    });

    await test('graphics: named ones by name, unnamed ones as unreadable; video and PDF reported', async () => {
      const { lines } = await readNow();
      assert.ok(line(lines, /canvas "Revenue chart"/));
      assert.ok(line(lines, /image "Logo mark"/));
      assert.ok(line(lines, /image "Div picture"/));
      assert.ok(line(lines, /\[@r\d+\] canvas 100×50 — unreadable/));
      assert.ok(line(lines, /\[@r\d+\] video 120×60 — unreadable/));
      assert.ok(line(lines, /\[@r\d+\] embedded 120×60 application\/pdf — unreadable; take_screenshot @r\d+ to read, save_file @r\d+ to download/));
      assert.ok(line(lines, /\[@v\d+\] image 40×40 "Alt photo" \(embedded image\/svg\+xml, \d+ bytes\)/));
      assert.ok(!lines.some(l => l.includes('w3.org')), 'no XML namespace listed as an image');
    });

    await test('frames: content inside a same-site frame, and a frame inside it, is read in place', async () => {
      const { brief, lines } = await readNow();
      const at = (re) => lines.findIndex(l => re.test(l));
      assert.ok(at(/StaticText "Before frame"/) < at(/StaticText "Inner text"/), 'after what is above the frame');
      assert.ok(at(/button "Inner Button"/) < at(/StaticText "After frame"/), 'before what is below it');
      assert.ok(at(/button "Nested Button"/) > 0);
      assert.ok(!lines.some(l => /iframe .*unreadable/.test(l)), 'a frame that was read is not reported as unreadable');
      assert.strictEqual(brief.stats.framesRead >= 2, true);
    });

    await test('frames: each element\'s position matches where the browser says it is', async () => {
      const { brief } = await readNow();
      for (const name of ['Inner Button', 'Nested Button']) {
        const el = brief.elements.find(e => e.name === name);
        const { quads } = await session.client.DOM.getContentQuads({ backendNodeId: brief.lookup[el.ref] });
        const q = quads[0];
        const live = { x: Math.min(q[0], q[2], q[4], q[6]) + brief.viewport.scrollX, y: Math.min(q[1], q[3], q[5], q[7]) + brief.viewport.scrollY };
        assert.ok(Math.abs(el.bbox.x - live.x) <= 1 && Math.abs(el.bbox.y - live.y) <= 1,
          `${name}: listed at (${el.bbox.x}, ${el.bbox.y}), the browser says (${live.x}, ${live.y})`);
      }
    });

    await test('frames: the click point for an element in a frame is on it, and passes the covered check', async () => {
      const { brief } = await readNow();
      const el = brief.elements.find(e => e.name === 'Nested Button');
      const pt = await clickablePoint({ session, brief, ref: el.ref });
      const hit = await session.client.DOM.getNodeForLocation({ x: Math.round(pt.x + pt.scrollX), y: Math.round(pt.y + pt.scrollY) });
      assert.strictEqual(hit.backendNodeId, brief.lookup[el.ref], 'the browser finds that very button at the click point');
    });

    await test('refs stay with their element: through page changes, a frame reload, and scrolling away and back', async () => {
      const refs = new RefSpace();
      const settle = (ms = 250) => new Promise(r => setTimeout(r, ms));
      const run = (expression) => session.client.Runtime.evaluate({ expression, awaitPromise: true });
      const snap = async () => {
        const brief = await session.extract({ format: 'lean', inViewportOnly: true });
        brief.briefHash = computeBriefHash(brief);
        return refs.apply(brief);
      };
      const refOf = (brief, role, name) => {
        const all = [...brief.elements, ...brief.text].filter(n => n.role === role && n.name === name);
        assert.strictEqual(all.length, 1, `expected one ${role} "${name}", found ${all.length}`);
        return all[0].ref;
      };
      const has = (brief, role, name) => [...brief.elements, ...brief.text].some(n => n.role === role && n.name === name);

      await session.client.Page.navigate({ url: `${origin}/refs` });
      await settle(900);
      const first = await snap();
      assert.match(first.documents[0], /^[^:]+:[^:]+$/, `the page's document token is "<frame>:<load>": ${first.documents[0]}`);
      assert.strictEqual(first.documents.length, 3, 'the page, its frame, and the frame inside that');
      assert.strictEqual(new Set(first.documents).size, 3, 'each with a token of its own');
      const add = refOf(first, 'button', 'Add row'), follow = refOf(first, 'button', 'Follow');
      const alice = refOf(first, 'link', 'Alice'), heading = refOf(first, 'heading', 'Orders');
      const inner = refOf(first, 'button', 'Inner Button');
      assert.strictEqual(first.frames[inner], 1, 'the frame\'s button is in the frame\'s document');
      const used = new Set(Object.keys(first.lookup));

      // 1. The page changes around them: a row is added above the first one.
      await run('document.getElementById("add").click()');
      const second = await snap();
      assert.notStrictEqual(second.briefHash, first.briefHash);
      assert.deepStrictEqual([refOf(second, 'button', 'Add row'), refOf(second, 'button', 'Follow'), refOf(second, 'link', 'Alice'), refOf(second, 'heading', 'Orders'), refOf(second, 'button', 'Inner Button')],
        [add, follow, alice, heading, inner], 'everything that was there keeps its ref');
      const bob = refOf(second, 'link', 'Bob');
      assert.ok(!used.has(bob), 'the new row gets a ref that was never used');
      assert.strictEqual(second.lookup[alice], first.lookup[alice], 'and the ref still points at the same node');

      // 2. A node that comes to say something else is a new thing.
      await run('document.getElementById("follow").click()');
      const third = await snap();
      assert.ok(!(follow in third.lookup), 'the old ref of the button is gone with its old label');
      const following = refOf(third, 'button', 'Following');
      assert.notStrictEqual(following, follow);
      assert.strictEqual(third.lookup[following], second.lookup[follow], 'though it is the very same node');
      // … as is a row the page reuses for someone else.
      await run('document.querySelector("#list a").textContent = "Carol"');
      const fourth = await snap();
      assert.ok(!(bob in fourth.lookup) && has(fourth, 'link', 'Carol'));
      assert.strictEqual(refOf(fourth, 'link', 'Alice'), alice);

      // 3. In-page navigation is the same document.
      await run('history.pushState({ tab: 2 }, "", "/refs"); location.hash = "#x"');
      const fifth = await snap();
      assert.strictEqual(fifth.documents[0], first.documents[0]);
      assert.strictEqual(refOf(fifth, 'button', 'Add row'), add);

      // 4. Scrolled out of the listing and back in.
      await run('window.scrollTo(0, 5000)');
      await settle();
      const away = await snap();
      assert.ok(!has(away, 'button', 'Add row'), 'far above the view: not listed');
      const far = refOf(away, 'button', 'Far below');
      await run('window.scrollTo(0, 0)');
      await settle();
      const home = await snap();
      assert.strictEqual(refOf(home, 'button', 'Add row'), add);
      await run('window.scrollTo(0, 5000)');
      await settle();
      assert.strictEqual(refOf(await snap(), 'button', 'Far below'), far);
      await run('window.scrollTo(0, 0)');
      await settle();

      // 5. Only the frame loads again: its nodes are new, the page's are not.
      const frameLoaded = new Promise(r => session.client.once('Page.frameStoppedLoading', r));
      await run('document.querySelector("iframe").contentWindow.location.reload()');
      await frameLoaded;
      await settle(400);
      const sixth = await snap();
      assert.strictEqual(sixth.documents[0], first.documents[0]);
      assert.notStrictEqual(sixth.documents[1], first.documents[1], 'the frame holds a new document');
      assert.notStrictEqual(refOf(sixth, 'button', 'Inner Button'), inner);
      assert.ok(!(inner in sixth.lookup));
      assert.strictEqual(refOf(sixth, 'button', 'Add row'), add);

      // 6. The whole page loads again: everything is new, though it reads the same as at first.
      assert.strictEqual(await documentStillOpen(session, sixth, add), true);
      const loaded = new Promise(r => session.client.once('Page.loadEventFired', r));
      await session.client.Page.reload();
      await loaded;
      await settle(900);
      assert.strictEqual(await documentStillOpen(session, sixth, add), false, 'the page the ref was read from is no longer the one that is open');
      assert.strictEqual(await documentStillOpen(session, sixth, refOf(sixth, 'button', 'Inner Button')), false);
      const again = await snap();
      assert.notStrictEqual(again.documents[0], first.documents[0]);
      const before = new Set([first, second, third, fourth, fifth, away, home, sixth].flatMap(b => Object.keys(b.lookup)));
      for (const ref of Object.keys(again.lookup)) assert.ok(!before.has(ref), `${ref} was used on the page before the reload`);
      assert.strictEqual(await documentStillOpen(session, again, refOf(again, 'button', 'Add row')), true);
      assert.notStrictEqual(again.briefHash, first.briefHash, 'a page loaded again counts as changed');
    });

    await test('the same page read twice gives the same listing', async () => {
      const a = await readNow();
      const b = await readNow();
      assert.strictEqual(computeBriefHash(a.brief), computeBriefHash(b.brief));
    });

    await test('get_files finds every file link, however many ordinary links come first', async () => {
      const { scanFiles } = require('../lib/media');
      await session.client.Page.navigate({ url: `${origin}/files` });
      await new Promise(r => setTimeout(r, 800));
      const files = await scanFiles(session.client);
      assert.deepStrictEqual(files.map(f => f.url.replace(origin, '')), ['/reports/annual.pdf', '/data/Export.CSV?year=2026', '/get?id=7']);
      assert.deepStrictEqual(files.map(f => f.ext), ['pdf', 'csv', null]);
    });
  } finally {
    if (session) await session.close();
    server.close();
    server.closeAllConnections?.();
    await chrome.stop();
  }
}

let finished = false;
process.on('exit', () => {
  if (finished) return;
  console.error(`\ntest run ended early, after ${passed + failed} tests`);
  process.exitCode = 1;
});

(async () => {
  await offlineSuite();
  await browserSuite();
  finished = true;
  console.log(`\n${passed + failed} tests: ${passed} passed, ${failed} failed`);
  if (failed > 0) process.exitCode = 1;
})();
