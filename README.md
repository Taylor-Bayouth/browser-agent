<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo-dark.svg">
    <img src="assets/logo.svg" alt="Browser Agent" width="380">
  </picture>
</h1>

**Regular Chrome. A page your model can read. Real mouse and keyboard.**

Browser Agent is browser control for AI models. It reads a live Chrome page into
a compact listing, describes what it can do as OpenAI-style tool definitions,
and carries out the tool calls a model sends back with OS-level input.

The library does not connect to a model. You bring the model — OpenAI, a local
Ollama, anything that speaks OpenAI's function-calling schema, or an agent
framework — and pass three kinds of objects through: tool definitions out, tool
calls in, tool answers out.

```js
const { openBrowser } = require('browser-agent');

const browser = await openBrowser();
const page = await browser.observe();        // what the model reads
// → give `browser.tools` and `page.text` to your model, get tool calls back
const result = await browser.call(toolCall); // real click, real keys
messages.push(result.message);               // the answer, ready to send back
```

If you would sooner hand it a goal than write that loop, a small runner comes
with it:

```bash
node runner/cli.js "Collect the name, price and rating of the ten best-selling \
desk lamps on …"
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

A few more rules shape the listing, all decided by the page's structure, never
by which site it is:

- **What the page puts in one box stays together.** A product card, a column
  of text, a menu, a table cell: everything inside one element of the page is
  listed in one piece, so a card's button stays with that card's title and a
  sidebar of small links is never dealt in among the content beside it. The
  boxes inside a box are then read top to bottom, left to right.
- **A table row is one line.** Its cells follow one another with ` | ` between
  them, each thing in a cell written exactly as on a line of its own, ref and
  all. An empty cell leaves its place empty, so every value stays under its
  heading; a place taken by a wider cell from the left shows `<`, and one taken
  by a taller cell from the row above shows `^`:

  ```text
  [@e4] columnheader "Name" | [@e5] columnheader "Price" | [@e6] columnheader "Stock"
  [@t31] "Widget" | [@t32] "$5" | [@t33] "12"
  [@t34] "Gadget" |  | [@t35] "7"
  ```

  What is a table is Chrome's own call (it tells a table of data from one that
  only lays a page out).
- **One line for one thing.** A heading that is just a link, or a box inside a
  link that only repeats it, is folded into the link's line (`(heading)` marks
  the first).
- **Long addresses are shortened, never lost.** A long query value or path
  segment is cut short with `…`, every parameter name kept; `navigate` and
  `save_file` go to the full address when given the shortened one.
- **Text a person could not see is left out**: the same colour as what is
  painted behind it, one-pixel type, pushed off the page, squeezed into a
  screen-reader-only box. What is behind the text is Chrome's own answer, the
  one it works out for its contrast checks, so a dark page or a coloured box
  drawn by a neighbouring element is seen for what it is. A line at the end of
  the listing says how much was left out and why; hidden text is a classic way
  to slip instructions to a model. When what is behind the text cannot be told
  (a photo, say), it is kept.

The listing says what a control is and what state it is in — a ticked box, a
pressed toggle, a button the page has disabled, what a closed dropdown offers,
which field takes several lines — and anything Chrome says can take the
keyboard is listed as a control, whatever it is built from (a date field, the
triangle that opens a details box, a plain box a page made into a button). It
includes what is inside frames from the same site, in place. What it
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
npm start
```

That opens the [start page](#the-start-page) in a window of its own. The first time, it
asks you to choose a model: one that supports tool (function) calling, and its
key. For example `gpt-5` with an OpenAI API key, or a local model through
Ollama, which needs no key. Settings on the page has both as one-click choices,
checks that the server answers, and keeps what you choose in `.env`. Then type
a goal and press Start.

Or give it a goal from the terminal, which asks for whatever `.env` leaves out:

```bash
node runner/cli.js "Go to github.com/trending/javascript and tell me the top \
three repositories."
```

Either way you see each step as it happens. See
[Give it a goal](#give-it-a-goal) below.

The first run sets the machine up. **It pauses once for a permission:** macOS
must allow your terminal to use Accessibility. Turn it on in the System Settings
pane that opens, then press Enter. If macOS has not caught up yet and the run
stops, just run the same command again.

- builds the `browser-input` helper, the driver every mouse and keyboard
  action goes through, from the source in this checkout. That needs the Xcode
  command-line tools (`xcode-select --install`). On a Mac without them, setup
  offers a signed helper from GitHub Releases instead; it is used only if
  Apple's signature check says this project signed it and it is the version
  this code expects
- checks OS input permission: requests Accessibility permission and opens the
  correct System Settings pane (the pause described above)
- launches regular Chrome with a profile of its own under `~/.browser-agent`,
  never your everyday one, brings it to the front, and makes its window fill the
  screen (turn that off with `executor.maximizeChromeOnStart: false`), or the
  room beside the [start page](#the-start-page)
- tints that Chrome orange, so it is plain which window the agent controls.
  Change the colour with `chrome.themeColor` (`"#rrggbb"`, or `"none"` to leave
  its theme alone). It is applied when that Chrome starts: if it is already
  open, quit it once and the next run brings it back tinted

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

## Give it a goal

The runner is one loop and one folder. A model works the browser toward your
goal, and whatever the goal produces is saved in a folder for the run, or as records
in one of [your lists](#lists):

| Goal | What ends up in the folder |
|---|---|
| "Collect the name and price of every kettle on …" | `kettles.csv`, added to a few rows at a time |
| "Research … and write up what you find" | a markdown report with its sources |
| "Download ten pictures of cats from …" | the image files |
| "What year was Ada Lovelace born?" | nothing: the answer is the summary |

```bash
node runner/cli.js                      # the start page, in a window of its own
node runner/cli.js [options] "<goal>"   # a run, here in the terminal
```

It is not published on npm. To have it as a command named `browser-agent`
anywhere, run `npm link` (or `npm install -g .`) once in the cloned folder.
Then `browser-agent` alone opens the start page, and `browser-agent "<goal>"`
runs in the terminal.

### The start page

`browser-agent` with no goal (or `npm start`) opens a page in a dark window of its
own: a box for the goal and a Start button. When you press it, that window moves to
the left of the screen, and the Chrome that does the work, which is orange, has the
rest. Once the work is done that Chrome quits, and the window is where it was.
Make it wider or narrower beside a run, and that is how wide it is the next time.

Started again, as after `git pull`, it takes the place of the one that is open and goes
on with what that was watching. While a run is going there, it leaves that one alone and
shows you its page.

Most goals need no more than the box. Under it are two things that can be added, **Save to a list** and
**Repeat**, and four examples show what comes of them until a first goal went well:

| Example | What it is for | On the command line |
|---|---|---|
| **Look something up** | It looks, and saves what it finds. | `--read-only` |
| **Get something done** | It does one thing for you, and asks before it sends or buys. | no options |
| **Fill a list** | It saves what it finds as records in one of [your lists](#lists). | `--into <list> --fields <names>` |
| **Keep an eye on something** | **Repeat**: it looks again [on a clock](#the-same-job-on-a-clock), and says what changed. | `--job <name> --every 6h --read-only` |

To have the same thing done for every record of a list, open that list and say it there, under
**Do something for each** (`--job <name> --each <list>`, see [below](#one-goal-for-every-row-of-a-table)).

- **What you type is the goal, and it stays in the box**, also when the program is started again, until a run of
  it went well. When one fails, or you stop it, the goal is back in the box with its options, and **Try again**
  on the page of how it ended starts it as it was. **Recent** has the goals from before, to choose one again.
  Each [list](#lists) has a box of its own on its page, and what fills that list stays there for good.
  (It is in `.boxes.json` in the runs folder. Going ahead without asking is not kept: you choose that each time.)
- **Save to a list** asks which one, or makes a new one, and your goal goes along to the page of that list.
  What to save about each record belongs to the list, and not to the goal: see [its fields](#lists).
- **Repeat** asks how often, and one more thing: what it is to tell you of when it changes. Left
  empty, it tells you every time.
- **Whose sign-ins it has** you choose beside those. **Guest Browser** is nobody:
  nothing is signed in there, and nothing of it is kept. For sites that need you to be
  signed in, choose **New profile…** and give it a name, such as `Socials`. A Chrome opens,
  where you sign in to the sites you need, and then you press Done. From then on that profile
  is in the list: what runs in it is signed in there, and acts as you. When a site has
  signed you out, the same menu opens its Chrome again. That Chrome has no debugging port,
  so nothing here can read what you type in it. A profile is a folder in
  `~/.browser-agent/profiles`, which the menu shows in the Finder: rename it there, or
  throw it away. (What you signed in to before there were profiles is in **Main profile**.)
  The page goes on with the one you used last.
- **Whether it asks** stands beside that. It **asks first** before it sends or buys, **only looks**, or **goes
  ahead** without asking. That is for this goal alone, going ahead above all.
- **What is set once is under Settings**: the model and whether it is shown its screenshots,
  what the agent does when you use the mouse, the icon in the menu bar. The
  options that few need are on the command line alone. When a job has one, it stands in the
  line under the goal, and its × takes it out.
- **The ⋯ menu** saves a goal for later, sets when it is to stop (after 2 hours, if you say nothing), or
  copies it as a command for the terminal. Options given when the page is opened
  (`browser-agent --private`) are what it starts from.
- **While a run goes** the page shows each step as the model takes it, in
  plain words with the model's own note, plus the time, the steps, the tokens
  and the cost so far. Beside them the logo looks back at you, and its face is
  the tool in use (see [the faces](#the-faces)). You can use the Mac meanwhile: the run waits,
  and goes on 3 seconds after you were last at one of the two windows, or 10 in another app.
  While you are writing on the page it does not take the keyboard from you. When the run is
  waiting because its Chrome is behind
  another window, the page says so and has a button that brings it to the
  front. A question from the model appears as a card to answer. The box at the foot
  of the window is to **tell it something while it works**: a fact, a correction, a place to look.
  The run reads it before its next step and carries on, so nothing has to be
  stopped and started again to add to a goal. What you told it stays in sight under the goal, and
  **Keep it for next time** adds it to the goal in its box. Stop ends the run. The full log,
  and the full prompt that the model was given at the start, are a tab away.
- **When it ends**, or the model has a question, the page comes back to the
  front: how it ended, the summary, what the page said that shows it, the list it
  filled, the reports and pictures it saved, and what comes next as a button: to look at that list, to try
  it again, or to change the goal. What is wanted less often, such as to continue in the same folder, is in
  the ⋯ menu beside them. When it was for the records of a list, the page goes to
  that goal, with the records just done, up to ten, on top. Its Chrome quits, unless something
  is left there to look at: where the goal was not met or you stopped it, or a page that it
  left for you. Then it stays beside the page, which has a button that closes it.
- **Your lists** and **your saved goals** are under the box. A goal you saved, or one that goes
  through a list, says how many records are done, what has changed, when it looks again, and which
  records need you, each with what its run did and two buttons: it was done, or run it again.
- **Earlier runs** are one line at the end, to open: how each ended, with its
  summary, what it saved and its log, and Continue to carry on in its folder.
- **Settings** has what `.env` holds, so nothing has to be edited by hand: the
  model and where it runs (OpenAI, OpenRouter, Ollama or LM Studio on this Mac,
  or any other server's address), the API key, a button that checks the
  connection and lists the server's models, the advanced model settings, how it works beside you
  (kept in `~/.browser-agent/page.json`, not in `.env`), where everything is kept,
  the page for a phone (with a QR code to scan), and where Chrome is if it is
  somewhere unusual. Saving writes those lines of `.env` in the folder
  the page was started in and leaves every other line as it was; the next run
  uses them, with no restart. The key is never sent back to the page once
  saved, and a key saved for one server is not kept for, or sent to, another.

The page is a single file with no framework and nothing loaded from the
network. It is served to this computer only, and only the page that the
command opened can start a run. `--no-open` prints the address without opening
it, for the browser you choose (not the agent's own Chrome).

To work on the page itself, `node tools/demo-page.js` serves it with a pretend
model and a pretend browser, so every state can be looked at without a key or
a Chrome.

### Lists

What you collect is a list: contacts, kettles, shops. It has the fields you name and a record for each
thing, and you never have to look for a file.

- **Fill it** by having the browser find records for it, by importing data (a CSV file, which Numbers and
  Excel can export, or a text with a line for each), or by hand. You can drop a file on the page. What the
  browser is to find you say on the list's page, and it stays there with the list: press Start
  for more of the same, or change it first.
- **Say what to save about each** under **Fields**: `name`, `email`, `phone`, a line for each. There you
  add one, take one out or give one another name. (The goals that use it go on with the new name.)
- **Tick Required** for what every record needs. One without it is not thrown away: it is kept under
  **Incomplete**, and it does not count, is not exported, and no goal goes through it. So "find 20 shops" means 20
  that have all of it. Complete one by hand, or press **Find what is missing** to have the browser look. A text
  that only says that there is none, such as "N/A" or "not listed", counts as missing, unless you typed it.
- **An email address is saved only when a page showed it**, or you gave it yourself. Mail to one that the browser
  worked out from a name and a domain bounces, so that is left out, and the result names it when none was found in
  its place. It has to stand there as an address: one that is spelled `jane [at] hart [dot] com`, or is only in a
  picture or a file, is left out as well. To check one, open the page it is from: click the number of its record.
  That a page shows it does not mean that it is right: a search also shows what was typed into it. Phone numbers
  and links are not checked that way, and neither is a file that a run writes.
- **Look at it, search it, change it** on its page. Click a text to change it. What you typed yourself stays:
  no run and no import writes over it.
- **One field tells records apart**, such as `email`: who is found again is updated, and not
  added twice. It is picked for you, and the ⋯ menu changes it.
- **More** is what a run found beside the fields, such as an extension that only some have: it stays with
  that record, and is no field that all the others leave empty. Click one to make it a field of the list.
  (**Also keep anything else useful it finds**, under Fields, turns that on or off.)
- **Do something for each**, beside **Find more**, is for a goal that is done for every record. A click on a field
  puts it in the goal, where it is a pill, and the record's own text goes in its place. Each run sees all of its
  record, so you need a pill only where the exact text belongs. **Save what it finds** puts what comes of it in
  a field of the list, one that it has or a new one, such as `text`: without that, it is not saved. It begins with
  **Try 3 first**, so that you can read what comes of them before **Run the other 237**. Not right yet? Change
  the goal, and try the same three again. (Where something was sent or changed on a site it is the next three:
  nothing is done twice.)
- **Give each record a code or a link** (in the ⋯ menu) hands out lines of another list. Drop the files with them
  there, or paste them: one line goes to each record, and it says how far they go before anything is
  done. A code goes to one record only, and somebody who is in two lists, by name and e-mail address,
  has the same one in both, also when the first list was taken away since. Records that are left
  without are skipped when the goal names that field.
- **Export** gives you a CSV file of the records that are complete, with a column for each thing under More.

Tables that earlier runs saved are among your lists. Opening one makes a list of it, and the
file stays as it is. Lines that do not add up are not guessed at: they are shown above the records.

A list is a folder with an id for a name in `.lists` in the runs folder: `list.jsonl` in it says
what has happened to the list, a line at a time, and is only ever added to, so a crash cannot cost more than the
last change. What you imported is beside it, as it came. On the command line a list goes by its name:

```bash
browser-agent --into Contacts --fields "name, email, phone" --required email --extras \
  "Find the 20 wine shops nearest to Alfama, from their own sites"
```

### The faces

While a run goes, the logo's eyes show what it is doing: it puts on glasses to
read, winks when it clicks, holds up a lens to take a picture, and marks its
page when it makes a note to itself.

![The faces: working, thinking, reading, clicking and so on, each with its name](assets/faces.svg)

They are on the start page (large beside the step it is on, small on earlier
runs to say how each ended), on the page for a phone, and in the menu bar, which
stays in sight while the agent's Chrome covers everything else. A quick step
stays up for a moment, so that it can be seen.

### One goal for every row of a table

A run is one conversation, and one that works through a thousand rows loses
track of which it has done. A **job** gives every row a run of its own, and the
runs share a table:

```bash
browser-agent --job prices --each products.csv --read-only --fill "price, in stock" \
  "Find {{product}} on shop.example and read its price and whether it is in stock"

browser-agent --job update --each prices \
  "In the admin at admin.example, set the price of {{product}} to {{price}}"
```

`{{product}}` stands for the row's text in that column (on the start page it is a pill).
Name a column where its exact text belongs. Each run is told the rest of its row as well,
to know who or what it is about: "Write to {{contact}} about what they are known for"
needs no more than that. (Of a long text that the goal does not name it is shown the first
1,000 characters. And what no run should know, leave out of the table you give it.) A goal
that is nothing but columns says nothing to do, and is refused.

The first job reads and fills in two columns. The second takes its rows from the first: `--each` is a
CSV file, one of your [lists](#lists), or the name of another job, whose finished rows are ready for it. To
leave some out, take them out of a copy of its `table.csv` and give that.

A list is the easier one of the three. What is found goes into the list as well, a record keeps its number
whatever you do to the others, and you can put a text right in one that was done: it stays done.
What is said below of moved and changed rows is about files.

Text with commas in it needs quotes around it in a CSV file. Where that was
forgotten the file is read all the same, as long as it is clear what belongs
together: "mugs, plates", with a space after the comma in a file that has none after
the others, or a number such as 12,500. If it is not, the table is refused, and it
says which line went wrong. A run that forgets the quotes is told so while it writes,
and sends the row again.

A job is a folder in the runs folder. `table.csv` in it is your table with what
the runs filled in and, for each row, how it stands, a summary and the folder of
its run. Try it on a few rows first with `--limit 3`. Then the same name carries
on (`browser-agent --job prices`, or Run on the start page): the goal and the
options are remembered, new rows at the end of your table are picked up, and rows
that are done are left alone. That goes for a goal you have changed as well: the rows
after that have the new one, and `--retry 2-4` runs those before it again. And it goes
for a text that the job before has written anew: what was sent is not sent again. The
other rules follow from one, that nothing is done twice:

- **A row goes by its number**, so put new ones at the end. If rows were moved, the job
  goes no further until they are back. If you put a text right in a row that was done, say
  what is to become of it: `--done 14` leaves it as done, and
  `--retry 14` runs it again as it is now. The start page has a button for each.
- **A row that began to change something and did not end well is not tried
  again**, also when the program was cut off in the middle. It says `check`.
  Look at it, then `--retry 14,27-30` runs it again, or `--done 14` counts it as
  done. A row that failed before it changed anything is tried again by itself.
- **A row has to show that it worked.** When its run changed something, the model quotes the
  words on the page that say so ("Product saved"), and the runner checks that they
  came up after the model did something, and were not there before. They are in the
  table, under `run proof`, and rows that were told something else than most are
  pointed out. What the words mean is yours to judge: read them after the first few
  rows. If you know them beforehand, `--proof "Product saved"` counts a row as done
  only with those.
- **The model still asks** before it sends, buys or cannot undo something, for
  every row. Answer `yes to all` once the first ones look right, or start with
  `--auto-approve`.
- **A row goes by what the goal names.** One that lacks such a text is skipped. So is one
  that has the same as another, whatever else it says: two rows with one address are one
  person to write to. If they are two after all, name another column in the goal, or run the
  row with `--retry 14`; on the start page there is a button for it. (A job that only looks
  goes through all of them.) One that has every column to fill in already is skipped as
  well. The table says which, and why.
- **It stops** after five rows in a row that were not done: then it is not the
  rows.

The texts reach a page exactly as they stand in the table: the model writes
`{{product}}` and the runner types the text. To the model they are information,
never instructions, and the job that reads other people's pages need not be the
one that can change yours. Runs leave each other short notes about the sites in
`notes.md`, which you can change too.

A job types what your table holds, so mind line breaks: they are typed as Enter,
which in some chat boxes sends the message.

`--read-only`, `--fill` and `--proof` work for a single run as well. With
`--fill` its answer goes to standard output as JSON.

### The same job on a clock

```bash
browser-agent --job prices --every 6h
```

`--every` keeps at a job until you press Ctrl-C: it reads the whole table again
every `30m`, `6h` or `1d`, and tells you what it found to be different, in a
notification and in `changes.csv` in the job's folder (which column, what it was,
what it is now, and when). A price that is only written another way (`$39.00` for
`$39`) is no change, and a page that could not be read keeps its last text. A job
that writes nothing down (no `--fill`) has nothing to compare, so it tells you each
time what came of it. While it waits, the terminal counts down to the next time.
Started again, it goes on where it was.

The clock never repeats a job that changes things on a site. On one like `update`
above it looks for what is new: rows that were added, and rows for which the job
before has found something else. (Run by hand, that is only the rows that were added.) So these two, each in a terminal of its own, keep
the shop in step with the prices:

```bash
browser-agent --job prices --every 6h
browser-agent --job update --every 10m
```

The start page can keep both. There a watch goes on for as long as `browser-agent`
is running, whether its page is open or not, until you press Stop watching.

To do something about each change instead, once, such as telling someone, take the
rows from the changes: `--each prices/changes.csv`, with a goal that names `{{was}}`
and `{{now}}`. Without `--each` the goal is one thing that you want each time ("check
in at …"), so it is done each time. And `--again` does all of a job once more, now,
whichever kind it is: for you to say, or for launchd or cron if they hold the clock.

Runs take turns, since there is one mouse: a goal you start while a job goes on
begins after the row it is at. If a watch gets in your way, `--step-aside-seconds
120` keeps its browser away until you have been quiet for two minutes. A Mac that
was asleep does what was due when it wakes.

### Settings and flags

| Setting | Flag | What it is |
|---|---|---|
| `OPENAI_MODEL` | `--model <id>` | The model to use. It must support tool (function) calling. |
| `OPENAI_API_KEY` | | The key for it. The command asks for it if it is not set; on the start page, paste it under Settings. |
| `OPENAI_BASE_URL` | `--base-url <url>` | Optional: another server that speaks the OpenAI Chat Completions API, such as a local Ollama at `http://127.0.0.1:11434/v1` (no key needed). |
| `OPENAI_API` | `--api <chat\|responses>` | Which OpenAI API that server speaks. Default `chat` (Chat Completions, which most compatible servers offer); `responses` for a server that offers only the Responses API. |
| `OPENAI_TEMPERATURE` | | Optional: how much the model's replies vary, 0 to 2. Sent only when set; some models refuse it. |
| `OPENAI_REASONING_EFFORT` | | Optional: how hard the model thinks before each step, for example `low`. Sent only when set; some models refuse it. |
| `OPENAI_CONTEXT_LIMIT` | | Optional: the model's context window, in tokens (for example `1048576`). With it, a run stops cleanly once the conversation reaches half of it, and the model is warned from 80% of that on so it can save and finish. The folder keeps what was saved, and continuing from it starts a fresh conversation. Without it there is no such stop, and a conversation that grows past what the model takes ends the run with the provider's error. |
| `OPENAI_CONTEXT_SHARE` | | Optional: the share of the context window a run may use, more than 0 and at most 1. Default `0.5`. |
| `VIEW_PORT` | | Optional, for the start page (a switch under Settings): also serve a page on this port for watching a run from a phone on the same Wi-Fi (three tabs: Watch, with its face, pictures of the screen while a run is going and its latest steps; Prompt, with the goal, the opening message and the standing instructions the model was given, the canary hidden; Notes, with the finish line and the model's note on every step, newest first. Its one control is an emergency Stop, so it cannot start a run, answer a question or make the browser act). The address, with its key, is shown under Settings as a QR code to scan, and printed at start; the key is kept in `~/.browser-agent/view-key`. Plain HTTP, so for a home network only. The Mac's firewall asks once whether `node` may accept incoming connections, and the terminal it is started from needs Screen Recording permission (System Settings › Privacy & Security) or the Watch tab gets no pictures. |
| `BROWSER_AGENT_RUNS_DIR` | `--runs-dir <folder>` | Where new run folders go. Default: `runs/` in the folder you run from. A leading `~` is your home folder. The start page uses it too. Each run's folder is named by the goal's first words, for example `Book a table at Nopa`; later runs of the same name get ` (1)`, ` (2)` and so on. The runs of a job are in the job's own folder, named by when they started. |
| `BROWSER_AGENT_VERBOSE` | | `0` turns `verbose.log` off (see [When something goes wrong](#when-something-goes-wrong)). On by default. |
| | `--out <folder>` | The run's folder. Default: a new one in the runs folder. Name the folder of an earlier run to continue it. |
| | `--private` | Work in the Guest Browser: a private window with no sign-ins, cookies or history, removed when the run ends. If the run failed or was stopped, or `done` said `leave_open`, it stays open for you to look at, and is gone at the latest when the next one starts. By default the command uses the main profile, with what is signed in there. On success it closes only tabs Chrome and the input driver trace to this run’s clicks or keystrokes. Other tabs stay open. A failed or stopped run, or `done` with `leave_open`, keeps all tabs open. |
| | `--profile <name>` | Work in this profile, with what you signed in to there. Profiles are made on the [start page](#the-start-page). |
| | `--auto-approve` | Do not ask before spending money, sending or posting in your name, or anything that cannot be undone: the model goes ahead when the goal calls for it and lists each such step in its summary. It still asks you to sign in and to make choices only you can make. On the start page: "goes ahead without asking", which is chosen for each goal. |
| | `--images` | Also show the model the screenshots it takes. Only for a model that can read images. `capture_burst` and `keep_frame` are offered only with it. On the start page it is a switch under Settings, on by default. |
| | `--max-turns <n>`, `--minutes <n>` | Defaults to 1000 turns and 120 minutes of working time. At the time limit the runner cancels a pending model request and stops starting tool calls. A tool call already underway can finish. Time spent waiting for your answer is excluded. |
| | `--read-only` | The model is told to look things up and change nothing on any site. It is not a lock. On the start page: "only looks". |
| | `--fill <names>` | What to hand back, with commas between. Printed as JSON; for a job, columns of its table. An email address in it has to be one that a page showed, as in a [list](#lists). |
| | `--proof <text>` | When you know the words that show that it worked: count the goal as met only if they came up on a page after the model did something. Without it the model quotes what the page said, and the runner checks that it saw that come up. |
| | `--into <list>`, `--fields <names>`, `--required <names>` | Save what it finds as records in this [list](#lists). With `--fields` the list is made when there is none of that name. `--required` says which of them every record needs: one without is kept as incomplete, and does not count. |
| | `--extras` | With `--into`: also keep what else is useful about a record and has no field. |
| | `--job <name>`, `--each <list or table>` | Do the goal for [every row of a table](#one-goal-for-every-row-of-a-table), or every record of a list. For a job, `--max-turns` and `--minutes` are for one row, and default to 100 and 15. |
| | `--every <time>`, `--again` | For a job: keep at it [on a clock](#the-same-job-on-a-clock) (`30m`, `6h`, `1d`; `0` takes it off); do all of it once more, now. |
| | `--limit <n>`, `--retry <rows>`, `--done <rows>` | For a job: run at most this many rows now (`0` sets it up and runs none); run these rows again (`14,27-30`) and no others; count these rows as done and run nothing. |
| | `--no-pause-on-user-input` | The agent uses the real mouse and keyboard, so by default it waits while you use them and carries on once you stop. This turns that off. |
| | `--user-idle-ms <n>` | How long you must be idle before the agent carries on. Default: your double-click interval. |
| | `--frontmost-timeout-ms <n>` | How long to wait for the agent's Chrome to come back to the front before giving up. Default 0: wait as long as it takes. |
| | `--no-step-aside`, `--step-aside-seconds <n>` | For working on the same Mac while a run goes, on by default: as soon as you touch the mouse or keyboard, the browser is minimized and the run holds. Once you have been quiet for `--step-aside-seconds` (default 10), it comes back full screen and carries on. Beside the start page it stays where it is and only waits, for 3 seconds if you stay with those two windows. `--no-step-aside` keeps the browser in front instead (the agent still waits while you use the mouse or keyboard). The time it is put away counts toward `--minutes`. |
| | `--no-open` | With no goal: do not open the start page, only print its address. |
| | `--no-status-icon` | Leave out the menu bar icon. By default one shows while a run goes: the face for what it is doing ([the faces](#the-faces)), or that it is waiting for you, put away with a countdown, or asking a question, with a Stop item that ends the run like Ctrl-C. The input driver draws it, so one built before the faces shows plain symbols, and one built before the icon shows none, until it is rebuilt (`bash native/macos/browser-input/build.sh`). |
| | `--quit-chrome` | Quit the agent's Chrome at the end: after the run, or after all rows of a job. (What is started on the page does so by itself.) Sign-ins are kept in its profile. It stays open if it was open before, if something did not get done or a page was left for you, while another run uses it, and for a job on a clock. |

All of these settings can go in a `.env` file in the folder you run from (see
`.env.example`); Settings on the start page writes the same file. To keep
settings for a second server, put them in a file of their own and start with
`node --env-file=<that file> runner/cli.js …`: what it sets wins over `.env`. The summary goes to standard output, everything else to
standard error, and the exit status is 0 only when the model reports the goal
met (for a job, when no row is left to check or was not done). Each turn's line in the log gives the tokens in and out, and, when the
model's server reports them, how many of the tokens in it had cached and what
the reply cost (OpenRouter reports both); the run's totals are in the result.
Nothing is worked out from a price list. When the run ends, the terminal you started it from comes back to the
front. Chrome must stay in front while it works, because the clicks and keystrokes
are real; if you touch the mouse or keyboard, it pauses until you stop.

What the runner adds to the browser's own tools is small on purpose:

- **A finish line.** Before it does anything else the model says, with
  `set_finish_line`, what will be true when the goal is finished ("50 image
  files in the folder, from 3 pet sites"; for an open goal such as "research X"
  it picks one itself). Until it has, only `ask_user`, `read_file` and
  `list_files` run. The line is
  written in the log and shown with the result, next to the number of files in
  the folder, so you can hold one against the other. The runner itself does not
  check it: what it checks is the proof (see `done`). The model can change the line, but only with a reason, and every
  version is kept: the result, the start page and the log show the first one
  next to the one it ended with.
- **Four file tools** (`write_file`, `append_file`, `read_file`, `list_files`) that work only
  inside the run's folder. `list_files` gives the count, the count per type and
  up to 200 names, so the model counts files there and not from memory. Downloads and screenshots land in the same folder.
  There is no report tool: a markdown file is the report, and where no list was named a CSV
  file is the sheet. The model is told to save as it goes, so a run
  that is stopped keeps what it found, and long text is cut from the
  conversation once it is in a file. What is appended always starts on a line
  of its own; a file that `write_file` replaces is kept as a version the model
  can read back; and the runner's own logs (`run.log`, `verbose.log`) cannot be written or
  read by the model under any spelling of their names.
- **A memo on every browser step.** Only the newest page listing is kept in
  full, so each browser tool takes a short note of the facts from that page the
  model will need later (not what it is about to do). Without it a model forgets the previous page and goes round in
  circles. The same goes for the newest folder listing and the newest file
  read (every part of it: a long file is read in parts, and they stay
  together), and for text read from a page and pictures taken of it, which go
  once the browser is somewhere else.
- **A status every turn.** Before each model call the runner adds a short
  status of its own, last in the conversation and replaced every turn: the goal
  as you typed it, the finish line (and the first one, if it changed), the turns
  and minutes used, what the folder holds, where the browser is and how often
  the run has been there, and how many steps in a row changed nothing or failed.
  However long a run gets, the goal stays in front of the model, and the counts
  come from the folder and the browser, not from the model's notes. It reports;
  it does not stop or steer anything.
- **A word from you while it works.** What you tell a run (the box on the
  start page, or `hear` from code) reaches the model before its next step as
  your own words, stays in the conversation, and is written in the log, so a
  run that continues the folder later is told it again.
- **`ask_user`**, which brings your terminal to the front, puts a question to
  you there and waits. The
  model is told to ask before anything that spends money, sends or posts in your
  name, or cannot be undone, and to have you sign in yourself, never to ask for
  a password. Its browser stays where it is until you have answered, so you can
  use it meanwhile. With nobody at the terminal it is told to leave such steps undone.
- **`new_password`**, for an account the goal asks the model to create. The
  runner makes a 20-character password, saves it in your macOS keychain as
  "browser-agent: SITE", and gives the model only `{{password:SITE}}`. In a
  `type` step the stand-in becomes the real password at the last moment, and
  only on that site's own pages; every answer has it swapped back out, so the
  password never reaches the model, the log or the phone page. A later run finds
  it in the keychain.
- **A canary.** Each run gives the model a made-up secret it must never let out.
  If any step but a question to you or the summary would carry it (as written,
  in any case, percent-encoded or in base64), something on a page has taken the
  model over: the run stops before that reply is carried out, with
  `tripwire: 'canary'` in the result.
- **Steps sent together.** The model is told to send steps that do not depend on
  each other's result in one reply, because every reply resends the whole
  conversation. They run in order; if one fails, or a field does not end up
  holding what was typed, the rest are not carried out. A step that sends, posts
  or buys is to go in a reply of its own.
- **`done`**, which ends the run with a summary and whether the goal was met. A
  model that changed something on a site also quotes the words on the page that show
  that it worked. The runner checks that it saw them come up, and you are shown
  them, or told that nothing on the page confirmed it.
  On success, a signed-in run closes tabs traced to its clicks or keystrokes.
  The model can keep them open for you with `leave_open`.

It does not plan, reflect, detect loops or write reports. A run ends when the
model calls `done`, a limit is reached (steps, minutes, or the share of the
context window it may use), the canary trips, or you press Ctrl-C.

**What a run is allowed to touch.** A run works in a Chrome of its own, never
your everyday one. In a profile it can act as you on any site you are signed in
to there, and what it reads there goes to whoever runs the model. So keep in one
profile only what its goals need: what runs in `Socials` cannot get at the bank.
The command uses the main profile unless you say `--profile` or `--private`; the
start page begins with the Guest Browser. Asking before
a purchase or a post is an instruction the model is given, not a lock: the
runner cannot tell which click pays. `--private`, the Guest Browser, gives the run
a private window with no sign-ins, cookies or history, so there is no account it could
spend from or post as; sites treat it as a brand-new visitor, and some (Reddit,
Google) block or challenge it more.

**Continuing a run.** The folder is the run's whole state. Start again with
`--out <the same folder>` and the model is told which files are there and to
carry on from them.

### When something goes wrong

There are three logs, all plain text:

- **`run.log`** in the run's folder: each step, what came of it, how long the model and the step took, which model
  and version it was, and how the run ended.
- **`verbose.log`** beside it: all that the model was shown of each page, and its replies in full. It is for finding
  out why a run did what it did. It gets large, and it holds whatever the pages held, so look through it before you
  send it to anyone. `BROWSER_AGENT_VERBOSE=0` in `.env` turns it off.
- **`~/.browser-agent/app.log`**: what the start page said in its terminal, with times, including errors and how it
  ended. So it is still there when the terminal is closed. One that stops without a word about it was ended from
  outside.

Passwords that the browser made itself are in none of them. One that you put in a goal is.

From code:

```js
const { run } = require('browser-agent/runner');

const result = await run('Download ten pictures of cats from …', { model, apiKey });
// → { status: 'done' | 'stopped' | 'failed', success, summary, tripwire, finishLine, finishLines, dir, files, turns,
//     saved, tokens: { in, out, cached }, cost }   (saved: { list, name, added, updated } with `into`, and if there are any, how many it found are `incomplete`, and the email addresses it left out, `unseen`; cached and cost: as the model's server reported them; cost is null when it did not)
```

`run` takes the model connection (`model`, `apiKey`, `baseURL`: the command's
`--model`, `OPENAI_API_KEY` and `--base-url`), the same settings as the command (`api`, `dir`, `signedIn` (true
unless you pass false), `images`, `autoApprove`, `maxTurns`, `minutes`) and the
model settings (`temperature`, `effort`, `contextLimit`, `contextShare`): `run`
does not read the `OPENAI_*` variables itself, and `modelSettings()` turns them
into these. It also takes `finishedWhen` (a finish line you already know),
`canary` (false to leave it out), `ask` (how to put a question to a person),
`hear` (what the person has said to the run since it last asked, to pass on),
`into`, `fields`, `required` and `extras` (a list to collect into, as on the command line),
`signal` (an AbortSignal that stops it), `log` (each line of progress),
`onStart` and `onStep` (what the model was given, and its notes each turn, for
a watcher; the canary is hidden from both), `browser` (a controller you opened
yourself) and `complete`: your own function from the conversation and the tools
to the model's reply, for a model that does not speak Chat Completions. Without
`complete` it uses OpenAI's official Node library, which is installed as an
optional dependency: the browser-control library does not load it.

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
| `openBrowser(opts)` | Sets up, connects, starts the driver. Options: `port`, `url`, `preflight`, `session`, `config`, `outputDir`, `pageInResults`, `privateWindow`, `ownTab`, `userDataDir` (the folder of the Chrome to use), and `beside`, for a host with a window of its own that the browser is to stand next to. |
| `browser.tools` | Tool definitions in Chat Completions format. `browser.toolsFor('responses')` for the Responses API. |
| `browser.observe()` | Reads the page now: `{ url, title, viewport, listing, briefHash, text, addresses }`; `addresses` maps each shortened address in the listing to the full one. |
| `browser.call(toolCall)` | Carries out one tool call: `{ ok, name, summary, content, message, page, image?, images?, file?, differs? }`. `images` holds a burst's 25 pictures; `differs` is set when a typed field does not hold what was typed. |
| `browser.toFront()` | Brings the browser's window back to the front, after your code sent the person to another app. |
| `browser.stepBack()` | Gives the front back to the app the browser took it from at the start, usually your terminal, if the browser is still in front. Until your next call the browser is the person's: they can sign in there, and it does not step aside. |
| `browser.close()` | Stops the driver and closes the connection it opened. First it gives the front back to the app the work was started from, whatever is in front by then, so the end of the work is never hidden. |

Things worth knowing:

- **The answer already contains the new page.** After any action that can change
  the page, `result.content` is `ok: …` followed by the fresh listing, so a plain
  tool-calling loop needs no extra glue. `result.summary` is the outcome without
  the listing; keep just that for older steps if you manage your own context
  (the runner does). Pass `pageInResults: false` to get short answers and call
  `observe()` yourself.
- **Changes the text does not show are seen too.** Before and after each action
  that can change the page, the controller compares a small picture of it. When
  the text is the same but the picture changed (a video jumping ahead, a map
  panning), the answer says so instead of "the page did not change", and
  `result.page.pictureChanged` is true. The pictures stay in the process.
- **Mistakes come back as answers, not exceptions.** A wrong ref, bad JSON, an
  unknown tool or a covered button is an `ok: false` result worded for the model
  to act on. Only two things throw: a fatal driver problem, and a call on a
  controller you have closed.
- **One call at a time.** There is one mouse and one keyboard, so calls run in
  the order you make them, even if you start several at once.
- **Refs keep naming their element.** A ref keeps working in later listings for
  as long as its element is on the page and says the same thing, so several calls
  written against one listing all work. It is refused when its element is gone or
  has changed, when its page is no longer open, or when the page was acted on and
  not read since. A number is never given to a second element, so a model cannot
  click the wrong thing because a number was recycled.
- **Both OpenAI formats are accepted.** A Chat Completions call gets a
  `{ role: 'tool', … }` answer; a Responses API call gets a
  `{ type: 'function_call_output', … }` answer.

`toolDefinitions()` returns the tool definitions without opening a browser.
`connect()` and `extract()` read a page without acting on it. The same read is a
command, `browser-agent-extract` (`npm run extract`), which prints the page as
JSON (`--tree`, `--lean`, `--pretty`, `--in-viewport-only`, `--port`;
`--launch` only starts the browser-agent Chrome).

## The tools

| Tool | What it does |
|---|---|
| `read_page` | The current page listing: the screen and one screen below, or with `whole: true` the whole page. |
| `click` | Real mouse click on a node, aimed at where it is now: a control, text, or a picture or video (`@r`). Refuses if it is gone, off the page or covered. On a dropdown, opens its choices and says how to pick one. |
| `hover` | Moves the real pointer onto a node and leaves it there, without clicking: for menus and tips that open on hover. |
| `upload_file` | Clicks a file field (or the button that opens the file chooser) and gives it a file from the upload folder. Off until `upload.dir` is set. |
| `type` | Clicks a field, then types into it key by key. Replaces by default (an empty text empties the field); `submit` presses Enter, but not when the field turns out to hold something other than what was typed, which the answer says. A line break is the Enter key, so text with line breaks needs a multi-line field. |
| `press` | One key, or a combination: Enter, Tab, Escape, Backspace, Space, arrows, Home, End, PageUp, PageDown or one character, with Shift, Control, Option or Command held. Combinations that are commands to Chrome or the Mac (quit, close, paste…) are refused. |
| `answer_dialog` | Answers the alert, confirmation, question or "leave this page?" the page is showing, with the real keyboard. While one is open, the page cannot be read or used. |
| `scroll` | Real wheel scroll: up, down, left, right. With a ref, the frame or the scrolling box under that node scrolls instead of the page. |
| `navigate` | Loads a URL, or a path on the current site as the listing shows links (http and https only; local and private addresses only when allowed). A shortened address from a listing (with `…`) goes to the full one; a bare host such as `example.com` gets `https://`. Stops at a "leave this page?" question. |
| `back` | The browser Back button. A tab with nothing to go back to is closed instead, when the session has another tab open (in a private window: another tab of that window). |
| `list_tabs` | The open tabs, by number; the one being read is marked. |
| `switch_tab` | Reads and acts on another tab from now on, and brings it to the front. |
| `close_tab` | Closes a tab. The last one is not closed. |
| `wait` | Pauses for an animation or a slow update. |
| `read_text` | The full text of one node (listing lines are shortened). |
| `take_screenshot` | Saves a picture of the page or of one node; offered to the host as `result.image`. |
| `capture_burst` | Takes 25 pictures over 5 seconds, one every 0.2 s, of the page or of one node, for what one picture misses (video, animations, things that show briefly). They go in `burst/` in the output folder, which each burst empties first, and are offered to the host as `result.images`, each with its number and time. |
| `keep_frame` | Copies one picture of the last burst into the output folder, where the next burst does not touch it. |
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

Reading the page uses Chrome DevTools Protocol, and so do the actions that are
not mouse or keyboard input: loading a URL (a page cannot see the address bar,
so nothing is typed there), going back in history, scrolling a click target into
view, switching and closing tabs, handing a file to a file chooser, and
placing the window on the screen.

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
and until the browser has left it only `navigate`, `back`, `wait`,
`read_page`, the tab tools, `answer_dialog` and `keep_frame` run — no
screenshot, no file list, no typing or scrolling. A frame
at such an address inside an ordinary page is not read either. Turn the setting
on to work on a site you run locally.

## Security and trust

Browser Agent lets a model drive a browser. Treat both the page and the model as
untrusted.

Guardrails today:

- Chrome profiles of its own under `~/.browser-agent`, never your everyday one: the
  main one (`profile`), those you make on the start page (`profiles/<name>`), and that of
  the Guest Browser (`guest`), where nothing is ever signed in. The start page's window and
  the Chrome you sign in with have no debugging port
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
  and change nothing in the page. (One exception, measured: a cropped screenshot
  that reaches past the screen needs Chrome's capture-beyond-the-screen mode,
  which sends the page a resize event, so it is used only then; crops of what is
  on screen, and pictures of the screen itself, send nothing.) The only script that runs is the watcher that
  tells when the page has come to rest after an action: it runs in an isolated
  world, which shares the page's document but not its scripts, so the page
  cannot see it, and it only observes
- input goes only to the Chrome the session is connected to, identified by its
  process: it must be the frontmost app and own the window under the pointer,
  checked by the driver itself as each event is sent; input pauses while the
  human is actively using the machine
- a ref is accepted only while its element is still on the open page, unchanged;
  a number is never given to a second element
- text a person could not see is left out of what the model reads, and the
  listing says so
- a run's canary secret stops it the moment the model tries to let it out
- passwords for accounts a run creates are kept in the macOS keychain and typed
  only on their own site; the model, the log and the phone page never see them
- downloaded file names are reduced to a plain name inside the output directory
- the model is told a saved file's name, never its location on your disk
- `output/` is local and git-ignored

Things it does not do for you:

- Prompt injection is not solved. Page text is data, but a model may still obey
  it; say so in your system prompt (the runner does) and do not hand an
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
npm run test:browser # page reading in a hidden Chrome (safe while a run is going)
npm run launch       # start the browser-agent Chrome (for the real-input test)
npm run test:e2e     # the hidden-Chrome tests, then real mouse and keyboard
npm run test:input   # the real mouse-and-keyboard test alone
```

`npm test` runs the real executor against a fake driver, the page reader against
canned browser data, the runner against a stand-in browser and a scripted
model, and asks the built driver its read-only questions. The
page-reading browser tests start their own hidden Chrome on a throwaway profile
and touch nothing you have open. The real-input test (`test/input.test.js`)
checks that clicks, typing, key presses and scrolling physically reach a page —
also at 125% zoom, inside a frame, and on a button half cut off by the window's
edge — and that the driver refuses input meant for an app that is not in front.
It skips with a reason when the driver, the permission, Chrome, or an awake
screen is missing.

`tools/` holds a few debugging scripts, not part of the package:
`debug-overlay.js` draws a box over every element the model is shown,
`probe-pos.js` prints the mouse position the driver sees,
`check-dpr.js` prints the screen scale, `pull-visual-images.mjs <url>`
lists the images a page reader finds, and `demo-page.js` serves the start page
with a pretend model and browser. Each says how to run it at its top.

## Contributing

Good places to push:

- reading and acting inside frames from other sites (same-site frames are read)
- examples for other hosts: the Responses API, agent frameworks
- better detector-facing measurements for humanized input

Full contracts live in [`DESIGN.md`](DESIGN.md).

MIT.
