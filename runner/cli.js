#!/usr/bin/env node
'use strict';

// browser-agent: with no goal, the start page (./ui.js), opened in the browser.
// browser-agent "<goal>": the runner (./index.js) from a terminal.
// browser-agent --job <name> "<goal>": the goal for every row of a table (./job.js).
//
// For a run in the terminal it supplies what a terminal has and the loop does
// not: flags, the model id and key (asked for when they are not set), the
// user's answers to ask_user, and Ctrl-C.

const path = require('path');
const readline = require('readline');
const { Writable } = require('stream');
const { run, DEFAULTS, modelSettings, runsFolder } = require('./index');
const job = require('./job');
const { OPTIONS, TEXT, forRun } = require('./options');
const { chromeFolder } = require('./profiles');
const { countDown, dollars, localTime, plural } = require('./words');

const USAGE = `Usage: browser-agent [options] [goal]

Gives the browser a goal. A model works toward it in a real Chrome, and what it
produces (data, notes, downloads) is saved in a folder for the run.

With no goal it opens the start page in a window of its own: a box for the goal, your
lists, your saved goals and your earlier runs. Options given with it are what the page
starts from.
With a goal it runs here in the terminal.

  --model <id>        model id (or OPENAI_MODEL)
  --base-url <url>    a server that speaks the OpenAI Chat Completions API
                      (or OPENAI_BASE_URL), for example a local Ollama at
                      http://127.0.0.1:11434/v1
  --api <chat|responses>
                      which OpenAI API that server speaks (or OPENAI_API).
                      Default chat (Chat Completions); responses for a server
                      that offers only the Responses API
  --runs-dir <folder> where new run folders go (or BROWSER_AGENT_RUNS_DIR).
                      Default: runs/ in the folder you run from
  --out <folder>      the run's folder (default: a new one in the runs
                      folder). Name the folder of an earlier run to continue it
  --private           work in the guest browser: a private window with no sign-ins,
                      cookies or history, and none of its own are kept. Without it
                      the run works in the main profile, with whatever is signed in
                      there
  --profile <name>    work in this profile instead, with what is signed in there.
                      Profiles are made on the start page
  --auto-approve      do not ask before spending money, sending or posting in
                      your name, or anything that cannot be undone: go ahead
                      when the goal calls for it, and list it at the end
  --images            also show the model the screenshots it takes (only for a
                      model that can read images)
  --max-turns <n>     stop after this many model turns (default ${DEFAULTS.maxTurns})
  --minutes <n>       stop after this many minutes of work (default ${DEFAULTS.minutes}); the
                      time a question waits for your answer is not counted

What the goal is held to:
  --read-only         look things up and change nothing on any site (the model is
                      told so; it is not a lock)
  --fill <names>      what to hand back, with commas between: --fill "price, in stock".
                      They are printed as JSON, or fill columns of a job's table
  --into <list>       collect what it finds into this list: records with fields, which
                      are on the start page. One that is there already is updated. An
                      email address is saved only when a page showed it
  --fields <names>    the fields of that list, to make it with when there is none
                      of that name: --into Contacts --fields "name, email, phone"
  --required <names>  those of them that every record needs: one without is kept
                      apart as incomplete, and does not count
  --extras            also keep what else is useful about a record and has no field
  --proof <text>      count the goal as met only if this text came up on a page
                      after the model did something, such as "Message sent".
                      Without it the model quotes what the page said, and it is
                      checked that the page did say so

The goal for every row of a table:
  --each <table>      a CSV file whose first line names the columns, or the name of
                      a list (what --fill finds goes into it as well), or of
                      another job, whose finished rows are taken from there. In the
                      goal, {{column}} stands for the row's text: name those whose exact
                      text belongs there. Every row is a run of its own, which is told
                      the rest of the row as well, and --max-turns and --minutes are for
                      one row (default ${job.DEFAULTS.maxTurns} and ${job.DEFAULTS.minutes}). Rows with the same texts
                      in the columns that the goal names are done once
  --job <name>        a name for it, which is also its folder in the runs folder.
                      The table with the results is there. The same name carries on
                      where it was; the goal and the options are remembered
  --limit <n>         run at most this many rows now, to see how it goes. 0 runs none:
                      the job is set up, and another can take its table
  --retry <rows>      run these rows again, and no others: --retry 14,27-30
  --done <rows>       count these rows as done, since you found that they are, and
                      run nothing

The same job on a clock:
  --every <time>      keep at it: do the job again every 30m, 6h or 1d, until you
                      press Ctrl-C. What --fill finds to be different is shown in a
                      notification and kept in changes.csv in the job's folder;
                      without --fill you are told each time what came of it. A job
                      that changes things does not do its rows again by itself: it
                      looks for new ones. 0 takes the job off the clock
  --again             do all of it once more, now

Input (the agent uses the real mouse and keyboard, so it waits for you):
  --no-pause-on-user-input
                      do not pause while you use the mouse or keyboard (by
                      default the agent waits until you stop)
  --user-idle-ms <n>  how long you must be idle before the agent carries on
                      (default: your double-click interval)
  --frontmost-timeout-ms <n>
                      how long to wait for Chrome to come back to the front
                      before giving up (default 0: wait as long as it takes)
  --no-step-aside     keep the browser in front while you use the Mac. By
                      default, when you touch the mouse or keyboard, the
                      browser is minimized and the run holds; it comes back
                      full screen and carries on once you have stopped
  --step-aside-seconds <n>
                      how many seconds without input before it comes back
                      (default 10)
  --no-status-icon    do not show the menu bar icon (by default one shows
                      while the run goes: what it is doing, and a Stop item)

  --quit-chrome       quit the agent's Chrome at the end. It stays open if it was
                      open before, if something did not get done or a page was
                      left for you, while another run is going, and on a clock
  --no-open           with no goal: do not open the start page; its address is
                      printed, to open in the browser you choose

  --help, -h          show this help

Put "--" before a goal that starts with a dash.
The API key comes from OPENAI_API_KEY; if it is not set you are asked for it.
OPENAI_TEMPERATURE and OPENAI_REASONING_EFFORT (for example 0.01 and low) are
sent to the model when set; some models refuse one or the other.
OPENAI_CONTEXT_LIMIT (the model's window in tokens) stops a run cleanly at half
of it; OPENAI_CONTEXT_SHARE changes the share.
These settings can go in a .env file in the folder you run from.`;

function usage(message) {
  if (message) console.error(`error: ${message}\n`);
  console.error(USAGE);
  process.exit(message ? 2 : 0);
}

// Every flag: those of the options, and the command's own.
const FLAGS = {
  ...OPTIONS,
  baseUrl: { flag: '--base-url', ...TEXT },
  api: { flag: '--api', read: (value) => ['chat', 'responses'].find(api => api === value), must: 'be chat or responses' },
  runsDir: { flag: '--runs-dir', ...TEXT },
  dir: { flag: '--out', ...TEXT },
  job: { flag: '--job', ...TEXT },
  open: { flag: '--no-open', sets: false },
  quitChrome: { flag: '--quit-chrome', sets: true },
};

// What was given, by those names, and the goal.
function parseArgs(argv) {
  const args = {};
  const words = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // Everything after a bare "--" is the goal, even words that start with "-".
    if (a === '--') { words.push(...argv.slice(i + 1)); break; }
    if (a === '--help' || a === '-h') usage();
    const [name, option] = Object.entries(FLAGS).find(([, { flag, undo }]) => a === flag || a === undo) || [];
    if (!option && a.startsWith('-')) usage(`unknown option: ${a}`);
    if (!option) words.push(a);
    else if (option.sets !== undefined) args[name] = a === option.flag ? option.sets : !option.sets;
    else {
      const value = argv[++i];
      if (value === undefined || value.startsWith('--')) usage(`${a} requires a value`);
      args[name] = option.read(value);
      if (args[name] === undefined) usage(`${a} must ${option.must}`);
    }
  }
  if (words.length) args.goal = words.join(' ');
  if (args.stepAsideSeconds !== undefined) args.stepAside ??= true;   // how long it steps aside for says that it does
  if (args.job && args.dir) usage('a job has a folder of its own, named by --job: leave out --out');
  if (args.profile !== undefined) {
    if (args.signedIn === false) usage('--private is a browser in which nothing is signed in: leave out --profile');
    args.signedIn = true;   // also for a job that has kept the other
  }
  if (args.quitChrome && !args.goal && !args.job) usage('--quit-chrome is for a goal or a job that is run here; on the start page Chrome always quits');
  const misplaced = Object.keys(args).find(name => FLAGS[name]?.job && !args.job);
  if (misplaced) usage(`${FLAGS[misplaced].flag} is for a job: give it a name with --job`);
  return args;
}

// Ask a question on the terminal. With `hidden`, what is typed is not echoed —
// for the API key, so it does not end up on screen or in a terminal recording.
// The question itself stays visible: readline writes through a stream that is
// switched to silent once the question has been printed.
function ask(question, { hidden = false } = {}) {
  let silent = false;
  const output = new Writable({
    write(chunk, encoding, done) {
      if (!silent) process.stderr.write(chunk, encoding);
      done();
    },
  });
  const rl = readline.createInterface({ input: process.stdin, output, terminal: true });
  return new Promise(resolve => {
    let answered = false;
    rl.question(question, answer => {
      answered = true;
      if (hidden) process.stderr.write('\n');
      rl.close();
      resolve(answer.trim());
    });
    silent = hidden;
    // Ctrl-C or Ctrl-D at the prompt closes readline without an answer.
    rl.on('close', () => {
      if (answered) return;
      process.stderr.write('\ncancelled.\n');
      process.exit(130);
    });
  });
}

async function main() {
  // A .env file in the working folder, if there is one.
  try { process.loadEnvFile(); } catch { /* none */ }

  const args = parseArgs(process.argv.slice(2));
  // No goal: the start page, which has a box for it and for everything else.
  // (A job has its goal from the first time.)
  if (!args.goal && !args.job) return require('./ui').openStartPage(args);
  const attended = Boolean(process.stdin.isTTY);
  const need = (what, question, options) => {
    if (!attended) usage(`no ${what} given, and this is not a terminal to ask on. Set it in the environment or in .env`);
    return ask(question, options);
  };

  const baseURL = args.baseUrl || process.env.OPENAI_BASE_URL || undefined;
  const api = args.api || process.env.OPENAI_API || 'chat';
  if (api !== 'chat' && api !== 'responses') usage('--api must be chat or responses');
  const model = args.model || process.env.OPENAI_MODEL || await need('model id', 'Model id: ');
  if (!model) usage('no model id given');
  let apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey && baseURL) {
    // Another server may need no key at all; the client still wants a value.
    apiKey = (attended && await ask('API key (press Enter if this server needs none): ', { hidden: true })) || 'none';
  } else if (!apiKey) {
    apiKey = await need('API key', 'OpenAI API key: ', { hidden: true });
  }
  if (!apiKey) usage('no API key given');

  // Ctrl-C stops the run after the step in hand, so the browser is closed
  // properly; a second one exits at once.
  const stopper = new AbortController();
  process.on('SIGINT', () => {
    if (stopper.signal.aborted) process.exit(130);
    console.error('\nstopping…');
    stopper.abort();
  });

  console.error(`model: ${model}${baseURL ? ` at ${baseURL}` : ''}${api === 'responses' ? ' (Responses API)' : ''}`);
  const start = (goal, options) => run(goal, { model, apiKey, baseURL, api, ...modelSettings(), ...options });
  const options = {
    ...forRun(args),
    dir: args.dir,
    goal: args.goal,
    runsDir: runsFolder(args.runsDir ? { BROWSER_AGENT_RUNS_DIR: args.runsDir } : process.env),
    signal: stopper.signal,
    ask: attended ? (question) => ask(`\nThe model asks: ${question}\n> `) : undefined,
  };
  const { quitterOf, SAYS } = require('./quit');
  const kept = args.job ? job.readJob(path.join(options.runsDir, args.job)).settings : {};
  const quit = args.quitChrome && quitterOf({ dir: chromeFolder({ ...kept, ...options }) });
  const leave = async (code, allWell = code === 0) => {
    const became = quit && await quit(allWell);
    if (became) console.error(SAYS[became]);
    process.exit(code);
  };
  if (args.job) {
    const { rows, ended } = await job.watchJob(args.job, { ...options, run: start, onPass: reportJob, onWait: waitingLine(process.stderr) });
    return leave(stopper.signal.aborted ? 130 : ended || rows.some(row => row.status === 'check' || row.status === 'not done') ? 1 : 0);
  }
  const result = await start(args.goal, options);

  // What was asked for goes to standard output: the summary, or the texts of
  // --fill. Everything else went to standard error.
  console.error(`\n${result.status}${result.status === 'done' ? (result.success ? ', goal met' : ', goal not met') : ''}:`);
  if (result.filled) console.error(result.summary);
  console.log(result.filled ? JSON.stringify(result.filled, null, 2) : result.summary);
  if (result.success && result.proof === '') console.error('\nNothing on the page confirmed it: have a look yourself.');
  if (result.saved) console.error(`\nlist ${result.saved.name}: ${result.saved.added} added, ${result.saved.updated} updated${result.saved.incomplete ? `, ${result.saved.incomplete} incomplete` : ''}${result.saved.unseen ? `\nleft out, because no page showed ${result.saved.unseen.length > 1 ? 'them' : 'it'}: ${result.saved.unseen.join(', ')}` : ''}`);
  if (result.finishLine) console.error(`\nfinish line: ${result.finishLine}`);
  if (result.finishLines?.length > 1) console.error(`it was first: ${result.finishLines[0].line}\nchanged because: ${result.finishLines.at(-1).why || 'no reason was given'}`);
  // A folder of hundreds is counted, not spelled out.
  const named = result.files.slice(0, 20).join(', ') + (result.files.length > 20 ? `, … and ${result.files.length - 20} more` : '');
  console.error(`\nfolder: ${result.dir}${result.files.length ? `\nfiles (${result.files.length}): ${named}` : ''}`);
  // The cached share and the cost are shown when the model's server reported them.
  const cached = result.tokens.cached ? ` (${result.tokens.cached} cached)` : '';
  const cost = result.cost != null ? ` · ${dollars(result.cost)}` : '';
  console.error(`${plural(result.turns, 'turn')} · ${result.tokens.in} tokens in${cached} / ${result.tokens.out} out${cost}`);
  await leave(result.status === 'stopped' && stopper.signal.aborted ? 130 : result.success ? 0 : 1, result.success && !result.leftOpen);
}

// How a job stands, and when it goes on. Its table goes to standard output: its
// path, for the next command.
function reportJob(result) {
  const { rows, ran, proof, changes, ended, table, cost, next } = result;
  if (ended) console.error(`\n${ended}`);
  console.error(`\n${job.tally(result)}${next && !ran.length ? ' · nothing to do yet' : ''}${changes.length ? ` · ${plural(changes.length, 'change')}, in changes.csv` : ''}${cost !== null ? ` · ${dollars(cost)}` : ''}`);
  const check = rows.filter(row => row.status === 'check').map(row => row.row);
  if (check.length) {
    console.error(`To check: ${job.rowRanges(check)}. These began to change something and may have been done; the table says what is known. ` +
      'Then --retry runs a row again, and --done counts it as done.');
  }
  if (proof && ran.length) {
    const { words, rows: n, others } = proof;
    console.error(`${words ? `The page said "${words}"` : 'Nothing on the page confirmed it'} for ${plural(n, 'row')}${others.length ? `, and something else for row ${job.rowRanges(others.map(({ row }) => row))}: the table has it` : ''}.`);
  }
  if (next) console.error(`Next at ${localTime(next)}. Ctrl-C ends it.`);
  console.log(table);
}

// While a job on the clock waits, the last line of a terminal says how long still. It
// makes way for whatever is said next.
const waitingLine = (out) => (out.isTTY ? (left) => out.write(`\r\x1b[K${left > 0 ? `Next pass in ${countDown(left)}` : ''}`) : undefined);

main().catch(err => {
  console.error(`failed: ${err?.message || err}`);
  if (err?.others) console.error(`--done ${err.others} leaves it as done, and --retry ${err.others} runs it again.`);
  process.exit(1);
});
