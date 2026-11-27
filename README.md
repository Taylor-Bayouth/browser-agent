# Browser Agent

**Regular Chrome. A page your model can read. Real mouse and keyboard.**

Browser Agent is browser control for AI models, and nothing else. It reads a
live Chrome page into a compact listing, describes what it can do as
OpenAI-style tool definitions, and carries out the tool calls a model sends back
with OS-level input.

It does not connect to a model. You bring the model — OpenAI, a local Ollama,
anything that speaks OpenAI's function-calling schema, or an agent framework —
and pass three kinds of objects through: tool definitions out, tool calls in,
tool answers out.

```js
const { openBrowser } = require('browser-agent');

const browser = await openBrowser();
const page = await browser.observe();        // what the model reads
// → give `browser.tools` and `page.text` to your model, get tool calls back
const result = await browser.call(toolCall); // real click, real keys
messages.push(result.message);               // the answer, ready to send back
```

## What the model sees

Not the raw DOM, and not a screenshot every turn. A small, deterministic listing
of what is on screen, in reading order:

```text
URL: https://github.com/trending/javascript
Title: Trending JavaScript repositories
Viewport: 1280x800, scrolled 0/5200px (0%, at top, more below)

Refs (valid only until your next action):
[@t7]   heading     "Trending JavaScript repositories"
[@e14]  link        "facebook / react"
[@t18]  StaticText  "The library for web and native user interfaces."
[@t23]  StaticText  "230,000"
[@r2]   image       640×320 — unreadable; take_screenshot @r2 to read
```

Then it acts on refs. Click `@e14`. Read `@r2`. Save the PDF.

## Why real input

Modern sites do not need to "solve AI" to block browser agents. They just need
to notice the harness: headless hints, WebDriver flags, synthetic input,
extension residue, strange timing, DOM mutation.

Browser Agent uses the Chrome you already have and sends every click, keystroke
and wheel scroll through the OS's own trusted input path — `CGEventPost` on
macOS, XTEST on Linux — the same channel used by real mouse and keyboard
hardware. There is no synthetic-input mode to fall back to. The driver humanizes
movement and typing, refuses to type into the wrong foreground app, and pauses
while you use the machine.

From the site's side, the important parts look boring:

- real Chrome
- trusted click and key events
- no `navigator.webdriver`
- no Playwright or Puppeteer runtime
- no script injected to read the page

No anti-detection claim is absolute.

## Try it

Prerequisites:

- Node.js 18 or newer for the library; Node.js 22 or newer for the example
  (OpenAI's client library requires it)
- Google Chrome or Chromium
- macOS, or Linux with an X11/Xwayland session — input is real, so it needs a
  real desktop that is awake and unlocked

```bash
git clone https://github.com/taylorbayouth/browser-agent.git
cd browser-agent
npm install
```

Watch a model drive the browser:

```bash
node examples/openai/agent.js "Go to github.com/trending/javascript and tell me \
the top three repositories."
```

It asks for a model id and an API key, then you see each step as it happens.
Both can also be set in `.env` (see `.env.example`). To use a local model
instead, point it at any OpenAI-compatible server:

```bash
OPENAI_BASE_URL=http://127.0.0.1:11434/v1 OPENAI_MODEL=<a model that can call tools> \
  node examples/openai/agent.js "…"
```

The example is about 200 lines and is the only code in the repo that talks to a
model. Read [`examples/openai/`](examples/openai/) to see the whole wiring.

The first run sets the machine up:

- installs the `browser-input` helper, the driver every mouse and keyboard
  action goes through
  - macOS: offers the notarized helper from GitHub Releases, or builds from
    source with Xcode command-line tools
  - Linux: builds the X11 helper from source
- checks OS input permission
  - macOS: requests Accessibility permission and opens the correct System
    Settings pane; grant access, then re-run if macOS has not reported it yet
  - Linux: verifies an X11/Xwayland display is reachable
- launches regular Chrome with an isolated profile at `~/.browser-agent/profile`
  and brings it to the front

The native helper binary is not committed to git; `native/*/browser-input/bin/`
is a local build/download output. To build it yourself on macOS:

```bash
xcode-select --install
bash native/macos/browser-input/build.sh
```

Each helper reports a build version, and preflight refreshes an outdated one on
its own. Bump `DRIVER_VERSION` in both native sources and
`EXPECTED_DRIVER_VERSION` in `lib/preflight.js` together whenever the helper's
input behavior changes.

If Chrome is installed somewhere unusual, set `BROWSER_AGENT_CHROME_PATH` or
`chrome.executablePath` in `browser-agent.config.json`.

## Use it from your own code

```js
const OpenAI = require('openai');
const { openBrowser } = require('browser-agent');

const client = new OpenAI();
const browser = await openBrowser();

const first = await browser.observe();
const messages = [
  { role: 'system', content: 'You control a browser with the tools provided. Answer in plain text when done.' },
  { role: 'user', content: `${task}\n\nThe browser currently shows:\n\n${first.text}` },
];

for (;;) {
  const { choices } = await client.chat.completions.create({ model, messages, tools: browser.tools });
  const reply = choices[0].message;
  if (!reply.tool_calls?.length) { console.log(reply.content); break; }
  messages.push(reply);
  for (const call of reply.tool_calls) {
    const result = await browser.call(call);   // result.content already holds the new page
    messages.push(result.message);
  }
}
await browser.close();
```

| | |
|---|---|
| `openBrowser(opts)` | Sets up, connects, starts the driver. Options: `port`, `url`, `preflight`, `session`, `config`, `outputDir`, `pageInResults`. |
| `browser.tools` | Tool definitions in Chat Completions format. `browser.toolsFor('responses')` for the Responses API. |
| `browser.observe()` | Reads the page now: `{ url, title, viewport, listing, briefHash, text }`. |
| `browser.call(toolCall)` | Carries out one tool call: `{ ok, name, summary, content, message, page, image?, file? }`. |
| `browser.close()` | Stops the driver and closes the connection it opened. |

Things worth knowing:

- **The answer already contains the new page.** After any action that can change
  the page, `result.content` is `ok: …` followed by the fresh listing, so a plain
  tool-calling loop needs no extra glue. `result.summary` is the outcome without
  the listing; keep just that for older steps if you manage your own context
  (the example does). Pass `pageInResults: false` to get short answers and call
  `observe()` yourself.
- **Mistakes come back as answers, not exceptions.** A wrong ref, bad JSON, an
  unknown tool or a covered button is an `ok: false` result worded for the model
  to act on. Only two things throw: a fatal driver problem, and a call on a
  controller you have closed.
- **One call at a time.** There is one mouse and one keyboard, so calls run in
  the order you make them, even if you start several at once.
- **Refs never get reused.** Once a newer listing has been read, a ref from an
  older one is refused, even if the model sent several calls together. A model
  cannot click the wrong thing because a number was recycled.
- **Both OpenAI formats are accepted.** A Chat Completions call gets a
  `{ role: 'tool', … }` answer; a Responses API call gets a
  `{ type: 'function_call_output', … }` answer.

`toolDefinitions()` returns the tool definitions without opening a browser.
`connect()` and `extract()` read a page without acting on it.

## The tools

| Tool | What it does |
|---|---|
| `read_page` | The current page listing. |
| `click` | Real mouse click on a node. Checks first that nothing is covering it. |
| `type` | Clicks a field, then types into it key by key. Replaces by default; `submit` presses Enter. |
| `press` | One key: Enter, Tab, Escape, Backspace, Space, arrows, Home, End, PageUp, PageDown. |
| `scroll` | Real wheel scroll: up, down, left, right. |
| `navigate` | Loads a URL (http and https only). |
| `back` | The browser Back button. |
| `wait` | Pauses for an animation or a slow update. |
| `read_text` | The full text of one node (listing lines are shortened). |
| `take_screenshot` | Saves a picture of the page or of one node; offered to the host as `result.image`. |
| `get_files` | Lists downloadable files linked on the page. |
| `save_file` | Downloads a file, or the original of an image line, to disk. |

Screenshots and downloads are written to `output/` (or `outputDir`).

## Platforms

Browser Agent has one input path: the `browser-input` driver. Every click,
keystroke and wheel scroll is posted by the operating system, never synthesized
over the DevTools connection.

| Platform | Input channel | Status |
|---|---|---|
| macOS | `CGEventPost` | supported — needs Accessibility permission |
| Linux, X11 or Xwayland | `XTEST` | supported |
| Linux, native Wayland | — | not supported: XTEST is a no-op there |
| Windows | — | not supported |

Because the input is real, it needs a real desktop: Chrome must be the frontmost
window on a screen that is awake and unlocked. A running screen saver counts as
locked. Input pauses while Chrome is in the background or while you are using
the mouse or keyboard, and resumes on its own. On Linux, Chrome must run as an X
client (the default); launching it with `--ozone-platform=wayland` bypasses X11,
so input cannot reach it.

Reading the page uses Chrome DevTools Protocol, and so do three actions that are
not mouse or keyboard input: loading a URL (the address-bar typing you see is
cosmetic), going back in history, and scrolling a click target into view.

## Configuration

Defaults live in `lib/config.js`; `browser-agent.config.json` in the working
directory overrides them, and `openBrowser({ config })` overrides both. There
are settings for how the page is read (`page`, `view`), for the driver
(`executor`), for screenshots, and for where files go (`output`). There are no
model settings. The full table is in [`DESIGN.md`](DESIGN.md).

## Security and trust

Browser Agent lets a model drive a browser. Treat both the page and the model as
untrusted.

Guardrails today:

- dedicated Chrome profile at `~/.browser-agent/profile`
- navigation and file saving reject everything but http and https (and `data:`
  for saving)
- reading the page, screenshots, file discovery and downloads inject no script
  and change nothing in the page. The only JavaScript ever evaluated is two
  read-only checks: `document.readyState` while waiting for a load, and
  `window.devicePixelRatio` on Linux
- the input driver only sends input when Chrome is frontmost, and pauses while
  the human is actively using the machine
- a ref is only accepted against the listing it came from
- downloaded file names are reduced to a plain name inside the output directory
- the model is told a saved file's name, never its location on your disk
- `output/` is local and git-ignored

Things it does not do for you:

- Prompt injection is not solved. Page text is data, but a model may still obey
  it; say so in your system prompt (the example does) and do not hand an
  unattended browser high-stakes accounts.
- The frontmost check accepts any Chrome. If your everyday Chrome is open in the
  same login session, make sure the agent's window is the one in front.
- Chrome's debugging port is open on localhost while it runs. Anything on the
  same machine can connect to it.

## Tests

```bash
npm test             # unit tests: no browser, no model, no real input
npm run launch
npm run test:e2e     # reads a live Chrome, then moves the real mouse and keyboard
```

The unit tests run the real executor against a fake driver. The real-input test
(`test/input.test.js`) checks that clicks, typing, key presses and scrolling
physically reach a page, and skips with a reason when the driver, the
permission, Chrome, or an awake screen is missing.

## Contributing

Good places to push:

- Linux Wayland support in the input driver (it currently requires X11/Xwayland)
- reading and acting inside cross-origin iframes
- more examples: other clients, the Responses API, agent frameworks
- better detector-facing measurements for humanized input

Full contracts live in [`DESIGN.md`](DESIGN.md).

MIT.
