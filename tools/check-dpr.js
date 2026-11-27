'use strict';

// Quick DPR sanity check. Run with:
//   BROWSER_AGENT_DEBUG_COORDS=1 node tools/check-dpr.js
//
// Expects Chrome on port 9222 (`npm run launch` first).
// Navigates to example.com and dumps the bounds scale logged by extract.js.

// ../ — this script lives in tools/; the library is at the repo root.
const { connect } = require('../index');
const { waitUntilLoaded } = require('../lib/executors/page');

(async () => {
  const session = await connect({ port: 9222 });
  try {
    await session.client.Page.navigate({ url: 'https://example.com' });
    await waitUntilLoaded(session.client);
    await session.extract({ format: 'lean' });
  } finally {
    await session.close();
  }
})().catch(err => { console.error(err); process.exit(1); });
