export interface Viewport {
  width: number;
  height: number;
  scrollX: number;
  scrollY: number;
  contentWidth?: number | null;
  contentHeight?: number | null;
}

export interface BBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** [x, y, width, height] rounded to integers — used in tree and lean modes. */
export type BBoxArray = [number, number, number, number];

export interface ComputedStyle {
  cursor: string | null;
  display: string | null;
  visibility: string | null;
  opacity: string | null;
  'pointer-events': string | null;
  position: string | null;
  'z-index': string | null;
  'background-color': string | null;
  'background-image': string | null;
  'background-repeat': string | null;
  color: string | null;
  'font-size': string | null;
  'font-weight': string | null;
  'border-radius': string | null;
  overflow: string | null;
  '-webkit-text-security': string | null;
  '-webkit-text-fill-color': string | null;
  'background-clip': string | null;
  'text-shadow': string | null;
}

// ─── Full / lean mode ────────────────────────────────────────────────────────

/**
 * Reference assigned at extract time. Format: `@<type><n>` where `<type>` is
 * `e` (interactive element), `t` (text node), `r` (unreadable region) or `v`
 * (discovered image resource). Straight from `extract()` a ref is meaningful
 * within its own snapshot only: the next extraction numbers from 1 again. A
 * Browser controller gives every node a lasting ref instead: the same element
 * has the same ref in every listing for as long as it is on the page and says
 * the same thing, and no ref is ever given to a second element.
 * Regex: `/^@[etrv]\d+$/`.
 */
export type ElementRef = string;
export type TextRef = string;
export type RegionRef = string;
export type SnapshotRef = ElementRef | TextRef | RegionRef;

/**
 * Maps each `ref` to what it names: a CDP `backendNodeId` for `@e`/`@t`/`@r`,
 * and the image's URL for `@v` (the page's image files: listed by get_files,
 * not by the page listing).
 */
export type RefLookup = Record<SnapshotRef, number | string>;

export interface FullElement {
  ref: ElementRef;
  role: string | null;
  name: string | null;
  /** Why it counts as something to act on. */
  source: 'role' | 'focusable' | 'cursor';
  /** What the field holds; a fixed placeholder for a password field. */
  value: string | number | null;
  /** true for a password field (one that is, or only looks like one): its value is never read back. */
  secret: true | null;
  focusable: boolean | null;
  focused: boolean | null;
  expanded: boolean | null;
  /** `'mixed'` for a partly ticked box. */
  checked: boolean | 'mixed' | null;
  /** A toggle button's state. */
  pressed: boolean | 'mixed' | null;
  selected: boolean | null;
  /** What it opens (`"menu"`, `"dialog"`, …), or null. */
  haspopup: string | null;
  /** A field or editing area that line breaks can be typed into. */
  multiline: boolean | null;
  /** The choices of a closed dropdown. */
  options?: string[];
  /** Present (and `true`) on a `<select>`: its choices open in a menu the browser draws, off the page. */
  nativeChoices?: true;
  required: boolean | null;
  /** AX `invalid` token: `"false"` | `"true"` | `"grammar"` | `"spelling"`. */
  invalid: string | null;
  disabled: boolean | null;
  url: string | null;
  bbox: BBox | null;
  inViewport: boolean;
  computedStyle: ComputedStyle | null;
}

export interface LeanElement {
  ref: ElementRef;
  role: string | null;
  name: string | null;
  bbox: BBox | null;
  inViewport: boolean;
  /** What the field holds; a fixed placeholder for a password field. */
  value?: string | number;
  /** A password field (one that is, or only looks like one): its value is never read back. */
  secret?: true;
  url?: string;
  /** Present when the control has the state: true, false, or `'mixed'` (partly ticked). */
  checked?: boolean | 'mixed';
  /** A toggle button's state. */
  pressed?: boolean | 'mixed';
  selected?: boolean;
  expanded?: boolean;
  /** Set when the control opens a popup: "menu" | "listbox" | "tree" | "grid" | "dialog" | "true". */
  haspopup?: string;
  /** Present (and `true`) for a field or editing area that line breaks can be typed into. */
  multiline?: true;
  /** The choices of a closed dropdown, in order. */
  options?: string[];
  /** Present (and `true`) on a `<select>`: its choices open in a menu the browser draws, off the page. */
  nativeChoices?: true;
  required?: true;
  /** Present (and `true`) only when the field failed validation. */
  invalid?: true;
  disabled?: true;
  focused?: true;
}

export interface TextNode {
  ref: TextRef;
  role: string | null;
  name: string;
  level: number | null;
  bbox: BBox | null;
  inViewport: boolean;
}

/** Something drawn on the page that the listing cannot describe. */
export interface RegionNode {
  ref: RegionRef;
  role: 'canvas' | 'image' | 'graphic' | 'iframe' | 'video' | 'embedded' | string;
  bbox: BBox;
  inViewport: boolean;
  /** For embedded content, its type when the page states one, e.g. "application/pdf". */
  detail?: string;
  /**
   * On a frame that was not read because it is at a local address (and those
   * are off): where it is from. No picture is taken that would show it.
   */
  heldBack?: string;
}

export interface FlatStats {
  totalAXNodes: number;
  interactiveFound: number;
  textFound: number;
  withBounds: number;
  inViewport: number;
  returned: number;
  regionsReturned?: number;
  visualImagesReturned?: number;
  /** How many same-site frames were read along with the page. */
  framesRead?: number;
  /** Text left out because a person could not see it, how many for each reason, and a few of them. */
  hiddenText?: number;
  hiddenWhy?: Record<string, number>;
  hiddenSamples?: Array<{ text: string; why: string }>;
  elapsedMs: number;
}

export interface FlatResult {
  schemaVersion: '2.0';
  url: string;
  title: string;
  timestamp: string;
  viewport: Viewport;
  elements: FullElement[] | LeanElement[];
  text: TextNode[];
  regions: RegionNode[];
  /** The page's image files (`@v` refs): shown before hidden, larger before smaller. */
  visualImages: VisualImage[];
  lookup: RefLookup;
  /**
   * One token per document the snapshot was read from, the page first and then
   * its same-site frames: `"<frameId>:<loaderId>"`, or `''` when the frame
   * loaded another document while it was being read.
   */
  documents: string[];
  /** For a ref whose node is inside a frame: the index of its document in `documents`. */
  frames: Record<SnapshotRef, number>;
  stats: FlatStats;
}

export interface VisualImage {
  ref: string;
  role: 'image';
  url: string;
  /** Where the URL was found: the loaded source, an attribute, or a computed style. */
  source: string;
  nodeName?: string;
  width?: number;
  height?: number;
  visible?: boolean;
  inViewport?: boolean;
  alt?: string;
  title?: string;
  ariaLabel?: string;
  id?: string;
  class?: string;
}

// ─── Tree mode ───────────────────────────────────────────────────────────────

export interface TreeInteractiveNode {
  ref: ElementRef;
  role: string;
  name?: string;
  bbox: BBoxArray;
  inViewport?: true;
  value?: string | number;
  /** A password field: its value is never read back. */
  secret?: true;
  url?: string;
  checked?: boolean | 'mixed';
  pressed?: boolean | 'mixed';
  selected?: boolean;
  expanded?: boolean;
  /** Set when the control opens a popup: "menu" | "listbox" | "tree" | "grid" | "dialog" | "true". */
  haspopup?: string;
  multiline?: true;
  required?: true;
  /** Present (and `true`) only when the field failed validation. */
  invalid?: true;
  disabled?: true;
  focused?: true;
}

export interface TreeTextNode {
  ref: ElementRef;
  role: string;
  name: string;
  bbox?: BBoxArray;
  inViewport?: true;
  level?: number;
}

export interface TreeContainerNode {
  role: string;
  name?: string;
  children: TreeNode[];
}

export type TreeNode = TreeInteractiveNode | TreeTextNode | TreeContainerNode;

export interface TreeStats {
  totalAXNodes: number;
  interactiveReturned: number;
  textReturned: number;
  elapsedMs: number;
}

export interface TreeResult {
  schemaVersion: '2.0';
  url: string;
  title: string;
  timestamp: string;
  viewport: Viewport;
  tree: TreeContainerNode | null;
  lookup: RefLookup;
  /** As in FlatResult. */
  documents: string[];
  /** As in FlatResult. */
  frames: Record<SnapshotRef, number>;
  stats: TreeStats;
}

export type ExtractionResult = FlatResult | TreeResult;

// ─── Options ─────────────────────────────────────────────────────────────────

export interface ExtractOptions {
  /** CDP debugging port. Default: 9222 */
  port?: number;
  /** Output format. Default: 'full' */
  format?: 'tree' | 'lean' | 'full';
  /** Only return nodes in the perception band: the screen and one screen below it. Default: false */
  inViewportOnly?: boolean;
  /** Auto-launch Chrome if not already running. Default: false */
  launch?: boolean;
  /** Substring to match against tab URLs when selecting which tab to use. */
  url?: string;
  /** Override default interactive role set. */
  interactiveRoles?: string[];
  /** Override default container role set (tree mode only). */
  containerRoles?: string[];
  /**
   * Asked for each frame inside the page, with the frame's address: return why
   * it must not be read (it is then listed as a region with `heldBack`), or
   * null to read it. The controller passes its rule about local addresses.
   */
  frameRefusal?: (url: string | null) => string | null | Promise<string | null>;
}

/** A place on the screen, in points. */
export interface Place {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface LaunchOptions {
  /** CDP debugging port. Default: 9222 */
  port?: number;
  /** Explicit path to Chrome/Chromium executable. Defaults to BROWSER_AGENT_CHROME_PATH or auto-discovery. */
  executablePath?: string;
  /** Chrome user data directory. Default: ~/.browser-agent/profile */
  userDataDir?: string;
  /** Tint Chrome's window with this colour ("#rrggbb") when it starts, so it is plain which window is controlled. "none" or unset: leave its theme alone. */
  themeColor?: string;
  /** Where on the screen the windows of a Chrome that is started now open, its popups too. Default: where Chrome puts them. */
  place?: Place;
  /** Start Chrome without a window, for a private one to be opened in it. Default: false, one new tab. */
  noWindow?: boolean;
  /** Launch Chrome in headless mode. Default: false */
  headless?: boolean;
  /** Switch Chrome's sandbox off. Only for an environment where Chrome cannot run with it. */
  noSandbox?: boolean;
  /** Maximum ms to wait for Chrome to become ready. Default: 30000 */
  timeout?: number;
  /** Additional Chrome CLI flags. */
  extraArgs?: string[];
}

// ─── Session ─────────────────────────────────────────────────────────────────

export declare class Session {
  /** Raw CDP client for direct protocol access. */
  readonly client: object;
  /** Whether this session works in a private window of its own (openBrowser's privateWindow). */
  readonly privateWindow: boolean;
  extract(opts?: ExtractOptions): Promise<ExtractionResult>;
  /**
   * The process id of the Chrome this session is connected to, as that Chrome
   * reports it. All mouse and keyboard input is tied to this process.
   */
  browserPid(): Promise<number>;
  /** Whether the Chrome this session was connected to has quit (asked of the Mac, about the process Chrome said it was). False while that process is not known. */
  browserHasQuit(): boolean;
  /** Make the window of the tab this session is on fill the screen, if it is an ordinary window. True when the window was changed. */
  maximizeWindow(): Promise<boolean>;
  /** Put that window at a place on the screen, also when it is minimized or maximized. True once it is there. */
  placeWindow(place: Place): Promise<boolean>;
  /**
   * The address of the page the session is on right now, asked of the browser
   * (after following a tab an action may have opened). No page read.
   */
  currentAddress(): Promise<string>;
  /** Re-pin to the tab the last action landed on. Resolves true if it switched. */
  followActiveTab(allowFresh?: boolean): Promise<boolean>;
  /**
   * The JavaScript dialog the page is showing, or null. While one is open the
   * page answers nothing, so extract() rejects with a DialogOpenError.
   */
  readonly dialog: PageDialog | null;
  /** Wait for a promise, but not past the moment the page opens a dialog. */
  untilDialog<T>(work: Promise<T>): Promise<{ value: T } | { dialog: NonNullable<Session['dialog']> }>;
  /** How the open dialog was answered, once it has closed (call before answering). */
  dialogClosed(limitMs?: number): Promise<{ accepted: boolean; text: string } | null>;
  /** Listen for the open dialog to close, before the keys that answer it are sent. `answered()` waits for it (its allowance starts when called); `stop()` ends the listening. */
  watchDialogClose(): { answered(limitMs?: number): Promise<{ accepted: boolean; text: string } | null>; stop(): void };
  /** Give these files to the next file chooser the page asks for; null takes them back. */
  handOverFiles(files: string[] | null): void;
  /** What became of the last file chooser since handOverFiles was called, or null. */
  fileChooser(): { gave?: string[]; asked?: true; error?: string; mode?: string } | null;
  /** The open tabs, most recently used first. */
  tabs(): Promise<Array<{ id: string; url: string; title: string; current: boolean }>>;
  /** Read and act on another tab from now on, and bring it to the front. */
  switchToTab(id: string): Promise<void>;
  /**
   * Close a tab (moving off it first when it is the current one); the last tab
   * is not closed. Resolves once the tab is no longer listed; rejects when it
   * is still open after two seconds (its page may be asking whether to leave).
   */
  closeTab(id: string): Promise<void>;
  /**
   * Start watching the page, just before an action: what it does from here on
   * is taken as its reaction. Pass the watch to `settle`.
   */
  watch(): Promise<PageWatch>;
  /**
   * Wait until the page has reacted to an action and come to rest: its loads,
   * the requests the action started and its changes on screen are done. Without
   * a watch, one is started now.
   */
  settle(opts?: { watch?: PageWatch }): Promise<SettleOutcome>;
  /** Wait until the page the session is on has loaded and come to rest. */
  untilLoaded(): Promise<SettleOutcome>;
  close(): Promise<void>;
}

/** A watch on the page, from `Session.watch()`. */
export interface PageWatch {
  settled(): Promise<SettleOutcome>;
  stop(): void;
}

export interface PageDialog {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
  url?: string;
  defaultPrompt?: string;
}

/** Why a wait for the page ended. */
export interface SettleOutcome {
  /**
   * `quiet`: the page came to rest. `dialog`: it opened a dialog, which stops
   * it until answered. `gone`: the tab went away. `busy`: the allowance for a
   * single answer from the browser ran out while the page was still busy (see
   * `still`). `unsupported`: the session cannot be watched.
   */
  reason: 'quiet' | 'dialog' | 'gone' | 'busy' | 'unsupported';
  waitedMs: number;
  /** The page did something: changed, or loaded another document. */
  reacted: boolean;
  /** Animation frames counted by the page-side watcher. */
  frames?: number;
  dialog?: PageDialog;
  /** For `busy`: what was still going on, e.g. ["1 request open"]. */
  still?: string[];
}

// ─── Input driver config ─────────────────────────────────────────────────────

export interface HumanizeOptions {
  /** Master switch. Default: true. */
  enabled?: boolean;
  /** Cursor travel speed in screen points per second. Default: 2000. */
  mouseSpeedPxPerSec?: number;
  /** Max ± per-frame deviation from the Bezier path, in pixels. Default: 4. */
  mouseJitterPx?: number;
  /** Per-keystroke delay min (ms). Default: 10. */
  keystrokeDelayMsMin?: number;
  /** Per-keystroke delay max (ms). Default: 60. */
  keystrokeDelayMsMax?: number;
  /** Pause after arrival, before mouseDown (ms). Default min/max: 40/160. */
  preClickPauseMsMin?: number;
  preClickPauseMsMax?: number;
  /** Pause after focus before typing (ms). Default: 80. */
  postFocusPauseMs?: number;
  /** Pause after clearing a field before typing replacement text (ms). Default: 50. */
  postClearPauseMs?: number;
  /** How long one wheel-scroll gesture is spread over (ms). Default: 300. */
  scrollDurationMs?: number;
  /** Per-tick variation in that gesture, in pixels. Default: 4. */
  scrollJitterPx?: number;
}

/**
 * All mouse and keyboard input goes through the OS-level `browser-input`
 * driver; there is no other input backend to select. Input is sent only to the
 * Chrome the session is connected to, identified by its process.
 */
export interface ExecutorOptions {
  /** Override path to the browser-input driver binary. */
  binPath?: string | null;
  /** Pause input while the human uses mouse/keyboard. Default: true. */
  pauseOnUserInput?: boolean;
  /**
   * Resume input only after the human is idle this long (ms). Default: null —
   * the Mac's double-click interval, the person's own setting.
   */
  userIdleMs?: number | null;
  /**
   * When the person touches the mouse or keyboard, minimize the browser and
   * hold every call and input; once they have been quiet for
   * `stepAsideResumeSeconds`, restore it full screen, bring it to the front and
   * carry on. A browser beside the host's window (openBrowser's `beside`) only
   * holds, for 3 seconds at most while the person stays with those two.
   * Default: true.
   */
  stepAsideOnUserInput?: boolean;
  /** Seconds without input before a browser put away comes back. Default: 10. */
  stepAsideResumeSeconds?: number;
  /** Foreground the agent Chrome at start. Default: true. */
  raiseChromeOnStart?: boolean;
  /**
   * When setup has run, make the agent tab's window fill the screen (a Mac
   * window's zoom, not full screen) if it is an ordinary window. Default: true.
   */
  maximizeChromeOnStart?: boolean;
  /**
   * While input cannot reach the browser (it is not the frontmost app, or its
   * window is covered where the input is aimed), wait this long (ms) at most
   * before a fatal error. Default: 0 — wait for as long as it takes; the run
   * ends only when the browser has quit.
   */
  frontmostTimeoutMs?: number;
  /** Humanlike motion / timing knobs. */
  humanize?: HumanizeOptions;
}

export interface PageOptions {
  /** Put the fresh page listing in the result of every page-changing tool call. Default: true. */
  inResults?: boolean;
  /**
   * After an action, wait until the page has reacted and come to rest before
   * reading it, judged by the page's own signals (its loads, the requests the
   * action started, its changes counted in animation frames) rather than by
   * timers. false reads it straight away. Default: true.
   */
  waitForChange?: boolean;
  /**
   * Let `navigate` and `save_file` use addresses on this computer and its
   * network (localhost, 192.168.x.x, …), and show such pages to the model.
   * Default: false — they are refused, and a local page reached through a link
   * is not shown.
   */
  allowLocalAddresses?: boolean;
}

export interface Config {
  chrome?: {
    executablePath?: string | null;
    /** Tint of the agent's Chrome ("#rrggbb"), applied when it starts. "none" leaves its theme alone. Default: "#e8710a". */
    themeColor?: string;
  };
  page?: PageOptions;
  view?: { includeText?: boolean; maxTextChars?: number; dedupeText?: boolean; maxListingLines?: number };
  executor?: ExecutorOptions;
  screenshot?: { format?: 'jpeg' | 'png'; quality?: number; croppedQuality?: number };
  output?: { dir?: string };
  /** The folder upload_file may give files from; null (the default) leaves uploading off. */
  upload?: { dir?: string | null };
}

// ─── Browser control, in OpenAI's tool schema ────────────────────────────────

/** Which OpenAI wire format: Chat Completions or the Responses API. */
export type ToolFormat = 'chat' | 'responses';

/**
 * JSON Schema for one tool's arguments. A type alias (not an interface) so it
 * is assignable to the OpenAI library's `{ [key: string]: unknown }`.
 */
export type ToolParameters = {
  type: 'object';
  properties: Record<string, { type: string; description?: string; enum?: string[]; items?: { type: string; enum?: string[] } }>;
  required: string[];
  additionalProperties: false;
};

/** Chat Completions tool definition. */
export type ChatToolDefinition = {
  type: 'function';
  function: { name: string; description: string; parameters: ToolParameters };
};

/** Responses API tool definition. `strict` is spelled out, as that API requires. */
export type ResponsesToolDefinition = {
  type: 'function';
  name: string;
  description: string;
  parameters: ToolParameters;
  strict: false;
};

/**
 * A Chat Completions tool call as a model emits it. `arguments` may be a JSON
 * string or an object. Calls of another `type` are accepted and answered with
 * an error.
 */
export type ChatToolCall = {
  id: string;
  type?: string;
  function?: { name: string; arguments?: string | Record<string, unknown> | null };
};

/** A Responses API function call item. */
export type ResponsesToolCall = {
  type: 'function_call';
  call_id: string;
  name: string;
  arguments?: string | Record<string, unknown> | null;
};

export type ToolCall = ChatToolCall | ResponsesToolCall;

/** The answer to a Chat Completions call: append it to `messages`. */
export type ChatToolAnswer = { role: 'tool'; tool_call_id: string; content: string };

/** The answer to a Responses API call: append it to `input`. */
export type ResponsesToolAnswer = { type: 'function_call_output'; call_id: string; output: string };

export type ToolAnswer = ChatToolAnswer | ResponsesToolAnswer;

/** The page as shown to a model. */
export interface PageView {
  url: string | null;
  title: string | null;
  /** null while a JavaScript dialog is showing. */
  viewport: Viewport | null;
  /** One line per node, each starting with its ref; a row of a table is one line, its cells separated by " | " (an empty cell leaves its place empty; `<` and `^` mark a place taken by a cell from the left or from the row above); last, a line saying how much text was left out because a person could not see it, when any was. */
  listing: string;
  /** Changes when what the model would see changes. null while a dialog is showing. */
  briefHash: string | null;
  /** Each shortened address in the listing → the full address (navigate and save_file take either). */
  addresses?: Map<string, string>;
  /** After an action whose text did not change: whether what the page shows changed (a small picture compared before and after). Not set when the text changed. */
  pictureChanged?: boolean;
  /** Header + listing, ready to put in a message. */
  text: string;
  /**
   * true when the page is at a local or private address that is not allowed
   * (see `page.allowLocalAddresses`): `listing` is empty and `text` says why.
   * While the browser is on such a page, only navigate, back, wait,
   * read_page, the tab tools, answer_dialog and keep_frame are carried out.
   */
  blocked?: true;
  /**
   * Set while the page shows a JavaScript dialog: the page cannot be read, so
   * `listing` is empty and `text` describes the dialog and how to answer it
   * (answer_dialog). `type` is Chrome's: alert, confirm, prompt or
   * beforeunload. `message` and `defaultPrompt` are null on a page that is held
   * back.
   */
  dialog?: { type: 'alert' | 'confirm' | 'prompt' | 'beforeunload' | null; message: string | null; defaultPrompt: string | null };
}

export interface ToolResult<Answer extends ToolAnswer = ToolAnswer> {
  /** false when the action was refused or failed in a way the model can fix. */
  ok: boolean;
  name: string | null;
  /** The outcome ("ok: …" or "error: …") without the page listing. */
  summary: string;
  /** `summary`, followed by the fresh page listing when one is included. */
  content: string;
  /** The answer to send back, in the same format as the call. */
  message: Answer;
  /** The fresh observation, when one was taken. */
  page: PageView | null;
  /** The Chrome tab ID when the action's input can be traced to one newly opened tab. */
  openedTabId?: string;
  /** Set by take_screenshot. */
  image?: { path: string; mimeType: string; base64: string };
  /** Set by type when the field does not hold what was typed (autocorrect, a format the field imposes): the step worked, but not as asked. */
  differs?: boolean;
  /** Set by capture_burst: its 25 pictures, each with its number and time ("frame 3, at 0.4 s"). */
  images?: { path: string; mimeType: string; base64: string; label: string }[];
  /** Set by save_file and keep_frame. */
  file?: { path: string; filename: string; mimeType: string | null; size: number; sourceUrl: string | null };
}

export interface OpenBrowserOptions {
  /** Chrome's debugging port. Default: 9222. */
  port?: number;
  /** false to skip setup (driver, input permission, launching and raising Chrome). Default: true. */
  preflight?: boolean;
  /** The folder of the Chrome to work in, and with it what is signed in there. One that is not there yet is made. Default: ~/.browser-agent/profile. */
  userDataDir?: string;
  /**
   * A window of the host's own that the browser works next to, instead of
   * filling the screen. The functions are asked whenever it matters. While the
   * person uses the Mac the browser then only waits, and is not minimized.
   */
  beside?: {
    /** Where the browser's window goes, or null while there is no such place. */
    place: () => Place | null;
    /** The process of the host's window. */
    pid?: () => number | null;
    /** Whether the person is in the middle of something there, such as writing: the browser does not come to the front then. */
    busy?: () => boolean;
  };
  /** Use an existing session from connect() instead of connecting. */
  session?: Session;
  /** Substring of the tab URL to attach to. */
  url?: string;
  /** Overrides merged over browser-agent.config.json and the defaults. */
  config?: Config;
  /** Where screenshots and downloads are written. Default: config.output.dir. */
  outputDir?: string;
  /** false to leave the page listing out of tool results. Default: config.page.inResults. */
  pageInResults?: boolean;
  /**
   * true to work in a window of its own: a separate browser context (an
   * incognito window, in effect) with none of the sign-ins, cookies or history
   * of the other windows. Only that window's tabs are listed, switched to or
   * followed, and the window is removed by close(). Not with `url` or `session`.
   * Default: false.
   */
  privateWindow?: boolean;
  /** Let close({ keep: true }) leave the private window open. It then stays until that Chrome quits, also if this program is cut off. Default: false. */
  keepable?: boolean;
  /**
   * Work in a new tab of Chrome's ordinary windows, closed by close(), instead
   * of the tab used most recently. Not with `url` or `session`. Default: false.
   */
  ownTab?: boolean;
}

export declare class Browser {
  /** The CDP session, for direct access. */
  readonly session: Session;
  /** Tool definitions in Chat Completions format — pass as `tools`. */
  readonly tools: ChatToolDefinition[];
  /** Directory screenshots and downloads are written to. */
  readonly outputDir: string;
  toolsFor(format: 'chat'): ChatToolDefinition[];
  toolsFor(format: 'responses'): ResponsesToolDefinition[];
  /** Read the page now. Renews the refs. */
  observe(): Promise<PageView>;
  /**
   * Carry out one tool call. Calls run one at a time, in the order made.
   * Anything the model can fix, a page that cannot be read, or a file that
   * cannot be saved comes back as `ok: false`. Two things throw: a fatal driver
   * error (the host should stop), and a call on a closed controller.
   */
  call(toolCall: ResponsesToolCall): Promise<ToolResult<ResponsesToolAnswer>>;
  call(toolCall: ChatToolCall): Promise<ToolResult<ChatToolAnswer>>;
  /**
   * Bring the browser's window back to the front, also when it was put away, for
   * a host that sent the person to another app. Resolves to false when it could not be done; input
   * then waits for the browser to be in front, as it always does.
   */
  toFront(): Promise<boolean>;
  /**
   * Give the front back to the app the browser took it from when the controller
   * was set up (usually the terminal the host runs in), if the browser is still
   * in front. Resolves to whether it was given back. Until the next call the
   * browser is the person's: they can sign in there, and it is not put away
   * when they touch the mouse.
   */
  stepBack(): Promise<boolean>;
  /**
   * Why input is being held back right now, or null when it is not: the
   * browser is not in front, the person is using the Mac, or (with
   * stepAsideOnUserInput) it is put away. `secondsLeft` is how long until it
   * carries on if they stop now, when that is known.
   */
  holdState(): { reason: 'not-frontmost' } | { reason: 'user-active'; secondsLeft?: number } | { reason: 'away'; secondsLeft: number } | null;
  /**
   * Stop the input driver, and close the CDP session if this controller opened
   * it. Waits for a call already in flight. Before anything is shut down, the
   * front goes back to the app the browser took it from when the controller
   * was set up, whatever is in front by then; when that app is not known or
   * has quit, to the app this program was started from. With `keep`, a private
   * window opened with `keepable` stays open for the person.
   */
  close(opts?: { keep?: boolean }): Promise<void>;
}

// ─── Exports ─────────────────────────────────────────────────────────────────

/** Open a browser controller: tools, observe(), call(). */
export declare function openBrowser(opts?: OpenBrowserOptions): Promise<Browser>;

/** The tool definitions on their own, without opening a browser. */
export declare function toolDefinitions(format?: 'chat'): ChatToolDefinition[];
export declare function toolDefinitions(format: 'responses'): ResponsesToolDefinition[];

/** Open a persistent CDP session on an already-running Chrome. Reuse for multiple extract() calls. */
export declare function connect(opts?: ExtractOptions & LaunchOptions): Promise<Session>;

/** What Session.extract() rejects with while the page shows a JavaScript dialog. */
export declare class DialogOpenError extends Error {
  readonly dialog: NonNullable<Session['dialog']>;
}

/** One-shot: connect, extract, disconnect. */
export declare function extract(opts?: ExtractOptions & LaunchOptions): Promise<ExtractionResult>;

/** Launch or reuse the isolated Chrome profile and return its CDP debugging port. */
export declare function launch(opts?: LaunchOptions): Promise<number>;

/** Check if Chrome is already listening on the given port. */
export declare function isRunning(port?: number): Promise<boolean>;

/** Thrown for an invalid or unsupported configuration. */
export declare class ConfigError extends Error {}

/** Thrown by setup with a message meant to be shown to the user as-is. */
export declare class PreflightError extends Error {}
