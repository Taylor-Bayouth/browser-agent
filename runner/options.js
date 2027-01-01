'use strict';

// What a run, or a job, can be started with: a line for each option, which the
// command (./cli.js), the start page (./ui.js) and jobs (./job.js) go by.
//
//   flag    its flag on the command line. `sets` is what the flag of a switch
//           means, and `undo` the flag that says the opposite: the default now,
//           and kept so that older commands still work
//   read    what a text, a field or a value given comes to: undefined when it is
//           not one, and then it `must` be something else
//   page    what the start page's form starts from. An option without it is not
//           on the page
//   unsaid  what run() does when it is left out, where that is not what the page
//           starts from
//   stays   the page keeps it from one goal to the next: 'form' as the form was last
//           left, 'settings' as it is set under Settings, for every run started
//           there. Any other is chosen for one goal at a time
//   job     it is only for a job
//   kept    a job remembers it
//   input   its name among the input settings, which run() takes together, as
//           `executor`. The others have the name run() or runJob() knows them by

const { rowNumbers } = require('./table');

const number = (value) => (Number.isFinite(Number(value)) && /\d/.test(value) ? Number(value) : undefined);
const above = (value) => (number(value) > 0 ? number(value) : undefined);
const wait = (value) => (number(value) >= 0 ? number(value) : undefined);

const SWITCH = { read: (value) => (typeof value === 'boolean' ? value : undefined) };
const TEXT = { read: (value) => String(value).trim(), must: 'be a text' };
const NAMES = { read: (value) => String(value).split(',').map(name => name.trim()).filter(Boolean), must: 'be names, with commas between' };
const ABOVE = { read: above, must: 'be a number above zero' };
const COUNT = { read: (value) => (above(value) ? Math.ceil(above(value)) : undefined), must: ABOVE.must };
const MS = { read: wait, must: 'be a number of milliseconds, 0 or more' };
const SECONDS = { read: wait, must: 'be a number of seconds, 0 or more' };
// A distance in time, in milliseconds: "30m", "6 hours", "1d", or 0 for none.
const UNITS = { m: 1, min: 1, minute: 1, minutes: 1, h: 60, hour: 60, hours: 60, d: 1440, day: 1440, days: 1440 };
function spanOf(text) {
  if (/^\s*0?\s*$/.test(text ?? '')) return 0;
  const [, n, unit] = /^\s*(\d+(?:\.\d+)?)\s*([a-z]+)\s*$/i.exec(text) || [];
  const span = n * UNITS[unit?.toLowerCase()] * 60000;
  return Number.isFinite(span) ? span : undefined;
}
const SPAN = { read: (value) => (spanOf(value) === undefined ? undefined : String(value).trim()), must: 'be a time such as 30m, 6h or 1d, or 0 for not again' };
const HOW_MANY = { read: (value) => (wait(value) === undefined ? undefined : Math.ceil(wait(value))), must: 'be a number of rows, or 0 to run none' };
const ROWS = { read: (value) => { try { return rowNumbers(value); } catch { return undefined; } }, must: 'name rows by their numbers, such as 14,27-30' };

const OPTIONS = {
  model: { flag: '--model', ...TEXT, page: '', kept: true },
  signedIn: { flag: '--private', sets: false, undo: '--signed-in', ...SWITCH, page: false, unsaid: true, stays: 'form', kept: true },
  profile: { flag: '--profile', ...TEXT, page: '', stays: 'form', kept: true },
  autoApprove: { flag: '--auto-approve', sets: true, ...SWITCH, page: false },
  images: { flag: '--images', sets: true, ...SWITCH, page: true, unsaid: false, stays: 'settings', kept: true },
  statusIcon: { flag: '--no-status-icon', sets: false, ...SWITCH, page: true, stays: 'settings' },
  maxTurns: { flag: '--max-turns', ...COUNT, page: '', kept: true },
  minutes: { flag: '--minutes', ...ABOVE, page: '', kept: true },
  readOnly: { flag: '--read-only', sets: true, ...SWITCH, page: false, kept: true },
  fill: { flag: '--fill', ...NAMES, page: '', kept: true },
  into: { flag: '--into', ...TEXT, page: '', kept: true },
  extras: { flag: '--extras', sets: true, ...SWITCH, page: true, unsaid: false, kept: true },
  fields: { flag: '--fields', ...NAMES },
  required: { flag: '--required', ...NAMES },
  proof: { flag: '--proof', ...TEXT, page: '', kept: true },
  each: { flag: '--each', ...TEXT, page: '', job: true, kept: true },
  every: { flag: '--every', ...SPAN, page: '', job: true, kept: true },
  again: { flag: '--again', sets: true, ...SWITCH, job: true },
  limit: { flag: '--limit', ...HOW_MANY, job: true },
  retry: { flag: '--retry', ...ROWS, job: true },
  done: { flag: '--done', ...ROWS, job: true },
  pauseOnUserInput: { flag: '--no-pause-on-user-input', sets: false, ...SWITCH, page: true, stays: 'settings', input: 'pauseOnUserInput' },
  userIdleMs: { flag: '--user-idle-ms', ...MS, page: '', input: 'userIdleMs' },
  frontmostTimeoutMs: { flag: '--frontmost-timeout-ms', ...MS, page: '', input: 'frontmostTimeoutMs' },
  stepAside: { flag: '--no-step-aside', sets: false, undo: '--step-aside', ...SWITCH, page: true, stays: 'settings', input: 'stepAsideOnUserInput' },
  stepAsideSeconds: { flag: '--step-aside-seconds', ...SECONDS, page: '', stays: 'settings', input: 'stepAsideResumeSeconds' },
};

const those = (test) => Object.keys(OPTIONS).filter(name => test(OPTIONS[name]));
const KEPT = those(({ kept }) => kept);
const STAYS = those(({ stays }) => stays);
const USUAL = those(({ stays }) => stays === 'settings');
const FORM = Object.fromEntries(those(({ page }) => page !== undefined).map(name => [name, OPTIONS[name].page]));   // the page's form as it starts

// Some options, by those names, as run() and runJob() take them. What is left
// out is not there: then theirs counts. What is no value is refused.
function forRun(chosen) {
  const options = {};
  const executor = {};
  for (const [name, { flag, read, must, input }] of Object.entries(OPTIONS)) {
    const given = chosen[name];
    const value = given == null ? undefined : read(given);
    if (value !== undefined) (input ? executor : options)[input || name] = value;
    else if (must && String(given ?? '').trim()) throw new Error(`${flag} must ${must}`);
  }
  // A browser that does not step aside has no wait to come back after.
  if (executor.stepAsideOnUserInput === false) delete executor.stepAsideResumeSeconds;
  return Object.keys(executor).length ? { ...options, executor } : options;
}

// And back: the form as it has to be filled to start a run, or a job, with these
// options again. What they leave out is as run() has it.
const formOf = (options, fields = Object.keys(FORM)) => Object.fromEntries(fields.map((name) => {
  const { input, unsaid = FORM[name] } = OPTIONS[name];
  const value = (input ? options.executor?.[input] : options[name]) ?? unsaid;
  return [name, Array.isArray(value) ? value.join(', ') : value];
}));

module.exports = { OPTIONS, KEPT, STAYS, USUAL, FORM, TEXT, forRun, formOf, spanOf };
