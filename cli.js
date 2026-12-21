#!/usr/bin/env node
'use strict';

const { extract, launch } = require('./index');

const USAGE = `Usage: browser-agent-extract [options]

Reads the page in the Chrome tab used most recently and prints it as JSON.

  --tree               nested tree (the default is a flat list with every detail)
  --lean               flat list, trimmed to what a model is shown
  --in-viewport-only   only what is on screen, plus one screen below
  --pretty             indent the JSON
  --port <n>           Chrome's debugging port (default 9222)
  --launch             start the browser-agent Chrome and exit
  --help, -h           show this help`;

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = { format: 'full', inViewportOnly: false, pretty: false };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--tree')             opts.format = 'tree';
    else if (arg === '--lean')        opts.format = 'lean';
    else if (arg === '--in-viewport-only') opts.inViewportOnly = true;
    else if (arg === '--pretty')      opts.pretty = true;
    else if (arg === '--launch')      opts._launchOnly = true;
    else if (arg === '--port' || arg.startsWith('--port=')) {
      const value = arg === '--port' ? args[++i] : arg.slice('--port='.length);
      const port = Number(value);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) throw new Error(`--port needs a port number, got "${value ?? ''}"`);
      opts.port = port;
    }
    else if (arg === '--help' || arg === '-h') { console.log(USAGE); process.exit(0); }
    else throw new Error(`unknown option: ${arg}\n\n${USAGE}`);
  }
  return opts;
}

async function main() {
  const opts = parseArgs();

  if (opts._launchOnly) {
    const port = await launch(opts);
    console.log(`Chrome ready on port ${port}.`);
    console.log(`Navigate to any page, then run: browser-agent-extract --tree --port ${port}`);
    return;
  }

  process.stderr.write(`Connecting to Chrome on port ${opts.port || 9222}...\n`);

  const result = await extract(opts);

  const s = result.stats;
  const count = s.returned ?? s.interactiveReturned;
  process.stderr.write(`Attached to: ${result.title} (${result.url})\n`);
  process.stderr.write(`Done. ${count} elements in ${s.elapsedMs}ms\n`);

  process.stdout.write(opts.pretty ? JSON.stringify(result, null, 2) : JSON.stringify(result));
  process.stdout.write('\n');
}

main().catch(err => {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
});
