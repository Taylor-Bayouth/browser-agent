import type { RunOptions, RunResult } from '.';

/** How a row of a job stands. '' is a row not reached yet; see ./job.js for the others. */
export type RowStatus = '' | 'done' | 'not done' | 'check' | 'skipped' | 'waiting';

/** A row of a job's table: by the number a spreadsheet shows beside it (of a list, the record's own), and by what it is called ("row 3 (Kettle)"). */
export interface JobRow {
  row: number; label: string; status: RowStatus; summary: string; folder: string; filled: Record<string, string>;
  /** What the page said once it was done: see `proof` of a run's result. */
  proof: string | null;
  /** Whether its run may have changed something on a site; so has one of which nothing is known. Such a row is not to be done again without a thought. */
  acted: boolean;
  /** It was done with the goal, the columns to fill in, or texts, that have changed since. */
  before: boolean;
}

/** What a job keeps from one call to the next. An option given as nothing ('' or []) is taken out of it. */
export interface JobSettings {
  goal: string;
  model?: string;
  signedIn?: boolean;
  profile?: string;
  images?: boolean;
  maxTurns?: number;
  minutes?: number;
  readOnly?: boolean;
  fill?: string[];
  proof?: string;
  each?: string;
  into?: string;
  extras?: boolean;
  every?: string;
}

/** All options of run() but those a job sets for each row, and: */
export interface JobOptions extends Omit<RunOptions, 'dir' | 'values' | 'notes' | 'ownTab' | 'onAct'> {
  /**
   * What to do for a row. {{column}} stands for the row's text there. The run is told all of the row, but for what it fills in; a row
   * without a text the goal names is skipped, and so is one in which those are the same as in another, unless the job only reads. A goal
   * that is nothing but columns is refused. Needed the first time, and then remembered with the other settings.
   */
  goal?: string;
  /** What it goes through: a CSV file, a list by its name or id (what `fill` finds goes into the list as well), or the name or folder of another job, whose finished rows are taken from there. Without one the goal is done once. */
  each?: string;
  /** Columns for the runs to fill in. */
  fill?: string[];
  /** With a table: for one row, and 100 by default. */
  maxTurns?: number;
  /** With a table: for one row, and 15 by default. */
  minutes?: number;
  /**
   * The clock: '30m', '6h', '1d', or '0' for none. A job that only reads, or that has no table, is done all over
   * each time; any other looks for rows that are new, or for which the job before has found something else. A person is
   * told of what `fill` finds to be different, or without it of what came of each time.
   */
  every?: string;
  /** Begin a new pass now: every row is due again, but those to check. */
  again?: boolean;
  /** At most this many rows now. 0 runs none: the job is there then, for another to take its table. */
  limit?: number;
  /** Numbers of rows to run again, whatever became of them. No other rows are run. */
  retry?: number[];
  /** Numbers of rows a person found to be done. No other rows are run. */
  done?: number[];
  /** Shows a person something while nobody may be looking: a change, or a row that needs them. Default: a notification on the Mac. */
  notify?: (title: string, text: string) => void;
  /** Called in place of run(). `row` is what the row is called, and which it is of how many. */
  run?: (goal: string, options: RunOptions, row: { label: string; at: number; of: number }) => Promise<RunResult>;
}

/** The words that came up for most of the rows that were done ('' for nothing), for how many, and the rows for which it was something else. */
export interface JobProof { words: string; rows: number; others: JobRow[] }

export interface JobResult {
  /** The job's folder, and the table in it, as absolute paths. */
  dir: string;
  table: string;
  settings: JobSettings;
  /** Every row of the table. */
  rows: JobRow[];
  /** The numbers of the rows that were run in this call. */
  ran: number[];
  /** What the pages said when rows were done, or null when none said anything. */
  proof: JobProof | null;
  /** What was filled in differently than the last time, in this call. `changes.csv` in the job's folder has all there ever were. */
  changes: Array<{ row: number; column: string; was: string; now: string }>;
  /** Why it stopped before it was through, or null. */
  ended: string | null;
  /** When the clock has it go on, or null: it has none, this call was for once (again, limit, retry, done), or it was stopped. */
  next: Date | null;
  /** In dollars, as the model's server reported it for the runs of this call; null when it reported none. */
  cost: number | null;
}

/** Run a job, or carry on with it. `name` is its folder in runsDir. Throws when it cannot start: then no row was run. */
export function runJob(name: string, options?: JobOptions): Promise<JobResult>;
/**
 * Keep at a job on its clock: run it, wait until it is due again, and so on, until it is stopped (`signal`). Without a
 * clock it is run once. `onPass` is given the result of each time; the last one is returned. While it waits, `onWait`
 * hears every second how many milliseconds are left, and then 0.
 */
export function watchJob(name: string, options?: JobOptions & { onPass?: (result: JobResult) => void; onWait?: (left: number) => void }): Promise<JobResult>;
/**
 * Run a job whose time has come, by what it has kept: `last` is what came of it the last time. Throws nothing: when it
 * cannot start, `ended` says why, and `next` is when to try again.
 */
export function runDue(name: string, options: JobOptions, last: JobResult): Promise<JobResult>;
/**
 * How a job stands, by its folder. It only reads. `due` is how many rows a call would run now; `error` says why it could
 * not start, or is null. When that is because rows are not what they were when they were run, `others` names those that
 * a person can settle ('14,27-30', for `done` or `retry`), and `moved` says that they stand under other numbers now.
 */
export function readJob(dir: string): {
  settings: Partial<JobSettings>;
  rows: JobRow[];
  proof: JobProof | null;
  due: number;
  /** All there ever were, oldest first. */
  changes: Array<{ label: string; column: string; was: string; now: string; when: string }>;
  error: string | null;
  others: string | null;
  moved: boolean;
};
/** What a table has: `each` is a CSV file, a list, or the name of a job in runsDir. Throws when there is none. */
export function openTable(each: string, runsDir: string): {
  /** null for a list, of which `list` is the id, and `name` the name. */
  file: string | null; list?: string; name?: string; columns: string[];
  /** The numbers of the rows that had come apart, for commas without quotes, and were put together again. */
  mended: number[];
  /** `ready`: the job whose table it is has done it, or it is no job's. `went` is there when it is one: how its run of the row went. */
  rows: Array<{ n: number; values: Record<string, string>; ready: boolean; went?: { status: RowStatus; proof: string; summary: string; folder: string } }>;
};
/** How a job stands, in a few words, by what readJob() or runJob() returned: "12 done, 2 to check, 3 left". Without a table, how its one run ended. */
export function tally(job: { settings: Partial<JobSettings>; rows: JobRow[] }): string;
/** "14,27-30" for [14, 27, 28, 29, 30]. */
export function rowRanges(rows: Iterable<number>): string;
/** [14, 27, 28, 29, 30] for "14,27-30". */
export function rowNumbers(ranges: string): number[];
/** The limits for one row. */
export const DEFAULTS: { maxTurns: number; minutes: number };
