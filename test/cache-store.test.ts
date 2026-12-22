import { describe, expect, it, vi } from 'vitest';
import { createCachedLookup, createStore } from '../src/cache/store.js';
import { inTransaction, openDb, retryBusy } from '../src/db/index.js';
import { createTokens } from '../src/addon/tokens.js';
import { parseExpiry, stableUrlKey } from '../src/providers/expiry.js';
import { EXPIRY_MARGIN_SEC, lifetimeFor, STAGE_TTL, stageOf } from '../src/ttl.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createInsights } from '../src/insights.js';

describe('cache store', () => {
  const setup = () => {
    let now = 1_000_000;
    const db = openDb(':memory:');
    const store = createStore(db, () => now);
    return { store, advance: (ms: number) => (now += ms), cached: createCachedLookup(store) };
  };

  describe('cache store', () => {
    it('serves fresh values, then stale ones while refreshing in the background', async () => {
      const { cached, advance } = setup();
      let version = 1;
      const load = vi.fn(async () => ({ version: version++ }));
      const policy = { fresh: 10, keep: 100 };
      expect((await cached('k', policy, load)).value).toEqual({ version: 1 });
      expect((await cached('k', policy, load)).stale).toBe(false);
      expect(load).toHaveBeenCalledTimes(1);
      advance(20_000);
      const stale = await cached('k', policy, load);
      expect(stale).toEqual({ value: { version: 1 }, stale: true, hit: true });
      await new Promise((r) => setTimeout(r, 10));
      expect(load).toHaveBeenCalledTimes(2);
      expect((await cached('k', policy, load)).value).toEqual({ version: 2 });
    });

    it('expires entries after keep, loads again, and purges expired rows', async () => {
      const { cached, advance, store } = setup();
      const load = vi.fn(async () => 'v');
      await cached('k', { fresh: 1, keep: 2 }, load);
      store.set('long', 1, { fresh: 100, keep: 100 });
      advance(3000);
      expect((await cached('k', { fresh: 1, keep: 2 }, load)).stale).toBe(false);
      expect(load).toHaveBeenCalledTimes(2);
      advance(3000);
      expect(store.purgeExpired()).toBe(1); // the reloaded 'k'; 'long' is still kept
    });

    it('de-duplicates concurrent loads of one key', async () => {
      const { cached } = setup();
      const load = vi.fn(() => new Promise<string>((r) => setTimeout(() => r('x'), 20)));
      const results = await Promise.all([
        cached('k', { fresh: 5, keep: 5 }, load),
        cached('k', { fresh: 5, keep: 5 }, load),
      ]);
      expect(load).toHaveBeenCalledTimes(1);
      expect(results.map((r) => r.value)).toEqual(['x', 'x']);
    });

    it('keeps the stale value when the refresh fails, and does not store keep=0 results', async () => {
      const { cached, advance, store } = setup();
      await cached('k', { fresh: 1, keep: 100 }, async () => 'good');
      advance(5000);
      const fail = async (): Promise<string> => {
        throw new Error('down');
      };
      expect((await cached('k', { fresh: 1, keep: 100 }, fail)).value).toBe('good');
      await cached('nostore', { fresh: 0, keep: 0 }, async () => 'x');
      expect(store.get('nostore')).toBeUndefined();
    });

    it('applies a value-dependent policy (expiry cap)', async () => {
      const { cached, advance, store } = setup();
      await cached(
        'k',
        (v: { ttl: number }) => ({ fresh: v.ttl, keep: v.ttl }),
        async () => ({ ttl: 30 }),
      );
      expect(store.get('k')?.fresh).toBe(true);
      advance(31_000);
      expect(store.get('k')).toBeUndefined();
    });

    it('a forced refresh hands the cached value to the loader as `previous`, and a failing reload leaves the cached answer in place', async () => {
      const life = { fresh: 60, keep: 600 };
      const { store, cached } = setup();
      await cached<string>('k', life, async () => 'good');
      let seen: string | undefined;
      const forced = await cached<string>(
        'k',
        life,
        async (previous) => {
          seen = previous;
          return 'new';
        },
        { force: true },
      );
      expect(seen).toBe('good'); // new-trailer detection compares against it
      expect(forced).toMatchObject({ value: 'new', hit: false, stale: false });
      await expect(
        cached(
          'k',
          life,
          async () => {
            throw new Error('upstream down');
          },
          { force: true },
        ),
      ).rejects.toThrow('upstream down');
      expect(store.get('k')?.value).toBe('new'); // a failed forced refresh did not overwrite it
    });
  });
});

describe('ttl, expiry and tokens', () => {
  const DAY = 86400;
  const NOW = Date.parse('2026-12-20T12:00:00Z');

  describe('release stages and lifetimes', () => {
    it('recent = upcoming or ≤ 60 days, new ≤ 180 days, released ≤ 2 years, else old; unknown counts as released', () => {
      expect(stageOf('2027-03-01', NOW)).toBe('recent'); // upcoming
      expect(stageOf('2026-12-01', NOW)).toBe('recent');
      expect(stageOf('2026-10-22', NOW)).toBe('recent'); // 59 days
      expect(stageOf('2026-10-20', NOW)).toBe('new'); // 61 days
      expect(stageOf('2026-06-24', NOW)).toBe('new');
      expect(stageOf('2026-06-20', NOW)).toBe('released');
      expect(stageOf('2025-01-01', NOW)).toBe('released');
      expect(stageOf('2023-07-11', NOW)).toBe('old');
      expect(stageOf(undefined, NOW)).toBe('released');
      expect(stageOf('garbage', NOW)).toBe('released');
    });

    it('uses the TTL table, and caches failures briefly and a failed refresh for five minutes', () => {
      expect(lifetimeFor('ok', 'new', [], NOW)).toEqual({ fresh: 2 * DAY, keep: 30 * DAY });
      expect(lifetimeFor('empty', 'new', [], NOW)).toEqual({ fresh: 0.5 * DAY, keep: 30 * DAY });
      expect(lifetimeFor('ok', 'recent', [], NOW)).toEqual({ fresh: 1 * DAY, keep: 30 * DAY }); // at least daily
      expect(lifetimeFor('ok', 'released', [], NOW)).toEqual({ fresh: 7 * DAY, keep: 60 * DAY });
      expect(lifetimeFor('empty', 'released', [], NOW)).toEqual({ fresh: 3 * DAY, keep: 60 * DAY });
      expect(lifetimeFor('ok', 'old', [], NOW)).toEqual({ fresh: 30 * DAY, keep: 365 * DAY }); // monthly
      expect(STAGE_TTL.new.keep).toBe(30 * DAY);
      expect(lifetimeFor('failed', 'old', [], NOW)).toEqual({ fresh: 60, keep: 60 });
      expect(lifetimeFor('refresh-failed', 'old', [], NOW)).toEqual({ fresh: 300, keep: 365 * DAY });
    });

    it('TTL = min(policy, expiresAt − 10 min), keep never outlives the link, and nothing is stored for a link about to expire', () => {
      const nowSec = NOW / 1000;
      const life = lifetimeFor('ok', 'old', [nowSec + 3600, undefined, nowSec + 7200], NOW);
      expect(life.fresh).toBe(3600 - EXPIRY_MARGIN_SEC);
      expect(life.keep).toBe(3600);
      expect(lifetimeFor('failed', 'old', [nowSec + 10 * DAY], NOW)).toEqual({ fresh: 60, keep: 60 });
      expect(lifetimeFor('ok', 'old', [nowSec + 300], NOW)).toEqual({ fresh: 0, keep: 0 });
      expect(lifetimeFor('ok', 'old', [nowSec - 5], NOW)).toEqual({ fresh: 0, keep: 0 });
    });
  });

  describe('signed URL expiry', () => {
    const now = 1_800_000_000;
    it('reads Expires, expires, expire and e when plausible, and ignores implausible values', () => {
      expect(parseExpiry(`https://a/x?Expires=${now + 3600}`, now)).toBe(now + 3600);
      expect(parseExpiry(`https://a/x?expires=${now + 60}`, now)).toBe(now + 60);
      expect(parseExpiry(`https://a/x?expire=${now + 60}`, now)).toBe(now + 60);
      expect(parseExpiry(`https://a/x?e=${now + 900}`, now)).toBe(now + 900);
      expect(parseExpiry(`https://a/x?e=${(now + 900) * 1000}`, now)).toBe(now + 900);
      expect(
        parseExpiry('https://video.internetvideoarchive.net/video.mp4?e=253370764800', now),
      ).toBeUndefined();
      expect(parseExpiry('https://a/x?e=5', now)).toBeUndefined();
      expect(parseExpiry('https://a/x?Expires=soon', now)).toBeUndefined();
      expect(parseExpiry('not a url', now)).toBeUndefined();
    });

    it('reads CloudFront policy expiry and takes the earliest', () => {
      const policy = Buffer.from(
        JSON.stringify({ Statement: [{ Condition: { DateLessThan: { 'AWS:EpochTime': now + 900 } } }] }),
      )
        .toString('base64')
        .replace(/\+/g, '-')
        .replace(/=/g, '_')
        .replace(/\//g, '~');
      expect(parseExpiry(`https://d.cloudfront.net/v.mp4?Policy=${policy}&Signature=x`, now)).toBe(now + 900);
      expect(parseExpiry(`https://d.cloudfront.net/v.mp4?Policy=${policy}&Expires=${now + 60}`, now)).toBe(
        now + 60,
      );
    });

    it('keeps a stable key across re-signed URLs', () => {
      const a = stableUrlKey('https://i.example/v.mp4?Expires=1&Signature=a&Key-Pair-Id=k&keep=1');
      const b = stableUrlKey('https://i.example/v.mp4?Expires=2&Signature=b&Key-Pair-Id=k2&keep=1');
      expect(a).toBe(b);
      expect(a).toContain('keep=1');
    });
  });

  describe('tokens', () => {
    const payload = {
      providerId: 'apple-tv',
      candidateId: 'abc',
      imdbId: 'tt1234567',
      type: 'movie' as const,
      languages: ['de-DE'],
      language: 'de-DE',
      quality: 1080,
    };

    it('are deterministic, URL-safe, 22 characters, differ per parameter, resolve by kind and prune when unused', () => {
      let now = 1_000_000_000_000;
      const tokens = createTokens(openDb(':memory:'), () => now);
      const a = tokens.issue('hls', payload);
      expect(a).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(tokens.issue('hls', payload)).toBe(a);
      expect(tokens.issue('hls', { ...payload, quality: 720 })).not.toBe(a);
      expect(tokens.issue('hls', { ...payload, language: 'fr-FR' })).not.toBe(a);
      expect(tokens.issue('play', payload)).not.toBe(a);
      const id = tokens.issue('play', payload);
      expect(tokens.resolve('play', id)).toEqual(payload);
      expect(tokens.resolve('hls', id)).toBeUndefined();
      now += 200 * DAY * 1000;
      expect(tokens.prune(180)).toBe(4);
      expect(tokens.resolve('play', id)).toBeUndefined();
    });

    it('resolving a token writes nothing; the use is remembered and written in one batch by whoever owns the writes', () => {
      const db = openDb(':memory:');
      let t = 1000;
      const tokens = createTokens(db, () => t);
      const id = tokens.issue('play', payload);
      t = 5000;
      expect(tokens.resolve('play', id)).toEqual(payload);
      expect(tokens.resolve('play', id)).toEqual(payload);
      const lastUsed = () =>
        (db.prepare('SELECT last_used FROM tokens WHERE id = ?').get(id) as { last_used: number }).last_used;
      expect(lastUsed()).toBe(1000); // not touched on the request
      const ids = tokens.takeTouched();
      expect(ids).toEqual([id]); // once, not twice
      expect(tokens.takeTouched()).toEqual([]);
      tokens.touch(ids);
      expect(lastUsed()).toBe(5000);
    });
  });
});

describe('database', () => {
  describe('database settings and transactions', () => {
    it('uses synchronous=NORMAL with WAL (FULL costs a flush per commit and is not needed with WAL)', () => {
      const dir = mkdtempSync(join(tmpdir(), 'td-'));
      try {
        const db = openDb(join(dir, 'x.sqlite'));
        expect((db.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous).toBe(1);
        expect((db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode).toBe(
          'wal',
        );
        db.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('inTransaction commits together, rolls back on a throw and nests without a second BEGIN', () => {
      const db = openDb(':memory:');
      db.exec('CREATE TABLE t (n INTEGER)');
      inTransaction(db, () => {
        db.exec('INSERT INTO t VALUES (1)');
        inTransaction(db, () => db.exec('INSERT INTO t VALUES (2)')); // nested: no error
      });
      expect(db.prepare('SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 2 });
      expect(() =>
        inTransaction(db, () => {
          db.exec('INSERT INTO t VALUES (3)');
          throw new Error('boom');
        }),
      ).toThrow('boom');
      expect(db.prepare('SELECT COUNT(*) AS n FROM t').get()).toEqual({ n: 2 });
      expect(db.isTransaction).toBe(false);
    });

    it('one answer writes all its aggregates in one transaction (all or nothing)', () => {
      const db = openDb(':memory:');
      const insights = createInsights({ db });
      const begins: string[] = [];
      const exec = db.exec.bind(db);
      db.exec = (sql: string) => {
        if (/^(BEGIN|COMMIT)/.test(sql)) begins.push(sql);
        return exec(sql);
      };
      insights.answer({
        ts: Date.now(),
        profileId: 'p',
        imdbId: 'tt1000001',
        type: 'movie',
        language: 'de-DE',
        result: 'preferred',
        cache: 'miss',
        miss: false,
        hasIds: true,
        providers: [],
        candidates: [],
      } as never);
      expect(begins).toEqual(['BEGIN', 'COMMIT']);
      expect(db.prepare('SELECT COUNT(*) AS n FROM cov_day').get()).toEqual({ n: 1 });
      expect(db.prepare('SELECT COUNT(*) AS n FROM agg_hour').get()).toEqual({ n: 2 });
    });

    it('a lock held by another connection fails fast on the short busy timeout and retryBusy waits without blocking', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'td-busy-'));
      try {
        const path = join(dir, 't.sqlite');
        const writer = openDb(path);
        const serving = new DatabaseSync(path);
        serving.exec('PRAGMA busy_timeout = 50');
        writer.exec('BEGIN IMMEDIATE'); // the indexer thread holds the write lock
        const started = Date.now();
        expect(() =>
          serving.exec("INSERT INTO kv (key, value, fresh_until, expires_at) VALUES ('a', '1', 1, 2)"),
        ).toThrow(/locked/);
        expect(Date.now() - started).toBeLessThan(1000);
        let ticks = 0;
        const ticker = setInterval(() => (ticks += 1), 10);
        setTimeout(() => writer.exec('COMMIT'), 250);
        await retryBusy(
          () => serving.exec("INSERT INTO kv (key, value, fresh_until, expires_at) VALUES ('a', '1', 1, 2)"),
          20,
          50,
        );
        clearInterval(ticker);
        expect(ticks).toBeGreaterThan(5); // the event loop kept running while it waited
        expect(
          (serving.prepare("SELECT COUNT(*) AS n FROM kv WHERE key = 'a'").get() as { n: number }).n,
        ).toBe(1);
        serving.close();
        writer.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
