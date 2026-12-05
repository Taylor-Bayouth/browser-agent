'use strict';

// Unit tests for the runner (runner/index.js): the loop, the working folder and
// what the model is shown. No Chrome, no network and no model: the browser is a
// stand-in that records its calls, and the model is a script of replies.

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { run, toResponsesItems } = require('../runner');
const { toolDefinitions } = require('../lib/tools');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  ✓', name); passed++; }
  catch (err) { console.error('  ✗', name); console.error('   ', err.stack || err.message); failed++; }
}

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ba-runner-'));

// A browser that shows "page 1", "page 2", … and records the calls it is given.
function fakeBrowser() {
  let n = 1;
  return {
    calls: [],
    closed: false,
    tools: toolDefinitions(),
    async observe() { return { text: `page ${n}` }; },
    async call(toolCall) {
      this.calls.push(toolCall);
      const content = `ok: did ${toolCall.function.name}\n\npage ${++n}`;
      return { ok: true, name: toolCall.function.name, summary: `ok: did ${toolCall.function.name}`, content, message: { role: 'tool', tool_call_id: toolCall.id, content }, page: { text: `page ${n}` } };
    },
    async toFront() { this.raised = (this.raised || 0) + 1; return true; },
    async stepBack() { this.steppedBack = (this.steppedBack || 0) + 1; return true; },
    async close() { this.closed = true; },
  };
}

let ids = 0;
const call = (name, args) => ({ id: `c${++ids}`, type: 'function', function: { name, arguments: JSON.stringify(args) } });
const done = (summary = 'finished', success = true) => call('done', { success, summary });

// A model that gives the scripted replies in order (each a list of tool calls,
// or a string for words without a call) and keeps what it was sent each turn.
function scripted(replies) {
  const seen = [];
  const complete = async ({ messages, tools }) => {
    seen.push({ messages: JSON.parse(JSON.stringify(messages)), tools });
    const reply = replies.shift();
    if (reply === undefined) throw new Error('the script ran out of replies');
    return {
      message: typeof reply === 'string' ? { role: 'assistant', content: reply } : { role: 'assistant', content: null, tool_calls: reply },
      usage: { prompt_tokens: 10, completion_tokens: 2 },
    };
  };
  return { complete, seen };
}

const go = (replies, opts = {}) => {
  const browser = opts.browser || fakeBrowser();
  const model = scripted(replies);
  const dir = opts.dir || tmp();
  // The finish line is given, so that a script can start with the work itself.
  return run(opts.goal || 'collect things', { browser, complete: model.complete, dir, log: () => {}, finishedWhen: 'the things are collected', ...opts })
    .then(result => ({ result, browser, seen: model.seen, dir }));
};

(async () => {
  await test('every browser tool takes a memo, and the browser never sees it', async () => {
    const { browser, seen } = await go([[call('click', { memo: 'the price is $4', ref: '@e1' })], [done()]]);
    for (const t of seen[0].tools) {
      const fn = t.function;
      const own = ['write_file', 'append_file', 'read_file', 'list_files', 'set_finish_line', 'ask_user', 'done'].includes(fn.name);
      assert.strictEqual(fn.parameters.required.includes('memo'), !own, fn.name);
    }
    assert.deepStrictEqual(JSON.parse(browser.calls[0].function.arguments), { ref: '@e1' });
    // The memo stays in the conversation, which is the point of it.
    assert.match(JSON.stringify(seen[1].messages), /the price is \$4/);
  });

  await test('only the newest page listing is kept in full', async () => {
    const { seen } = await go([[call('click', { memo: 'm', ref: '@e1' })], [call('click', { memo: 'm', ref: '@e2' })], [done()]]);
    const last = JSON.stringify(seen[2].messages);
    assert.ok(!last.includes('page 1') && !last.includes('page 2'), 'older listings are cut back');
    assert.ok(last.includes('page 3'), 'the newest is there');
    assert.ok(last.includes('Goal: collect things') && last.includes('ok: did click'), 'the goal and each outcome stay');
  });

  await test('the file tools write, append and read in the run folder', async () => {
    const { result, seen, dir } = await go([
      [call('write_file', { name: 'data.csv', text: 'name,price\n' })],
      [call('append_file', { name: 'data.csv', text: 'lamp,4' }), call('append_file', { name: 'data.csv', text: 'bulb,2\n' })],
      [call('read_file', { name: 'data.csv' })],
      [done('two rows')],
    ]);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'data.csv'), 'utf8'), 'name,price\nlamp,4\nbulb,2\n');
    const answers = seen[3].messages.filter(m => m.role === 'tool').map(m => m.content);
    assert.deepStrictEqual(answers, [
      'ok: wrote data.csv (1 line)',
      'ok: added 1 line to data.csv (now 2 lines)',
      'ok: added 1 line to data.csv (now 3 lines)',
      'ok: name,price\nlamp,4\nbulb,2\n',
    ]);
    assert.deepStrictEqual(result.files, ['data.csv']);
    assert.ok(fs.existsSync(path.join(dir, 'run.log')), 'the run is logged in its folder');
  });

  await test('a file name cannot leave the folder or touch the log', async () => {
    const outside = path.join(os.tmpdir(), `ba-outside-${process.pid}.txt`);
    const { seen, dir } = await go([
      [call('write_file', { name: `../${path.basename(outside)}`, text: 'x' }), call('write_file', { name: outside, text: 'x' }),
        call('append_file', { name: 'run.log', text: 'x' }), call('write_file', { name: '.env', text: 'x' }), call('read_file', { name: 'missing.md' })],
      [done()],
    ]);
    const answers = seen[1].messages.filter(m => m.role === 'tool').map(m => m.content);
    assert.strictEqual(answers.length, 5);
    for (const answer of answers) assert.match(answer, /^error: /);
    assert.ok(!fs.existsSync(outside));
    assert.deepStrictEqual(fs.readdirSync(dir), ['run.log']);
  });

  await test('long text is shortened in the conversation once it is saved', async () => {
    const text = 'row\n'.repeat(500);
    const { seen, dir } = await go([[call('write_file', { name: 'big.csv', text })], [done()]]);
    assert.strictEqual(fs.readFileSync(path.join(dir, 'big.csv'), 'utf8'), text, 'the file has all of it');
    const kept = JSON.parse(seen[1].messages.find(m => m.tool_calls).tool_calls[0].function.arguments).text;
    assert.ok(kept.length < 400 && /1700 more characters, saved in the file/.test(kept), kept);
  });

  await test('done ends the run with its summary; the browser handed in is left open', async () => {
    const { result, browser } = await go([[done('could not sign in', false)]]);
    assert.deepStrictEqual({ status: result.status, success: result.success, summary: result.summary, turns: result.turns }, { status: 'done', success: false, summary: 'could not sign in', turns: 1 });
    assert.deepStrictEqual(result.tokens, { in: 10, out: 2 });
    assert.strictEqual(browser.closed, false);
  });

  await test('a signed-in run that succeeds closes the tabs it opened, and only those', async () => {
    const withTabs = () => {
      const browser = fakeBrowser();
      const open = ['mine', 'opened-1', 'opened-2'];
      let asked = 0;
      browser.shut = [];
      browser.session = {
        // Before the run only "mine" is open; the run opens the other two.
        async tabs() { return (asked++ ? open : ['mine']).map(id => ({ id })); },
        async closeTab(id) { browser.shut.push(id); },
      };
      return browser;
    };
    const ok = await go([[done()]], { browser: withTabs(), signedIn: true });
    assert.deepStrictEqual(ok.browser.shut, ['opened-1', 'opened-2']);
    const notMet = await go([[done('could not', false)]], { browser: withTabs(), signedIn: true });
    assert.deepStrictEqual(notMet.browser.shut, [], 'the goal was not met: the tabs stay, to show where it stopped');
    const priv = await go([[done()]], { browser: withTabs() });
    assert.deepStrictEqual(priv.browser.shut, [], 'a private window is removed whole; nothing is closed tab by tab');
  });

  await test('several calls in one reply run in order, and a failed one stops the ones after it', async () => {
    const fill = () => [call('type', { ref: '@e1', text: 'ann' }), call('type', { ref: '@e2', text: 'pw' }), call('click', { ref: '@e3' })];
    const all = await go([fill(), [done()]]);
    assert.deepStrictEqual(all.browser.calls.map(c => JSON.parse(c.function.arguments).ref), ['@e1', '@e2', '@e3']);

    // The second step fails: the click is answered, but never reaches the browser.
    const browser = fakeBrowser();
    const works = browser.call.bind(browser);
    browser.call = async (toolCall) => {
      if (!toolCall.function.arguments.includes('@e2')) return works(toolCall);
      browser.calls.push(toolCall);
      const content = 'error: @e2 is covered';
      return { ok: false, name: 'type', summary: content, content, message: { role: 'tool', tool_call_id: toolCall.id, content }, page: null };
    };
    const calls = fill();
    const { seen, result } = await go([calls, [call('write_file', { name: '../x', text: 'a' }), call('click', { ref: '@e9' })], [done()]], { browser });
    assert.deepStrictEqual(browser.calls.map(c => JSON.parse(c.function.arguments).ref), ['@e1', '@e2']);
    const answers = seen[1].messages.filter(m => m.role === 'tool');
    assert.deepStrictEqual(answers.map(m => m.tool_call_id), calls.map(c => c.id), 'every call gets an answer');
    assert.match(answers[2].content, /^error: not carried out, because the type step/);
    // A failed file step stops what follows it too.
    assert.match(seen[2].messages.at(-1).content, /not carried out, because the write_file step/);
    assert.strictEqual(result.status, 'done');
  });

  await test('nothing is carried out until the finish line is set; it is logged and handed back', async () => {
    const first = [call('navigate', { url: 'https://example.test/' }), call('set_finish_line', { finished_when: '50 image files\nfrom 3 pet sites' }), call('click', { ref: '@e1' })];
    const { browser, seen, result, dir } = await go([first, [call('set_finish_line', { finished_when: '' })], [done()]], { finishedWhen: undefined });
    // The navigate came before the line and was refused; the click after it ran.
    assert.deepStrictEqual(browser.calls.map(c => c.function.name), ['click']);
    const answers = seen[1].messages.filter(m => m.role === 'tool').map(m => m.content);
    assert.match(answers[0], /^error: not carried out, because no finish line is set yet/);
    assert.strictEqual(answers[1], 'ok: the finish line is set: 50 image files from 3 pet sites');
    assert.match(seen[2].messages.at(-1).content, /^error: finished_when must say/);
    assert.strictEqual(result.finishLine, '50 image files from 3 pet sites');
    assert.match(fs.readFileSync(path.join(dir, 'run.log'), 'utf8'), /^finish line: 50 image files from 3 pet sites$/m);

    // The same folder, continued: the line comes from its log, and work can start at once.
    const again = await go([[call('click', { ref: '@e2' })], [done()]], { dir, finishedWhen: undefined });
    assert.strictEqual(again.browser.calls.length, 1);
    assert.match(again.seen[0].messages[1].content, /The finish line is already set: 50 image files from 3 pet sites/);
    assert.strictEqual(again.result.finishLine, '50 image files from 3 pet sites');

    // done is held back too, and the user can be asked first.
    const early = await go([[done()], [call('ask_user', { question: 'how many?' })], [call('set_finish_line', { finished_when: 'ten' })], [done()]], { finishedWhen: undefined, ask: async () => '10' });
    assert.strictEqual(early.result.turns, 4);
    assert.match(early.seen[2].messages.at(-1).content, /the user answered: 10/);
  });

  await test('list_files counts every file and names no more than its limit', async () => {
    const dir = tmp();
    const empty = await go([[call('list_files', {})], [done()]], { dir });
    assert.strictEqual(empty.seen[1].messages.at(-1).content, 'ok: the working folder is empty');
    for (let i = 0; i < 230; i++) fs.writeFileSync(path.join(dir, `cat-${String(i).padStart(3, '0')}.jpg`), 'x'.repeat(2048));
    fs.writeFileSync(path.join(dir, 'notes.md'), 'hello');
    const { seen } = await go([[call('list_files', {})], [done()]], { dir });
    const lines = seen[1].messages.at(-1).content.split('\n');
    assert.strictEqual(lines[0], 'ok: 231 files: 230 .jpg, 1 .md');
    assert.strictEqual(lines[1], 'cat-000.jpg (2 KB)');
    assert.strictEqual(lines.length, 202, 'a count line, 200 names, and a line for the rest');
    assert.strictEqual(lines.at(-1), '… and 31 more, not named here');
    assert.ok(!lines.some(l => l.startsWith('run.log')), 'the log is not listed');
  });

  await test('auto-approve is said in the opening message only when it is on', async () => {
    const off = await go([[done()]]);
    assert.doesNotMatch(off.seen[0].messages[1].content, /auto-approve/);
    const on = await go([[done()]], { autoApprove: true });
    assert.match(on.seen[0].messages[1].content, /The user has turned on auto-approve for this run/);
    assert.match(fs.readFileSync(path.join(on.dir, 'run.log'), 'utf8'), /^auto-approve: on/m);
  });

  await test('words without a tool call do not end the run', async () => {
    const { result, seen } = await go(['I will look at the page now.', [done()]]);
    assert.strictEqual(result.status, 'done');
    assert.match(seen[1].messages.at(-1).content, /Continue by calling a tool/);
  });

  await test('ask_user passes the question on, or says nobody is there', async () => {
    const asked = [];
    const attended = await go([[call('ask_user', { question: 'Buy the $9 pack?' })], [done()]], { ask: async (q) => { asked.push(q); return 'yes'; } });
    assert.deepStrictEqual(asked, ['Buy the $9 pack?']);
    assert.strictEqual(attended.seen[1].messages.at(-1).content, 'the user answered: yes');
    assert.deepStrictEqual([attended.browser.steppedBack, attended.browser.raised], [1, 1], 'the front goes to the person for the question, and back to the browser after');
    const alone = await go([[call('ask_user', { question: 'Buy the $9 pack?' })], [done()]]);
    assert.match(alone.seen[1].messages.at(-1).content, /^Nobody is here to answer/);
  });

  await test('a limit stops the run, and the same folder continues it', async () => {
    const first = await go([[call('write_file', { name: 'notes.md', text: 'found 3 so far' })], [call('click', { memo: 'm', ref: '@e1' })]], { maxTurns: 1 });
    assert.strictEqual(first.result.status, 'stopped');
    assert.match(first.result.summary, /limit of 1 turn/);
    assert.deepStrictEqual(first.result.files, ['notes.md']);
    const second = await go([[done()]], { dir: first.dir });
    assert.match(second.seen[0].messages[1].content, /already holds notes\.md, from an earlier run/);
  });

  await test('a failure is reported in the result, not thrown', async () => {
    const browser = fakeBrowser();
    browser.call = async () => { throw new Error('the driver stopped'); };
    const { result } = await go([[call('click', { memo: 'm', ref: '@e1' })]], { browser });
    assert.deepStrictEqual([result.status, result.success, result.summary], ['failed', false, 'the driver stopped']);
  });

  await test('an abort signal stops the run before the next turn', async () => {
    const stopper = new AbortController();
    stopper.abort();
    const { result, seen } = await go([[done()]], { signal: stopper.signal });
    assert.deepStrictEqual([result.status, seen.length], ['stopped', 0]);
  });

  await test('a conversation is rewritten for the Responses API item by item', () => {
    const items = [
      { role: 'system', content: 'rules' },
      { role: 'assistant', content: null, tool_calls: [call('click', { ref: '@e1' })] },
      { role: 'tool', tool_call_id: 'c9', content: 'ok: clicked' },
      { role: 'user', content: [{ type: 'text', text: 'The screenshot:' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] },
    ].flatMap(toResponsesItems);
    assert.deepStrictEqual(items, [
      { role: 'system', content: 'rules' },
      { type: 'function_call', call_id: `c${ids}`, name: 'click', arguments: '{"ref":"@e1"}' },
      { type: 'function_call_output', call_id: 'c9', output: 'ok: clicked' },
      { role: 'user', content: [{ type: 'input_text', text: 'The screenshot:' }, { type: 'input_image', image_url: 'data:image/png;base64,AA' }] },
    ]);
  });

  await test('the start page takes requests only from the page it served', async () => {
    const { server, token, runFolder } = require('../runner/ui');
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    try {
      const status = async (path, init) => (await fetch(base + path, init)).status;
      assert.strictEqual(await status('/'), 403, 'the page, without the token');
      assert.strictEqual(await status(`/?t=${token}`), 200);
      assert.strictEqual(await status('/state'), 403, 'no token');
      assert.strictEqual(await status('/state', { headers: { 'x-token': token } }), 200);
      assert.strictEqual(await status('/run', { method: 'POST', body: '{"goal":"x"}' }), 403, 'another page cannot start a run');
      // Reached under a name pointed at this computer, even with the token.
      const named = await new Promise((resolve, reject) => require('http')
        .get(`${base}/state`, { headers: { 'x-token': token, host: 'evil.example' } }, res => { res.resume(); resolve(res.statusCode); }).on('error', reject));
      assert.strictEqual(named, 403);
    } finally { server.close(); server.closeAllConnections(); }
    for (const name of ['..', '../x', '/tmp', 'a/b', '', 'no-such-run']) assert.strictEqual(runFolder(name), null, name);
  });

  await test('temperature and thinking effort come from the environment, and are left out when not set', () => {
    const { modelSettings } = require('../runner/index');
    assert.deepStrictEqual(modelSettings({}), { temperature: undefined, effort: undefined });
    assert.deepStrictEqual(modelSettings({ OPENAI_TEMPERATURE: '', OPENAI_REASONING_EFFORT: ' ' }), { temperature: undefined, effort: undefined });
    assert.deepStrictEqual(modelSettings({ OPENAI_TEMPERATURE: '0.01', OPENAI_REASONING_EFFORT: 'low' }), { temperature: 0.01, effort: 'low' });
    assert.deepStrictEqual(modelSettings({ OPENAI_TEMPERATURE: '0' }), { temperature: 0, effort: undefined });
    assert.deepStrictEqual(modelSettings({ OPENAI_TEMPERATURE: 'warm' }), { temperature: undefined, effort: undefined });
  });

  await test('the phone page shows only with its key, and the screen only while a run is going', async () => {
    const { createViewServer, viewKey } = require('../runner/view');
    const file = path.join(tmp(), 'view-key');
    const key = viewKey(file);
    assert.strictEqual(viewKey(file), key, 'the same key on the next start');
    assert.strictEqual((fs.statSync(file).mode & 0o777), 0o600, 'only this account can read it');

    const now = { running: false, lines: ['turn 1', 'secret step'], question: null };
    let taken = 0;
    const server = createViewServer({ key, watch: () => now, capture: async () => { taken++; return Buffer.from('JPEG'); } });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const get = async (p, opts) => { const res = await fetch(base + p, opts); return { status: res.status, body: await res.text() }; };
    try {
      assert.strictEqual((await get('/')).status, 403, 'no key');
      assert.strictEqual((await get('/status?k=' + key.slice(0, -1) + '0')).status, 403, 'wrong key');
      assert.strictEqual((await get('/status?k=' + key)).status, 200);
      assert.strictEqual((await get('/frame.jpg?k=' + key)).status, 409, 'no run, no picture');
      assert.strictEqual(taken, 0);
      now.running = true;
      const [a, b] = await Promise.all([get('/frame.jpg?k=' + key), get('/frame.jpg?k=' + key)]);
      assert.deepStrictEqual([a.status, a.body, b.body], [200, 'JPEG', 'JPEG']);
      assert.strictEqual(taken, 1, 'two viewers at once share one picture');
      assert.strictEqual((await get('/?k=' + key, { method: 'POST' })).status, 405, 'it only shows');
    } finally { server.close(); server.closeAllConnections(); }
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
