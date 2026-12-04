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

Refs (a ref keeps naming the same thing while it is on the page):
[@t7] heading "Trending JavaScript repositories"
[@e14] link "facebook / react" -> /facebook/react
[@t18] "The library for web and native user interfaces."
[@t23] "230,000"
[@t24] image "React logo"
[@r2] image 640×320 — unreadable; take_screenshot @r2 to read
```

Then it acts on refs. Click `@e14`. Read `@r2`. Save the PDF.

Every line is written as tightly as it can be without losing what the model
needs, because the listing is read again on every step: plain text carries no
role word, a link to the same site is shown by its path (`navigate` takes such
a path back), and an image the page shows is listed where it is, by its
description. The page's image *files* — their addresses, hidden images, other
sizes — are listed by `get_files` when the model asks.

A ref stays with its element: the link that is `@e14` now is `@e14` in every
later listing, for as long as it is on the page and says the same thing. A new
page gets new refs, and a number is never used twice.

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
and wheel scroll through the OS's own trusted input path — macOS's
`CGEventPost`, the same channel used by real mouse and keyboard hardware. There is no synthetic-input mode to fall back to. The driver humanizes
movement and typing, sends input only to the one Chrome it was started for, and
pauses while you use the machine.

From the site's side, the important parts look boring:

- real Chrome
- trusted click and key events
- no `navigator.webdriver`
- no Playwright or Puppeteer runtime
- no script injected to read the page; the one that tells when the page has
  settled runs where the page's own scripts cannot see it

No anti-detection claim is absolute.

## Try it

Prerequisites:

- Node.js 22 or newer
- Google Chrome or Chromium
- macOS — input is real, so it needs a real desktop that is awake and unlocked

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

If you are signed in to anything in the agent's Chrome, add `--private-window`:
the model then works in a window of its own, with none of those sign-ins,
cookies or history.

The example is about 200 lines and is the only code in the repo that talks to a
model. Read [`examples/openai/`](examples/openai/) to see the whole wiring.

The first run sets the machine up:

- builds the `browser-input` helper, the driver every mouse and keyboard
  action goes through, from the source in this checkout. That needs the Xcode
  command-line tools (`xcode-select --install`). On a Mac without them, setup
  offers a signed helper from GitHub Releases instead; it is used only if
  Apple's signature check says this project signed it and it is the version
  this code expects
- checks OS input permission: requests Accessibility permission and opens the
  correct System Settings pane; grant access, then re-run if macOS has not
  reported it yet
- launches regular Chrome with an isolated profile at `~/.browser-agent/profile`,
  brings it to the front, and makes its window fill the screen (turn that off
  with `executor.maximizeChromeOnStart: false`)

The native helper binary is not committed to git; `native/macos/browser-input/bin/`
is a local build/download output. To build it yourself:

```bash
xcode-select --install
bash native/macos/browser-input/build.sh
```

The helper reports a build version; preflight rebuilds an outdated one on its
own, and the executor refuses to run with one. Bump `DRIVER_VERSION` in
`native/macos/browser-input/main.swift` and in `lib/driver.js` together whenever
the helper's behavior or protocol changes.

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
| `openBrowser(opts)` | Sets up, connects, starts the driver. Options: `port`, `url`, `preflight`, `session`, `config`, `outputDir`, `pageInResults`, `privateWindow`. |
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
| `hover` | Moves the real pointer onto a node and leaves it there, without clicking: for menus and tips that open on hover. |
| `upload_file` | Clicks a file field (or the button that opens the file chooser) and gives it a file from the upload folder. Off until `upload.dir` is set. |
| `type` | Clicks a field, then types into it key by key. Replaces by default; `submit` presses Enter. A line break is the Enter key, so text with line breaks needs a multi-line field. |
| `press` | One key, or a combination: Enter, Tab, Escape, Backspace, Space, arrows, Home, End, PageUp, PageDown or one character, with Shift, Control, Option or Command held. Combinations that are commands to Chrome or the Mac (quit, close, paste…) are refused. |
| `answer_dialog` | Answers the alert, confirmation, question or "leave this page?" the page is showing, with the real keyboard. While one is open, the page cannot be read or used. |
| `scroll` | Real wheel scroll: up, down, left, right. With a ref, the frame or the scrolling box under that node scrolls instead of the page. |
| `navigate` | Loads a URL, or a path on the current site as the listing shows links (http and https only; local and private addresses only when allowed). Stops at a "leave this page?" question. |
| `back` | The browser Back button. |
| `list_tabs` | The open tabs, by number; the one being read is marked. |
| `switch_tab` | Reads and acts on another tab from now on, and brings it to the front. |
| `close_tab` | Closes a tab. The last one is not closed. |
| `wait` | Pauses for an animation or a slow update. |
| `read_text` | The full text of one node (listing lines are shortened). |
| `take_screenshot` | Saves a picture of the page or of one node; offered to the host as `result.image`. |
| `get_files` | Lists the downloadable files linked on the page, and the image files it uses (`@v` refs). |
| `save_file` | Downloads a file, or the original of an image (an image line of the listing, or an image file from `get_files`), to disk. Says so when a web page came back instead of the file. |

Screenshots and downloads are written to `output/` (or `outputDir`).

## Platform

macOS only. Browser Agent has one input path: the `browser-input` driver, a
small macOS program. Every click, keystroke and wheel scroll is posted by the
operating system (`CGEventPost`), never synthesized over the DevTools
connection. It needs Accessibility permission. No other operating system is
supported.

Because the input is real, it needs a real desktop: the browser-agent Chrome must
be the frontmost app on a screen that is awake and unlocked. A running screen
saver counts as locked. Input pauses while that Chrome is in the background or
while you are using the mouse or keyboard, and resumes on its own.

Input is tied to one process. The session asks Chrome for its own process id,
and every click, key and scroll carries it: the executor waits for that process
to be frontmost, and the driver checks again at the instant it sends — and, for
a click or scroll, that the window under the pointer belongs to it. Another
Chrome that happens to be in front, your everyday one included, does not count.
If another app's window, such as a system alert, lies over the spot while Chrome
is in front, the action stops and its answer names that app instead of waiting
behind it.

Reading the page uses Chrome DevTools Protocol, and so do three actions that are
not mouse or keyboard input: loading a URL (a page cannot see the address bar,
so nothing is typed there), going back in history, and scrolling a click target into view.

## Configuration

Defaults live in `lib/config.js`, and nowhere else; `browser-agent.config.json`
in the working directory overrides them, and `openBrowser({ config })` overrides
both. The file shipped in this repo lists every setting with its default. There
are settings for how the page is read (`page`, `view`), for the driver
(`executor`), for screenshots, and for where files go (`output`). There are no
model settings. The full table is in [`DESIGN.md`](DESIGN.md).

Five settings are taken only from a settings file that is yours: the two that
name a program to run (`executor.binPath`, `chrome.executablePath`), the folder
files are written to (`output.dir`), the switch for local addresses
(`page.allowLocalAddresses`), and the folder files may be uploaded from
(`upload.dir`; uploading is off until it is set, and only files in that folder
can be given to a page). From a settings file that is merely found in the
working directory they are honored only if the file and its folder belong to you
and nobody else can write to them; otherwise they are ignored, with a warning.
A file you name with `BROWSER_AGENT_CONFIG` is taken as yours.

`page.allowLocalAddresses` is off by default: `navigate` and `save_file` refuse
addresses on this computer and its network (`localhost`, `192.168.x.x`, …), and
a local page reached through a link is held back: it is not shown to the model,
and until the browser has left it only `navigate`, `back`, `wait` and
`read_page` run — no screenshot, no file list, no typing or scrolling. A frame
at such an address inside an ordinary page is not read either. Turn the setting
on to work on a site you run locally.

## Security and trust

Browser Agent lets a model drive a browser. Treat both the page and the model as
untrusted.

Guardrails today:

- dedicated Chrome profile at `~/.browser-agent/profile`
- `openBrowser({ privateWindow: true })` works in a window of its own, with none
  of the sign-ins, cookies or history of the other windows in that Chrome: use it
  when you are signed in to anything there, since everything the model reads goes
  to whoever runs the model. Only that window's tabs can be listed, switched to or
  followed, and the window goes when the controller is closed
- navigation and file saving reject everything but http and https (and `data:`
  for saving), and — unless you allow them — addresses on this computer and its
  network, judged by where a name actually leads
- Chrome is started without `--remote-allow-origins`, so a web page cannot
  connect to the debugging port
- what is typed in a password field never reaches the model: fields of type
  password, fields the page marks as a password, and fields drawn as dots
- reading the page, screenshots, file discovery and downloads inject no script
  and change nothing in the page. The only script that runs is the watcher that
  tells when the page has come to rest after an action: it runs in an isolated
  world, which shares the page's document but not its scripts, so the page
  cannot see it, and it only observes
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
canned browser data, and asks the built driver its read-only questions. The
page-reading browser tests start their own hidden Chrome on a throwaway profile
and touch nothing you have open. The real-input test (`test/input.test.js`)
checks that clicks, typing, key presses and scrolling physically reach a page —
also at 125% zoom, inside a frame, and on a button half cut off by the window's
edge — and that the driver refuses input meant for an app that is not in front.
It skips with a reason when the driver, the permission, Chrome, or an awake
screen is missing.

## Contributing

Good places to push:

- reading and acting inside frames from other sites (same-site frames are read)
- more examples: other clients, the Responses API, agent frameworks
- better detector-facing measurements for humanized input

Full contracts live in [`DESIGN.md`](DESIGN.md).

MIT.
