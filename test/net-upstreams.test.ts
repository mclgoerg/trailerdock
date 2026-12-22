import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHttp, hostAllowed, HttpError } from '../src/net/http.js';
import { createLimiter, RateLimitWaitError } from '../src/net/limiter.js';
import { fakeFetch } from './helpers/fake-fetch.js';
import { buildAnswer, type IndexedRun } from '../src/answer.js';
import { createTokens } from '../src/addon/tokens.js';
import { createCounters } from '../src/counters.js';
import { createStore } from '../src/cache/store.js';
import { loadEnv } from '../src/config/env.js';
import { openDb } from '../src/db/index.js';
import {
  createGate,
  createLedger,
  createUpstreams,
  dailyCapOf,
  HOST_POLICY,
  hostBlock,
  type Ledger,
  parseDailyCaps,
} from '../src/net/upstreams.js';
import type { Candidate } from '../src/providers/types.js';
import { settingsSchema } from '../src/settings/schema.js';

describe('http client', () => {
  describe('http host policy', () => {
    it('matches exact and wildcard hosts', () => {
      expect(hostAllowed('tv.apple.com', ['tv.apple.com'])).toBe(true);
      expect(hostAllowed('vod-ap-aoc.tv.apple.com', ['*.apple.com'])).toBe(true);
      expect(hostAllowed('apple.com', ['*.apple.com'])).toBe(false);
      expect(hostAllowed('evilapple.com', ['*.apple.com'])).toBe(false);
    });

    it('blocks non-https, credentials and foreign hosts, including after redirects', async () => {
      const fake = fakeFetch([
        [
          /a\.example/,
          () => new Response(null, { status: 302, headers: { location: 'https://b.example/' } }),
        ],
      ]);
      const http = createHttp(fake.fetch);
      await expect(http.get('http://a.example/')).rejects.toMatchObject({ kind: 'blocked' });
      await expect(http.get('https://u:p@a.example/')).rejects.toMatchObject({ kind: 'blocked' });
      await expect(http.get('https://a.example/', { allowHosts: ['a.example'] })).rejects.toMatchObject({
        kind: 'blocked',
      });
      expect(fake.calls).toEqual(['https://a.example/']);
    });

    it('blocks loopback and private addresses when publicOnly', async () => {
      const http = createHttp(fakeFetch([]).fetch);
      for (const host of [
        '127.0.0.1',
        '10.1.2.3',
        '192.168.0.5',
        '172.16.0.1',
        '169.254.1.1',
        '[::1]',
        'localhost',
        'box.internal',
      ]) {
        await expect(http.get(`https://${host}/x`, { publicOnly: true })).rejects.toMatchObject({
          kind: 'blocked',
        });
      }
    });
  });

  describe('http requests', () => {
    it('follows redirects within the allowlist, resolves relative locations and stops loops', async () => {
      const fake = fakeFetch([
        [/a\.example\/start/, () => new Response(null, { status: 301, headers: { location: '/final' } })],
        [/a\.example\/final/, 'done'],
      ]);
      const res = await createHttp(fake.fetch).get('https://a.example/start', { allowHosts: ['a.example'] });
      expect(res.text()).toBe('done');
      expect(res.url).toBe('https://a.example/final');
      const loop = fakeFetch([
        [/./, () => new Response(null, { status: 302, headers: { location: 'https://a.example/' } })],
      ]);
      await expect(createHttp(loop.fetch).get('https://a.example/')).rejects.toThrow(/redirects/);
    });

    it('every redirect hop is a request of its own for the limiter, and later hops go before waiting new work', async () => {
      const fake = fakeFetch([
        [
          /first\.example/,
          () => new Response(null, { status: 302, headers: { location: 'https://second.example/file' } }),
        ],
        [/second\.example/, () => 'done'],
      ]);
      const used: string[] = [];
      const limiter = Object.assign(<T>(task: () => Promise<T>) => (used.push('normal'), task()), {
        priority: <T>(task: () => Promise<T>) => (used.push('priority'), task()),
      });
      const res = await createHttp(fake.fetch).get('https://first.example/x', { limiter });
      expect(res.text()).toBe('done');
      expect(used).toEqual(['normal', 'priority']);
    });

    it('maps 404/410 to null, other errors to HttpError with the status, and parses JSON', async () => {
      const fake = fakeFetch([
        [/nf/, null],
        [/gone/, () => new Response('', { status: 410 })],
        [/boom/, () => new Response('', { status: 502 })],
        [/good/, { a: 1 }],
        [/bad/, 'not json'],
      ]);
      const http = createHttp(fake.fetch);
      expect(await http.getText('https://a.example/nf')).toBeNull();
      expect(await http.getText('https://a.example/gone')).toBeNull();
      await expect(http.getText('https://a.example/boom')).rejects.toMatchObject({
        kind: 'status',
        status: 502,
      });
      expect(await http.getJson('https://a.example/good')).toEqual({ a: 1 });
      await expect(http.getJson('https://a.example/bad')).rejects.toBeInstanceOf(HttpError);
    });

    it('caps the response size and turns aborts into timeout errors', async () => {
      const big = fakeFetch([[/./, 'x'.repeat(5000)]]);
      await expect(createHttp(big.fetch).get('https://a.example/', { maxBytes: 1000 })).rejects.toMatchObject(
        {
          kind: 'too-large',
        },
      );
      const hang = fakeFetch([
        [
          /./,
          (_u, init) =>
            new Promise((_res, rej) =>
              init.signal!.addEventListener('abort', () => rej(new Error('aborted'))),
            ),
        ],
      ]);
      await expect(createHttp(hang.fetch).get('https://a.example/', { timeoutMs: 20 })).rejects.toMatchObject(
        {
          kind: 'timeout',
        },
      );
    });

    it('on a 429 pauses the whole limiter (backoff by Retry-After) and retries once through its queue', async () => {
      const limiter = createLimiter({ concurrency: 2, intervalMs: 0, maxWaitMs: 5000 });
      let backoffMs: number | undefined;
      const spy = Object.assign(<T>(task: () => Promise<T>) => limiter(task), {
        backoff: (ms: number) => {
          backoffMs = ms;
          limiter.backoff(0);
        },
      });
      let calls = 0;
      const http = createHttp(async () => {
        calls += 1;
        return calls === 1
          ? new Response('slow down', { status: 429, headers: { 'Retry-After': '7' } })
          : new Response('ok', { status: 200 });
      });
      const res = await http.get('https://example.com/x', { limiter: spy });
      expect(res.status).toBe(200);
      expect(calls).toBe(2);
      expect(backoffMs).toBe(7000);
    });

    it('a 403/429/503 HTML page from Cloudflare counts as a challenge strike and pauses the host', async () => {
      for (const status of [403, 429, 503]) {
        const limiter = createLimiter({ concurrency: 2, intervalMs: 0, maxWaitMs: 1000 });
        const http = createHttp(
          async () =>
            new Response('<html>Just a moment</html>', {
              status,
              headers: { server: 'cloudflare', 'content-type': 'text/html; charset=UTF-8' },
            }),
        );
        await expect(http.get('https://www.filmstarts.de/x', { limiter })).rejects.toThrow(/Cloudflare/);
        expect(limiter.pausedFor()).toBeGreaterThan(9 * 60_000);
      }
      // a plain 503 from another server is not a challenge
      const limiter = createLimiter({ concurrency: 2, intervalMs: 0, maxWaitMs: 1000 });
      const http = createHttp(
        async () => new Response('down', { status: 503, headers: { server: 'nginx' } }),
      );
      expect((await http.get('https://x.example/', { limiter })).status).toBe(503);
      expect(limiter.pausedFor()).toBe(0);
    });
  });
});

describe('limiter and upstream hosts', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  const fakeLedger = (used = 0) =>
    ({
      used: () => used,
      pausedUntil: () => 0,
      add: () => undefined,
      savePause: () => undefined,
    }) as unknown as Ledger;

  describe('limiter', () => {
    it('spaces job starts, caps concurrency and rejects jobs that wait too long in the queue', async () => {
      const starts: number[] = [];
      let active = 0;
      let peak = 0;
      const limit = createLimiter({ concurrency: 2, intervalMs: 40, maxWaitMs: 2000 });
      await Promise.all(
        Array.from({ length: 5 }, () =>
          limit(async () => {
            starts.push(Date.now());
            active += 1;
            peak = Math.max(peak, active);
            await new Promise((r) => setTimeout(r, 60));
            active -= 1;
          }),
        ),
      );
      expect(peak).toBeLessThanOrEqual(2);
      for (let i = 1; i < starts.length; i += 1)
        expect(starts[i]! - starts[i - 1]!).toBeGreaterThanOrEqual(30);

      const impatient = createLimiter({ concurrency: 1, intervalMs: 0, maxWaitMs: 30 });
      const slow = impatient(() => new Promise((r) => setTimeout(r, 120)));
      await expect(impatient(async () => 1)).rejects.toBeInstanceOf(RateLimitWaitError);
      await slow;
    });

    it('runs priority jobs before waiting normal jobs, in their own order', async () => {
      const limiter = createLimiter({ concurrency: 1, intervalMs: 0, maxWaitMs: 5000 });
      const order: string[] = [];
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      const first = limiter(async () => (await gate, order.push('first')));
      const a = limiter(async () => order.push('normal-a'));
      const b = limiter(async () => order.push('normal-b'));
      const p1 = limiter.priority(async () => order.push('priority-1'));
      const p2 = limiter.priority(async () => order.push('priority-2'));
      release();
      await Promise.all([first, a, b, p1, p2]);
      expect(order).toEqual(['first', 'priority-1', 'priority-2', 'normal-a', 'normal-b']);
    });

    it('lets a burst through then holds the sustained rate, and a backoff pauses every job start', async () => {
      // Fake timers: the clock only moves when the test moves it, so a busy machine cannot change the spacing.
      vi.useFakeTimers();
      try {
        const limiter = createLimiter({
          concurrency: 100,
          intervalMs: 0,
          maxWaitMs: 60_000,
          sustainedPerSec: 20,
          burst: 3,
        });
        const starts: number[] = [];
        const all = Promise.all(
          Array.from({ length: 6 }, () => limiter(async () => starts.push(Date.now()))),
        );
        await vi.advanceTimersByTimeAsync(0);
        expect(starts).toHaveLength(3); // the burst of three starts at once
        expect(starts[2]! - starts[0]!).toBe(0);
        await vi.advanceTimersByTimeAsync(49);
        expect(starts).toHaveLength(3); // 20 per second: the next one is 50 ms away
        await vi.advanceTimersByTimeAsync(1);
        expect(starts).toHaveLength(4);
        await vi.advanceTimersByTimeAsync(100);
        await all;
        expect(starts).toHaveLength(6);
        for (let i = 4; i < starts.length; i += 1) expect(starts[i]! - starts[i - 1]!).toBe(50);

        const paused = createLimiter({ concurrency: 5, intervalMs: 0, maxWaitMs: 60_000 });
        paused.backoff(300);
        const t0 = Date.now();
        let ran = 0;
        const job = paused(async () => (ran += 1));
        await vi.advanceTimersByTimeAsync(299);
        expect(ran).toBe(0); // paused for the whole backoff
        await vi.advanceTimersByTimeAsync(1);
        await job;
        expect(ran).toBe(1);
        expect(Date.now() - t0).toBe(300);
      } finally {
        vi.useRealTimers();
      }
    });

    it('rejects a request over the daily budget and starts counting again at midnight UTC', async () => {
      let t = Date.parse('2026-12-21T23:59:00Z');
      const limiter = createLimiter({ intervalMs: 0, dailyBudget: 2, usedToday: 1, now: () => t });
      expect(limiter.exhausted()).toBe(false);
      await limiter(async () => 'a');
      expect(limiter.usedToday()).toBe(2);
      expect(limiter.exhausted()).toBe(true);
      await expect(limiter(async () => 'b')).rejects.toBeInstanceOf(RateLimitWaitError);
      t = Date.parse('2026-12-22T00:00:05Z');
      expect(limiter.exhausted()).toBe(false);
      expect(limiter.usedToday()).toBe(0);
      await expect(limiter(async () => 'c')).resolves.toBe('c');
    });

    it('a strike pauses the host for exactly the configured time and reports it for the next start', async () => {
      const t = 1_000_000;
      const saved: number[] = [];
      const limiter = createLimiter({
        strikePauseMs: 24 * 3600_000,
        onPause: (until) => saved.push(until),
        now: () => t,
      });
      expect(limiter.strike(10 * 60_000, 2 * 3600_000)).toBe(24 * 3600_000);
      expect(limiter.strike(10 * 60_000, 2 * 3600_000)).toBe(24 * 3600_000); // no doubling
      expect(limiter.pausedFor()).toBe(24 * 3600_000);
      expect(saved).toEqual([t + 24 * 3600_000]);
      // a pause that was running when the process stopped is still on after the start
      const again = createLimiter({ pausedUntil: t + 3600_000, now: () => t });
      expect(again.pausedFor()).toBe(3600_000);
      await expect(again(async () => 1)).rejects.toThrow(/paused/);
    });
  });

  describe('upstream hosts', () => {
    /** Three titles in flight, each asking Apple, Plex and MUBI two requests after another (what the indexer does). */
    async function replay(globalPerSec: number, titles: number) {
      vi.useFakeTimers();
      const upstreams = createUpstreams({ indexer: { ledger: fakeLedger(), globalPerSec } });
      let requests = 0;
      let rejected = 0;
      const request = (host: 'apple' | 'plex' | 'mubi') =>
        upstreams[host](() => new Promise<void>((resolve) => setTimeout(resolve, 150))).then(
          () => {
            requests += 1;
          },
          (error: unknown) => {
            requests += 1;
            if (error instanceof RateLimitWaitError) rejected += 1;
            else throw error;
          },
        );
      const title = () =>
        Promise.all(
          (['apple', 'plex', 'mubi'] as const).map(async (host) => {
            await request(host);
            await request(host);
          }),
        );
      const worker = async (count: number) => {
        for (let i = 0; i < count; i += 1) await title();
      };
      const run = Promise.all([worker(titles), worker(titles), worker(titles)]);
      await vi.advanceTimersByTimeAsync(3600_000);
      await run;
      return { requests, rejected };
    }

    it('the shared global gate does not starve the hosts: under 1 % of the requests are refused at the production rate', async () => {
      const { requests, rejected } = await replay(4, 40);
      expect(requests).toBe(3 * 40 * 6);
      expect(rejected / requests).toBeLessThan(0.01);
    });

    it('one shared gate holds every host to the global request rate', () => {
      let t = 0;
      const gate = createGate(1, 2, () => t);
      expect([gate.take(), gate.take()]).toEqual([0, 0]); // the burst of two
      expect(gate.take()).toBe(1000);
      t = 1000;
      expect(gate.take()).toBe(0);
      expect(gate.take()).toBe(1000);
    });

    it('Cinemeta and the id map have their rows; the id map is counted but not held back by the global rate or the budget', async () => {
      expect(HOST_POLICY.cinemeta.perSec).toBeGreaterThan(1);
      expect(HOST_POLICY.idmap.exempt).toBe(true);
      const added: string[] = [];
      const ledger = {
        used: () => 0,
        pausedUntil: () => 0,
        add: (name: string) => void added.push(name),
        savePause: () => undefined,
      } as unknown as Ledger;
      const upstreams = createUpstreams({ indexer: { ledger, globalPerSec: 0.1 } });
      await Promise.all([upstreams.idmap(async () => 1), upstreams.cinemeta(async () => 1)]);
      expect(added.sort()).toEqual(['cinemeta', 'idmap']);
    });

    it('the ledger counts requests per host and day, keeps them across a restart and keeps a pause', async () => {
      const db = openDb(':memory:');
      const counters = createCounters(db);
      const store = createStore(db);
      const ledger = createLedger({ db, counters, store });
      const upstreams = createUpstreams({ indexer: { ledger, globalPerSec: 1000 } });
      await upstreams.justwatch(async () => 1);
      await upstreams.apple(async () => 1);
      expect(ledger.used('justwatch')).toBe(1);
      expect(ledger.total()).toBe(2);
      ledger.flush();
      expect(counters.get('req:justwatch')).toBe(1);
      // a new process: the limiter starts from what was used before
      const next = createUpstreams({
        indexer: { ledger: createLedger({ db, counters, store }), globalPerSec: 1000 },
      });
      expect(next.justwatch.usedToday()).toBe(1);
      upstreams.webedia.strike(1, 1);
      expect(createLedger({ db, counters, store }).pausedUntil('webedia')).toBeGreaterThan(Date.now());
      expect(
        createUpstreams({
          indexer: { ledger: createLedger({ db, counters, store }), globalPerSec: 1000 },
        }).webedia.pausedFor(),
      ).toBeGreaterThan(23 * 3600_000);
    });

    it('a host paused by the indexer refuses playback requests too and shows as blocked', async () => {
      let until = 0;
      const upstreams = createUpstreams({ pauses: { until: (name) => (name === 'webedia' ? until : 0) } });
      expect(await upstreams.webedia(async () => 'ok')).toBe('ok');
      until = Date.now() + 24 * 3600_000;
      vi.useFakeTimers({ toFake: ['Date'] }); // the limiter reads the persisted pause at most every 5 s
      vi.setSystemTime(Date.now() + 6000);
      await expect(upstreams.webedia(async () => 'ok')).rejects.toBeInstanceOf(RateLimitWaitError);
      expect(upstreams.webedia.pausedFor()).toBeGreaterThan(23 * 3600_000);
      expect(hostBlock(upstreams, 'webedia')?.message).toMatch(/paused/);
      expect(await upstreams.apple(async () => 'ok')).toBe('ok'); // other hosts are untouched
    });
  });

  describe('UPSTREAM_DAILY_CAPS', () => {
    it('parses host=count pairs (0 and off remove a cap, empty changes nothing), rejects malformed values and stops the start', () => {
      expect(parseDailyCaps('')).toEqual({});
      expect(parseDailyCaps(undefined)).toEqual({});
      expect(parseDailyCaps('plex=25000, mubi=5000')).toEqual({ plex: 25000, mubi: 5000 });
      expect(parseDailyCaps('justwatch=off,webedia=0')).toEqual({ justwatch: null, webedia: null });
      for (const raw of ['plex', 'plex=', 'plex=abc', 'plex=-5', 'plex=1=2', 'nothost=10', 'plex=1.5'])
        expect(() => parseDailyCaps(raw), raw).toThrow();
      // a malformed value stops the start (env validation)
      expect(() => loadEnv({ UPSTREAM_DAILY_CAPS: 'nothost=10' } as never)).toThrow(/unknown host/);
      expect(loadEnv({ UPSTREAM_DAILY_CAPS: 'plex=25000' } as never).UPSTREAM_DAILY_CAPS).toBe('plex=25000');
    });

    it('overrides the table; hosts without an override keep their default cap', () => {
      const caps = parseDailyCaps('plex=25000,justwatch=off');
      expect(dailyCapOf('plex', caps)).toBe(25000);
      expect(dailyCapOf('justwatch', caps)).toBeUndefined();
      expect(dailyCapOf('webedia', caps)).toBe(800);
      expect(dailyCapOf('mubi', caps)).toBeUndefined();
      expect(dailyCapOf('plex')).toBeUndefined();
    });

    it('a host at its cap is blocked for the day (reason budget); below it, it is not', () => {
      const at = createUpstreams({
        indexer: { ledger: fakeLedger(25000), globalPerSec: 100 },
        dailyCaps: { plex: 25000 },
      });
      expect(hostBlock(at, 'plex')).toMatchObject({ reason: 'budget' });
      expect(hostBlock(at, 'plex')!.message).toContain('25000');
      const below = createUpstreams({
        indexer: { ledger: fakeLedger(24999), globalPerSec: 100 },
        dailyCaps: { plex: 25000 },
      });
      expect(hostBlock(below, 'plex')).toBeUndefined();
      // without an override Plex has no cap of its own
      const open = createUpstreams({ indexer: { ledger: fakeLedger(90000), globalPerSec: 100 } });
      expect(hostBlock(open, 'plex')).toBeUndefined();
    });
  });

  describe('a core provider that gave no answer', () => {
    const NOW = Date.parse('2026-12-22T10:00:00Z');
    const apple: Candidate = {
      id: 'apple-1',
      providerId: 'apple-tv',
      kind: 'trailer',
      url: 'https://cdn.example/a.mp4',
      container: 'mp4',
      height: 1080,
      audio: [{ lang: 'de', evidence: 'track', isDefault: true }],
    };
    const build = (runs: IndexedRun[], settings = {}) =>
      buildAnswer({
        profile: {
          id: 'p',
          name: 'p',
          settings: settingsSchema.parse({ preferredLanguage: 'de-DE', ...settings }),
        },
        imdbId: 'tt15398776',
        type: 'movie',
        runs,
        publicUrl: 'https://td.example',
        tokens: createTokens(openDb(':memory:')),
        now: NOW,
      });
    const meta = (id: string) => ({ id, label: id, kind: 'direct' as const });
    const appleRun: IndexedRun = {
      provider: meta('apple-tv'),
      languages: ['de-DE'],
      outcome: { status: 'ok', candidates: [apple], durationMs: 1, notes: [], at: NOW },
    };

    it('a core Plex that was blocked keeps the answer provisional; an optional one, or one that does not run for this title, does not', () => {
      expect(build([appleRun, { provider: meta('plex'), languages: ['de-DE'] }]).provisional).toBe(true);
      expect(
        build([appleRun, { provider: meta('plex'), skipped: 'blocked: plex daily budget used up' }])
          .provisional,
      ).toBe(true);
      expect(
        build([appleRun, { provider: meta('plex'), languages: ['de-DE'] }], {
          coreOverrides: { plex: false },
        }).provisional,
      ).toBe(false);
      expect(
        build([appleRun, { provider: meta('stremio-addon'), skipped: 'blocked: addon paused' }]).provisional,
      ).toBe(false);
      // a core provider that does not run for this title (language, fallback, requested-only) is not a gap
      expect(
        build([appleRun, { provider: meta('plex'), skipped: 'no wanted language supported (xx)' }])
          .provisional,
      ).toBe(false);
      expect(
        build([
          appleRun,
          { provider: meta('webedia'), skipped: 'not fetched (fallback or interactive-only source)' },
        ]).provisional,
      ).toBe(false);
    });
  });
});
