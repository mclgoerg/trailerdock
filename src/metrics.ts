import { monitorEventLoopDelay } from 'node:perf_hooks';
import { dayKey, hourKey } from './counters.js';
import { inTransaction, type Db } from './db/index.js';

/** Latency buckets grow by 25 % from 0.1 ms; a bucket is reported by its upper bound (a percentile never reads low). */
const BUCKET_BASE_MS = 0.1;
const BUCKET_GROWTH = 1.25;
const MAX_BUCKET = 60;
export const bucketOf = (ms: number): number =>
  ms <= BUCKET_BASE_MS
    ? 0
    : Math.min(MAX_BUCKET, Math.ceil(Math.log(ms / BUCKET_BASE_MS) / Math.log(BUCKET_GROWTH)));
export const bucketBound = (bucket: number): number => BUCKET_BASE_MS * BUCKET_GROWTH ** bucket;

/** More than this many meta lookups within `WARM_WINDOW_MS` is a warm run; it stays one for `WARM_HOLD_MS` after. */
const WARM_THRESHOLD = 25;
const WARM_WINDOW_MS = 30_000;
const WARM_HOLD_MS = 90_000;

interface HourDelta {
  metaN: number;
  non200: number;
  reqWarm: number;
  missWarm: number;
  reqInt: number;
  missInt: number;
  elP99Max: number;
  elMax: number;
  elWindows: number;
  lat: Map<number, number>;
  status: Map<number, number>;
}

interface DayDelta {
  hosts: Map<string, { requests: number; throttled: number; errors: number }>;
}

/** What `flush()` hands to the sink: additive counts, to be added to the stored rows. */
export interface MetricsBatch {
  hours: Map<string, HourDelta>;
  days: Map<string, DayDelta>;
}

export interface MetricsDeps {
  /** Receives every batch (a few rows); the sink decides which connection writes it. */
  sink: (batch: MetricsBatch) => void;
  now?: () => number;
  /** Event-loop sampling period; 0 turns it off (tests). */
  eventLoopEveryMs?: number;
  /** Says when a sampling window saw the event loop stall for 100 ms or more. */
  log?: (line: string) => void;
}

const emptyHour = (): HourDelta => ({
  metaN: 0,
  non200: 0,
  reqWarm: 0,
  missWarm: 0,
  reqInt: 0,
  missInt: 0,
  elP99Max: 0,
  elMax: 0,
  elWindows: 0,
  lat: new Map(),
  status: new Map(),
});

/**
 * Cheap in-memory counters for the performance baseline: meta route latency and status, interactive versus warm-run
 * miss rates, event-loop delay and upstream requests per host. Nothing here touches SQLite on the request path; a
 * timer hands the accumulated counts to `sink`.
 */
export function createMetrics(deps: MetricsDeps) {
  const now = deps.now ?? (() => Date.now());
  let hours = new Map<string, HourDelta>();
  let days = new Map<string, DayDelta>();
  const hourOf = (t: number): HourDelta => {
    const key = hourKey(t);
    let h = hours.get(key);
    if (!h) hours.set(key, (h = emptyHour()));
    return h;
  };

  // ---- warm-run window (classification only; changes no behaviour) -------------------------------------------------
  const arrivals: { t: number; miss: boolean; warm: boolean }[] = [];
  let warmUntil = 0;
  /** Counts one lookup as interactive or warm-run; when a warm run starts, the lookups that opened it move over. */
  function countLookup(t: number, miss: boolean): void {
    const entry = { t, miss, warm: false };
    arrivals.push(entry);
    while (arrivals.length && arrivals[0]!.t < t - WARM_WINDOW_MS) arrivals.shift();
    const wasOpen = t < warmUntil;
    if (arrivals.length > WARM_THRESHOLD) warmUntil = t + WARM_HOLD_MS;
    entry.warm = t < warmUntil;
    const h = hourOf(t);
    if (entry.warm) {
      h.reqWarm += 1;
      if (miss) h.missWarm += 1;
    } else {
      h.reqInt += 1;
      if (miss) h.missInt += 1;
    }
    if (entry.warm && !wasOpen) {
      for (const a of arrivals) {
        if (a.warm) continue;
        a.warm = true;
        const ah = hourOf(a.t); // an already flushed hour just gets a negative and a positive delta
        ah.reqInt -= 1;
        ah.reqWarm += 1;
        if (a.miss) {
          ah.missInt -= 1;
          ah.missWarm += 1;
        }
      }
    }
  }

  /** The slowest routes and timers of the current sampling window, named in a stall line (what ran when the loop stalled). */
  const busy = new Map<string, number>();
  const note = (label: string, ms: number): void => {
    if (ms < 20) return;
    if (busy.size >= 50 && !busy.has(label)) return;
    busy.set(label, Math.max(busy.get(label) ?? 0, ms));
  };

  let el: ReturnType<typeof monitorEventLoopDelay> | undefined;
  let timer: NodeJS.Timeout | undefined;
  let last = { p50: 0, p99: 0, max: 0, at: 0 };
  /** Folds the event-loop delay of the last window into the current hour. */
  function sampleEventLoop(): void {
    if (!el) return;
    const p99 = el.percentile(99) / 1e6;
    const max = el.max / 1e6;
    last = { p50: el.percentile(50) / 1e6, p99, max, at: now() };
    el.reset();
    if (max >= 100) {
      const slowest = [...busy]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 4)
        .map(([label, ms]) => `${label} ${Math.round(ms)} ms`);
      deps.log?.(
        `event loop stall: ${Math.round(max)} ms at most in the last window (p99 ${Math.round(p99)} ms)${
          slowest.length ? `; slowest in the window: ${slowest.join(', ')}` : ''
        }`,
      );
    }
    busy.clear();
    const h = hourOf(now());
    h.elP99Max = Math.max(h.elP99Max, p99);
    h.elMax = Math.max(h.elMax, max);
    h.elWindows += 1;
  }

  function flush(): void {
    if (!hours.size && !days.size) return;
    const batch = { hours, days };
    hours = new Map();
    days = new Map();
    try {
      deps.sink(batch);
    } catch {
      // a statistic must never fail the process
    }
  }

  return {
    /** One answered meta/stream lookup. `miss` is true when the answer needed live work (old path) or the index had nothing. */
    meta(input: { ms: number; status: number; miss: boolean }): void {
      const t = now();
      const h = hourOf(t);
      h.metaN += 1;
      if (input.status !== 200) {
        h.non200 += 1;
        h.status.set(input.status, (h.status.get(input.status) ?? 0) + 1);
      }
      const bucket = bucketOf(input.ms);
      h.lat.set(bucket, (h.lat.get(bucket) ?? 0) + 1);
      countLookup(t, input.miss);
    },
    /** One request that left for an upstream host (status absent: no connection). */
    upstream(event: { host: string; status?: number }): void {
      const key = dayKey(now());
      let d = days.get(key);
      if (!d) days.set(key, (d = { hosts: new Map() }));
      let row = d.hosts.get(event.host);
      if (!row) d.hosts.set(event.host, (row = { requests: 0, throttled: 0, errors: 0 }));
      row.requests += 1;
      if (event.status === undefined) row.errors += 1;
      else if (event.status === 429 || event.status === 403 || event.status === 503) row.throttled += 1;
    },
    /** A route or timer that took `ms` (a route's time includes its awaits): named in the next stall line. */
    note,
    /**
     * Wraps a timer callback: its synchronous part is measured, a long one is logged by name at once and named in the stall
     * line. An async callback is measured up to its first await, which is where the event loop is held.
     */
    timed<A extends unknown[]>(name: string, fn: (...args: A) => unknown): (...args: A) => void {
      return (...args: A): void => {
        const t0 = performance.now();
        try {
          const out = fn(...args);
          if (out instanceof Promise) out.catch(() => {});
        } finally {
          const ms = performance.now() - t0;
          note(`timer ${name}`, ms);
          if (ms >= 100) deps.log?.(`slow timer ${name}: ${Math.round(ms)} ms on the event loop`);
        }
      };
    },
    /** Inside a warm run right now (peek: counts nothing). */
    warmRun: (): boolean => now() < warmUntil,
    /** The last event-loop window (for the live view). */
    eventLoop: () => last,
    flush,
    sampleEventLoop,
    start(): void {
      const every = deps.eventLoopEveryMs ?? 10_000;
      if (every > 0) {
        el = monitorEventLoopDelay({ resolution: 10 });
        el.enable();
      }
      timer = setInterval(
        () => {
          sampleEventLoop();
          flush();
        },
        every > 0 ? every : 10_000,
      );
      timer.unref();
    },
    stop(): void {
      if (timer) clearInterval(timer);
      sampleEventLoop();
      flush();
      el?.disable();
      el = undefined;
    },
  };
}

export type Metrics = ReturnType<typeof createMetrics>;

/** Adds a batch to the stored rows (one transaction). */
export function persistMetrics(db: Db, batch: MetricsBatch): void {
  const hour = db.prepare(
    `INSERT INTO perf_hour (hour, meta_n, meta_non200, req_warm, miss_warm, req_int, miss_int, el_p99_max, el_max, el_windows)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (hour) DO UPDATE SET meta_n = meta_n + excluded.meta_n, meta_non200 = meta_non200 + excluded.meta_non200,
       req_warm = req_warm + excluded.req_warm, miss_warm = miss_warm + excluded.miss_warm,
       req_int = req_int + excluded.req_int, miss_int = miss_int + excluded.miss_int,
       el_p99_max = MAX(el_p99_max, excluded.el_p99_max), el_max = MAX(el_max, excluded.el_max),
       el_windows = el_windows + excluded.el_windows`,
  );
  const lat = db.prepare(
    'INSERT INTO perf_lat (hour, bucket, n) VALUES (?, ?, ?) ON CONFLICT (hour, bucket) DO UPDATE SET n = n + excluded.n',
  );
  const status = db.prepare(
    'INSERT INTO perf_status (hour, status, n) VALUES (?, ?, ?) ON CONFLICT (hour, status) DO UPDATE SET n = n + excluded.n',
  );
  const up = db.prepare(
    `INSERT INTO upstream_day (day, host, requests, throttled, errors) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (day, host) DO UPDATE SET requests = requests + excluded.requests,
       throttled = throttled + excluded.throttled, errors = errors + excluded.errors`,
  );
  inTransaction(db, () => {
    for (const [key, h] of batch.hours) {
      hour.run(
        key,
        h.metaN,
        h.non200,
        h.reqWarm,
        h.missWarm,
        h.reqInt,
        h.missInt,
        h.elP99Max,
        h.elMax,
        h.elWindows,
      );
      for (const [bucket, n] of h.lat) lat.run(key, bucket, n);
      for (const [code, n] of h.status) status.run(key, code, n);
    }
    for (const [key, d] of batch.days)
      for (const [host, r] of d.hosts) up.run(key, host, r.requests, r.throttled, r.errors);
  });
}

export function prunePerf(db: Db, now: number = Date.now()): void {
  const hourCut = hourKey(now - 60 * 86400_000);
  db.prepare('DELETE FROM perf_hour WHERE hour < ?').run(hourCut);
  db.prepare('DELETE FROM perf_lat WHERE hour < ?').run(hourCut);
  db.prepare('DELETE FROM perf_status WHERE hour < ?').run(hourCut);
  db.prepare('DELETE FROM upstream_day WHERE day < ?').run(dayKey(now - 90 * 86400_000));
}

export interface PerfSummary {
  /** First and last hour bucket (UTC) the numbers cover. */
  from: string;
  to: string;
  meta: {
    requests: number;
    non200: number;
    byStatus: Record<string, number>;
    p50Ms: number | null;
    p95Ms: number | null;
    p99Ms: number | null;
    maxBucketMs: number | null;
  };
  /** Lookups inside a warm run versus all others; a miss needed live work (or, in index mode, found nothing). */
  misses: {
    interactive: { requests: number; misses: number; rate: number | null };
    warmRun: { requests: number; misses: number; rate: number | null };
  };
  /** Worst 10 s window of the event-loop delay in the period (p99 and max, ms). */
  eventLoop: { p99Ms: number | null; maxMs: number | null; windows: number };
  hours: { hour: string; requests: number; non200: number; p99Ms: number | null; elP99Ms: number }[];
}

const percentileOf = (hist: Map<number, number>, q: number): number | null => {
  const total = [...hist.values()].reduce((a, b) => a + b, 0);
  if (!total) return null;
  const target = Math.max(1, Math.ceil(total * q));
  let seen = 0;
  for (const bucket of [...hist.keys()].sort((a, b) => a - b)) {
    seen += hist.get(bucket)!;
    if (seen >= target) return Math.round(bucketBound(bucket) * 100) / 100;
  }
  return null;
};

/** Reads the stored baseline for the last `hours` hours (the current one included). */
export function readPerf(db: Db, hours: number, now: number = Date.now()): PerfSummary {
  const from = hourKey(now - (hours - 1) * 3600_000);
  const rows = db.prepare('SELECT * FROM perf_hour WHERE hour >= ? ORDER BY hour').all(from) as Record<
    string,
    number | string
  >[];
  const lat = db.prepare('SELECT hour, bucket, n FROM perf_lat WHERE hour >= ?').all(from) as {
    hour: string;
    bucket: number;
    n: number;
  }[];
  const statuses = db
    .prepare('SELECT status, SUM(n) AS n FROM perf_status WHERE hour >= ? GROUP BY status')
    .all(from) as { status: number; n: number }[];
  const all = new Map<number, number>();
  const byHour = new Map<string, Map<number, number>>();
  for (const r of lat) {
    all.set(r.bucket, (all.get(r.bucket) ?? 0) + Number(r.n));
    const h = byHour.get(r.hour) ?? new Map<number, number>();
    h.set(r.bucket, Number(r.n));
    byHour.set(r.hour, h);
  }
  const num = (r: Record<string, number | string>, k: string) => Number(r[k] ?? 0);
  const sum = (k: string) => rows.reduce((n, r) => n + num(r, k), 0);
  const rate = (misses: number, requests: number) => (requests ? misses / requests : null);
  const reqInt = sum('req_int');
  const reqWarm = sum('req_warm');
  const missInt = sum('miss_int');
  const missWarm = sum('miss_warm');
  const windows = sum('el_windows');
  return {
    from,
    to: hourKey(now),
    meta: {
      requests: sum('meta_n'),
      non200: sum('meta_non200'),
      byStatus: Object.fromEntries(statuses.map((s) => [String(s.status), Number(s.n)])),
      p50Ms: percentileOf(all, 0.5),
      p95Ms: percentileOf(all, 0.95),
      p99Ms: percentileOf(all, 0.99),
      maxBucketMs: all.size ? Math.round(bucketBound(Math.max(...all.keys())) * 100) / 100 : null,
    },
    misses: {
      interactive: { requests: reqInt, misses: missInt, rate: rate(missInt, reqInt) },
      warmRun: { requests: reqWarm, misses: missWarm, rate: rate(missWarm, reqWarm) },
    },
    eventLoop: {
      p99Ms: windows ? Math.round(Math.max(...rows.map((r) => num(r, 'el_p99_max'))) * 10) / 10 : null,
      maxMs: windows ? Math.round(Math.max(...rows.map((r) => num(r, 'el_max'))) * 10) / 10 : null,
      windows,
    },
    hours: rows.map((r) => ({
      hour: String(r['hour']),
      requests: num(r, 'meta_n'),
      non200: num(r, 'meta_non200'),
      p99Ms: percentileOf(byHour.get(String(r['hour'])) ?? new Map(), 0.99),
      elP99Ms: Math.round(num(r, 'el_p99_max') * 10) / 10,
    })),
  };
}

export interface UpstreamDay {
  day: string;
  total: number;
  throttled: number;
  errors: number;
  hosts: { host: string; requests: number; throttled: number; errors: number }[];
}

/** Upstream requests per host for the last `days` UTC days, newest day first. */
export function readUpstream(db: Db, days: number, now: number = Date.now()): UpstreamDay[] {
  const since = dayKey(now - (days - 1) * 86400_000);
  const rows = db
    .prepare(
      'SELECT day, host, requests, throttled, errors FROM upstream_day WHERE day >= ? ORDER BY day DESC, requests DESC',
    )
    .all(since) as { day: string; host: string; requests: number; throttled: number; errors: number }[];
  const out = new Map<string, UpstreamDay>();
  for (const r of rows) {
    const d = out.get(r.day) ?? { day: r.day, total: 0, throttled: 0, errors: 0, hosts: [] };
    d.total += Number(r.requests);
    d.throttled += Number(r.throttled);
    d.errors += Number(r.errors);
    d.hosts.push({
      host: r.host,
      requests: Number(r.requests),
      throttled: Number(r.throttled),
      errors: Number(r.errors),
    });
    out.set(r.day, d);
  }
  return [...out.values()];
}
