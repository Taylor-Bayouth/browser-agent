# Example: a model drives the browser

`agent.js` is a complete, small agent: it takes a task, asks a model what to do,
carries out each tool call in a real Chrome, and prints the model's answer.

It is the only code in this repo that talks to a model. Everything it needs from
the library is five things: `openBrowser()`, `browser.tools`,
`browser.observe()`, `browser.call(toolCall)` and `browser.close()`.

## Run it

From the repo root, after `npm install`:

```bash
node examples/openai/agent.js "On en.wikipedia.org, what year was Ada Lovelace born?"
```

It asks for a model id and your OpenAI API key (typed without being shown), sets
up the browser, and then prints each step. This is a real run against a small
test page with a search box, served from the same computer (see *Pages on your
own computer* below):

```text
turn 1 · 1852 in / 106 out
  → navigate {"url":"http://127.0.0.1:54243/"}
  ok: loaded http://127.0.0.1:54243/

turn 2 · 1956 in / 87 out
  → type {"ref":"@e2","text":"apples"}
  ok: typed "apples" into "Fruit name"

turn 3 · 2035 in / 63 out
  → click {"ref":"@e5"}
  ok: clicked "Search"

turn 4 · 2113 in / 45 out
```

The answer goes to standard output; everything else goes to standard error.

Chrome must stay in front while it works, because the clicks and keystrokes are
real. Leave the mouse and keyboard alone; if you touch them, it pauses until you
stop.

## Settings

| Setting | Flag | What it is |
|---|---|---|
| `OPENAI_MODEL` | `--model <id>` | The model to use. It must support tool (function) calling. |
| `OPENAI_API_KEY` | | The key for it. Asked for if not set. |
| `OPENAI_BASE_URL` | `--base-url <url>` | Optional: another server that speaks the OpenAI Chat Completions API. |
| | `--max-turns <n>` | Stop after this many model turns. Default 30. |
| | `--images` | Also show the model the screenshots it takes. Only for a model that can read images. |

Put the first three in a `.env` file in the directory you run it from to skip
the questions (see `.env.example` at the repo root). A task that starts with a
dash goes after `--`.

### Pages on your own computer

By default the browser will not open addresses on this computer or its network
(`localhost`, `127.0.0.1`, `192.168.x.x`, …): a page the model reads could
otherwise send it to your router or to a service running locally. To work on a
site you run yourself, turn that off in `browser-agent.config.json` in the
directory you run from:

```json
{ "page": { "allowLocalAddresses": true } }
```

### A local model

Any OpenAI-compatible server works. For Ollama:

```bash
node examples/openai/agent.js --base-url http://127.0.0.1:11434/v1 --model <model> "…"
```

No key is needed: press Enter when asked. When there is no terminal to ask
on, it goes ahead without one.
Nothing leaves your machine except the pages the browser loads.

## How it works

1. `openBrowser()` gets the machine ready and connects.
2. The task and the first page listing go to the model as one message, along
   with `browser.tools`.
3. Each tool call the model returns is handed to `browser.call()`. The answer
   comes back ready to append to the conversation, and already contains the new
   page listing.
4. When the model replies in plain text instead of calling a tool, that is the
   answer, and the run ends.

Two details are worth copying into your own code:

- **Only the newest page listing is kept in full.** Each older one is cut back
  to its one-line summary (`result.summary`) as soon as a newer listing exists.
  The conversation then grows by a line per step instead of a page per step.
- **Screenshots go to the model as a follow-up message.** A tool answer can only
  hold text, so with `--images` the picture is attached to a user message right
  after the tool answers. Without `--images` the model is only told where the
  file was saved.

The example uses OpenAI's official Node library. It is installed for the
example only: the library in this repo does not depend on it.
