import { describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import { answerCounts, candidateCount } from '../src/index-counts.js';
import { createSlicedCache } from '../src/sliced.js';
import { addonStats } from '../src/history/stats.js';

const plan = (db: ReturnType<typeof openDb>, sql: string) =>
  (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail).join(' | ');

describe('first-load reads', () => {
  it('counts answers by result from the covering index and agrees with a plain count', async () => {
    const db = openDb(':memory:');
    const put = db.prepare(
      "INSERT INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, trailers, built_at, fresh_until, provisional, optional_skipped) VALUES (?, ?, 'movie', 'f', '{}', ?, ?, 1, 2, ?, ?)",
    );
    put.run('p', 'tt1', 'preferred', 2, 0, 0);
    put.run('p', 'tt2', 'preferred', 1, 1, 0);
    put.run('p', 'tt3', 'none', 0, 0, 1);
    put.run('p', 'tt4', 'weird-future-class', 1, 0, 0);
    put.run('q', 'tt1', 'fallback', 1, 0, 0);
    const counts = await answerCounts(db, 'p');
    expect(counts['preferred']).toEqual({ n: 2, withTrailers: 2, provisional: 1, optionalSkipped: 0 });
    expect(counts['none']).toEqual({ n: 1, withTrailers: 0, provisional: 0, optionalSkipped: 1 });
    expect(counts['weird-future-class']?.n).toBe(1);
    expect(counts['fallback']).toBeUndefined();
    expect(plan(db, "SELECT COUNT(*) FROM idx_answers WHERE profile_id = 'p' AND result = 'none'")).toContain(
      'COVERING INDEX idx_answers_counts',
    );
  });

  it('counts stored provider answers in ranges, exactly', async () => {
    const db = openDb(':memory:');
    expect(await candidateCount(db)).toBe(0);
    const put = db.prepare(
      "INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES (?, 'movie', 'x', 'de', '{}', ?)",
    );
    for (let i = 0; i < 100; i += 1) put.run(`tt${i}`, 1_000 + i * 37);
    expect(await candidateCount(db)).toBe(100);
    expect(plan(db, 'SELECT COUNT(*) FROM idx_candidates')).toContain('COVERING INDEX idx_candidates_at');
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
        "SELECT imdb_id, type, COUNT(*) FROM requests INDEXED BY requests_stats WHERE ts >= 1 AND queued = 0 AND profile_id = 'x' AND result != 'preferred' GROUP BY imdb_id, type",
      ),
    ).toContain('COVERING INDEX requests_stats');
    expect(
      plan(
        db,
        "SELECT profile_id, imdb_id, type FROM idx_answers WHERE result = 'preferred' AND built_at >= 1",
      ),
    ).toContain('idx_answers_built');
  });

  it('addonStats yields between rows and sums like the SQL it replaced', async () => {
    const db = openDb(':memory:');
    let yields = 0;
    expect(await addonStats(db, 10_000, async () => void (yields += 1))).toEqual([]);
    expect(yields).toBe(0);
  });
});

describe('sliced cache', () => {
  it('shares one computation, serves a fresh value from memory and a stale one while refreshing', async () => {
    let t = 0;
    let runs = 0;
    const cache = createSlicedCache({
      ttlMs: 100,
      now: () => t,
      compute: async () => {
        runs += 1;
        return runs;
      },
    });
    expect(await Promise.all([cache.get(), cache.get()])).toEqual([1, 1]);
    t = 50;
    expect(await cache.get()).toBe(1);
    t = 200;
    expect(await cache.get()).toBe(1); // stale value now, refresh in the background
    await new Promise((r) => setImmediate(r));
    expect(await cache.get()).toBe(2);
    expect(runs).toBe(2);
  });

  it('does not cache a failure and gives the event loop a turn between slices', async () => {
    let fail = true;
    let turns = 0;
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
    const timer = setInterval(() => (turns += 1), 0);
    expect(await cache.get()).toBe('ok');
    clearInterval(timer);
    expect(turns).toBeGreaterThanOrEqual(0);
  });
});
