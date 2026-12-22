#!/usr/bin/env node
'use strict';

// browser-agent: with no goal, the start page (./ui.js), opened in the browser.
// browser-agent "<goal>": the runner (./index.js) from a terminal.
//
// For a run in the terminal it supplies what a terminal has and the loop does
// not: flags, the model id and key (asked for when they are not set), the
// user's answers to ask_user, and Ctrl-C.

const readline = require('readline');
const { Writable } = require('stream');
const { run, DEFAULTS, modelSettings, runsFolder } = require('./index');

const USAGE = `Usage: browser-agent [options] [goal]

Gives the browser a goal. A model works toward it in a real Chrome, and what it
produces (data, notes, downloads) is saved in a folder for the run.

With no goal it opens the start page in your browser: a box for the goal, every
option below as a switch or a field, the settings, your saved jobs and your
earlier runs. Options given with it are what the page starts from.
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
  --private           work in a private window with no sign-ins, cookies or
                      history, removed when the run ends. Without it the run
                      works in the agent Chrome's ordinary windows, with
                      whatever is signed in there
  --auto-approve      do not ask before spending money, sending or posting in
                      your name, or anything that cannot be undone: go ahead
                      when the goal calls for it, and list it at the end
  --images            also show the model the screenshots it takes (only for a
                      model that can read images)
  --max-turns <n>     stop after this many model turns (default ${DEFAULTS.maxTurns})
  --minutes <n>       stop after this many minutes of work (default ${DEFAULTS.minutes}); the
                      time a question waits for your answer is not counted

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

function parseArgs(argv) {
  const args = { goal: null, model: null, baseUrl: null, api: null, dir: null, runsDir: null, signedIn: true, autoApprove: false, images: false, statusIcon: true, maxTurns: undefined, minutes: undefined, executor: {} };
  const words = [];
  const value = (i, flag) => {
    if (argv[i + 1] === undefined || argv[i + 1].startsWith('--')) usage(`${flag} requires a value`);
    return argv[i + 1];
  };
  const positive = (i, flag) => {
    const n = Number(value(i, flag));
    if (!(n > 0)) usage(`${flag} must be a number above zero`);
    return n;
  };
  const ms = (i, flag) => {
    const n = Number(value(i, flag));
    if (!Number.isFinite(n) || n < 0) usage(`${flag} must be a number of milliseconds, 0 or more`);
    return n;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    // Everything after a bare "--" is the goal, even words that start with "-".
    if (a === '--') { words.push(...argv.slice(i + 1)); break; }
    if (a === '--model') args.model = value(i++, a);
    else if (a === '--base-url') args.baseUrl = value(i++, a);
    else if (a === '--api') args.api = value(i++, a);
    else if (a === '--out') args.dir = value(i++, a);
    else if (a === '--runs-dir') args.runsDir = value(i++, a);
    else if (a === '--signed-in') args.signedIn = true;   // the default; kept so older commands still work
    else if (a === '--private') args.signedIn = false;
    else if (a === '--auto-approve') args.autoApprove = true;
    else if (a === '--images') args.images = true;
    else if (a === '--max-turns') args.maxTurns = Math.ceil(positive(i++, a));
    else if (a === '--minutes') args.minutes = positive(i++, a);
    else if (a === '--no-pause-on-user-input') args.executor.pauseOnUserInput = false;
    else if (a === '--user-idle-ms') args.executor.userIdleMs = ms(i++, a);
    else if (a === '--frontmost-timeout-ms') args.executor.frontmostTimeoutMs = ms(i++, a);
    else if (a === '--step-aside') args.executor.stepAsideOnUserInput = true;   // the default; kept so older commands still work
    else if (a === '--no-step-aside') args.executor.stepAsideOnUserInput = false;
    else if (a === '--no-status-icon') args.statusIcon = false;
    else if (a === '--no-open') args.open = false;
    else if (a === '--step-aside-seconds') {
      const n = Number(value(i++, a));
      if (!Number.isFinite(n) || n < 0) usage(`${a} must be a number of seconds, 0 or more`);
      args.executor.stepAsideOnUserInput = true;
      args.executor.stepAsideResumeSeconds = n;
    }
    else if (a === '--help' || a === '-h') usage();
    else if (a.startsWith('-')) usage(`unknown option: ${a}`);
    else words.push(a);
  }
  if (words.length) args.goal = words.join(' ');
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
  if (args.api && args.api !== 'chat' && args.api !== 'responses') usage('--api must be chat or responses');
  // No goal: the start page, which has a box for it and for everything else.
  if (!args.goal) { require('./ui').openStartPage(args); return; }
  const attended = Boolean(process.stdin.isTTY);
  const need = (what, question, options) => {
    if (!attended) usage(`no ${what} given, and this is not a terminal to ask on. Set it in the environment or in .env`);
    return ask(question, options);
  };

  const goal = args.goal;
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
  const result = await run(goal, {
    model, apiKey, baseURL, api, ...modelSettings(),
    dir: args.dir || undefined,
    runsDir: runsFolder(args.runsDir ? { BROWSER_AGENT_RUNS_DIR: args.runsDir } : process.env),
    signedIn: args.signedIn,
    autoApprove: args.autoApprove,
    images: args.images,
    statusIcon: args.statusIcon,
    maxTurns: args.maxTurns,
    minutes: args.minutes,
    executor: Object.keys(args.executor).length ? args.executor : undefined,
    signal: stopper.signal,
    ask: attended ? (question) => ask(`\nThe model asks: ${question}\n> `) : undefined,
  });

  // The summary goes to standard output; everything else went to standard error.
  console.error(`\n${result.status}${result.status === 'done' ? (result.success ? ', goal met' : ', goal not met') : ''}:`);
  console.log(result.summary);
  if (result.finishLine) console.error(`\nfinish line: ${result.finishLine}`);
  if (result.finishLines?.length > 1) console.error(`it was first: ${result.finishLines[0].line}\nchanged because: ${result.finishLines.at(-1).why || 'no reason was given'}`);
  // A folder of hundreds is counted, not spelled out.
  const named = result.files.slice(0, 20).join(', ') + (result.files.length > 20 ? `, … and ${result.files.length - 20} more` : '');
  console.error(`\nfolder: ${result.dir}${result.files.length ? `\nfiles (${result.files.length}): ${named}` : ''}`);
  // The cached share and the cost are shown when the model's server reported them.
  const cached = result.tokens.cached ? ` (${result.tokens.cached} cached)` : '';
  const cost = result.cost != null ? ` · $${result.cost.toFixed(4)}` : '';
  console.error(`${result.turns} turns · ${result.tokens.in} tokens in${cached} / ${result.tokens.out} out${cost}`);
  process.exit(result.status === 'stopped' && stopper.signal.aborted ? 130 : result.success ? 0 : 1);
}

main().catch(err => {
  console.error(`failed: ${err?.message || err}`);
  process.exit(1);
});
