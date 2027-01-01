import type { Browser, ExecutorOptions, OpenBrowserOptions } from '..';

/** The model's reply to one turn, in Chat Completions shape. */
export interface Completion {
  message: { content?: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> };
  /** As the server counted it. The cached share and the cost are optional: they are passed on when the server reports them. */
  usage?: { prompt_tokens: number; completion_tokens: number; prompt_tokens_details?: { cached_tokens?: number }; cost?: number };
}

export interface RunOptions {
  /** The run's folder. Default: a new one in runsDir, named like "Book a table at Nopa". A folder an earlier run used continues that run. */
  dir?: string;
  /** Where new run folders go. Default: BROWSER_AGENT_RUNS_DIR, or runs/ in the working folder. */
  runsDir?: string;
  /** For the default model connection (OpenAI's client; needs the optional `openai` package). */
  model?: string;
  apiKey?: string;
  baseURL?: string;
  /** Which OpenAI API that server speaks. Default 'chat' (Chat Completions). */
  api?: 'chat' | 'responses';
  /** For the default model connection, each sent only when given: how much replies vary (0 to 2), and how hard the model thinks (e.g. 'low'). */
  temperature?: number;
  effort?: string;
  /** Your own model connection, instead of the default. */
  complete?: (request: { messages: unknown[]; tools: unknown[]; signal?: AbortSignal }) => Promise<Completion>;
  /** Work in the agent Chrome's ordinary windows, with whatever is signed in there. Default true; false gives the run a private window, in a Chrome where nothing is signed in. */
  signedIn?: boolean;
  /** Which profile to work in, by its name on the start page, where they are made. Default: the main one. There is none with `signedIn: false`. */
  profile?: string;
  /** For a host with a window of its own that the run's is to stand next to: see `beside` of openBrowser(). */
  beside?: OpenBrowserOptions['beside'];
  /** Puts the model's question to a person. Without it the model is told nobody is there. */
  ask?: (question: string) => Promise<string>;
  /** Also show the model the screenshots it takes. */
  images?: boolean;
  /** Show a menu bar icon while the run goes: what it is doing, and a Stop item. Default true. Needs an input driver built with it. */
  statusIcon?: boolean;
  /** Input settings for the browser the run opens: whether to pause while you use the mouse or keyboard, and for how long. Ignored when `browser` is given. */
  executor?: ExecutorOptions;
  /** The model is told not to ask before spending, sending, posting or anything that cannot be undone. Default off. */
  autoApprove?: boolean;
  /** The model is told to look things up and change nothing on any site: an instruction, not a lock. Default off. */
  readOnly?: boolean;
  /** Work in a new tab, closed when the run ends, instead of the tab used last. Default off. */
  ownTab?: boolean;
  /** Texts the run works with, by name. The model is shown them as information, those that the goal names first and the beginning of a long one, and {{name}} in what it types or in an address it loads is replaced with the text itself. */
  values?: Record<string, string>;
  /** What the run hands back: done has to give a text for each name, and the result has them in `filled`. An email address in them has to be one that the run was given, that a page showed, or that it has used itself: any other is left out, and the summary says so. */
  fill?: string[];
  /** All that `fill` names is to be found, such as for a list: one that the run has used itself does not count either. Default off. */
  found?: boolean;
  /** A list to collect into, by its name or id: the model saves records in it, by field. See ./lists.js. */
  into?: string;
  /** The fields of that list. Needed only when there is no list of that name yet: then it is made. */
  fields?: string[];
  /** Of these a record of that list has to have a text, or it is incomplete and does not count. For when the list is made, as `fields`. */
  required?: string[];
  /** Also keep what else is useful about a record and has no field. It stays with that record. Default off. */
  extras?: boolean;
  /** A text that a page shows only once the goal is met, such as "Message sent" (it may hold {{name}}). The run counts as a success only if the runner saw it come up after the run did something. Without it a model that changed something quotes the words that show it, and the runner checks that it saw those. */
  proof?: string;
  /** How long done waits for the proof to come up, in seconds. Default 5. */
  proofSeconds?: number;
  /** A file of notes that runs share: the model is given the newest, and can add a line for the runs after it. */
  notes?: string;
  /** Once, before the first step that can change something on a site: for a caller that must have that on record first. If it throws, the step is not carried out and the run ends. */
  onAct?: () => void;
  /** What will be true when the goal is finished, if you already know. Without it the model sets it before it starts. */
  finishedWhen?: string;
  /** The model's context window in tokens. With it the run stops cleanly before the conversation passes contextShare of it. */
  contextLimit?: number;
  /** The share of contextLimit a run may use. Default 0.5. */
  contextShare?: number;
  /** Default 1000. */
  maxTurns?: number;
  /** Default 120. Working time: the time a question waits for the user's answer is not counted. */
  minutes?: number;
  /** Stops the run. */
  signal?: AbortSignal;
  /** The clock the minutes are counted on, in milliseconds. Default Date.now. */
  now?: () => number;
  /** Receives each line of progress. Default: standard error. */
  log?: (line: string) => void;
  /** false to leave out the canary secret (on by default): a run whose model tries to let it out stops with tripwire 'canary'. */
  canary?: boolean;
  /** Asked before every model call: what the user has said to the run since it was last asked. Each note reaches the model as the user's words and is kept in the log, so a run that continues the folder is told it again. */
  hear?: () => string[];
  /** Once, as the run starts: what the model was given, the canary hidden. */
  onStart?: (prompt: { goal: string; instructions: string; opening: string }) => void;
  /** Each turn: the model's notes (its scratchpad), the canary hidden. */
  onStep?: (step: { turn: number; finishLine: string | null; said: string | null; steps: Array<{ tool: string; memo: string | null; what: string | null }> }) => void;
  /** Where passwords made with new_password are kept. Default: the macOS keychain. */
  keychain?: { save(site: string, account: string, password: string): Promise<void>; find(site: string): Promise<string | null> };
  /** Once, when the run has opened its browser: for a host that shows why input is being held (holdState()) or brings the window back to the front (toFront()). Not called for a browser passed in as `browser`. */
  onBrowser?: (browser: Browser) => void;
  /** A controller that is already open. The caller closes it. */
  browser?: Browser;
}

export interface RunResult {
  /** 'done': the model ended the run. 'stopped': a limit, the signal, or a tripwire. 'failed': something broke. */
  status: 'done' | 'stopped' | 'failed';
  /** 'canary' when the canary stopped the run; otherwise null. */
  tripwire: 'canary' | null;
  /** true only when the model reported the goal met and, if a proof was asked for, the runner saw it. */
  success: boolean;
  summary: string;
  /** What "finished" means for this goal, the newest version; null when none was set. */
  finishLine: string | null;
  /** Every version of the finish line, oldest first, each with the reason it replaced the one before (null for the first). */
  finishLines: Array<{ line: string; why: string | null }>;
  /** The run's folder, as an absolute path. */
  dir: string;
  /** The files in it, without the runner's log. */
  files: string[];
  turns: number;
  /** As the model's server counted them. `cached` is the part of `in` the server read from its cache; 0 when it does not say. */
  tokens: { in: number; out: number; cached: number };
  /** What the run cost in dollars, added up from what the server reported for each reply (OpenRouter does); null when it reported none. */
  cost: number | null;
  /** What `fill` asked for, by name; null when nothing was asked for or the model never got to done. */
  filled: Record<string, string> | null;
  /** The page that showed the email address in `filled`; null when there is none in it, or no page did. */
  filledFrom: string | null;
  /** What it did to the list that `into` named: how many records it added, and how many it updated; null without one. Those of its own that lack something the list requires do not count, and are `incomplete`. `unseen` has the email addresses that were left out, because no page showed them, where nothing was found in their place. */
  saved: { list: string; name: string; added: number; updated: number; incomplete?: number; unseen?: string[] } | null;
  /** The words that came up on a page and show that it worked, as the runner saw them: '' when it changed something and none did, null when there was nothing to show. */
  proof: string | null;
  /** The user stopped it, in the menu bar or through `signal`: a host with more runs to do does not go on to the next. */
  stopChosen: boolean;
  /** The model left a page open for the user to finish something on. (A private window stays open for that, and where the goal was not met.) */
  leftOpen: boolean;
}

export function run(goal: string, options?: RunOptions): Promise<RunResult>;
export const SYSTEM: string;
export const DEFAULTS: { maxTurns: number; minutes: number; contextShare: number; proofSeconds: number };
/** The model settings kept in the environment (OPENAI_TEMPERATURE, OPENAI_REASONING_EFFORT, OPENAI_CONTEXT_LIMIT, OPENAI_CONTEXT_SHARE), as run() options. */
export function modelSettings(env?: Record<string, string | undefined>): { temperature?: number; effort?: string; contextLimit?: number; contextShare?: number };

/** What a run folder's log says about the run that last used it. */
export interface EarlierRun {
  goal: string;
  /** When it started, as an ISO time; null when the log does not say. */
  started: string | null;
  /** null for a run that never ended: it is still going, or the program was ended. */
  status: 'done' | 'stopped' | 'failed' | null;
  /** Whether the goal was met; null for a run that never ended, and for a log from before the outcome line existed. */
  success: boolean | null;
  tripwire: 'canary' | null;
  summary: string;
  finishLine: string | null;
  /** What the person told it while it worked (`hear`), each on one line. */
  told: string[];
  /** What it handed back (`fill`), or null. */
  filled: Record<string, string> | null;
  /** What it did to the list it collected into (`into`), or null. */
  saved: RunResult['saved'];
  /** The words on a page that show that it worked: '' when none did, null when there was nothing to show. */
  proof: string | null;
  turns: number | null;
  tokens: { in: number; out: number } | null;
  cost: number | null;
  /** The files in the folder now, without the runner's log. */
  files: string[];
}
/** Read a run folder: what its log says of the run, from the lines only the runner writes. null when the folder has no log. */
export function readRun(dir: string): EarlierRun | null;
/** The folder new run folders go in: BROWSER_AGENT_RUNS_DIR (a leading ~ is the home folder), or runs/ in the working folder. */
export function runsFolder(env?: Record<string, string | undefined>): string;
/** A path for a new run folder in runsDir, named by the goal's first words ("Book a table at Nopa"). A name already there gets " (1)", " (2)", … The folder is not made. */
export function newRunDir(goal: string, runsDir?: string): string;
