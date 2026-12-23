import { describe, expect, it } from 'vitest';
import { createStore } from '../src/cache/store.js';
import { openDb } from '../src/db/index.js';
import { addonStats, RANGE_MS } from '../src/history/stats.js';
import { createIdMap } from '../src/ids/idmap.js';
import { answerCounts } from '../src/index-counts.js';
import { createHttp } from '../src/net/http.js';
import { createSlicedCache } from '../src/sliced.js';
import { fakeFetch } from './helpers/fake-fetch.js';

type TestDb = ReturnType<typeof openDb>;
const plan = (db: TestDb, sql: string) =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join(' | ');

describe('first-load reads', () => {
  it('counts answers by result from the covering index', () => {
    const db = openDb(':memory:');
    const put = db.prepare(
      "INSERT INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, trailers, built_at, fresh_until, provisional, optional_skipped) VALUES (?, ?, 'movie', 'f', '{}', ?, ?, 1, 2, ?, ?)",
    );
    put.run('p', 'tt1', 'preferred', 2, 0, 0);
    put.run('p', 'tt2', 'preferred', 1, 1, 0);
    put.run('p', 'tt3', 'none', 0, 0, 1);
    put.run('p', 'tt4', 'some-future-class', 1, 0, 0);
    put.run('q', 'tt1', 'fallback', 1, 0, 0);
    const counts = answerCounts(db, 'p');
    expect(counts['preferred']).toEqual({ n: 2, withTrailers: 2, provisional: 1, optionalSkipped: 0 });
    expect(counts['none']).toEqual({ n: 1, withTrailers: 0, provisional: 0, optionalSkipped: 1 });
    expect(counts['some-future-class']?.n).toBe(1);
    expect(counts['fallback']).toBeUndefined();
    expect(
      plan(
        db,
        "SELECT result, COUNT(*), SUM(trailers > 0) FROM idx_answers WHERE profile_id = 'p' GROUP BY result",
      ),
    ).toContain('COVERING INDEX idx_answers_counts');
  });

  it('reads history aggregates through the covering index', () => {
    const db = openDb(':memory:');
    expect(
      plan(
        db,
        'SELECT profile_id, COUNT(*) FROM requests INDEXED BY requests_stats WHERE ts >= 1 AND queued = 0 GROUP BY profile_id',
      ),
    ).toContain('COVERING INDEX requests_stats');
    expect(
      plan(
        db,
        "SELECT profile_id, imdb_id, type FROM idx_answers WHERE result = 'preferred' AND built_at >= 1",
      ),
    ).toContain('idx_answers_built');
  });

  it('addonStats gives what the SQL it replaced gave, and yields between rows', async () => {
    const db = openDb(':memory:');
    const NOW = 1_800_000_000_000;
    const run = (id: string, ts: number, providers: unknown[]) =>
      db
        .prepare(
          "INSERT INTO requests (id, ts, profile_id, imdb_id, type, result, settings, providers, output, log) VALUES (?, ?, 'p', 'tt1', 'movie', 'none', '{}', ?, '{}', '')",
        )
        .run(id, ts, JSON.stringify(providers));
    const addon = (host: string, direct: number, youtube: number, durationMs: number, status = 'ok') => ({
      host,
      direct,
      youtube,
      durationMs,
      status,
    });
    const stremio = (addons: unknown[], cached = false) => ({
      providerId: 'stremio-addon',
      status: 'ok',
      durationMs: 1,
      count: 0,
      notes: [],
      cached,
      addons,
    });
    run('r1', NOW - 1000, [
      stremio([addon('a.example', 3, 0, 400), addon('b.example', 0, 2, 1200)]),
      { providerId: 'apple-tv' },
    ]);
    run('r2', NOW - 2000, [
      stremio([addon('a.example', 1, 0, 600), addon('b.example', 0, 0, 2800, 'timeout')]),
    ]);
    run('r3', NOW - 3000, [stremio([addon('a.example', 9, 0, 1)], true)]);
    run('r4', NOW - RANGE_MS['7d'] - 1000, [stremio([addon('a.example', 9, 0, 1)])]);
    run('r5', NOW - 4000, []);
    // the query this replaced
    const old = db
      .prepare(
        `SELECT json_extract(a.value, '$.host') AS host, COUNT(*) AS runs, SUM(json_extract(a.value, '$.direct')) AS direct,
                SUM(json_extract(a.value, '$.youtube')) AS youtube, AVG(json_extract(a.value, '$.durationMs')) AS avgMs,
                SUM(json_extract(a.value, '$.status') != 'ok') AS failed
           FROM requests r, json_each(r.providers) p, json_each(p.value, '$.addons') a
          WHERE r.ts >= ? AND json_extract(p.value, '$.providerId') = 'stremio-addon'
            AND COALESCE(json_extract(p.value, '$.cached'), 0) = 0
          GROUP BY host ORDER BY host`,
      )
      .all(NOW - RANGE_MS['7d']) as {
      host: string;
      runs: number;
      direct: number;
      youtube: number;
      avgMs: number;
      failed: number;
    }[];
    let yields = 0;
    const now = await addonStats(db, NOW, async () => void (yields += 1));
    expect(now).toEqual(
      old.map((r) => ({
        host: r.host,
        runs: Number(r.runs),
        direct: Number(r.direct),
        youtube: Number(r.youtube),
        avgMs: Math.round(Number(r.avgMs)),
        failed: Number(r.failed ?? 0),
      })),
    );
    expect(now).toHaveLength(2);
    expect(yields).toBe(4); // r1, r2, r3 and r5 are in range
  });

  it('idMap.size() trusts the stored count after a one-row probe, and counts without it', () => {
    const db = openDb(':memory:');
    const store = createStore(db);
    const http = createHttp(fakeFetch([]).fetch);
    db.prepare("INSERT INTO idmap (imdb_id, type) VALUES ('tt1', 'movie'), ('tt2', 'movie')").run();
    expect(createIdMap(db, store, http).size()).toBe(2);
    store.set('idmap:meta', { rows: 7 }, { fresh: 1e9, keep: 1e9 });
    expect(createIdMap(db, store, http).size()).toBe(7);
    db.exec('DELETE FROM idmap');
    expect(createIdMap(db, store, http).size()).toBe(0);
  });
});

describe('sliced cache', () => {
  const make = (t: { now: number }, runs: { n: number }, over: { maxStaleMs?: number } = {}) =>
    createSlicedCache({
      ttlMs: 100,
      now: () => t.now,
      ...over,
      compute: async () => {
        runs.n += 1;
        return runs.n;
      },
    });

  it('shares one computation and serves a fresh value from memory', async () => {
    const t = { now: 0 };
    const runs = { n: 0 };
    const cache = make(t, runs);
    expect(await Promise.all([cache.get(), cache.get()])).toEqual([1, 1]);
    t.now = 50;
    expect(await cache.get()).toBe(1);
    expect(runs.n).toBe(1);
  });

  it('serves a slightly stale value while it refreshes, but waits for the refresh once it is older than twice the TTL', async () => {
    const t = { now: 0 };
    const runs = { n: 0 };
    const cache = make(t, runs);
    await cache.get();
    t.now = 150; // stale, younger than 2 x TTL: the old value at once, a refresh behind it
    expect(await cache.get()).toBe(1);
    await new Promise((r) => setImmediate(r));
    expect(await cache.get()).toBe(2);
    t.now = 150 + 250; // a quiet night: the caller gets the new numbers
    expect(await cache.get()).toBe(3);
    expect(runs.n).toBe(3);
  });

  it('does not cache a failure and gives the event loop a turn between slices', async () => {
    let fail = true;
    const cache = createSlicedCache({
      ttlMs: 1000,
      sliceMs: 0,
      compute: async (yieldIfDue) => {
        if (fail) throw new Error('cold');
        await yieldIfDue();
        await yieldIfDue();
        return 'ok';
      },
    });
    await expect(cache.get()).rejects.toThrow('cold');
    fail = false;
    let turns = 0;
    // Queued before the computation starts, so it runs at the first yield, however short that is.
    setImmediate(() => (turns += 1));
    expect(await cache.get()).toBe('ok');
    expect(turns).toBe(1);
  });
});
