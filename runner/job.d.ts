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
  /** At most this many rows now. */
  limit?: number;
  /** Numbers of rows to run again, whatever became of them. No other rows are run. */
  retry?: number[];
  /** Numbers of rows a person found to be done. No other rows are run. */
  done?: number[];
}

export interface JobResult {
  /** The job's folder, and the table in it, as absolute paths. */
  dir: string;
  table: string;
  /** Every row of the table, by the number a spreadsheet shows beside it. */
  rows: Array<{ row: number; status: RowStatus; summary: string; folder: string; filled: Record<string, string> }>;
  /** Why it stopped before it was through, or null. */
  ended: string | null;
  /** In dollars, as the model's server reported it for the runs of this call; null when it reported none. */
  cost: number | null;
}

/** Run a job, or carry on with it. `name` is its folder in runsDir. Throws when it cannot start: then no row was run. */
export function runJob(name: string, options?: JobOptions): Promise<JobResult>;
/** "14,27-30" for [14, 27, 28, 29, 30]. */
export function rowRanges(rows: Iterable<number>): string;
/** [14, 27, 28, 29, 30] for "14,27-30". */
export function rowNumbers(ranges: string): number[];
/** The limits for one row. */
export const DEFAULTS: { maxTurns: number; minutes: number };
