import type { Db } from './db/index.js';

/** `2026-12-21` in UTC. */
export const dayKey = (ms: number): string => new Date(ms).toISOString().slice(0, 10);
/** `2026-12-21T18` in UTC. */
export const hourKey = (ms: number): string => new Date(ms).toISOString().slice(0, 13);

/** Small persistent counters (per UTC day or hour bucket): request ledger, throughput. */
export function createCounters(db: Db, now: () => number = () => Date.now()) {
  const add = db.prepare(
    'INSERT INTO counters (bucket, name, n) VALUES (?, ?, ?) ON CONFLICT (bucket, name) DO UPDATE SET n = n + excluded.n',
  );
  const get = db.prepare('SELECT n FROM counters WHERE bucket = ? AND name = ?');
  const prune = db.prepare('DELETE FROM counters WHERE bucket < ?');
  return {
    add(name: string, n = 1, bucket = dayKey(now())): void {
      add.run(bucket, name, n);
    },
    get(name: string, bucket = dayKey(now())): number {
      return Number((get.get(bucket, name) as { n: number } | undefined)?.n ?? 0);
    },
    /** Sum over the last `hours` hour buckets, the current one included. */
    lastHours(name: string, hours: number): number {
      let total = 0;
      for (let i = 0; i < hours; i += 1) total += this.get(name, hourKey(now() - i * 3600_000));
      return total;
    },
    /** Drops buckets older than 14 days. */
    prune(): void {
      prune.run(dayKey(now() - 14 * 86400_000));
    },
  };
}

export type Counters = ReturnType<typeof createCounters>;
