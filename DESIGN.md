# Browser Agent — Design

This document captures the architecture, contracts, and conventions of Browser Agent: the pipeline that turns a live Chrome tab into something a model can read, and a model's tool calls into real mouse and keyboard input.

**Status.** A working design doc. Decisions here are settled unless explicitly marked deferred. It is the single source of truth for cross-module contracts and should be updated as the design evolves.

---

## Scope

Browser Agent is **browser control and nothing else**. It does three things:

1. **Reads** a page into a compact, deterministic text listing with refs.
2. **Describes** its actions as tool definitions in OpenAI's function-calling schema.
3. **Carries out** tool calls in that schema, through an OS-level input driver.

It does **not** connect to a model, choose a model, hold an API key, plan a task, keep a memory of a run, or write a report. Whatever runs the model — an OpenAI client, a compatible local server, an agent framework — lives outside this repo and passes tool definitions, tool calls and tool answers through. The one place in the repo that talks to a model is the example in [`examples/openai/`](examples/openai/), which exists to show the wiring.

Earlier versions carried a full agent: four provider connectors, a task loop with stuck detection, an up-front plan, reflection turns and a report writer. All of that was removed. Two unit tests keep it out: no script in `lib/`, `tools/` or the repo root may load a model client or name a model endpoint, and no script in `lib/`, `tools/`, `examples/` or the repo root may use CDP's `Input` domain.

---

## Goals

1. **Componentized pipeline.** Each stage is a pure function (or async equivalent) with typed inputs and outputs. Stages communicate via JSON-serializable artifacts, so any stage can be swapped, replayed, logged or tested alone.
2. **Model-agnostic by construction.** The interface is OpenAI's tool schema, the de facto common format. Nothing in the core knows which model is on the other side.
3. **Real input only.** Every mouse and keyboard action goes through the OS, never through the DevTools connection.
4. **Determinism wherever possible.** Listings and hashes are deterministic, so an unchanged page reads the same every time.

---

## Architecture

```
┌──────────┐   ┌──────────┐   ┌──────────┐   ┌─ ─ ─ ─ ─ ┐   ┌──────────┐   ┌──────────┐
│ Connect  │──▶│ Extract  │──▶│  Reduce  │──▶   a model   ──▶│ Validate │──▶│ Execute  │
│  (CDP)   │   │ (input)  │   │ (listing)│   │ (outside) │   │ (refs)   │   │ (driver) │
└──────────┘   └──────────┘   └──────────┘   └─ ─ ─ ─ ─ ┘   └──────────┘   └──────────┘
                    ▲                                                            │
                    └────────── settle + read the page again ────────────────────┘
```

| Stage | Input | Output | Module |
|---|---|---|---|
| Connect | port, target hints | `Session` | [lib/connect.js](lib/connect.js) |
| Extract | `Session`, opts | `Brief` | [lib/extract.js](lib/extract.js) |
| Reduce | `Brief` | page listing | [lib/reduce.js](lib/reduce.js), [lib/observe.js](lib/observe.js) |
| *(a model, outside)* | listing + tool definitions | tool calls | — |
| Validate | `Action`, `Brief.lookup` | checked `Action` or an error | [lib/validate.js](lib/validate.js) |
| Execute | `Action`, `Session` | `Observation` | [lib/execute.js](lib/execute.js) + [lib/executors/os.js](lib/executors/os.js) |
| Controller | tool call | tool answer | [lib/browser.js](lib/browser.js), [lib/tools.js](lib/tools.js) |

`lib/actions.js` (the action registry) is shared by the validator, the executor and the tool definitions. `lib/browser.js` is the one object a host uses; everything else is reachable through it.

---

## The host-facing API (`lib/browser.js`)

```js
const { openBrowser } = require('browser-agent');

const browser = await openBrowser();           // setup + connect + start the driver
browser.tools                                  // OpenAI Chat Completions tool definitions
browser.toolsFor('responses')                  // …or Responses API format
const page   = await browser.observe();        // { url, title, viewport, listing, briefHash, text }
const result = await browser.call(toolCall);   // { ok, name, summary, content, message, page, image?, file? }
await browser.close();
```

- **`observe()`** reads the page now and returns it rendered for a model. `text` (a three-line header plus the ref listing) is ready to put in a message.
- **`call(toolCall)`** carries out one tool call and returns the answer:
  - `message` — the object to send back to the model, in the call's own format (`{ role: 'tool', tool_call_id, content }` or `{ type: 'function_call_output', call_id, output }`).
  - `content` — the text in it: `ok: …` or `error: …`, followed by the fresh page listing when one is included.
  - `summary` — the outcome without the page listing. A host that manages its own context keeps only this once a newer listing has made the old one redundant (the example does exactly that). It is one line for most actions and several for `read_text` and `get_files`, whose outcome *is* the text.
  - `page` — the fresh observation, when one was taken.
  - `image` — `{ path, mimeType, base64 }` for `take_screenshot`; `file` — `{ path, filename, mimeType, size, sourceUrl }` for `save_file`. The text the model reads names the file but never its location: a local path carries the user name, and the model may be a remote service.
- **One at a time.** `call()` and `observe()` run in the order they were made, each after the previous one has finished, even if the host starts several together. There is one mouse and one keyboard; calls in flight together would interleave their input and check their refs against the same listing.
- **Errors.** Anything a model can fix — an unknown tool, bad JSON arguments, a ref that isn't on the page, a covered click target — is an `ok: false` result with wording written for the model. So is a page that cannot be read after an action and a file that cannot be written. None of these throw, so every tool call gets an answer. Two things do throw, and the host should stop on either: a *fatal* driver error (the driver died, or Chrome stayed out of the foreground past `executor.frontmostTimeoutMs`) — a model must not be allowed to retry input into whatever app took focus — and a call on a controller that has been closed.

### `page.inResults`

By default the result of every page-changing action already carries the fresh page listing, so a model never has to ask for it and a plain tool-calling loop with no custom glue works. Turn it off (`openBrowser({ pageInResults: false })`) to keep answers short and feed `observe()` output to the model yourself.

---

## Refs

Every line of a listing starts with a ref — `[@e12]` interactive element, `[@t7]` text, `[@r2]` unreadable region, `[@v1]` discovered image — and tool calls name their target by ref. A ref is only meaningful against the listing it came from. Three rules keep one from being applied to a listing it did not come from:

1. **Refs are unique for the life of the controller** (`RefSpace` in `lib/browser.js`). The extractor numbers refs from 1 in every snapshot, so `@e7` in one listing and `@e7` in the next can be different elements. The controller therefore renumbers: each snapshot that differs from the current one gets numbers that have never been issued before. A ref from an older listing is simply absent from the current one and is refused (`ref "@e7" is not on the current page…`). This is what makes batched tool calls safe — a model may send several calls at once, all written against one listing, and if the first changes the page the rest are refused rather than aimed at whatever now carries the same number. A snapshot identical to the current one (same `briefHash`) keeps its refs, so an unchanged page reads the same every time.
2. **Acting without re-reading expires refs.** If the page was acted on and *not* read again (`pageInResults` off), every ref-taking action is refused until `observe()` or `read_page`. Ref-less actions (`press`, `scroll`, `navigate`, `back`, `wait`) and ref-less reads still run, so "type into the field, then press Enter" works as two calls against one listing. Refs are marked expired *before* the input goes out, so a driver failure part-way through an action leaves them expired too.
3. **No ref before a listing.** A ref is refused until this controller has handed a listing to the host. Numbering starts again at 1 for every new controller, so a conversation should not be carried from one controller to the next without reading the page again.

**What the rules do not cover.** They are about which listing a ref belongs to, as far as the controller has read. They cannot see the page changing by itself between the read and the action — a redirect, a navigation that lands a moment after the listing was taken. At click time the executor resolves the ref against the live page; when the node is gone it currently falls back to the coordinates recorded in the snapshot (see *Open / deferred decisions*).

---

## Artifacts

Every artifact is a plain JSON object. Safe to log, persist, diff or replay.

### Brief

The output of `extract.js` (`schemaVersion: "2.0"`): one snapshot of the page, plus a content-derived `briefHash`.

```jsonc
{
  "schemaVersion": "2.0",
  "briefHash": "<sha256 of deterministic content>",   // added by lib/observe.js, not by the extractor
  "url": "...", "title": "...", "timestamp": "...",
  "viewport": { "width": …, "height": …, "scrollX": …, "scrollY": … },
  "elements": [ { "ref": "@e1", "role": "button", "name": "...", "bbox": [...] }, … ],
  "text":     [ { "ref": "@t1", "role": "heading", "name": "...", "level": 2, … }, … ],
  "regions":  [ { "ref": "@r1", "role": "canvas", "bbox": [...], "inViewport": true }, … ],
  "visualImages": [ { "ref": "@v1", "role": "image", "url": "https://…/hero.png", "width": …, "height": …, "alt": "…" }, … ],
  "lookup":   { "@e1": 1276, "@t1": 1419, "@r1": 1502, "@v1": "https://…/hero.png" },
  "stats":    { … }
}
```

`briefHash` (`computeBriefHash` in `reduce.js`) is computed over content: the url, the title, and each node's content. Timestamps, stats, `bbox` and the viewport are excluded, so two reads of an unchanged page produce the same hash.

#### The perception band (below-fold look-ahead)

When the controller extracts with `inViewportOnly`, the include/exclude filter is **not** the viewport — it is the *perception band*: the real viewport **plus one extra viewport-height of look-ahead below the fold** (`isInPerceptionBand` in `lib/extract.js`). `inViewport` stays the honest "actually on screen" flag; the band is only what governs membership in the brief.

The motive is one saved LLM turn. Without look-ahead, a target sitting just past the fold costs a full round-trip: the model can't see it, calls `scroll`, the page is read again, and only then does it act. Pulling one screen of below-fold content into the brief lets the model find that target on the first turn and act immediately.

Three properties keep this an addition, not a regression:

- **The viewport floor is never clipped.** The viewport is a strict subset of the band, so this can only *add* below-fold elements — it can never drop something the user can see. The `maxListingLines` cap in `reduce.js` is the pathological-page seatbelt; because it truncates in reading order it sheds the lowest (spill) lines first, leaving visible content protected.
- **The spill is one viewport-height, not a fixed element count.** A scroll reveals exactly one viewport-height of new content, so "one scroll of look-ahead" *is* one viewport-height by definition. An element-count cap can't express that — 60 elements is ~100px on a dense feed (saves no scroll) or thousands of px on a sparse page (overshoots). A height self-scales to the user's actual window (`viewport.height`, from the layout metrics).
- **The spill is downward-only.** A page is entered at the top and read top-to-bottom, so useful look-ahead is what comes next (below), never above. The band extends the bottom edge by `viewport.height` and leaves the top edge at the viewport.

A spilled element is genuinely off-screen (`inViewport:false`), so the hit-test (`DOM.getNodeForLocation`) cannot verify it yet — it shows as `unknown` in the debug overlay, and the executor still scrolls it into view (`clickablePoint` → `scrollIntoViewIfNeeded`) before clicking. The band governs what the model is *offered*, not what is *verified*: perception looks one screen ahead, but clickability is still proven at action time against the real viewport.

**Unreadable regions** (`regions`) are the parts of the page the accessibility tree can't describe: a rendered `<canvas>`, an `<img>` with no `alt`, an `<svg>` with no accessible name, a URL-backed CSS `background-image` used as content, or a **cross-origin `<iframe>`**. Their content (chart, map, scanned text, CAPTCHA, embedded login form, profile photo) isn't text in our tree, so it never appears in `elements`/`text`. `extract.js` reads them straight from the DOMSnapshot — tag + attributes + layout/computed styles — and emits a region for each rendered graphic that has **no accessible name** and is **not nested in a link/button** (those are control icons, already represented by the control). CSS backgrounds are included only when they are rendered, URL-backed, non-tiny, non-repeating, and not on/inside a control. This is a deterministic structural fact, not a heuristic about whether content is "missing": we report that a nameless graphic is painted here, and the model decides whether it matters.

The cross-origin iframe case uses the same report-the-fact principle. A cross-origin iframe is an out-of-process frame (OOPIF): its document runs in a different renderer, so it's absent from our single `captureSnapshot`, and its text/elements never reach the brief. We detect this structurally — DOMSnapshot's `nodes.contentDocumentIndex` points an `<iframe>` at its embedded document **only for same-process frames** (whose content we already extract); an `<iframe>` with no such index is cross-origin (or unloaded) and unreadable from the DOM. We surface it as an `iframe` region so the model can read it via a cropped screenshot — the composited capture already includes cross-origin pixels — without the full multi-target OOPIF stitching that per-element refs inside the frame would require. Only `<iframe>` is handled; legacy `<frame>`/`<frameset>` are out of scope.

Each region gets an `@r` ref and a `lookup` entry (like `@e`/`@t`), and renders in the page listing as an `[@rN]` line in reading order. The ref is accepted by `take_screenshot` (a picture of it) and by `save_file` (its original image, when it has a source URL); `click`/`type`/`read_text` reject `@r` at validation. When `take_screenshot` is given any ref (`@e`/`@t`/`@r`, all optional), the executor resolves it to that node's bbox and passes a `clip` to `Page.captureScreenshot` with `captureBeyondViewport:true`, so the capture is cropped to the element's DOM rectangle — exactly, with no model-supplied coordinates, even if the element is scrolled off-screen. With no ref, it captures the full viewport. A ref that is not on the page is refused by the validator; a ref whose node has no box gets a full-viewport capture, and the answer says it is of the visible page. Region *presence* (role only, not bbox) is included in `briefHash`, so a page gaining or losing a graphic counts as a change.

The capture encoding (`config.screenshot`) is tiered on this same ref/crop distinction. A model that reads images downscales them internally, so a lossless PNG wastes bytes, image tokens, and disk. A full-viewport look (no ref) tolerates heavy JPEG compression (`quality`, default 55); a cropped *read* (ref present — usually small text, chart labels, or a CAPTCHA) is effectively OCR where artifacts eat thin glyphs, so it uses a higher `croppedQuality` (default 92). The chosen mime/ext rides back on the observation so the saved file matches the bytes.


**Discovered images** (`visualImages`) are the page's image resources with a known URL — `<img>` sources and CSS backgrounds — listed with size, alt text and URL as `[@vN]` lines. `save_file` accepts an `@v` ref and downloads the original bytes.

### Page listing

What a model reads. No `lookup` (that stays with the snapshot, inside the controller). Deterministic ordering.

```
URL: https://example.com/page
Title: Page title
Viewport: 1280x800, scrolled 0/5200px (0%, at top, more below)

Refs (valid only until your next action):
[@t1]  heading     "Sign in"
[@t2]  label       "Email"
[@e1]  textbox     "Email"
[@r1]  image       640×320 — unreadable; take_screenshot @r1 to read
```

`reduce(brief, view)` builds the listing (config block `view`):

- **Interleaved by reading order.** Interactive elements (`[@e]`), text (`[@t]`) and unreadable regions (`[@r]`) are merged into one list sorted top-to-bottom, left-to-right (rows banded by ~10px, then by x), so a label sits next to the field it describes. Discovered images (`[@v]`) follow.
- **`view.includeText`** (default true) — interleave text nodes at all.
- **`view.maxTextChars`** (default 200) — truncate long names. `read_text` returns the full text of one node.
- **`view.dedupeText`** (default true) — collapse *consecutive* identical text nodes (reset by any element), so adjacent AX duplication is removed but spatially-separated repeats — e.g. per-row prices — are kept.
- **`view.maxListingLines`** (default 1000) — cap on lines; the listing says how many were cut.
- A trailing `↓` marks a node that is in the listing but below the current view (see the perception band above); acting on it scrolls there first.

Bboxes are used internally for reading order, clicking and cropped screenshots, but they are not shown in the listing and are not hashed.

`briefHash` is computed over content only (`computeBriefHash` in `reduce.js`): url, title, and per-node content. Timestamps, stats, `bbox` and the viewport are excluded, so re-reading an unchanged page yields the same hash.

### Action

One thing the model asked for, after its tool call has been parsed.

```jsonc
{ "kind": "action", "verb": "type", "ref": "@e3", "args": { "text": "hello" } }
```

### Observation

Outcome of one executed Action.

```jsonc
{
  "kind": "observation",
  "verb": "click",
  "ref": "@e3",
  "status": "ok",                // "ok" | "error"
  "error": null,                 // string when status === "error"
  "detail": { … },               // what the action produced, if anything
  "elapsedMs": 42,
  "settleMs": 180                // ms spent settling after dispatch
}
```

---

## Action registry (`lib/actions.js`)

The single source of truth. The validator, the executor and the tool definitions all read from it, so they cannot drift.

```js
type: {
  requiresRef: true,
  refType: ['e'],
  args: { text: 'string', clear: 'boolean?', submit: 'boolean?' },
  argDocs: { text: 'The text to type.', … },
  description: 'Click a field to focus it, then type into it with the real keyboard. …',
},
```

| Field | Meaning |
|---|---|
| `description` | What the action does, written for the model that will call it. |
| `requiresRef` / `optionalRef` | The action targets a node / accepts a ref but works without one. |
| `refType` | Allowed ref letters. Always an array. |
| `args` | Arg name → `'string' \| 'number' \| 'boolean'`; a trailing `?` marks it optional. |
| `argDocs`, `argEnums` | Per-arg description and allowed values, for the tool definition. Enums are matched without regard to case. |
| `changesPage` | `false` for actions that only read. After any other action the listing is stale. |
| `awaitChange` | `false` to re-read straight after the action instead of waiting for the page to differ (`wait`). |

Adding an action is one registry entry plus one handler in `lib/executors/os.js`. A unit test fails if either is missing.

### Action contracts

| Action | Effect | Notes |
|---|---|---|
| `read_page` | Return the current page listing | Answered by the controller from a fresh snapshot; never reaches the executor. |
| `click` | Real mouse click on the node's hit-region | Aims at the element's real hit polygon (`DOM.getContentQuads`), clamped to the visible viewport, instead of the raw bbox center — robust to large containers and multi-line links. Before pressing, `DOM.getNodeForLocation` verifies the aim point isn't covered by an unrelated overlay (modal, cookie wall); if every candidate point is covered the click is refused with a non-fatal error so the model can dismiss the overlay. Fails open if verification can't run. |
| `type` | Click the field, then type the string key by key | Replaces the field's value by default (click → select-all → type); `clear:false` appends. Clearing is gated to text-input roles, so a stray clear on a non-text element can't trigger a page-wide select-all. `submit:true` presses Enter afterwards. |
| `press` | Press one key at the current focus | `Enter`, `Tab`, `Escape`, `Backspace`, `Space`, the four arrows, `Home`, `End`, `PageUp`, `PageDown`. The tool uses DOM key names; `os.js` maps them to the driver's. |
| `scroll` | Real wheel scroll | `direction`: up, down, left, right. Optional `amount` in CSS pixels (default about 85% of the viewport). |
| `navigate` | Load a URL | http/https only. Not input — see *What still goes over CDP*. |
| `back` | Go back one history entry | Closes the tab instead when it has no history and other tabs are open. Not input. |
| `wait` | Sleep for `ms` | For *deliberate* pauses; capped at 30000. Settle still runs after every action — `wait` is not the settle mechanism. |
| `read_text` | Return a node's full text | Sends no input and runs no page JS: a node with an accessible name returns it; a nameless container is read via `DOM.getOuterHTML` and tag-stripped. The answer is capped at the size of a full listing (`view.maxListingLines × view.maxTextChars`). |
| `take_screenshot` | Capture the viewport, or one node when a ref is given | CDP `Page.captureScreenshot`; a ref crops to the node's DOM rectangle. The image is written to the output directory and offered to the host as `result.image`; its bytes never go into the text. |
| `get_files` | List downloadable file links | Scans `<a href>`/`<embed>`/`<object>`/`<iframe>` whose target looks like a file, using DevTools DOM reads only — no page JS. |
| `save_file` | Download bytes to disk | Takes a `url`, or the ref of an image line (`@v`, `@r`) to save its original. No page JS: `data:` decode → `Page.getResourceContent` (cached, exact) → `Network.loadNetworkResource` (cold, CSP-limited, without credentials). http/https/data only, 12 MB cap. See `lib/savefile.js`. |

---

## Tool interface (`lib/tools.js`)

`toolDefinitions(format)` generates one function definition per registry entry, with a JSON Schema for its arguments (`ref` plus the declared args, `required` for the non-optional ones, `enum` where the registry lists allowed values). `parseToolCall` reads a call; `toolAnswer` shapes the reply. Nothing here talks to a model.

OpenAI has two wire formats for the same thing, and both are supported:

| | `chat` — Chat Completions | `responses` — Responses API |
|---|---|---|
| definition | `{ type: 'function', function: { name, description, parameters } }` | `{ type: 'function', name, description, parameters, strict: false }` |
| call | `{ id, type: 'function', function: { name, arguments } }` | `{ type: 'function_call', call_id, name, arguments }` |
| answer | `{ role: 'tool', tool_call_id, content }` | `{ type: 'function_call_output', call_id, output }` |

`chat` is the default because it is the format compatible servers implement. `arguments` may be the JSON string OpenAI sends or an already-parsed object. `parseToolCall` never throws: a malformed call comes back with `error` set and its id and format recovered, so the controller can still answer it.

`strict` mode is not used: it requires every property to be listed as required, which optional arguments are not, and the validator checks arguments itself. Chat definitions simply leave the key out. The Responses API treats a function as strict when the key is missing, so those definitions carry `strict: false` explicitly.

`index.d.ts` types these shapes so that they are assignable to the official `openai` library's types in both directions (`tools: browser.tools`, `browser.call(call)`, `messages.push(result.message)`).

---

## Reading the page (`lib/observe.js`)

A snapshot is only worth reading once the page has caught up. Three waits make that so; all are bounded.

- **Tab following.** Before each snapshot the session re-pins to the tab where the last action landed (see *Tab following* below). After a switch it waits for the new tab to load.
- **Wait for change.** After an action, the read polls every `page.pollMs` until the page's `briefHash` differs from the snapshot the action was taken against, for at most `page.maxNoChangePolls` polls. If it never differs, the answer says so (`— the page did not change`), which is how a model learns that a click did nothing or that it has reached the bottom of a page. This is content-driven rather than a fixed sleep.
- **Sparse-page retry.** After a URL change, a near-empty snapshot (fewer than `page.sparsePageMinNodes` nodes) is re-read up to `page.maxSparsePageRetries` times, `page.sparsePageRetryMs` apart. This catches pages that have committed navigation but not yet hydrated.

### Settle

`session.settle()` is a small pause after every dispatched action (`settle.afterActionMs`, capped at `settle.maxMs`), so the next snapshot isn't taken mid-mutation. The heavier question — "is the page actually done changing?" — is answered by the wait-for-change above. `execute.js` calls settle after every action and records the time on the Observation as `settleMs`. A future refinement can make `settle()` itself event-driven (`Page.lifecycleEvent`, or an AX-tree-quiet window).

---

## Executor (the input driver)

`lib/execute.js` is a thin dispatcher. The input mechanics live in one place, `lib/executors/os.js`:

| Module | Mechanism | Runs on |
|---|---|---|
| `lib/executors/os.js` | OS-level input via the `browser-input` helper — `CGEventPost` (macOS) / XTEST (Linux X11) | macOS, Linux (X11 / Xwayland) |

**There is one input path and nothing to select.** Every mouse and keyboard action — `click`, `type`, `press`, `scroll` — goes through the driver. The project used to carry a second, synthetic backend (`cdp`: `Input.dispatchMouseEvent` / `Input.insertText` over DevTools) for CI and headless iteration. It was removed, together with the `executor.backend` key, the `--executor` flag and the `BROWSER_AGENT_EXECUTOR` env var. A leftover request for anything other than `os` is rejected with an explicit error (`assertDriverOnly` in `lib/config.js`) rather than ignored, so someone who asked for synthetic input never gets real cursor movement instead.

### Why OS-level input only

CDP input is convenient (zero dependencies, works headless) but synthesized: it never traverses the HID layer, motion is teleported, and timing is uniformly tight. Modern bot-detection vendors fingerprint that even when no script is injected.

OS-level input via `CGEventPost` goes through the same kernel pipeline as a real mouse/keyboard, so in-page JS sees `isTrusted: true` events with real timing and (when humanize is on) Bezier motion. This is the path designed to avoid bot detection. As long as a synthetic backend existed, a run could end up on the detectable path by configuration; with it gone, that cannot happen.

The cost is that a run needs a real desktop: the helper built for the platform, permission to post input (macOS Accessibility, or a reachable X display on Linux), and Chrome frontmost on an unlocked screen. Headless and CI environments cannot send input, and native Wayland and Windows are unsupported.

### What still goes over CDP

Perception (extract, screenshots, file discovery and download) and three actions that are **not mouse or keyboard input**:

- `navigate` → `Page.navigate`. The omnibox typing you see is cosmetic and runs alongside it (see `osNavigate`); the load itself was moved off the keyboard deliberately, because Cmd+L → type → Enter dropped characters and opened stray tabs under tight timing.
- `back` → `Page.navigateToHistoryEntry` (or closing a history-less tab).
- scrolling a click target into view → `DOM.scrollIntoViewIfNeeded`, inside `clickablePoint`.

None of these dispatch input events. CDP's `Input` domain is not used anywhere in the codebase; a unit test (`no source file sends input over CDP`) keeps it that way.

### Backend interface

```js
{
  name: 'os',
  async init() {},                          // spawn the browser-input helper
  async close() {},                         // tear it down
  async waitUntilReady() {},                // input gate: Chrome frontmost, human idle
  handlers: {                               // one per action in actions.js
    async click({ session, brief, ref }) {},
    async type({ session, brief, ref, text, clear, submit }) {},
    // … (read_page is answered by the controller, wait by execute.js) …
  },
}
```

`execute.js` owns the Observation envelope (status, error, elapsedMs, settleMs) and calls `session.settle()` after every action. The backend only does dispatch. Handlers live in their own `handlers` object and are looked up as own properties, so an action name can never resolve to a lifecycle method such as `init` or `close`.

### Testing without real input

Unit tests never spawn the helper. `lib/executors/os.js` builds its helper client through an exported factory (`createInputClient`), which `test/control.test.js` replaces with an in-process fake driver that records the ops it is sent. The real executor code runs with no binary, no permission and no cursor movement: the input gate, coordinate translation and clear-before-type for real, and click targeting through its bbox fallback (that fake CDP client serves no content quads). The precise click path — content quads and the "is it covered" hit-test — has its own tests against a fake that does serve them.

`test/input.test.js` is the opt-in counterpart (`BROWSER_AGENT_E2E=1`): it drives the real driver against a live Chrome and reads the page back to confirm that clicks, typing, key presses and wheel scrolls physically arrived. It moves the real mouse and keyboard, and skips with a reason when the driver, the permission, Chrome, or an unlocked screen is missing.

### Coordinate translation

The brief's bboxes are in CSS page coordinates relative to the document. CGEvent wants screen coordinates. The fallback translation is:

```
screen.x = window.left + chromeOffsetX + (pageX - scrollX)
screen.y = window.top  + chromeOffsetY + (pageY - scrollY)
```

- `window.{left,top,width,height}` — from `Browser.getWindowBounds`.
- `scrollX`, `scrollY` — from `Page.getLayoutMetrics().cssLayoutViewport.{pageX,pageY}`.
- `chromeOffsetY` — Chrome's title + tab + URL bar height. Computed as `windowBounds.height - cssVisualViewport.clientHeight`.
- `chromeOffsetX` — usually 0; computed analogously for completeness.

On macOS, `pageToScreen` first asks the native helper for the frontmost Chrome `AXWebArea` frame and uses that top-left as the viewport origin. That avoids inferring toolbar height when Accessibility exposes the real content rect. If the helper is old, AX is unavailable, or Chrome exposes no web area, the CDP-derived formula above remains the fallback.

`window`/scroll/offset are all resolved per-dispatch against the session's **current** target (`Browser.getWindowForTarget(targetId)`), so after the session follows a popup or new tab (see below) the math automatically tracks that window. Because CGEvents land on whichever window is topmost at the screen point, coordinate conversion (`pageToScreen`) calls `Page.bringToFront()` on the current target before each dispatch — so a followed popup is raised above any window behind it before the click lands. (The input safety gate `ensureInputSafe` can't do this: it holds only the browser-input helper, which has no CDP `Page` domain.)

The offset is recomputed on every dispatch rather than measured once, so it survives the user toggling the bookmarks bar or zooming. One fallback constant remains: 88 px for the browser's own chrome, used only if Chrome reports no viewport metrics at all.

### Tab following (multi-tab / popups)

A click that opens a new tab or popup leaves the CDP session pinned to the original tab. `Session.followActiveTab` (run before each snapshot) re-pins to where the action landed, reading CDP's target graph rather than guessing from OS window focus. The pure policy `chooseTab` decides: follow a child our tab opened (`openerId` — `window.open` tabs always keep it, since the child may need to communicate back to its opener); else a brand-new target that appeared since the last poll; and when our tab closes, return to its opener if still around, else the newest page. Deterministic and cross-platform.

**`back()` and new tabs:** a tab opened by the browser (`target=_blank`) starts with no history. When `back()` is called with no history and other page tabs are open, the current tab is closed and `followActiveTab` re-pins the session to the opener or newest remaining tab — the same recovery the session would do naturally when a tab closes. `back()` only throws (non-fatal) when the tab has no history *and* is the only tab open.

Per-element interaction *inside* a cross-origin (OOPIF) tab still needs multi-target stitching and is out of scope.

### Humanize config

On by default. All knobs flow through `executor.humanize` in the config:

```js
{
  executor: {
    humanize: {
      enabled: true,
      mouseSpeedPxPerSec: 1400,
      mouseJitterPx: 2,
      keystrokeDelayMsMin: 25,
      keystrokeDelayMsMax: 85,
      postFocusPauseMs: 80,
      postClearPauseMs: 50,
      preClickPauseMsMin: 40,
      preClickPauseMsMax: 160,
      scrollDurationMs: 400,
      scrollJitterPx: 3,
      typeOmnibox: true,
    }
  }
}
```

These are the defaults in `lib/config.js`. The `browser-agent.config.json` shipped in the repo overrides several of them (faster mouse, shorter keystroke delays, a shorter scroll gesture), and `page.maxNoChangePolls` (3 instead of 10).

Mouse motion is a cubic Bezier from current cursor position to target with a small random sway on the control points (~10% of distance) and per-frame jitter. Travel time is `distance / mouseSpeedPxPerSec` at 60Hz. Keystrokes wait a uniform-random delay in `[keystrokeDelayMsMin, keystrokeDelayMsMax]` between characters. A `preClickPause` lands after arrival, before button-down — mimicking the human pause between "I'm here" and "I'm clicking".

---

## Output files (`lib/output.js`)

`take_screenshot` and `save_file` write into one directory: `output.dir` (default `output/`, relative to the working directory), or `openBrowser({ outputDir })`. File names for downloads come from a URL the page supplied, so they are treated as untrusted: reduced to a base name (no directory part, no control or reserved characters, no leading dots), shortened to fit the filesystem with the extension kept, and never allowed to overwrite — a taken name gets `-2`, `-3`, … and the file is opened with `wx`.

---

## Configuration

Almost every knob lives in `browser-agent.config.json` in the working directory (or the file named by `BROWSER_AGENT_CONFIG`), loaded by `lib/config.js`. Resolution order, lowest to highest priority:

```
DEFAULTS (lib/config.js)  <  browser-agent.config.json  <  env vars  <  openBrowser({ config })
```

`deepMerge` skips `undefined`, so a partial override never wipes sibling defaults. A section that is not known — a typo, or one left over from the removed agent (`models`, `loop`, `log`, …) — draws a one-line warning rather than being carried along silently, and so does a value of the wrong type (`"maxNoChangePolls": "three"`), which is dropped in favour of the default. The same check runs on `openBrowser({ config })`.

A few settings are environment-only: `BROWSER_AGENT_CHROME_PATH`, the page-load waits in `lib/executors/page.js` (`BROWSER_AGENT_NAV_TIMEOUT_MS`, `BROWSER_AGENT_IDLE_MS`, `BROWSER_AGENT_IDLE_TIMEOUT_MS`), and the debug switches (`BROWSER_AGENT_DEBUG_COORDS`, `BROWSER_AGENT_DEBUG_NAV`, `BROWSER_AGENT_DEBUG_TABS`).

| Key | Default | Meaning |
|---|---|---|
| `chrome.executablePath` | `null` | Explicit Chrome/Chromium path (also `BROWSER_AGENT_CHROME_PATH`). |
| `page.inResults` | `true` | Put the fresh listing in the result of every page-changing call. |
| `page.waitForChange` | `true` | After an action, wait for the page to differ before reading it. |
| `page.pollMs` | `1500` | Wait between re-checks while the page is unchanged. |
| `page.maxNoChangePolls` | `10` | Stop waiting after this many re-checks and report "did not change". |
| `page.maxSparsePageRetries` | `4` | After a navigation, re-read a near-empty page this many times. |
| `page.sparsePageRetryMs` | `400` | Wait between those re-reads. |
| `page.sparsePageMinNodes` | `2` | Fewer elements + text + regions than this counts as near-empty. |
| `settle.afterActionMs` | `150` | Pause after an action before the next snapshot. |
| `settle.maxMs` | `2000` | Hard cap on settle. |
| `view.*` | — | How the listing is rendered (see *Page listing*). |
| `executor.binPath` | `null` | Override path to the `browser-input` driver binary. |
| `executor.pauseOnUserInput` | `true` | Pause input while the human uses the mouse/keyboard, auto-resume when idle. |
| `executor.userIdleMs` | `600` | How long the human must be idle before input resumes. |
| `executor.raiseChromeOnStart` | `true` | Setup foregrounds the agent's Chrome (PID-targeted) so the frontmost-gate is satisfied without manual clicking. |
| `executor.frontmostTimeoutMs` | `300000` | End with a fatal error if Chrome stays out of the foreground this long; `0` waits forever. |
| `executor.humanize.*` | — | Motion/timing knobs for the input driver (see *Humanize config*). |
| `screenshot.format` | `jpeg` | `jpeg` or `png`. |
| `screenshot.quality` / `croppedQuality` | `55` / `92` | JPEG quality for a whole-viewport shot / a shot cropped to a ref. |
| `output.dir` | `output` | Where screenshots and downloads are written. |

There is no model, provider, API key, prompt or run-log setting: none of that exists in the core.

---

## Setup (`lib/preflight.js`)

`openBrowser()` runs setup first unless told not to (`preflight: false`): dependencies present, the `browser-input` driver installed and at the expected version (`EXPECTED_DRIVER_VERSION`, bumped together with `DRIVER_VERSION` in both native sources), input permission available (macOS Accessibility / a reachable X display), the project's own Chrome running on its isolated profile (`~/.browser-agent/profile`), and that Chrome brought to the front. Each step is a no-op when already satisfied. Setup errors are `PreflightError`s whose message is meant to be shown as-is.

---

## Open / deferred decisions

- **Per-element interaction inside a cross-origin frame.** A cross-origin iframe is reported as one unreadable region. Reading and acting inside it needs multi-target stitching — deferred.
- **Event-driven settle.** See *Settle*.
- **Typing a URL for real.** `navigate` uses `Page.navigate`; the address-bar typing is cosmetic. Doing the load itself from the keyboard was tried and removed (dropped characters, stray tabs). Revisit only with a reliable way to hold off the first keystroke until the modifier is released.
- **Telling the agent's Chrome from another Chrome.** The input gate checks that *a* Chrome is the frontmost app, by bundle id. A personal Chrome in the same login session shares that id. Tightening the check to the agent's own process needs the driver to report the frontmost PID.
- **A ref whose node has gone.** When CDP can no longer find a ref's node at click time, click targeting falls back to the coordinates recorded in the snapshot, which on a page that has since navigated may be over something else. The fallback exists for clients that cannot serve geometry at all; a node that has vanished should be an error instead.

---

## Glossary

- **Brief** — one snapshot of the page, emitted by `extract.js`: elements, text, regions, discovered images, lookup, viewport.
- **Ref** — a short string naming a node in a listing: `@e<n>`, `@t<n>`, `@r<n>`, `@v<n>`. Unique for the session once it has passed through the controller.
- **Page listing** — the deterministic text rendering of a Brief that a model reads. No `lookup`.
- **Action** — one parsed tool call: a verb, an optional ref, and args.
- **Observation** — the outcome of one executed Action.
- **Controller** — the `Browser` object from `openBrowser()`: tools, `observe()`, `call()`.
- **Host** — whatever uses the controller and owns the model: your code, an agent framework, the example.
- **Driver** — the native `browser-input` helper that posts real mouse and keyboard events.
- **Settle** — the short pause after every executed action.
