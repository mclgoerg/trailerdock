import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCounters } from '../src/counters.js';
import { createStore } from '../src/cache/store.js';
import { openDb } from '../src/db/index.js';
import { clearBudgetRepeats } from '../src/indexer/budget-repeats.js';
import { asUrgent, createLimiter, RateLimitWaitError } from '../src/net/limiter.js';
import {
  createGate,
  createLedger,
  createUpstreams,
  HOST_POLICY,
  hostBlock,
  parseDailyCaps,
} from '../src/net/upstreams.js';

afterEach(() => vi.useRealTimers());

describe('the one-off removal of daily re-runs', () => {
  it('drops only catalogue titles with a degraded count and a final answer, once', () => {
    const db = openDb(':memory:');
    const store = createStore(db);
    const queue = db.prepare(
      'INSERT INTO bg_queue (profile_id, imdb_id, type, enqueued_at, priority, degraded) VALUES (?, ?, ?, 0, ?, ?)',
    );
    const answer = db.prepare(
      `INSERT INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, reason, trailers, built_at, fresh_until, provisional)
       VALUES ('p', ?, ?, '', '{}', 'none', '', 0, 0, 0, ?)`,
    );
    const rows: [string, number, number, number | null][] = [
      ['seed-final', 2, 1, 0],
      ['refresh-final', 3, 2, 0],
      ['backfill-final', 4, 7, 0],
      ['click-final', 0, 1, 0],
      ['stale-final', 1, 1, 0],
      ['seed-provisional', 2, 1, 1],
      ['seed-no-answer', 2, 1, null],
      ['seed-not-degraded', 2, 0, 0],
    ];
    for (const [id, priority, degraded, provisional] of rows) {
      queue.run('p', id, 'movie', priority, degraded);
      if (provisional !== null) answer.run(id, 'movie', provisional);
    }
    // an answer for the other media type or profile is not this row's answer
    queue.run('p', 'other-type', 'movie', 2, 1);
    answer.run('other-type', 'series', 0);
    queue.run('q', 'seed-final', 'movie', 2, 1);

    expect(clearBudgetRepeats({ db, store })).toBe(3);
    expect(
      db
        .prepare('SELECT profile_id, imdb_id FROM bg_queue ORDER BY profile_id, imdb_id')
        .all()
        .map((r) => `${r.profile_id}:${r.imdb_id}`),
    ).toEqual([
      'p:click-final',
      'p:other-type',
      'p:seed-no-answer',
      'p:seed-not-degraded',
      'p:seed-provisional',
      'p:stale-final',
      'q:seed-final',
    ]);
    queue.run('p', 'seed-final', 'movie', 2, 1);
    expect(clearBudgetRepeats({ db, store })).toBe(0);
  });
});

describe("Apple's CDN has its own budget row", () => {
  const ledger = () => {
    const db = openDb(':memory:');
    return createLedger({ db, counters: createCounters(db), store: createStore(db) });
  };

  it('pages and playlists are limited, paused and counted apart', async () => {
    expect(HOST_POLICY.apple.perSec).toBe(2);
    expect(HOST_POLICY['apple-cdn'].perSec).toBe(4);
    expect(parseDailyCaps('apple-cdn=10')).toEqual({ 'apple-cdn': 10 });
    const book = ledger();
    const upstreams = createUpstreams({ indexer: { ledger: book, globalPerSec: 100 } });
    await upstreams['apple-cdn'](async () => 1);
    expect(book.used('apple-cdn')).toBe(1);
    expect(book.used('apple')).toBe(0);

    upstreams['apple-cdn'].strike(60_000, 60_000);
    expect(upstreams.apple.pausedFor()).toBe(0);
    await expect(upstreams.apple(async () => 'page')).resolves.toBe('page');
    // the Apple TV provider needs both
    expect(hostBlock(upstreams, 'apple-tv')).toMatchObject({ reason: 'paused' });
    expect(hostBlock(upstreams, 'apple-tv')!.message).toContain('apple-cdn');

    const other = createUpstreams({ indexer: { ledger: ledger(), globalPerSec: 100 } });
    other.apple.strike(60_000, 60_000);
    expect(other['apple-cdn'].pausedFor()).toBe(0);
    expect(hostBlock(other, 'apple-tv')).toMatchObject({ reason: 'paused' });
  });
});

describe('queue waits with eight titles in parallel', () => {
  /** Requests a title has queued at one host at once: a language or storefront each. */
  const burst = async (name: 'plex' | 'mubi' | 'apple' | 'apple-cdn' | 'addon', requests: number) => {
    vi.useFakeTimers();
    const limiter = createUpstreams()[name];
    const results = Promise.allSettled(
      Array.from({ length: requests }, () => limiter(() => Promise.resolve('ok'))),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    return (await results).filter((r) => r.status === 'rejected').length;
  };

  it.each([
    ['plex', 16],
    ['mubi', 16],
    ['apple', 16],
    ['apple-cdn', 48],
    ['addon', 24],
  ] as const)('%s takes %i queued requests without refusing one', async (name, requests) => {
    expect(await burst(name, requests)).toBe(0);
  });

  it('still refuses a request that would wait longer than the host allows', async () => {
    expect(await burst('plex', 60)).toBeGreaterThan(0);
  });
});

describe('a title a person asked for goes first', () => {
  it('in the host queue, ahead of background work and of its second stages', async () => {
    vi.useFakeTimers();
    const limiter = createLimiter({ concurrency: 1, intervalMs: 100, maxWaitMs: 60_000 });
    const order: string[] = [];
    const run = (name: string) => async (): Promise<void> => void order.push(name);
    const all = [limiter(run('first'))];
    all.push(limiter(run('background')), limiter.priority(run('second stage')));
    all.push(asUrgent(() => limiter(run('click 1'))));
    all.push(
      asUrgent(async () => {
        await Promise.resolve();
        await limiter(run('click 2, after an await'));
      }),
    );
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all(all);
    expect(order).toEqual(['first', 'click 1', 'click 2, after an await', 'second stage', 'background']);
  });

  it('in the global gate', async () => {
    vi.useFakeTimers();
    const gate = createGate(10, 1);
    const order: string[] = [];
    const admit = (name: string) => gate.admit().then(() => void order.push(name));
    const all = [admit('first'), admit('background 1'), admit('background 2')];
    all.push(asUrgent(() => admit('click')));
    await vi.advanceTimersByTimeAsync(1000);
    await Promise.all(all);
    expect(order).toEqual(['first', 'click', 'background 1', 'background 2']);
  });

  it('an urgent request is still refused by a pause', async () => {
    const limiter = createLimiter();
    limiter.pause(60_000);
    await expect(asUrgent(() => limiter(async () => 1))).rejects.toThrow(RateLimitWaitError);
  });
});
