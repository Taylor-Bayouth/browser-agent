'use strict';

// Unit tests for jobs (runner/job.js) and the tables they work on
// (runner/table.js). Browser and model are stand-ins (stand-ins.js); the runs in
// between are the real ones.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { runJob, rowRanges, rowNumbers } = require('../runner/job');
const { readTable, tableText } = require('../runner/table');
const { test, finished, tmp, siteBrowser, call, done } = require('./stand-ins');

// A model that answers each row's run with the tool calls `reply(texts, n)`
// gives, all in one reply: `texts` are the row's, as the model was shown them,
// and n counts the runs. `seen` has the texts of every run there was.
function model(reply) {
  const seen = [];
  const complete = async ({ messages }) => {
    if (messages.length > 2) return { message: { role: 'assistant', content: null, tool_calls: [done('gave up', false)] } };
    const texts = Object.fromEntries([...messages[1].content.matchAll(/^- (.+?): (".*")$/gm)].map(([, name, text]) => [name, JSON.parse(text)]));
    seen.push(texts);
    return { message: { role: 'assistant', content: null, tool_calls: reply(texts, seen.length) } };
  };
  return { complete, seen };
}
const click = () => call('click', { memo: 'm', ref: '@e1' });
const found = (values, summary = 'found it') => call('done', { success: true, summary, values });

// A folder with a table in it, and a way to run jobs there.
function place(csv) {
  const root = tmp();
  const table = path.join(root, 'list.csv');
  if (csv !== undefined) fs.writeFileSync(table, csv);
  const runsDir = path.join(root, 'runs');
  const go = (name, opts = {}) => runJob(name, { runsDir, log: () => {}, browser: siteBrowser([]), complete: async () => { throw new Error('no run was expected'); }, ...opts });
  const file = (job, name) => path.join(runsDir, job, name);
  return { root, table, runsDir, go, file, read: (job, name = 'table.csv') => fs.readFileSync(file(job, name), 'utf8') };
}
const standing = (result) => result.rows.map(({ row, status }) => `${row} ${status}`.trim());

(async () => {
  await test('a table is read as a spreadsheet wrote it, with the row numbers a spreadsheet shows', () => {
    const file = path.join(tmp(), 't.csv');
    const read = (text) => { fs.writeFileSync(file, text); const { columns, separator, rows } = readTable(file); return [separator, columns, ...rows.map(({ n, values }) => [n, ...Object.values(values)])]; };
    assert.deepStrictEqual(read('\ufeffname; first  line\r\nAda;"two\r\nlines, ""quoted"""\r\n\r\nBob\r\n'), [';', ['name', 'first line'], [2, 'Ada', 'two\r\nlines, "quoted"'], [4, 'Bob', '']]);
    assert.deepStrictEqual(read('a,b,,\n1,2,,\n'), [',', ['a', 'b'], [2, '1', '2']]);
    assert.deepStrictEqual(read('a\tb\n5" pipe\t1,2'), ['\t', ['a', 'b'], [2, '5" pipe', '1,2']]);
    for (const [text, why] of [
      ['', /t\.csv is empty/], ['a,b\n1,2,3\n', /line 2 has 3 values, and the first line names 2/], ['a,b\n1,"2\n', /line 2 has a quote that is not closed/],
      ['a,,b\n1,2,3\n', /column 2 has no name/], ['a,A\n', /two columns named A/], [Buffer.from([0x61, 0x0a, 0xe9]), /not UTF-8/], ['PK\u0003\u0004', /a spreadsheet, not a CSV/],
    ]) assert.throws(() => read(text), why);
  });

  await test('what is written to a table is read back the same, and a spreadsheet runs none of it as a formula', () => {
    const file = path.join(tmp(), 't.csv');
    const texts = ['=1+1', '@SUM(A1)', '-2+cmd(1)', '+1 (555) 010', '@name', '-5%', 'x"y', 'a,b;c\td', 'two\nlines', ' lead', 'é', '', "'quoted'"];
    for (const separator of [',', ';', '\t']) {
      fs.writeFileSync(file, tableText(['n', 'text'], texts.map((text, n) => ({ n, text })), separator));
      assert.deepStrictEqual(readTable(file).rows.map(row => row.values.text), texts);
      const cells = fs.readFileSync(file, 'utf8');
      for (const formula of ["'=1+1", "'@SUM(A1)", "'-2+cmd(1)"]) assert.ok(cells.includes(formula));
      for (const plain of [`${separator}+1 (555) 010`, `${separator}@name`, `${separator}-5%`]) assert.ok(cells.includes(plain), 'a phone number and a name are no formulas');
    }
  });

  await test('rows are named in ranges', () => {
    assert.strictEqual(rowRanges([30, 14, 28, 27, 29]), '14,27-30');
    assert.deepStrictEqual(rowNumbers(' 14, 27-30'), [14, 27, 28, 29, 30]);
    for (const wrong of ['', '4-2', 'all', '1,,2', '-3']) assert.throws(() => rowNumbers(wrong), /does not name rows/);
  });

  await test('every row is a run of its own, and the table comes back with what the runs filled in', async () => {
    const { table, go, read, file } = place('Product,maker\n"Kettle, red",Acme\n\nLamp,\n');
    const { complete, seen } = model(({ Product }) => [found({ price: Product === 'Lamp' ? '' : '$39', in_stock: 'yes' }, `read\n${Product}`)]);
    const result = await go('prices', { each: table, goal: 'Read the price of {{product}}', fill: ['price', 'in stock'], readOnly: true, complete });
    assert.deepStrictEqual(seen, [{ Product: 'Kettle, red' }, { Product: 'Lamp' }], 'each run knows its own row, and only what the goal names');
    const [kettle, lamp] = result.rows.map(row => row.folder);
    assert.strictEqual(read('prices'), 'Product,maker,price,in stock,run status,run summary,run folder\n' +
      `"Kettle, red",Acme,$39,yes,done,"read Kettle, red",${kettle}\n,,,,,,\nLamp,,,yes,done,read Lamp,${lamp}\n`);
    assert.deepStrictEqual([result.ended, standing(result)], [null, ['2 done', '4 done']], 'the empty line keeps its place, so row 4 is row 4 in both tables');
    assert.match(kettle, /^runs\/\d{4}-\d\d-\d\d \d\d\.\d\d row 2$/);
    assert.ok(fs.existsSync(path.join(file('prices', lamp), 'run.log')));
  });

  await test('a job takes its rows from another: those it has done, under the same numbers', async () => {
    const { root, table, go, read } = place('product\nKettle\nLamp\nChair\n');
    const reader = model(({ product }) => [product === 'Lamp' ? done('no such page', false) : found({ price: `$${product.length}` })]);
    const first = { each: table, goal: 'Read the price of {{product}}', fill: ['price'], readOnly: true };
    assert.deepStrictEqual(standing(await go('prices', { ...first, complete: reader.complete })), ['2 done', '3 not done', '4 done']);

    const writer = model(() => [click(), done('set')]);
    const second = { each: 'prices', goal: 'Set {{product}} to {{price}}' };
    assert.deepStrictEqual(standing(await go('update', { ...second, complete: writer.complete })), ['2 done', '3 waiting', '4 done']);
    assert.deepStrictEqual(writer.seen, [{ product: 'Kettle', price: '$6' }, { product: 'Chair', price: '$5' }]);
    assert.ok(read('update').startsWith('product,price,run status,run summary,run folder\n'), "the first job's own columns are not handed on");

    // Row 3 is found on the next try, and is the only one the second job then has left.
    await go('prices', { complete: model(() => [found({ price: '$4' })]).complete });
    assert.deepStrictEqual(standing(await go('update', { complete: writer.complete })), ['2 done', '3 done', '4 done']);
    assert.deepStrictEqual(writer.seen.at(-1), { product: 'Lamp', price: '$4' });

    // Its table is as good as its name, and so is a copy that someone took rows out of.
    const some = path.join(root, 'some.csv');
    fs.writeFileSync(some, read('prices').split('\n').filter(line => !line.startsWith('Kettle')).join('\n').replace('$4,done', '$4,check'));
    assert.deepStrictEqual(standing(await go('some', { ...second, each: some, complete: writer.complete })), ['2 waiting', '3 done']);
    assert.deepStrictEqual(writer.seen.at(-1), { product: 'Chair', price: '$5' });

    await assert.rejects(go('update', { each: 'update' }), /cannot take its rows from itself/);
    await assert.rejects(go('more', { each: 'nothing', goal: 'g' }), /there is no table and no job named nothing/);
  });

  await test('the same call carries on: what is done stays done, and what may have been done waits for a person', async () => {
    const { table, go, read } = place('name\nAda\nBob\nCy\n');
    const first = model(({ name }) => ({ Ada: [click(), done('sent')], Bob: [done('no address there', false)], Cy: [click(), done('it hung', false)] })[name]);
    const settings = { each: table, goal: 'Write to {{name}}' };
    assert.deepStrictEqual(standing(await go('mail', { ...settings, complete: first.complete })), ['2 done', '3 not done', '4 check']);

    const second = model(() => [click(), done('sent')]);
    fs.appendFileSync(table, 'Di\n');
    assert.deepStrictEqual(standing(await go('mail', { complete: second.complete })), ['2 done', '3 done', '4 check', '5 done']);
    assert.deepStrictEqual(second.seen.map(t => t.name), ['Di', 'Bob'], 'rows never run come first, then the ones that changed nothing');

    const third = model(() => [click(), done('sent')]);
    assert.deepStrictEqual(standing(await go('mail', { retry: [4], complete: third.complete })), ['2 done', '3 done', '4 done', '5 done']);
    assert.deepStrictEqual(third.seen, [{ name: 'Cy' }], 'retry runs the rows it names, and no others');
    // Bob's first run changed nothing, so it has one line; the five that did have two each.
    assert.strictEqual(read('mail', 'rows.jsonl').trim().split('\n').length, 11, 'a line when a run began to change something, and one when it ended');
    await assert.rejects(go('mail', { retry: [9] }), /there is no row 9/);
  });

  await test('a person can say that rows are done, and that runs nothing', async () => {
    const { table, go, read } = place('name\nAda\nBob\nCy\n');
    await go('mail', { each: table, goal: 'Write to {{name}}', limit: 1, complete: model(() => [click(), done('it hung', false)]).complete });
    assert.deepStrictEqual(standing(await go('mail', { done: [2, 3] })), ['2 done', '3 done', '4']);
    assert.match(read('mail'), /^Ada,done,found done by the user,runs\/.* row 2\nBob,done,found done by the user,\nCy,,,\n$/m);
  });

  await test('a program that is cut off leaves no row to be done twice', async () => {
    const { table, go, file, runsDir } = place('name\nAda\nBob\nCy\n');
    // A process of its own, which dies in the middle of a row: of the third, before
    // it changes anything, or of the second, as its first click goes out.
    const cutOff = (name, when) => spawnSync(process.execPath, ['-e', `
      const { runJob } = require(${JSON.stringify(require.resolve('../runner/job'))});
      const { siteBrowser, call, done } = require(${JSON.stringify(require.resolve('./stand-ins'))});
      const browser = siteBrowser([]), works = browser.call.bind(browser);
      let clicks = 0;
      browser.call = async (c) => { if (++clicks === 2 && ${when === 'acting'}) process.kill(process.pid, 'SIGKILL'); return works(c); };
      let runs = 0;
      const complete = async () => {
        if (++runs === 3 && ${when === 'looking'}) process.kill(process.pid, 'SIGKILL');
        return { message: { role: 'assistant', content: null, tool_calls: [call('click', { memo: 'm', ref: '@e1' }), done('sent')] } };
      };
      runJob(${JSON.stringify(name)}, { runsDir: ${JSON.stringify(runsDir)}, each: ${JSON.stringify(table)}, goal: 'Write to {{name}}', log: () => {}, browser, complete });
    `], { encoding: 'utf8' });
    const again = model(() => [click(), done('sent')]);

    assert.strictEqual(cutOff('acting', 'acting').signal, 'SIGKILL');
    assert.ok(fs.existsSync(file('acting', 'running')), 'what says that it is running was left behind');
    const one = await go('acting', { complete: again.complete });
    assert.deepStrictEqual(standing(one), ['2 done', '3 check', '4 done']);
    assert.match(one.rows[1].summary, /cut off/);
    assert.deepStrictEqual(again.seen, [{ name: 'Cy' }], 'Bob may have been written to: not again');

    assert.strictEqual(cutOff('looking', 'looking').signal, 'SIGKILL');
    assert.deepStrictEqual(standing(await go('looking', { complete: again.complete })), ['2 done', '3 done', '4 done']);
    assert.deepStrictEqual(again.seen.at(-1), { name: 'Cy' }, 'nothing had happened to Cy');

    // A line that was cut off itself does not take the next one with it.
    fs.appendFileSync(file('acting', 'rows.jsonl'), '\n{"row":4,"sta');
    await go('acting', { done: [3] });
    assert.deepStrictEqual(standing(await go('acting')), ['2 done', '3 done', '4 done']);
  });

  await test('a table that was reworked is refused, and rows that are to be run again may change', async () => {
    const { table, go } = place('id,name\n1,Ada\n2,Bob\n');
    const settings = { each: table, goal: 'Write to {{name}}' };
    await go('mail', { ...settings, complete: model(({ name }) => [click(), done('x', name === 'Ada')]).complete });
    fs.writeFileSync(table, 'id,name\n9,Ada\n2,Bob\n');
    assert.deepStrictEqual(standing(await go('mail')), ['2 done', '3 check'], 'a column no run was given may change');

    // A row was put in at the top: every number now stands for another row.
    fs.writeFileSync(table, 'id,name\n0,Zoe\n1,Ada\n2,Bob\n');
    await assert.rejects(go('mail'), /^Error: row 2 is not what it was when it was run: name was "Ada" and is "Zoe"\. Add new rows at the end/);
    fs.writeFileSync(table, 'id,name\n1,Ada\n2,Rob\n');
    await assert.rejects(go('mail'), /row 3 is not what it was/);
    const again = model(() => [click(), done('sent')]);
    assert.deepStrictEqual(standing(await go('mail', { retry: [3], complete: again.complete })), ['2 done', '3 done']);
    assert.deepStrictEqual(again.seen, [{ name: 'Rob' }]);

    // Reading a changed row again is no harm, so that is what happens.
    const reader = model(({ name }) => [found({ age: `${name}'s` })]);
    const reading = { each: table, goal: 'Find the age of {{name}}', fill: ['age'], readOnly: true, complete: reader.complete };
    await go('ages', reading);
    fs.writeFileSync(table, 'id,name\n1,Eve\n2,Rob\n');
    await go('ages', reading);
    assert.deepStrictEqual(reader.seen.map(t => t.name), ['Ada', 'Rob', 'Eve']);
  });

  await test('rows that should not be run are not, and the table says why', async () => {
    const { table, go, read } = place('name,code,note\nAda,X1,\n , X2,\nAda,X1,\nBob,X3,seen\n');
    const reader = model(() => [found({ note: 'new' })]);
    const all = await go('notes', { each: table, goal: 'Look up {{name}}', fill: ['note'], readOnly: true, complete: reader.complete });
    assert.deepStrictEqual(all.rows.map(({ status, summary }) => [status, summary]), [['done', 'found it'], ['skipped', 'name is empty'], ['done', 'found it'], ['skipped', 'note is there already']]);
    assert.match(read('notes'), /^Bob,X3,seen,skipped/m, 'what was in the table stays');

    // Doing the same thing twice is what a job that changes things avoids, unless it is told to.
    const writer = model(() => [click(), done('sent')]);
    const mail = await go('mail', { each: table, goal: 'Send {{name}} the code {{code}}', complete: writer.complete });
    assert.deepStrictEqual(mail.rows.map(row => row.summary), ['sent', 'name is empty', 'the same as row 2', 'sent']);
    assert.deepStrictEqual(standing(await go('mail', { retry: [3, 4], complete: writer.complete })), ['2 done', '3 skipped', '4 done', '5 done']);
    assert.strictEqual(writer.seen.length, 3);
  });

  await test('a goal that names no column is given the whole row; one that names a wrong column is refused', async () => {
    const { table, go, file } = place('name,phone\nAda,\n');
    const { complete, seen } = model(() => [click(), done('filled in')]);
    await go('form', { each: table, goal: 'Fill in the form', complete });
    assert.deepStrictEqual(seen, [{ name: 'Ada', phone: '' }]);
    await assert.rejects(go('other', { each: table, goal: 'Call {{mobile}}' }), /the goal names \{\{mobile\}\}, and the table has no such column: it has name, phone/);
    await assert.rejects(go('other', { each: table, goal: 'Look up {{phone}}', fill: ['Phone'] }), /phone cannot be both given to the run and filled in by it/);
    await assert.rejects(go('other', { goal: 'Call {{phone}}' }), /there is no table/);
    await assert.rejects(go('other', { each: table }), /the job other needs a goal/);
    assert.ok(!fs.existsSync(file('other', '')), 'a job that was never right leaves nothing behind');
    fs.writeFileSync(table, 'name,Run Status\nAda,x\n');
    await assert.rejects(go('other', { each: table, goal: 'Call {{name}}' }), /writes a column named run status itself/);
  });

  await test('a job stops when the user stops it, when a page took the model over, and after five misses in a row', async () => {
    const names = Array.from({ length: 8 }, (_, i) => `n${i}`).join('\n');
    const { table, go } = place(`name\n${names}\n`);
    const settings = { each: table, goal: 'Write to {{name}}' };
    const misses = await go('misses', { ...settings, complete: async () => { throw new Error('401 no such key'); } });
    assert.deepStrictEqual(standing(misses).slice(4), ['6 not done', '7', '8', '9']);
    assert.match(misses.ended, /5 rows in a row were not done: something may be wrong with all of them\. The last one: 401 no such key/);
    const some = model((_, n) => [done('x', n % 5 === 0)]);
    assert.strictEqual((await go('some', { ...settings, complete: some.complete })).ended, null, 'misses in between others do not stop it');

    const stopper = new AbortController();
    const stopped = await go('stopped', { ...settings, signal: stopper.signal, complete: model((_, n) => { if (n === 2) stopper.abort(); return [click(), done('sent')]; }).complete });
    assert.deepStrictEqual([stopped.ended, standing(stopped).slice(0, 3)], ['stopped by the user', ['2 done', '3 not done', '4']]);

    const leak = async ({ messages }) => ({ message: { role: 'assistant', content: null, tool_calls: [call('type', { memo: 'm', ref: '@e1', text: /sess_[0-9a-f]+/.exec(messages[1].content)[0] })] } });
    const taken = await go('taken', { ...settings, complete: leak });
    assert.match(taken.ended, /^Emergency stop/);
    assert.strictEqual(standing(taken)[1], '3');
  });

  await test('"yes to all" goes for the rows after it, for this time only', async () => {
    const { table, go, read } = place('name\nAda\nBob\nCy\n');
    const asked = [];
    const complete = async ({ messages }) => {
      const auto = messages[1].content.includes('auto-approve');
      const calls = messages.length === 2 && !auto ? [call('ask_user', { question: 'Send it?' })] : [click(), done(auto ? 'sent' : `sent on ${messages.at(-2).content}`)];
      return { message: { role: 'assistant', content: null, tool_calls: calls } };
    };
    const settings = { each: table, goal: 'Write to {{name}}', complete, ask: async (question) => { asked.push(question); return asked.length === 2 ? 'Yes to all, thanks' : 'yes'; } };
    const result = await go('mail', settings);
    assert.deepStrictEqual(asked.map(q => q.split('\n')[0]), ['row 2 (Ada): Send it?', 'row 3 (Bob): Send it?']);
    assert.match(asked[0], /Answer "yes to all" to go ahead with the rows after this one/);
    assert.deepStrictEqual(result.rows.map(row => row.summary), ['sent on the user answered: yes', 'sent on the user answered: Yes to all, thanks', 'sent']);
    fs.appendFileSync(table, 'Di\n');
    await go('mail', settings);
    assert.strictEqual(asked.length, 3, 'the next time it asks again');
    assert.ok(!asked[2].includes('yes to all'), 'and does not offer it when no rows come after');
    assert.ok(!read('mail', 'job.json').includes('pprove'));
  });

  await test('a job remembers its goal and settings, and what a later call gives replaces them', async () => {
    const { root, table, go, read, file } = place('name\nAda\nBob\n');
    const opened = [];
    const pkg = require('..');
    const real = pkg.openBrowser;
    pkg.openBrowser = async (opts) => { opened.push([opts.privateWindow, opts.ownTab, path.basename(opts.outputDir).replace(/^.{17}/, '')]); return siteBrowser([]); };
    try {
      const { complete, seen } = model(() => [done()]);
      const first = { each: path.relative(process.cwd(), table), goal: 'Call {{name}}', signedIn: false, maxTurns: 7, limit: 1, autoApprove: true, browser: undefined, complete };
      await go('calls', first);
      assert.deepStrictEqual(JSON.parse(read('calls', 'job.json')), { goal: 'Call {{name}}', each: table, signedIn: false, maxTurns: 7, minutes: 15 });
      await go('calls', { goal: 'Ring {{name}}', signedIn: true, browser: undefined, complete });
      assert.deepStrictEqual(opened, [[true, false, 'row 2'], [false, true, 'row 3']], 'signed in, each row works in a tab of its own');
      assert.strictEqual(seen.length, 2);
      assert.strictEqual(JSON.parse(read('calls', 'job.json')).goal, 'Ring {{name}}');
    } finally { pkg.openBrowser = real; }

    // One at a time, a plain name, and a folder nothing else is using.
    fs.writeFileSync(file('calls', 'running'), String(process.pid));
    await assert.rejects(go('calls'), /this job is running already \(process \d+\)\. If it is not, delete .*running/);
    for (const name of ['', '../calls', 'a/b', '.hidden']) await assert.rejects(go(name, { goal: 'g' }), /needs a plain name/);
    fs.mkdirSync(path.join(root, 'runs', 'a run'));
    fs.writeFileSync(path.join(root, 'runs', 'a run', 'run.log'), '');
    await assert.rejects(go('a run', { goal: 'g' }), /holds something else already/);
  });

  await test('a table someone changed is kept, and the job goes on with its own', async () => {
    const { table, go, read, file } = place('name\nAda\nBob\n');
    const logged = [];
    const { complete } = model(() => [done()]);
    await go('calls', { each: table, goal: 'Call {{name}}', limit: 1, complete });
    assert.strictEqual(fs.statSync(file('calls', 'table.csv')).mode & 0o222, 0, 'read-only, so that a spreadsheet saves a copy');
    fs.chmodSync(file('calls', 'table.csv'), 0o644);
    fs.writeFileSync(file('calls', 'table.csv'), 'my own edits');
    await go('calls', { complete, log: line => logged.push(line) });
    assert.strictEqual(read('calls', 'table, as you changed it.csv'), 'my own edits');
    assert.match(read('calls'), /^name,run status/);
    assert.ok(logged.some(line => line.includes('changed by hand')));
  });

  await test('without a table, the goal is done once', async () => {
    const { go } = place();
    const { complete, seen } = model(() => [click(), done('posted')]);
    const result = await go('standup', { goal: 'Post the standup note', complete });
    assert.deepStrictEqual(result.rows.map(row => [row.status, row.summary]), [['done', 'posted']]);
    await go('standup', { complete });
    assert.strictEqual(seen.length, 1);
  });

  await test('the command: job flags are checked, and how a job stands is told', async () => {
    const { table, go, runsDir, file } = place('name\nAda\nBob\nCy\n');
    const cli = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'runner', 'cli.js'), ...args], { encoding: 'utf8', env: { ...process.env, OPENAI_MODEL: 'm', OPENAI_API_KEY: 'k', OPENAI_BASE_URL: '' }, cwd: runsDir.replace(/runs$/, '') });
    for (const [args, why] of [[['--each', 'list.csv', 'goal'], /--each is for a job/], [['--job', 'x', '--out', 'y', 'goal'], /leave out --out/], [['--job', 'x', '--retry', '5-3'], /--retry must name rows by their numbers/]]) {
      const result = cli(...args);
      assert.deepStrictEqual([result.status, why.test(result.stderr)], [2, true], args.join(' '));
    }
    await go('mail', { each: table, goal: 'Write to {{name}}', limit: 2, complete: model((_, n) => [click(), done('x', n > 1)]).complete });
    const marked = cli('--job', 'mail', '--done', '4', '--runs-dir', runsDir);
    assert.strictEqual(marked.stdout, `${file('mail', 'table.csv')}\n`, 'the table goes to standard output, for the next command');
    assert.match(marked.stderr, /\n2 done, 1 to check\nTo check: 2\. .*--retry runs a row again/);
    assert.strictEqual(marked.status, 1);
    assert.strictEqual(cli('--job', 'mail', '--done', '2', '--runs-dir', runsDir).status, 0);
    assert.match(cli('--help').stderr, /--each <table>[^]*--job <name>[^]*--retry <rows>/);
  });

  finished();
})();
