# Browser Agent — Design

This document captures the architecture, contracts, and conventions of Browser Agent: the pipeline that turns a live Chrome tab into something a model can read, and a model's tool calls into real mouse and keyboard input.

**Status.** A working design doc. Decisions here are settled unless explicitly marked deferred. It is the single source of truth for cross-module contracts and should be updated as the design evolves.

---

## Scope

The library is **browser control and nothing else**. It does three things:

1. **Reads** a page into a compact, deterministic text listing with refs.
2. **Describes** its actions as tool definitions in OpenAI's function-calling schema.
3. **Carries out** tool calls in that schema, through an OS-level input driver.

It does **not** connect to a model, choose a model, hold an API key, plan a task, keep a memory of a run, or write a report. Whatever runs the model — an OpenAI client, a compatible local server, an agent framework — passes tool definitions, tool calls and tool answers through.

Earlier versions carried a full agent inside the library: four provider connectors, a task loop with stuck detection, an up-front plan, reflection turns and a report writer. All of that was removed. Two unit tests keep it out, both by running the code rather than scanning it: loading `index.js` and every file in `lib/` must load no model client and nothing of the runner, and driving the library's actions against a session that throws on any use of CDP's `Input` domain must never touch it.

The one place in the repo that talks to a model is the **runner** in [`runner/`](runner/), a host like any other that happens to ship in the same package. It is described in [The runner](#the-runner-runner) below.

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
                    └─────── wait for the page to settle, read it again ─────────┘
```

| Stage | Input | Output | Module |
|---|---|---|---|
| Connect | port, target hints | `Session` | [lib/connect.js](lib/connect.js) |
| Extract | `Session`, opts | `Brief` | [lib/extract.js](lib/extract.js) |
| Reduce | `Brief` | page listing | [lib/reduce.js](lib/reduce.js), [lib/observe.js](lib/observe.js) |
| *(a model, outside)* | listing + tool definitions | tool calls | — |
| Validate | `Action`, `Brief.lookup` | checked `Action` or an error | [lib/validate.js](lib/validate.js) |
| Execute | `Action`, `Session` | `Observation` | [lib/execute.js](lib/execute.js) + [lib/executors/os.js](lib/executors/os.js) + [lib/executors/page.js](lib/executors/page.js) |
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
  - `summary` — the outcome without the page listing. A host that manages its own context keeps only this once a newer listing has made the old one redundant (the runner does exactly that). It is one line for most actions and several for `read_text` and `get_files`, whose outcome *is* the text.
  - `page` — the fresh observation, when one was taken.
  - `image` — `{ path, mimeType, base64 }` for `take_screenshot`; `images` — the same, each with a `label` ("frame 3, at 0.4 s"), for `capture_burst`; `file` — `{ path, filename, mimeType, size, sourceUrl }` for `save_file` and `keep_frame`. The text the model reads names the file but never its location: a local path carries the user name, and the model may be a remote service.
- **`toFront()`** brings the browser's window back to the front (the driver's `raise`, by process id). Input waits while another app is in front, so a host that sent the person elsewhere, such as the runner asking a question in a terminal, calls it when they are done. It resolves to `false` when it could not be done.
- **`stepBack()`** is the other direction. Setup raises Chrome over whatever was in front, usually the terminal the host was started from, and remembers that app's process id. `stepBack()` gives the front back to it. It does nothing unless this Chrome is still the app in front: if the person has moved to another app, no window is pulled over what they are doing. From then until the next call the browser is the person's: with `stepAsideOnUserInput` it used to vanish at their first touch of the mouse, also when the question was to sign in to it, and to come back over the question after ten quiet seconds. So `stepBack()` pauses that, and the next call takes it up again. Nothing is remembered when setup did not raise Chrome (`preflight: false`, `executor.raiseChromeOnStart: false`, or Chrome was already in front).
- **`close()` always gives the front back**, before it shuts anything down, and whatever app is in front by then: the end of the work must never be hidden. It goes to the remembered app; when there is none (Chrome was already in front at the start) or it has quit, to the nearest app among the processes this program was started from (`ancestorPids` in `preflight.js`; the driver's `raise` answers `raised: false` for a process that is not an app, so the list is tried in order). A start that fails after setup raised Chrome gives the front back the same way (`giveBack`). Neither happens when setup did not raise Chrome.
- **One at a time.** `call()` and `observe()` run in the order they were made, each after the previous one has finished, even if the host starts several together. There is one mouse and one keyboard; calls in flight together would interleave their input and check their refs against the same listing.
- **Errors.** Anything a model can fix — an unknown tool, bad JSON arguments, a ref that isn't on the page, an element that has gone or is covered, an address that may not be opened — is an `ok: false` result with wording written for the model. So is a page that cannot be read after an action and a file that cannot be written. None of these throw, so every tool call gets an answer. Two things do throw, and the host should stop on either: a *fatal* driver error (the driver died or stopped answering, the browser's process could not be identified, or input could not reach the browser for `executor.frontmostTimeoutMs`) — a model must not be allowed to retry input into whatever app took focus — and a call on a controller that has been closed.

### `page.inResults`

By default the result of every page-changing action already carries the fresh page listing, so a model never has to ask for it and a plain tool-calling loop with no custom glue works. Turn it off (`openBrowser({ pageInResults: false })`) to keep answers short and feed `observe()` output to the model yourself.

---

## Refs

Every line of a listing starts with a ref — `[@e12]` interactive element, `[@t7]` text, `[@r2]` unreadable region — and tool calls name their target by ref. `get_files` adds `[@v1]` image files, which the listing itself leaves out.

**A ref stays with its element.** The extractor numbers refs from 1 in every snapshot, so on its own `@e7` in one listing and `@e7` in the next can be different elements. The controller (`RefSpace` in `lib/browser.js`) gives each node a ref by what it is instead:

- *which node it is* — the document it is in, plus Chrome's number for the node. Chrome's node numbers are only unique within a page as loaded (a new page can run in a new process and start counting again), so the document is part of the identity: every snapshot carries a token for each of its documents, `<frameId>:<loaderId>`, read from `Page.getFrameTree`. The frames are asked before and after the read, and a document only gets a token if its frame gave the same answer both times;
- *what it says it is* — its role and its name (for text, the text).

The first time a node is seen it gets the next unused number. In every later snapshot where it is the same node with the same role and name, it gets the same ref. So:

- An element keeps its ref while the page changes around it, and when it scrolls out of the listing and back. A model can use a ref it read several steps ago, and several tool calls written against one listing all land on what they named.
- A node that comes to say something else gets a new ref. Pages reuse nodes — a list redrawn with other rows, a "Follow" button that becomes "Unfollow" — and a ref must never carry over to a different thing.
- A number is never given to a second thing. A ref whose element is gone or has changed is absent from the current snapshot and is refused (`ref "@e7" is not on the current page…`).
- A new page is a new document, so everything on it gets new refs, even where Chrome reuses the node numbers. A frame that loads again gets new refs for what is inside it; the page around it keeps its own.
- A snapshot that cannot say which document a node is in (a token of `''`: the document changed during the read, or the session is a hand-made one) gets the blunter treatment for those nodes: they are new whenever the snapshot differs at all from the last such snapshot.

Four rules keep a ref from being applied to anything but the element it named:

1. **A ref is its element's, and nobody else's** — the above.
2. **The page it was read from must still be the page that is open.** Just before a ref-taking action, the controller asks Chrome which documents are loaded (`documentStillOpen`). If the document the ref's node is in is no longer among them — a redirect, a timed reload, anything since the read — the call is refused and the refs are expired: a node number from the old page could name anything on the new one.
3. **Acting without re-reading expires refs.** If the page was acted on and *not* read again (`pageInResults` off), every ref-taking action is refused until `observe()` or `read_page`. Ref-less actions (`press`, `scroll`, `navigate`, `back`, `wait`) and ref-less reads still run, so "type into the field, then press Enter" works as two calls against one listing. Refs are marked expired *before* the input goes out, so a driver failure part-way through an action leaves them expired too.
4. **No ref before a listing.** A ref is refused until this controller has handed a listing to the host. Numbering starts again at 1 for every new controller, so a conversation should not be carried from one controller to the next without reading the page again.

**What is left.** A page can still change in the moment between that check and the click. At click time the executor resolves the ref against the live page: when the node is gone, or no part of it is on the visible page, the action fails with an error the model is told about. The coordinates recorded in the snapshot are never used in its place.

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

When the controller extracts with `inViewportOnly`, the include/exclude filter is **not** the viewport — it is the *perception band*: the real viewport **plus one extra viewport-height of look-ahead below the fold** (`isInPerceptionBand` in `lib/snapshot.js`, applied in `lib/extract.js`). `inViewport` stays the honest "actually on screen" flag; the band is only what governs membership in the brief.

The motive is one saved LLM turn. Without look-ahead, a target sitting just past the fold costs a full round-trip: the model can't see it, calls `scroll`, the page is read again, and only then does it act. Pulling one screen of below-fold content into the brief lets the model find that target on the first turn and act immediately.

Three properties keep this an addition, not a regression:

- **The viewport floor is never clipped.** The viewport is a strict subset of the band, so this can only *add* below-fold elements — it can never drop something the user can see. The `maxListingLines` cap in `reduce.js` is the pathological-page seatbelt; because it truncates in reading order it sheds the lowest (spill) lines first, leaving visible content protected.
- **The spill is one viewport-height, not a fixed element count.** A scroll reveals exactly one viewport-height of new content, so "one scroll of look-ahead" *is* one viewport-height by definition. An element-count cap can't express that — 60 elements is ~100px on a dense feed (saves no scroll) or thousands of px on a sparse page (overshoots). A height self-scales to the user's actual window (`viewport.height`, from the layout metrics).
- **The spill is downward-only.** A page is entered at the top and read top-to-bottom, so useful look-ahead is what comes next (below), never above. The band extends the bottom edge by `viewport.height` and leaves the top edge at the viewport.

A spilled element is genuinely off-screen (`inViewport:false`), so the hit-test (`DOM.getNodeForLocation`) cannot verify it yet — it shows as `unknown` in the debug overlay, and the executor still scrolls it into view (`clickablePoint` → `scrollIntoViewIfNeeded`) before clicking. The band governs what the model is *offered*, not what is *verified*: perception looks one screen ahead, but clickability is still proven at action time against the real viewport.

**Unreadable regions** (`regions`) are the parts of the page the accessibility tree can't describe: a rendered `<canvas>`, an `<img>` with no `alt`, an `<svg>` with no accessible name, a URL-backed CSS `background-image` used as content, or a **cross-origin `<iframe>`**. Their content (chart, map, scanned text, CAPTCHA, embedded login form, profile photo) isn't text in our tree, so it never appears in `elements`/`text`. `extract.js` reads them straight from the DOMSnapshot — tag + attributes + layout/computed styles — and emits a region for each rendered graphic that has **no accessible name** and is **not nested in a link/button** (those are control icons, already represented by the control). CSS backgrounds are included only when they are rendered, URL-backed, non-tiny, non-repeating, and not on/inside a control. This is a deterministic structural fact, not a heuristic about whether content is "missing": we report that a nameless graphic is painted here, and the model decides whether it matters.

The cross-origin iframe case uses the same report-the-fact principle. A cross-origin iframe is an out-of-process frame (OOPIF): its document runs in a different renderer, so it's absent from our single `captureSnapshot`, and its text/elements never reach the brief. We detect this structurally — DOMSnapshot's `nodes.contentDocumentIndex` points an `<iframe>` at its embedded document **only for same-process frames** (whose content we already extract); an `<iframe>` with no such index is cross-origin (or unloaded) and unreadable from the DOM. We surface it as an `iframe` region so the model can read it via a cropped screenshot — the composited capture already includes cross-origin pixels — without the full multi-target OOPIF stitching that per-element refs inside the frame would require. Only `<iframe>` is handled; legacy `<frame>`/`<frameset>` are out of scope.

Each region gets an `@r` ref and a `lookup` entry (like `@e`/`@t`), and renders in the page listing as an `[@rN]` line in reading order. The ref is accepted by `take_screenshot` (a picture of it) and by `save_file` (its original image, when it has a source URL); `click`/`type`/`read_text` reject `@r` at validation. When `take_screenshot` is given any ref (`@e`/`@t`/`@r`, all optional), the executor resolves it to that node's bbox and passes a `clip` to `Page.captureScreenshot` with `captureBeyondViewport:true`, so the capture is cropped to the element's DOM rectangle — exactly, with no model-supplied coordinates, even if the element is scrolled off-screen. The click hit-test treats content the same way: a picture slotted into a link counts as part of it, so a click aimed at the link that lands on its poster is not refused as "covered" (the slot's `distributedNodes` are followed, up to 12 nodes). A link or button (`@e`) is often not the size of the picture it wraps (an inline link around a poster has the box of a line of text, and a component's link may hold only a slot the page fills with the image), so its crop also takes in the pictures drawn inside it: `<img>`, `<video>`, `<canvas>` and `<svg>` found through `DOM.describeNode`, following shadow roots and slotted nodes, placed with `DOM.getBoxModel`. The answer gives the crop's size (`164×249`), so a model that cannot see the picture can still notice a sliver. With no ref, it captures the full viewport. A ref that is not on the page is refused by the validator; a ref whose node has no box gets a full-viewport capture, and the answer says it is of the visible page. Region *presence* (role only, not bbox) is included in `briefHash`, so a page gaining or losing a graphic counts as a change.

The capture encoding (`config.screenshot`) is tiered on this same ref/crop distinction. A model that reads images downscales them internally, so a lossless PNG wastes bytes, image tokens, and disk. A full-viewport look (no ref) tolerates heavy JPEG compression (`quality`, default 55); a cropped *read* (ref present — usually small text, chart labels, or a CAPTCHA) is effectively OCR where artifacts eat thin glyphs, so it uses a higher `croppedQuality` (default 92). The chosen mime/ext rides back on the observation so the saved file matches the bytes.


**Discovered images** (`visualImages`) are the page's image *files* — what `save_file @v…` can download — listed by `get_files` with size, alt text and address as `[@vN]` lines. They are not part of the page listing: an image the page *shows* is in the listing already, where it is — by its description as a text line, or, without one, as an unreadable region — and its line carries the address of its file, hidden, so `save_file` can be given that line's ref (`maps.imageFileOf`: the file the browser chose for the node, else the one its `src` names). `lib/visual-images.js` takes an address from the places a page actually names an image, each read the way it is written: the URL attributes of `<img>`, `<source>`, SVG `<image>` and `<input type="image">` (whole value = one URL), `srcset` lists (split as browsers split them), `<video poster>`, `<link rel="icon">` / `as="image"`, `<meta … image …>`, the URL the browser chose for an `<img>`, and computed CSS background images. It does not search attribute text for URL-looking strings (that listed the XML namespace of every inline SVG and cut `data:` URIs at their first comma). Every node is looked at, in document order, so the same page gives the same list every time; images that are shown come first, larger before smaller. `get_files` prints as many of them as one listing may hold (`view.maxListingLines`) and says how many it left out.

#### What the reader reports, and how it decides

The rules below are structural: each is read off what Chrome reports, not scored.

- **States.** Chrome reports `checked` and `pressed` as the *strings* `"true"`, `"false"` and `"mixed"`, and `selected` / `expanded` as booleans. The brief carries `true`, `false` or `'mixed'` (`addStates`), and the listing shows a state only when it is on: `(checked)`, `(partly checked)`, `(pressed)`, `(selected)`, `(expanded)`. `(opens menu)` and its kin come from `hasPopup`. A field that takes several lines is marked `(multi-line)`: a `<textarea>` or `role="textbox"` that Chrome says is one, and an editing area that is not a form field at all (a `<div contenteditable>`, the `<body>` of an editor's frame), about which Chrome says nothing (`isMultiline`).
- **One line per label.** A link's label is a text node inside the link; a heading's text is a text node inside the heading; what is typed in a field is a text node inside the field. Each text node remembers the nearest listed node it sits inside (`linkTextToContainers`), and the listing leaves out a text line whose container's line already says it — compared against what that line actually shows, so text hidden by a shortened name is kept.
- **Secrets.** A field's value is replaced by a fixed placeholder, and the text inside it is left out of the brief altogether, when it is an `<input type="password">`, when the page marks it as a password (`autocomplete="current-password"` / `"new-password"`, which survives a "show password" toggle), or when CSS draws its text as dots (`-webkit-text-security` — on a field, or on any other element). Chrome also builds the *name* of a heading, a link, a button, a table cell or a row from what is inside it, a field's value included, and the name of an element with `aria-labelledby` from what that points at. So the nodes that can carry a secret this way are found from how the page is built — everything the secret field is inside, everything named after it, and whatever those are inside or named after in turn (`secretCarriers`) — and the field's text is replaced by the same placeholder in their names (`hideSecretsInNames`).
- **Frames.** A page's accessibility tree stops at each `<iframe>`. For every same-process frame document in the snapshot (an `<object>` or `<embed>` holding a web page counts as one), `placeFrames` fetches that frame's own tree and measures how the frame's coordinates map onto the page: the frame's `<html>` element is asked for its four corners as the top page sees them (`DOM.getContentQuads`), and comparing them with its box in its own document gives the mapping (`frameMapping`) — borders, padding, nesting, the frame's own scrolling, and a frame that CSS has scaled or rotated. `getBounds` applies it, so everything inside a frame has a box on the page, clickable like anything else. What the browser reports is relative to the part of the page that is on screen, which on a pinch-zoomed page is not the scroll position; the visual viewport says where it is. The same part is what counts as on screen: the brief's `viewport` is the visual viewport (pinched 2×, half as wide and half as tall), which unzoomed is the layout viewport. A frame is also a window of its own: the part of the page where it shows its content is measured (the inside of the `<iframe>`, `DOM.getBoxModel`, cut down to what the frames around it show and to every box around it that clips its content), and a node inside the frame is on screen only within that part, and offered only within one more height of it below (the perception band, one level down). A frame that shows nothing — no size, hidden, clipped away, or a window too small to show one line of the frame's own text (a frame one pixel square) — is not read at all. In the listing a frame's content is kept together, where the frame is; when the frame's own content reaches past its window (the snapshot reports each document's `scrollOffsetY` and `contentHeight`), a line after it says so — `(more of this frame below: scroll down with one of its refs)`, or above, or both — unless the frame cannot scroll (`overflow: hidden` on its `<html>` or `<body>`). `scroll` with a ref from the frame turns the wheel over it, so the frame scrolls. A frame that cannot be read is listed as an unreadable region instead of being silently absent; so is one at a local address when those are off, with the reason, and no picture is taken that would show it. Frames from other sites are in another process and are listed as unreadable regions, as before.
- **Dropdowns.** A closed `<select>` has its options in the accessibility tree but not on the page. Their names are attached to the dropdown (`options`) and shown as `(choices: A | B | C)`; `read_text` returns all of them. Clicking it opens a menu the browser draws itself (`nativeChoices`), so the controller says how to choose (arrow keys, Enter) and does not wait for a page change that will not come. A dropdown the page builds itself, with its list hidden until it is opened, shows its choices the same way, but opens on the page: its click is waited on and its list is read like anything else.
- **Controls by focus.** Whatever Chrome says can take the keyboard is something to work, and is listed as an element by any role: a grid cell that can take focus (a date picker's day; one that cannot is text), a plain box a page made into a button, and the controls HTML has that ARIA does not name and Chrome gives roles of its own (the triangle that opens a `<details>`, a date field, a colour picker). The exception is a role that says what a part of the page *is* (the page and its frames, sections and containers, a run of text, a picture, something embedded): a dialog that is handed the focus, a box that scrolls and a heading a "skip to" link lands on can all take the keyboard and are still not controls (`NOT_CONTROL_ROLES`). Before, focus counted only for nodes with no role at all and for grid cells, so the three native controls above were missing from the listing.
- **Disabled controls.** An element with `pointer-events: none` lets clicks through to what is behind it, so it is not offered as something to act on. A control the page has *disabled* is the exception: that is how Bootstrap, MUI and shadcn/ui draw one, and it is still what the page shows. It is listed, marked `(disabled)`; left out, its label came out as a line of plain text.
- **Graphics.** A graphic with an accessible name — an `<img alt>`, a `<canvas aria-label>`, an `<svg role="img">`, a `<div role="img">` — is listed by its name, in place, as a text line. An unnamed one is an unreadable region. So are `<video>`, `<embed>` and `<object>` (a PDF opened in a tab is one `<embed>`; its region's file is the page itself).
- **No noise regions.** A graphic no bigger than the text around it (both sides under two of its own font sizes) is a glyph, not a picture. One that is not painted (`visibility: hidden`, or inside something with `opacity: 0`) is not listed. A CSS background counts only on an element with nothing drawn inside it — no element, and no words of its own lying within its box: behind other content it is a backdrop, and beside a line of text (a bullet image, a heading's icon) it is decoration. On a form control it is the control's icon.

### A dialog the page hides from its own accessibility tree

The brief is built from Chrome's accessibility tree, so what a page hides from it (`aria-hidden="true"`) is not listed. That is right for decoration and for the page behind an open dialog. It is wrong in one case that consent tools produce: the dialog itself sits in an `aria-hidden` wrapper while the rest of the page is `inert`. The tree is then empty and the page reads as nothing, with a box in the middle of the screen (cnn.com, December 2026: a run went round the site and on to Google because it could not see the box).

`hiddenDialogNodes` in `extract.js` handles that case and no other. For a dialog (`role="dialog"`, `role="alertdialog"`, `aria-modal="true"` or an open `<dialog>`) that is inside an `aria-hidden` part of the main document and is drawn (it has a box and is not `display: none`, `visibility: hidden` or `opacity: 0`), accessibility nodes are made from the DOM snapshot: text runs, and elements with the role they declare or their tag implies, named by `aria-label`, `alt`, or the text inside a link, button or heading. They join the page's own nodes, so the same filters, refs and reading order apply. Chrome's tree is not used for them: it reports such nodes without role or name, and leaves out text that is a direct child of an element (measured). Content that is hidden again inside the dialog stays out. Values of fields are never read this way. Frames are not searched.

### Page listing

What a model reads. No `lookup` (that stays with the snapshot, inside the controller). Deterministic ordering.

```
URL: https://example.com/page
Title: Page title
Viewport: 1280x800, scrolled 0/5200px (0%, at top, more below)

Refs (a ref keeps naming the same thing while it is on the page):
[@t1] heading "Sign in"
[@t2] "Email"
[@e1] textbox "Email" (required)
[@t3] "We never share it."
[@e2] link "Forgot your password?" -> /account/reset
[@t4] image "Padlock"
[@r1] image 640×320 — unreadable; take_screenshot @r1 to read
```

The listing is read again on every step, so a line is written as tightly as it can be without losing anything the model needs:

- **One space** between the parts of a line: ref, role, name, then any value, address and states. No padding into columns.
- **Plain text has no role word**: `[@t3] "We never share it."`. Every other kind of text says what it is (`heading`, `label`, `image`, …).
- **A link to the same site is shown by its path** — the same scheme, host and port as the page in the header: `-> /account/reset`, with its query and its `#fragment` (on a path, the fragment is often the whole difference: a link to a section of the page itself). The WHATWG URL rules resolve the path against the header's address to the very same link, and `navigate` takes such a path back the same way (`shownUrl` in `lib/url.js`). Links elsewhere are shown whole.
- **Image files are not listed**; `get_files` lists them on request (see *Discovered images* above). What the page shows is in the listing either way.

Measured on three public pages at 1440×900 (OpenAI's o200k tokenizer), against the earlier layout — columns padded with spaces, `StaticText` on every text line, whole addresses, image files appended: Wikipedia's "Web browser" article 6,362 → 4,572 tokens (−28%), the Hacker News front page 8,600 → 5,959 (−31%), a GitHub repository page 9,297 → 6,141 (−34%). Taken one at a time, the padding was worth 9–12% of a listing, the role word 1–7%, whole addresses for same-site links 6–14%, and the image files 1–20%.

`reduce(brief, view)` builds the listing (config block `view`):

- **Interleaved by reading order.** Interactive elements (`[@e]`), text (`[@t]`) and unreadable regions (`[@r]`) are merged into one list (`inReadingOrder`), by four rules. (1) *What is written together is read together*: the nodes of one block of text — a paragraph, a list item, a heading — are listed in the order they are written in the document, however the lines wrap (the reader records each node's block, its place in the document and where its first line begins: `flowOf` in `lib/snapshot.js`). A run of such nodes is a unit. (2) *What the page put in one box is listed together* (below). (3) A frame's content is one unit, listed where the frame is, and a row of a table is one line (below). (4) The units and boxes inside one box are arranged top to bottom by *row* and left to right within a row, so a label sits next to the field it describes. Two are on the same row when they overlap vertically: sweeping down, each next one joins the current row if its vertical middle lies inside the band that everything in the row so far shares, or the middle of that band lies inside it. Something tall therefore shares a row only with what sits beside its top.
- **What the page puts in one box is listed together.** Every listed node carries the elements its block is inside, outermost first (`flow.boxes`, from the snapshot's own parent links: `boxChain` in `snapshot.js`). `inBoxes` in `reduce.js` hangs each unit under the innermost box it is in and each box under the box around it; then, from the innermost outwards, what is inside each box is arranged by rule 4 and becomes one piece, placed among its neighbours as one thing. A box's own line (a link around a whole card) comes before what is inside it. This is the page's own grouping, read from its document: nothing is inferred from where things line up. It replaced two earlier arrangements. First everything was sorted by position alone, so three product cards side by side came out as three titles, then the prices, then three "Add to cart" buttons, the middle card's button among the others' prices: the first button listed belonged to the second product. Then (4 December) the parts a page *labels* (header, navigation, main, sidebar, dialogs) were kept together, which fixed YouTube's menu being dealt in among the results beside it and nothing else. Now every box is such a part. No function in it calls itself, so a page nested ten thousand boxes deep is read like any other. Measured on Wikipedia, Hacker News, GitHub, BBC News, MDN, Amazon and Craigslist: the same text at the same size (within 1.5%), in a third to three quarters as many lines where there are tables.
- **A piece is where its content is drawn.** A piece is placed by the boxes of what is in it, each cut down to what the boxes around it let show (`flow.clip`, from `clipTables` in `snapshot.js`: a box whose overflow is not `visible` cuts off what lies outside it, by CSS's own rules for which boxes cut which content). A link scrolled out of a side panel that scrolls on its own still has a box, above or below the panel; placed by that box, the links scrolled out of MDN's sidebar pulled the whole column they are in above the page's header, which then came out last. What does not show at all is listed in its place among its neighbours and does not stretch its piece.
- **A table row is one line.** `tableCells` in `extract.js` finds the rows: what is a table, a row and a cell comes from the accessibility tree (Chrome tells a table of data from one that only lays a page out; ARIA grids are tables too), and which columns a cell takes up from its own `colspan` and `rowspan`, counted the way HTML lays a table out (a cell that spans rows takes its columns in the rows below as well; spans are held to HTML's limits of 1000 and 65534). Every listed node that is inside a cell, going up the document, is given its row and its column (`flow.row`, `flow.slot`). `rowLine` in `reduce.js` writes the row: a place for every column, ` | ` between them, each thing written exactly as it would be on a line of its own, ref and all, so sharing the line costs nothing and loses nothing. A cell that holds nothing leaves its place empty; a place taken by a cell that started to the left shows `<`, one taken by a cell from a row above shows `^`; places a wide cell takes up after the row's last cell are left off (`colspan="99"` is a common way to say "the whole row"). Before, each cell was a line of its own: nothing marked where a row ended, and a row with an empty cell read as a shorter row, so in `Gadget | (empty) | 7` under `Name | Price | Stock` the 7 read as the price. A row is counted by what it holds, not as one line, against `view.maxListingLines`, and is kept or let go whole.
- **`view.includeText`** (default true) — interleave text nodes at all.
- **`view.maxTextChars`** (default 200) — truncate long names. `read_text` returns the full text of one node.
- **`view.dedupeText`** (default true) — leave out a text line that its container's line already says (see *One line per label* above), and a line that the structure makes redundant (*One line for one thing*, below). Two things that merely say the same are two things and both are listed: until 5 December, neighbours with equal text were taken for one, so of two table cells holding "3", three list items "Pass", or the two closing brackets of `f((x))`, only the first was listed.
- **`view.maxListingLines`** (default 1000) — cap on listed things (a row of a table counts for what is in it); the listing says how many were cut.
- A trailing `↓` marks a node that is in the listing but below the current view (see the perception band above); acting on it scrolls there first. `↑` marks one above it, which only a whole-page listing holds.
- **One line for one thing, decided by structure.** A node whose container (the nearest listed node around it) has exactly its name is left out when it adds nothing (`foldsOf` in `reduce.js`): a box with no role of its own inside a link or button; a control inside a control of the same role with no other address (YouTube's menu: a link holding an element with the role link); and a heading whose whole content is one link or button, which is listed as that link marked `(heading)`. A YouTube result was a heading, holding a link, holding a box, all named by the title: three lines, now one. Two separate elements that merely share a name (a menu drawn twice) are both kept: they are different elements and could do different things.
- **Long addresses are shortened for reading, never lost.** A query value longer than 24 characters keeps its first 12 and ends in `…`, and a path segment longer than 64 keeps its first 24 (`shownUrl` in `url.js`); every parameter name and the rest stay. Nothing is guessed about which parts matter: the listing remembers the full address behind each shortened one (`listedUrl`), the controller keeps them (`_rememberAddresses`), and `navigate` and `save_file` go to the full address when given the shortened one. A shortened form never stands for two addresses: when it would, more of it is shown, and at worst the whole address. A shortened address no listing showed is refused, not guessed. (The known tracking parameters that `cleanUrl` leaves out are left out of what is shown too, but no longer of where navigate goes.)
- **`read_page` with `whole: true`** lists the whole page instead of the band, for a long list or table the model needs all of: one listing instead of scrolling and reading the page in parts. The usual band snapshot is taken too, and the whole listing carries its hash, so whether a later action changed the page is still told by comparing band snapshots.

Bboxes are used internally for reading order, clicking and cropped screenshots, but they are not shown in the listing and are not hashed.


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
  "settleMs": 48,                // ms spent waiting for the page after dispatch
  "settled": {                   // how that wait ended (see Waiting for the page)
    "reason": "quiet",           // "quiet" | "dialog" | "gone" | "busy" | "off" | "read" | "unsupported"
    "waitedMs": 48,
    "reacted": true,             // the page changed, or loaded another document
    "frames": 3                  // animation frames the page took to come to rest
  }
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
| `click` | Real mouse click on the node's hit-region | Everything is read from the live page at click time (`clickablePoint`): the element is scrolled into view, its real hit polygon comes from `DOM.getContentQuads` clamped to the visible page — so an element cut off by the window's edge is aimed at inside the part that shows — less the band along the bottom and right edges where the Mac draws an overlaid scroll bar while the page scrolls along that axis (as thick as the Mac draws it, asked of the driver: `scroller`; measured, right after a scroll a click inside that band goes to the scroll bar, not the page) — and `DOM.getNodeForLocation` (given *document* coordinates) verifies the aim point isn't covered by an unrelated overlay. It is an error, told to the model, when the element no longer exists, has no part on the visible page, or is covered at every candidate point; the snapshot's coordinates are never used instead. The click names its point to the driver, and is aimed again from scratch whenever something interrupts between aiming and pressing (see *Input goes to one process*). A picture or video the listing cannot read (`@r`) can be clicked too: models asked for that and were refused. |
| `type` | Click the field, then type the string key by key | Replaces the field's value by default (click → select-all → type); `clear:false` appends. Clearing is gated to text-input roles, so a stray clear on a non-text element can't trigger a page-wide select-all. Keys go to whatever has the keyboard focus, which a page may move, so the focus is checked rather than assumed (see *Where the keyboard is*, below); and what the field holds afterwards is read back, so the answer says when it is not the text as typed (*Reading back what was typed*). Each character is the key that produces it on the current keyboard layout. A line break is the Enter key, so text containing one is refused, before anything is typed, unless the field is multi-line. `submit:true` presses Enter afterwards. If typing is cut short because another app came forward, the error says how many characters went in; it is not typed again. An empty text over what the field held empties it (Select All, then Backspace), and the read-back then requires an empty field. With `submit`, Enter is not pressed when the field turns out to hold something other than what was typed: it would send something the model did not write, and the answer says Enter was held back. Half of a two-part character (a cut-off emoji) is refused before anything is sent. |
| `hover` | Real pointer onto the node, no button | Aimed like a click (`clickablePoint`, live, uncovered), then left there: what opens menus and tips that open on hover. |
| `upload_file` | Give a file to a file field | The file must be in `upload.dir` (resolved with links followed: nothing outside it, nothing that is not a regular file). The session names it for the next file chooser (`handOverFiles`), then the field — or the button that opens its chooser — is clicked with the real mouse. Chrome hands the chooser to the session instead of showing the Mac's file picker (`Page.setInterceptFileChooserDialog`), and the session gives it the file (`DOM.setFileInputFiles`); the page sees a trusted `change`, as from its own picker. If no chooser opened, the result says so and nothing is given. |
| `answer_dialog` | Answer the JavaScript dialog the page is showing | With the real keyboard, after one real click in the middle of the window: Return presses the default button (OK, or Leave), Escape cancels; a question's answer is typed over the suggested one (Command-A, then the text). See *Dialogs* below. |
| `list_tabs`, `switch_tab`, `close_tab` | Work with the browser's tabs | Carried out by the controller, with Chrome's own tab commands (`Target.getTargets`, `Page.bringToFront`, `Target.closeTarget`) — no mouse or keyboard events. A tab keeps its number while it is open, and a number is never given to another tab. The title of a tab at a local address is not shown. The last tab is not closed. |
| `press` | Press one key, or a combination, at the current focus | `Enter`, `Tab`, `Escape`, `Backspace`, `Space`, the four arrows, `Home`, `End`, `PageUp`, `PageDown`, or one character; `modifiers` holds Shift, Control, Option and Command down with it. Refused: Command with any key but a, z, the arrows and Backspace (the rest are commands to Chrome or the Mac — quit, close, new window, paste the clipboard into the page), Command with Control or Option, and Control with Tab or an arrow (switching tabs and desktops). The tool uses DOM key names; `os.js` maps them to the driver's. The page is given the keyboard focus first (`Page.bringToFront`), so the key does not go to the address bar. With Shift as well, Command goes only with z (redo) and the arrows: Command+Shift+a searches Chrome's tabs and Command+Shift+Backspace opens "Delete browsing data", and both used to pass. |
| `scroll` | Real wheel scroll | `direction`: up, down, left, right. Without a ref the wheel turns over the middle of the visible page; with one (`@e`, `@t`, `@r`), over that node, aimed as a click is — so what scrolls there scrolls: the frame it is in, or a box with a scroll bar of its own. Optional `amount` in CSS pixels: a positive number, cut back to the document's size (default 85% of the visible page in that direction, or of the frame's window when the ref is in a frame). The distance follows the page zoom. The wheel's small human variation only changes each step's size along the way it goes: a step that pointed sideways or back made Chrome give the whole gesture to another scroller. |
| `navigate` | Load a URL | A whole address, a bare host, or a path on the current site as the listing shows links (resolved against the page it was read from). http/https only, and not a local or private address unless `page.allowLocalAddresses` is on. A load that fails (`Page.navigate`'s `errorText`) is an error, not "loaded". Afterwards the page is given the keyboard focus. Not input — see *What still goes over CDP*. |
| `back` | Go back one history entry | Closes the tab instead when it has no history and other tabs are open. Not input. "Other tabs" are the session's own: in a private window, that window's (counting every tab the browser had closed a private window's only tab, and the window with it). |
| `wait` | Sleep for `ms` | For *deliberate* pauses; capped at 30000. The page is waited for afterwards like after any action (*Waiting for the page*), watched from before the pause, so a request the page made meanwhile is seen through. |
| `read_text` | Return a node's full text | Sends no input and runs no page JS: a node with an accessible name returns it; a nameless container is read via `DOM.getOuterHTML` and tag-stripped. The answer is capped at the size of a full listing (`view.maxListingLines × view.maxTextChars`). |
| `take_screenshot` | Capture the viewport, or one node when a ref is given | CDP `Page.captureScreenshot`; a ref crops to the node's DOM rectangle. The image is written to the output directory and offered to the host as `result.image`; its bytes never go into the text. |
| `capture_burst` | 25 pictures over 5 seconds, one every 0.2 s, of the viewport or one node | `Page.captureScreenshot` in a loop, each picture taken at its due time (measured: Chrome hands over 16 to 20 cropped pictures a second on a Mac mini, so the schedule holds). Scaled so the long side is at most 960 pixels, counting the screen's pixel density, because all 25 go to the model at once (about 6,700 tokens on DeepSeek). Written to `burst/frame-01.jpg` … `frame-25.jpg` in the output directory, which each burst empties first (a `burst` that is a link elsewhere is refused, not emptied). For video and animations, where one picture taken between two model turns misses the moment. |
| `keep_frame` | Keep one picture of the last burst | Answered by the controller: copies `burst/frame-NN` into the output directory under a new name (`frame.jpg`, `frame-2.jpg`, …). |
| `get_files` | List downloadable file links, and the page's image files | Asks the page (CSS selectors, through DevTools — no page JS) for exactly the links that say they are files: a `download` attribute, or an address ending in a known file extension, on `<a>`, `<embed>`, `<object>` or `<iframe>`. Then the page's image files (`[@v]` lines, from the snapshot), most prominent first, as many as one listing may hold. |
| `save_file` | Download bytes to disk | Takes a `url` (a path is resolved against the page), or the ref of an image to save its original: an image line of the listing (`@t` image, `@r`) or an image file from `get_files` (`@v`). No page JS: `data:` decode → `Page.getResourceContent` (cached, exact) → `Network.loadNetworkResource` (cold, CSP-limited, without credentials). http/https/data only, no local or private address unless allowed, 12 MB cap. A server error is reported with its status. The file's type comes from its bytes, then from what the server said, then from the address; when a web page comes back where a file was expected it is saved as a web page and the answer says so. See `lib/savefile.js`. |

Three rules hold for every action. A handler is given the arguments the action declares in the registry and no others: a model sometimes sends fields nobody asked for, the validator lets them through, and passed on they reached options a handler keeps for its own use (`capture_burst` took `frames: 100000` from a tool call). An action that fails still lets the page come to rest before it is read, because part of its input may have gone out (`type` clicks the field, then finds the keyboard elsewhere). And an error after which no step can work ends the run instead of answering the step: the browser has quit (asked of the Mac, about the process Chrome said it was: `Session.browserHasQuit`), or the private window is gone. Each used to come back as an ordinary failed step, and a model could spend all its turns on a browser that was no longer there.

What an answer repeats is cut as the listing cuts it (`view.maxTextChars`): the name of what was clicked or read, and a typed text, which past that length is said by its count of characters (never by part of it: a host may look for a whole text in the line, as the runner does for a password). An answer stays in the conversation for the rest of a run.

### A private window

Everything the model reads goes to whoever runs the model. If the person is signed in to anything in the agent's Chrome (they signed in to their mail there to send from it), the tab used most recently, which is where a controller attaches by default, may be their inbox. `openBrowser({ privateWindow: true })` keeps the model out of all of that.

- **What it is:** a browser context of its own (Chrome's `Target.createBrowserContext`, what an incognito window is), opened with a first tab on `about:blank` in a new window. None of the other windows' sign-ins, cookies or history are in it. It is the same Chrome process, so real input works exactly as in any other window.
- **Only its tabs:** the session's list of tabs is cut down to that context, and listing, switching, closing and following a newly opened tab all go through that list. A tab a click opens from the private window is in the same context and is followed as usual. A tab the person opens in their own window is not.
- **No way out:** if the private window has no tab left, the session does not fall back to the tab used most recently (that could be the inbox); it reports that the private window is gone.
- **Removed:** `close()` disposes of the context, which closes its window and drops everything made in it. It is created with `disposeOnDetach`, on a browser connection the session keeps, so Chrome removes it even if the program ends without closing.
- **Not with:** `url` (which picks a tab already open) or a `session` passed in.

### Where the keyboard is

`type` used to assume that the click put the keyboard in the field and that Select All left it there. Neither is promised: a page can answer a click, or a shortcut, by moving the keyboard focus. Measured on Gmail's compose window: in an empty To field, Select All selects the recipient chips and takes the focus out of the box, so the text typed next went nowhere, and the action still reported that it had typed.

So `type` asks Chrome where the focus is, twice: after the click, and after Select All. Chrome's accessibility tree marks the one node that has the focus (`focused`, the mark behind "(focused)" in the listing) and says whether that node takes text (`editable`). The field's own subtree is asked with `Accessibility.queryAXTree`, the rest of the page (every frame this session reads) with `Accessibility.getFullAXTree`. No script runs in the page.

| Where the focus is | What `type` does |
| --- | --- |
| In the field, or in something inside it (an input inside a wrapper, a shadow root) | Select All if clearing, then the text. |
| It was in the field, and Select All moved it out | The page keeps Select All for itself. If the field is empty there was nothing to replace: click it again and type. If it holds text, nothing is typed, and the error says the text cannot be replaced this way. |
| Not in the field after the click, but in another place that takes text | The page sent it there on purpose (a search box that opens over the page, an editor that draws its own): the text is typed, with no Select All, since what that would select is not known. |
| Anywhere else, or nowhere (only the document itself reports the focus) | Nothing is typed. Letters would reach the page as key presses, and on some pages single keys are commands. The error says where the focus is. |
| Chrome cannot say (the node is gone, the tree cannot be read) | As before the check existed: Select All, then the text. |

Nothing here is a threshold or a guess about the page: each row is something Chrome reports.

### Reading back what was typed

Every key can arrive and the field still not hold what was typed. Measured on Gmail: autocorrect turned "crumblers," into "crumbles," as the comma went in, in the same place on two runs, so no key was lost. A field that imposes a format (a phone number) or turns text into chips changes it too, and a key can be lost.

So once the text has gone in, and before `submit` presses Enter (which may empty the field), `type` asks Chrome what the field holds: the accessibility tree's value for that node (`Accessibility.getPartialAXTree`), the same value the listing shows. No script runs in the page. If the text as typed is not in it, whole and in one piece, the answer still reports success (the keys went in), followed by where it differs, for example `typed "…" into "Message Body", but the field does not hold it as typed: where "crumblers," was typed, it has "crumbles,"`. It also names the usual causes and points to `read_text`.

- **Spacing:** both sides are compared with every run of whitespace as one space. Measured: a rich-text field reports line breaks and repeated spaces as the page draws them ("Hi,\n\n" comes back as "Hi,\n\n\n", two spaces as one), while plain inputs and text areas give back exactly what was typed, at any length tried (3,410 characters).
- **Where it differs:** the longest beginning of the typed text that the field holds is found, and the answer names the word at the first difference on each side. If even the first character is missing, it says none of it is in the field; if the field is empty, it says so.
- **Not read back:** a password field (the extractor marks it `secret`; Chrome gives its value as dots, or, for a field that only looks like one, in the clear); text the keyboard sent to another field (only the field the keyboard was in is asked); a field Chrome cannot report on (the answer then claims nothing).

### Dialogs

While a page shows a JavaScript dialog — `alert`, `confirm`, `prompt`, or "leave this page?" (`beforeunload`) — the page answers nothing: reading it, measuring it and taking a picture of it each wait until the dialog is answered (measured: `Accessibility.getFullAXTree`, `DOMSnapshot.captureSnapshot`, `Page.getLayoutMetrics`, `Page.getFrameTree`, `Runtime.evaluate` and `Page.captureScreenshot` all hang; `Target.getTargets`, `Page.bringToFront` and `Page.navigate` still answer). So:

- The session hears of a dialog as it opens (`Page.javascriptDialogOpening`) and as it closes, and keeps the one that is open (`Session.dialog`). A read does not start while one is open, and one under way stops waiting the moment one opens (`untilDialog` → `DialogOpenError`).
- The controller shows the dialog in place of the listing (`PageView.dialog`) and refuses every tool but `answer_dialog`, `read_page` and `wait` until it is answered. A dialog from a page that is held back is shown without its text.
- `navigate` and `back` stop at a "leave this page?" question: the load waits for its answer, and the question is the result.
- `answer_dialog` uses the real keyboard, after one real click. Measured on macOS 27.2 with Chrome 159 (December 2026): with Chrome in front, keys sent straight after `Page.bringToFront` never reach the dialog (Return, Space, Tab, Enter and Escape all left it open; the driver reported success each time), and a click alone closes nothing. A real click in the window first, then the key, answers it. The click goes to the middle of the browser window (`dialogFocusPoint`, from `Browser.getWindowBounds`, which still answers while a dialog is open): the dialog's own buttons cannot be located, because the page cannot be measured and the accessibility tree has no web area while it is open, and the page behind a modal dialog takes nothing from the click. Then Return presses OK (or Leave), Escape cancels, and the suggested answer of a question is selected, so typed text replaces it. The session then waits for Chrome to say the dialog closed. Listening for that starts before the keys go out (a dialog can close the instant its key lands) and the allowance for it after them (`Session.watchDialogClose`: `answered()` and `stop()`). They were one step, with the clock started at the listening: a wait of over a minute for the browser to come to the front failed an answer that then went through, and a failure before the answer left a rejection nobody was waiting for, which ends a Node process a minute later.

A dialog that was already open before the controller connected is never announced (`Page.enable` is answered only once it closes), so reading such a page waits until the browser's time limit. Keys typed into a page that opens a dialog part-way through the typing go to the dialog.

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

## Waiting for the page (`lib/watch.js`)

A snapshot is only worth reading once the page has caught up with the action. How long that takes is the page's business, so nothing here waits for a set time. The executor starts watching the page before the input goes out (`session.watch()`), and after the action waits until the page has reacted and come to rest (`session.settle({ watch })`). The read that follows is a single read (`lib/observe.js`).

What is watched:

- **Loading.** `Page.frameStartedLoading` … `frameStoppedLoading`, for every frame of the tab. A frame loading another document is waited for until that document has arrived (`frameNavigated`) and Chrome's own lifecycle events say it has loaded: `load`, or `networkAlmostIdle` (at most two connections open — the line Chrome draws for a page that keeps a live connection open, or whose last picture never arrives; Chrome only says a frame "stopped loading" at `load`). A page restored from the back-forward cache (`frameNavigated` of type `BackForwardCacheRestore`) loaded before and gets no new `load`. Switching lifecycle events on replays what a document has already been through, so a page that loaded before anyone watched it is known to have loaded — no page script is needed to ask.
- **Requests the action started**, over the network (http, https): `Network.requestWillBeSent` … `loadingFinished` / `loadingFailed`. Code, styles and data (stylesheet, script, XHR, fetch) are waited for until they have fully arrived; anything else (an image, a font, media) until its answer has begun to arrive — the line Playwright's tools for models draw. What decides is what comes back: data whose answer is a picture, a sound, a video, a font or a stream (a tracking pixel, `text/event-stream`) is done once it has begun. Never waited for: streams and messages that do not end by their nature (EventSource, beacons, prefetches, policy reports); a frame's document (its load is followed instead — a frame from another site loads in another process, which reports elsewhere); requests to an address (origin and path) that already had a request open when the action began — the page's own background traffic, such as long polling; and requests a document began while it was still loading, once Chrome has said it loaded (`networkAlmostIdle`, or `load` until then). Pages keep connections from their load open — live updates, long polls, adverts — that would otherwise hold every wait open. The cost: data a page fetches during its load that is still on its way when Chrome judges the network almost idle is not waited for, and the first read may come before it.
- **Changes on the page**, counted in the page's own animation frames: a `MutationObserver` with scroll and input listeners, set up in an **isolated world** (`Page.createIsolatedWorld`) — it shares the page's document but not its scripts, so the page cannot see it. It watches the document, its open shadow roots and the documents of same-origin frames. A frame "changes something new" when it touches a node the frame before did not, adds more nodes than it removes, scrolls something, or carries input. Two frames in a row with nothing new means at rest — Playwright's test for "stable". So a page that keeps redrawing the same thing (a clock, a counter, a moving banner) reads as at rest once that is all it does, while a list being drawn a few rows per frame does not. A document in the background has no frames; each turn of its task queue counts as one.
- **Dialogs.** `Page.javascriptDialogOpening`: an alert, confirm or prompt stops the page until it is answered, and while one is open the page answers nothing (not even `Page.getFrameTree`). The wait ends at once and says so; nothing is sent to the page while a dialog is open.

The wait's outcome (`Observation.settled`) says why it ended: `quiet`, `dialog`, `gone` (the tab went away), or `busy`. One bound is kept, for a page that never comes to rest — a request that is never answered, a page that changes something new in every frame: the allowance the browser connection gives any single request (`REPLY_GRACE_MS`, 60 s, in `lib/connect.js`). Past it the wait ends with `busy` and the controller says the page was still busy when it was read.

What it cannot see: a change a page has scheduled for later with a timer (a click that updates the page 300 ms afterwards) — nothing reports a timer that has not fired yet, so the read comes first and the model is told the page did not change; it can `wait` and look again. Changes inside closed shadow roots and cross-origin frames are not observed either (their requests and loads still are).

**Tab following.** Before each snapshot the session re-pins to the tab where the last action landed (see *Tab following* below). After a switch the new tab is waited for in the same way (`session.untilLoaded()`).

**Did the page change?** After the wait, the read is compared with the snapshot the action was taken against: the same `briefHash` and the same scroll position means the action had no visible effect, and the answer says so (`— the page did not change`), which is how a model learns that a click did nothing or that it has reached the bottom of a page. With `page.waitForChange` off nothing is waited for and nothing is claimed.

---

## Executor (the input driver)

`lib/execute.js` is a thin dispatcher. The input mechanics live in one place, `lib/executors/os.js`, which holds every action's handler; `lib/executors/page.js` holds what those handlers use that is not input: the browser commands (`navigate`, `back`, the URL check) and the geometry that picks where to click (`clickablePoint`).

| Module | Mechanism | Runs on |
|---|---|---|
| `lib/executors/os.js` | OS-level input via the `browser-input` helper — `CGEventPost` | macOS |

**There is one input path and nothing to select.** Every mouse and keyboard action — `click`, `type`, `press`, `scroll` — goes through the driver. The project used to carry a second, synthetic backend (`cdp`: `Input.dispatchMouseEvent` / `Input.insertText` over DevTools) for CI and headless iteration. It was removed, together with the `executor.backend` key, the `--executor` flag and the `BROWSER_AGENT_EXECUTOR` env var. A leftover request for anything other than `os` is rejected with an explicit error (`assertDriverOnly` in `lib/config.js`) rather than ignored, so someone who asked for synthetic input never gets real cursor movement instead.

### Why OS-level input only

CDP input is convenient (zero dependencies, works headless) but synthesized: it never traverses the HID layer, motion is teleported, and timing is uniformly tight. Modern bot-detection vendors fingerprint that even when no script is injected.

OS-level input via `CGEventPost` goes through the same kernel pipeline as a real mouse/keyboard, so in-page JS sees `isTrusted: true` events with real timing and (when humanize is on) Bezier motion. This is the path designed to avoid bot detection. As long as a synthetic backend existed, a run could end up on the detectable path by configuration; with it gone, that cannot happen.

The cost is that a run needs a real desktop: the helper built, permission to post input (macOS Accessibility), and the browser-agent Chrome frontmost on an unlocked screen. Headless and CI environments cannot send input, and no other operating system is supported.

### Input goes to one process

Real input lands on whatever is in front and under the pointer. So every input op is tied to one process: the Chrome this session is connected to, identified by the process id Chrome reports for itself (`Session.browserPid`: `SystemInfo.getProcessInfo` over a connection to the browser, not to a tab). Asking the browser on *our* debugging connection is what makes it the right one — a check by app name would accept any Chrome that is running.

Two checks use that id:

- **The gate** (`waitUntilSafeToSendInput` in `os.js`) waits, before input, until that process is the frontmost app and nobody is using the mouse or keyboard. It reports whether it had to wait.
- **The guard** (in the driver). The id rides along on every op, and the driver checks again at the instant it posts each event: the process is the active app, and — for a click, a button press or a scroll — the window under the pointer belongs to it and the point is not under the menu bar or the Dock. If not, nothing (further) is sent and the reply carries a code (`not-frontmost`, `not-over-window`, `pointer-moved`) and how much of the op had already gone out.

On macOS "which app is in front" is read live: a freshly created `NSRunningApplication` reports the current `isActive`, and one pass of the run loop brings `NSWorkspace.frontmostApplication` up to date. (Read without either, in a helper that never runs a run loop, that value stays whatever was in front when the helper started.) The owner of the window under a point comes from the window list, skipping the two system layers that sit above every app and let clicks through: the Dock's desktop-wide layer and the window server's own windows — the mouse pointer is one.

Anything that interrupts between aiming and sending starts the action again from a fresh measurement: if the gate had to wait after the pointer was moved, or the driver refused at the last instant, the element is located again and the pointer moved again. `click` and the wheel ops name their point, so if the pointer strayed the driver puts it back before sending. Typing checks before every character and stops where it is; the error says how far it got. If input cannot reach the browser for `executor.frontmostTimeoutMs`, the session ends with a fatal error.

One refusal is not waited out: another app's window over the spot while the browser is in front (`not-over-window` with an owner other than the browser). That is a system alert, a permission prompt or a panel that floats above other windows; it does not go away by itself, and waiting behind it gives nobody a sign (measured: a macOS prompt, "Allow Terminal to find devices on local networks?", sat over the page for most of an hour while every click waited, re-aiming the pointer each time). The action stops at once and its answer names the app (`a window of UserNotificationCenter lies over the page where it would land`). It never includes the window's text: that can be a notification with a private message in it, and the answer may go to a model run by someone else. A point under the menu bar or the Dock, and another app being in front, are still waited out as before.

A driver that does not answer within its allowance — 60 s plus the time the op itself needs (typing is one key at a time) — is stopped, and that failure is fatal too: it may still be sending input nobody is waiting for.

### What still goes over CDP

Perception (extract, screenshots, file discovery and download) and three actions that are **not mouse or keyboard input**:

- `navigate` → `Page.navigate`. Nothing is typed in the address bar. A page cannot observe the address bar at all, and measured against a local server, a load started with `Page.navigate` carries what a typed address does: no referrer, `Sec-Fetch-Site: none`, `Sec-Fetch-Mode: navigate`, `Sec-Fetch-User: ?1`. An earlier version typed the address there for show (cursor to the bar, Cmd+L, the URL key by key) before loading; it cost a second or more per navigation and hid nothing, so it was removed.
- `back` → `Page.navigateToHistoryEntry` (or closing a history-less tab).
- scrolling a click target into view → `DOM.scrollIntoViewIfNeeded`, inside `clickablePoint`.

None of these dispatch input events. CDP's `Input` domain is not used anywhere in the codebase; a unit test (`no mouse or keyboard input is ever sent over CDP`) keeps it that way by failing on any use of it.

### Backend interface

```js
{
  name: 'os',
  async init() {},                          // spawn the browser-input helper
  async close() {},                         // tear it down
  async toFront(session) {},                // bring that session's Chrome to the front
  async stepBack(session, pid, always) {},  // give the front to that process: if Chrome has it, or always
  handlers: {                               // one per action in actions.js
    async click({ session, brief, ref }) {},
    async type({ session, brief, ref, text, clear, submit }) {},
    // … (read_page is answered by the controller, wait by execute.js) …
  },
}
```

`execute.js` owns the Observation envelope (status, error, elapsedMs, settleMs, settled), starts watching the page before every action that can change it, and waits for it afterwards (*Waiting for the page*). The backend only does dispatch. Handlers live in their own `handlers` object and are looked up as own properties, so an action name can never resolve to a lifecycle method such as `init` or `close`.

### Testing without real input

Unit tests never spawn the helper. `lib/executors/os.js` builds its helper client through an exported factory (`createInputClient`), which `test/control.test.js` replaces with an in-process fake driver that records the ops it is sent, alongside a fake CDP session that models a small page: where each node is now, how far the page is scrolled, its zoom. The real executor code runs with no binary, no permission and no cursor movement — the gate, the process id on every op, coordinate translation, click targeting through content quads and the "is it covered" hit-test, aiming again after an interruption, clear-before-type. The helper client itself (`BrowserInputClient`) is tested against a scripted helper program, and the launcher against a made-up machine in which starting a program is a stand-in, so no test can open a real Chrome.

`test/reader.test.js` gives the page reader what Chrome would report — an accessibility tree and a DOM snapshot built from a short description of a page — and, opt-in, reads a real page in a hidden Chrome. `test/driver.test.js` asks the built driver its read-only questions (which key a shortcut is on other keyboard layouts, which app is in front) and checks that its guard refuses input for a process that is not in front. Neither sends input.

`test/input.test.js` is the opt-in counterpart (`BROWSER_AGENT_E2E=1`): it drives the real driver against a live Chrome and reads the page back to confirm that clicks, typing, key presses and wheel scrolls physically arrived — at 125% zoom, inside a frame, on a button half cut off by the window's edge, in a dropdown — that typed characters carry their own key codes, and that the driver notices another app coming forward and refuses input for a process that is not in front. It moves the real mouse and keyboard, and skips with a reason when the driver, the permission, Chrome, or an unlocked screen is missing.

### Coordinate translation

Click targeting works in *viewport points*: CSS pixels from the top-left corner of the visible page. The driver wants screen coordinates. `pageToScreen` maps one to the other:

```
screen = origin + (x, y) × zoom
```

- `zoom` — one CSS pixel in screen points: the page zoom (Cmd +/−) times any pinch zoom, both reported by `Page.getLayoutMetrics().cssVisualViewport` (`zoom`, `scale`).
- `origin` — where the visible page's top-left corner is on screen. On macOS the driver reads the page's actual rectangle through the accessibility API (`webarea`, for our process id); with several web areas in the window (DevTools docked) the one whose size matches the viewport is the page. Otherwise it is derived from `Browser.getWindowBounds`: the page is taken to sit at the window's left edge, below everything in the window that is not page. A width difference is not attributed to the left — it is a scrollbar, and that is on the right. This fallback cannot see a panel docked to the left of or below the page.

A point that is not on the visible page is refused rather than converted: it would be the browser's own toolbar, another window, or the Dock.

Everything is resolved per dispatch against the session's **current** target, so after the session follows a popup or new tab (see below) the math tracks that window, and it survives the user toggling the bookmarks bar, zooming, or moving the window. Because input lands on whichever window is topmost at the screen point, the mapping calls `Page.bringToFront()` on the current target first — so a followed popup is raised above any window behind it before the click lands, and the page has the keyboard focus.

### Tab following (multi-tab / popups)

A click that opens a new tab or popup leaves the CDP session pinned to the original tab. `Session.followActiveTab` (run before each snapshot) re-pins to where the action landed, reading CDP's target graph rather than guessing from OS window focus. The pure policy `chooseTab` decides: follow a child our tab opened (`openerId` — `window.open` tabs always keep it, since the child may need to communicate back to its opener); else a brand-new target that appeared since the last poll; and when our tab closes, return to its opener if still around, else the page used most recently. The list of tabs comes over a connection to the browser itself, which still answers after our own tab has closed; `Target.getTargets` says who opened what but comes in no useful order, so it is ordered by Chrome's `/json/list`, which is most-recently-used first. `connect()` attaches to the tab used most recently for the same reason. A lost connection is re-made on the next read, to the same tab if it is still there; a reconnect that fails leaves the session able to try again.

**`back()` and new tabs:** a tab opened by the browser (`target=_blank`) starts with no history. When `back()` is called with no history and other page tabs are open, the current tab is closed and `followActiveTab` re-pins the session to the opener or newest remaining tab — the same recovery the session would do naturally when a tab closes. `back()` only throws (non-fatal) when the tab has no history *and* is the only tab open.

Per-element interaction *inside* a cross-origin (OOPIF) tab still needs multi-target stitching and is out of scope.

### Humanize config

On by default. All knobs flow through `executor.humanize` in the config:

```js
{
  executor: {
    humanize: {
      enabled: true,
      mouseSpeedPxPerSec: 2000,
      mouseJitterPx: 4,
      keystrokeDelayMsMin: 10,
      keystrokeDelayMsMax: 60,
      postFocusPauseMs: 80,
      postClearPauseMs: 50,
      preClickPauseMsMin: 40,
      preClickPauseMsMax: 160,
      scrollDurationMs: 300,
      scrollJitterPx: 4,
    }
  }
}
```

These are the defaults in `lib/config.js` — the only place a default is written down. The executor and the listing read their fallbacks from there, and the `browser-agent.config.json` shipped in the repo is a copy of the defaults, kept equal by a test.

Mouse motion is a cubic Bezier from current cursor position to target with a small random sway on the control points (~10% of distance) and per-frame jitter. Travel time is `distance / mouseSpeedPxPerSec` at 60Hz. Keystrokes wait a uniform-random delay in `[keystrokeDelayMsMin, keystrokeDelayMsMax]` between characters. A `preClickPause` lands after arrival, before button-down — mimicking the human pause between "I'm here" and "I'm clicking".

---

## The runner (`runner/`)

`run(goal, opts)` in `runner/index.js` is the loop. What the loop goes through has files beside it: what the model is told (`prompt.js`), the conversation and what of it stays whole (`conversation.js`), the folder and its file tools (`files.js`), the log (`log.js`), the texts and passwords the model does not write out (`standins.js`), the canary (`canary.js`) and the connection to the model (`model.js`). `runner/cli.js` is the `browser-agent` command around it. The runner uses the library only through `openBrowser()`, `browser.tools`, `observe()`, `call()`, `toFront()`, `stepBack()` and `close()`, plus `safeName` for file names, `withoutLocation` for file errors and `cleanUrl` to show an address the way the listing does. Nothing in `lib/` knows it exists.

**The start page.** `runner/ui.js` is the product's front door: what `browser-agent` opens when it is given no goal (and `npm start`). It is a web server bound to `127.0.0.1` on a free port, one page (`runner/ui.html`) and twenty-one routes: the state; run, answer, tell, stop and bring-to-front for the run that is going; changing a job, counting rows of it as done, and taking it off the clock; what is in a file; what a table has, the Mac's own window to choose one, a file that was dropped, a table with a column from a list, and one without the lines that do not add up; open a folder or show a file in the Finder; one earlier run; what the model was told; and the settings, with a check of the model server; and making way for one that is started after it. That one finds it by the address it left in `~/.browser-agent/open.json`, and asks it to quit: two would take the mouse from each other, and to end the old one by hand was the hard part of an update. It says no while a run is going, and else hands on what it is watching. Two parts of it have files of their own: what the runs folder holds (`runner/listing.js`, which only reads) and the settings (`runner/settings.js`). `createStartServer()` makes it, with what it reaches outside itself handed in (the runner's `run`, the runs folder, the settings and the file they are kept in, the Finder, notifications, the model server), so its tests drive the whole of it with a stand-in runner and start no browser and no model; loading the file reads no `.env`. An address the URL parser refuses is answered with an error like any other request: it used to end the process, and the run in it. Because anything that can start a run can make a browser act, every request must carry a random token that exists only in the address the server opened, and must be addressed to the server's own local address, so neither another web page nor a name pointed at this computer can reach it. A folder is opened only by its plain name in the runs folder (the run of a job, by the job's name and its own). A file is looked into only when its id is on the list that the server has just made, so there are no rules for `..`, links and odd names: none of them is on it. (One in the folder of a run is shown by its plain name.) It is shown in the Finder, never opened. The page opens in Safari so it is never a tab of the Chrome the model works in, which also means `stepBack()` brings the page forward when a run ends or asks something.

**The page is one file.** No framework, no build step, no dependency, nothing fetched from the network: `ui.html` holds its styles, its icons (one SVG sprite) and its script, and the server sends it with a policy that lets exactly that one style block and that one script run (a nonce made when the server starts) and nothing else, not an inline handler, not a `style` attribute, not an image or a request to anywhere but the server itself. It matters more here than on most pages: the page shows text that came from web sites the model visited, so everything a run says goes onto it as text (`textContent`), never as markup, and a test fails if the file ever grows an `innerHTML`. The page keeps no state of its own. It asks the server for the state (`/state?from=N`: what is going, the settings, the files, the jobs, the earlier runs, and the run's log lines from line N on) about every second while a run goes, and draws what it is given, so a reload or a second window shows the same thing. A part of the page is drawn anew only when what it is made from has changed (`redraw()`), so nobody loses the button they were on, or the text they had selected. The address after `#` says which view is up: the form, the run, one earlier run, or one file.

**One box.** What people want of a browser comes down to a goal, and to two things that can be added to it: a table, whose rows it is done for, and a clock, on which it is done again. There were four kinds of work to choose from (Research, Errand, Iterate, Watch), and they were only ways to fill in the form; but they had to be chosen before anything could be typed, and with them came seventeen controls. So each control was asked whether it is needed. What the program can find out by itself it does (what proves that something worked: see `proof`). What is about the Mac or the model, and not about the goal, is set once, under Settings. What hardly anyone changes is on the command line alone. What is left is said by a sentence that tells what the run will do, and the words of the sentence are what one clicks to change it: the form used to say everything twice, once as switches and once as that sentence. The four kinds are examples now, and can be started as they are. (They stay for who has files already: without them nothing on the page says what it can do.) An option without a place on the form is not lost when a job that has it is edited there: the form holds a value for every option, names those it has no place for, and a click takes one out. What a run may do is one choice of three (only look, ask first, go ahead) and not two switches, because to only look and to go ahead without asking cannot both be meant.

**The first rows come first.** A table begins with three rows for as long as none was done, and the button for all of them is the quiet one. Whatever is wrong with every row (the goal, the sign-in, a page that says "Saved as a draft") then goes wrong three times and not a thousand. The same goes for a goal that was changed. When nothing was sent or changed on a site for any row, it is the same three that are tried again, since what is wanted is three better texts and not six. When something was, it is the next three. Which of the two is on record already (`proof`, and what a person had to settle), so nobody is asked. While a goal is being changed, the box is the only place that says what comes next: a button beside it would still go by the old goal. And a button does what it says when it is pressed, not what has come to be due since it was drawn. What the page said to each is shown side by side, because that is what a person has to judge once, and the runner cannot.

**What cannot be left out by mistake.** A watch with nothing written down had nothing to compare, and the form called that field optional. Now the field is in the sentence that asks for it, "Tell me when the … changes", and left empty it means something: it tells you every time. With a table it is the same: the field for what a run finds or writes is there from the start, and says that nothing of it comes into the table without a column. (It was a button to press, and whoever missed it had three hundred texts in three hundred folders.)

**Files on the page.** What a person has of all this is files, and they lie in the folder of whichever run saved them. The page used to list jobs and runs, and a table was three clicks into the Finder, without a word on what was in it. Now it lists the files (`createListing()`): the tables and texts of the newest 200 runs (of each run a dozen by themselves), what each job fills in, what the page made, and the tables elsewhere that a person chose. Of each it says how many rows it has, by the same reading that a job uses, when it last changed, and where it came from. Nothing is moved, and there is no index: the list is read from the folders, and a file again only when its time or size has changed (300 runs with 1,200 files take a second the first time and 6 ms after that). A file over 4 MB is not read, because that would hold up the process that moves the mouse.

- *A job is the table it fills in.* It goes by its folder's name, since the file is `table.csv` in every one. There is no other list of jobs: `readJob()` reads how each stands. (There was one, `jobs.json`. When the server finds that file it makes a folder of each and gives the file another name.) It stays on the list when someone throws `table.csv` away, for as long as there is a job. And the page of a table is where its goal is written, changed and answered: the form is moved there, and when the rows have had their runs the page goes there.
- *Every step is a file of its own.* "Products", "Products with price" and "Products with price and text" are three tables, and not one that grows. One that grows would have to be written over: a run that is continued writes its own file anew, a spreadsheet sorts it, and what was added stands beside someone else. The names tell what each is, in the Finder as well.
- *What the disk does not say is in `.files.jsonl`,* a line for each table that the page made (from which, with which column, out of which lists, and who was given which line) or was shown elsewhere. Without it those words are lost, and who has which code is known only from the tables that still say so.
- *Rows that were done with another goal* stay done, and the next goal would take them with the others. So a change of the goal is a line in the record, every row before it is known apart, and the page says how many there are. What was filled in under another name stays beside what is filled in now: a goal that moves on takes nothing with it that was written before.
- *A table that is through needs no other.* In-between tables are the first thing one throws away. So when the one it came from is gone, a job is read from its own table, and only one with rows left cannot go on.

What the form says is one run, unless it has a table or a clock or names the folder of a job. Then it goes to `runJob()`, which is given, in place of `run()`, the function that a single run is shown with. So the page always shows one run, whatever it is a part of, and nothing about steps, questions or Stop is there twice. It goes along with what was started on it, and not with each row after that.

- *Refused is refused as a whole.* What a job cannot start for (a goal that names a column the table lacks, a time that is none) is found before its first run, is said by the form, and leaves nothing behind.
- *To change a job is a call that can run nothing.* A call of `runJob()` that names no rows runs all that are due. So whatever changes a job without running it goes through one function that gives `limit: 0`: its settings, and the rows that a person found to be done.
- *The clocks are in the server's memory.* A watch lasts as long as the program does, and starting the page starts nothing by itself: what goes on alone is what someone set going since. When a job is next due is in its record, not in the clock, so nothing is lost with it.

**Steps instead of a terminal.** The runner's progress is its log lines, and the page used to print them. Now `toEvent()` (`runner/log.js`) sorts each line into what it is (the model replied; a step it chose, with its arguments; how the step went; the finish line; something the user added), and the page shows a step as a sentence with the model's own memo under it. The lines themselves are still there under Log, and nothing was added to the runner for it: the log's wording is the interface, and a test pins it.

**The face.** The logo is a mouse pointer whose two eyes are text carets, and what the eyes look like says which tool is in use, so a person can follow a run from across the room, without reading. `lib/faces.js` holds all of it: the outline of each face, which tool has which (`TOOL_FACES`; a tool without one gets the plain face, and a test fails), and its words. Three things draw from it: the start page, which is given it as a data block; the phone page; and the menu bar icon, which is sent the outline of the face to draw, so that a new face needs no new driver. That is why an outline is only M, L, Q, C and Z with absolute numbers: it is the part of SVG's path language that takes twenty lines to read in Swift. A step often begins and ends between two looks at a run (reading a page takes a tenth of a second), so nobody is shown only the present: the start page lets each step wait its turn and gives it 650 ms, passing over the oldest when more than four wait, and the icon and the phone, which look only now and then, are shown a step for a moment after it has ended (`faceOfStep()`). The model's memo on a step gets a face of its own, before the step's, when it is the first of a reply and longer than a few words (`NOTE_LENGTH`): it is what the model will remember of a page once that page is gone. The page's tab shows a face only when the person is wanted or the run has ended; one that changed with every step would be a distraction in a row of tabs. With the Mac set to reduce motion, the faces change without moving. `node tools/draw-faces.js` draws the picture of them in the README.

**What a run folder says about its run.** The list of earlier runs is read from the runs folder, not kept anywhere else, so a run started from the command shows up too. For that the log holds more lines only the runner writes: `goal: …` under the time it started, `handed back: …` with the texts it was asked for, `the page said: …` with the proof, and `outcome: …` as its last line (`done, goal met · 12 turns · 5200 in / 310 out · $0.0412`). `readRun(dir)` reads them back, with the finish line and the summary. Like the other lines the runner reads back, a line from a page or from the model that starts the same way is written set in by a space, so it cannot be taken for the runner's own: a page that printed `outcome: done, goal met` would otherwise mark a failed run as done on the list. A log is read again only when it has changed, and of a long one only its start and its end.

**Options, settings and what is remembered.** An option is one line in `runner/options.js`: its flag, what may be given, what the page starts from, whether it stays from one goal to the next, and whether a job keeps it. The command, the page and jobs all go by that table, so an option is added, or its rule changed, in one place; the page is told of all of them, has a value for each, and a test asks that each has its words somewhere on it. `forRun()` turns the form into `run()`'s options, as it does the command's flags: what is empty is not chosen, and what cannot be is refused. `formOf()` is the way back, so "Run it again" fills the form with all of a run's options, and "Change the goal" with a job's. Flags given with `browser-agent` and no goal are what the form starts from. Little is remembered, in `~/.browser-agent/page.json`: the windows a goal was last run in, and what is set once under Settings for every run started from the page (`stays` in that table). Everything else is for one goal and goes with it, going ahead without asking above all. A job runs as it was set up, but for what is set once, which is as Settings has it at the time. The other settings there are the ones the command reads from `.env`, each one line in `runner/settings.js` (its name there, and what it may be), and saving writes them there (`runner/envfile.js`): only the lines of the settings that changed, every other line left as it was, the whole file replaced in one step and readable only by the account, since it holds the key. They take effect for the next run without a restart. The key goes one way: once saved it is never sent back to the page, which is told only that one is set. And a key belongs to the server it was saved for: "Check the connection" sends the saved key only to the saved address, and saving another address without a key takes the old key out instead of leaving it to be sent to a server it was not made for.

**A held run says why.** A run's input waits while its Chrome is not in front or while the person uses the Mac, and from the page that used to look like a run that had stopped for no reason. `run()` hands the browser it opened to `opts.onBrowser`, the server asks it for `holdState()` with every state request, and the page says what the run is waiting for, with a button that calls `toFront()`.

**The phone page's address** ends in a long key nobody wants to type, so Settings shows it as a QR code. `runner/qr.js` draws it: byte mode, error-correction level M, the ten smallest sizes, which is 213 bytes and well past any such address, in about two hundred lines and no dependency. It is tested against two codes that were read back with macOS's own barcode reader when it was written.

**Working on the page.** `tools/demo-page.js` serves the same page from the same server with a script of replies in place of the model and a stand-in for the browser, driving the real loop, so the steps, the log and the files are what a real run makes; words in the goal make it ask a question, be held, fail, end without reaching the goal, or use every tool there is. A goal with a table is done at a pretend shop whose prices change, and the jobs it opens with were made by the real job code. Every state of the page can be looked at without a key or a Chrome.

**One folder per run.** Every run has a folder (`<runs folder>/<the goal's first words>` unless one is given; the runs folder is `BROWSER_AGENT_RUNS_DIR` or `runs/`, and a name already taken gets ` (1)`, ` (2)`, always one more than the highest). `openBrowser({ outputDir })` points downloads and screenshots at it, the four file tools work only in it, and the runner's own `run.log` is there too, out of the model's reach: by its name, and by asking the file system whether a name leads to that same file, because on a Mac `Run.log` and `run.log` are one file (under another spelling the model could rewrite the log, and a `finish line:` it planted there was taken for the runner's own by a run that continued the folder). The folder is the run's whole state: a run given a folder that already holds files tells the model so, which is all "continue" needs.

**Files instead of features.** The earlier agent had `save_record`, `save_text`, `save_image` and a report writer. The runner has `write_file`, `append_file` and `read_file`, and leaves the form to the model: CSV for rows, markdown for findings. A file name must be a plain name (`safeName(name) === name`), so nothing is written outside the folder or to a hidden file, and it must name a plain file: not a folder (the pictures of a burst are in one) and not a link, which could lead out of the folder. What `append_file` adds starts on a line of its own, so a first row is never joined to a header that was written without a line break after it. An error from the file system reaches the model with the file's name in place of its location on the disk.

**What keeps a long run small.** Three things, and no summarizing step:

- Only the newest page listing is kept in full; each older tool answer is cut back to its `summary`. The other answers that describe the page or the folder go the same way once the model has seen them: only the newest folder listing (`list_files`) and the newest file read (`read_file`) stay whole, and text read from a page (`read_text`, `get_files`) and the pictures taken of it stay whole only while they are the newest and the browser is still at the address they are of. The newest *file* stays whole, every part of it that was read: a long file is read in parts, and the parts of one file do not push each other out. (They did, when only the newest read was kept: reading the second part of a long report cut the first back, the model read the first again, which cut the second back, and one run went back and forth 84 times. A picture used to stay until the next one was taken, and was sent with every request until then.) What came in since the model was last asked always stays whole until it has been seen, so two files read in one reply both reach the model. All of it is one rule (`tidy()` in `runner/conversation.js`): what can go out of date is shown whole until something newer of its kind takes its place, or the browser leaves the page it is of.
- Every browser tool gets a required `memo` argument, removed before the call reaches the library. Chat Completions does not carry a model's reasoning between turns, so the memo, which stays in the conversation as part of the tool call, is the model's memory of pages that are gone. This is what stops a model going back and forth between two pages.
- Text written to a file is cut to its first 300 characters in the conversation as soon as it is saved, so collected rows leave the conversation as they are written. `append_file` answers with the file's new line count.

**Tripwires and what the page cannot see.**

- *The canary.* Each run gives the model a secret made up for that run, in its opening message, with the rule that it must never be typed, put in an address, saved or passed on. Nothing legitimate needs it, so if it appears in the arguments of any step other than a question to the user or the final summary (its memo excepted), something on a page has taken the model over. The whole reply is checked before any of it is carried out; the secret is looked for as written, in any case, percent-encoded and in base64. The run stops with `tripwire: 'canary'` and says where the browser was. `canary: false` leaves it out.
- *Hidden text.* Text in the page that a person cannot see is a classic way to slip instructions to a model. The extractor leaves out a text node that is outside its document, under 3 pixels high, at most 10% opaque all the way up, squeezed into a box under 3 pixels (screen-reader-only text), or below a contrast ratio of 1.2 against what is painted behind it — `hiddenFromPeople` in `extract.js`. What is painted behind the text is Chrome's own answer (`behindText`): the snapshot is asked for its blended background colours, which Chrome works out for its contrast checks from everything drawn under an element's text, whichever element draws it, down to the page's own canvas. The colour of the letters is their fill colour (`-webkit-text-fill-color`, which is the text colour unless a page sets it apart); letters that show the background through them (`background-clip: text`) or cast a shadow are not judged by colour at all. Whenever Chrome gives no colour (a picture is among what is behind the text) or one in a notation not read here, the text is kept: dropping text a person can read would be worse. A picture is not letters: only the tests about its box apply to it. This replaced a walk up the element's ancestors that took the page to be white: a page that follows the Mac's dark appearance has a dark canvas no element paints, so its white text read as white on white and *all* of it was left out (a plain JSON or text page read as empty on this Mac), and so was text over a dark box drawn by a neighbouring element; pictures in a box with `font-size: 0`, the usual way to close the gaps between inline images, were left out as "too small to read". Asking Chrome adds 1 to 5 ms to a read (measured on pages of 1,200 to 3,700 boxes). The listing ends with one line saying how much was left out and why, and the model is told a page that hides text may be trying to give it orders. Checked on Wikipedia, YouTube, Hacker News, Reddit, BBC News and GitHub: what is left out is screen-reader-only text ("Skip to content") and a counter that fades in when scrolled to; two false positives found there (text cut off by an ordinary scrolling box, and a button colour in `color(srgb …)` notation) were fixed.
- *What changed in the picture.* An action that changes what the page shows but not its text (a video jump, a map pan, a canvas, a swapped picture) was reported as "the page did not change". The controller takes a PNG of the visible page, shrunk in-process to 480 pixels wide, before each page-changing action, and another after the page is read when its text turned out not to have changed (when the text changed, the page changed, and a second picture would say nothing), and compares them pixel by pixel (`lib/picture.js`): a pixel counts as changed when a channel moved more than 24 of 255, the picture when more than 0.2% of its pixels did. Measured: a blinking text cursor changes 0.002–0.006%, a 10-second video jump 42%, one frame step of a near-still video 0–0.06% (no picture size separates that from nothing; single frames are what `capture_burst` is for). The answer then says "its text did not change, but what it shows did (N% of the picture)", and the runner's count of actions that left the page as it was counts only those that changed neither. The picture is taken whole and shrunk by `lib/picture.js` (a box average), not cropped and scaled by Chrome: measured, a `Page.captureScreenshot` with a `clip` at a scale under 1 makes Chrome send the page `pointerleave` and `mouseleave`, then `mouseenter` about 25 ms later, which closes a menu that opens on hover; a picture with no clip sends nothing. It costs about 60 ms a picture on a 3456×1814 screen, against 10–40 ms for the clipped one. The pictures never leave the process.
- *What a page can notice.* Measured on a test page recording every event it can observe: these pictures and screenshots of the visible page send it nothing (no resize, scroll, focus or visibility event, no observer callback, no dropped frame). A crop that reaches past the screen needs `captureBeyondViewport`, which sends the page a resize event, so it is used only when the crop truly reaches past what is on screen (`reachesPast` in `screenshot.js`); a crop or a 25-picture burst of something on screen sends nothing.
- *Passwords the model never sees.* `new_password` makes a 20-character password on this Mac, saves it in the macOS keychain as "browser-agent: SITE" (through `security`'s interactive mode on standard input, never as an argument other accounts could read in the process list), and gives the model only `{{password:SITE}}`. In a `type` step the runner swaps the stand-in for the real password at the last moment, and only when the page is on that site or one of its subdomains, as a password manager fills only on its own site; elsewhere the step is refused. Every answer from the browser (summary, text, page listing) has the password swapped back before it reaches the model, the log or a watcher, and a "the field does not hold it as typed" answer gives no part of it. A later run that types `{{password:SITE}}` finds the password in the keychain.
- *Prompt and Notes on the phone page.* `run()` hands a watcher what the model was given (`onStart`: goal, standing instructions, opening message with the canary hidden) and its notes each turn (`onStep`: the finish line, and each step's tool, target and memo). The phone page shows them in two tabs beside Watch.
- *An emergency Stop on the phone page.* The page for watching from a phone has one control, Stop, behind its key and a confirming tap. It cannot start a run, answer a question or make the browser act, so the worst anyone holding the key can do is stop a run.
- *The phone page cannot be brought down.* It is the one server other devices can reach, in the same process as the run. Its key is compared by hashing both keys and comparing the hashes in constant time: compared directly, a wrong key as long as the real one in characters but not in bytes made the comparison itself fail, and that one request, from anyone on the network and with no key, ended the process. An address the URL parser refuses did the same. Now nothing that goes wrong in answering a request can end the process, and the pictures of the screen it takes are removed from the disk as soon as they are read (they used to stay in the temporary folder after the server).

**Several steps in one reply.** The model is told to send steps that do not depend on each other's result together, because every reply resends the whole conversation. They run in order, and the first one that fails, or a `type` whose field does not end up holding what was typed (`result.differs`: the step worked, but not as asked), stops the rest, which are answered as not carried out. A step that sends, posts, buys or cannot be undone is to go in a reply of its own, after the model has seen the steps before it work. That last part is an instruction, not a lock: the runner cannot tell which click sends.

**Where things stand.** Before every model call the runner ends the conversation with a status of its own (`statusText` in `runner/index.js`): the goal as the user typed it; the finish line, with its first version and the reason when it was changed; the turn and the minutes used, against their limits; the folder's file count by type, the line counts of the files written in this run and the turn of the last save; the address the browser is at, shown as the listing shows it, and which visit to it this is (first visit, visit 2, …); how many times the run has come back to the same spot on that page (its scroll position), once it has been there more than once, which is how scrolling up and down between two places shows; how many actions in a row left the page as it was (the same content hash and scroll position, the library's own test for "did not change") and how many steps in a row failed; and the rule about asking before spending or sending, or that auto-approve is on. It is taken out again before the next turn, so there is only ever one, and it costs the same at turn 900 as at turn 2. When the message before it is the runner's own (the opening, a screenshot, the reminder to call a tool) it is added to that message instead of following it, because some servers refuse two user messages in a row.

It is there because of drift. The goal and the finish line are otherwise only near the start of a conversation that grows by a line per step, and what is far back gets a smaller share of the model's attention. A count the model keeps from its own memos is the kind of fact that drifts, while these come from the folder and the browser. And a server that trims a conversation that no longer fits drops whole messages from the front (Ollama does, without an error), which takes the opening and the goal with it but never the last message. The status reports and does not act: no thresholds, no stuck detection, nothing refused because of it. It is the extractor's rule, report the fact and let the model decide, applied to the run.

**Ending.** Only `done` ends a run as finished; words without a tool call get a one-line reminder, because models think aloud. Limits (turns, minutes) and an AbortSignal end it as `stopped`, an exception as `failed`. The minutes measure working time and exclude the wait for a user’s answer. Each model request gets an abort signal for the remaining time and a user stop. The runner checks the deadline on receiving a reply and before each tool call. An action already in progress can finish. `run` does not throw once it has started: the outcome is `status` in the result. There is no dollar limit, because that needs a price list per model, which would have to be kept current here. What the runner does is pass on what the model's server itself reports: each turn's log line gives, when the server says them, how many of the tokens in it had cached and what the reply cost (OpenRouter reports both), and the result carries the totals (`tokens.cached`, `cost`; the cost is null when no reply reported one). A limit in dollars could be kept from that number for servers that report it.

**The menu bar icon.** While a run goes, an icon in the menu bar says so and what it is doing: working (with the turn), waiting for the person (they are using the mouse or keyboard, or the agent's Chrome is not in front), put away for them with a countdown (`executor.stepAsideOnUserInput`), or asking them a question. It is drawn as the face for the tool in use (see "The face" above), in the one colour the menu bar gives it. Its menu shows the goal and has *Stop the run*, which ends the run like the host's AbortSignal. The input driver draws it, started a second time as `browser-input --status` (`lib/status-icon.js`): the driver itself never runs an app event loop and a menu bar icon needs one, so the icon is its own process, which sends no input. The runner updates it as each step begins, and every 500 ms from `browser.holdState()`. It is best-effort: a driver built before it existed ignores `--status` and says nothing, so after 1.5 s there is simply no icon, and one built before the faces draws a symbol for the state (the driver version was not raised for either, so the published v4 driver keeps working). `statusIcon: false` (CLI `--no-status-icon`) leaves it out. An overlay drawn in the page was ruled out: the model reads the page.

**Authority.** A run works in the agent Chrome's ordinary windows, with whatever is signed in there, unless `signedIn` is false (`--private`), which gives it a private window and so no account to act from. The start page's server takes the same default as `run()`. `ask_user` calls `browser.stepBack()` so the person sees the question, hands it to the host's `ask` function and waits, then calls `browser.toFront()`, because input waits for the browser to be in front; without one, the model is told nobody is there and to leave undone what needs approval. Asking before a purchase or a send is in the system prompt and is not enforced: the runner cannot tell which click pays.

**Room in the context window.** The conversation is never trimmed to make room: old page listings and reads are cut to a line, but every step's call and its note stay, so it grows by a few hundred tokens a step (about 240 to 400 in real runs) and the oldest memory never silently leaves. Instead, with `contextLimit` set (`OPENAI_CONTEXT_LIMIT`), the size of the last request as the provider counted it is held against `contextShare` of the window (default half): from 80% of that the status tells the model to save and call `done`, and at it the run stops with what is in the folder. Half, because models use a long conversation worse well before it is full, and every request resends all of it. Without a limit there is no stop, and an overflow ends the run with the provider's error.

**A word from the user while it works.** `opts.hear()` is asked before every model call for what the user has said to the run since it was last asked (the start page's "Tell it" box). Each note goes into the conversation to stay, as a user message that begins "From the user, while you work:" (added to the runner's own message when that is the last one, as the status is), and into the log as `the user added: …`, a line only the runner writes; a run that continues the folder reads those lines back and is told them in its opening message. It exists because the only way to tell a run something was to stop it and start it again, which costs it everything it had not yet written down: one search was restarted five times in an hour for five facts. The phone page cannot do this, on purpose: it can show and stop, nothing else.

**When a run is finished.** The runner does not know: a run ends when the model calls `done`, and nothing is checked behind that but the `proof` (below). Two things make the model's own judgement better and visible. Before any other step it must call `set_finish_line` and say what will be true when the goal is finished; until then every tool but `ask_user`, `read_file` and `list_files` is answered with an error. The line is written in the log (`finish line: …`, which a continued run reads back), returned as `result.finishLine`, and shown on the start page next to the number of files in the folder. It can be changed by calling `set_finish_line` again, but only with a reason (`why`), and every version is kept: each is written in the log, a change followed by `finish line changed because: …`; a continued run reads them all back; `result.finishLines` holds them in order; and the status, the start page and the command show the first one next to the current one. A line that moved stays in sight instead of quietly replacing the one the run was held to. And `list_files` gives the folder's count, count per type and up to 200 names, so a goal that counts files is checked against the folder, not against the model's memory. The runner does not read a number out of the goal and enforce it: that works only for the simplest wording.

**Tabs left behind.** A private window is removed whole when the run ends. A signed-in run collects the `openedTabId` from confirmed clicks and key presses. The controller watches for a single `Page.windowOpen` gesture on the source page and a single `Target.targetCreated` child of that page during the input. Chrome must report the new target at the requested address. For a link click, that address must also match the link. The driver also checks for intervening human input. Cleanup on success closes the collected IDs with `session.closeTab()`. Tabs opened by hand and popups whose origin is uncertain stay open. After a failure, a stop or an unmet goal nothing is closed: the open tab shows where the work stopped. With `ownTab` the run starts in a new tab, which is closed whatever the outcome, with the tabs it opened: that is for a caller with many runs, where the next one would otherwise start in front of a half-written message. A page the model leaves for the user to finish something on is kept too: `done` with `leave_open: true` (a successful Craigslist sign-up closed the very page where the user was to set the password).

**The model connection** is one function, `complete({ messages, tools, signal })` → `{ message, usage }` in Chat Completions shape (`runner/model.js`). The default uses the `openai` package (an optional dependency) against OpenAI or any compatible server, over Chat Completions or, with `api: 'responses'`, the Responses API. The loop itself only knows Chat Completions shape: for the Responses API the conversation is rewritten item by item on the way out (`toResponsesItems`) and the reply on the way back, with `store: false`, so nothing about a run is kept on the server and the memo remains the model's memory. A host with another kind of model passes its own `complete`; there are no provider adapters in the repo.

**What a run can be given and held to.** Five options that any run can have, and that a job (below) is made of. None of them says what the goal is about.

- *`values`: texts to work with.* The goal keeps its `{{name}}` as the user wrote it, and the texts are listed under it, quoted, as information. They are not put into the goal, because only the goal counts as the user's word, and a text from a table may be one that an earlier run read on a page. What the model types or loads may hold `{{name}}` too, and the runner puts the text in, as it does a password: a long text arrives as it is, not as a model copies it out. Everything is put in at once, so a text that holds `{{…}}` itself is typed as it stands. In an address a text is percent-encoded, unless the address starts with it.
- *`fill`: texts to hand back.* `done` gets an argument for each, and refuses to end the run as a success without them. This is the one place where the runner asks for a form. One run keeps the columns of its own CSV file the same without help; a thousand runs that each know one row cannot, and what comes after them (another job, a spreadsheet, a script) needs the same names every time.
- *`proof`: the words that show that it worked.* `done` is otherwise the model's word. Nobody can be asked to know beforehand what a site is going to say, so a model that changed something quotes it. (Whether it did, it says itself, in `changed`: the runner cannot tell a click that opens a page from one that sends a form, and a warning that nothing confirmed what was only looked up would soon be read past.) The words count when they came up on a page after the run did something and were not there on the page before, so neither a notice an earlier run left nor a word that is always there proves anything. What stands in a field is left out, and so is a page that changed by typing alone, since a run could type the text itself. `done` waits a few seconds for them. When they did not come up the model is told, and can put it right once; then the run ends without a proof, and the person is told that nothing on the page confirmed it. That does not make the goal unmet: some pages say nothing, and a job would stop at its fifth row for it. The runner knows that the words came up, not what they mean. That is for a person to judge, once, on the first rows. A caller who does know the words gives them; then the goal is met only with those, and when they do not come the model is told not to do the step again to make them come.
- *`readOnly`: change nothing.* An instruction, in the opening message and in every status, not a lock: searching a site takes clicks and typing too, and the runner cannot tell a click that opens a page from one that sends a form.
- *`notes`: a file that runs share.* The newest 30 lines are in the opening message, as information, and `add_note` adds one of at most 300 characters. A note reaches every later run, and may repeat what a page said, so it is short, never an instruction, and drops out of sight in time.

`onAct` tells the caller of the first step that can change something on a site before it is carried out. Which steps those are is in the registry (`acts` in `lib/actions.js`): clicks, typing, keys, a file handed over and a dialog answered. Going to an address does not count, although a site can be built so that it should.

**A job: one goal for every row of a table** (`runner/job.js`). `runJob()` calls `run()` once for each row, one after the other, and adds nothing to the conversation. So everything about a run holds for a row: its folder, its log, its limits, its questions. What the runs share is files in the job's folder. The table goes in and comes out with more columns, and `each` can name another job, whose table it then takes: that is how one job hands its work to the next, and how a person can look at it in between. A table is known to be a job's by the three columns only a job writes, not by where it is, so a copy with rows taken out of it is as good.

- *Nothing is done twice.* A row goes on record (`rows.jsonl`, a line at a time, flushed to disk) before its first step that can change something. If the run then fails, or the program is cut off, the row says `check` and only a person moves it on. If it went well the row stays done, also when the job before has another text for it by now: someone who was written to is not written to again because the letter got better. (Its table goes on showing what was sent.) For all this the runner goes by the step that was taken (`onAct`), and not by whether the model says that it changed something. A row that changed nothing is tried again by the next call. The record is a file of its own and not a column of the table, because a spreadsheet that has the table open would save its old copy over it.
- *What does not add up is refused, unless the file itself says how it was meant.* A model that writes a CSV file forgets the quotes now and then, and a value with two commas in it then pushes the e-mail address two columns to the right. Guessing by what looks right would one day type someone's city where their name goes. But in a file whose first line has no space after its commas, a comma that has one is part of a sentence; if every such value goes on with the text before it and the line then has as many values as there are columns, that is how it was meant. The same goes for the three digits after a comma in 12,500. The lines that are whole have a say in it: when two such numbers stand side by side in one of them, a comma between two proves nothing, and when an address, a link or a number would come to stand in a column that has something else in them, the line is refused. (Only the whole ones, and only numbers that stand by themselves: a date before a number once made a file of 240 lines unreadable. A line with an empty value too many is looked at in this way too. It was once taken as it stood, and a text that had come apart then ran over into the empty last column.) The cause is dealt with where it arises: `write_file` and `append_file` refuse a row of a CSV file that has more values than the first line names, or a space after some of its commas and not after others, while the model still has the row in front of it.
- *A line of its own from a list* (`readList()`, `withList()`). Codes come bare, under a heading, as a column among others, or in ten files of a hundred each. The one mistake that matters is to hand the heading to somebody, so a first line that is unlike the lines under it (a small letter, a space, no number) is taken for one: a first code that is lost that way hurts nobody. Pairs are made once and written down as a new table, so a person keeps the same code whatever is run, and run again. They hold from one table to the next as well. Who was given which line is on record from that moment, and the tables made here are looked through too, so a list can be used again, for more people or for the same ones, and no code goes to two, whatever became of the first table. A record alone would keep codes from everyone for good that were given out by mistake; so those that stand in no table any more can be given out anew, when a person says so.
- *A row is its number.* The number a spreadsheet shows, the same in every table of a chain, also past empty lines. Telling rows by what is in them would be worse: a spreadsheet that saves a file can change every date and number in it, and every row would look new. Instead, a row that was begun has to be what it was. When what it had stands in some row now, the rows were moved, as by one put in at the top, which would give every row the next one's record: such a table is refused before anything runs. When it does not, a text was put right, and a person says whether the row is done all the same or is to be run again: what was written for it may have been read and found good. (On a clock, where nobody is there to be asked, it is run again if that does no harm.)
- *The table is the job's, and read-only,* so that a spreadsheet asks for another name when changes are saved. One that was made writable is someone's work: it is kept under another name, and the job writes its own again. A text that a spreadsheet would run as a formula is written with an apostrophe before it, since what a run fills in comes from web pages.
- *It stops* when the user stops a run, when the canary does, and after five rows in a row that were not done. A model server that is down or a sign-in that ran out fails every row, and that is not worth a thousand tries.
- *What the pages said is held side by side.* Of a thousand rows that all say `done`, the three where the page said something else are the ones to look at. So the words are a column of the table, and `proofs()` gives what most rows were told and the rows that were not. Numbers and a row's own texts are left out of the comparison: "Order 1001 placed for Ada" and "Order 1002 placed for Bob" say the same.
- *One process at a time.* The file `running` holds the process id; one left by a program that is gone is taken over.

**A job on a clock** (`every`, `watchJob()`). Going through the rows once is a pass. A new one begins with a line of its own in the record, and from there on no row has been run yet, but for those to check. That is all there is to it: a pass that is cut off is carried on with like any other, and a program started anew finds in the record when the next one is due.

- *Only reading repeats by itself.* The clock begins a pass when the job only reads, or has no table, so that the goal is one thing that is wanted each time. On any other job it does only what is new. Someone who puts a finished mailing on a clock most likely wants the new names to be written to, and not everyone again; and if they do want that, there is a word for it (`again`). For the same reason a row that failed there is not tried again by the clock, and five in a row take the job off it: someone has to look.
- *A change is found by comparing, not by the model.* The model is not shown what it said the last time, since it would tend to find it again. What it hands back is compared as text, leaving out what is only a way of writing (capitals, spaces, `1,299.00` for `1299`). When in doubt it counts as a change: a false one costs a look, a missed one is what the watch was for. A first reading is no change, and neither is another product under the same number.
- *It is never silent.* A watch with nothing written down has nothing to compare, and used to look for ever without a word. Now it says each time what came of it.
- *News, or a table that was reworked.* A job that changes things refuses a table in which a row it has done is another. But when the text that changed is one that the job before fills in, the row is the same and its price is not: then the clock takes it for due again. That is what makes two jobs, each on its clock, keep one thing in step with another.
- *`changes.csv` only grows,* and is written from the record like `table.csv`, so a crash cannot lose a line of it. A job that takes it as its table acts on each change once, by the rules that every table has. (There, two rows with the same texts are two events: a price can go up, down, and up again.)
- *Whose turn was longest ago comes first,* so passes that are always cut short still get to every row.

**Runs take turns** (`runner/turns.js`). A run waits, before it opens its browser, until those that came before it have ended: there is one mouse, and two runs that use it at once would type into each other's pages. The turns are files in `~/.browser-agent/turns`, one for each run, so they hold between programs, and the oldest whose process is alive goes. Since every row of a job is a run, a goal that is typed while a job goes on comes after one row and not after a thousand. The wait does not count as the run's working time.

A folder with a `job.json` and no `run.log` is a job's: `run()` does not start in it, and it is not in the list of earlier runs.

**What it leaves out, deliberately:** planning steps, reflection turns, stuck detection, report writing, per-task schemas (but for `fill`, above). A goal that needs structure says so in its own text. If one of these seems needed, the first question is whether the system prompt or the goal can carry it.

## Output files (`lib/output.js`)

`take_screenshot` and `save_file` write into one directory: `output.dir` (default `output/`, relative to the working directory), or `openBrowser({ outputDir })`. File names for downloads come from a URL the page supplied, so they are treated as untrusted: reduced to a base name (no directory part, no control or reserved characters, no leading dots), shortened to fit the filesystem with the extension kept, and never allowed to overwrite — a taken name gets `-2`, `-3`, … and the file is opened with `wx`.

---

## Configuration

Almost every knob lives in `browser-agent.config.json` in the working directory (or the file named by `BROWSER_AGENT_CONFIG`), loaded by `lib/config.js`. Resolution order, lowest to highest priority:

```
DEFAULTS (lib/config.js)  <  browser-agent.config.json  <  env vars  <  openBrowser({ config })
```

**Protected settings.** Five settings are taken only from a settings file that is the user's own (`PROTECTED_SETTINGS` in `lib/config.js`): `executor.binPath` and `chrome.executablePath` (they name a program to run), `output.dir` (where files are written), `page.allowLocalAddresses` (it switches off the guard on local addresses) and `upload.dir` (which files may be given to a page). A file named with `BROWSER_AGENT_CONFIG`, or passed in code, is the user's own. The file merely found in the working directory counts as theirs only if it and its folder belong to the current user and nobody else can write to them — the rule OpenSSH applies to its own config. From any other file a protected setting is ignored with a warning, unless it is the default anyway.

`deepMerge` skips `undefined`, so a partial override never wipes sibling defaults. A section that is not known — a typo, or one left over from the removed agent (`models`, `loop`, `log`, …) — draws a one-line warning rather than being carried along silently, and so does a value of the wrong type (`"waitForChange": "yes"`), which is dropped in favour of the default. The settings that used to time the waiting (`settle`, `page.pollMs` and the like) are no longer read, and say so. The same check runs on `openBrowser({ config })`.

A few settings are environment-only: `BROWSER_AGENT_CHROME_PATH` and the debug switches (`BROWSER_AGENT_DEBUG_COORDS`, `BROWSER_AGENT_DEBUG_FRAMES`, `BROWSER_AGENT_DEBUG_TABS`).

| Key | Default | Meaning |
|---|---|---|
| `chrome.executablePath` | `null` | Explicit Chrome/Chromium path (also `BROWSER_AGENT_CHROME_PATH`). |
| `chrome.themeColor` | `"#e8710a"` | Tint of the agent's Chrome, so it is plain which window is controlled. Written into the profile's `Default/Preferences` (`browser.theme.user_color2`, with Chrome's "vibrant" variant) by `launch()` before Chrome starts, since Chrome reads its settings only at start; a Chrome already running keeps its look until it is next started. Only the colour: Chrome's own dark setting was ruled out because it also switches web pages to their dark versions (measured: `prefers-color-scheme: dark` becomes true), which would change what the agent reads. `"none"` leaves the theme alone. |
| `page.inResults` | `true` | Put the fresh listing in the result of every page-changing call. |
| `page.waitForChange` | `true` | After an action, wait until the page has reacted and come to rest before reading it, on its own signals (*Waiting for the page*). `false` reads it straight away. |
| `upload.dir` | `null` | The folder `upload_file` may give files from, and no other; `null` leaves uploading off. A protected setting. |
| `page.allowLocalAddresses` | `false` | Let `navigate` and `save_file` use addresses on this computer and its network, and show such pages to the model. Off, they are refused, and a local page reached by a link is held back (`lib/address.js`): its content is not shown, and only `navigate`, `back`, `wait` and `read_page` run until the browser has left it. A frame at such an address inside a page that is allowed is not read, and no picture is taken that would show it. Whether an address is local is decided by where its name actually leads. |
| `view.*` | — | How the listing is rendered (see *Page listing*). |
| `executor.binPath` | `null` | Override path to the `browser-input` driver binary. Like `chrome.executablePath` it names a program to run, so it is one of the protected settings (below). |
| `executor.pauseOnUserInput` | `true` | Pause input while the human uses the mouse/keyboard, auto-resume when idle (the second check of `waitUntilSafeToSendInput`). CLI: `--no-pause-on-user-input`. |
| `executor.userIdleMs` | `null` | How long the human must be idle before input resumes. `null`: the Mac's double-click interval (the person's own setting, in System Settings), which the driver reports with every idle check. CLI: `--user-idle-ms`. |
| `executor.stepAsideOnUserInput` | `true` | On the person's first mouse or keyboard input, minimize the browser and hold every call and input until they have been quiet for `stepAsideResumeSeconds`; then restore it, make it fill the screen, bring it to the front and carry on (`lib/step-aside.js`, polling the driver's idle check every 250 ms). Calls wait as well as input because a minimized window draws no frames, and the wait for a page to come to rest counts them (measured: `requestAnimationFrame` never fires; reading the DOM and screenshots still work). CLI: `--no-step-aside` turns it off. |
| `executor.stepAsideResumeSeconds` | `10` | Seconds without input before a browser put away comes back. CLI: `--step-aside-seconds`. |
| `executor.raiseChromeOnStart` | `true` | Setup foregrounds the agent's Chrome (by its process id) so the gate is satisfied without manual clicking. |
| `executor.maximizeChromeOnStart` | `true` | When setup has run, the window of the tab the controller works in is made to fill the screen, if it is an ordinary window: Chrome's own window command (`Browser.setWindowBounds`, state `maximized`), which on a Mac is the window's zoom, not full screen in its own Space. A window that is already maximized, full screen or minimized is left alone, and so is a window the person resizes later in the run. Measured: the command returns once the window and the page have their new size (about 0.36 s, the Mac's animation), so nothing waits after it. |
| `executor.frontmostTimeoutMs` | `0` | While input cannot reach the browser — it is not frontmost, or its window is covered at the aim point — wait for as long as that lasts; the run ends with a fatal error only when the browser's process has quit. A number of ms ends it after that long instead. CLI: `--frontmost-timeout-ms`. |
| `executor.humanize.*` | — | Motion/timing knobs for the input driver (see *Humanize config*). |
| `screenshot.format` | `jpeg` | `jpeg` or `png`. |
| `screenshot.quality` / `croppedQuality` | `55` / `92` | JPEG quality for a whole-viewport shot / a shot cropped to a ref. |
| `output.dir` | `output` | Where screenshots and downloads are written. |

There is no model, provider, API key, prompt or run-log setting: none of that exists in the core.

---

## Setup (`lib/preflight.js`)

`openBrowser()` runs setup first unless told not to (`preflight: false`): the `browser-input` driver present and at the expected version (`DRIVER_VERSION` in `lib/driver.js`, bumped together with the constant of the same name in the driver's source), input permission available (macOS Accessibility), the project's own Chrome running on its isolated profile (`~/.browser-agent/profile`), and that Chrome brought to the front. Each step is a no-op when already satisfied. Setup errors are `PreflightError`s whose message is meant to be shown as-is.

The driver is built from the source in the checkout whenever a compiler is present. On a Mac without the developer tools, setup offers a release download instead; the downloaded binary is installed only if `codesign` verifies it against this project's Apple Developer ID team and it reports the expected version. An outdated driver is never a fallback: the executor refuses to start with one.

"Our" Chrome is the one running on our profile directory, and Chrome itself keeps a lock there saying which process that is (`SingletonLock`, a symlink to `<hostname>-<pid>`). `lib/launch.js` reads it, checks that the process is alive, is ours and is a browser process started on that directory, and — to find its port — that the browser answering on the port in its command line reports being that process. A Chrome that is still starting is waited for, not killed. Chrome is started without `--remote-allow-origins`: with it, any web page that learned a tab's id could connect to the debugging port.

---

## Open / deferred decisions

- **Per-element interaction inside a cross-origin frame.** A cross-origin iframe is reported as one unreadable region. Reading and acting inside it needs multi-target stitching — deferred.
- **Typing a URL for real.** `navigate` uses `Page.navigate`, and nothing is typed in the address bar. Doing the load from the keyboard was tried and removed (dropped characters, stray tabs), and so was typing the address for show. There is no reason to revisit either: a page cannot see the address bar, and the request looks the same.
- **Local addresses reached by a link.** The rule in `lib/address.js` covers the addresses given to `navigate` and `save_file`, and keeps a local page from being shown. Stopping the request itself — a link, a redirect — needs interception at the network level (`Fetch`).
- **Fixed waits in the input path.** The waits for the page are event-driven (*Waiting for the page*). The pauses inside the input executor (`postFocusPauseMs`, `postClearPauseMs`, the pre-click pause, typing and mouse speeds) and the input guards (`userIdleMs`, `frontmostTimeoutMs`, the driver's reply allowance) are still fixed durations.

---

## Glossary

- **Brief** — one snapshot of the page, emitted by `extract.js`: elements, text, regions, discovered images, lookup, viewport.
- **Ref** — a short string naming a node in a listing: `@e<n>`, `@t<n>`, `@r<n>`, `@v<n>`. Once it has passed through the controller it belongs to one element for as long as that element is on the page, and is never given to another.
- **Page listing** — the deterministic text rendering of a Brief that a model reads. No `lookup`.
- **Action** — one parsed tool call: a verb, an optional ref, and args.
- **Observation** — the outcome of one executed Action.
- **Controller** — the `Browser` object from `openBrowser()`: tools, `observe()`, `call()`.
- **Host** — whatever uses the controller and owns the model: your code, an agent framework, the runner.
- **Driver** — the native `browser-input` helper that posts real mouse and keyboard events.
- **Settle** — the wait after an action until the page has reacted and come to rest, judged by its own signals (`lib/watch.js`).
