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
  return run(opts.goal || 'collect things', { browser, complete: model.complete, dir, log: () => {}, ...opts })
    .then(result => ({ result, browser, seen: model.seen, dir }));
};

(async () => {
  await test('every browser tool takes a memo, and the browser never sees it', async () => {
    const { browser, seen } = await go([[call('click', { memo: 'the price is $4', ref: '@e1' })], [done()]]);
    for (const t of seen[0].tools) {
      const fn = t.function;
      const own = ['write_file', 'append_file', 'read_file', 'ask_user', 'done'].includes(fn.name);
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
    assert.strictEqual(attended.browser.raised, 1, 'the browser is brought back to the front after the answer');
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

  console.log(`\n${passed} passed, ${failed} failed`);
  process.exit(failed ? 1 : 0);
})();
