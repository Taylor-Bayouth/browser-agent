import type { Browser } from '..';

/** The model's reply to one turn, in Chat Completions shape. */
export interface Completion {
  message: { content?: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> };
  usage?: { prompt_tokens: number; completion_tokens: number };
}

export interface RunOptions {
  /** The run's folder. Default: a new one under runs/. A folder an earlier run used continues that run. */
  dir?: string;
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
  /** Work in the agent Chrome's ordinary windows, with whatever is signed in there. Default true; false gives the run a private window. */
  signedIn?: boolean;
  /** Puts the model's question to a person. Without it the model is told nobody is there. */
  ask?: (question: string) => Promise<string>;
  /** Also show the model the screenshots it takes. */
  images?: boolean;
  /** The model is told not to ask before spending, sending, posting or anything that cannot be undone. Default off. */
  autoApprove?: boolean;
  /** What will be true when the goal is finished, if you already know. Without it the model sets it before it starts. */
  finishedWhen?: string;
  /** The model's context window in tokens. With it the run stops cleanly before the conversation passes contextShare of it. */
  contextLimit?: number;
  /** The share of contextLimit a run may use. Default 0.5. */
  contextShare?: number;
  /** Default 1000. */
  maxTurns?: number;
  /** Default 120. */
  minutes?: number;
  /** Stops the run. */
  signal?: AbortSignal;
  /** Receives each line of progress. Default: standard error. */
  log?: (line: string) => void;
  /** false to leave out the canary secret (on by default): a run whose model tries to let it out stops with tripwire 'canary'. */
  canary?: boolean;
  /** Once, as the run starts: what the model was given, the canary hidden. */
  onStart?: (prompt: { goal: string; instructions: string; opening: string }) => void;
  /** Each turn: the model's notes (its scratchpad), the canary hidden. */
  onStep?: (step: { turn: number; finishLine: string | null; said: string | null; steps: Array<{ tool: string; memo: string | null; what: string | null }> }) => void;
  /** Where passwords made with new_password are kept. Default: the macOS keychain. */
  keychain?: { save(site: string, account: string, password: string): Promise<void>; find(site: string): Promise<string | null> };
  /** A controller that is already open. The caller closes it. */
  browser?: Browser;
}

export interface RunResult {
  /** 'done': the model ended the run. 'stopped': a limit, the signal, or a tripwire. 'failed': something broke. */
  status: 'done' | 'stopped' | 'failed';
  /** 'canary' when the canary stopped the run; otherwise null. */
  tripwire: 'canary' | null;
  /** true only when the model reported the goal met. */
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
  tokens: { in: number; out: number };
}

export function run(goal: string, options?: RunOptions): Promise<RunResult>;
export const SYSTEM: string;
export const DEFAULTS: { maxTurns: number; minutes: number; contextShare: number };
/** The model settings kept in the environment (OPENAI_TEMPERATURE, OPENAI_REASONING_EFFORT, OPENAI_CONTEXT_LIMIT, OPENAI_CONTEXT_SHARE), as run() options. */
export function modelSettings(env?: Record<string, string | undefined>): { temperature?: number; effort?: string; contextLimit?: number; contextShare?: number };
