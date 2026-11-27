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

The listing says what a control is and what state it is in — a ticked box, a
pressed toggle, what a closed dropdown offers, which field takes several lines —
and it includes what is inside frames from the same site, in place. What it
cannot describe (a chart on a canvas, a video, a PDF, a frame from another site)
it lists as an unreadable region the model can take a screenshot of.

## Why real input

Modern sites do not need to "solve AI" to block browser agents. They just need
to notice the harness: headless hints, WebDriver flags, synthetic input,
extension residue, strange timing, DOM mutation.

Browser Agent uses the Chrome you already have and sends every click, keystroke
and wheel scroll through the OS's own trusted input path — `CGEventPost` on
macOS, XTEST on Linux — the same channel used by real mouse and keyboard
hardware. There is no synthetic-input mode to fall back to. The driver humanizes
movement and typing, sends input only to the one Chrome it was started for, and
pauses while you use the machine.

From the site's side, the important parts look boring:

- real Chrome
- trusted click and key events
- no `navigator.webdriver`
- no Playwright or Puppeteer runtime
- no script injected to read the page

No anti-detection claim is absolute.

## Try it

Prerequisites:

- Node.js 22 or newer
- Google Chrome or Chromium
- macOS, or Linux in an X11 session (not Wayland) — input is real, so it needs a
  real desktop that is awake and unlocked

```bash
git clone https://github.com/Taylor-Bayouth/browser-agent.git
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

- builds the `browser-input` helper, the driver every mouse and keyboard
  action goes through, from the source in this checkout
  - macOS: needs the Xcode command-line tools (`xcode-select --install`). On a
    Mac without them, setup offers a signed helper from GitHub Releases instead;
    it is used only if Apple's signature check says this project signed it and
    it is the version this code expects
  - Linux: needs a C compiler and the X11 development headers
- checks OS input permission
  - macOS: requests Accessibility permission and opens the correct System
    Settings pane; grant access, then re-run if macOS has not reported it yet
  - Linux: verifies it is an X11 session with a reachable display
- launches regular Chrome with an isolated profile at `~/.browser-agent/profile`
  and brings it to the front

The native helper binary is not committed to git; `native/*/browser-input/bin/`
is a local build/download output. To build it yourself on macOS:

```bash
xcode-select --install
bash native/macos/browser-input/build.sh
```

Each helper reports a build version; preflight rebuilds an outdated one on its
own, and the executor refuses to run with one. Bump `DRIVER_VERSION` in both
native sources and in `lib/driver.js` together whenever the helper's behavior or
protocol changes.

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
| `click` | Real mouse click on a node, aimed at where it is now. Refuses if it is gone, off the page or covered. On a dropdown, opens its choices and says how to pick one. |
| `type` | Clicks a field, then types into it key by key. Replaces by default; `submit` presses Enter. A line break is the Enter key, so text with line breaks needs a multi-line field. |
| `press` | One key: Enter, Tab, Escape, Backspace, Space, arrows, Home, End, PageUp, PageDown. |
| `scroll` | Real wheel scroll: up, down, left, right. |
| `navigate` | Loads a URL (http and https only; local and private addresses only when allowed). |
| `back` | The browser Back button. |
| `wait` | Pauses for an animation or a slow update. |
| `read_text` | The full text of one node (listing lines are shortened). |
| `take_screenshot` | Saves a picture of the page or of one node; offered to the host as `result.image`. |
| `get_files` | Lists downloadable files linked on the page. |
| `save_file` | Downloads a file, or the original of an image line, to disk. Says so when a web page came back instead of the file. |

Screenshots and downloads are written to `output/` (or `outputDir`).

## Platforms

Browser Agent has one input path: the `browser-input` driver. Every click,
keystroke and wheel scroll is posted by the operating system, never synthesized
over the DevTools connection.

| Platform | Input channel | Status |
|---|---|---|
| macOS | `CGEventPost` | supported — needs Accessibility permission |
| Linux, X11 session | `XTEST` | supported; see the note below |
| Linux, Wayland session | — | not supported, Xwayland included: XTEST does not reach the desktop there |
| Windows | — | not supported |

Because the input is real, it needs a real desktop: the browser-agent Chrome must
be the frontmost app on a screen that is awake and unlocked. A running screen
saver counts as locked. Input pauses while that Chrome is in the background or
while you are using the mouse or keyboard, and resumes on its own.

Input is tied to one process. The session asks Chrome for its own process id,
and every click, key and scroll carries it: the executor waits for that process
to be frontmost, and the driver checks again at the instant it sends — and, for
a click or scroll, that the window under the pointer belongs to it. Another
Chrome that happens to be in front, your everyday one included, does not count.

The Linux driver's logic is tested against a stand-in for X11
(`test/driver.test.js`), which runs on any machine. That is not the same as
having been run on a Linux desktop; expect to verify it there. On Linux, Chrome must run as an X
client (the default); launching it with `--ozone-platform=wayland` bypasses X11,
so input cannot reach it.

Reading the page uses Chrome DevTools Protocol, and so do three actions that are
not mouse or keyboard input: loading a URL (the address-bar typing you see is
cosmetic), going back in history, and scrolling a click target into view.

## Configuration

Defaults live in `lib/config.js`, and nowhere else; `browser-agent.config.json`
in the working directory overrides them, and `openBrowser({ config })` overrides
both. The file shipped in this repo lists every setting with its default. There
are settings for how the page is read (`page`, `view`), for the driver
(`executor`), for screenshots, and for where files go (`output`). There are no
model settings. The full table is in [`DESIGN.md`](DESIGN.md).

Two settings name a program to run — `executor.binPath` and
`chrome.executablePath`. From a settings file that is merely found in the
working directory they are honored only if the file and its folder belong to you
and nobody else can write to them. A file you name with `BROWSER_AGENT_CONFIG`
is taken as yours.

`page.allowLocalAddresses` is off by default: `navigate` and `save_file` refuse
addresses on this computer and its network (`localhost`, `192.168.x.x`, …), and
a local page reached through a link is not shown to the model. Turn it on to
work on a site you run locally.

## Security and trust

Browser Agent lets a model drive a browser. Treat both the page and the model as
untrusted.

Guardrails today:

- dedicated Chrome profile at `~/.browser-agent/profile`
- navigation and file saving reject everything but http and https (and `data:`
  for saving), and — unless you allow them — addresses on this computer and its
  network, judged by where a name actually leads
- Chrome is started without `--remote-allow-origins`, so a web page cannot
  connect to the debugging port
- what is typed in a password field never reaches the model: fields of type
  password, fields the page marks as a password, and fields drawn as dots
- reading the page, screenshots, file discovery and downloads inject no script
  and change nothing in the page. The only JavaScript ever evaluated is two
  read-only checks: `document.readyState` while waiting for a load, and
  `window.devicePixelRatio` on Linux
- input goes only to the Chrome the session is connected to, identified by its
  process: it must be the frontmost app and own the window under the pointer,
  checked by the driver itself as each event is sent; input pauses while the
  human is actively using the machine
- a ref is only accepted against the listing it came from
- downloaded file names are reduced to a plain name inside the output directory
- the model is told a saved file's name, never its location on your disk
- `output/` is local and git-ignored

Things it does not do for you:

- Prompt injection is not solved. Page text is data, but a model may still obey
  it; say so in your system prompt (the example does) and do not hand an
  unattended browser high-stakes accounts.
- Chrome's debugging port is open on localhost while it runs. Any program on the
  same machine can connect to it and control that browser.
- The local-address rule covers the addresses given to `navigate` and
  `save_file`, and keeps the model from reading a local page it reached some
  other way. It does not stop the request a link or a redirect makes on the way
  there.

## Tests

```bash
npm test             # no browser, no model, no real input
npm run launch       # start the browser-agent Chrome (for the real-input test)
npm run test:e2e     # page reading in a hidden Chrome, then real mouse and keyboard
npm run test:input   # the real mouse-and-keyboard test alone
```

`npm test` runs the real executor against a fake driver, the page reader against
canned browser data, and the Linux driver's logic against a stand-in for X11. The
page-reading browser tests start their own hidden Chrome on a throwaway profile
and touch nothing you have open. The real-input test (`test/input.test.js`)
checks that clicks, typing, key presses and scrolling physically reach a page —
also at 125% zoom, inside a frame, and on a button half cut off by the window's
edge — and that the driver refuses input meant for an app that is not in front.
It skips with a reason when the driver, the permission, Chrome, or an awake
screen is missing.

## Contributing

Good places to push:

- Linux Wayland support in the input driver (it currently requires an X11 session)
- reading and acting inside frames from other sites (same-site frames are read)
- more examples: other clients, the Responses API, agent frameworks
- better detector-facing measurements for humanized input

Full contracts live in [`DESIGN.md`](DESIGN.md).

MIT.
