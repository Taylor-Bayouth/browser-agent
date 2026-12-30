import type { RunOptions } from '.';

/** How a row of a job stands. '' is a row not reached yet; see ./job.js for the others. */
export type RowStatus = '' | 'done' | 'not done' | 'check' | 'skipped' | 'waiting';

/** All options of run() but those a job sets for each row, and: */
export interface JobOptions extends Omit<RunOptions, 'dir' | 'values' | 'notes' | 'ownTab' | 'onAct'> {
  /** What to do for a row. {{column}} stands for the row's text there. Needed the first time, and then remembered with the other settings. */
  goal?: string;
  /** The table: a CSV file, or the name or folder of another job, whose finished rows are taken from there. Without one the goal is done once. */
  each?: string;
  /** Columns for the runs to fill in. */
  fill?: string[];
  /** For one row. Default 100. */
  maxTurns?: number;
  /** For one row. Default 15. */
  minutes?: number;
  /**
   * The clock: '30m', '6h', '1d', or '0' for none. A job that only reads, or that has no table, is done all over
   * each time; any other looks for rows that are new, or for which the job before has found something else.
   */
  every?: string;
  /** Begin a new pass now: every row is due again, but those to check. */
  again?: boolean;
  /** At most this many rows now. */
  limit?: number;
  /** Numbers of rows to run again, whatever became of them. No other rows are run. */
  retry?: number[];
  /** Numbers of rows a person found to be done. No other rows are run. */
  done?: number[];
  /** Shows a person something while nobody may be looking: a change, or a row that needs them. Default: a notification on the Mac. */
  notify?: (title: string, text: string) => void;
}

export interface JobResult {
  /** The job's folder, and the table in it, as absolute paths. */
  dir: string;
  table: string;
  /** Every row of the table, by the number a spreadsheet shows beside it. */
  rows: Array<{ row: number; status: RowStatus; summary: string; folder: string; filled: Record<string, string> }>;
  /** What was filled in differently than the last time, in this call. `changes.csv` in the job's folder has all there ever were. */
  changes: Array<{ row: number; column: string; was: string; now: string }>;
  /** Why it stopped before it was through, or null. */
  ended: string | null;
  /** When the clock has it go on, or null: it has none, this call was for once (again, limit, retry, done), or it was stopped. */
  next: Date | null;
  every?: string;
  /** In dollars, as the model's server reported it for the runs of this call; null when it reported none. */
  cost: number | null;
}

/** Run a job, or carry on with it. `name` is its folder in runsDir. Throws when it cannot start: then no row was run. */
export function runJob(name: string, options?: JobOptions): Promise<JobResult>;
/**
 * Keep at a job on its clock: run it, wait until it is due again, and so on, until it is stopped (`signal`). Without a
 * clock it is run once. `onPass` is given the result of each time; the last one is returned.
 */
export function watchJob(name: string, options?: JobOptions & { onPass?: (result: JobResult) => void }): Promise<JobResult>;
/** "14,27-30" for [14, 27, 28, 29, 30]. */
export function rowRanges(rows: Iterable<number>): string;
/** [14, 27, 28, 29, 30] for "14,27-30". */
export function rowNumbers(ranges: string): number[];
/** The limits for one row. */
export const DEFAULTS: { maxTurns: number; minutes: number };
