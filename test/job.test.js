'use strict';

// Unit tests for jobs (runner/job.js), the tables they work on (runner/table.js),
// and the start page's part in them (runner/ui.js). Browser and model are
// stand-ins (stand-ins.js); the runs in between are the real ones.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const { run } = require('../runner');
const { runJob, watchJob, readJob, tally, rowRanges, rowNumbers } = require('../runner/job');
const { createListing } = require('../runner/listing');
const { createLists } = require('../runner/lists');
const { withMore } = require('../runner/files');
const { readTable, tableText, readList, linesIn, withList } = require('../runner/table');
const { test, finished, tmp, siteBrowser, showing, call, done, startPage } = require('./stand-ins');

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
  const told = [];   // the notifications there were
  const given = { runsDir, log: () => {}, browser: siteBrowser([]), complete: async () => { throw new Error('no run was expected'); }, notify: (...words) => told.push(words.join(': ')) };
  const go = (name, opts = {}) => runJob(name, { ...given, ...opts });
  const watch = (name, opts = {}) => watchJob(name, { ...given, ...opts, signal: AbortSignal.any([AbortSignal.timeout(8000), ...(opts.signal ? [opts.signal] : [])]) });
  const file = (job, name) => path.join(runsDir, job, name);
  return { root, table, runsDir, go, watch, told, file, read: (job, name = 'table.csv') => fs.readFileSync(file(job, name), 'utf8') };
}
const standing = (result) => result.rows.map(({ row, status }) => `${row} ${status}`.trim());
// The start page, whose runs have that model. `given` has the options of each.
async function pageWith(complete) {
  const given = [];
  const page = await startPage({ run: (goal, opts) => { given.push(opts); return run(goal, { ...opts, complete, browser: siteBrowser([]) }); } });
  return { ...page, given };
}

(async () => {
  await test('a list is its lines: what was found twice is one record, and what a person typed stays', () => {
    const lists = createLists(tmp());
    const { id, key } = lists.create({ name: 'Contacts', fields: ['Name', 'Email', 'phone', 'email'], rows: [{ values: { Name: 'Sam', Email: 's@a.test' } }] });
    assert.equal(key, 'Email');
    assert.deepEqual(lists.get(id).fields, ['Name', 'Email', 'phone']);
    const did = lists.add(id, [{ values: { name: 'Sam', email: 'S@a.test ', Phone: '1' }, more: { ext: '12' }, page: 'https://a.test/' }, { values: { Name: 'Kim', Email: 'k@a.test' } }, { values: { name: 'Kim', email: 'k@a.test' } }, { values: { nothing: 'x' } }]);
    assert.deepEqual([did.added, did.updated.map(({ n, changed }) => [n, ...changed.map(({ name }) => name)]), did.unchanged, did.empty], [[2], [[1, 'phone', 'ext']], 1, 1]);
    lists.change(id, { what: 'set', n: 1, field: 'Name', text: 'Samuel' });
    lists.add('contacts', [{ values: { Name: 'Sam B', Email: 's@a.test', phone: '2' } }]);
    lists.fill(id, [[1, { Name: 'S.', City: 'Oslo' }]]);
    assert.deepEqual(lists.get(id).records.get(1).values, { Name: 'Samuel', Email: 's@a.test', phone: '2', City: 'Oslo' });
    // What some have beside the fields becomes a field when a person says so.
    lists.change(id, { what: 'promote', more: 'ext' });
    lists.change(id, { what: 'fields', rows: [{ was: 'Email', name: 'Mail' }], drop: ['City'] });
    lists.change(id, { what: 'fields', drop: ['Mail'] });
    lists.change(id, { what: 'restoreField', field: 'Mail' });
    assert.deepEqual([lists.get(id).fields, lists.get(id).key, lists.get(id).records.get(1).more], [['Name', 'Mail', 'phone', 'ext'], 'Mail', {}]);
    assert.throws(() => lists.change(id, { what: 'fields', rows: [{ name: 'PHONE' }] }), /two fields are named PHONE/);
    assert.throws(() => lists.change(id, { what: 'constructor' }), /cannot be done/);
    // A number is not given again, and what was taken out can be had back.
    lists.change(id, { what: 'out', records: [2] });
    assert.equal(lists.add(id, [{ values: { Name: 'New', Mail: 'n@a.test' } }]).added[0], 3);
    lists.change(id, { what: 'back', records: [2] });
    assert.deepEqual([...lists.get(id).records.keys()], [1, 2, 3]);
    assert.equal(lists.exported(id).text, 'Name,Mail,phone,ext\nSamuel,s@a.test,2,12\nKim,k@a.test,,\nNew,n@a.test,,\n');
    // A line that was cut off costs that line and no more.
    const file = path.join(lists.get(id).dir, 'list.jsonl');
    fs.appendFileSync(file, '\n{"put":9,"val');
    lists.add(id, [{ values: { Name: 'Last', Mail: 'l@a.test' } }]);
    assert.equal(lists.get(id).records.size, 4);
    lists.change(id, { what: 'remove' });
    assert.deepEqual([lists.all().length, lists.find('Contacts')], [0, null]);
    lists.change(id, { what: 'restore' });
    assert.equal(lists.find('Contacts').id, id);
    assert.equal(lists.create({ name: 'contacts', fields: ['a'] }).name, 'contacts 2');
  });

  await test('a list\'s fields are changed all at once, and its records keep what they have', () => {
    const lists = createLists(tmp());
    const { id } = lists.create({ name: 'Contacts', fields: ['name', 'email', 'phone'], required: ['email'], rows: [{ values: { name: 'Sam', email: 's@a.test', phone: '1' } }] });
    const now = () => { const { fields, required, key, records } = lists.get(id); return [fields, required, key, records.get(1).values]; };
    const fields = (rows, drop) => lists.change(id, { what: 'fields', rows, drop });
    assert.deepEqual(now().slice(0, 3), [['name', 'email', 'phone'], ['email'], 'email']);
    // Two of them change names with each other, one is new, and what is not spoken of stays.
    fields([{ was: 'name', name: 'email', required: false }, { was: 'email', name: 'name', required: true }, { was: null, name: ' City ', required: true }]);
    assert.deepEqual(now(), [['email', 'name', 'phone', 'City'], ['name', 'City'], 'name', { email: 'Sam', name: 's@a.test', phone: '1' }]);
    fields([{ was: 'name', name: 'Name', required: false }, { was: 'City', name: 'City', required: true }], ['phone']);
    assert.deepEqual(now(), [['email', 'Name', 'City'], ['City'], 'Name', { email: 'Sam', Name: 's@a.test' }]);
    lists.change(id, { what: 'restoreField', field: 'phone' });
    fields([], ['City']);
    lists.change(id, { what: 'restoreField', field: 'City' });
    assert.deepEqual(now(), [['email', 'Name', 'phone', 'City'], ['City'], 'Name', { email: 'Sam', Name: 's@a.test', phone: '1' }], 'one that comes back is required again');
    for (const [rows, drop, why] of [[[{ was: 'email', name: ' ' }], [], /give each field a name/], [[{ name: 'x' }, { name: 'X' }], [], /two fields are named x/], [[], ['email', 'Name', 'phone', 'City'], /a list needs a field/]]) assert.throws(() => fields(rows, drop), why);
    const { size } = fs.statSync(path.join(lists.get(id).dir, 'list.jsonl'));
    fields(['email', 'Name', 'phone', 'City'].map(name => ({ was: name, name, required: name === 'City' })));
    assert.equal(fs.statSync(path.join(lists.get(id).dir, 'list.jsonl')).size, size, 'and nothing is written when nothing is new');
  });

  await test('a field answers to the names that it had, until another field has one of them', () => {
    const lists = createLists(tmp());
    const { id } = lists.create({ name: 'Goods', fields: ['Product', 'Price'], rows: [{ values: { Product: 'Kettle', Price: '$80' } }] });
    const name = (...rows) => lists.change(id, { what: 'fields', rows: rows.map(([was, name]) => ({ was, name })) });
    const now = () => { const { fields, records } = lists.get(id); return [fields.join(), ...[...records.values()].map(({ values }) => fields.map(field => values[field] ?? '').join())]; };
    // Found, or filled in, by someone who was told of it by its first name, and that after it got a third one.
    name(['Price', 'Cost']);
    name(['Cost', 'Costs']);
    lists.add(id, [{ values: { Product: 'Mug', price: '$9' } }]);
    lists.fill(id, [[1, { Price: '$75', cost: '$75' }]]);
    assert.deepEqual(now(), ['Product,Costs', 'Kettle,$75', 'Mug,$9']);
    // Or changed on a page that was open before the others.
    lists.change(id, { what: 'fields', rows: [{ was: 'Cost', name: 'Costs', required: true }] });
    assert.deepEqual([now()[0], lists.get(id).required], ['Product,Costs', ['Costs']]);
    lists.change(id, { what: 'fields', rows: [{ was: 'Costs', name: 'Costs' }] });
    // Where another field has that name now, it is that one that is meant.
    name([undefined, 'Price']);
    lists.fill(id, [[2, { price: 'on request' }]]);
    assert.deepEqual(now(), ['Product,Costs,Price', 'Kettle,$75,', 'Mug,$9,on request']);
    lists.change(id, { what: 'fields', drop: ['Price'] });
    lists.fill(id, [[2, { Price: '$8' }]]);
    assert.deepEqual(now(), ['Product,Costs,Price', 'Kettle,$75,', 'Mug,$9,$8']);
    name(['Product', 'Costs'], ['Costs', 'Product']);
    lists.fill(id, [[2, { product: '$7' }]]);
    assert.deepEqual(now(), ['Costs,Product,Price', 'Kettle,$75,', 'Mug,$7,$8'], 'two that changed names');
  });

  await test('a record that lacks what its list requires stays there, and does not count until it has it', () => {
    const lists = createLists(tmp());
    const { id } = lists.create({ name: 'Contacts', fields: ['name', 'company'], required: ['email', 'in stock'], rows: [
      { values: { name: 'Ada', email: 'ada@b.test', 'in stock': 'not available' } }, { values: { name: 'Bob', email: 'N/A', 'in stock': 'no' } }, { values: { name: 'Cy', email: ' (Not publicly listed on the site). ', 'in stock': 'yes' } },
      { values: { name: 'Di', email: 'none', 'in stock': '5' } }, { values: { name: 'Ed', email: 'ed@none.test' } },
    ] });
    const lacks = () => Object.fromEntries(lists.get(id).lacks);
    assert.deepEqual([lists.get(id).fields, lists.get(id).key], [['name', 'company', 'email', 'in stock'], 'email']);
    assert.deepEqual(lacks(), { 2: ['email'], 3: ['email'], 4: ['email'], 5: ['in stock'] }, 'nor is it a text that there is none; but of what is in stock it is the answer');
    lists.change(id, { what: 'set', n: 4, field: 'email', text: 'none' });
    assert.deepEqual(Object.keys(lacks()), ['2', '3', '5'], 'what a person types is taken at its word');
    // Only the complete ones are taken along, and nothing is lost when a field is not required any more.
    const { text, left } = lists.exported(id);
    assert.deepEqual([text.split('\n').slice(1, -1).map(line => line.split(',')[0]), left], [['Ada', 'Di'], 3]);
    const need = (...names) => lists.change(id, { what: 'fields', rows: ['email', 'in stock'].map(name => ({ was: name, name, required: names.includes(name) })) });
    need('email');
    assert.deepEqual(Object.keys(lacks()), ['2', '3']);
    need();
    assert.deepEqual([lacks(), lists.exported(id).left, lists.get(id).records.size], [{}, 0, 5]);
  });

  await test('an incomplete record is completed by its number or by what it has, and two that only say that there is none stay two', () => {
    const lists = createLists(tmp());
    const { id } = lists.create({ name: 'Contacts', fields: ['name', 'company', 'email'], required: ['email'] });
    const names = () => [...lists.get(id).records.values()].map(({ n, values: { name, email = '' } }) => `${n} ${name} ${email}`);
    const add = (...found) => lists.add(id, found.map(({ n, ...values }) => ({ n, values })));
    // (Without a key to tell them apart they were one and the same.)
    add({ name: 'Ada', email: 'N/A' }, { name: 'Bob', email: 'N/A', company: 'Kaya' }, { name: 'Cy' });
    assert.deepEqual([names(), lists.get(id).lacks.size], [['1 Ada N/A', '2 Bob N/A', '3 Cy '], 3]);
    assert.deepEqual(add({ name: 'Ada' }, { name: 'Cy', company: 'Hart' }), { added: [], updated: [{ n: 3, label: 'Cy', changed: [{ name: 'company', was: '', now: 'Hart' }] }], unchanged: 1, empty: 0, numbers: [1, 3] }, 'the same once more is no other record');
    // With all that it has it is that one, and with another text it is somebody else.
    add({ name: 'Bob', company: 'Kaya', email: 'bob@b.test' }, { name: 'Cy', company: 'Other', email: 'cy@o.test' }, { n: 1, email: 'ada@b.test' });
    assert.deepEqual([names(), [...lists.get(id).lacks.keys()]], [['1 Ada ada@b.test', '2 Bob bob@b.test', '3 Cy ', '4 Cy cy@o.test'], [3]]);
    // One that turns out to be there already is no second one, and leaves what it had.
    lists.add(id, [{ n: 3, values: { email: 'CY@o.test' }, more: {} }]);
    add({ name: 'Di', company: 'Moss' }, { name: 'Di', company: 'Moss', email: 'bob@b.test' });
    assert.deepEqual(names(), ['1 Ada ada@b.test', '2 Di bob@b.test', '4 Cy cy@o.test']);
    assert.equal(lists.get(id).records.get(4).values.company, 'Other');
    // A number beside the key of somebody else is a mistake, and that there is none takes no text away.
    add({ n: 1, name: 'Eve', email: 'eve@b.test' }, { name: 'Ada', company: 'unknown', email: 'ada@b.test' }, { company: 'Lund', email: 'ada@b.test' }, { company: 'N/A', email: 'ada@b.test' });
    assert.deepEqual([names().slice(0, 1), names().at(-1), lists.get(id).records.get(1).values.company], [['1 Ada ada@b.test'], '6 Eve eve@b.test', 'Lund']);
    // What a person has put there stays, also when it is found somewhere else.
    const { n } = lists.change(id, { what: 'addRecord' });
    lists.change(id, { what: 'set', n, field: 'name', text: 'Flo' });
    add({ name: 'Flo', email: 'eve@b.test' });
    assert.ok(names().includes(`${n} Flo `));
    // Somebody who is there with all of it, and is found once more with less, is no second one. With something else they are.
    const again = add({ name: 'Ada' }, { company: 'Lund', name: 'Ada', email: 'not listed' }, { name: 'Gus', email: 'gus@b.test' }, { name: 'Gus' });
    assert.deepEqual([again.added.length, again.updated, again.unchanged], [1, [], 3]);
    assert.equal(add({ name: 'Ada', company: 'Hart' }).added.length, 1);
    lists.change(id, { what: 'fields', rows: [{ was: 'email', name: 'email' }] });
    assert.equal(add({ name: 'Gus' }).added.length, 1, 'where nothing is required, nothing is lacking either');
  });

  await test('a job passes over an incomplete record, unless it is there to fill in what that lacks', async () => {
    const { go, runsDir, read } = place();
    fs.mkdirSync(runsDir, { recursive: true });
    const lists = createLists(runsDir);
    const rows = [['Ada', ''], ['Ada', 'ada@b.test'], ['Bob', 'n/a'], ['Cy', 'cy@b.test']].map(([name, email]) => ({ values: { name, email } }));
    const { id } = lists.create({ name: 'People', fields: ['name'], required: ['email'], rows });
    const { complete, seen } = model(({ name }) => [found({ email: `${name}@found.test` }, { changed: false })]);
    // (The second Ada is not taken for the first, of whom nothing was done.)
    const sent = await go('Write', { each: id, goal: 'Write to {{name}}', complete: model(() => [done()]).complete });
    assert.deepEqual([standing(sent), sent.rows[2].summary], [['1 skipped', '2 done', '3 skipped', '4 done'], 'it is incomplete: email is missing']);
    const lookUp = { each: id, goal: 'Find the email of {{name}}', fill: ['Email'], readOnly: true, complete };
    const looked = await go('Look up', { ...lookUp, browser: showing('Ada@found.test', 'Bob@found.test') });
    assert.deepEqual([looked.ran, seen.map(({ name }) => name), lists.get(id).lacks.size], [[1, 3], ['Ada', 'Bob'], 0]);
    assert.deepEqual([...lists.get(id).records.values()].map(({ values }) => values.email), ['Ada@found.test', 'ada@b.test', 'Bob@found.test', 'cy@b.test']);
    // What was done stays done when something is required afterwards.
    lists.change(id, { what: 'fields', rows: [{ name: 'phone', required: true }] });
    assert.deepEqual(standing(await go('Write', { complete: model(() => [done()]).complete })), ['1 skipped', '2 done', '3 skipped', '4 done']);
    assert.match(read('Write'), /it is incomplete: phone is missing/);
  });

  await test('an email address that a job finds for a record goes into the list only when a page showed it', async () => {
    const { go, runsDir, read } = place();
    fs.mkdirSync(runsDir, { recursive: true });
    const lists = createLists(runsDir);
    const { id } = lists.create({ name: 'People', fields: ['name'], required: ['email'], rows: ['Ada', 'Bob'].map(name => ({ values: { name } })) });
    // (It types what it has worked out into a search, and hands that back, also when it is told.)
    const complete = async ({ messages }) => {
      const [, name] = /^- name: "(.*)"$/m.exec(messages[1].content);
      const email = `${name.toLowerCase()}@hart.test`;
      return { message: { role: 'assistant', content: null, tool_calls: [...(messages.length > 2 ? [] : [call('type', { memo: 'm', ref: '@e1', text: email })]), call('done', { success: true, changed: false, summary: 'Found it.', values: { email } })] } };
    };
    const find = { each: id, goal: 'Find the email of {{name}}', fill: ['email'], readOnly: true, complete, browser: showing('Ada@hart.test') };
    await go('Look up', find);
    assert.deepEqual([...lists.get(id).records.values()].map(({ values, page }) => [values.email, page]), [['ada@hart.test', 'https://shop.test/a'], ['', '']], 'with the page that showed it');
    assert.deepEqual([...lists.get(id).lacks.keys()], [2]);
    assert.match(read('Look up'), /Left out, because no page showed it: bob@hart\.test/);
    // In a table of the user's own it can be one that the run has made for it.
    fs.writeFileSync(path.join(runsDir, 'own.csv'), 'name\nBob\n');
    await go('Sign up', { ...find, each: path.join(runsDir, 'own.csv') });
    assert.match(read('Sign up'), /^Bob,bob@hart\.test,done/m);
  });

  await test('a field for email addresses holds addresses: any other text there is none, and a record goes by the address in it', () => {
    const lists = createLists(tmp());
    const { id, key } = lists.create({ name: 'Studios', fields: ['name', 'Email'], required: ['Email'], rows: [['Ada', 'See the contact form'], ['Bob', 'See the contact form'], ['Cy', 'Cy Hart <cy@hart.test>']].map(([name, Email]) => ({ values: { name, Email } })) });
    const all = () => [...lists.get(id).records.values()].map(({ n, values }) => `${n} ${values.name} ${values.Email}`);
    assert.deepEqual([key, [...lists.get(id).lacks.keys()]], ['Email', [1, 2]]);
    // (Two with the same words there were one, and what one is written as made another of it.)
    lists.add(id, [{ values: { name: 'Dee', Email: 'See the contact form' } }, { values: { name: 'Cyrus', Email: 'CY@hart.test' } }, { values: { name: 'Ada', Email: 'ada@hart.test' } }]);
    lists.add(id, [{ values: { name: 'Cyrus', Email: 'by phone only' } }]);
    assert.deepEqual(all(), ['1 Ada ada@hart.test', '2 Bob See the contact form', '3 Cyrus Cy Hart <cy@hart.test>', '4 Dee See the contact form']);
    assert.deepEqual([...lists.get(id).lacks.keys()], [2, 4]);
    lists.change(id, { what: 'set', n: 2, field: 'Email', text: 'ask Ada' });
    assert.deepEqual([...lists.get(id).lacks.keys()], [4], 'what a person has typed is taken at their word');
  });

  await test('a job goes through a list, and what it finds goes into it; what a person changes there stops nothing', async () => {
    const { go, runsDir } = place();
    const lists = createLists(runsDir);
    fs.mkdirSync(runsDir, { recursive: true });
    const { id } = lists.create({ name: 'Products', fields: ['product'], rows: ['Mug', 'Pan', 'Pot'].map(product => ({ values: { product } })) });
    let price = 10;
    const { complete, seen } = model(() => [found({ price: `$${++price}` })]);
    const prices = { each: 'products', goal: 'Read the price of {{product}}', fill: ['price'], readOnly: true, complete };
    assert.deepEqual(standing(await go('Prices', { ...prices, limit: 2 })), ['1 done', '2 done', '3']);
    assert.deepEqual([...lists.get(id).records.values()].map(({ values }) => values.price), ['$11', '$12', undefined]);
    // What it wrote there itself is no text that was there already: it reads all of it again.
    assert.deepEqual((await go('Prices', { complete, again: true })).ran.sort(), [1, 2, 3]);
    assert.deepEqual([...lists.get(id).records.values()].map(({ values }) => values.price).sort(), ['$13', '$14', '$15']);
    // One that was added is new, one that was taken out is no matter, and one that was put right is read once more.
    lists.change(id, { what: 'set', n: 2, field: 'product', text: 'Big pan' });
    lists.change(id, { what: 'out', records: [1] });
    lists.add(id, [{ values: { product: 'Cup' } }]);
    assert.deepEqual((await go('Prices', { complete })).ran.sort(), [2, 4]);
    assert.ok(seen.some(({ product }) => product === 'Big pan'));
    // A price that a person has typed stays.
    lists.change(id, { what: 'set', n: 4, field: 'price', text: 'ask' });
    await go('Prices', { complete, again: true });
    assert.equal(lists.get(id).records.get(4).values.price, 'ask');
  });

  await test('a saved goal goes on when the fields of its list get other names, and brings no old one back', async () => {
    const { runsDir, go, file, read } = place();
    const lists = createLists(runsDir);
    const { id } = lists.create({ name: 'Goods', fields: ['product', 'price'], rows: [{ values: { product: 'Kettle' } }, { values: { product: 'Mug' } }] });
    const names = (...rows) => lists.change(id, { what: 'fields', rows: rows.map(([was, name]) => ({ was, name })) });
    const inList = () => { const { fields, records } = lists.get(id); return [fields.join(), ...[...records.values()].map(({ values }) => fields.map(field => values[field] ?? '').join())]; };
    let price = 10;
    const reads = model((texts) => [found(Object.fromEntries(['price', 'cost'].map(name => [name, `$${price++}`])))]);
    // One that reads, over and over; one that sends; and one that takes its rows from that.
    await go('watch', { each: 'Goods', goal: 'Read the price of {{product}}', fill: ['price'], readOnly: true, every: '6h', complete: reads.complete });
    const sends = model(() => [click(), done('sent')]);
    await go('tell', { each: 'Goods', goal: 'Tell people about {{product}}, which costs {{price}}', limit: 1, complete: sends.complete });
    await go('thank', { each: 'tell', goal: 'Thank those who were told about {{product}}', limit: 0 });
    names(['product', 'item'], ['price', 'cost']);

    const stands = readJob(path.join(runsDir, 'watch'));
    assert.deepEqual([stands.error, stands.settings.goal, stands.settings.fill, stands.due, standing(stands)], [null, 'Read the price of {{item}}', ['cost'], 0, ['1 done', '2 done']]);
    const again = await go('watch', { again: true, complete: reads.complete });
    assert.deepEqual(again.changes, [{ row: 1, column: 'cost', was: '$10', now: '$15' }, { row: 2, column: 'cost', was: '$12', now: '$17' }], 'what it found is held against what it found before');
    assert.deepEqual(inList(), ['item,cost', 'Kettle,$15', 'Mug,$17']);
    // What was sent stays sent, and is not sent for another goal since.
    const told = await go('tell', { complete: sends.complete });
    assert.deepEqual([told.ran, standing(told), told.rows[0].before], [[2], ['1 done', '2 done'], true], 'it costs something else since');
    assert.deepEqual(sends.seen.at(-1), { item: 'Mug', cost: '$17' });
    assert.equal(JSON.parse(read('tell', 'job.json')).goal, 'Tell people about {{item}}, which costs {{cost}}');
    // The same call as before the names changed is the same goal: that is what a terminal keeps.
    const same = await go('tell', { each: 'Goods', goal: 'Tell people about {{product}}, which costs {{price}}' });
    assert.deepEqual([same.ran, fs.readFileSync(file('tell', 'rows.jsonl'), 'utf8').includes('"goal"')], [[], false]);
    const thanks = model(() => [click(), done('thanked')]);
    assert.deepEqual([standing(await go('thank', { complete: thanks.complete })), thanks.seen[0].item], [['1 done', '2 done'], 'Kettle']);
  });

  await test('nothing is sent twice for a record that was put right in its list', async () => {
    const { go, runsDir } = place();
    fs.mkdirSync(runsDir, { recursive: true });
    const lists = createLists(runsDir);
    const { id } = lists.create({ name: 'People', fields: ['email', 'about'], rows: [{ values: { email: 'a@a.test', about: 'x' } }, { values: { email: 'b@a.test' } }] });
    const { complete } = model(() => [click(), done('sent')]);
    const mail = { each: 'People', goal: 'Write to {{email}} about {{about}}', autoApprove: true, complete, every: '1h' };
    assert.deepEqual(standing(await go('Mail', mail)), ['1 done', '2 skipped']);
    lists.change(id, { what: 'set', n: 1, field: 'email', text: 'aa@a.test' });
    lists.change(id, { what: 'set', n: 2, field: 'about', text: 'y' });
    const { ran, rows } = await go('Mail', { complete, autoApprove: true });
    assert.deepEqual([ran, rows[0].status, rows[0].before], [[2], 'done', true]);
    // Another run's news is something else: on a clock it is for that.
    lists.fill(id, [[1, { about: 'z' }]]);
    assert.deepEqual((await go('Mail', { complete, autoApprove: true })).ran, []);
  });

  await test('a table is read as a spreadsheet wrote it, with the row numbers a spreadsheet shows', () => {
    const file = path.join(tmp(), 't.csv');
    const read = (text) => { fs.writeFileSync(file, text); const { columns, separator, rows } = readTable(file); return [separator, columns, ...rows.map(({ n, values }) => [n, ...Object.values(values)])]; };
    assert.deepStrictEqual(read('\ufeffname; first  line\r\nAda;"two\r\nlines, ""quoted"""\r\n\r\nBob\r\n'), [';', ['name', 'first line'], [2, 'Ada', 'two\r\nlines, "quoted"'], [4, 'Bob', '']]);
    assert.deepStrictEqual(read('a,b,,\n1,2,,\n'), [',', ['a', 'b'], [2, '1', '2']]);
    assert.deepStrictEqual(read('a\tb\n5" pipe\t1,2'), ['\t', ['a', 'b'], [2, '5" pipe', '1,2']]);
    assert.deepStrictEqual(read('a,b\n"Small shops" list,1\n "A, B" and "C",2\n'), [',', ['a', 'b'], [2, '"Small shops" list', '1'], [3, '"A, B" and "C"', '2']], 'a text may begin with some words in quotes');
    // A comma at the end of every line but the first is how some programs write a table.
    assert.deepStrictEqual(read('a,b\n1,2,\n3,4,\n\n5,6,\n'), [',', ['a', 'b'], [2, '1', '2'], [3, '3', '4'], [5, '5', '6']]);
    for (const [text, why] of [
      ['', /t\.csv is empty/], ['a,b\n1,2,3\n', /line 2 has 3 values, and the first line names 2/], ['a,b\n1,"2\n', /line 2 has a quote that is not closed/],
['a,b\n"1\n1",2\n3,"4" 5\n"6,7\n', /line 4 has a quote that is not closed/],
      ['a,,b\n1,2,3\n', /column 2 has no name/], ['a,A\n', /two columns named A/], [Buffer.from([0x61, 0x0a, 0xe9]), /not UTF-8/], ['PK\u0003\u0004', /a spreadsheet, not a CSV/],
    ]) assert.throws(() => read(text), why);
  });

  await test('text with commas and no quotes is put together again when the line comes out right then, and else it is refused', () => {
    const file = path.join(tmp(), 'shops.csv');
    const read = (text) => { fs.writeFileSync(file, text); return readTable(file).rows.map(({ values }) => Object.values(values)); };
    assert.deepStrictEqual(read('name,sells,mail\nAda,mugs, plates, and more,ada@b.test\nBob,"quoted, already",bob@b.test\nCy, plain,cy@b.test\n'),
      [['Ada', 'mugs, plates, and more', 'ada@b.test'], ['Bob', 'quoted, already', 'bob@b.test'], ['Cy', 'plain', 'cy@b.test']]);
    assert.deepStrictEqual(read('name, sells, mail\nAda, "mugs, plates" , ada@b.test\n'), [['Ada', 'mugs, plates', 'ada@b.test']], 'spaces after every comma are no part of the text');
    assert.deepStrictEqual(read('name,sells,note\nAda,mugs, plates,\nBob,x,\n'), [['Ada', 'mugs, plates', ''], ['Bob', 'x', '']], 'also when the last value is empty, and the line could pass for a whole one');
    // A number with a comma in it, if the other lines do not speak against it. (A line without one says nothing.)
    assert.deepStrictEqual(read('name,mail,readers\nAda,ada@b.test,12,500\nBob,bob@b.test,about 1,200,000 a month\nCy,cy@b.test,900\nDi, D.,di@b.test,$1,250\nEve,,3,400\nFay,,\n\n'),
      [['Ada', 'ada@b.test', '12,500'], ['Bob', 'bob@b.test', 'about 1,200,000 a month'], ['Cy', 'cy@b.test', '900'], ['Di, D.', 'di@b.test', '$1,250'], ['Eve', '', '3,400'], ['Fay', '', '']]);
    for (const whole of ['2026-12-03,850', 'a yearly top 10,850', 'https://a.test/p-7,850', '+1 555 010,850']) {
      assert.deepStrictEqual(read(`a,b,c\nx,y,12,500\nz,${whole}\n`)[0], ['x', 'y', '12,500'], `${whole} are no two numbers side by side`);
    }
    assert.deepStrictEqual(read('a,b\nx,10,000\u201350,000\ny,>100,000\nz,none\n'), [['x', '10,000\u201350,000'], ['y', '>100,000'], ['z', 'none']]);
    assert.deepStrictEqual(read('a,day,b\nx,2026-12-03,125,000\ny,,1\n')[0], ['x', '2026-12-03', '125,000'], 'a date goes on with nothing');
    assert.throws(() => read('a;b\nx;about 12;500\ny;maps\n'), /line 2 has 3 values/, 'with semicolons between the values it is no number');
    for (const [text, why] of [
      ['a,b,c\nx,12,500\ny,3,12,500\n', 'two such numbers can stand side by side'], ['a,mail,b,c\nx,x@b.test,3,90\ny,z,y@b.test,12,500\n', 'an address would stand in another column'],
      ['a,b,mail,link\nx,1,x@b.test,https://b.test\ny, z,2,y@b.test,https://b.test,12,500\n', 'and where a space is astray, too'], ['a,b,c,d,mail\nx,maps,12,850,x@b.test\ny,z, w,,17,510\n', 'nor does a number stand under the addresses'],
      ['a,b\nx,12,50\ny,1\n', 'that is no number'], ['a,b\nx,2012,500\ny,1\n', 'nor is that'], ['a,b\nx,12,5000\ny,1\n', 'nor that'], ['a,b\nx,y,\nz,1\n', 'nor does an empty value too many explain itself'],
    ]) assert.throws(() => read(text), /A value with "," in it needs quotes around it/, why);
    for (const [text, why] of [
      ['a,b,c\nx,y,z,w\n', 'nothing says which belong together'], ['a, b, c\nx,y, z,w\n', 'where the first line has spaces after its commas too, that says nothing'],
      ['a,b,c\nx, y, z, w\n', 'too few are left'], ['a,b,c\nw,x, y,z,1\n', 'too many are left'],
    ]) assert.throws(() => read(text), /line 2 has \d values, and the first line names 3 \(a, b, c\)\. A value with "," in it needs quotes around it/, why);
    assert.throws(() => read('name,sells,mail\nAda,"mugs",plates,ada@b.test\nBob,x,bob@b.test\n\nCy,$5,https://c.test,,cy@b.test\n'),
      (err) => {
        assert.ok(err.message.endsWith('Line 2 is: text, text, text, e-mail address. That goes for 2 of 3 lines'), 'it says what the line looks like, and none of what is in it');
        assert.deepStrictEqual([err.good, err.wrong], [1, [{ line: 2, values: 4, text: 'Ada,"mugs",plates,ada@b.test' }, { line: 5, values: 5, text: 'Cy,$5,https://c.test,,cy@b.test' }]], 'to be shown to a person as they stand there, or left out');
        return true;
      });
    const { rows, wrong } = readTable(file, { leaveOut: true });
    assert.deepStrictEqual([rows, wrong.length], [[{ n: 3, values: { name: 'Bob', sells: 'x', mail: 'bob@b.test' } }], 2], 'the others keep their numbers');
    fs.writeFileSync(file, 'name,sells\nAda,mugs, plates\nBob,x\n\nCy,"a, b"\nDi,c, d\n');
    assert.deepStrictEqual(readTable(file).mended, [2, 6]);
  });

  await test('each row gets a line of its own from a list, and nobody gets two', () => {
    const put = (name, text) => ({ name, text });
    const bare = put('gift-codes_2026-12.txt', 'ABCDEFGHJKLM\r\nA1B2C3D4E5F6\r\n\r\nA1B2C3D4E5F6\r\nG7H8J9K1L2M3\r\n');
    const codes = ['ABCDEFGHJKLM', 'A1B2C3D4E5F6', 'G7H8J9K1L2M3'];
    // The ways such lists come: bare, under a heading, in a table, in several files; and links, or texts.
    for (const [files, name, lines] of [
      [[bare], 'gift-codes', codes],
      [[put('shop.csv', 'Voucher code\nQWERTY\nA1B2C3\nD4E5F6\n')], 'Voucher code', ['QWERTY', 'A1B2C3', 'D4E5F6']],
      [[put('keys.csv', 'product,key,state\nKettle,K-1,free\nKettle,K-2,free\n')], 'key', ['K-1', 'K-2']],
      [[put('keys.csv', 'code,link\nK-1,https://a.test/1\nK-2,https://a.test/2\n')], 'code', ['K-1', 'K-2']],
      [[put('keys.csv', 'QWERTY,https://a.test/1\nK-2,https://a.test/2\nK-3,https://a.test/3\n')], 'keys', ['QWERTY', 'K-2', 'K-3']],
      [[bare, put('more.txt', 'Z9Z9Z9Z9Z9Z9')], 'gift-codes', [...codes, 'Z9Z9Z9Z9Z9Z9']],
      [[put('links.txt', 'link\nhttps://a.test/x\nhttps://a.test/y')], 'link', ['https://a.test/x', 'https://a.test/y']],
      [[put('2026.txt', 'red, and blue\ngreen\nor, so, on')], 'own text', ['red, and blue', 'green', 'or, so, on']],
      [[put('towns.txt', 'Oslo, Norway\nLyon, France\n')], 'towns', ['Oslo, Norway', 'Lyon, France']],
      [[put('shop.csv', ['product,code', ...Array.from({ length: 20 }, (_, i) => `Kettle,K-${i || 19}`)].join('\n'))], 'code', Array.from({ length: 19 }, (_, i) => `K-${i || 19}`)],
      // What stands over them is handed out to nobody, whatever it is: as long as they are, with a number in it, or in two lines.
      [[put('', 'Voucher code\nABCDEFGHJKLM\nA1B2C3D4E5F6\nG7H8J9K1L2M3')], 'Voucher code', codes], [[put('', 'Codes\nQWERT\nASDFG\nYXCVB')], 'Codes', ['QWERT', 'ASDFG', 'YXCVB']],
      [[bare, put('more.txt', 'Batch 2\nZ9Z9Z9Z9Z9Z9\nY8Y8Y8Y8Y8Y8')], 'gift-codes', [...codes, 'Z9Z9Z9Z9Z9Z9', 'Y8Y8Y8Y8Y8Y8']], [[put('', 'For the spring\nCode\nK-1\nK-2')], 'Code', ['K-1', 'K-2']],
      [[put('', 'Hello\n\u041f\u0440\u0438\u0432\u0435\u0442\n\u3053\u3093\u306b\u3061\u306f')], 'code', ['Hello', '\u041f\u0440\u0438\u0432\u0435\u0442', '\u3053\u3093\u306b\u3061\u306f']],
      // As they are copied from somewhere: a comma after each, numbered, one of them twice, on one line, with a mark at the start.
      [[put('', 'K-1,\nK-2,\nK-3')], 'code', ['K-1', 'K-2', 'K-3']], [[put('', '#\tCode\n1\tK-1\n2\tK-2\n3\tK-3')], 'Code', ['K-1', 'K-2', 'K-3']],
      [[put('', 'K-1, K-2,K-3')], 'code', ['K-1', 'K-2', 'K-3']], [[put('', '\ufeffK-1\nK-2')], 'code', ['K-1', 'K-2']],
      // Pasted, it has no file's name either. A quote in it is one like any other letter.
      [[put('', 'A1B2C3\n5" D4E5F6\n"G7'), put('x.txt', 'H8')], 'x', ['A1B2C3', '5" D4E5F6', '"G7', 'H8']],
      [[put('', 'https://a.test/x')], 'own link', ['https://a.test/x']], [[put('', 'A1B2C3')], 'code', ['A1B2C3']], [[put('', '\n\n')], 'code', []], [[], 'code', []],
    ]) assert.deepStrictEqual(readList(files), { name, lines });

    const people = [[2, 'Ada', 'ada@b.test'], [3, 'Ada L.', 'ADA@b.test'], [5, 'Bob', 'bob@b.test'], [6, 'Cy', 'cy@b.test']];
    const table = { columns: ['name', 'mail'], separator: ',', rows: people.map(([n, name, mail]) => ({ n, values: { name, mail } })) };
    const seen = ({ columns, rows, got, short, twice }) => [columns, rows.map(({ n, values }) => [n, values.name, values.code]), got, short, twice];
    const first = withList(table, { name: 'code', lines: ['x1', 'x2'] });
    assert.deepStrictEqual(seen(first), [['name', 'mail', 'code'], [[2, 'Ada', 'x1'], [3, 'Ada L.', ''], [5, 'Bob', 'x2'], [6, 'Cy', '']], ['x1', 'x2'], 1, 1], 'the same name and address is the same person, and a list may run out');
    // A list that ran out is gone on with, and no line is given out twice.
    assert.deepStrictEqual(seen(withList(first, { name: 'Code', lines: ['x2', 'x3'] })), [['name', 'mail', 'code'], [[2, 'Ada', 'x1'], [3, 'Ada L.', ''], [5, 'Bob', 'x2'], [6, 'Cy', 'x3']], ['x3'], 0, 1]);
    const tableOf = (columns, ...all) => ({ columns, separator: ',', rows: all.map((cells, i) => ({ n: i + 2, values: Object.fromEntries(columns.map((column, c) => [column, cells[c]])) })) });
    const codesOf = (table, lines, given) => withList(table, { name: 'code', lines }, given).rows.map(({ values }) => values.code);
    assert.deepStrictEqual(codesOf(tableOf(['shop name', 'name', 'mail'], ['A', 'Ada', 'tips@a.test'], ['A', 'Bob', 'tips@a.test'], ['B', 'ada  L.', 'TIPS@a.test']), ['x1', 'x2', 'x3']), ['x1', 'x2', ''], 'several people may share an address');
    assert.deepStrictEqual(codesOf(tableOf(['name', 'code'], ['Ada', 'x1'], ['Ada', ''], ['Bob', '']), ['x1', 'x2']), ['x1', '', 'x2'], 'without an address it goes by all the texts');
    // Of two who are said to have the same line, the last one has it; and what stands in the table counts most.
    const both = [['ada a@b.test', 'x1'], ['bob b@b.test', 'x1'], ['cy c@b.test', 'x2']];
    assert.deepStrictEqual(codesOf(tableOf(['name', 'mail', 'code'], ['Ada', 'a@b.test', ''], ['Bob', 'b@b.test', ''], ['Cy', 'c@b.test', ''], ['Di', 'd@b.test', 'x2']), ['x1', 'x2', 'x3', 'x4'], both), ['x3', 'x1', 'x4', 'x2']);
    // The same list for another table: who has a line keeps it, and nobody else gets it.
    const lines = ['x1', 'x2', 'x3', 'x4'];
    const given = linesIn(first, 'code', new Set(lines));
    assert.deepStrictEqual(given, [['ada ada@b.test', 'x1'], ['bob bob@b.test', 'x2']]);
    const other = { ...table, rows: [[2, 'Di', 'di@b.test'], [3, 'Bob', 'bob@b.test'], [4, 'Eve', '']].map(([n, name, mail]) => ({ n, values: { name, mail } })) };
    // (Bob got two, in two tables. Neither is for anybody else.)
    assert.deepStrictEqual(seen(withList(other, { name: 'code', lines }, [...given, ['bob bob@b.test', 'x3']])), [['name', 'mail', 'code'], [[2, 'Di', 'x4'], [3, 'Bob', 'x3'], [4, 'Eve', '']], ['x4', 'x3'], 1, 0]);
  });

  await test('a table that gets more columns is named by them, and only what it was called before is shortened', () => {
    for (const [name, columns, wanted] of [
      ['Products', ['price'], 'Products with price'], ['Products with price', ['text', 'in stock'], 'Products with price and text and in stock'], ['Products with price', ['a/b: c'], 'Products with price and a b c'],
      ['Shops with dogs with price and title and description and colour and size', ['sent', 'at'], 'Shops with sent and at'],
      ['Describe the kettles that are under a hundred dollars now', ['sent'], 'Describe the kettles that are under a hundred with sent'], ['R\u0065\u0301sume\u0301s', ['x'], 'R\u00e9sum\u00e9s with x'], ['\u{1f4c7}', ['x'], 'Table with x'], ['Products', ['\u20ac'], 'Products with more'],
    ]) assert.strictEqual(withMore(name, columns), wanted);
  });

  await test('what is written to a table is read back the same, and a spreadsheet runs none of it as a formula', () => {
    const file = path.join(tmp(), 't.csv');
    const texts = ['=1+1', '@SUM(A1)', '-2+cmd(1)', '+1 (555) 010', '@name', '-5%', 'x"y', 'a,b;c\td', 'two\nlines', ' lead', 'é', '', "'quoted'"];
    for (const separator of [',', ';', '\t']) {
      const names = ['Name, first', 'Weight, kg', 'a;b;c'];   // the first line has to say which it is
      fs.writeFileSync(file, tableText(names, [{ [names[0]]: 'x' }], separator));
      assert.deepStrictEqual((({ columns, rows }) => [columns, rows[0].values[names[0]]])(readTable(file)), [names, 'x']);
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
    const lines = [];
    const result = await go('prices', { each: table, goal: 'Read the price of {{product}}', fill: ['price', 'in stock'], readOnly: true, complete, log: (line) => lines.push(line) });
    assert.deepStrictEqual(seen, [{ Product: 'Kettle, red', maker: 'Acme' }, { Product: 'Lamp', maker: '' }], 'each run knows its own row, also what the goal does not name of it');
    assert.deepStrictEqual(lines.filter(line => line.startsWith('===')), ['=== row 2 (Kettle, red): done · price: $39, in stock: yes', '=== row 4 (Lamp): done · price: (empty), in stock: yes']);
    const [kettle, lamp] = result.rows.map(row => row.folder);
    assert.strictEqual(read('prices'), 'Product,maker,price,in stock,run status,run summary,run folder\n' +
      `"Kettle, red",Acme,$39,yes,done,"read Kettle, red",${kettle}\n,,,,,,\nLamp,,,yes,done,read Lamp,${lamp}\n`);
    assert.deepStrictEqual([result.ended, standing(result)], [null, ['2 done', '4 done']], 'the empty line keeps its place, so row 4 is row 4 in both tables');
    assert.match(kettle, /^runs\/\d{4}-\d\d-\d\d \d\d\.\d\d row 2$/);
    assert.ok(fs.existsSync(path.join(file('prices', lamp), 'run.log')));
  });

  await test('a text that is in the table already is not written over by what a run finds', async () => {
    const { table, go, read } = place('name,price,stock\nMug,$5,\n');
    await go('fill', { each: table, goal: 'Find {{name}}', fill: ['price', 'stock'], readOnly: true, complete: model(() => [found({ price: '$9', stock: 'yes' })]).complete });
    assert.match(read('fill'), /\nMug,\$5,yes,done,/);
  });

  await test('what was sent for a row is not sent again when the job before does the row anew', async () => {
    const { table, runsDir, go, read } = place('name,mail\nAda,ada@b.test\nBob,bob@b.test\n');
    let n = 0;
    const write = model(() => [found({ text: `text ${++n}` })]);
    await go('texts', { each: table, goal: 'Write to {{name}}', fill: ['text'], complete: write.complete });
    // (A model that forgets to say that it changed something has done so all the same: it took a step that can.)
    const send = model(({ text }) => [click(), call('done', { success: true, summary: 'sent', ...(text === 'text 1' && { changed: true, proof: '' }) })]);
    const sending = { each: 'texts', goal: 'Send {{text}} to {{mail}}', complete: send.complete };
    await go('mails', sending);
    await go('texts', { goal: 'Write to {{name}} in short', retry: [2, 3], complete: write.complete });
    const after = await go('mails', sending);
    assert.deepStrictEqual([standing(after), after.ran, after.rows.map(({ before }) => before), send.seen.map(({ mail }) => mail)], [['2 done', '3 done'], [], [true, true], ['ada@b.test', 'bob@b.test']]);
    assert.match(read('mails'), /^Ada,ada@b\.test,text 1,done,/m, 'its table has what was sent, and not what is there by now');
    // Nor is it when the rows are moved, and every text is a new one.
    fs.writeFileSync(table, 'name,mail\nZoe,zoe@b.test\nAda,ada@b.test\nBob,bob@b.test\n');
    await go('texts', { again: true, complete: write.complete });
    await assert.rejects(go('mails', sending), /row 2 is not what it was.* they have moved/);
    fs.writeFileSync(table, 'name,mail\nAda,ada@b.test\nBob,bob@b.test\n');
    await go('texts', { again: true, complete: write.complete });
    // Taken off the clock it is the same; on the clock it keeps up with the job before.
    assert.deepStrictEqual((await go('mails', { every: 0, limit: 0 }), readJob(path.join(runsDir, 'mails')).due), 0);
    assert.deepStrictEqual((await go('mails', { every: '1h', limit: 0 }), readJob(path.join(runsDir, 'mails')).due), 2);
    // Where no step was taken that can change something, it is no harm.
    const translate = model(({ text }) => [found({ short: text.toUpperCase() })]);
    const next = { each: 'texts', goal: 'Shorten {{text}}', fill: ['short'], complete: translate.complete };
    await go('short', next);
    await go('texts', { retry: [3], complete: write.complete });
    assert.deepStrictEqual([(await go('short', next)).ran, translate.seen.at(-1)], [[3], { name: 'Bob', mail: 'bob@b.test', text: `text ${n}` }]);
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
    assert.ok(read('update').startsWith('product,price,run status,run proof,run summary,run folder\n'), "the first job's own columns are not handed on");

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
    await assert.rejects(go('more', { each: 'nothing', goal: 'g' }), /there is no list, table or job named nothing/);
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
    // One for the pass. Bob's first run changed nothing, so it has one line; the five that did have two each.
    assert.strictEqual(read('mail', 'rows.jsonl').trim().split('\n').length, 12, 'a line when a run began to change something, and one when it ended');
    await assert.rejects(go('mail', { retry: [9] }), /there is no row 9/);
  });

  await test('a person can say that rows are done, and that runs nothing', async () => {
    const { table, go, read } = place('name\nAda\nBob\nCy\n');
    await go('mail', { each: table, goal: 'Write to {{name}}', limit: 1, complete: model(() => [click(), done('it hung', false)]).complete });
    assert.deepStrictEqual(standing(await go('mail', { done: [2, 3] })), ['2 done', '3 done', '4']);
    assert.match(read('mail'), /^Ada,done,,found done by the user,runs\/.* row 2\nBob,done,,found done by the user,\nCy,,,,\n$/m);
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
    const { table, runsDir, go, read } = place('id,name\n1,Ada\n2,Bob\n');
    const settings = { each: table, goal: 'Write to {{name}}' };
    await go('mail', { ...settings, complete: model(({ name }) => [click(), done('x', name === 'Ada')]).complete });
    fs.writeFileSync(table, 'id,name\n9,Ada\n2,Bob\n');
    assert.deepStrictEqual(standing(await go('mail')), ['2 done', '3 check'], 'a column that the goal does not name may change');

    // A row was put in at the top: every number now stands for another row, and none of them can be settled.
    fs.writeFileSync(table, 'id,name\n0,Zoe\n1,Ada\n2,Bob\n');
    await assert.rejects(go('mail'), /^Error: row 2 is not what it was when it was run: name was "Ada" and is "Zoe"\. What was done goes by the numbers of the rows, and they have moved/);
    const how = () => (({ error, others, moved }) => [/^row \d/.exec(error)?.[0], others, moved])(readJob(path.join(runsDir, 'mail')));
    assert.deepStrictEqual(how(), ['row 2', null, true]);
    // Two that were put right can be: left as they are done, or run again as they are now.
    fs.writeFileSync(table, 'id,name\n1,Adah\n2,Rob\n');
    await assert.rejects(go('mail'), /row 2 is not what it was.*Leave it as done, or run it again as it is now/);
    assert.deepStrictEqual(how(), ['row 2', '2-3', false]);
    const again = model(() => [click(), done('sent')]);
    assert.deepStrictEqual(standing(await go('mail', { done: [2], retry: [3], complete: again.complete })), ['2 done', '3 done']);
    assert.deepStrictEqual([again.seen, how(), read('mail').split('\n').slice(1, 3).map(line => line.split(',').slice(0, 5).join())], [[{ id: '2', name: 'Rob' }], [undefined, null, false], ['1,Adah,done,,x', '2,Rob,done,,sent']], 'what came of the one that was left stays');

    // Where no step was taken that can change something, one that was put right is run again. But what is there is not done
    // anew for rows that were moved.
    fs.writeFileSync(table, 'id,name\n1,Ada\n2,Bob\n3,Cy\n');
    const writer = model(({ name }) => [found({ text: `for ${name}` })]);
    const writing = { each: table, goal: 'Write to {{name}}', fill: ['text'], complete: writer.complete };
    await go('texts', writing);
    fs.writeFileSync(table, 'id,name\n1,Ada\n2,Rob\n3,Cy\n');
    await assert.rejects(go('texts', writing), /row 3 is not what it was.*Leave it as done, or run it again as it is now/, 'what was written may have been read and found good');
    assert.deepStrictEqual([(await go('texts', { ...writing, retry: [3] })).ran, writer.seen.length], [[3], 4]);
    fs.writeFileSync(table, 'id,name\n0,Zoe\n1,Ada\n2,Rob\n3,Cy\n');
    await assert.rejects(go('texts', writing), /they have moved: put them back as they were, and add new ones at the end/);
    assert.match(read('texts'), /\n1,Ada,for Ada,done,/);
    assert.strictEqual((await go('texts', { ...writing, again: true })).ran.length, 4, 'a new pass is for a person to begin');

    // Reading a changed row again is no harm, so that is what happens.
    fs.writeFileSync(table, 'id,name\n1,Ada\n2,Rob\n');
    const reader = model(({ name }) => [found({ age: `${name}'s` })]);
    const reading = { each: table, goal: 'Find the age of {{name}}', fill: ['age'], readOnly: true, complete: reader.complete };
    await go('ages', reading);
    fs.writeFileSync(table, 'id,name\n1,Eve\n2,Rob\n');
    await go('ages', { ...reading, retry: [2] });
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

  await test('a run is told all of its row but for what it fills in, and a row goes by what the goal names of it', async () => {
    const { table, go, read } = place('name,mail,about,line\nAda,ada@b.test,maps,\nA. Lovelace,ada@b.test,engines,\nBob,bob@b.test,,\nBob,bob@b.test,,\n');
    const writer = model(({ name }) => [click(), call('done', { success: true, summary: 'sent', changed: true, proof: '', values: { line: `Hi ${name}` } })]);
    const mail = { each: table, goal: 'Write to {{mail}}', fill: ['line'], complete: writer.complete };
    // Nobody is written to twice, whatever else the table says of them; and what is no plain copy can be told from one that is.
    const once = await go('mails', mail);
    assert.deepStrictEqual(once.rows.map(row => row.summary), ['sent', 'the same mail as row 2', 'sent', 'the same as row 4']);
    assert.deepStrictEqual(writer.seen, [{ name: 'Ada', mail: 'ada@b.test', about: 'maps' }, { name: 'Bob', mail: 'bob@b.test', about: '' }]);
    // A person can say that it is somebody else, and what the goal does not name can change without a row being another.
    fs.writeFileSync(table, 'name,mail,about,line\nAda,ada@b.test,looms,\nA. Lovelace,ada@b.test,engines,\nBob,bob@b.test,,\nBob,bob@b.test,,\n');
    assert.deepStrictEqual([(await go('mails', { retry: [3], complete: writer.complete })).ran, writer.seen.at(-1).name], [[3], 'A. Lovelace']);
    assert.match(read('mails'), /^A\. Lovelace,ada@b\.test,engines,Hi A\. Lovelace,done,/m);
    // Without a column in the goal it is the same, and two rows are one only when all of their texts are.
    const all = await go('all', { ...mail, goal: 'Write to them' });
    assert.deepStrictEqual([all.ran, all.rows[3].summary, Object.keys(writer.seen.at(-1))], [[2, 3, 4], 'the same as row 4', ['name', 'mail', 'about']]);
  });

  await test('a goal that names no column is given the whole row; one that names a wrong column, or nothing but columns, is refused', async () => {
    const { table, go, file } = place('name,phone\nAda,\n');
    const { complete, seen } = model(() => [click(), done('filled in')]);
    await go('form', { each: table, goal: 'Fill in the form', complete });
    assert.deepStrictEqual(seen, [{ name: 'Ada', phone: '' }]);
    for (const goal of ['{{name}}', '{{name}}{{phone}}', ' {{ Name }}, {{phone}}! ']) await assert.rejects(go('other', { each: table, goal }), /the goal only names columns\. Say what to do with them, such as: Look up \{\{name\}\}$/);
    await assert.rejects(go('other', { each: table, goal: 'Call {{mobile}}' }), /the goal names \{\{mobile\}\}, and the table has no such column: it has name, phone/);
    await assert.rejects(go('other', { each: table, goal: 'Look up {{phone}}', fill: ['Phone'] }), /phone cannot be both given to the run and filled in by it/);
    await assert.rejects(go('other', { goal: 'Call {{phone}}' }), /there is no table/);
    await assert.rejects(go('other', { each: table }), /the job other needs a goal/);
    await assert.rejects(go('other', { goal: 'Check in', every: 'soon' }), /every must be a time such as 30m, 6h or 1d/);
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
      assert.deepStrictEqual(JSON.parse(read('calls', 'job.json')), { goal: 'Call {{name}}', each: table, signedIn: false, maxTurns: 7 }, 'what was said, and no more');
      await go('calls', { goal: 'Ring {{name}}', signedIn: true, browser: undefined, complete });
      assert.deepStrictEqual(opened, [[true, false, 'row 2'], [false, true, 'row 3']], 'signed in, each row works in a tab of its own');
      assert.strictEqual(seen.length, 2);
      assert.strictEqual(JSON.parse(read('calls', 'job.json')).goal, 'Ring {{name}}');
    } finally { pkg.openBrowser = real; }
    // A setting given as nothing is taken out. (0 of the rows are run: this only sets the job up.)
    await go('calls', { maxTurns: '', signedIn: '', fill: [], proof: 'Called', model: 'a-model', limit: 0 });
    assert.deepStrictEqual(JSON.parse(read('calls', 'job.json')), { goal: 'Ring {{name}}', model: 'a-model', proof: 'Called', each: table });
    await go('calls', { each: '', goal: 'Ring them', proof: '', limit: 0 });
    assert.deepStrictEqual(JSON.parse(read('calls', 'job.json')), { goal: 'Ring them', model: 'a-model' });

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

  await test('a job that only reads reads it all again, and says what has changed', async () => {
    const { table, go, read, told } = place('product\nKettle\nLamp\nChair\n');
    const prices = { Kettle: '$39', Lamp: '1,299', Chair: 'sold out' };
    const reader = model(({ product }) => [prices[product] === null ? done('the site is down', false) : prices[product] === '?' ? call('done', { success: false, summary: 'not sure', values: { price: '$8' } }) : found({ price: prices[product] })]);
    const first = await go('prices', { each: table, goal: 'Read the price of {{product}}', fill: ['price'], readOnly: true, every: '6h', complete: reader.complete });
    assert.deepStrictEqual([standing(first), first.changes, told], [['2 done', '3 done', '4 done'], [], []], 'a first reading is no change');
    assert.strictEqual(read('prices', 'changes.csv'), 'product,changed,was,now,when\n', 'there from the start, so that another job can be set up on it');

    // The program was started anew: it waits for the same moment as before.
    const restarted = await go('prices');
    assert.deepStrictEqual([+restarted.next, restarted.next - Date.now() > 5.9 * 3600000], [+first.next, true]);

    // Written another way is no change. What cannot be read keeps its last text, and is not counted as read.
    Object.assign(prices, { Kettle: '$41', Lamp: '1299.00', Chair: null });
    const second = await go('prices', { again: true, complete: reader.complete });
    assert.deepStrictEqual([standing(second), second.changes, second.next], [['2 done', '3 done', '4 not done'], [{ row: 2, column: 'price', was: '$39', now: '$41' }], null]);
    assert.deepStrictEqual(told, ['prices: row 2 (Kettle): price was $39 and is $41', 'prices: Look at row 4']);
    assert.match(read('prices'), /^Kettle,\$41,done,.*\nLamp,1299\.00,done,.*\nChair,sold out,not done,the site is down,/m);
    assert.match(read('prices', 'changes.csv'), /^product,changed,was,now,when\nKettle,price,\$39,\$41,\d{4}-\d\d-\d\d \d\d:\d\d\n$/);

    // It is held against the last time it was read, also when that was two passes ago, and not against what a run was not sure of.
    prices.Chair = '?';
    assert.deepStrictEqual((await go('prices', { complete: reader.complete })).changes, []);
    assert.match(read('prices'), /^Chair,\$8,not done,not sure,/m);
    prices.Chair = '$80';
    assert.deepStrictEqual((await go('prices', { complete: reader.complete })).changes, [{ row: 4, column: 'price', was: 'sold out', now: '$80' }]);
    assert.strictEqual(read('prices', 'changes.csv').trim().split('\n').length, 3);

    // When a person has a row run again, what is watched counts as ever.
    prices.Chair = '$90';
    assert.deepStrictEqual((await go('prices', { retry: [4], complete: reader.complete })).changes, [{ row: 4, column: 'price', was: '$80', now: '$90' }]);
    prices.Chair = '$80';
    await go('prices', { retry: [4], complete: reader.complete });

    // A person can let a row be for this time: it keeps its text.
    prices.Chair = null;
    await go('prices', { again: true, complete: reader.complete });
    assert.deepStrictEqual(standing(await go('prices', { done: [4] })), ['2 done', '3 done', '4 done']);
    assert.match(read('prices'), /^Chair,\$80,done,found done by the user,/m);
    prices.Chair = '$80';
    await assert.rejects(go('prices', { each: 'prices/changes.csv' }), /cannot take its rows from itself/);

    // A pass that is cut short is carried on with, and the rows it did not get to come first in the next.
    const cut = await go('prices', { again: true, limit: 1, complete: reader.complete });
    assert.deepStrictEqual([standing(cut), read('prices').includes('\nLamp,1299.00,,,\n')], [['2 done', '3', '4'], true]);
    reader.seen.length = 0;
    await go('prices', { again: true, limit: 2, complete: reader.complete });
    await go('prices', { complete: reader.complete });
    assert.deepStrictEqual(reader.seen.map(t => t.product), ['Lamp', 'Chair', 'Kettle']);

    // Another product under the same number is not a change of the first one's price.
    fs.writeFileSync(table, 'product\nTeapot\nLamp\nChair\n');
    Object.assign(prices, { Teapot: '$12' });
    assert.match((await go('prices', { limit: 1, complete: async () => { throw new Error('offline'); } }), read('prices')), /^Teapot,,not done,offline,/m, 'nor is it shown the first one\'s price');
    assert.deepStrictEqual((await go('prices', { complete: reader.complete })).changes, []);
  });

  await test('what was done with the goal as it was before is known apart, and a row that is run again by hand is no news', async () => {
    const { table, runsDir, go, told, file, read } = place('name\nAda\nBob\nCy\n');
    let n = 0;
    const write = { complete: model(() => [found({ text: `text ${++n}` })]).complete };
    const before = ({ rows }) => rows.filter(row => row.before).map(({ row }) => row);
    const job = { each: table, goal: 'Describe {{name}}', fill: ['text'], limit: 2, ...write };
    assert.deepStrictEqual([before(await go('write', job)), before(await go('write', { goal: job.goal, limit: 0 }))], [[], []]);
    const again = await go('write', { goal: 'Describe {{name}} in short', retry: [2], ...write });
    assert.deepStrictEqual([standing(again), before(again), again.changes, told, fs.existsSync(file('write', 'changes.csv'))], [['2 done', '3 done', '4'], [3], [], [], false]);
    assert.deepStrictEqual(before(readJob(path.join(runsDir, 'write'))), [3], 'it is on record');
    assert.deepStrictEqual(before(await go('write', write)), [3], 'the rows after it have the new goal');
    // As is what is asked for besides. What was filled in before stays, beside what is filled in now.
    assert.deepStrictEqual(before(await go('write', { fill: ['words'], limit: 0 })), [2, 3, 4]);
    assert.match(read('write'), /^name,words,text,run status,.*\nAda,,text 3,done,.*\nBob,,text 2,done,/);
    const other = await go('write', { retry: [2, 3, 4], complete: model(({ name }) => [found({ words: `for ${name}` })]).complete });
    assert.deepStrictEqual([before(other), read('write').split('\n')[0]], [[], 'name,words,text,run status,run proof,run summary,run folder']);
    assert.match(read('write'), /^Ada,for Ada,text 3,done,/m);
    assert.deepStrictEqual((await go('write', { fill: ['Text'], limit: 0 }), read('write').split('\n')[0]), 'name,text,words,run status,run proof,run summary,run folder', 'a column keeps the name it has, however it is written');

    // Whether a run of it can have changed something on a site: then it is not to be done again without a thought.
    const acted = ({ rows }) => rows.map(row => row.acted);
    assert.deepStrictEqual(acted(await go('write', { limit: 0 })), [false, false, false]);
    const sent = await go('send', { each: table, goal: 'Send to {{name}}', complete: model(({ name }) => (name === 'Cy' ? [click(), done('no', false)] : [click(), call('done', { success: true, summary: 's', changed: name === 'Ada', proof: '' })])).complete });
    assert.deepStrictEqual([standing(sent), acted(sent)], [['2 done', '3 done', '4 check'], [true, false, true]]);
    assert.deepStrictEqual(acted(await go('send', { done: [4] })), [true, false, true], 'nor is that known of a row that a person found to be done');
  });

  await test('the clock: a job is run again and again until it is stopped, and one that cannot start tries again', async () => {
    const { table, watch, told, read } = place('product\nKettle\n');
    const stopper = new AbortController();
    const passes = [];
    let price = 39;
    const result = await watch('prices', {
      each: table, goal: 'Read the price of {{product}}', fill: ['price'], readOnly: true, every: '0.001m', signal: stopper.signal,
      complete: model(() => [found({ price: `$${price++}` })]).complete,
      onPass: ({ ended, changes, next }) => {
        passes.push([ended, changes.map(change => change.now).join(), next instanceof Date]);
        if (passes.length === 2) fs.renameSync(table, `${table}.away`);
        if (passes.length === 3) fs.renameSync(`${table}.away`, table);
        if (passes.length === 4) stopper.abort();
      },
    });
    const gone = `there is no list, table or job named ${table}`;
    assert.deepStrictEqual(passes, [[null, '', true], [null, '$40', true], [gone, '', true], [null, '$41', true]]);
    assert.deepStrictEqual([result.ended, result.next], ['stopped by the user', null]);
    assert.deepStrictEqual(told, ['prices: row 2 (Kettle): price was $39 and is $40', `prices: It could not start: ${gone}`, 'prices: row 2 (Kettle): price was $40 and is $41']);
    assert.strictEqual(read('prices', 'rows.jsonl').match(/"pass":true/g).length, 3);
    // Taken off the clock, it is a job like any other.
    assert.strictEqual((await watch('prices', { every: '0' })).next, null);
  });

  await test('a job can be set up before it is run: another takes its table, and the clock starts at the first run', async () => {
    const { table, go, file } = place('product\nKettle\n');
    const settings = { each: table, goal: 'Read the price of {{product}}', fill: ['price'], readOnly: true, every: '1h', limit: 0 };
    assert.deepStrictEqual((({ next, ended }) => [next, ended])(await go('prices', settings)), [null, null]);
    assert.deepStrictEqual(standing(await go('tell', { each: 'prices', goal: 'Say that {{product}} is {{price}}', limit: 0 })), ['2 waiting']);
    // It is as if it had been set up half an hour ago.
    const record = file('prices', 'rows.jsonl');
    fs.writeFileSync(record, fs.readFileSync(record, 'utf8').replaceAll(/"at":"[^"]*"/g, `"at":"${new Date(Date.now() - 1800000).toISOString()}"`));
    const { next } = await go('prices', { complete: model(() => [found({ price: '$39' })]).complete });
    assert.ok(next - Date.now() > 3500000, 'an hour from now, and not from then');
  });

  await test('a home folder is written ~, and settings that cannot be read are named', async () => {
    const { go, file } = place();
    fs.writeFileSync(path.join(process.env.HOME, 'list.csv'), 'name\nAda\n');
    assert.deepStrictEqual(standing(await go('mail', { each: '~/list.csv', goal: 'Write to {{name}}', limit: 0 })), ['2']);
    fs.writeFileSync(file('mail', 'job.json'), '{ "goal": ');
    await assert.rejects(go('mail'), /mail\/job\.json cannot be read: /);
  });

  await test('whoever shows a job is given each run of it, and what the user says to one is said to the next', async () => {
    const { table, go } = place('name\nAda\nBob\nCy\n');
    const said = [];
    const runs = [];
    const run = async (goal, { hear, ...options }, row) => {
      said.push(['be brief', 'sign it'][runs.length]);
      runs.push([row, options.values, options.maxTurns, options.minutes, options.apiKey, [...hear(), ...hear()], hear()]);
      return { success: true, summary: 'ok', cost: 0.5 };
    };
    const result = await go('mail', { each: table, goal: 'Write to {{name}}', minutes: 5, apiKey: 'k', hear: () => said.splice(0).filter(Boolean), run });
    assert.deepStrictEqual(runs, [
      [{ label: 'row 2 (Ada)', at: 1, of: 3 }, { name: 'Ada' }, 100, 5, 'k', ['be brief'], []],
      [{ label: 'row 3 (Bob)', at: 2, of: 3 }, { name: 'Bob' }, 100, 5, 'k', ['be brief', 'sign it'], []],
      [{ label: 'row 4 (Cy)', at: 3, of: 3 }, { name: 'Cy' }, 100, 5, 'k', ['be brief', 'sign it'], []],
    ]);
    assert.deepStrictEqual([result.cost, result.rows[0].label, result.settings], [1.5, 'row 2 (Ada)', { goal: 'Write to {{name}}', minutes: 5, each: table }]);
    // The limits for a row are lower than those for a run, which are what a job without a table has.
    let given;
    await go('standup', { goal: 'Post it', run: async (goal, options, row) => { given = [row.label, options.maxTurns, 'minutes' in options]; return { success: true, summary: 'ok', cost: null }; } });
    assert.deepStrictEqual(given, ['standup', undefined, false]);
  });

  await test('how a job stands can be read without running it', async () => {
    const { table, go, runsDir } = place('product\nKettle\nLamp\n\nChair\n');
    const read = (name) => readJob(path.join(runsDir, name));
    let price = 39;
    const settings = { each: table, goal: 'Read the price of {{product}}', fill: ['price'], readOnly: true, complete: model(({ product }) => [product === 'Lamp' ? done('sold out', false) : found({ price: `$${price++}` })]).complete };
    await go('prices', settings);
    await go('prices', { again: true, limit: 1, complete: settings.complete });
    const stands = read('prices');
    assert.deepStrictEqual([stands.error, stands.due, tally(stands)], [null, 2, '1 done, 2 left']);
    assert.deepStrictEqual(stands.rows.map(({ label, status, filled }) => [label, status, filled]), [['row 2 (Kettle)', 'done', { price: '$41' }], ['row 3 (Lamp)', '', {}], ['row 5 (Chair)', '', { price: '$40' }]]);
    assert.deepStrictEqual(stands.changes.map(({ when, ...change }) => [change, /^\d{4}-/.test(when)]), [[{ label: 'row 2 (Kettle)', column: 'price', was: '$39', now: '$41' }, true]]);
    // What is in the way of running it is said, with what is known all the same.
    fs.renameSync(table, `${table}.away`);
    assert.deepStrictEqual((({ error, rows, due, settings }) => [error, rows, due, settings.fill])(read('prices')), [`there is no list, table or job named ${table}`, [], 0, ['price']]);
    assert.strictEqual(tally({ settings: { each: 'empty.csv' }, rows: [] }), 'there is nothing in it yet');
  });

  await test('the runs folder is listed by its files alone: how each job stands, and how each run ended', async () => {
    const { table, runsDir, go } = place('product\nKettle\nMug\n');
    const { list, earlier } = createListing(runsDir);
    assert.deepStrictEqual(list(), { jobs: [], runs: [], files: [], lists: [] }, 'there is no such folder yet');

    // A card follows what it was read from, which for a job on another's rows is that one's table too.
    let price = 20;
    const { complete } = model(() => [found({ price: `${price}` })]);
    const cards = () => list().jobs.map(({ name, stands, form }) => [name, stands, form.each]);
    await go('prices', { goal: 'Find {{product}}', each: table, fill: ['price'], readOnly: true, limit: 1, complete });
    await go('tags', { goal: 'Tag {{product}} with {{price}}', each: 'prices', limit: 0 });
    assert.deepStrictEqual(cards(), [['prices', '1 done, 1 left', table], ['tags', '1 waiting for the table before, 1 left', 'prices']]);
    await go('prices', { complete });
    assert.deepStrictEqual(cards(), [['prices', '2 done', table], ['tags', '2 left', 'prices']]);
    price = 18;
    await go('prices', { again: true, limit: 1, complete });
    await go('prices', { complete });
    assert.deepStrictEqual(list().jobs[0].changes.map(({ label, was, now }) => [label, was, now]), [['row 3 (Mug)', '20', '18'], ['row 2 (Kettle)', '20', '18']], 'the newest first');

    // A row that was added to its table is one more to do; one that failed had its run too.
    fs.appendFileSync(table, 'Pan\n');
    assert.strictEqual(cards()[0][1], '2 done, 1 left');
    await go('prices', { complete: model(() => [done('gone', false)]).complete });
    const entry = (name) => list().jobs.find(job => job.name === name);
    assert.deepStrictEqual((({ tried, ran, worked }) => [tried, ran, worked])(entry('prices')), [3, '2-4', true]);
    // Why rows were skipped is said, also where the job before had skipped them.
    fs.writeFileSync(path.join(runsDir, 'people.csv'), 'name,code\nAda,x1\nBob,\nCy,\nAda,x1\n');
    await go('mails', { goal: 'Send {{code}} to {{name}}', each: path.join(runsDir, 'people.csv'), complete: model(() => [done('sent')]).complete });
    await go('calls', { goal: 'Call {{name}}', each: 'mails', limit: 0 });
    assert.deepStrictEqual(['mails', 'calls'].map(name => [entry(name).stands, entry(name).skipped]), [
      ['1 done, 3 skipped', [{ why: 'code is empty', n: 2, rows: '3-4' }, { why: 'the same as another row', n: 1, rows: '5' }]],
      ['3 skipped, 1 left', [{ why: 'it was skipped in mails', n: 3, rows: '3-5' }]],
    ]);
    // A job that is through does not need the table it came from any more. One that is not does, and says how far it got.
    fs.renameSync(path.join(runsDir, 'people.csv'), path.join(runsDir, 'others.csv'));
    fs.renameSync(table, `${table}.away`);
    const how = (name) => (({ stands, error, gone, due }) => [stands, error, gone, due])(entry(name));
    const [mails, prices] = [how('mails'), how('prices')];
    assert.deepStrictEqual([mails, prices[0], /there is no list, table or job named/.test(prices[1]), prices[2]], [['1 done, 3 skipped', null, true, 0], '2 done, 1 not done', true, false]);
    fs.renameSync(`${table}.away`, table);
    fs.rmSync(path.join(runsDir, 'others.csv'));
    for (const name of ['mails', 'calls']) fs.rmSync(path.join(runsDir, name), { recursive: true });

    // The runs too have the newest first. Of a long log the two ends are read: they say it all.
    const ended = 'outcome: done, goal met · 900 turns · 5 in / 1 out\n';
    const logged = (name, day, lines = 0) => {
      const file = path.join(runsDir, name, 'run.log');
      fs.mkdirSync(path.dirname(file));
      fs.writeFileSync(file, `2026-01-01T00:00:00.000Z\ngoal: ${name}\n${`${'x'.repeat(79)}\n`.repeat(lines)}${ended}`);
      fs.utimesSync(file, new Date(day), new Date(day));
    };
    logged('first', '2026-01-02');
    logged('long', '2026-01-03', 60000);
    logged('.hidden', '2026-01-04');
    for (const name of ['no log', 'begun']) fs.mkdirSync(path.join(runsDir, name));
    assert.deepStrictEqual(list().runs.map(({ name, goal, status, turns }) => [name, goal, status, turns]), [
      ['long', 'long', 'done', 900], ['first', 'first', 'done', 900], ['begun', '', undefined, undefined], ['no log', '', undefined, undefined],
    ]);
    const { log, logCut } = earlier('long');
    assert.deepStrictEqual([Buffer.byteLength(log), logCut, log.endsWith(ended)], [262144, true, true]);
  });

  await test('the files are listed with what there is to say of each, and can be looked into', async () => {
    const { table, runsDir, go } = place('product,why\nKettle,"tea, mostly"\nMug,\n');
    const { list, inside, place: placeOf } = createListing(runsDir);
    const day = (n) => new Date(Date.UTC(2026, 0, n));
    const put = (name, text, n) => { const file = path.join(runsDir, name); fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); fs.utimesSync(file, day(n), day(n)); return file; };
    put('Find kettles/run.log', '2026-01-01T00:00:00.000Z\ngoal: Find kettles\noutcome: done, goal met · 3 turns · 5 in / 1 out\n', 1);
    const kettles = put('Find kettles/kettles.csv', 'name,shop\nStagg,a.test\n\nBonavita,b.test\n', 9);
    put('Find kettles/notes.md', '# Found\n\nTwo kettles, in one shop.\n', 8);
    put('Find kettles/broken.csv', 'a,b\n1,2,3\n', 7);
    for (const name of ['1.jpg', '2.png', '3.jpg', '.hidden.csv']) put(`Find kettles/${name}`, 'x', 6);
    put('mine.tsv', 'a\tb\n1\t2\n', 5);
    await go('prices', { goal: 'Find {{product}}', each: table, fill: ['price'], readOnly: true, every: '6h', limit: 1, complete: model(() => [found({ price: '$20' })]).complete });
    assert.ok(fs.existsSync(path.join(runsDir, 'prices/changes.csv')), 'there is one, with nothing in it: it is not listed yet');
    const all = () => list().files;
    const facts = Object.fromEntries(all().map(({ id, at, size, ...more }) => [id, more]));
    assert.deepStrictEqual(facts, {
      'prices/table.csv': { rows: 2, columns: ['product', 'why', 'price'], job: 'prices' }, [table]: { rows: 2, columns: ['product', 'why'] },
      'Find kettles/kettles.csv': { rows: 2, columns: ['name', 'shop'], run: 'Find kettles' }, 'Find kettles/notes.md': { lines: 2, words: 7, run: 'Find kettles' },
      'Find kettles/broken.csv': { error: facts['Find kettles/broken.csv'].error, wrong: 1, good: 0, run: 'Find kettles' },
      'Find kettles/': { run: 'Find kettles', aside: true, count: 3, first: '1.jpg', types: 'jpg, png' }, 'mine.tsv': { rows: 1, columns: ['a', 'b'] },
    }, 'and nothing of the program\'s own, nor what is hidden');
    assert.match(facts['Find kettles/broken.csv'].error, /^broken\.csv: line 2 has 3 values/);
    assert.deepStrictEqual(all().filter(({ at }) => at < Date.now() - 1e9).map(({ id }) => id), ['Find kettles/kettles.csv', 'Find kettles/notes.md', 'Find kettles/broken.csv', 'mine.tsv'], 'the newest first');

    // What is in one: its rows by the numbers a spreadsheet shows, and of a job's how each went and what it wrote.
    const [stagg, bonavita] = [{ n: 2, cells: ['Stagg', 'a.test'] }, { n: 4, cells: ['Bonavita', 'b.test'] }];
    assert.deepStrictEqual(inside('Find kettles/kettles.csv'), { columns: ['name', 'shop'], mended: [], again: [], empty: [0, 0], count: 2, added: [], rows: [stagg, bonavita] });
    assert.deepStrictEqual([inside('Find kettles/kettles.csv', 1).rows, inside('Find kettles/kettles.csv', 1, [4]).rows], [[stagg], [stagg, bonavita]], 'the first of them, and those that were asked for');
    const { columns, added, rows: [first, second] } = inside('prices/table.csv');
    assert.deepStrictEqual([columns, added, first.cells, first.went.status, second.went.status], [['product', 'why', 'price'], ['price'], ['Kettle', 'tea, mostly', '$20'], 'done', '']);
    assert.match(first.went.folder, /^runs\/.+ row 2$/, 'where its run is');
    assert.deepStrictEqual([inside('Find kettles/notes.md').text, inside('Find kettles/broken.csv').wrong], ['# Found\n\nTwo kettles, in one shop.\n', [{ line: 2, values: 3, text: '1,2,3' }]]);
    for (const id of ['../list.csv', path.join(runsDir, 'mine.tsv'), 'Find kettles/run.log', 'prices/job.json', 'Find kettles/.hidden.csv', '', null]) assert.throws(() => inside(id), /that file is no longer there/, String(id));

    // All of the lines that do not add up are shown, and where a long text is cut, that is seen.
    put('Find kettles/broken.csv', `a,b\n${'1,2,3\n'.repeat(9)}${'x'.repeat(5000)},1\n`, 7);
    assert.strictEqual(inside('Find kettles/broken.csv').wrong.length, 9);
    put('mine.tsv', `a\tb\n${'x'.repeat(5000)}\t2\n`, 5);
    assert.deepStrictEqual([inside('mine.tsv').rows[0].cells[0].length, inside('mine.tsv').rows[0].cells[0].at(-1)], [4001, '…']);

    // It is read again when it has changed, and gone when it is gone.
    fs.appendFileSync(kettles, 'Hario,c.test\n');
    assert.strictEqual(all().find(({ id }) => id === 'Find kettles/kettles.csv').rows, 3);
    fs.writeFileSync(path.join(runsDir, 'prices', 'copy.csv'), 'a\n1\n');
    fs.rmSync(kettles);
    assert.deepStrictEqual([placeOf('prices/copy.csv'), placeOf('Find kettles/kettles.csv')], [path.join(runsDir, 'prices/copy.csv'), null]);

    // A job stays on the list when someone throws its table away, and what is too large is not read.
    fs.rmSync(path.join(runsDir, 'prices/table.csv'), { force: true });
    put('Find kettles/large.csv', `a,b\n${'x,y\n'.repeat(1100000)}`, 4);
    const [gone, large] = ['prices/table.csv', 'Find kettles/large.csv'].map(id => all().find(file => file.id === id));
    assert.deepStrictEqual([gone.at > 0, gone.rows, inside('prices/table.csv'), large.big, large.rows, inside(large.id)], [true, undefined, {}, true, undefined, {}]);
  });

  await test('the clock does nothing twice that changes something: it looks for what is new', async () => {
    const { table, go, watch, told, read } = place('product\nKettle\nLamp\nChair\n');
    const prices = { Kettle: '$39', Lamp: '$20', Chair: '$80' };
    const reading = { each: table, goal: 'Read the price of {{product}}', fill: ['Price'], readOnly: true, again: true, complete: model(({ product }) => [found({ Price: prices[product] })]).complete };
    await go('prices', reading);
    const writer = model(({ product }) => [click(), done('set', product !== 'Lamp')]);
    const setting = { each: 'prices', goal: 'Set {{product}} to {{price}}', every: '1h', complete: writer.complete };
    const first = await go('update', setting);
    assert.deepStrictEqual([standing(first), first.next > Date.now()], [['2 done', '3 check', '4 done'], true]);

    // The job before finds other prices: news for the row that was done. The one to check still waits for a person.
    Object.assign(prices, { Kettle: '$41', Lamp: '$21', Chair: '$80.00' });
    await go('prices', reading);
    writer.seen.length = 0;
    assert.deepStrictEqual(standing(await go('update', { byClock: true, complete: writer.complete })), ['2 done', '3 check', '4 done']);
    assert.deepStrictEqual(writer.seen, [{ product: 'Kettle', Price: '$41' }]);
    // The person says that Lamp was set to $20 after all; so now it is due for $21.
    await go('update', { done: [3] });
    assert.deepStrictEqual(standing(await go('update', { complete: writer.complete })), ['2 done', '3 check', '4 done']);
    assert.deepStrictEqual(writer.seen.at(-1), { product: 'Lamp', Price: '$21' });
    // While the job before is at it again, the rows it has not reached wait.
    await go('prices', { ...reading, limit: 1 });
    assert.deepStrictEqual(standing(await go('update')), ['2 done', '3 check', '4 done']);

    // All of it again is for a person to say.
    writer.seen.length = 0;
    await go('prices', reading);
    await go('update', { again: true, complete: writer.complete });
    assert.deepStrictEqual(writer.seen.map(t => t.product), ['Chair', 'Kettle'], 'whose turn was longest ago comes first');
    // A new table with it, too, but not without.
    fs.writeFileSync(table, 'product\nKettle\nLamp\nStool\n');
    prices.Stool = '$15';
    await go('prices', reading);
    await assert.rejects(go('update'), /row 4 is not what it was when it was run: product was "Chair" and is "Stool"/);
    assert.deepStrictEqual(standing(await go('update', { again: true, complete: writer.complete })), ['2 done', '3 check', '4 done']);

    // A row that was not done is not tried again by the clock, and after five the job is taken off it: someone has to look.
    const many = `name\n${Array.from({ length: 7 }, (_, i) => `n${i}`).join('\n')}\n`;
    fs.writeFileSync(table, many);
    told.length = 0;
    const offline = async () => { throw new Error('offline'); };
    const mail = { each: table, goal: 'Write to {{name}}', every: '0.001m', complete: offline };
    const looks = [];
    assert.strictEqual((await watch('mail', { ...mail, onPass: result => looks.push(standing(result).filter(row => row.includes('not')).length) })).next, null);
    assert.deepStrictEqual(looks, [5]);
    assert.match(told.join(), /^mail: stopped, because 5 rows in a row were not done: .* offline\. Look at row 2-6$/);
    const ages = { each: table, goal: 'Find the age of {{name}}', readOnly: true, every: '1h' };
    assert.ok((await go('ages', { ...ages, complete: offline })).next, 'one that reads can go on by itself');
    // Unless a person stopped it, be it at the very row at which it would have given up.
    const stopper = new AbortController();
    let tries = 0;
    const stopped = await go('years', { ...ages, signal: stopper.signal, complete: async () => { if (++tries === 5) stopper.abort(); throw new Error('offline'); } });
    assert.deepStrictEqual([stopped.ended, stopped.next, tries], ['stopped by the user', null, 5]);
    assert.deepStrictEqual(standing(await go('days', { ...ages, signal: stopper.signal })), ['2', '3', '4', '5', '6', '7', '8'], 'stopped before it began');
    const some = model((_, n) => [done('no address', n % 2 === 0)]);
    assert.deepStrictEqual(standing(await go('mail', { byClock: true, complete: some.complete })).slice(-2), ['7 not done', '8 done']);
    assert.strictEqual(some.seen.length, 2, 'only the rows that had not had a turn');
    assert.ok(!read('mail', 'job.json').includes('byClock'));
  });

  await test('a job on the changes of another acts on each of them once', async () => {
    const { table, go } = place('product,sku\nKettle,K1\n');
    let price = '$39';
    const read = () => go('prices', { each: table, goal: 'Read the price of {{product}}', fill: ['price'], readOnly: true, every: '1h', again: true, complete: model(() => [found({ price })]).complete });
    await read();
    const teller = model(() => [click(), done('told')]);
    const telling = { each: 'prices/changes.csv', goal: 'Tell the team that {{sku}} went from {{was}} to {{now}}', complete: teller.complete };
    // It can be set up before there is any change: the clock's file is there from the start.
    await go('prices', { every: '1h' });
    assert.deepStrictEqual(standing(await go('tell', telling)), []);
    for (price of ['$41', '$39', '$41']) await read();
    assert.deepStrictEqual(standing(await go('tell', { complete: teller.complete })), ['2 done', '3 done', '4 done'], 'the third is not taken for the first');
    assert.deepStrictEqual(teller.seen.map(t => t.now), ['$41', '$39', '$41']);
    const { when, ...first } = teller.seen[0];
    assert.deepStrictEqual(first, { product: 'Kettle', sku: 'K1', changed: 'price', was: '$39', now: '$41' });
  });

  await test('without a table, the goal is done once', async () => {
    const { go, told: once } = place();
    const { complete, seen } = model(() => [click(), done('posted')]);
    const result = await go('standup', { goal: 'Post the standup note', complete });
    assert.deepStrictEqual(once, [], 'whoever starts it is there to see it');
    assert.deepStrictEqual(result.rows.map(row => [row.status, row.summary]), [['done', 'posted']]);
    await go('standup', { complete });
    assert.strictEqual(seen.length, 1);
    // On the clock it is wanted each time; but one that may have been done is left for a person.
    const { watch, told } = place();
    const ends = [done('checked in'), done('no button', false), done('it hung', false)];
    const looks = [];
    const stopper = new AbortController();
    const daily = model((_, n) => (n === 2 ? [ends[1]] : [click(), ends[n - 1]]));
    await watch('daily', { goal: 'Check in', every: '0.001m', signal: stopper.signal, complete: daily.complete, onPass: (result) => { looks.push(result.rows[0].status); if (looks.length === 5) stopper.abort(); } });
    assert.deepStrictEqual([looks, daily.seen.length, told], [['done', 'not done', 'check', 'check', 'check'], 3, ['daily: checked in', 'daily: not done: no button', 'daily: check: it hung']],
      'with nothing written down it says each time what came of it');
  });

  await test('a watch says how long it still waits, and with a table and nothing written down how each time went', async () => {
    const { table, watch, told } = place('name\nAda\nBob\n');
    const stopper = new AbortController();
    const waits = [];
    const reader = model((_, n) => [n === 4 ? done('no such page', false) : done('looked')]);
    await watch('look', {
      each: table, goal: 'Look at {{name}}', readOnly: true, every: '0.02m', signal: stopper.signal, complete: reader.complete,
      onPass: () => { if (told.length === 2) stopper.abort(); }, onWait: (left) => waits.push(left),
    });
    assert.deepStrictEqual(told, ['look: 2 done', 'look: 1 done, 1 not done']);
    assert.ok(waits[0] > 1000 && waits[0] <= 1200 && waits[1] <= 1001, `it looks once a second: ${waits}`);
    assert.strictEqual(waits.at(-1), 0, 'and says when the wait is over');
    const { countDown } = require('../runner/words');
    assert.deepStrictEqual([84000, 59000, 1, 21599000, 90000000].map(countDown), ['1:24', '0:59', '0:01', '5:59:59', '25:00:00']);
  });

  await test('what the page said when a row was done is in the table, and rows that were told something else stand out', async () => {
    const { table, go, read, runsDir } = place('name\nAda\nBob\nCy\nDi\nEve\n');
    const says = { Ada: 'Order 1001 placed for Ada', Bob: 'Order 1002 placed for Bob', Cy: 'Out of stock', Di: '' };
    // Each row begins on a page that says nothing.
    const browser = siteBrowser(Object.values(says).flatMap(words => [{ shows: '' }, { shows: `[@t1] "${words}"` }]));
    const { complete } = model(({ name }) => (name === 'Eve' ? [done('no such person', false)] : [call('navigate', { memo: 'm', url: '/' }), click(), call('done', { success: true, summary: 'ordered', changed: name !== 'Di', proof: says[name] })]));
    const { rows, ran, proof } = await go('orders', { each: table, goal: 'Order one for {{name}}', browser, complete });
    assert.deepStrictEqual([ran, rows.map(row => row.proof)], [[2, 3, 4, 5, 6], [says.Ada, says.Bob, says.Cy, null, null]], 'Di was done without changing anything');
    const shown = ({ words, rows: n, others }) => [words, n, others.map(row => row.label)];
    assert.deepStrictEqual(shown(proof), ['Order 1001 placed for Ada', 2, ['row 4 (Cy)', 'row 5 (Di)']], 'numbers, and what the row is about, make no difference');
    assert.deepStrictEqual(shown(readJob(path.join(runsDir, 'orders')).proof), shown(proof));
    assert.match(read('orders'), /^name,run status,run proof,run summary,run folder\nAda,done,Order 1001 placed for Ada,ordered,runs\//);
    // A row that a person found done says nothing, and neither do rows that all only looked.
    assert.deepStrictEqual(shown((await go('orders', { done: [6] })).proof), shown(proof));
    const looked = await go('looked', { each: table, goal: 'Look at {{name}}', complete: model(() => [click(), call('done', { success: true, summary: 'seen', changed: false, proof: '' })]).complete });
    assert.deepStrictEqual([looked.rows[0].status, looked.proof], ['done', null]);
    // Nor does a name that the page has from the rest of the row; but a word that merely stands in some column is none.
    const people = place('mail,name,list\nada@b.test,Ada,new\nbob@b.test,Bob,old\ncy@b.test,Cy,old\n');
    for (const [name, said] of [['greeted', row => `Thanks, ${row.name}! We wrote to ${row.mail}`], ['plain', () => 'New message sent']]) {
      const browser = siteBrowser(['ada@b.test Ada', 'bob@b.test Bob', 'cy@b.test Cy'].map(text => text.split(' ')).flatMap(([mail, name]) => [{ shows: '' }, { shows: `[@t1] "${said({ mail, name })}"` }]));
      const { complete } = model(row => [call('navigate', { memo: 'm', url: '/' }), click(), call('done', { success: true, summary: 'sent', changed: true, proof: said(row) })]);
      const { proof } = await people.go(name, { each: people.table, goal: 'Write to {{mail}}', browser, complete });
      assert.deepStrictEqual([name, proof.rows, proof.others], [name, 3, []]);
    }
    // The next job takes the table without the column, and one that only reads has none of its own.
    await go('look', { each: 'orders', goal: 'Look at {{name}}', readOnly: true, limit: 0 });
    assert.ok(read('look').startsWith('name,run status,run summary,run folder\n'));
    assert.strictEqual(readJob(path.join(runsDir, 'look')).proof, null);
  });

  await test('on the start page a goal with a table is a job: it shows each row as it goes, and then how the job stands', async () => {
    const { table } = place('product,url\nKettle,k\nMug,m\n');
    // It asks something in each row's run, so that there is time to look.
    const atFirst = [];   // the finish line that the page shows while the model is asked for its first step
    const asks = async ({ messages }) => {
      if (messages.length === 2) atFirst.push((await page.state(() => true)).finishLine);
      return { message: { role: 'assistant', content: null, tool_calls: [messages.length > 2 ? found({ price: `${messages.length}` }) : call('ask_user', { memo: 'm', question: 'Which size?' })] } };
    };
    const page = await pageWith(asks);
    const { api, state } = page;
    try {
      assert.match((await api('POST', '/run', { goal: 'Find {{name}}', each: table })).body.error, /the goal names \{\{name\}\}, and the table has no such column: it has product, url/, 'what is wrong with it is the answer');
      assert.match((await api('POST', '/run', { goal: 'Find it', each: 'nowhere.csv' })).body.error, /there is no list, table or job named nowhere\.csv/);
      assert.match((await api('POST', '/run', { goal: 'Find it', every: 'daily' })).body.error, /--every must be a time such as 30m/);
      assert.deepStrictEqual([(await state()).id, fs.existsSync(page.runsDir) && fs.readdirSync(page.runsDir)], [0, []], 'and nothing is left of it');
      assert.deepStrictEqual((await api('GET', `/table?each=${encodeURIComponent(table)}`)).body, { columns: ['product', 'url'], rows: 2, of: 2, empty: {} });
      assert.match((await api('GET', '/table?each=nowhere.csv')).body.error, /there is no list, table or job named nowhere\.csv/);

      const form = { goal: 'Find {{product}} and its price', each: table, fill: 'price', readOnly: true, signedIn: true, images: false };
      assert.deepStrictEqual((await api('POST', '/run', form)).body, {});
      const first = await state(now => now.question);
      assert.deepStrictEqual([first.question, atFirst], ['row 2 (Kettle): Which size?', ['What the goal asks is done for this one row.']]);
      assert.deepStrictEqual([first.goal, first.options.job, first.options.row], [form.goal, 'list with price', { label: 'row 2 (Kettle)', at: 1, of: 2 }], 'a table that gets more columns is named by them');
      assert.match(first.folder, /^list with price\/runs\/[\d-]+ [\d.]+ row 2$/);
      assert.deepStrictEqual([first.jobs[0].stands, first.runs], ['2 left', []], 'a job and its runs are not among the runs');
      await api('POST', '/tell', { text: 'the small one' });
      await api('POST', '/answer', { text: 'small' });
      const second = await state(now => now.question && now.id !== first.id);
      assert.deepStrictEqual([second.id, second.options.row.label, second.jobs[0].stands], [first.id + 1, 'row 3 (Mug)', '1 done, 1 left']);
      await api('POST', '/answer', { text: 'small' });
      const { result, jobs: [job], id } = await state();
      const { took, dir, cost, ...told } = result;
      assert.deepStrictEqual(told, { job: job.name, folder: job.name, status: 'done', success: true, ran: { rows: 2, done: 2, which: [2, 3] }, tripwire: null, summary: '' });
      assert.deepStrictEqual([dir, job.stands, job.due, job.error, job.check, job.next], [path.join(page.runsDir, job.name), '2 done', 0, null, [], null]);
      const { goal, ...chosen } = form;
      assert.deepStrictEqual(job.form, { model: '', profile: '', maxTurns: '', minutes: '', proof: '', into: '', extras: false, every: '', ...chosen }, 'what to fill in to change it');

      // It is there to go on with, by its name alone. There is nothing left to do: the page stays as it is.
      assert.deepStrictEqual((await api('POST', '/run', { folder: job.name })).body, { idle: 'Nothing is due now: 2 done', id: `${job.name}/table.csv` });
      assert.deepStrictEqual((({ id, result }) => ({ id, result }))(await state()), { id, result });
      for (const maxTurns of ['5', '']) {
        await api('POST', '/run', { ...form, folder: job.name, maxTurns });
        assert.strictEqual(String((await state()).jobs[0].form.maxTurns), maxTurns, 'the form says what the job is from now on');
      }
      await api('POST', '/run', { folder: job.name, again: true });
      assert.strictEqual((await state(now => now.question)).jobs[0].stands, '2 left', 'a new pass');
      await api('POST', '/stop');
      const stopped = await state();
      assert.deepStrictEqual([stopped.result.status, stopped.result.success, stopped.result.summary, stopped.jobs[0].due], ['stopped', false, 'stopped by the user', 2]);

      // Its folder is taken away in the middle of it.
      await api('POST', '/run', { folder: job.name });
      await state(now => now.question);
      fs.renameSync(dir, `${dir} is gone`);
      await api('POST', '/answer', { text: 'small' });
      assert.deepStrictEqual((({ status, summary }) => [status, /ENOENT/.test(summary)])((await state()).result), ['failed', true], 'what went wrong is shown, and the page goes on');
    } finally { page.close(); }
  });

  await test('on the start page a person settles the rows that may have been done, and that runs nothing else', async () => {
    const { table } = place('name\nAda\nBob\nCy\n');
    const { complete, seen } = model(({ name }) => (name === 'Cy' ? [done()] : [click(), done(`${name} did not work`, false)]));
    const page = await pageWith(complete);
    const { api, state, given } = page;
    try {
      await api('POST', '/run', { goal: 'Greet {{name}}', folder: 'greet', each: table, images: true, stepAside: false });
      const { result, jobs: [job] } = await state();
      assert.deepStrictEqual([result.success, job.stands, job.toCheck, job.check.map(({ row, label, summary }) => [row, label, summary])],
        [false, '1 done, 2 to check', 2, [[2, 'row 2 (Ada)', 'Ada did not work'], [3, 'row 3 (Bob)', 'Bob did not work']]]);
      // The run of such a row can be looked at, by its folder. No other folder inside a job can be named.
      const { folder } = job.check[0];
      assert.strictEqual((await api('GET', `/earlier?name=${encodeURIComponent(folder)}`)).body.summary, 'Ada did not work');
      assert.strictEqual((await api('POST', '/open', { folder })).status, 200);
      for (const name of ['greet/runs', 'greet/runs/..', 'greet/../greet', 'greet//x', `x/${folder}`, `${folder}/x`, folder.replace('runs', '.')]) assert.strictEqual((await api('POST', '/open', { folder: name })).status, 400, name);

      for (const rows of ['', ' ', 'all', undefined]) assert.match((await api('POST', '/jobs/done', { name: 'greet', rows })).body.error, /does not name rows/);
      assert.strictEqual((await api('POST', '/jobs/done', { name: 'greet', rows: '9' })).body.error, 'there is no row 9 in the table');
      assert.strictEqual((await api('POST', '/jobs/done', { name: 'greet', rows: '2' })).status, 200);
      assert.deepStrictEqual([(await state()).jobs[0].stands, seen.length], ['2 done, 1 to check', 3], 'nothing was run');
      await api('POST', '/jobs/save', { name: 'greet', goal: 'Greet {{name}}', each: table });
      await api('POST', '/settings', { images: false, stepAside: false });
      await api('POST', '/run', { folder: 'greet', retry: '3' });
      await state();
      assert.deepStrictEqual(seen.map(({ name }) => name), ['Ada', 'Bob', 'Cy', 'Bob']);
      assert.deepStrictEqual([given[3].images, given[3].executor], [false, { pauseOnUserInput: true, stepAsideOnUserInput: false }], 'a job is run as it was set up, and as Settings has it');
    } finally { page.close(); }
  });

  await test('on the start page three rows are tried first, and it says what the page told each', async () => {
    const { table } = place('name\nAda\nBob\nCy\nDi\n');
    const says = ['Saved', 'Saved', 'Saved as a draft', 'Saved'];
    // Each row begins on a page that says nothing.
    const browser = siteBrowser(says.flatMap(words => [{ shows: '' }, { shows: `[@t1] "${words}"` }]));
    const { complete, seen } = model(() => [call('navigate', { memo: 'm', url: '/' }), click(), call('done', { success: true, summary: 'set', changed: true, proof: says[seen.length - 1] })]);
    const page = await startPage({ run: (goal, opts) => run(goal, { ...opts, complete, browser }) });
    const { api, state } = page;
    try {
      await api('POST', '/jobs/save', { name: 'set', goal: 'Set {{name}}', each: table });
      assert.deepStrictEqual((({ jobs: [job] }) => [job.tried, job.due, job.proof, job.harmless])(await state()), [0, 4, null, true]);
      await api('POST', '/run', { folder: 'set', limit: 3 });
      const { result, jobs: [job] } = await state();
      assert.deepStrictEqual([result.success, result.ran, job.stands, job.tried, job.ran, job.first, job.due, job.harmless], [true, { rows: 3, done: 3, which: [2, 3, 4] }, '3 done, 1 left', 3, '2-4', '2-4', 1, false], 'the rows that were left out do not count against it');
      // With another goal the same three are run again, and no others.
      await api('POST', '/run', { folder: 'set', goal: 'Set {{name}} again', each: table, retry: '2,3' });
      assert.deepStrictEqual((({ result, jobs: [again] }) => [result.ran.which, again.stands, again.goal, again.before, again.earlier, seen.slice(-2).map(({ name }) => name)])(await state()), [[2, 3], '3 done, 1 left', 'Set {{name}} again', 1, '4', ['Ada', 'Bob']]);
      // Its page has the rows that were just run, wherever they stand.
      assert.deepStrictEqual((await api('GET', `/file?id=${encodeURIComponent('set/table.csv')}&most=1`)).body.rows.map(({ n }) => n), [2, 3]);
      await api('POST', '/run', { folder: 'set' });
      assert.deepStrictEqual((({ jobs: [all] }) => [all.tried, all.ran, all.first])(await state()), [4, '2-5', '2-4'], 'three are tried again, however many have had their run');
      const { some, ...most } = job.proof;
      assert.deepStrictEqual([most, some.map(({ label, proof }) => [label, proof])], [{ words: 'Saved', rows: 2, others: 1 }, [['row 4 (Cy)', 'Saved as a draft']]]);
      assert.strictEqual((await api('GET', `/earlier?name=${encodeURIComponent(some[0].folder)}`)).body.proof, 'Saved as a draft', 'its run can be looked at');
    } finally { page.close(); }
  });

  await test('a goal is tried on three rows until one was done, and on the same three only when nothing was sent or changed', () => {
    const html = fs.readFileSync(path.join(__dirname, '../runner/ui.html'), 'utf8');
    const [, code] = /(\n {2}const TRY = [^]*?\n {2}function ways\(f\) \{[^]*?\n {2}\})/.exec(html);
    const ways = (goal, form, job) => JSON.parse(JSON.stringify(new Function('$', 'theJob', 'idOf', 'table', `${code} return ways;`)(() => ({ value: goal }), () => job, id => id, { rows: 9 })(form)));
    const form = { each: 't.csv', fill: 'text' };
    const job = { goal: 'Write', form, tried: 3, worked: true, ran: '2-4', first: '2-4', due: 6, harmless: true };
    const [three, others] = [{ text: 'Try 3 first', limit: 3 }, { text: 'Run the others' }];
    assert.deepStrictEqual([ways('Write', form), ways('Write', form, job)], [[three, { text: 'Run all 9' }], [{ text: 'Run the other 6' }]]);
    assert.deepStrictEqual(ways('Write', form, { ...job, worked: false, due: 9 }), [three, { text: 'Run all 9' }], 'what went wrong with all of them is tried again on three');
    assert.deepStrictEqual(ways('Write more', form, job), [{ text: 'Try 3 again', retry: '2-4' }, others]);
    assert.deepStrictEqual(ways('Write more', form, { ...job, tried: 9, ran: '2-10', due: 0 }), [{ text: 'Try 3 again', retry: '2-4' }, { text: 'Do all 9 again', retry: '2-10' }]);
    for (const due of [6, 1, 0]) assert.deepStrictEqual(ways('Write more', form, { ...job, due, harmless: false }), [three, others], 'nothing is done twice: then it is the next three');
    const one = { ...job, form: { each: '', fill: '' }, tried: 1, due: 0 };
    assert.deepStrictEqual([ways('Write', one.form), ways('Write more', one.form, one)], [[{ text: 'Start' }], [{ text: 'Start', again: true }]], 'without a table it is done once more');
  });

  await test('on the start page a list is made, edited, searched and taken along, and what was typed by hand stays', async () => {
    const page = await startPage();
    const { api, state } = page;
    const list = async (id, more = '') => (await api('GET', `/list?id=${encodeURIComponent(id)}${more}`)).body;
    try {
      assert.match((await api('POST', '/lists/new', { name: ' ', fields: 'name' })).body.error, /give the list a name/);
      assert.match((await api('POST', '/lists/new', { name: 'Contacts', fields: ' , ' })).body.error, /say what to know about each/);
      const { id } = (await api('POST', '/lists/new', { name: 'Contacts', fields: ['name', 'email', 'Name'] })).body;
      const change = async (what, how = {}) => (await api('POST', '/lists/change', { id, what, ...how })).body;
      const [{ at, ...about }] = (await state()).lists;
      assert.deepStrictEqual(about, { id, name: 'Contacts', fields: ['name', 'email'], count: 0 });
      createLists(page.runsDir).add(id, [{ values: { name: 'Ada', email: 'ada@b.test' }, more: { ext: '12' }, page: 'https://b.test/' }, { values: { name: 'Bob', email: 'bob@b.test' } }]);
      assert.deepStrictEqual(await list(id), { id, name: 'Contacts', fields: ['name', 'email'], required: [], key: 'email', left: [], count: 2, incomplete: 0, found: 2, lacking: [],
        records: [{ n: 1, values: { name: 'Ada', email: 'ada@b.test' }, more: { ext: '12' }, page: 'https://b.test/' }, { n: 2, values: { name: 'Bob', email: 'bob@b.test' }, more: {}, page: '' }] });
      // It is found by what is beside the fields too, each word by itself, and in any case.
      const found = async (words) => (await list(id, `&find=${encodeURIComponent(words)}`)).records.map(({ n }) => n);
      assert.deepStrictEqual([await found('ADA 12'), await found('b.test'), await found('ada bob'), (await list(id, '&most=1')).records.length], [[1], [1, 2], [], 1]);

      // What is beside the fields becomes one of them; a field that is taken out can be had back, with what was in it.
      await change('promote', { more: 'ext' });
      await change('set', { n: 2, field: 'ext', text: ' 14 ' });
      await change('fields', { drop: ['ext'] });
      assert.deepStrictEqual((await list(id)).fields, ['name', 'email']);
      await change('restoreField', { field: 'ext' });
      await change('fields', { rows: [{ was: 'ext', name: 'extension' }] });
      assert.deepStrictEqual((await list(id)).records.map(({ values, more }) => [values.extension, more]), [['12', {}], ['14', {}]]);
      createLists(page.runsDir).add(id, [{ values: { email: 'bob@b.test', extension: '99', name: 'Bobby' } }]);
      assert.deepStrictEqual((await list(id)).records[1].values, { name: 'Bobby', email: 'bob@b.test', extension: '14' }, 'what a run finds later does not take the place of what was typed');
      const { n } = await change('addRecord');
      await change('set', { n, field: 'name', text: '=Cy, "the" third' });
      await change('out', { records: [1] });
      assert.deepStrictEqual((await list(id)).records.map(({ n }) => n), [2, 3]);
      await change('back', { records: [1] });
      assert.deepStrictEqual((await list(id)).records.map(({ n }) => n), [1, 2, 3]);
      const { name, text } = (await api('GET', `/lists/export?id=${id}`)).body;
      assert.deepStrictEqual([name, text.split('\n').slice(0, 3)], ['Contacts', ['name,email,extension', 'Ada,ada@b.test,12', 'Bobby,bob@b.test,14']]);
      for (const [what, how, why] of [['fields', { rows: [{ name: 'EMAIL' }] }, /two fields are named EMAIL/], ['set', { n: 9, field: 'name', text: 'x' }, /no longer there/], ['set', { n: 1, field: 'shoe', text: 'x' }, /no field named shoe/], ['toString', {}, /cannot be done/]]) assert.match((await change(what, how)).error, why);
      await change('remove');
      assert.deepStrictEqual([(await state()).lists, (await list(id)).error], [[], 'that list is no longer there']);
      await change('restore');
      assert.strictEqual((await list(id)).count, 3, 'and it is there again, as it was');
    } finally { page.close(); }
  });

  await test('on the start page the incomplete records of a list stand apart, and one that is being typed in stays where it is', async () => {
    const page = await startPage();
    const { api, state } = page;
    try {
      const { id } = (await api('POST', '/lists/new', { name: 'Contacts', fields: 'name', required: ['email'] })).body;
      const list = async (more = '') => (await api('GET', `/list?id=${id}${more}`)).body;
      const numbers = async (more) => (await list(more)).records.map(({ n }) => n);
      const change = async (what, how = {}) => (await api('POST', '/lists/change', { id, what, ...how })).body;
      const brought = (await api('POST', '/lists/import', { name: 'people.csv', text: 'name,email\nAda,ada@b.test\nBob,\nCy,n/a\n', into: id })).body;
      assert.deepStrictEqual(brought, { id, added: 3, updated: 0, unchanged: 0, left: 0, incomplete: 2 });
      const [{ at, ...about }] = (await state()).lists;
      assert.deepStrictEqual(about, { id, name: 'Contacts', fields: ['name', 'email'], count: 1, required: ['email'], incomplete: 2 });
      const { required, lacking, count, incomplete, records } = await list('&incomplete=1');
      assert.deepStrictEqual([required, lacking, count, incomplete, records.map(({ n, lacks }) => [n, lacks]), await numbers(), await numbers('&incomplete=1&find=cy'), await numbers('&find=cy')], [['email'], ['email'], 1, 2, [[2, ['email']], [3, ['email']]], [1], [3], []]);
      await change('set', { n: 2, field: 'email', text: 'bob@b.test' });
      assert.deepStrictEqual([await numbers('&incomplete=1'), await numbers('&incomplete=1&also=2,9'), await numbers()], [[3], [2, 3], [1, 2]]);
      // How many there are to do goes by what is filled in, and nobody who is incomplete is given a code.
      const todo = async (fill) => (({ rows, of, empty }) => [rows, of, empty])((await api('GET', `/table?each=${id}&fill=${fill}`)).body);
      assert.deepStrictEqual([await todo(''), await todo('EMAIL'), await todo('phone'), await todo('email, phone')], [[2, 3, { email: 1 }], [1, 3, { email: 1 }], [2, 3, { email: 1 }], [3, 3, { email: 1 }]]);
      const given = (await api('POST', '/lists/hand-out', { id, lists: [{ name: '', text: 'Code\nK-1\nK-2\nK-3' }], column: 'code' })).body;
      assert.deepStrictEqual([given.rows, (await list('&also=3')).records.map(({ values }) => values.code ?? '')], [2, ['K-1', 'K-2', '']]);
      assert.deepStrictEqual((await api('GET', `/lists/export?id=${id}`)).body, { name: 'Contacts', text: 'name,email,code\nAda,ada@b.test,K-1\nBob,bob@b.test,K-2\n', left: 1 });
      // What most of them lack comes first.
      await change('fields', { rows: [{ was: 'name', name: 'name', required: true }, { was: 'email', name: 'email', required: true }] });
      await api('POST', '/lists/import', { name: 'more.csv', text: 'name,email\nDi,\n,eve@b.test\n', into: id });
      assert.deepStrictEqual([(await list()).required, (await list()).lacking], [['name', 'email'], ['email', 'name']]);
    } finally { page.close(); }
  });

  await test('on the start page data is imported as a list: a file as it came, into one that is there, or a table that a run saved', async () => {
    const page = await startPage();
    const { api, state } = page;
    const bring = async (body) => (await api('POST', '/lists/import', body)).body;
    const list = async (id) => (await api('GET', `/list?id=${id}`)).body;
    try {
      const { id, ...made } = await bring({ name: 'a/people.csv', text: '\ufeffname,email\nAda,ada@b.test\nBob,bob@b.test\nCy,cy@b.test,maps\n' });
      assert.deepStrictEqual([made, (await list(id)).name, (await list(id)).left], [{ added: 2, updated: 0, left: 1 }, 'people', [{ line: 4, text: 'Cy,cy@b.test,maps' }]], 'a line that does not add up is kept to look at');
      assert.strictEqual(fs.readFileSync(path.join(page.runsDir, '.lists', id, 'source.csv'), 'utf8').replace('\ufeff', ''), 'name,email\nAda,ada@b.test\nBob,bob@b.test\nCy,cy@b.test,maps\n');
      const { id: same, ...more } = await bring({ name: 'more.csv', text: 'EMAIL,City,name\nada@b.test,Oslo,\ndi@b.test,Rome,Di\nx,y,z,1\n', into: id });
      assert.deepStrictEqual([same, more], [id, { added: 1, updated: 1, unchanged: 0, left: 1 }]);
      const now = await list(id);
      assert.deepStrictEqual([now.fields, now.records.map(({ values }) => [values.name, values.City ?? '']), now.left.length], [['name', 'email', 'City'], [['Ada', 'Oslo'], ['Bob', ''], ['Di', 'Rome']], 2]);
      await api('POST', '/lists/change', { id, what: 'settle' });
      assert.deepStrictEqual((await list(id)).left, []);
      // The same file again, after a field got another name here.
      await api('POST', '/lists/change', { id, what: 'fields', rows: [{ was: 'email', name: 'mail' }] });
      const { id: still, ...again } = await bring({ name: 'more.csv', text: 'EMAIL,City,name\nada@b.test,Bergen,\ndi@b.test,Rome,Di\n', into: id });
      assert.deepStrictEqual([again, (await list(id)).fields, (await list(id)).records[0].values], [{ added: 0, updated: 1, unchanged: 1, left: 0 }, ['name', 'mail', 'City'], { name: 'Ada', City: 'Bergen', mail: 'ada@b.test' }]);
      const codes = await bring({ name: 'codes.txt', text: 'Code:\nK-1\nK-2\n' });
      assert.deepStrictEqual((await list(codes.id)).records.map(({ values }) => Object.values(values)[0]).slice(-2), ['K-1', 'K-2']);
      for (const [name, text, why] of [['run.log', 'x', /cannot be imported/], ['deck.pdf', 'x', /cannot be imported/], ['empty.csv', '', /empty|no /]]) assert.match((await bring({ name, text })).error, why, name);

      // A table that is in the runs folder is shown as a list. Opened, it is made into one, and the file stays as it was.
      const [file, text] = [path.join(page.runsDir, 'old kettles.csv'), 'name,price\nStagg,90\nBonavita,40\n'];
      fs.writeFileSync(file, text);
      const shown = async () => (await state()).lists.filter(({ name }) => name === 'old kettles').map(({ at, ...about }) => about);
      assert.deepStrictEqual(await shown(), [{ file: 'old kettles.csv', name: 'old kettles', fields: ['name', 'price'], count: 2 }]);
      const old = await bring({ file: 'old kettles.csv' });
      assert.deepStrictEqual(await shown(), [{ id: old.id, name: 'old kettles', fields: ['name', 'price'], count: 2, from: 'old kettles.csv' }], 'once, and it is known where it came from');
      await api('POST', '/lists/change', { id: old.id, what: 'set', n: 1, field: 'price', text: '95' });
      await api('POST', '/lists/change', { id: old.id, what: 'remove' });
      assert.deepStrictEqual([fs.readFileSync(file, 'utf8'), await shown()], [text, []], 'nor does it come back once the list was taken away');
      assert.match((await bring({ file: '../list.csv' })).error, /no longer there/);
    } finally { page.close(); }
  });

  await test('on the start page each record of a list is given a line of another to itself, and nobody is given one twice', async () => {
    const page = await startPage();
    const { api } = page;
    const add = async (id, more = {}) => (await api('POST', '/lists/hand-out', { id, lists: [{ name: '12.txt', text: 'Code: one each\nK-1\nK-2\n' }], ...more })).body;
    const make = async (name, text) => (await api('POST', '/lists/import', { name: `${name}.csv`, text })).body.id;
    const texts = async (id, field) => (await api('GET', `/list?id=${id}`)).body.records.map(({ values }) => values[field] ?? '');
    try {
      const id = await make('list', 'name,why\nAda,maps\nBob,\nCy,trains\n');
      assert.match((await add('nowhere')).error, /that list is no longer there/);
      const said = { column: 'Code: one each', there: false, lines: 2, given: 0, lost: 0, first: 'K-1', rows: 3, short: 1, twice: 0 };
      assert.deepStrictEqual([await add(id, { look: true }), (await add(id, { lists: [] })).lines, (await api('GET', `/list?id=${id}`)).body.fields], [said, 0, ['name', 'why']], 'it says how far the lines go, and does nothing yet');
      assert.deepStrictEqual([await add(id), await texts(id, said.column)], [said, ['K-1', 'K-2', '']]);
      // Another list goes on where that one ran out. In another list, each has the line that they had.
      const more = await add(id, { column: 'code: ONE each', lists: [{ name: '', text: 'K-2\nK-3' }] });
      assert.deepStrictEqual([more.there, more.rows, more.first, await texts(id, said.column)], [true, 1, 'K-3', ['K-1', 'K-2', 'K-3']]);

      const mails = { lists: [{ name: '', text: 'M-1\nM-2\nM-3' }], column: 'mail code' };
      const [one, other] = [await make('one', 'name,mail\nAda,ada@b.test\nBob,bob@b.test\n'), await make('other', 'name,mail\nDi,di@b.test\nBob,bob@b.test\n')];
      await add(one, mails);
      const offered = async (more) => (({ given, lost, short, first }) => [given, lost, short, first])(await add(other, { ...mails, look: true, ...more }));
      assert.deepStrictEqual([await offered(), await offered({ anew: true })], [[2, 0, 0, 'M-3'], [2, 0, 0, 'M-3']]);
      // They are still known when the list is gone. Then a person can have them given out anew.
      await api('POST', '/lists/change', { id: one, what: 'remove' });
      assert.deepStrictEqual([await offered(), await offered({ anew: true })], [[2, 2, 0, 'M-3'], [0, 2, 0, 'M-1']]);
      await add(other, mails);
      assert.deepStrictEqual(await texts(other, 'mail code'), ['M-3', 'M-2']);
    } finally { page.close(); }
  });

  await test('on the start page a goal goes through a list, writes what it finds into it, and shows the pictures of a run', async () => {
    const { root } = place();
    const page = await startPage({ run: async (goal, opts) => ({ status: 'done', success: true, summary: 's', filled: { text: 'x' }, proof: null, files: [], dir: opts.dir, turns: 1, tokens: { in: 1, out: 1 }, cost: null, tripwire: null }) });
    const { api, state } = page;
    try {
      const { id } = (await api('POST', '/lists/import', { name: 'products.csv', text: 'name\nAda\nBob\n' })).body;
      assert.deepStrictEqual((await api('GET', `/table?each=${id}`)).body, { columns: ['name'], rows: 2, of: 2, empty: {} });
      // An id is looked up here, and not in the folder that the program was started in.
      const here = process.cwd();
      fs.writeFileSync(path.join(root, id), 'name\nWrong\n');
      try { process.chdir(root); await api('POST', '/run', { goal: 'Describe {{name}}', each: id, fill: 'text', limit: 1 }); } finally { process.chdir(here); }
      const { jobs: [job], lists: [list], result } = await state();
      assert.deepStrictEqual([job.name, job.form.each, job.stands, result.ran.which, list.fields], ['products with text', id, '1 done, 1 left', [1], ['name', 'text']]);
      assert.deepStrictEqual((await api('GET', `/list?id=${id}`)).body.records.map(({ values }) => values), [{ name: 'Ada', text: 'x' }, { name: 'Bob' }]);
      assert.deepStrictEqual([(await api('POST', '/open', { id: `${job.name}/table.csv` })).status, page.revealed.pop()], [200, [path.join(page.runsDir, job.name), true]], 'a job is shown as the folder of its own that it is');
      assert.ok(page.printed.some(line => /^\ndone: s$/.test(line)), 'how it ended is said in the terminal as well');
      for (const wrong of ['../list.csv', path.join(root, id), '', `${job.name}/job.json`, '.files.jsonl', `.lists/${id}/list.jsonl`]) assert.deepStrictEqual([(await api('POST', '/open', { id: wrong })).status, (await api('GET', `/file?id=${encodeURIComponent(wrong)}`)).status], [400, 400], wrong);

      fs.mkdirSync(path.join(page.runsDir, 'cats'));
      fs.writeFileSync(path.join(page.runsDir, 'cats/1.png'), 'PNG');
      fs.writeFileSync(path.join(page.runsDir, 'cats/a.svg'), '<svg/>');
      fs.writeFileSync(path.join(root, 'out.png'), 'PNG');
      fs.symlinkSync(path.join(root, 'out.png'), path.join(page.runsDir, 'cats/link.png'));
      const picture = (folder, file) => api('GET', `/picture?folder=${encodeURIComponent(folder)}&file=${encodeURIComponent(file)}`);
      assert.deepStrictEqual((await picture('cats', '1.png')).body, { data: `data:image/png;base64,${Buffer.from('PNG').toString('base64')}` });
      for (const [folder, file] of [['cats', 'a.svg'], ['cats', '../cats/1.png'], ['..', 'out.png'], ['cats', 'link.png'], ['cats', 'none.png']]) assert.strictEqual((await picture(folder, file)).status, 400, `${folder}/${file}`);
    } finally { page.close(); }
  });

  await test('on the start page a job is set up, and changed, without running it: what the form leaves empty is taken out', async () => {
    const { table } = place('product\nKettle\n');
    const page = await startPage();
    const { api, state } = page;
    const kept = (name) => JSON.parse(fs.readFileSync(path.join(page.runsDir, name, 'job.json'), 'utf8'));
    try {
      const form = { goal: ' Find {{product}} ', each: table, fill: 'price, in stock', proof: 'Found', every: '6h', maxTurns: '40', signedIn: false, autoApprove: true, stepAside: false };
      assert.strictEqual((await api('POST', '/jobs/save', { name: ' prices ', ...form })).status, 200);
      assert.deepStrictEqual(kept('prices'), { goal: 'Find {{product}}', signedIn: false, images: true, maxTurns: 40, fill: ['price', 'in stock'], proof: 'Found', each: table, every: '6h' },
        'not to go ahead without asking, nor how to use the mouse: that is chosen each time');
      assert.match((await api('POST', '/jobs/save', { name: 'prices', goal: 'Another' })).body.error, /there is one named prices already: give this another name/);
      await api('POST', '/jobs/save', { name: 'prices', folder: 'prices', ...form, proof: '', every: ' ', maxTurns: '', signedIn: true });
      assert.deepStrictEqual(kept('prices'), { goal: 'Find {{product}}', signedIn: true, images: true, fill: ['price', 'in stock'], each: table });
      const { jobs: [job], running, id } = await state();
      assert.deepStrictEqual([job.stands, job.due, running, id], ['1 left', 1, false, 0]);

      for (const [body, why] of [
        [{ name: ' ', goal: 'x' }, /a job needs a plain name/], [{ name: 'a/b', goal: 'x' }, /a job needs a plain name/], [{ name: 'x', goal: ' ' }, /the job x needs a goal/],
        [{ name: 'prices', folder: 'prices', ...form, minutes: 'soon' }, /--minutes must be a number above zero/], [{ name: 'prices', folder: 'prices', goal: 'x', each: 'prices' }, /a job cannot take its rows from itself/],
      ]) assert.match((await api('POST', '/jobs/save', body)).body.error, why);
      assert.deepStrictEqual([kept('prices').goal, fs.readdirSync(page.runsDir)], ['Find {{product}}', ['prices']]);
    } finally { page.close(); }
  });

  await test('the start page keeps the clock of a job as long as it is open, and shows what has changed', async () => {
    let price = 20;
    const { complete, seen } = model(() => [price ? found({ price: `${price}` }) : call('ask_user', { memo: 'm', question: 'Which one?' })]);
    const page = await pageWith(complete);
    const { api, state, told } = page;
    const passes = (n) => state(now => seen.length >= n && !now.running);
    try {
      await api('POST', '/run', { goal: 'Read the price', folder: 'kettle', fill: 'price', readOnly: true, every: '0.003m' });
      const first = await passes(1);
      assert.deepStrictEqual([first.jobs[0].stands, first.jobs[0].filled, first.result.filled, first.result.summary, first.options.row], ['done', { price: '20' }, { price: '20' }, 'found it', null], 'without a table it is one run, shown as any other');
      assert.ok(Date.parse(first.jobs[0].next) > 0);
      price = 18;
      const second = await state(now => !now.running && now.jobs[0].changes.length);
      assert.deepStrictEqual(second.jobs[0].changes.map(({ label, column, was, now }) => [label, column, was, now]), [['kettle', 'price', '20', '18']]);
      assert.deepStrictEqual([told, second.files.map(({ id }) => id).sort()], [['kettle: price was 20 and is 18'], ['kettle/changes.csv', 'kettle/table.csv']]);
      assert.strictEqual(second.jobs[0].last, second.result.folder);

      // Off the clock it stays as it is, and nothing is done for one whose folder is gone.
      await api('POST', '/jobs/unwatch', { name: 'kettle' });
      await state();
      await api('POST', '/run', { goal: 'Read the price', folder: 'mug', readOnly: true, every: '0.003m' });
      await state();
      fs.renameSync(path.join(page.runsDir, 'mug'), path.join(page.dir, 'mug'));
      const ran = seen.length;
      await new Promise(resolve => setTimeout(resolve, 900));
      const { jobs } = await state();
      assert.deepStrictEqual([seen.length, jobs.map(({ name, next }) => [name, next]), told.length], [ran, [['kettle', null]], told.filter(line => line === 'mug: found it').length + 1], 'with nothing written down it says each time what came of it');
      assert.ok(told.length > 1);
      // A run for once leaves the clock as it was: here, off.
      await api('POST', '/run', { folder: 'kettle', again: true });
      assert.deepStrictEqual([(await state()).jobs[0].next, seen.length], [null, ran + 1]);

      // On it again, it is not due for hours; when that is changed, it is looked at again at once.
      const form = (await state()).jobs[0].form;
      await api('POST', '/jobs/save', { name: 'kettle', folder: 'kettle', goal: 'Read the price', ...form, every: '6h' });
      assert.match((await api('POST', '/run', { folder: 'kettle' })).body.idle, /^Nothing is due now: done$/);
      const waits = (await state()).jobs[0].next;
      assert.ok(Date.parse(waits) - Date.now() > 5 * 3600000);
      await api('POST', '/run', { folder: 'kettle', again: true });
      assert.strictEqual((await state()).jobs[0].next, waits, 'and here, on');
      await api('POST', '/jobs/save', { name: 'kettle', folder: 'kettle', goal: 'Read the price', ...form, every: '0.003m' });
      await passes(ran + 3);
      // While a run goes, the clock begins none.
      price = 0;
      const { id } = await state(now => now.question);
      await new Promise(resolve => setTimeout(resolve, 600));
      assert.deepStrictEqual((({ id, question, running }) => [id, question, running])(await state(() => true)), [id, 'kettle: Which one?', true]);
      // Stop takes it off the clock, and so does taking the clock out of the job.
      await api('POST', '/stop');
      assert.deepStrictEqual((({ result, jobs }) => [result.status, jobs[0].next])(await state()), ['stopped', null]);
      price = 18;
      await api('POST', '/run', { folder: 'kettle' });
      assert.ok((await state()).jobs[0].next);
      await api('POST', '/jobs/save', { name: 'kettle', folder: 'kettle', goal: 'Read the price', ...form, every: '' });
      assert.strictEqual((await state()).jobs[0].next, null);
    } finally { page.close(); }
  });

  await test('a start page that is started again goes on with what the one before was watching, and waits for a run that is going', async () => {
    let answers = [];
    const run = async (goal, { dir, ask }) => {
      answers.push(goal);
      if (goal === 'Ask me') await ask('Which one?');
      return { status: 'done', success: true, summary: 'found it', dir, files: [], turns: 1, tokens: { in: 0, out: 0, cached: 0 }, cost: null, filled: {}, proof: null };
    };
    const dir = tmp();
    let quits = 0;
    const first = await startPage({ dir, run, quit: () => { quits++; } });
    let before;
    try {
      for (const [name, every] of [['kettle', '6h'], ['mug', '0.003m']]) { await first.api('POST', '/run', { goal: `Read the price of the ${name}`, folder: name, readOnly: true, every, maxTurns: '5' }); await first.state(); }
      await first.api('POST', '/run', { goal: 'Ask me' });
      await first.state(now => now.question);
      assert.deepStrictEqual((await first.api('POST', '/quit')).body, { busy: true });
      await first.api('POST', '/answer', { text: 'the blue one' });
      await first.state();
      before = (await first.api('POST', '/quit')).body;
      assert.deepStrictEqual([before.runsDir, before.watching.map(([name, { maxTurns }]) => [name, maxTurns])], [first.runsDir, [['kettle', 5], ['mug', 5]]]);
      await new Promise(resolve => setTimeout(resolve, 700));
      assert.strictEqual(quits, 1);
    } finally { first.close(); }
    answers = [];
    const second = await startPage({ dir, run, before });
    try {
      const { jobs } = await second.state(now => !now.running && answers.length && now.jobs.every(({ next }) => next) && Date.parse(now.jobs[0].next) - Date.now() > 5 * 3600000);
      assert.deepStrictEqual([jobs.map(({ name }) => name), [...new Set(answers)]], [['kettle', 'mug'], ['Read the price of the mug']], 'the one that is due is run, and the other waits for its hour as before');
    } finally { second.close(); }
    // (In another runs folder one of that name is another.)
    const elsewhere = await startPage({ dir, run, before: { ...before, runsDir: tmp() } });
    try { assert.deepStrictEqual((await elsewhere.state()).jobs.map(({ next }) => next), [null, null]); } finally { elsewhere.close(); }
  });

  await test('the jobs on the clock go in turn: the one that has been due the longest is next', async () => {
    const ran = [];
    const page = await pageWith(async ({ messages }) => {
      ran.push(/Read (one|two)/.exec(messages[1].content)[1]);
      return { message: { role: 'assistant', content: null, tool_calls: [done()] } };
    });
    try {
      for (const name of ['one', 'two']) {
        await page.api('POST', '/run', { goal: `Read ${name}`, folder: name, readOnly: true, every: '0.0001m' });
        await page.state();
      }
      const sinceBoth = () => ran.slice(ran.indexOf('two'), ran.indexOf('two') + 3);
      await page.state(() => sinceBoth().length === 3);
      assert.deepStrictEqual(sinceBoth(), ['two', 'one', 'two']);
    } finally { page.close(); }
  });

  await test('the jobs that an earlier start page kept in one file are made into folders, and the file is kept', async () => {
    const dir = tmp();
    const jobsFile = path.join(dir, 'jobs.json');
    fs.mkdirSync(path.join(dir, 'runs', 'Alpha'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'runs', 'Alpha', 'mine.txt'), 'x');
    const saved = JSON.stringify([
      { name: 'Alpha', goal: 'first', autoApprove: true }, { name: 'Prices 24/7', goal: 'check the prices', maxTurns: '50', minutes: '10', signedIn: false, autoApprove: false, images: true },
      { name: 'broken', goal: 'x', minutes: 'soon' },
    ]);
    fs.writeFileSync(jobsFile, saved);
    const page = await startPage({ dir });
    try {
      const { jobs } = await page.state();
      assert.deepStrictEqual(jobs.map(({ name, goal, stands }) => [name, goal, stands]), [['Alpha (1)', 'first', 'not run yet'], ['Prices 24-7', 'check the prices', 'not run yet']]);
      assert.deepStrictEqual((({ maxTurns, minutes, signedIn, images }) => [maxTurns, minutes, signedIn, images])(jobs[1].form), [50, 10, false, true]);
      assert.deepStrictEqual([fs.existsSync(jobsFile), fs.readFileSync(`${jobsFile}.old`, 'utf8')], [false, saved]);
      const [alpha, prices, broken] = page.printed.map(line => String(line).replaceAll(dir, '')).sort();
      assert.strictEqual(alpha, 'The saved job Alpha is a folder now: /runs/Alpha (1). It asks before it changes something: to go ahead without is chosen each time');
      assert.strictEqual(prices, 'The saved job Prices 24/7 is a folder now: /runs/Prices 24-7');
      assert.strictEqual(broken, 'The saved job broken could not be made into a folder: --minutes must be a number above zero. It is in /jobs.json.old');
    } finally { page.close(); }

    fs.writeFileSync(jobsFile, '{ not json');
    await assert.rejects(startPage({ dir }), /the saved jobs in .* could not be read/);
    assert.strictEqual(fs.readFileSync(jobsFile, 'utf8'), '{ not json', 'one that cannot be read is left as it is');
  });

  await test('a row that did not get done says why, there and then', async () => {
    const { table, go } = place('name\nAda\n');
    const lines = [];
    await go('mail', { each: table, goal: 'Write to {{name}}', log: (line) => lines.push(line), complete: async () => { throw new Error('401 the key has expired'); } });
    assert.ok(lines.includes('=== row 2 (Ada): not done: 401 the key has expired'), lines.join('\n'));
  });

  await test('--quit-chrome quits only what it opened, when all went well and nobody else uses it', async () => {
    const { quitterOf, SAYS } = require('../runner/quit');
    const after = async ({ before = null, now = '7', allWell = true, busy = false }) => {
      const did = [];
      let open = before;   // its process
      const quit = quitterOf({ isOpen: () => open, quit: async () => did.push('quit'), turn: async () => { if (busy) throw new Error('not yet'); return () => did.push('turn over'); } });
      open = now;
      return [SAYS[await quit(allWell)], did.join()];
    };
    assert.deepStrictEqual(await after({}), ['Chrome has quit.', 'quit,turn over']);
    assert.deepStrictEqual(await after({ now: null }), [undefined, '']);
    assert.deepStrictEqual(await after({ before: '7' }), ['Chrome stays open: it was open before.', '']);
    assert.deepStrictEqual(await after({ before: '6' }), ['Chrome has quit.', 'quit,turn over'], 'the one before was quit, as a guest browser is, and this is another');
    assert.deepStrictEqual(await after({ allWell: false }), ['Chrome stays open, for you to look at.', '']);
    assert.deepStrictEqual(await after({ busy: true }), ['Chrome stays open: another run is going.', '']);
  });

  await test('the command: job flags are checked, and how a job stands is told', async () => {
    const { table, go, runsDir, file } = place('name\nAda\nBob\nCy\n');
    const cli = (...args) => spawnSync(process.execPath, [path.join(__dirname, '..', 'runner', 'cli.js'), ...args], { encoding: 'utf8', env: { ...process.env, OPENAI_MODEL: 'm', OPENAI_API_KEY: 'k', OPENAI_BASE_URL: '' }, cwd: runsDir.replace(/runs$/, '') });
    for (const [args, why] of [[['--each', 'list.csv', 'goal'], /--each is for a job/], [['--again', 'goal'], /--again is for a job/], [['--quit-chrome'], /--quit-chrome is for a goal or a job/], [['--private', '--profile', 'Socials', 'goal'], /leave out --profile/], [['--job', 'x', '--every', 'now'], /--every must be a time such as 30m, 6h or 1d/], [['--job', 'x', '--out', 'y', 'goal'], /leave out --out/], [['--job', 'x', '--retry', '5-3'], /--retry must name rows by their numbers/]]) {
      const result = cli(...args);
      assert.deepStrictEqual([result.status, why.test(result.stderr)], [2, true], args.join(' '));
    }
    await go('mail', { each: table, goal: 'Write to {{name}}', limit: 2, complete: model((_, n) => [click(), done('x', n > 1)]).complete });
    const marked = cli('--job', 'mail', '--done', '4', '--runs-dir', runsDir);
    assert.strictEqual(marked.stdout, `${file('mail', 'table.csv')}\n`, 'the table goes to standard output, for the next command');
    assert.match(marked.stderr, /\n2 done, 1 to check\nTo check: 2\. .*--retry runs a row again/);
    assert.strictEqual(marked.status, 1);
    assert.strictEqual(cli('--job', 'mail', '--done', '2', '--runs-dir', runsDir).status, 0);
    fs.writeFileSync(table, 'name\nAdah\nBob\nCy\n');
    const refused = cli('--job', 'mail', '--runs-dir', runsDir);
    assert.deepStrictEqual([refused.status, /\nfailed: row 2 is not what it was[^]*\n--done 2 leaves it as done, and --retry 2 runs it again\.\n$/.test(refused.stderr)], [1, true], refused.stderr);
    fs.writeFileSync(table, 'name\nAda\nBob\nCy\n');
    assert.match(cli('--help').stderr, /--each <table>[^]*--job <name>[^]*--retry <rows>[^]*--every <time>[^]*--again/);
    // On the clock the command stays until Ctrl-C, and says when it goes on.
    const child = require('child_process').spawn(process.execPath, [path.join(__dirname, '..', 'runner', 'cli.js'), '--job', 'mail', '--every', '2h', '--runs-dir', runsDir], { env: { ...process.env, OPENAI_MODEL: 'm', OPENAI_API_KEY: 'k' } });
    let words = '';
    for await (const chunk of child.stderr) { words += chunk; if (words.includes('Ctrl-C ends it')) child.kill('SIGINT'); }
    assert.match(words, /\n3 done · nothing to do yet\nNext at \d{4}-\d\d-\d\d \d\d:\d\d\. Ctrl-C ends it\./);
    assert.ok(!words.includes('Next pass in'), 'a file or a pipe gets no countdown');
    assert.strictEqual(child.exitCode ?? await new Promise(resolve => child.on('exit', resolve)), 130);
    // In a terminal the last line counts down, and makes way for what is said next.
    const cliFile = path.join(__dirname, '..', 'runner', 'cli.js');
    const terminal = require('child_process').spawn(process.execPath, ['-e', `process.stderr.isTTY = true; process.argv.splice(1, 0, 'cli'); require(${JSON.stringify(cliFile)})`, '--', '--job', 'mail', '--every', '2h', '--runs-dir', runsDir], { env: { ...process.env, OPENAI_MODEL: 'm', OPENAI_API_KEY: 'k' } });
    let screen = '';
    for await (const chunk of terminal.stderr) { screen += chunk; if (/in 1:59:5[0-8]/.test(screen)) terminal.kill('SIGINT'); }
    assert.match(screen, /\r\x1b\[KNext pass in 1:59:59|\r\x1b\[KNext pass in 2:00:00/);
    assert.ok(screen.endsWith('\nstopping…\n\r\x1b[K'), JSON.stringify(screen.slice(-60)));
  });

  finished();
})();
