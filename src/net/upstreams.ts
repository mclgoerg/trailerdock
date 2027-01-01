import type { CacheStore } from '../cache/store.js';
import { dayKey, type Counters } from '../counters.js';
import type { Db } from '../db/index.js';
import { createLimiter, insertByRank, rankOf, type Limiter } from './limiter.js';

/** Every upstream host family: one limiter each, shared by everything in the process. */
export const UPSTREAM_NAMES = [
  'webedia',
  'apple',
  'apple-cdn',
  'mubi',
  'justwatch',
  'tmdb',
  'plex',
  'itunes',
  'comingsoon',
  'filmweb',
  'ecartelera',
  'moviejones',
  'kinode',
  'mediathek',
  'addon',
  'cinemeta',
  'idmap',
] as const;

export type UpstreamName = (typeof UPSTREAM_NAMES)[number];
export type Upstreams = Record<UpstreamName, Limiter>;

/** One row of the budget table: how one host is spoken to. Rates are request starts per second. */
export interface HostPolicy {
  concurrency: number;
  /** Minimum gap between two request starts. */
  intervalMs: number;
  /** A request that waits longer for its turn is rejected. */
  maxWaitMs: number;
  /** Sustained rate and the burst that one lookup may use before it applies. */
  perSec: number;
  burst: number;
  /** Requests per UTC day; absent: only the global budget applies. */
  daily?: number;
  /** A Cloudflare challenge or strike pauses the host for exactly this long (default: 10 min, doubling, up to 2 h). */
  strikePauseMs?: number;
  /** Counted in the ledger but never held back by the global rate or the day's budget (the id map's one download a day). */
  exempt?: boolean;
}

/**
 * The budget table, enforced at the HTTP layer (every request passes its host's limiter). A host that answers 429
 * (or with `Retry-After`) or serves a Cloudflare challenge is paused; its providers are then skipped, not failed.
 */
export const HOST_POLICY: Record<UpstreamName, HostPolicy> = {
  // Filmstarts sits behind Cloudflare: one request every 10 s, at most 800 a day, 24 h off after a challenge.
  webedia: {
    concurrency: 2,
    intervalMs: 1000,
    maxWaitMs: 90_000,
    perSec: 0.1,
    burst: 6,
    daily: 800,
    strikePauseMs: 24 * 3600_000,
  },
  // The tv.apple.com pages, and apart from them the HLS playlists on Apple's CDN (play-edge, vod-*): a 429 on one does not
  // pause the other. Waits are long enough for a queue of titles the indexer works on in parallel (see `timeoutMs`).
  apple: { concurrency: 2, intervalMs: 200, maxWaitMs: 20_000, perSec: 2, burst: 4 },
  'apple-cdn': { concurrency: 4, intervalMs: 100, maxWaitMs: 20_000, perSec: 4, burst: 8 },
  mubi: { concurrency: 2, intervalMs: 300, maxWaitMs: 20_000, perSec: 2, burst: 4 },
  justwatch: { concurrency: 1, intervalMs: 500, maxWaitMs: 5000, perSec: 1, burst: 2, daily: 100 },
  tmdb: { concurrency: 4, intervalMs: 100, maxWaitMs: 4000, perSec: 15, burst: 20 },
  plex: { concurrency: 2, intervalMs: 300, maxWaitMs: 20_000, perSec: 2, burst: 4 },
  itunes: { concurrency: 1, intervalMs: 400, maxWaitMs: 8000, perSec: 0.3, burst: 3 },
  comingsoon: { concurrency: 2, intervalMs: 500, maxWaitMs: 6000, perSec: 1, burst: 3 },
  filmweb: { concurrency: 2, intervalMs: 500, maxWaitMs: 6000, perSec: 1, burst: 3 },
  ecartelera: { concurrency: 2, intervalMs: 700, maxWaitMs: 6000, perSec: 1, burst: 3 },
  moviejones: { concurrency: 2, intervalMs: 700, maxWaitMs: 6000, perSec: 1, burst: 3 },
  kinode: { concurrency: 2, intervalMs: 700, maxWaitMs: 6000, perSec: 1, burst: 3 },
  mediathek: { concurrency: 1, intervalMs: 1000, maxWaitMs: 6000, perSec: 1, burst: 2 },
  // Generic Stremio trailer addons (Trailerio, ...): one limiter for all of them, paused as a whole on a 429.
  addon: { concurrency: 2, intervalMs: 300, maxWaitMs: 15_000, perSec: 3, burst: 6 },
  // Titles, years and posters for every indexed title (about 8,000 requests on a day with a full warm run).
  cinemeta: { concurrency: 4, intervalMs: 50, maxWaitMs: 8000, perSec: 8, burst: 16 },
  // The central id map from GitHub: a manifest and one file (plus the redirect hop) a day; counted, never refused.
  idmap: { concurrency: 1, intervalMs: 0, maxWaitMs: 60_000, perSec: 1, burst: 4, exempt: true },
};

/** Per-host daily caps that replace the table's (`UPSTREAM_DAILY_CAPS`); `null` removes a cap. */
export type DailyCaps = Partial<Record<UpstreamName, number | null>>;

/**
 * Parses `plex=25000,mubi=5000`: a host family and a request count per UTC day. `0` or `off` removes the host's cap (the
 * table's default included). Throws on an unknown host or a malformed value, so a typo stops the start instead of being ignored.
 */
export function parseDailyCaps(raw: string | undefined): DailyCaps {
  const caps: DailyCaps = {};
  for (const part of (raw ?? '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean)) {
    const [name, value, ...extra] = part.split('=').map((p) => p.trim());
    if (!name || value === undefined || extra.length)
      throw new Error(`"${part}" is not <host>=<requests per day>`);
    if (!(UPSTREAM_NAMES as readonly string[]).includes(name))
      throw new Error(`unknown host "${name}" (one of ${UPSTREAM_NAMES.join(', ')})`);
    if (value === 'off' || value === '0') caps[name as UpstreamName] = null;
    else if (/^\d{1,9}$/.test(value)) caps[name as UpstreamName] = Number(value);
    else throw new Error(`"${value}" for ${name} is not a request count (or off)`);
  }
  return caps;
}

/** The daily cap in force for a host: the override, else the table's, else none. */
export const dailyCapOf = (name: UpstreamName, caps?: DailyCaps): number | undefined =>
  caps && name in caps ? (caps[name] ?? undefined) : HOST_POLICY[name].daily;

/** The upstream a provider's requests go through (the Mediathek and ARD providers share one host family). */
const UPSTREAM_OF: Record<string, readonly UpstreamName[]> = {
  'apple-tv': ['apple', 'apple-cdn'],
  webedia: ['webedia'],
  mubi: ['mubi'],
  plex: ['plex'],
  itunes: ['itunes'],
  comingsoon: ['comingsoon'],
  filmweb: ['filmweb'],
  ecartelera: ['ecartelera'],
  moviejones: ['moviejones'],
  kinode: ['kinode'],
  mediathek: ['mediathek'],
  ard: ['mediathek'],
  'stremio-addon': ['addon'],
};

const LEDGER_PREFIX = 'req:';

/**
 * The request ledger of the indexer: upstream requests per host and UTC day, kept in SQLite (flushed every few seconds,
 * so a restart keeps counting), and the pauses of the hosts (a Cloudflare challenge's 24 h stop must survive a redeploy).
 */
export function createLedger(deps: {
  db: Db;
  counters: Counters;
  store: Pick<CacheStore, 'get' | 'set'>;
  now?: () => number;
}) {
  const now = deps.now ?? (() => Date.now());
  const pending = new Map<string, number>();
  const sum = deps.db.prepare(
    `SELECT COALESCE(SUM(n), 0) AS n FROM counters WHERE bucket = ? AND name LIKE '${LEDGER_PREFIX}%'`,
  );
  const pauseKey = (name: string) => `pause:${name}`;
  return {
    /** Requests to one host today. */
    used: (name: string): number => deps.counters.get(LEDGER_PREFIX + name) + (pending.get(name) ?? 0),
    /** Requests to every host today. */
    total: (): number =>
      Number((sum.get(dayKey(now())) as { n: number }).n) + [...pending.values()].reduce((a, b) => a + b, 0),
    add: (name: string): void => void pending.set(name, (pending.get(name) ?? 0) + 1),
    flush: (): void => {
      for (const [name, n] of pending) deps.counters.add(LEDGER_PREFIX + name, n);
      pending.clear();
    },
    pausedUntil: (name: string): number => {
      const until = deps.store.get<number>(pauseKey(name))?.value ?? 0;
      return until > now() ? until : 0;
    },
    savePause: (name: string, until: number): void => {
      const seconds = Math.ceil((until - now()) / 1000) + 3600;
      deps.store.set(pauseKey(name), until, { fresh: seconds, keep: seconds });
    },
  };
}

export type Ledger = ReturnType<typeof createLedger>;

/**
 * One token bucket for all hosts together: the indexer's global request rate. `take()` returns ms to wait (0: go, and a
 * token is spent). `admit()` is a fair FIFO on top of it (`high` jobs go before the normal ones, urgent ones before both), so every request gets
 * its turn instead of racing the others against its own wait limit.
 */
export function createGate(
  perSec: number,
  burst = Math.max(2, Math.ceil(perSec * 2)),
  now = () => Date.now(),
) {
  let tokens = burst;
  let refilled = now();
  const waiting: { release: () => void; rank: number }[] = [];
  let timer: NodeJS.Timeout | undefined;
  const take = (): number => {
    const t = now();
    tokens = Math.min(burst, tokens + ((t - refilled) / 1000) * perSec);
    refilled = t;
    if (tokens >= 1) {
      tokens -= 1;
      return 0;
    }
    return Math.ceil(((1 - tokens) / perSec) * 1000);
  };
  const drain = (): void => {
    timer = undefined;
    while (waiting.length) {
      const wait = take();
      if (wait > 0) {
        timer = setTimeout(drain, wait);
        timer.unref();
        return;
      }
      waiting.shift()!.release();
    }
  };
  return {
    take,
    admit: (high = false): Promise<void> =>
      new Promise<void>((release) => {
        insertByRank(waiting, { release, rank: rankOf(high) });
        if (!timer) drain();
      }),
    waiting: (): number => waiting.length,
  };
}

export interface UpstreamOptions {
  /** `false` removes every rate limit (tests only). */
  polite?: boolean;
  /**
   * The indexer's view: daily budgets are enforced, requests are counted in the ledger, pauses are kept across restarts,
   * and every request passes one global rate. Without it (the serving thread: playback, a look-up in the UI) only the
   * per-host rates apply.
   */
  indexer?: { ledger: Ledger; globalPerSec: number };
  /**
   * The serving thread's view: the pauses the indexer persisted (a 429, a Cloudflare challenge) apply here too, so playback
   * and UI look-ups do not keep knocking on a host that asked to be left alone. `until` returns the end of a host's pause.
   */
  pauses?: { until: (name: string) => number };
  /** Daily caps that replace the budget table's (see `parseDailyCaps`). */
  dailyCaps?: DailyCaps;
}

/** `read` at most once per `ms`: the limiter asks on every request, the answer changes rarely. */
function cachedFor(ms: number, read: () => number): () => number {
  let at = 0;
  let value = 0;
  return () => {
    const t = Date.now();
    if (t - at >= ms) {
      at = t;
      value = read();
    }
    return value;
  };
}

export function createUpstreams({
  polite = true,
  indexer,
  pauses,
  dailyCaps,
}: UpstreamOptions = {}): Upstreams {
  const out = {} as Upstreams;
  const gate = indexer ? createGate(indexer.globalPerSec) : undefined;
  for (const name of UPSTREAM_NAMES) {
    if (!polite) {
      out[name] = createLimiter({ concurrency: 64, intervalMs: 0, maxWaitMs: 30_000 });
      continue;
    }
    const p = HOST_POLICY[name];
    out[name] = createLimiter({
      concurrency: p.concurrency,
      intervalMs: p.intervalMs,
      maxWaitMs: p.maxWaitMs,
      sustainedPerSec: p.perSec,
      burst: p.burst,
      ...(p.strikePauseMs ? { strikePauseMs: p.strikePauseMs } : {}),
      ...(pauses ? { pausedElsewhere: cachedFor(5000, () => pauses.until(name)) } : {}),
      ...(indexer
        ? {
            ...(dailyCapOf(name, dailyCaps) ? { dailyBudget: dailyCapOf(name, dailyCaps)! } : {}),
            usedToday: indexer.ledger.used(name),
            pausedUntil: indexer.ledger.pausedUntil(name),
            ...(p.exempt ? {} : { gate }),
            onStart: () => indexer.ledger.add(name),
            onPause: (until: number) => indexer.ledger.savePause(name, until),
          }
        : {}),
    });
  }
  return out;
}

/** Why a provider's host cannot be asked right now (paused after a 429 or challenge, or its daily budget is used up). */
export function hostBlock(
  upstreams: Upstreams,
  providerId: string,
): { message: string; reason: 'paused' | 'budget' } | undefined {
  for (const name of UPSTREAM_OF[providerId] ?? []) {
    const limiter = upstreams[name];
    if (limiter.pausedFor() > 0)
      return {
        message: `${name} is paused for ${Math.ceil(limiter.pausedFor() / 60_000)} more min (429 or challenge)`,
        reason: 'paused',
      };
    if (limiter.exhausted())
      return {
        message: `daily request budget of ${name} used up (${limiter.dailyBudget})`,
        reason: 'budget',
      };
  }
  return undefined;
}
