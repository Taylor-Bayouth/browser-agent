#!/usr/bin/env node
'use strict';

// The start page with a pretend model and a pretend browser, for working on
// the page (runner/ui.html) without a key, a model or a Chrome:
//
//   node tools/demo-page.js            some files, jobs and earlier runs to look at
//   node tools/demo-page.js --empty    as on a first start: no model, no runs
//
// It prints the page's address. The runs are the real loop (runner/index.js)
// with a script of replies in place of the model and a stand-in for the
// browser, so the steps, the log and the files are what a real run makes.
// Everything is kept in a folder of its own (DEMO_DIR, or a new temporary
// one): no .env is read, and the settings it saves go to that folder. So do the
// profiles: the Chrome to sign in with, and that of a run, are only pretended to
// be open.
//
// A goal that has a table, or something to write down, is done at a pretend shop,
// whose prices are not the same each time it looks, and which saves a mug only as a
// draft: there is a list, Products, to try it with, and codes.txt in that folder has a
// line for each record. A goal that collects into a list finds people for it. Three of
// them show no e-mail address, which Contacts requires: one of those has it on a page
// of her own, and for another it makes one up, which is left out. With "write" in the goal
// it goes nowhere, and only writes a text. Anything else is about Hacker News.
//
// Words in the goal change what the pretend run does:
//   ask      it asks a question on the way
//   hold     its input is held until its "Chrome" is brought to the front
//   fail     the model server fails part-way
//   notmet   it ends without reaching the goal
//   long     it takes many more steps
//   tools    it uses every tool it has, to see the face for each
//   DEMO_SPEED (default 1) scales how long each step takes; 0 is at once.

const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = process.env.DEMO_DIR || fs.mkdtempSync(path.join(os.tmpdir(), 'browser-agent-demo-'));
fs.mkdirSync(DIR, { recursive: true });
process.env.HOME = DIR;            // where the profiles are looked for

const runner = require('../runner');
const { chromeFolder, makeProfile, listProfiles } = require('../runner/profiles');
const { createStartServer } = require('../runner/ui');
const { runJob } = require('../runner/job');
const { createLists } = require('../runner/lists');
const { openLog } = require('../runner/log');
const { toolDefinitions } = require('../lib/tools');

const EMPTY = process.argv.includes('--empty');
const PORT = Number(process.env.DEMO_PORT) || 4810;
const SPEED = process.env.DEMO_SPEED === undefined ? 1 : Number(process.env.DEMO_SPEED);

const pause = (ms, speed) => (speed > 0 ? new Promise(resolve => setTimeout(resolve, ms * speed)) : Promise.resolve());
const call = (name, args, id) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

const STORIES = [
  ['Show HN: A browser agent that uses the real mouse', 412, 187], ['The unreasonable effectiveness of plain text', 356, 204],
  ['Why your terminal is slow', 298, 141], ['A visual guide to B-trees', 271, 63], ['Launch HN: Kettle (YC W27) – tea, but on a schedule', '', ''],
  ['What I learned running a Rust meetup for five years', 233, 98], ['SQLite as an application file format', 221, 77], ['The orange website turns twenty', 207, 310],
  ['Ask HN: What is your most used shell alias?', 198, 412], ['Reverse engineering a parking meter', 176, 54],
];

// The replies of the pretend model at the pretend shop. What there is to write down
// is in the description of the tool that ends the run.
let looks = 0;
const savedAs = (what) => (what === 'Mug' ? 'Saved as a draft' : 'Product saved');
const textAbout = (what, short) => (short ? `${what}: does what it should, and looks good doing it.`
  : `${what}, for people who use theirs every day.\n\nIt does one thing, does it quietly, and is easy to clean. Reviewers like how it sits in the hand, and that it still works after five years.\n\nIt comes in two colours. The box has a list of its parts, each of which can be bought by itself.`);
function shopping(goal, { values = {}, readOnly }) {
  const wants = (word) => new RegExp(`\\b${word}\\b`, 'i').test(goal);
  const what = Object.values(values)[0] || 'the kettle';
  const [notmet, writes] = [wants('notmet'), wants('write')];
  const changes = !readOnly && !writes;
  const price = `$${40 + what.length * 7 - (++looks % 4 === 0 ? 5 : 0)}`;
  const found = (name) => (notmet ? '' : /price|cost/i.test(name) ? price : /text/i.test(name) ? textAbout(what, wants('short')) : /mail/i.test(name) ? mailOf(what) : /phone/i.test(name) ? '+1 555 0177' : 'yes');
  return [
    ...(writes ? [] : [
      { calls: [['navigate', { memo: `Looking for ${what}.`, url: 'https://shop.example/' }]] },
      { calls: [['type', { ref: '@e3', text: what }], ['press', { key: 'Enter' }]], shows: [what, mailOf(what)] },
    ]),
    ...(changes ? [{ calls: [['click', { memo: `This is ${what}, and here is the button to save it.`, ref: '@e7' }]], shows: [savedAs(what)] }] : []),
    { ends: (names) => ({
      success: !notmet, summary: notmet ? 'The page went blank after the click on Save, and does not show whether it was saved.' : writes ? `Wrote a text about ${what}.` : readOnly ? `shop.example has ${what} for ${price}.` : `Changed ${what} on shop.example, and the page says that it is saved.`,
      ...(changes && !notmet && { changed: true, proof: savedAs(what) }),
      ...(names.length && { values: Object.fromEntries(names.map(name => [name, found(name)])) }),
    }) },
  ];
}

// For a goal that collects into a list: three pages of records, by the fields that the tool has. Three of the people
// have no mail address there. Where every record needs one, that of the first of them is on a page of her own. For
// the last it makes one up.
const PEOPLE = ['Ada Moreno', 'Ben Okafor', 'Chloe Lind', 'Dev Patel', 'Elif Demir', 'Femi Adeyemi', 'Grace Kim', 'Hugo Blanc', 'Ines Costa'];
const SHY = [2, 6, 7];
const MADE_UP = 7;
const mailOf = (name) => `${name.trim().replace(/\s+/, '@').replace(/\s+/g, '')}.example`.toLowerCase();
function collecting(goal) {
  const wants = (word) => new RegExp(`\\b${word}\\b`, 'i').test(goal);
  const found = (field, i) => {
    return /mail/i.test(field) ? (SHY.includes(i) && i !== MADE_UP ? '' : mailOf(PEOPLE[i])) : /phone/i.test(field) ? `+1 555 01${10 + i}` : /price|cost/i.test(field) ? `$${39 + i * 7}` : /link|url|site/i.test(field) ? `https://shop.example/${i + 1}`
      : /shop|company/i.test(field) ? ['Northwind', 'Shop Example', 'Kettle & Co'][i % 3] : /name|contact/i.test(field) ? PEOPLE[i] : '';
  };
  const save = (from) => ({ saves: ({ more, ...fields }) => [0, 1, 2].map(k => ({ ...Object.fromEntries(Object.keys(fields).map(key => [key, found(key, from + k)]).filter(([, text]) => text)), ...(more && k !== 1 && { more: { extension: String(210 + from + k) } }) })) });
  const replies = [
    { calls: [['set_finish_line', { finished_when: 'The list holds nine more records, from three pages.' }]] },
    ...[0, 3, 6].flatMap(from => [{ calls: [['navigate', { memo: `Page ${from / 3 + 1} lists three of them.`, url: `https://shop.example/team/${from / 3 + 1}` }]], shows: [0, 1, 2].flatMap(k => [PEOPLE[from + k], ...(SHY.includes(from + k) ? [] : [mailOf(PEOPLE[from + k])])]) }, save(from)]),
    { completes: PEOPLE[SHY[0]], calls: [['navigate', { memo: 'One of them has a page of her own, which may have the address that is missing.', url: 'https://lind.example/' }]], shows: [PEOPLE[SHY[0]], mailOf(PEOPLE[SHY[0]])] },
    { completes: PEOPLE[SHY[0]] },
    { calls: [['done', { success: true, summary: 'Saved nine records, three from each page. One in three shows no extension.' }]] },
  ];
  // (Once it has saved the first three.)
  if (wants('ask')) replies.splice(3, 0, { calls: [['ask_user', { question: 'Two of them have left the company. Should I keep them?' }]] });
  if (wants('fail')) replies.splice(3, Infinity, { throws: 'the model server answered 529: overloaded, try again later' });
  return replies;
}

// And for a goal about Hacker News, one a turn.
function script(goal, { finishedWhen }) {
  const wants = (word) => new RegExp(`\\b${word}\\b`, 'i').test(goal);
  const rows = (from, to) => Array.from({ length: to - from }, (_, i) => {
    const [title, points, comments] = STORIES[(from + i) % STORIES.length];
    return `"${title}",${points},${comments}`;
  }).join('\n');
  const replies = [
    !finishedWhen && { calls: [['set_finish_line', { finished_when: 'stories.csv in the folder holds 30 rows (title, points, comments), one for each story on the Hacker News front page.' }]] },
    { calls: [['navigate', { memo: 'Starting at the Hacker News front page.', url: 'https://news.ycombinator.com/' }]] },
    { calls: [['read_page', { memo: 'The front page lists 30 stories. Each has a title line, and under it a line with its points and comments.', whole: true }]] },
    { calls: [['write_file', { name: 'stories.csv', text: 'title,points,comments\n' }], ['append_file', { name: 'stories.csv', text: rows(0, 10) }]] },
    { calls: [['click', { memo: 'Rows 1 to 10 are saved. Looking at More to see whether the list goes on.', ref: '@e212' }]], fails: true },
    { said: 'The More link is not needed: all 30 stories are on this page. Carrying on with rows 11 to 30.' },
    { calls: [['append_file', { name: 'stories.csv', text: rows(10, 30) }]] },
  ].filter(Boolean);
  if (wants('tools')) {
    const each = [
      ['hover', { ref: '@e12' }], ['type', { ref: '@e3', text: 'fellow stagg kettle' }], ['press', { key: 'Enter' }], ['scroll', { direction: 'down' }],
      ['get_files', {}], ['save_file', { ref: '@f1' }], ['upload_file', { ref: '@e9', file: 'stories.csv' }], ['capture_burst', {}], ['keep_frame', { frame: 3 }],
      ['list_tabs', {}], ['switch_tab', { tab: 2 }], ['close_tab', { tab: 2 }], ['answer_dialog', { accept: true }], ['wait', { ms: 800 }], ['back', {}],
      ['read_file', { name: 'stories.csv' }], ['new_password', { site: 'shop.example', account: 'demo' }],
    ];
    for (const one of each) replies.push({ calls: [one] });
  }
  if (wants('hold')) replies.push({ calls: [['scroll', { memo: 'Checking the bottom of the list for stories that were missed.', direction: 'down' }]], held: true });
  if (wants('ask')) replies.push({ calls: [['ask_user', { question: 'Two of the stories are job posts and have no points. Should I leave their points empty, or write 0?' }]] });
  if (wants('long')) {
    for (let i = 0; i < 24; i++) {
      replies.push({ calls: [['scroll', { memo: `Part ${i + 1} of the comments read; nothing new for the table.`, direction: i % 2 ? 'up' : 'down' }], ['read_text', { memo: 'Reading the thread under the top story.', ref: `@t${40 + i}` }]] });
    }
  }
  if (wants('fail')) replies.push({ throws: 'the model server answered 529: overloaded, try again later' });
  replies.push({ calls: [['take_screenshot', { memo: 'A picture of the front page as it was read, for the record.' }], ['list_files', {}]] });
  replies.push(wants('notmet')
    ? { calls: [['done', { success: false, summary: 'Only 10 of the 30 stories could be saved: the page stopped answering after the first ten rows.\n\nstories.csv holds those 10. Run it again to get the rest.' }]] }
    : { calls: [['done', { success: true, summary: 'Saved all 30 stories from the Hacker News front page to stories.csv, with the title, points and comment count of each. The first three:\n\n| Story | Points | Comments |\n|---|---|---|\n| Show HN: A browser agent that uses the real mouse | 412 | 187 |\n| The unreasonable effectiveness of plain text | 356 | 204 |\n| Why your terminal is slow | 298 | 141 |\n\n- Two of them are job posts, which have no points or comments: their cells are empty.\n- screenshot.jpg is a picture of the page as it was read.\n\nNothing was posted, sent or changed.' }]] });
  return replies;
}

// The Chromes that are pretended to be open: the folder of each, and the pages in it. That
// of a run has one, and it takes a moment to open or to quit.
const open = new Map();
const chrome = {
  open: async ({ userDataDir }) => { await pause(600, 1); open.set(userDataDir, ['chrome://newtab/']); return 1; },
  quit: async (dir) => { await pause(400, 1); open.delete(dir); },
  pidOf: (dir) => (open.has(dir) ? 1 : null),
  pagesIn: async (dir) => open.get(dir) || [],
  raise: async () => true,
};

// A browser that answers the way the real one words its answers.
function pretendBrowser(dir, speed, state) {
  const said = {
    navigate: (a) => `loaded ${a.url}`,
    read_page: () => 'read the whole page (212 lines)',
    scroll: (a) => `scrolled ${a.direction}`,
    read_text: (a) => `text of ${a.ref}:\nThe comments under the top story, as the page shows them.\nA second line of them, to show a long answer.\nAnd a third.`,
    take_screenshot: () => 'took a screenshot of the visible page (1440×900) and saved it as screenshot.jpg',
    click: (a) => `clicked "${a.ref === '@e7' ? 'Save' : 'More'}"`,
    hover: () => 'moved the mouse onto "Search"',
    type: (a) => `typed "${a.text}" into "Search"`,
    press: (a) => `pressed ${a.key}`,
    back: () => 'went back',
    wait: (a) => `waited ${a.ms} ms`,
    get_files: () => 'Found 1 file(s):\n  1. "stories.pdf" (.pdf) — https://news.ycombinator.com/stories.pdf\nPass one of these URLs to save_file to save it.',
    save_file: () => 'saved stories.pdf (application/pdf, 84 KB)',
    upload_file: (a) => `gave "${a.file}" to "Choose a file"`,
    capture_burst: () => 'took pictures for 5 seconds of the visible page: 25 pictures (1440×900), one every 0.2 s',
    keep_frame: (a) => `kept frame ${a.frame} as frame.jpg`,
    list_tabs: () => '2 open tabs, most recently used first (* is the one being read):\n* tab 1 "Hacker News" https://news.ycombinator.com/\n  tab 2 "Kettles" https://shop.example/',
    switch_tab: (a) => `switched to tab ${a.tab}`,
    close_tab: (a) => `closed tab ${a.tab}, and moved to tab 1`,
    answer_dialog: () => 'answered the dialog: OK',
  };
  let n = 1;
  let page = { url: 'about:blank', briefHash: 'h0', viewport: { scrollX: 0, scrollY: 0 }, text: 'URL: about:blank' };
  return {
    tools: toolDefinitions(),
    async observe() { return page; },
    async call(toolCall) {
      const name = toolCall.function.name;
      const args = JSON.parse(toolCall.function.arguments || '{}');
      if (state.reply?.held) {
        state.hold = { reason: 'not-frontmost' };
        while (state.hold && !state.signal?.aborted) await pause(200, 1);
      }
      await pause(700, speed);
      const ok = !(state.reply?.fails && name === 'click');
      const summary = ok
        ? `ok: ${(said[name] || (() => `did ${name}`))(args)}`
        : 'error: clicked "More" — failed: it is covered by something else on the page (a cookie notice), so the click would not reach it. Close what covers it first';
      if (name === 'take_screenshot') fs.writeFileSync(path.join(dir, 'screenshot.jpg'), Buffer.from('/9j/4AAQSkZJRgABAQAAAQABAAD/2Q==', 'base64'));
      const changes = ok && name !== 'read_text' && name !== 'take_screenshot';
      if (changes) page = { url: args.url || page.url, briefHash: `h${++n}`, viewport: { scrollX: 0, scrollY: name === 'scroll' ? n * 100 : 0 }, text: `URL: ${args.url || page.url}\n[@t1] Hacker News${(state.reply?.shows || []).map((text, i) => `\n[@t${i + 2}] "${text}"`).join('')}` };
      const content = changes ? `${summary}\n\n${page.text}` : summary;
      return { ok, name, summary, content, message: { role: 'tool', tool_call_id: toolCall.id, content }, page: changes ? page : null };
    },
    holdState: () => state.hold || null,
    async toFront() { state.hold = null; return true; },
    async stepBack() { return true; },
    async close() {},
  };
}

// run(goal, opts) as the page's server calls it: the real loop, with the
// pretend model and browser in place of the real ones.
// `also` is more of the words above, for a run whose goal should not show them.
function pretendRun(speed = SPEED, also = '') {
  return (goal, opts) => {
    const atTheShop = opts.fill?.length || Object.keys(opts.values || {}).length;
    const replies = (opts.into ? collecting : atTheShop ? shopping : script)(`${goal} ${also}`, opts);
    const state = { reply: null, hold: null, signal: opts.signal };
    const dir = opts.dir;
    fs.mkdirSync(dir, { recursive: true });
    const browser = pretendBrowser(dir, speed, state);
    if (speed > 0) open.set(chromeFolder(opts), ['https://news.ycombinator.com/']);
    try { opts.onBrowser?.(browser); } catch { /* the page's concern */ }
    let turn = 0;
    let sent = 5200;
    const complete = async ({ messages, tools }) => {
      await pause(900, speed);
      // (Whether somebody is incomplete, and under which number, is in the answers so far.)
      const lacks = (name) => new RegExp(`(\\d+) \\(${name}\\) lacks ([^;.]*mail[^;.,]*)`).exec(JSON.stringify(messages.filter(({ role }) => role === 'tool')));
      while (replies[turn]?.completes && !lacks(replies[turn].completes)) replies.splice(turn, 1);
      const reply = replies[Math.min(turn, replies.length - 1)];
      if (reply.completes && !reply.calls) { const [, n, field] = lacks(reply.completes); reply.calls = [['save_records', { records: [{ record: Number(n), [field]: mailOf(reply.completes) }] }]]; }
      state.reply = reply;
      turn++;
      if (reply.ends) reply.calls = [['done', reply.ends(Object.keys(tools.find(tool => tool.function.name === 'done').function.parameters.properties.values?.properties || {}))]];
      if (reply.saves) reply.calls = [['save_records', { records: reply.saves(tools.find(tool => tool.function.name === 'save_records').function.parameters.properties.records.items.properties) }]];
      if (reply.throws) throw new Error(reply.throws);
      sent += 380;
      return {
        message: { role: 'assistant', content: reply.said || null, ...(reply.calls ? { tool_calls: reply.calls.map(([name, args], i) => call(name, args, `c${turn}-${i}`)) } : {}) },
        usage: { prompt_tokens: sent, completion_tokens: 60 + (turn * 37) % 180, prompt_tokens_details: { cached_tokens: turn > 1 ? sent - 400 : 0 }, cost: sent * 0.0000012 },
      };
    };
    // A keychain of its own: the pretend run never touches the Mac's.
    const keychain = { find: async () => null, save: async () => {} };
    return runner.run(goal, { ...opts, complete, browser, keychain, statusIcon: false });
  };
}

// A few earlier runs, made by the pretend run at once, at times in the past.
async function seed(runsDir) {
  const hour = 3600000;
  const past = [
    ['Collect the title, points and comment count of the 30 stories on the Hacker News front page into a CSV.', 2 * hour, ''],
    ['Find three Rust meetups this week and write up when and where they are.', 26 * hour, 'notmet'],
    ['Download the ten newest kettle reviews from the shop.', 50 * hour, 'fail'],
    ['Research standing desks under $400 and write up what you find.', 75 * hour, 'long', 6],
  ];
  for (const [goal, ago, also, stopAfter] of past) {
    const at = Date.now() - ago;
    const dir = runner.newRunDir(goal, runsDir);
    const stopper = new AbortController();
    let lines = 0;
    await pretendRun(0, also)(goal, { dir, now: () => at, signal: stopper.signal, log: () => { if (stopAfter && ++lines > stopAfter * 3) stopper.abort(); } });
    const when = new Date(at + 4 * 60000);
    fs.utimesSync(path.join(dir, 'run.log'), when, when);
  }
}

// And jobs: one that reads prices and has found some changed, one that goes through
// the table of that one and has a row to check, and one that was only set up.
async function seedJobs(runsDir) {
  const lists = createLists(runsDir);
  const products = lists.create({ name: 'Products', fields: ['product', 'url'], rows: ['Kettle', 'Mug', 'Coffee grinder', 'Kitchen scale', 'Paper filters', 'Tea pot'].map((product, i) => ({ values: { product, url: `https://shop.example/${i + 1}` } })) }).id;
  fs.writeFileSync(path.join(DIR, 'codes.txt'), 'Voucher code\nKX7P2M\nQ4TN9A\nB83VHC\nZ6WD5R\n');
  const job = (name, opts, also) => runJob(name, { ...opts, runsDir, run: pretendRun(0, also), notify: () => {}, log: () => {} });
  await job('Prices', { goal: 'Find {{product}} on shop.example and read its price', each: products, fill: ['price', 'in stock'], readOnly: true, every: '6h' });
  await job('Prices', { again: true });
  await job('Price tags', { goal: 'In the back office of my shop, set the price of {{product}} to {{price}}', each: products, limit: 2 });
  await job('Price tags', { limit: 1 }, 'notmet');
  await job('Front page', { goal: 'Collect the title, points and comment count of the 30 stories on the Hacker News front page into a CSV.', readOnly: true, signedIn: false, every: '1d', limit: 0 });
}

// And a list of people, some with more than its fields have a place for.
async function seedLists(runsDir) {
  const { id } = createLists(runsDir).create({ name: 'Contacts', fields: ['name', 'email', 'phone', 'company'], required: ['name', 'email'] });
  createLists(runsDir).add(id, [{ values: { name: 'Zoe Hart', email: 'zoe@hart.example', phone: '+1 555 0190' }, more: { extension: '12', 'opening hours': 'Mon to Fri, 9 to 5' }, page: 'https://hart.example/team' }, { values: { name: 'Yusuf Kaya', email: 'yusuf@kaya.example', company: 'Kaya Ltd' } }]);
  await pretendRun(0)('Find the people who run the shops in my area, and how to reach them.', { dir: runner.newRunDir('Find the people who run the shops in my area', runsDir), runsDir, into: id, extras: true, log: () => {} });
}

// A picture of one colour, as a PNG.
function picture(i) {
  const zlib = require('zlib');
  const part = (type, data) => { const body = Buffer.concat([Buffer.from(type), data]); const out = Buffer.alloc(body.length + 8); out.writeUInt32BE(data.length); body.copy(out, 4); out.writeUInt32BE(zlib.crc32(body), body.length + 4); return out; };
  const head = Buffer.from([0, 0, 0, 8, 0, 0, 0, 6, 8, 2, 0, 0, 0]);
  const row = Buffer.from([0, ...Array.from({ length: 8 }, () => [120 + (i * 37) % 120, 90 + (i * 53) % 120, 80 + (i * 71) % 120]).flat()]);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), part('IHDR', head), part('IDAT', zlib.deflateSync(Buffer.concat(Array(6).fill(row)))), part('IEND', Buffer.alloc(0))]);
}

// And files: a long table, some of whose texts have commas in them and no quotes, with the
// notes on it; and the pictures of another run.
function seedFiles(runsDir) {
  const saved = (goal, hours, summary, files) => {
    const dir = runner.newRunDir(goal, runsDir);
    const at = Date.now() - hours * 3600000;
    fs.mkdirSync(dir, { recursive: true });
    const log = openLog(dir, () => {});
    log.start(at - 14 * 60000, goal);
    log.end({ status: 'done', success: true, summary, turns: 41, tokens: { in: 612000, out: 9400 }, cost: 0.184 });
    for (const [file, text] of files) fs.writeFileSync(path.join(dir, file), text);
    for (const file of fs.readdirSync(dir)) fs.utimesSync(path.join(dir, file), new Date(at), new Date(at));
  };
  const says = ['a steady pour, a good handle, and a quiet boil', 'the best they have tried this year', 'pretty, small, and slow', 'made for travel, and for one cup', 'heavy when it is full'];
  const kettles = Array.from({ length: 214 }, (_, i) => [
    `${['Stagg', 'Bonavita', 'Hario', 'Brewista', 'Timemore', 'Kinto'][i % 6]} ${100 + i}`, `https://shop.example/kettles/${i + 1}`, says[i % 5],
    i % 23 === 9 ? '' : `$${39 + (i * 37) % 160}`, `4.${i % 10}`, `2026-1${i % 3}-0${i % 9 + 1}`,
  ].join(','));
  saved('Find about 200 pour-over kettles, and save what reviewers say of each and what it costs.', 16, 'Saved 214 kettles to kettles.csv, and how they were found to notes.md.', [
    ['kettles.csv', `name,link,what they say,price,stars,seen\n${kettles.join('\n')}\n`],
    ['notes.md', '# How they were found\n\nI looked at 9 shops, and at the reviews each of them links to.\n\n- 214 kettles are in kettles.csv.\n- 9 of them show no price anywhere: that cell is empty.\n- Kettles that nobody has reviewed since 2025 were left out.\n\n## Sources\n\n| Shop | Kettles |\n|---|---|\n| shop.example | 96 |\n| kettles.example | 71 |\n| The rest | 47 |\n'],
  ]);
  saved('Find 48 pictures of cats with hats, from at least three sites.', 19, 'Saved 48 pictures, from four sites.',
    Array.from({ length: 48 }, (_, i) => [`cat-${i + 1}.png`, picture(i)]));
}

async function main() {
  const runsDir = path.join(DIR, 'runs');
  if (!EMPTY && !fs.existsSync(runsDir)) {
    await seed(runsDir);
    await seedJobs(runsDir);
    await seedLists(runsDir);
    seedFiles(runsDir);
  }
  if (!EMPTY && !listProfiles().names.length) for (const name of ['Socials', 'Shop, back office']) makeProfile(name);
  const env = EMPTY ? {} : { OPENAI_MODEL: 'gpt-5.1', OPENAI_API_KEY: 'demo-key-that-is-not-real', OPENAI_CONTEXT_LIMIT: '400000' };
  const page = () => fs.readFileSync(path.join(__dirname, '..', 'runner', 'ui.html'), 'utf8');
  const { server, token } = createStartServer({
    run: pretendRun(),
    runsDir,
    env,
    envFile: path.join(DIR, '.env'),
    prefsFile: path.join(DIR, 'page.json'),
    jobsFile: path.join(DIR, 'jobs.json'),
    token: process.env.DEMO_TOKEN || 'demo',
    page,
    notify: (title, text) => console.error(`(a notification would say: ${title}: ${text})`),
    chrome,
    turn: async () => () => {},
    reveal: (target, select) => console.error(`(the Finder would ${select ? 'show the file' : 'open'} ${target})`),
    viewPage: async ({ port }) => ({ address: `http://192.168.1.23:${port}/?k=3f9a1c2e5b7d4a6f8091a2b3c4d5e6f708192a3b`, close: async () => {} }),
    models: async (url, init) => {
      await pause(600, 1);
      if (/bad/.test(url)) return { ok: false, status: 401, json: async () => ({}) };
      if (/down/.test(url)) throw new Error('connect ECONNREFUSED 127.0.0.1:11434');
      return { ok: true, status: 200, json: async () => ({ data: ['gpt-5.1', 'gpt-5.1-mini', 'gpt-4.1', 'o4-mini', 'claude-opus-5-5', 'claude-sonnet-5-5', 'llama3.3:70b', 'qwen3:32b'].map(id => ({ id })) }) };
    },
  });
  const quiet = console.error;
  server.listen(PORT, '127.0.0.1', () => {
    quiet(`the pretend start page is at http://127.0.0.1:${PORT}/?t=${token}\nits files are in ${DIR}`);
  });
}

main().catch(err => { console.error(err); process.exit(1); });
