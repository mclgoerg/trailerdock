/**
 * Ported from trailers-ng `src/limiter.js` (MIT, Copyright (c) 2026 skoruppa; see THIRD_PARTY_NOTICES.md).
 * Changes: TypeScript, injectable clock, `RateLimitWaitError` instead of the addon's source error, an urgent lane.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

const urgentWork = new AsyncLocalStorage<boolean>();

/**
 * Runs `work` for somebody who is waiting: every request it makes goes before the background requests, in the gate and in the
 * host queues (rates and pauses stay the same).
 */
export const asUrgent = <T>(work: () => T): T => urgentWork.run(true, work);

/** Queue rank: a waiting person first, then second stages (`priority`), then new background work. */
export const rankOf = (high: boolean): number => (urgentWork.getStore() ? 2 : high ? 1 : 0);

/** Behind every job of the same or a higher rank. */
export function insertByRank<T extends { rank: number }>(queue: T[], job: T): void {
  const at = queue.findIndex((j) => j.rank < job.rank);
  queue.splice(at === -1 ? queue.length : at, 0, job);
}

export class RateLimitWaitError extends Error {
  /**
   * `queue`: the request waited too long for its turn (load, worth trying again in a moment). `paused`: the host asked to be
   * left alone. `budget`: the host's daily budget is used up. The last two last for hours: nothing to retry in minutes.
   */
  constructor(
    message = 'Rate limit queue wait exceeded',
    readonly reason: 'queue' | 'paused' | 'budget' = 'queue',
  ) {
    super(message);
    this.name = 'RateLimitWaitError';
  }
}

export interface LimiterOptions {
  /** Jobs running at the same time. */
  concurrency?: number;
  /** Minimum gap between two job starts. */
  intervalMs?: number;
  /** A queued job that waits longer than this is rejected. */
  maxWaitMs?: number;
  /**
   * Sustained rate in job starts per second (token bucket). `intervalMs` and `concurrency` still apply; a burst of up
   * to `burst` jobs may start faster than the sustained rate, which keeps a single interactive lookup quick while a
   * long background run stays polite.
   */
  sustainedPerSec?: number;
  burst?: number;
  /** Requests allowed per UTC day; a job over the budget is rejected at once (`RateLimitWaitError`). */
  dailyBudget?: number;
  /** Requests already made today (a restart keeps counting). */
  usedToday?: number;
  /** A strike (Cloudflare challenge) pauses the host for exactly this long instead of the doubling default. */
  strikePauseMs?: number;
  /**
   * A shared gate (the indexer's global request rate). A job passes it before it joins this limiter's queue, so the time
   * spent waiting for the gate never counts against `maxWaitMs`.
   */
  gate?: { admit: (high?: boolean) => Promise<void> };
  /** Called with the new end of a pause (epoch ms), so it survives a restart. */
  onPause?: (until: number) => void;
  /** Called for every job start (the request ledger). */
  onStart?: () => void;
  /** A pause that was still running when the process stopped (epoch ms). */
  pausedUntil?: number;
  /** A pause set by another thread (epoch ms, 0 for none): the serving thread honours what the indexer persisted. */
  pausedElsewhere?: () => number;
  now?: () => number;
}

export type LimitFn = <T>(task: () => Promise<T>) => Promise<T>;

export type Limiter = LimitFn & {
  /**
   * The same limiter, but jobs go in front of every waiting normal job. For the second stage of a multi-step lookup:
   * finishing the titles already started beats starting new ones.
   */
  priority: <T>(task: () => Promise<T>) => Promise<T>;
  /** Holds back every job start for `ms` (the upstream said 429): a pause for the whole host, not just one request. */
  backoff: (ms: number) => void;
  /**
   * An upstream that keeps pushing back (429, a Cloudflare challenge) is paused for `baseMs`, then twice as long on
   * every further strike, up to `maxMs`. While paused, new jobs fail at once instead of queueing. Returns the pause.
   */
  strike: (baseMs: number, maxMs: number) => number;
  /** Pauses the host for a known time (a long `Retry-After`); new jobs fail at once while it lasts. */
  pause: (ms: number) => void;
  /** A successful answer: the strike count starts over. */
  settle: () => void;
  /** Milliseconds left of a pause (0 when running). */
  pausedFor: () => number;
  startedCount: () => number;
  lastStrikeAt: () => number;
  /** Requests started today (UTC) and the daily budget (`Infinity` without one). */
  usedToday: () => number;
  dailyBudget: number;
  /** True once the daily budget is used up (it opens again at midnight UTC). */
  exhausted: () => boolean;
  /** Queue state, for troubleshooting. */
  stats: () => { active: number; queued: number; tokens: number; startsInMs: number };
};

export function createLimiter({
  concurrency = 2,
  intervalMs = 250,
  maxWaitMs = 4000,
  sustainedPerSec,
  burst = 10,
  dailyBudget = Infinity,
  usedToday: initialUsed = 0,
  strikePauseMs,
  gate,
  onPause,
  onStart,
  pausedUntil: initialPause = 0,
  pausedElsewhere,
  now = () => Date.now(),
}: LimiterOptions = {}): Limiter {
  interface Job {
    task: () => Promise<unknown>;
    resolve: (value: unknown) => void;
    reject: (reason: unknown) => void;
    expiry?: NodeJS.Timeout;
    rank: number;
  }
  const queue: Job[] = [];
  let active = 0;
  let nextStart = initialPause;
  let timer: NodeJS.Timeout | null = null;
  let tokens = burst;
  let pausedUntil = initialPause;
  let strikes = 0;
  let started = 0;
  let lastStrikeAt = 0;
  let refilled = now();
  const dayOf = (t: number): number => Math.floor(t / 86400_000);
  let day = dayOf(now());
  let used = initialUsed;
  /** The count restarts at midnight UTC. */
  const rollDay = (): void => {
    const d = dayOf(now());
    if (d !== day) {
      day = d;
      used = 0;
    }
  };
  const setPause = (until: number): void => {
    if (until <= pausedUntil) return;
    pausedUntil = until;
    nextStart = Math.max(nextStart, pausedUntil);
    onPause?.(until);
  };

  function pump(): void {
    timer = null;
    while (queue.length && active < concurrency) {
      let wait = nextStart - now();
      if (sustainedPerSec) {
        const t = now();
        tokens = Math.min(burst, tokens + ((t - refilled) / 1000) * sustainedPerSec);
        refilled = t;
        if (tokens < 1) wait = Math.max(wait, Math.ceil(((1 - tokens) / sustainedPerSec) * 1000));
      }
      if (wait > 0) {
        timer ??= setTimeout(pump, wait);
        return;
      }
      const job = queue.shift()!;
      clearTimeout(job.expiry);
      started += 1;
      rollDay();
      used += 1;
      onStart?.();
      active += 1;
      nextStart = now() + intervalMs;
      if (sustainedPerSec) tokens -= 1;
      Promise.resolve()
        .then(job.task)
        .then(job.resolve, job.reject)
        .finally(() => {
          active -= 1;
          pump();
        });
    }
  }

  /** The end of the pause that applies: this limiter's own or the one another thread persisted. */
  const pauseEnd = (): number => Math.max(pausedUntil, pausedElsewhere?.() ?? 0);
  const reject = (): RateLimitWaitError | undefined => {
    if (pauseEnd() - now() > 1000) return new RateLimitWaitError('upstream paused', 'paused');
    rollDay();
    if (used >= dailyBudget) return new RateLimitWaitError('daily request budget used up', 'budget');
    return undefined;
  };

  const queueJob = <T>(task: () => Promise<T>, rank: number): Promise<T> =>
    new Promise<T>((resolve, rejectJob) => {
      const refused = reject();
      if (refused) return rejectJob(refused);
      const job: Job = { task, resolve: resolve as (v: unknown) => void, reject: rejectJob, rank };
      job.expiry = setTimeout(() => {
        const index = queue.indexOf(job);
        if (index === -1) return;
        queue.splice(index, 1);
        rejectJob(new RateLimitWaitError());
      }, maxWaitMs);
      insertByRank(queue, job);
      pump();
    });

  const enqueue = async <T>(task: () => Promise<T>, high: boolean): Promise<T> => {
    const refused = reject();
    if (refused) throw refused;
    // Read before the first await: the rank belongs to the caller.
    const rank = rankOf(high);
    if (gate) await gate.admit(high);
    return queueJob(task, rank);
  };

  return Object.assign(<T>(task: () => Promise<T>) => enqueue(task, false), {
    priority: <T>(task: () => Promise<T>) => enqueue(task, true),
    backoff: (ms: number) => {
      nextStart = Math.max(nextStart, now() + ms);
    },
    strike: (baseMs: number, maxMs: number) => {
      strikes += 1;
      lastStrikeAt = now();
      const ms = strikePauseMs ?? Math.min(maxMs, baseMs * 2 ** (strikes - 1));
      setPause(now() + ms);
      return ms;
    },
    pause: (ms: number) => setPause(now() + ms),
    settle: () => {
      strikes = 0;
    },
    pausedFor: () => Math.max(0, pauseEnd() - now()),
    /** Jobs started so far (a request counter). */
    startedCount: () => started,
    /** When the last Cloudflare-style strike happened, 0 if never. */
    lastStrikeAt: () => lastStrikeAt,
    usedToday: () => {
      rollDay();
      return used;
    },
    dailyBudget,
    exhausted: () => {
      rollDay();
      return used >= dailyBudget;
    },
    stats: () => ({
      active,
      queued: queue.length,
      tokens: Math.round(tokens * 10) / 10,
      startsInMs: Math.max(0, nextStart - now()),
    }),
  });
}
