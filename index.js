'use strict';

const { launch, isRunning } = require('./lib/launch');
const { connect, Session, DialogOpenError } = require('./lib/connect');
const { openBrowser, Browser } = require('./lib/browser');
const { toolDefinitions } = require('./lib/tools');
const { ConfigError } = require('./lib/config');

// One-shot convenience: open a connection, extract, close.
// For repeated reads, use connect() directly to reuse the session.
async function extract(opts = {}) {
  if (opts.launch) opts = { ...opts, port: await launch(opts) };
  const session = await connect(opts);
  try {
    return await session.extract(opts);
  } finally {
    await session.close();
  }
}

module.exports = {
  // Browser control for a model, in OpenAI's tool schema.
  openBrowser,        // → Browser { tools, toolsFor(format), observe(), call(toolCall), toFront(), stepBack(), close() }
  toolDefinitions,    // the tool definitions on their own, without opening a browser

  // Reading a page without acting on it.
  connect,
  extract,

  // The project's own Chrome.
  launch,
  isRunning,

  // The classes behind openBrowser() and connect(), for instanceof and typing.
  Browser,
  Session,
  DialogOpenError,    // what Session.extract() rejects with while the page shows a dialog

  ConfigError,
  // Loaded on first use: preflight carries interactive setup code.
  get PreflightError() { return require('./lib/preflight').PreflightError; },
};
