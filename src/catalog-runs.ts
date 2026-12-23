/** Catalog runs of the client (many lookups in a short time), read from the hourly performance rows. */
import { hourKey } from './counters.js';
import type { Db } from './db/index.js';

export interface CatalogRun {
  /** Hour keys of the first and last hour with catalog traffic. */
  start: string;
  end: string;
  lookups: number;
  /** Lookups the index did not know yet. */
  misses: number;
}

const HOUR = 3600_000;
export const hourStart = (key: string): number => Date.parse(`${key}:00:00Z`);

/** Runs of the last `days`, oldest first: hours with catalog traffic that follow each other belong to one run. */
export function catalogRuns(db: Db, days: number, now = Date.now()): CatalogRun[] {
  const rows = db
    .prepare(
      'SELECT hour, req_warm AS lookups, miss_warm AS misses FROM perf_hour WHERE hour >= ? AND req_warm > 0 ORDER BY hour',
    )
    .all(hourKey(now - days * 24 * HOUR)) as { hour: string; lookups: number; misses: number }[];
  const runs: CatalogRun[] = [];
  for (const row of rows) {
    const last = runs.at(-1);
    if (last && hourStart(row.hour) - hourStart(last.end) <= HOUR) {
      last.end = row.hour;
      last.lookups += Number(row.lookups);
      last.misses += Number(row.misses);
    } else
      runs.push({ start: row.hour, end: row.hour, lookups: Number(row.lookups), misses: Number(row.misses) });
  }
  return runs;
}
