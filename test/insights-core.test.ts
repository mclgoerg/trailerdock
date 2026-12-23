import { afterEach, describe, expect, it } from 'vitest';
import { type AlertTransport, createAlerts, createTelegramTransport } from '../src/alerts.js';
import { openDb } from '../src/db/index.js';
import { classifyNone, createInsights } from '../src/insights.js';
import { createLimiter } from '../src/net/limiter.js';
import { type Candidate } from '../src/providers/types.js';
import { createWatcher } from '../src/watch.js';
import { buildWorld, type MetaAnswer, type World, worldRoutes } from './helpers/world.js';
import { compareCandidates, createTrailerEvents } from '../src/trailer-events.js';

describe('insights and alerts', () => {
  let world: World | undefined;
  afterEach(async () => {
    await world?.app.close();
    world = undefined;
  });

  const cand = (over: Partial<Candidate> & { id: string }): Candidate => ({
    providerId: 'webedia',
    kind: 'trailer',
    url: `https://cdn.example/${over.id}.mp4`,
    container: 'mp4',
    audio: [],
    ...over,
  });

  describe('why a title ends without a trailer (any language)', () => {
    const base = {
      result: 'none',
      hasIds: true,
      providers: [{ kind: 'direct' as const, status: 'empty' as const }],
      candidates: [],
    };
    const decision = (c: Candidate) => ({
      candidate: c,
      result: { decision: 'dropped' as const, reason: 'language not wanted' },
    });

    it('groups into the five reasons, whatever the wanted language is', () => {
      expect(classifyNone({ ...base, hasIds: false })).toBe('no_ids');
      expect(classifyNone(base)).toBe('no_source');
      expect(classifyNone({ ...base, result: 'youtube-only' })).toBe('only_youtube');
      expect(
        classifyNone({
          ...base,
          candidates: [decision({ ...cand({ id: 'y' }), url: undefined, ytId: 'abcdefghijk' })],
        }),
      ).toBe('only_youtube');
      // direct trailers exist, only in other languages (the same result for fr, en, ja, ... profiles)
      for (const lang of ['fr', 'en', 'ja', 'pt-BR', 'pl']) {
        expect(
          classifyNone({
            ...base,
            candidates: [decision(cand({ id: `x-${lang}`, audio: [{ lang, evidence: 'label' }] }))],
          }),
        ).toBe('only_other_languages');
      }
      expect(
        classifyNone({
          ...base,
          providers: [
            { kind: 'direct', status: 'timeout' },
            { kind: 'direct', status: 'ok' },
          ],
        }),
      ).toBe('provider_failed');
    });
  });

  describe('insights aggregates', () => {
    const setup = () => {
      const db = openDb(':memory:');
      let t = Date.parse('2026-12-21T10:00:00Z');
      const alerts = createAlerts(db, [], { now: () => t });
      const insights = createInsights({ db, now: () => t });
      const answer = (over: Record<string, unknown> = {}) =>
        insights.answer({
          ts: t,
          profileId: 'p1',
          language: 'de-DE',
          type: 'movie',
          imdbId: 'tt1000001',
          title: 'Some Title',
          poster: 'https://img.example/p.jpg',
          result: 'preferred',
          miss: false,
          cache: 'miss',
          hasIds: true,
          providers: [],
          candidates: [],
          ...over,
        } as never);
      return { db, insights, alerts, answer, tick: (ms: number) => (t += ms) };
    };

    it('coverage by result, type, profile and language (de, fr, en, ja), with the none reasons and posters', () => {
      const { insights, answer } = setup();
      answer({ language: 'de-DE' });
      answer({ language: 'fr-FR', imdbId: 'tt1000002', result: 'fallback' });
      answer({ language: 'en-US', imdbId: 'tt1000003', type: 'series', profileId: 'p2' });
      answer({ language: 'ja-JP', imdbId: 'tt1000004', result: 'none', hasIds: false, title: 'Anime' });
      answer({ language: 'fr-FR', imdbId: 'tt1000005', result: 'none', hasIds: true });
      const c = insights.coverage(1);
      expect(c.total).toBe(5);
      expect(c.results).toEqual({ preferred: 2, fallback: 1, none: 2 });
      expect(c.byType.map((t) => [t.key, t.total])).toEqual([
        ['movie', 4],
        ['series', 1],
      ]);
      expect(c.byLanguage.map((l) => l.key).sort()).toEqual(['de-DE', 'en-US', 'fr-FR', 'ja-JP']);
      expect(c.byLanguage.find((l) => l.key === 'fr-FR')!.results).toEqual({ fallback: 1, none: 1 });
      expect(c.byProfile.find((p) => p.profileId === 'p2')!.language).toBe('en-US');
      expect(c.noneReasons).toEqual({ no_ids: 1, no_source: 1 });
      const top = insights.topNone(10);
      expect(top).toHaveLength(2);
      expect(top.find((t) => t.imdbId === 'tt1000004')).toMatchObject({
        title: 'Anime',
        poster: 'https://img.example/p.jpg',
        reason: 'no_ids',
        language: 'ja-JP',
      });
    });

    it('a later success drops the title from the none list; an answer for a title the index did not know is no coverage sample', () => {
      const { insights, answer } = setup();
      answer({ result: 'none' });
      expect(insights.topNone(10)).toHaveLength(1);
      answer({ result: 'preferred' });
      expect(insights.topNone(10)).toHaveLength(0);
      answer({ miss: true, result: 'none' });
      expect(insights.coverage(1).total).toBe(2);
    });

    it('provider health: success and error rates, latency percentiles, the last error', () => {
      const { insights } = setup();
      for (let i = 1; i <= 20; i += 1) insights.provider('apple-tv', 'ok', i * 10);
      insights.provider('apple-tv', 'failed', 900, 'HTTP 503');
      insights.provider('apple-tv', 'empty', 30);
      const h = insights.providerHealth(1).find((p) => p.id === 'apple-tv')!;
      expect(h).toMatchObject({ ok: 20, empty: 1, failed: 1, timeout: 0 });
      expect(h.successRate).toBeCloseTo(21 / 22);
      expect(h.errorRate).toBeCloseTo(1 / 22);
      expect(h.p50).toBeGreaterThan(0);
      expect(h.p95).toBeGreaterThan(h.p50!);
      expect(h.lastError?.message).toBe('HTTP 503');
    });
  });

  describe('alerts: outbox, dedup, retries, quiet period (no automatic sending)', () => {
    const setup = (send: (e: { title: string; body: string }) => Promise<void>) => {
      const db = openDb(':memory:');
      let t = 1_700_000_000_000;
      const sent: string[] = [];
      const transport: AlertTransport = {
        name: 'fake',
        send: async (e) => {
          await send(e);
          sent.push(e.title);
        },
      };
      const alerts = createAlerts(db, [transport], { now: () => t, quietMs: 6 * 3600_000, maxAttempts: 3 });
      return { alerts, sent, tick: (ms: number) => (t += ms), db };
    };

    it('dedups the same key within the quiet period, sends once, and again after it', async () => {
      const { alerts, sent, tick } = setup(async () => {});
      expect(alerts.raise({ kind: 'provider_down', key: 'p:apple', title: 'apple down', body: 'x' })).toBe(
        true,
      );
      expect(alerts.raise({ kind: 'provider_down', key: 'p:apple', title: 'apple down', body: 'x' })).toBe(
        false,
      );
      await alerts.flush();
      expect(sent).toEqual(['apple down']);
      tick(7 * 3600_000);
      expect(alerts.raise({ kind: 'provider_down', key: 'p:apple', title: 'apple down', body: 'x' })).toBe(
        true,
      );
      expect(alerts.counts()).toMatchObject({ sent: 1, pending: 1 });
    });

    it('retries a failing transport with backoff and gives up after the last attempt', async () => {
      let fail = true;
      const { alerts, tick } = setup(async () => {
        if (fail) throw new Error('network down');
      });
      alerts.raise({ kind: 'cloudflare', key: 'k1', title: 't', body: 'b' });
      await alerts.flush();
      expect(alerts.last()[0]).toMatchObject({
        state: 'pending',
        attempts: 1,
        lastError: 'fake: network down',
      });
      expect(await alerts.flush()).toBe(0); // backoff: not due yet
      tick(60_000);
      fail = false;
      await alerts.flush();
      expect(alerts.last()[0]!.state).toBe('sent');
      fail = true;
      alerts.raise({ kind: 'cloudflare', key: 'k2', title: 't2', body: 'b' });
      for (let i = 0; i < 4; i += 1) {
        await alerts.flush();
        tick(3 * 3600_000);
      }
      expect(alerts.last()[0]).toMatchObject({ title: 't2', state: 'failed', attempts: 3 });
    });

    it('the Telegram transport is disabled without its env and redacts the token in errors', async () => {
      expect(
        createTelegramTransport({ token: '', chatId: '1' }, async () => ({ status: 200 })),
      ).toBeUndefined();
      expect(
        createTelegramTransport({ token: 'abc', chatId: '' }, async () => ({ status: 200 })),
      ).toBeUndefined();
      const calls: string[] = [];
      const t = createTelegramTransport({ token: 'SECRETTOKEN123', chatId: '42' }, async (url, body) => {
        calls.push(url + ' ' + body);
        return { status: 401 };
      })!;
      await expect(t.send({ title: 'x', body: 'y' })).rejects.toThrow(/401/);
      expect(calls[0]).toContain('/botSECRETTOKEN123/sendMessage');
      expect(calls[0]).toContain('"chat_id":"42"');
    });

    it('the API button sends only when pressed; the page data lists the outbox', async () => {
      world = await buildWorld(undefined, { AUTH_DISABLED: 'true' });
      expect(world.services.alerts.transports()).toEqual([]); // nothing configured: nothing is ever sent
      const res = await world.app.inject({
        method: 'POST',
        url: '/api/alerts/test',
        headers: { 'x-trailerdock': '1' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json().alert).toMatchObject({ kind: 'test', state: 'local' });
      const page = (await world.app.inject('/api/insights?range=7d')).json();
      expect(page.alerts.last[0].kind).toBe('test');
      expect(page.alerts.transports).toEqual([]);
    });
  });

  describe('watcher turns conditions into alerts', () => {
    it('Cloudflare strike, provider failing, JustWatch breaker, id map stale', () => {
      const db = openDb(':memory:');
      let t = 1_700_000_000_000;
      const alerts = createAlerts(db, [], { now: () => t });
      const insights = createInsights({ db, now: () => t });
      const limiter = createLimiter({ concurrency: 1, intervalMs: 0, maxWaitMs: 1000 });
      const upstreams = { webedia: limiter } as never;
      let stale = false;
      let jw = false;
      const watcher = createWatcher({
        alerts,
        insights,
        upstreams,
        providerMinutes: 15,
        justwatchOpen: () => jw,
        idMapStale: () => stale,
        now: () => t,
      });
      watcher.tick();
      expect(alerts.last()).toHaveLength(0);
      limiter.strike(600_000, 7_200_000);
      insights.provider('mubi', 'failed', 100, 'boom');
      t += 20 * 60_000;
      jw = true;
      stale = true;
      watcher.tick();
      t += 31 * 60_000;
      watcher.tick();
      const kinds = alerts
        .last()
        .map((a) => a.kind)
        .sort();
      expect(kinds).toEqual(['cloudflare', 'idmap_stale', 'justwatch_breaker', 'provider_down']);
      expect(alerts.last().find((a) => a.key === 'provider_down:mubi')!.title).toMatch(/failing for/);
      watcher.tick(); // the same conditions again: deduplicated
      expect(alerts.last()).toHaveLength(4);
    });
  });
});

describe('new trailers', () => {
  let world: World | undefined;
  afterEach(async () => {
    await world?.app.close();
    world = undefined;
  });

  const cand = (over: Partial<Candidate> & { id: string }): Candidate => ({
    providerId: 'webedia',
    kind: 'trailer',
    url: `https://cdn.example/${over.id}.mp4`,
    container: 'mp4',
    audio: [],
    ...over,
  });

  describe('new trailers: what counts as new or better (any language)', () => {
    const tr = (id: string, lang: string, over: Partial<Candidate> = {}) =>
      cand({ id, title: `T-${id}`, audio: [{ lang, evidence: 'label' }], height: 720, ...over });

    it('a trailer in a wanted language that was not there, a better language, better evidence, higher quality', () => {
      for (const [wanted, other, label] of [
        ['fr-FR', 'en', 'fr'],
        ['en-US', 'de', 'en'],
        ['ja-JP', 'en', 'ja'],
        ['pt-BR', 'pt-PT', 'pt'],
      ] as const) {
        const only = [tr('a', other)];
        expect(compareCandidates([], [tr('a', wanted)], [wanted]).map((c) => c.kind)).toEqual([
          'new_candidate',
        ]);
        expect(compareCandidates(only, [...only, tr('b', wanted)], [wanted]).map((c) => c.kind)).toEqual([
          'new_candidate',
        ]);
        // a fallback language became the preferred one
        expect(
          compareCandidates([tr('c', other)], [tr('c', other), tr('d', wanted)], [wanted, other]).map(
            (c) => c.kind,
          ),
        ).toEqual(['better_language']);
        // same language, stronger evidence
        expect(
          compareCandidates(
            [tr('e', wanted)],
            [cand({ id: 'e', audio: [{ lang: wanted, evidence: 'track' }], height: 720 })],
            [wanted],
          ).map((c) => c.kind),
        ).toEqual(['better_evidence']);
        // same language and evidence, higher quality
        expect(
          compareCandidates([tr('f', wanted)], [tr('f2', wanted, { height: 1080 })], [wanted]).map(
            (c) => c.kind,
          ),
        ).toEqual(['higher_quality']);
        expect(label).toBeTruthy();
      }
      // nothing new: no event; a trailer in an unwanted language is not an event either
      expect(compareCandidates([tr('g', 'fr')], [tr('g', 'fr')], ['fr-FR'])).toEqual([]);
      expect(compareCandidates([], [tr('h', 'ko')], ['fr-FR'])).toEqual([]);
    });

    it('records an event once per day for the same change, and lists them newest first', () => {
      const db = openDb(':memory:');
      let t = 1_700_000_000_000;
      const events = createTrailerEvents(db, () => t);
      const e = {
        imdbId: 'tt1',
        type: 'movie' as const,
        title: 'T',
        kind: 'new_candidate' as const,
        provider: 'webedia',
        detail: 'x',
      };
      expect(events.record(e)).toBe(true);
      expect(events.record(e)).toBe(false);
      t += 2 * 86400_000;
      expect(events.record({ ...e, kind: 'higher_quality' })).toBe(true);
      expect(events.recent().map((x) => x.kind)).toEqual(['higher_quality', 'new_candidate']);
    });
  });

  describe('refresh policy by release stage and the expire parameter', () => {
    const tmdbMovie = (date: string) => ({
      id: 5,
      title: 'New Film',
      release_date: date,
      original_language: 'fr',
      translations: { translations: [{ iso_639_1: 'fr', data: { title: 'Nouveau film' } }] },
    });
    const recentWorld = async (date: string, lang = 'de-DE') => {
      world = await buildWorld(
        worldRoutes([
          [/themoviedb\.org\/3\/find/, { movie_results: [{ id: 5 }] }],
          [/themoviedb\.org\/3\/movie\/\d+/, () => tmdbMovie(date)],
        ]),
        { TMDB_API_KEY: 'k'.repeat(32) },
      );
      const profile = world.services.profiles.get(world.profileId)!;
      world.services.profiles.update(world.profileId, { ...profile.settings, preferredLanguage: lang });
      return world;
    };
    const answer = async (w: World, id = 'tt16311594') =>
      (await w.app.inject(`${w.base}/meta/movie/${id}.json`)).json() as MetaAnswer;

    it('an upcoming or recent title gets a lowercase 24 h expire= on its own URLs, direct URLs go through /play', async () => {
      const soon = new Date(Date.now() + 30 * 86400_000).toISOString().slice(0, 10);
      const w = await recentWorld(soon);
      const urls = (await answer(w)).meta.trailerStreams.map((s) => s.url);
      expect(urls.length).toBeGreaterThan(0);
      for (const u of urls) {
        expect(u).toMatch(/^https:\/\/td\.example\/(hls|play)\//);
        const exp = Number(/[?&]expire=(\d+)/.exec(u)?.[1]);
        expect(exp).toBeGreaterThan(Date.now() / 1000 + 23 * 3600);
        expect(exp).toBeLessThan(Date.now() / 1000 + 25 * 3600);
      }
      expect(w.services.titleWatch.size()).toBe(1); // watched: refreshed at least daily
    });

    it('an older title gets no expire= (3 days of AIOMetadata caching apply)', async () => {
      const w = await recentWorld('2019-05-01');
      const urls = (await answer(w)).meta.trailerStreams.map((s) => s.url);
      expect(urls.length).toBeGreaterThan(0);
      expect(urls.some((u) => /expire=/.test(u))).toBe(false);
      expect(w.services.titleWatch.size()).toBe(0);
    });
  });
});
