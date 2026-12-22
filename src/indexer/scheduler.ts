import type { Counters } from '../counters.js';
import { dayKey } from '../counters.js';
import type { Db } from '../db/index.js';
import type { MediaType } from '../providers/types.js';

/** Priorities of the work list (the table `bg_queue`): lower runs first. */
export const PRIORITY = {
  /** A person looked at a title the index did not know: newest first. */
  click: 0,
  /** A person looked at a title whose answer is stale: newest first. */
  requestedStale: 1,
  /** Seeds (a title list) and catalogue traffic: AIOMetadata's warm run asking for titles the index does not know. */
  seed: 2,
  /** Refresh due: recent titles (the title watch), stale titles the warm run touched. */
  refresh: 3,
  /** Backfill: providers a title has never been fetched from. */
  backfill: 4,
} as const;

/** A title a person asked for (priority 0 and 1): the only work that may use bot-protected sources and fallback portals. */
export const isRequested = (priority: number | undefined): boolean => priority === 0 || priority === 1;

export type RunOutcome = 'warmed' | 'waiting' | 'degraded' | 'deferred' | 'failed' | 'gone';

export interface SchedulerStats {
  /** Titles that can run now, and degraded ones waiting out their backoff. */
  queued: number;
  delayed: number;
  /** Titles finished, extrapolated to one hour from the last 15 minutes. */
  perHour: number;
  doneToday: number;
  running: number;
  /** Seconds the scheduler waits for something that is not ready (the id map after a first start); 0 when running. */
  waitingSeconds: number;
  /** What each title in flight is waiting for (for troubleshooting). */
  inFlight: string[];
  /** Waiting titles by priority (0 click, 1 requested stale, 2 seed, 3 refresh, 4 backfill). */
  byPriority: number[];
  /** Upstream requests made today by the indexer and the budget that stops priority 2 and below. */
  requestsToday: number;
  budget: number;
}

interface Row {
  profile_id: string;
  imdb_id: string;
  type: MediaType;
  enqueued_at: number;
  attempts: number;
  degraded: number;
  priority: number;
  migrated: number;
}

export interface SchedulerDeps {
  db: Db;
  counters: Counters;
  /** Fetches and publishes one title; `failed` is retried a few times. */
  run: (item: {
    profileId: string;
    imdbId: string;
    type: MediaType;
    priority: number;
  }) => Promise<RunOutcome>;
  /** Upstream requests made today (all hosts) and the daily budget for priority 2 and below. */
  budget: { used: () => number; cap: number };
  /** Milliseconds to wait before the next pass (the id map is not loaded yet); 0 when the scheduler may run. */
  waitFor?: () => number;
  /** What the titles in flight are waiting for (a progress line every 30 s while the scheduler runs). */
  describe?: () => string[];
  concurrency?: number;
  now?: () => number;
  log?: (line: string) => void;
}

const MAX_ATTEMPTS = 3;
/**
 * A failed run (a provider timed out or errored) waits before the next attempt: 1 h after the first failure, 4 h after the
 * second, then the title is dropped (a person asking again moves it up at once). An attempt used to follow within a few
 * milliseconds, so a source that was slow right then failed all three in the same breath.
 */
const RETRY_BACKOFF_MS = [1, 4].map((h) => h * 3600_000);
/**
 * A run cut short by the upstream limiters (a queue wait, a pause that began mid-run) is not an attempt and not a
 * degraded run: the title waits this long in memory and runs again. After this many in a row it counts as degraded.
 */
const DEFER_MS = 2 * 60_000;
const MAX_DEFERRALS = 10;
/**
 * A title whose ids were incomplete (the id map not loaded yet, a source down, a host paused or out of budget) goes back into
 * the list after 1 h, then 4 h, then 24 h; after this many degraded runs it is dropped. Never silently on the first one.
 */
/**
 * A final answer whose Apple id is still missing because JustWatch's day budget (100) ran out waits for the next UTC day to
 * try again, at most this many times; the title is not degraded and its answer is not provisional.
 */
const MAX_BUDGET_WAITS = 7;
const nextUtcDay = (t: number): number => (Math.floor(t / 86_400_000) + 1) * 86_400_000 + 60_000;
const DEGRADED_BACKOFF_MS = [1, 4, 24, 24, 24].map((h) => h * 3600_000);

/**
 * The one scheduler of the indexer: a persistent work list (SQLite) with five priorities, run a few titles at a time.
 * Requested titles (clicks first, newest first) go before seeds, refreshes and backfill. The upstream request rates and
 * the per-host daily caps are the HTTP layer's business (`net/upstreams.ts`); the scheduler only stops priority 2 and
 * below once the day's request budget is used. Requested titles always run.
 */
export function createScheduler(deps: SchedulerDeps) {
  const { db, counters } = deps;
  const now = deps.now ?? (() => Date.now());
  const concurrency = deps.concurrency ?? 3;
  const log = deps.log ?? (() => {});
  const insert = db.prepare(
    'INSERT OR IGNORE INTO bg_queue (profile_id, imdb_id, type, enqueued_at, attempts, priority, migrated) VALUES (?, ?, ?, ?, 0, ?, ?)',
  );
  // A title asked for again at a higher priority moves up.
  const raise = db.prepare(
    'UPDATE bg_queue SET priority = MIN(priority, ?) WHERE profile_id = ? AND imdb_id = ? AND type = ?',
  );
  // A requested title does not wait out a degraded backoff, and asked again it is the newest.
  const bump = db.prepare(
    'UPDATE bg_queue SET enqueued_at = ?, migrated = 0 WHERE profile_id = ? AND imdb_id = ? AND type = ? AND priority <= 1',
  );
  const byPriority = db.prepare(
    'SELECT priority, COUNT(*) AS n FROM bg_queue WHERE enqueued_at <= ? GROUP BY priority',
  );
  const remove = db.prepare('DELETE FROM bg_queue WHERE profile_id = ? AND imdb_id = ? AND type = ?');
  const retry = db.prepare(
    'UPDATE bg_queue SET attempts = attempts + 1, enqueued_at = ? WHERE profile_id = ? AND imdb_id = ? AND type = ?',
  );
  const later = db.prepare(
    'UPDATE bg_queue SET degraded = degraded + 1, attempts = 0, enqueued_at = ? WHERE profile_id = ? AND imdb_id = ? AND type = ?',
  );
  // Requested titles (priority 0 and 1) newest first: the title somebody is looking at now beats an older one. Rows with a
  // future `enqueued_at` are degraded titles waiting out their backoff.
  const order = 'ORDER BY priority, CASE WHEN priority <= 1 THEN -enqueued_at ELSE enqueued_at END LIMIT ?';
  const select = db.prepare(
    `SELECT profile_id, imdb_id, type, enqueued_at, attempts, degraded, priority, migrated FROM bg_queue WHERE enqueued_at <= ? ${order}`,
  );
  const selectRequested = db.prepare(
    `SELECT profile_id, imdb_id, type, enqueued_at, attempts, degraded, priority, migrated FROM bg_queue WHERE enqueued_at <= ? AND priority <= 1 ${order}`,
  );
  const count = db.prepare('SELECT COUNT(*) AS n FROM bg_queue WHERE enqueued_at <= ?');
  const countLater = db.prepare('SELECT COUNT(*) AS n FROM bg_queue WHERE enqueued_at > ?');
  const demoteOne = db.prepare(
    'UPDATE bg_queue SET priority = ? WHERE profile_id = ? AND imdb_id = ? AND type = ? AND priority = ?',
  );
  const tti = db.prepare('INSERT INTO idx_latency (ts, priority, ms) VALUES (?, ?, ?)');

  const inFlight = new Set<string>();
  /** Titles held back after a deferred run (until when) and how many times in a row. Memory only: a restart retries. */
  const held = new Map<string, { until: number; times: number }>();
  const completions: number[] = [];
  let running = 0;
  let stopped = true;
  let wake: (() => void) | undefined;
  const sleep = (ms: number) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      timer.unref();
      wake = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  const keyOf = (r: { profile_id: string; imdb_id: string; type: string }) =>
    `${r.profile_id}:${r.type}:${r.imdb_id}`;

  async function runOne(row: Row): Promise<void> {
    const key = keyOf(row);
    inFlight.add(key);
    running += 1;
    const t0 = now();
    try {
      let outcome = await deps
        .run({ profileId: row.profile_id, imdbId: row.imdb_id, type: row.type, priority: row.priority })
        .catch((): 'failed' => 'failed');
      if (outcome === 'deferred') {
        const times = (held.get(key)?.times ?? 0) + 1;
        if (times < MAX_DEFERRALS) {
          held.set(key, { until: now() + DEFER_MS, times });
          counters.add('bg_deferred');
          return;
        }
        log(`index ${row.imdb_id} ${row.type} deferred ${times} times in a row: counted as degraded`);
        outcome = 'degraded';
      }
      held.delete(key);
      if (outcome === 'failed' && row.attempts + 1 < MAX_ATTEMPTS) {
        const wait = RETRY_BACKOFF_MS[row.attempts] ?? RETRY_BACKOFF_MS.at(-1)!;
        retry.run(now() + wait, row.profile_id, row.imdb_id, row.type);
        log(
          `index ${row.imdb_id} ${row.type} failed (attempt ${row.attempts + 1} of ${MAX_ATTEMPTS}): tried again in ${Math.round(wait / 3600_000)} h`,
        );
        return;
      }
      // How long a person waited for the index to know the title (published, complete or not).
      if (outcome === 'waiting') {
        if (row.degraded < MAX_BUDGET_WAITS) {
          later.run(nextUtcDay(now()), row.profile_id, row.imdb_id, row.type);
          counters.add('bg_waiting');
        } else outcome = 'warmed';
      }
      if (
        isRequested(row.priority) &&
        !row.migrated &&
        (outcome === 'warmed' || outcome === 'degraded' || (outcome === 'waiting' && row.degraded === 0))
      ) {
        try {
          tti.run(now(), row.priority, Math.max(0, now() - row.enqueued_at));
        } catch {
          // a statistic never fails the work
        }
      }
      if (outcome === 'waiting') return;
      if (outcome === 'degraded' && row.degraded < DEGRADED_BACKOFF_MS.length) {
        const wait = DEGRADED_BACKOFF_MS[row.degraded]!;
        later.run(now() + wait, row.profile_id, row.imdb_id, row.type);
        counters.add('bg_degraded');
        log(
          `index ${row.imdb_id} ${row.type} degraded (${row.degraded + 1}): back in the list in ${Math.round(wait / 3600_000)} h`,
        );
        return;
      }
      remove.run(row.profile_id, row.imdb_id, row.type);
      log(
        `index ${row.imdb_id} ${row.type} P${row.priority} ${outcome} in ${now() - t0}ms (list ${(count.get(now()) as { n: number }).n})`,
      );
      if (outcome === 'warmed') {
        counters.add('bg_done');
        completions.push(now());
      } else if (outcome === 'degraded') {
        counters.add('bg_degraded');
        log(`index: giving up on ${row.imdb_id} after ${DEGRADED_BACKOFF_MS.length} degraded runs`);
      } else if (outcome === 'failed') {
        log(`index: giving up on ${row.imdb_id} after ${MAX_ATTEMPTS} attempts`);
      }
    } finally {
      running -= 1;
      inFlight.delete(key);
    }
  }

  /** Takes up to `limit` waiting titles that are not already running; once the budget is used, requested titles only. */
  function claim(limit: number): Row[] {
    const spent = deps.budget.used() >= deps.budget.cap;
    for (const [key, hold] of held) if (hold.until < now() - 3600_000) held.delete(key);
    const waiting = (r: Row) => (held.get(keyOf(r))?.until ?? 0) > now();
    return (
      (spent ? selectRequested : select).all(now(), limit + inFlight.size + held.size) as unknown as Row[]
    )
      .filter((r) => !inFlight.has(keyOf(r)) && !waiting(r))
      .slice(0, limit);
  }

  /**
   * One pass: up to `concurrency * 8` titles, `concurrency` at a time. Every slot takes the next title from the top of the
   * list when it is free, so a click that arrives meanwhile waits for one running title, not for the batch.
   */
  async function pass(): Promise<number> {
    if ((deps.waitFor?.() ?? 0) > 0) return 0;
    const batch = claim(concurrency * 8);
    if (!batch.length) return 0;
    const limit = concurrency * 8;
    let ran = 0;
    await Promise.all(
      Array.from({ length: concurrency }, async () => {
        while (!stopped && ran < limit) {
          const row = claim(1)[0];
          if (!row) return;
          ran += 1;
          await runOne(row);
        }
      }),
    );
    return ran;
  }

  return {
    /**
     * Adds a title to the work list. One that waits already moves up to the new priority (a requested title is the newest
     * again and skips a degraded backoff).
     */
    enqueue(
      profileId: string,
      imdbId: string,
      type: MediaType,
      priority: number = PRIORITY.seed,
      /** A one-off migration puts the title there, not a person: it stays out of the time-to-index statistic. */
      options: { migrated?: boolean } = {},
    ): 'queued' | 'exists' {
      const t = now();
      if (Number(insert.run(profileId, imdbId, type, t, priority, options.migrated ? 1 : 0).changes)) {
        wake?.();
        return 'queued';
      }
      raise.run(priority, profileId, imdbId, type);
      if (priority <= 1 && !options.migrated) {
        held.delete(`${profileId}:${type}:${imdbId}`);
        bump.run(t, profileId, imdbId, type);
        wake?.();
      }
      return 'exists';
    },
    /**
     * A warm run was detected: these requested titles were catalogue traffic after all and move to priority 2 (clicks) or 3
     * (stale answers); anything else in the list (seeds, titles moved there by a migration) keeps its priority.
     */
    demote(items: { profileId: string; imdbId: string; type: MediaType }[]): number {
      let moved = 0;
      for (const item of items) {
        for (const [from, to] of [
          [0, PRIORITY.seed],
          [1, PRIORITY.refresh],
        ] as const)
          moved += Number(demoteOne.run(to, item.profileId, item.imdbId, item.type, from).changes);
      }
      return moved;
    },
    /** Clicks that waited longer than `olderThanMs` are leftovers of a warm run: they move to priority 2. */
    demoteOld(olderThanMs: number): number {
      return Number(
        db
          .prepare('UPDATE bg_queue SET priority = ? WHERE priority = 0 AND enqueued_at < ?')
          .run(PRIORITY.seed, now() - olderThanMs).changes,
      );
    },
    size: (): number => Number((count.get(now()) as { n: number }).n),
    /** Degraded titles waiting out their backoff. */
    delayed: (): number => Number((countLater.get(now()) as { n: number }).n),
    stats(): SchedulerStats {
      const t = now();
      while (completions.length && completions[0]! < t - 15 * 60_000) completions.shift();
      const out = [0, 0, 0, 0, 0];
      for (const r of byPriority.all(t) as { priority: number; n: number }[])
        out[Math.min(4, Number(r.priority))] = Number(r.n);
      return {
        queued: this.size(),
        delayed: this.delayed(),
        perHour: completions.length * 4,
        doneToday: counters.get('bg_done', dayKey(t)),
        running,
        waitingSeconds: Math.round((deps.waitFor?.() ?? 0) / 1000),
        inFlight: deps.describe?.() ?? [],
        byPriority: out,
        requestsToday: deps.budget.used(),
        budget: deps.budget.cap,
      };
    },
    /** Starts the worker loop. */
    start(): void {
      if (!stopped) return;
      stopped = false;
      let lastProgress = 0;
      void (async () => {
        while (!stopped) {
          if (deps.describe && now() - lastProgress > 30_000 && this.size() > 0) {
            lastProgress = now();
            log(`index: ${this.size()} waiting, in flight: ${deps.describe().join(' | ') || 'none'}`);
          }
          let ran = 0;
          try {
            ran = await pass();
          } catch (error) {
            log(`index: ${(error as Error).message}`);
          }
          if (!ran) await sleep(1500);
        }
      })();
    },
    stop(): void {
      stopped = true;
      wake?.();
    },
    /** Test helper: runs passes until the list is empty or `maxPasses` is hit. */
    async drain(maxPasses = 50): Promise<void> {
      const was = stopped;
      stopped = false;
      for (let i = 0; i < maxPasses && this.size() > 0; i += 1) await pass();
      stopped = was;
    },
  };
}

export type Scheduler = ReturnType<typeof createScheduler>;

/** Median and 95th percentile (ms) of the time a person waited for the index to know a title, last `hours`, per priority. */
export function readTimeToIndex(
  db: Db,
  hours: number,
  now: number = Date.now(),
): Record<'p0' | 'p1', { n: number; medianMs: number | null; p95Ms: number | null }> {
  const rows = db
    .prepare('SELECT priority, ms FROM idx_latency WHERE ts >= ? ORDER BY ms')
    .all(now - hours * 3600_000) as { priority: number; ms: number }[];
  const stat = (priority: number) => {
    const values = rows.filter((r) => r.priority === priority).map((r) => Number(r.ms));
    const at = (q: number) =>
      values.length ? values[Math.min(values.length - 1, Math.floor(values.length * q))]! : null;
    return { n: values.length, medianMs: at(0.5), p95Ms: at(0.95) };
  };
  return { p0: stat(0), p1: stat(1) };
}
