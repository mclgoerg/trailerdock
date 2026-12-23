import { afterEach, describe, expect, it } from 'vitest';
import { addonStats, computeStats, reasonFor, RANGE_MS } from '../src/history/stats.js';
import { type ProviderRunSummary, type RequestRecord } from '../src/history/types.js';
import { DEFAULT_SETTINGS } from '../src/settings/schema.js';
import { buildWorld, type World, worldRoutes } from './helpers/world.js';
import { openDb } from '../src/db/index.js';
import {
  bucketBound,
  bucketOf,
  createMetrics,
  persistMetrics,
  readPerf,
  readUpstream,
} from '../src/metrics.js';

describe('request stats', () => {
  // The fixtures are German; the schema default is en-US.
  const DE_SETTINGS = { ...DEFAULT_SETTINGS, preferredLanguage: 'de-DE' };

  let world: World | undefined;
  afterEach(async () => {
    await world?.app.close();
    world = undefined;
  });

  const NOW = 1_800_000_000_000;
  let seq = 0;

  function provider(over: Partial<ProviderRunSummary> = {}): ProviderRunSummary {
    return {
      providerId: 'apple-tv',
      label: 'Apple TV',
      kind: 'direct',
      status: 'ok',
      durationMs: 100,
      count: 1,
      notes: [],
      ...over,
    };
  }

  /** Records a synthetic request into the history of a world. */
  function add(
    w: World,
    over: Partial<RequestRecord> & {
      language?: string;
      url?: string;
      height?: number;
      providerId?: string;
    } = {},
  ): RequestRecord {
    seq += 1;
    const result = over.result ?? 'preferred';
    const delivered = result === 'preferred' || result === 'fallback';
    const record: RequestRecord = {
      id: (seq.toString(16).padStart(8, '0') + '').slice(-8),
      ts: NOW - 1000 * seq,
      profileId: w.profileId,
      profileName: 'default',
      imdbId: `tt${1000000 + seq}`,
      type: 'movie',
      title: `Title ${seq}`,
      year: '2024',
      result,
      partial: false,
      settings: { ...DE_SETTINGS },
      providers: [provider()],
      candidates: delivered
        ? [
            {
              candidate: {
                id: `c${seq}`,
                providerId: over.providerId ?? 'apple-tv',
                kind: 'trailer',
                url: over.url ?? 'https://x.example/a.mp4',
                audio: [{ lang: 'de', evidence: 'track' }],
                height: over.height ?? 1080,
              },
              result: {
                decision: 'selected',
                n: 1,
                mode: 'direct',
                language: over.language ?? 'de-DE',
                height: over.height ?? 1080,
              },
            },
          ]
        : [],
      output: {
        trailerStreams: delivered ? [{ title: 't', url: over.url ?? 'https://x.example/a.mp4' }] : [],
        trailerCount: delivered ? 1 : 0,
        cacheControl: 'public, max-age=3600',
      },
      log: '',
      ...over,
    };
    w.services.history.record(record);
    return record;
  }

  describe('computeStats', () => {
    it('is empty without requests', async () => {
      world = await buildWorld();
      expect(computeStats(world.services.db, '24h', NOW)).toMatchObject({
        total: 0,
        preferred: 0,
        preferredShare: null,
        fallbacks: 0,
        misses: 0,
        providerErrors: 0,
        youtubeOnly: 0,
        partial: 0,
        recent: [],
        attention: [],
        attentionTotal: 0,
      });
    });

    it('counts every result class and the preferred share within the range', async () => {
      world = await buildWorld();
      for (const result of [
        'preferred',
        'preferred',
        'preferred',
        'fallback',
        'none',
        'none',
        'provider-error',
        'youtube-only',
        'partial',
      ] as const)
        add(world, { result });
      const s = computeStats(world.services.db, '24h', NOW);
      expect(s).toMatchObject({
        total: 9,
        preferred: 3,
        fallbacks: 1,
        misses: 2,
        providerErrors: 1,
        youtubeOnly: 1,
        partial: 1,
      });
      expect(s.preferredShare).toBeCloseTo(3 / 9);
      expect(s.preferredLanguage).toBe('de-DE');
    });

    it('24h and 7d differ: older requests only count in the week', async () => {
      world = await buildWorld();
      add(world, { ts: NOW - 2 * 3600_000 });
      add(world, { ts: NOW - 3 * 86400_000, result: 'none' });
      add(world, { ts: NOW - 10 * 86400_000 });
      expect(computeStats(world.services.db, '24h', NOW)).toMatchObject({ total: 1, misses: 0 });
      expect(computeStats(world.services.db, '7d', NOW)).toMatchObject({ total: 2, misses: 1 });
      expect(computeStats(world.services.db, '24h', NOW).since).toBe(NOW - RANGE_MS['24h']);
    });

    it('recent: newest delivery per title with language, quality, provider and the exact trailer #1 URL', async () => {
      world = await buildWorld();
      const first = add(world, {
        imdbId: 'tt0000001',
        url: 'https://td.example/hls/AAAAAAAAAAAAAAAAAAAAAA.m3u8',
        language: 'de-DE',
        height: 1080,
        providerId: 'apple-tv',
        ts: NOW - 5000,
      });
      add(world, { imdbId: 'tt0000001', url: 'https://old.example/x.mp4', ts: NOW - 9000 }); // older request of the same title
      add(world, {
        imdbId: 'tt0000002',
        result: 'fallback',
        language: 'en',
        url: 'https://x.example/en.mp4',
        ts: NOW - 6000,
      });
      add(world, { imdbId: 'tt0000003', result: 'none', ts: NOW - 7000 });
      const { recent } = computeStats(world.services.db, '24h', NOW);
      expect(recent.map((r) => r.imdbId)).toEqual(['tt0000001', 'tt0000002']);
      expect(recent[0]).toMatchObject({
        id: first.id,
        language: 'de-DE',
        height: 1080,
        providerId: 'apple-tv',
        url: 'https://td.example/hls/AAAAAAAAAAAAAAAAAAAAAA.m3u8',
        result: 'preferred',
        evidence: 'track',
      });
      expect(recent[1]).toMatchObject({ result: 'fallback', language: 'en' });
    });

    it('recent shows the delivered height of a trimmed master, not the source height', async () => {
      world = await buildWorld();
      const record = add(world, { height: 1080 });
      record.candidates[0]!.candidate.height = 2160;
      world.services.history.record({ ...record, id: 'deadbeef', ts: NOW - 100 });
      const hit = computeStats(world.services.db, '24h', NOW).recent.find((r) => r.id === 'deadbeef')!;
      expect(hit.height).toBe(1080);
    });

    it('reasonFor explains every non-preferred class in plain language and nothing for a preferred answer', () => {
      const s = { preferredLanguage: 'de-DE', fallbackEnabled: true, fallbackLanguages: ['en'] };
      for (const result of ['none', 'youtube-only', 'partial', 'provider-error'] as const)
        expect(reasonFor(result, s, []), result).not.toBe('');
      expect(reasonFor('partial', s, [])).not.toMatch(/deadline|partial/);
      expect(reasonFor('provider-error', s, [provider({ status: 'timeout', label: 'MUBI' })])).toContain(
        'MUBI',
      );
      expect(reasonFor('preferred', s, [])).toBe('');
    });

    it('attention lists non-preferred results with a plain-language reason, one per title and result', async () => {
      world = await buildWorld();
      add(world, { imdbId: 'tt0000010', result: 'none', ts: NOW - 1000 });
      add(world, { imdbId: 'tt0000010', result: 'none', ts: NOW - 2000 });
      add(world, { imdbId: 'tt0000011', result: 'fallback', language: 'en', ts: NOW - 3000 });
      add(world, {
        imdbId: 'tt0000012',
        result: 'provider-error',
        providers: [provider({ status: 'failed', error: 'HTTP 503' })],
        ts: NOW - 4000,
      });
      add(world, { imdbId: 'tt0000013', result: 'preferred', ts: NOW - 5000 });
      const { attention, attentionTotal, attentionByCause } = computeStats(world.services.db, '24h', NOW);
      expect(attentionTotal).toBe(3);
      // Home's cause chips: one count per result class, from the same "newest per title" rule
      expect(attentionByCause).toEqual({ none: 1, fallback: 1, 'provider-error': 1 });
      expect(attention.map((a) => a.imdbId)).toEqual(['tt0000010', 'tt0000011', 'tt0000012']);
      expect(attention[0]!.reason).toBe('No German trailer found, and fallback is off.');
      expect(attention[1]!.reason).toBe('No German trailer found. Served English instead.');
      expect(attention[2]!.reason).toBe('Apple TV failed: HTTP 503, and nothing else matched.');
    });
  });

  describe('attention and profile breakdown', () => {
    it('a title that later succeeded disappears from Needs attention; a later failure brings it back', async () => {
      world = await buildWorld();
      add(world, { imdbId: 'tt0000020', result: 'none', ts: NOW - 5000 });
      add(world, { imdbId: 'tt0000020', result: 'preferred', ts: NOW - 1000 });
      add(world, { imdbId: 'tt0000021', result: 'preferred', ts: NOW - 6000 });
      add(world, { imdbId: 'tt0000021', result: 'fallback', language: 'en', ts: NOW - 2000 });
      const s = computeStats(world.services.db, '24h', NOW);
      expect(s.attention.map((a) => a.imdbId)).toEqual(['tt0000021']);
      expect(s.attentionTotal).toBe(1);
      expect(s.attentionByCause).toEqual({ fallback: 1 });
      expect(s.misses).toBe(1); // the counters still tell the whole story
    });

    it("keys by profile and title: another profile succeeding does not hide this profile's miss", async () => {
      world = await buildWorld();
      const kids = world.services.profiles.create('Kids');
      add(world, { imdbId: 'tt0000030', result: 'none', ts: NOW - 5000 });
      add(world, {
        imdbId: 'tt0000030',
        result: 'preferred',
        profileId: kids.id,
        profileName: 'Kids',
        ts: NOW - 1000,
      });
      const s = computeStats(world.services.db, '24h', NOW);
      expect(s.attention).toHaveLength(1);
      expect(s.attention[0]).toMatchObject({ imdbId: 'tt0000030', result: 'none', profileName: 'default' });
    });

    it('reports the preferred-language share per profile instead of one number for one language', async () => {
      world = await buildWorld();
      const jp = world.services.profiles.create('Japan trip', { preferredLanguage: 'ja-JP' });
      add(world, { result: 'preferred' });
      add(world, { result: 'none' });
      add(world, { result: 'preferred' });
      add(world, {
        result: 'fallback',
        profileId: jp.id,
        profileName: 'Japan trip',
        settings: { ...DE_SETTINGS, preferredLanguage: 'ja-JP' },
      });
      const s = computeStats(world.services.db, '24h', NOW);
      expect(s.profiles).toHaveLength(2);
      expect(s.profiles[0]).toMatchObject({ name: 'default', language: 'de-DE', total: 3, preferred: 2 });
      expect(s.profiles[0]!.share).toBeCloseTo(2 / 3);
      expect(s.profiles[1]).toMatchObject({
        name: 'Japan trip',
        language: 'ja-JP',
        total: 1,
        preferred: 0,
        share: 0,
      });
      expect(s.preferredLanguage).toBe('de-DE');
      expect(s.recent[0]!.profileName).toBeTruthy();
    });
  });

  describe('GET /api/stats', () => {
    it('answers for 24h (default) and 7d, validates the range, needs no secrets, requires auth', async () => {
      world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true' });
      await world.app.inject(`${world.base}/meta/movie/tt16311594.json`);
      await world.app.inject(`${world.base}/meta/movie/tt15398776.json`);
      const day = (await world.app.inject('/api/stats')).json();
      expect(day).toMatchObject({ range: '24h', total: 2, preferred: 2, preferredLanguage: 'de-DE' });
      expect(day.recent).toHaveLength(2);
      expect(day.recent[0].url).toMatch(/^https:\/\//);
      expect(day.providers.total).toBeGreaterThan(0);
      // discovery providers (KinoCheck, TMDB) are no longer part of the UI
      expect(day.providers.list.map((p: { id: string }) => p.id)).not.toContain('tmdb');
      expect(day.providers.list.map((p: { id: string }) => p.id)).not.toContain('kinocheck');
      expect(day.providers.list.find((p: { id: string }) => p.id === 'apple-tv').status).toBe('online');
      expect(day).not.toHaveProperty('warming');
      expect(day.profileCount).toBe(1);
      expect(day.attentionByCause).toEqual({});
      expect(day.index).toMatchObject({ pauses: [] });
      expect(typeof day.index.queued).toBe('number');
      expect((await world.app.inject('/api/stats?range=7d')).json().range).toBe('7d');
      for (const bad of ['1h', '30d', '', 'x%20y'])
        expect((await world.app.inject(`/api/stats?range=${bad}`)).statusCode, bad).toBe(400);
      expect((await world.app.inject('/api/stats?range=24h&range=7d')).statusCode).toBe(400);
      await world.app.close();

      world = await buildWorld(worldRoutes(), {
        OIDC_CLIENT_ID: 'c',
        POCKET_ID_HOSTNAME: 'id.example',
        SESSION_SECRET: 's'.repeat(40),
      });
      expect((await world.app.inject('/api/stats')).statusCode).toBe(401);
    });

    it('counts providers online from the latest run: a failing provider is not online', async () => {
      world = await buildWorld(
        worldRoutes([[/api\.mubi\.com/, () => new Response('down', { status: 503 })]]),
        {
          AUTH_DISABLED: 'true',
        },
      );
      await world.app.inject(`${world.base}/meta/movie/tt16311594.json`);
      const stats = (await world.app.inject('/api/stats')).json();
      const by = Object.fromEntries(
        stats.providers.list.map((p: { id: string; status: string }) => [p.id, p.status]),
      );
      expect(by['mubi']).toBe('failing');
      expect(by['apple-tv']).toBe('online');
      expect(by['stremio-addon']).toBe('idle');
      expect(stats.providers.online).toBeLessThan(stats.providers.total);
    });
  });

  describe('addon stats', () => {
    it('aggregates direct vs. YouTube-only entries and duration per addon host, over 7 days, without cached reruns', async () => {
      world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true' });
      const db = world.services.db;
      const insert = db.prepare(
        'INSERT INTO requests (id, ts, profile_id, imdb_id, type, result, partial, settings, providers, output, log) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)',
      );
      const run = (id: string, ts: number, addons: unknown[], cached = false) =>
        insert.run(
          id,
          ts,
          world!.profileId,
          'tt1000001',
          'movie',
          'none',
          JSON.stringify(DE_SETTINGS),
          JSON.stringify([
            { providerId: 'stremio-addon', status: 'ok', durationMs: 1, count: 0, notes: [], cached, addons },
            { providerId: 'apple-tv', status: 'empty', durationMs: 1, count: 0, notes: [] },
          ]),
          JSON.stringify({ trailerStreams: [], trailerCount: 0, cacheControl: 'x' }),
          '',
        );
      const ok = (host: string, direct: number, youtube: number, durationMs: number) => ({
        host,
        status: 'ok',
        durationMs,
        direct,
        youtube,
      });
      run('r1', NOW - 1000, [ok('trailerio.cc', 3, 0, 400), ok('streailer.elfhosted.com', 0, 2, 1200)]);
      run('r2', NOW - 2000, [
        ok('trailerio.cc', 1, 0, 600),
        { ...ok('streailer.elfhosted.com', 0, 0, 2800), status: 'timeout' },
      ]);
      run('r3', NOW - 3000, [ok('trailerio.cc', 9, 0, 1)], true);
      run('r4', NOW - RANGE_MS['7d'] - 1000, [ok('trailerio.cc', 9, 0, 1)]);
      expect(await addonStats(db, NOW)).toEqual([
        { host: 'streailer.elfhosted.com', runs: 2, direct: 0, youtube: 2, avgMs: 2000, failed: 1 },
        { host: 'trailerio.cc', runs: 2, direct: 4, youtube: 0, avgMs: 500, failed: 0 },
      ]);
      const res = await world.app.inject('/api/addon-stats');
      expect(res.statusCode).toBe(200);
      expect(res.json().addons).toEqual(expect.any(Array));
    });
  });

  describe('delivered height in the request list and detail', () => {
    it('a trimmed master is delivered at 1080p (source 2160p) in the list, the detail and the log; a direct file keeps its own height', async () => {
      world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true' });
      await world.app.inject(`${world.base}/meta/movie/tt16311594.json`);
      const list = (await world.app.inject('/api/requests')).json();
      expect(list.items[0].chosen).toMatchObject({
        providerId: 'apple-tv',
        height: 1080,
        sourceHeight: 2160,
      });
      const detail = (await world.app.inject(`/api/requests/${list.items[0].id}`)).json();
      const selected = detail.candidates.find(
        (c: { result: { decision: string; n?: number } }) =>
          c.result.decision === 'selected' && c.result.n === 1,
      );
      expect(selected.result).toMatchObject({ mode: 'hls-trim', height: 1080 });
      expect(selected.candidate.height).toBe(2160);
      expect(detail.log).toContain('de-DE 1080p');

      await world.app.inject(`${world.base}/meta/movie/tt15398776.json`);
      const chosen = (await world.app.inject('/api/requests')).json().items[0].chosen;
      expect(chosen.height).toBe(1080);
      expect(chosen.sourceHeight).toBe(1080);
    });
  });
});

describe('metrics', () => {
  const T0 = Date.parse('2026-12-21T10:00:00Z');

  describe('latency buckets', () => {
    it('report an upper bound at most 25 % above the value', () => {
      for (const ms of [0.05, 0.4, 1, 3.3, 20, 49, 150, 2500]) {
        const bound = bucketBound(bucketOf(ms));
        expect(bound).toBeGreaterThanOrEqual(ms);
        expect(bound).toBeLessThanOrEqual(Math.max(0.1, ms * 1.25) + 1e-9);
      }
    });
  });

  describe('metrics', () => {
    function setup() {
      let t = T0;
      const db = openDb(':memory:');
      const metrics = createMetrics({
        now: () => t,
        eventLoopEveryMs: 0,
        sink: (batch) => persistMetrics(db, batch),
      });
      return { db, metrics, at: (ms: number) => (t = ms), tick: (ms: number) => (t += ms) };
    }

    it('summarises latency, non-200 answers and interactive misses', () => {
      const { db, metrics, tick } = setup();
      for (let i = 0; i < 98; i += 1) {
        metrics.meta({ ms: 2, status: 200, miss: false });
        tick(5000);
      }
      metrics.meta({ ms: 40, status: 200, miss: true });
      tick(5000);
      metrics.meta({ ms: 900, status: 503, miss: true });
      metrics.flush();
      const perf = readPerf(db, 24, T0 + 3600_000);
      expect(perf.meta.requests).toBe(100);
      expect(perf.meta.non200).toBe(1);
      expect(perf.meta.byStatus).toEqual({ '503': 1 });
      expect(perf.meta.p50Ms).toBeLessThan(3);
      expect(perf.meta.p99Ms).toBeGreaterThanOrEqual(40);
      expect(perf.meta.p99Ms).toBeLessThan(55);
      expect(perf.misses.interactive).toEqual({ requests: 100, misses: 2, rate: 0.02 });
      expect(perf.misses.warmRun.requests).toBe(0);
    });

    it('counts lookups inside a warm run separately and keeps the window open afterwards', () => {
      const { db, metrics, tick } = setup();
      for (let i = 0; i < 60; i += 1) {
        metrics.meta({ ms: 1, status: 200, miss: i % 2 === 0 });
        tick(200);
      }
      tick(60_000); // still inside the 90 s hold
      metrics.meta({ ms: 1, status: 200, miss: true });
      tick(120_000); // window closed
      metrics.meta({ ms: 1, status: 200, miss: false });
      metrics.flush();
      const { misses } = readPerf(db, 24, T0 + 3600_000);
      // The 26th lookup within 30 s opens the window; the 25 before it count as part of the warm run too.
      expect(misses.warmRun).toEqual({ requests: 61, misses: 31, rate: 31 / 61 });
      expect(misses.interactive).toEqual({ requests: 1, misses: 0, rate: 0 });
    });

    it('adds up batches and counts upstream requests per host and day', () => {
      const { db, metrics, at } = setup();
      metrics.upstream({ host: 'tv.apple.com', status: 200 });
      metrics.upstream({ host: 'tv.apple.com', status: 429 });
      metrics.upstream({ host: 'www.filmstarts.de' });
      metrics.flush();
      metrics.upstream({ host: 'tv.apple.com', status: 200 });
      metrics.flush();
      at(T0 + 86400_000);
      metrics.upstream({ host: 'api.mubi.com', status: 200 });
      metrics.flush();
      const days = readUpstream(db, 2, T0 + 86400_000);
      expect(days.map((d) => d.day)).toEqual(['2026-12-22', '2026-12-21']);
      expect(days[1]).toMatchObject({ total: 4, throttled: 1, errors: 1 });
      expect(days[1]!.hosts[0]).toEqual({ host: 'tv.apple.com', requests: 3, throttled: 1, errors: 0 });
    });

    it('a stall is logged with the routes and timers that were slowest in the window; a slow timer is named at once', () => {
      const lines: string[] = [];
      const metrics = createMetrics({ sink: () => {}, log: (l) => lines.push(l), eventLoopEveryMs: 0 });
      metrics.note('GET /api/insights', 310);
      metrics.note('GET /health', 2); // too short to matter
      metrics.timed('purge', () => {
        const until = performance.now() + 130;
        while (performance.now() < until);
      })();
      expect(lines.some((l) => /slow timer purge: 1\d\d ms/.test(l))).toBe(true);
    });
  });

  describe('meta route measurements', () => {
    let world: World;
    afterEach(async () => {
      await world?.app.close();
    });

    it('records the answers of the meta route, a miss for the unknown title and the upstream requests behind it', async () => {
      world = await buildWorld(worldRoutes(), {}, {}, { settle: false });
      await world.services.ids('tt15398776', 'movie');
      const first = await world.app.inject(`${world.base}/meta/movie/tt15398776.json`);
      await world.services.index!.deliver();
      await world.services.scheduler.drain();
      await world.services.index!.deliver();
      const second = await world.app.inject(`${world.base}/meta/movie/tt15398776.json`);
      expect(first.statusCode).toBe(200);
      expect(second.statusCode).toBe(200);
      await world.app.inject(`${world.base}/manifest.json`);
      world.services.metrics.flush();
      const perf = readPerf(world.services.db, 1);
      expect(perf.meta.requests).toBe(2);
      expect(perf.misses.interactive).toMatchObject({ requests: 2, misses: 1 });
      const hosts = readUpstream(world.services.db, 1)[0]!.hosts.map((h) => h.host);
      expect(hosts).toContain('tv.apple.com');
    });
  });
});
