import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { fingerprint } from '../src/answer.js';
import { readPerf } from '../src/metrics.js';
import { DEFAULT_ENABLED_PROVIDERS } from '../src/providers/index.js';
import type { Settings } from '../src/settings/schema.js';
import { buildWorld, type MetaAnswer, type World, worldRoutes } from './helpers/world.js';
import { RateLimitWaitError } from '../src/net/limiter.js';
import type { Candidate, TrailerProvider } from '../src/providers/types.js';
import { keepWhatWasComplete, type ProviderOutcome } from '../src/resolve.js';
import { createSeeder, regionOf, startSeeding } from '../src/indexer/seeding.js';
import { createTmdbIds } from '../src/ids/tmdb.js';
import { createHttp } from '../src/net/http.js';
import { fakeFetch } from './helpers/fake-fetch.js';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { ID_COLUMNS } from '../src/ids/idmap.js';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadEnv } from '../src/config/env.js';
import { startIndexClient } from '../src/indexer/client.js';
import { createServices } from '../src/services.js';

describe('the index on the request path', () => {
  const INDEX = {};

  let world: World;
  afterEach(async () => {
    await world?.app.close();
  });

  /** Resolves the test titles' ids once (Cinemeta lands in the cache), as a click would. */
  const known = (w: World) =>
    Promise.all(['tt15398776', 'tt16311594', 'tt33764258'].map((id) => w.services.ids(id, 'movie')));

  const get = async (w: World, id: string, type = 'movie') => {
    const res = await w.app.inject(`${w.base}/meta/${type}/${id}.json`);
    return { res, body: res.json() as MetaAnswer };
  };
  /** Delivers the buffered notes to the (inline) indexer and runs everything it queued. */
  const settle = async (w: World) => {
    await w.services.index!.deliver();
    await w.services.scheduler.drain();
    await w.services.index!.deliver();
  };
  const patch = (w: World, change: Partial<Settings>) => {
    const profile = w.services.profiles.get(w.profileId)!;
    w.services.profiles.update(w.profileId, { ...profile.settings, ...change });
  };
  const queued = (w: World) =>
    w.services.db.prepare('SELECT imdb_id, priority FROM bg_queue ORDER BY priority, enqueued_at').all() as {
      imdb_id: string;
      priority: number;
    }[];

  describe('index answers', () => {
    it('a miss is an empty 200 and the title is queued at priority 0', async () => {
      world = await buildWorld(worldRoutes(), INDEX, {}, { settle: false });
      await known(world);
      const calls = world.fake.calls.length;
      const { res, body } = await get(world, 'tt15398776');
      expect(res.statusCode).toBe(200);
      expect(body.meta.trailerStreams).toEqual([]);
      expect(res.headers['x-index']).toBe('miss');
      expect(world.fake.calls.length).toBe(calls);
      await world.services.index!.deliver();
      expect(queued(world)).toEqual([{ imdb_id: 'tt15398776', priority: 0 }]);
      expect(world.services.history.count()).toBe(0);
    });

    it('after the indexer ran, a hit makes no network call and has the trailers', async () => {
      world = await buildWorld(worldRoutes(), INDEX, {}, { settle: false });
      await known(world);
      await get(world, 'tt15398776');
      await settle(world);
      expect(queued(world)).toEqual([]);
      const before = world.fake.calls.length;
      expect(before).toBeGreaterThan(0);
      const { res, body } = await get(world, 'tt15398776');
      expect(res.headers['x-index']).toBe('hit');
      expect(body.meta.trailerStreams[0]!.url).toMatch(/play-edge\.itunes\.apple\.com.*cc=DE/);
      expect(body.meta.trailerStreams[0]!.title).toBe('Trailer · DE · Apple TV');
      expect(world.fake.calls.length).toBe(before);
      // A requested title leaves a history row with the decision log.
      const [row] = world.services.history.list().items;
      expect(row).toMatchObject({ imdbId: 'tt15398776', result: 'preferred' });
      expect(world.services.history.get(row!.id)!.log).toContain('provider apple-tv');
      // the meta route is recorded in the baseline, misses counted
      world.services.metrics.flush();
      const perf = readPerf(world.services.db, 1);
      expect(perf.meta.requests).toBe(2);
      expect(perf.misses.interactive).toMatchObject({ requests: 2, misses: 1 });
    });

    it('serves our trimmed HLS from the index: the token is stored by the indexer, the master is built', async () => {
      world = await buildWorld(worldRoutes(), INDEX, {}, { settle: false });
      await known(world);
      await get(world, 'tt16311594');
      await settle(world);
      const { body } = await get(world, 'tt16311594');
      const url = body.meta.trailerStreams[0]!.url;
      expect(url).toMatch(/^https:\/\/td\.example\/hls\/[A-Za-z0-9_-]{22}\.m3u8$/);
      const served = await world.app.inject(new URL(url).pathname);
      expect(served.statusCode).toBe(200);
      expect(served.body).toContain('LANGUAGE="de"');
      expect(served.body).not.toMatch(/LANGUAGE="en/);
    });

    it('counts an unknown title as a miss, never as an error, and keeps statistics out of the request path', async () => {
      world = await buildWorld(worldRoutes(), INDEX, {}, { settle: false });
      await known(world);
      const writes: string[] = [];
      const { db } = world.services;
      const exec = db.exec.bind(db);
      db.exec = (sql: string) => {
        writes.push(sql);
        return exec(sql);
      };
      // Prepared statements too (the ones made at start-up as well): every statement shares one prototype.
      const statements = Object.getPrototypeOf(db.prepare('SELECT 1')) as {
        run: (this: { sourceSQL: string }, ...args: unknown[]) => unknown;
      };
      const run = statements.run;
      statements.run = function (this: { sourceSQL: string }, ...args: unknown[]) {
        writes.push(this.sourceSQL);
        return run.apply(this, args);
      };
      const historyBefore = world.services.history.count();
      try {
        for (const id of ['tt0000001', 'tt0000002', 'tt0000003']) {
          const { res } = await get(world, id);
          expect(res.statusCode).toBe(200);
        }
      } finally {
        statements.run = run;
      }
      expect(writes).toEqual([]);
      expect(world.services.history.count()).toBe(historyBefore);
      expect(world.services.db.prepare('SELECT COUNT(*) AS n FROM idx_titles').get()).toEqual({ n: 0 });
      await world.services.index!.deliver();
      expect(world.services.db.prepare('SELECT COUNT(*) AS n FROM idx_titles').get()).toEqual({ n: 3 });
    });

    it('an unreadable index is an empty 200; unknown profile and malformed id are 404', async () => {
      world = await buildWorld(worldRoutes(), INDEX, {}, { settle: false });
      await known(world);
      world.services.readDb.exec('DROP TABLE idx_answers');
      const { res, body } = await get(world, 'tt15398776');
      expect(res.statusCode).toBe(200);
      expect(body.meta.trailerStreams).toEqual([]);
      expect((await world.app.inject('/p/doesnotexist1/meta/movie/tt1234567.json')).statusCode).toBe(404);
      expect((await world.app.inject(`${world.base}/meta/movie/nope.json`)).statusCode).toBe(404);
    });
  });

  describe('freshness and settings', () => {
    it('serves a stale answer and queues the title at priority 1', async () => {
      world = await buildWorld(worldRoutes(), INDEX, {}, { settle: false });
      await known(world);
      await get(world, 'tt15398776');
      await settle(world);
      world.services.db.prepare('UPDATE idx_answers SET fresh_until = 1').run();
      const { res, body } = await get(world, 'tt15398776');
      expect(res.headers['x-index']).toBe('stale');
      expect(body.meta.trailerStreams.length).toBeGreaterThan(0);
      await world.services.index!.deliver();
      expect(queued(world)).toEqual([{ imdb_id: 'tt15398776', priority: 1 }]);
    });

    it('keeps serving the old answer after a settings change until the indexer rebuilt it (local selection only)', async () => {
      world = await buildWorld(worldRoutes(), INDEX, {}, { settle: false });
      await known(world);
      await get(world, 'tt33764258');
      await settle(world);
      const first = (await get(world, 'tt33764258')).body.meta.trailerStreams;
      expect(first.length).toBeGreaterThanOrEqual(3);
      patch(world, { maxTrailers: 1 });
      const calls = world.fake.calls.length;
      const during = await get(world, 'tt33764258');
      expect(during.res.headers['x-index']).toBe('settings');
      expect(during.body.meta.trailerStreams).toEqual(first);
      await world.services.index!.deliver();
      const after = await get(world, 'tt33764258');
      expect(after.res.headers['x-index']).toBe('hit');
      expect(after.body.meta.trailerStreams).toHaveLength(1);
      expect(world.fake.calls.length).toBe(calls);
      expect(queued(world)).toEqual([]);
    });

    it('a profile change rebuilds every published answer of the profile', async () => {
      world = await buildWorld(worldRoutes(), INDEX, {}, { settle: false });
      await known(world);
      for (const id of ['tt15398776', 'tt33764258']) await get(world, id);
      await settle(world);
      patch(world, { maxTrailers: 1 });
      await world.services.index!.indexer!.republishProfile(world.profileId);
      const print = fingerprint(world.services.profiles.get(world.profileId)!.settings, 'https://td.example');
      const rows = world.services.db.prepare('SELECT fingerprint FROM idx_answers').all() as {
        fingerprint: string;
      }[];
      expect(rows.length).toBe(2);
      expect(rows.every((r) => r.fingerprint === print)).toBe(true);
    });

    it('enabling a provider that was never fetched sends the title to the indexer instead of publishing a hole', async () => {
      world = await buildWorld(worldRoutes(), INDEX, {}, { settle: false });
      await known(world);
      await get(world, 'tt15398776');
      await settle(world);
      patch(world, { enabledProviders: [...DEFAULT_ENABLED_PROVIDERS, 'plex'] });
      await get(world, 'tt15398776');
      await world.services.index!.deliver();
      expect(queued(world)).toEqual([{ imdb_id: 'tt15398776', priority: 1 }]);
    });
  });

  describe('candidates without a published answer', () => {
    it('selects on the request path from the stored candidates (CPU only) and the indexer stores the tokens', async () => {
      world = await buildWorld(worldRoutes(), INDEX, {}, { settle: false });
      await known(world);
      await get(world, 'tt16311594');
      await settle(world);
      const before = world.fake.calls.length;
      world.services.db.prepare('DELETE FROM idx_answers').run();
      world.services.db.prepare('DELETE FROM tokens').run();
      const { res, body } = await get(world, 'tt16311594');
      expect(res.headers['x-index']).toBe('computed');
      expect(body.meta.trailerStreams[0]!.url).toMatch(/\/hls\/[A-Za-z0-9_-]{22}\.m3u8$/);
      expect(world.fake.calls.length).toBe(before);
      // the request wrote nothing; the note carries the tokens to the indexer
      expect(world.services.db.prepare('SELECT COUNT(*) AS n FROM tokens').get()).toEqual({ n: 0 });
      await world.services.index!.deliver();
      expect(
        Number((world.services.db.prepare('SELECT COUNT(*) AS n FROM tokens').get() as { n: number }).n),
      ).toBeGreaterThan(0);
      expect((await world.app.inject(new URL(body.meta.trailerStreams[0]!.url).pathname)).statusCode).toBe(
        200,
      );
    });
  });
});

describe('indexer runs', () => {
  const candidate = (id: string, lang: string): Candidate => ({
    id,
    providerId: 'mubi',
    kind: 'trailer',
    url: `https://cdn.example/${id}.mp4`,
    container: 'mp4',
    height: 1080,
    audio: [{ lang, evidence: 'track', isDefault: true }],
  });

  let world: World | undefined;
  afterEach(async () => {
    await world?.app.close();
    world = undefined;
  });

  /** A provider that asks two languages one request each; `fail` decides which request the limiter refuses. */
  function stubProvider(
    fail: { de?: boolean; en?: boolean },
    reason: 'queue' | 'paused' | 'budget' = 'queue',
  ): TrailerProvider {
    return {
      id: 'mubi',
      label: 'Stub',
      kind: 'direct',
      standalone: true,
      supports: () => true,
      async fetch(ctx) {
        const out: Candidate[] = [];
        let failed = 0;
        for (const lang of ['de', 'en'] as const) {
          try {
            await ctx.http.getText(`https://stub.example/${lang}`, {
              limiter: async (run) => {
                if (fail[lang]) throw new RateLimitWaitError('refused', reason);
                return run();
              },
            });
            out.push(candidate(`${lang}-1`, lang));
          } catch {
            failed += 1;
          }
        }
        if (failed) ctx.partial(`stub: ${failed} of 2 language requests failed`);
        return out;
      },
    };
  }

  async function stubWorld(
    fail: { de?: boolean; en?: boolean },
    reason: 'queue' | 'paused' | 'budget' = 'queue',
  ): Promise<World> {
    const provider = stubProvider(fail, reason);
    const w = await buildWorld(
      [[/stub\.example/, () => 'ok'], ...worldRoutes()],
      {},
      { registry: { providers: [provider], info: [] } },
      { settle: false },
    );
    const profile = w.services.profiles.get(w.profileId)!;
    w.services.profiles.update(w.profileId, {
      ...profile.settings,
      enabledProviders: ['mubi'],
      fallbackEnabled: true,
      fallbackLanguages: ['en-US'],
    });
    return w;
  }

  const stored = (w: World, imdbId: string) =>
    w.services.index!.indexer!.reader.candidates(imdbId, 'movie').find((r) => r.providerId === 'mubi')
      ?.outcome;

  const warm = (w: World) =>
    w.services.resolver.warm(
      { profileId: w.profileId, imdbId: 'tt15398776', type: 'movie' },
      { awaitStale: true },
    );

  describe('a request the limiter refused defers the title', () => {
    it('is deferred, not failed or partial: nothing is cached or stored for the provider', async () => {
      world = await stubWorld({ en: true });
      expect(await warm(world)).toBe('deferred');
      expect(
        world.services.db.prepare("SELECT COUNT(*) AS n FROM kv WHERE key LIKE 'prov:mubi:%'").get(),
      ).toEqual({ n: 0 });
      // and a later run without refusals completes it
      world.services.registry.providers[0] = stubProvider({});
      expect(await warm(world)).toBe('warmed');
    });

    it('a pause is a block (degraded, retried after hours); a used-up daily budget of a core host waits for the next UTC day', async () => {
      world = await stubWorld({ en: true }, 'paused');
      expect(await warm(world)).toBe('degraded');
      await world.app.close();
      world = await stubWorld({ en: true }, 'budget');
      expect(await warm(world)).toBe('waiting');
      // a core host at its cap holds back a person's title too
      expect(
        await world.services.resolver.warm(
          { profileId: world.profileId, imdbId: 'tt15398776', type: 'movie' },
          { awaitStale: true, fragile: true },
        ),
      ).toBe('waiting');
    });
  });

  describe("JustWatch's used-up daily budget", () => {
    it('holds back a title a person asked for only; catalogue work is done with a final answer', async () => {
      world = await stubWorld({});
      const ids = world.services.ids;
      const start = ids.start.bind(ids);
      vi.spyOn(ids, 'start').mockImplementation((...args) => {
        const staged = start(...args);
        return { ...staged, done: staged.done.then((r) => ({ ...r, budgetBlocked: true })) };
      });
      expect(await warm(world)).toBe('warmed');
      const item = { profileId: world.profileId, imdbId: 'tt15398776', type: 'movie' as const };
      expect(await world.services.resolver.warm(item, { awaitStale: true, fragile: true })).toBe('waiting');
      const indexer = world.services.index!.indexer!;
      expect(await indexer.index({ ...item, priority: 2 })).toBe('warmed');
      expect(await indexer.index({ ...item, priority: 1 })).toBe('waiting');
      expect(indexer.reader.answer(world.profileId, item.imdbId, 'movie')!.provisional).toBe(false);
    });
  });

  describe('a partial refresh does not overwrite a complete answer', () => {
    it('1 of 2 language requests failed: the stored row keeps the other language and stays complete', async () => {
      world = await stubWorld({});
      const w = world;
      const item = { profileId: w.profileId, imdbId: 'tt15398776', type: 'movie' as const };
      await w.services.index!.indexer!.index(item);
      expect(
        stored(w, 'tt15398776')
          ?.candidates.map((c) => c.id)
          .sort(),
      ).toEqual(['de-1', 'en-1']);

      // a refresh in which the English request fails (a plain failure, not a limiter refusal)
      const failing = stubProvider({});
      failing.fetch = async (ctx) => {
        ctx.partial('stub: 1 of 2 language requests failed');
        return [candidate('de-1', 'de')];
      };
      w.services.registry.providers[0] = failing;
      w.services.db.prepare("DELETE FROM kv WHERE key LIKE 'prov:mubi:%'").run();
      await w.services.index!.indexer!.index(item);
      const row = stored(w, 'tt15398776')!;
      expect(row.candidates.map((c) => c.id).sort()).toEqual(['de-1', 'en-1']);
      expect(row.partial).toBeUndefined();
    });

    it('keepWhatWasComplete merges only over a complete previous answer', () => {
      const base = { durationMs: 1, notes: [], at: 1 };
      const complete: ProviderOutcome = {
        ...base,
        status: 'ok',
        candidates: [candidate('a', 'de'), candidate('b', 'en')],
      };
      const partial: ProviderOutcome = {
        ...base,
        status: 'ok',
        partial: true,
        candidates: [candidate('a', 'de')],
      };
      expect(keepWhatWasComplete(complete, partial).candidates.map((c) => c.id)).toEqual(['a', 'b']);
      expect(keepWhatWasComplete({ ...complete, partial: true }, partial)).toBe(partial);
      expect(keepWhatWasComplete(undefined, partial)).toBe(partial);
      expect(keepWhatWasComplete(complete, complete)).toBe(complete);
    });

    it('a failed run never replaces a good stored answer', async () => {
      world = await buildWorld(worldRoutes(), {}, {}, { settle: false });
      const w = world;
      await w.services.ids('tt15398776', 'movie');
      await w.app.inject(`${w.base}/meta/movie/tt15398776.json`);
      await w.services.index!.deliver();
      await w.services.scheduler.drain();
      const outcomeOf = (id: string) =>
        (
          w.services.db
            .prepare("SELECT outcome FROM idx_candidates WHERE imdb_id = 'tt15398776' AND provider_id = ?")
            .get(id) as { outcome: string }
        ).outcome;
      const good = outcomeOf('apple-tv');
      expect(JSON.parse(good).status).toBe('ok');
      w.services.index!.indexer!.store('tt15398776', 'movie', {
        runs: [
          {
            providerId: 'apple-tv',
            languages: ['de-DE'],
            outcome: {
              status: 'failed',
              candidates: [],
              error: 'boom',
              durationMs: 1,
              notes: [],
              at: Date.now(),
            },
          },
        ],
      });
      expect(outcomeOf('apple-tv')).toBe(good);
    });
  });
});

describe('daily seeding', () => {
  let world: World | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    await world?.app.close();
    world = undefined;
  });

  const memoryStore = () => {
    const kv = new Map<string, unknown>();
    const store = {
      get: <T>(key: string) => (kv.has(key) ? { value: kv.get(key) as T } : undefined),
      set: (key: string, value: unknown) => void kv.set(key, value),
    };
    return { kv, store };
  };

  describe('seeding sources', () => {
    it('with a TMDB key: popular, upcoming and trending titles of the profile region are queued once, mapped through the id map; known titles are left alone', async () => {
      expect([regionOf('de-DE'), regionOf('pt-BR'), regionOf('fr'), regionOf('xx')]).toEqual([
        'DE',
        'BR',
        'FR',
        'US',
      ]);
      world = await buildWorld(worldRoutes(), {}, {}, { settle: false });
      const w = world;
      const asked: string[] = [];
      const http = createHttp(
        fakeFetch([
          [
            /api\.themoviedb\.org\/3\/(trending\/movie\/week|movie\/popular|movie\/upcoming)/,
            (url: string) => {
              asked.push(url);
              return { results: [{ id: 872585 }, { id: 1368337 }, { id: 31337 }] };
            },
          ],
          [/api\.themoviedb\.org\/3\/(trending\/tv|tv\/)/, () => ({ results: [{ id: 95396 }] })],
        ]).fetch,
      );
      const seeder = createSeeder({
        db: w.services.db,
        http,
        profiles: w.services.profiles,
        scheduler: w.services.scheduler,
        idMap: w.services.idMap,
        tmdb: createTmdbIds({ http, apiKey: 'k' }),
      });
      // one title already has a published answer for the profile
      w.services.db
        .prepare(
          `INSERT INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, reason, trailers, built_at, fresh_until, provisional)
           VALUES (?, 'tt15398776', 'movie', 'x', '{}', 'none', '', 0, 1, 1, 0)`,
        )
        .run(w.profileId);
      const result = await seeder.run();
      expect(result).toMatchObject({ source: 'tmdb', found: 3 }); // two movies and the series; 31337 is not in the map
      expect(result.queued).toBe(2);
      expect(asked.every((u) => /region=DE|trending/.test(u))).toBe(true);
      const queued = w.services.db.prepare('SELECT imdb_id, priority FROM bg_queue ORDER BY imdb_id').all();
      expect(queued).toEqual([
        { imdb_id: 'tt11280740', priority: 2 },
        { imdb_id: 'tt33764258', priority: 2 },
      ]);
      expect((await seeder.run()).queued).toBe(0); // nothing new the second time
    });

    it('without a key, Cinemeta’s top lists are the source', async () => {
      world = await buildWorld(worldRoutes(), {}, {}, { settle: false });
      const w = world;
      const http = createHttp(
        fakeFetch([
          [/catalog\/movie\/top/, () => ({ metas: [{ id: 'tt33764258' }, { id: 'broken' }] })],
          [/catalog\/series\/top/, () => ({ metas: [{ id: 'tt11280740' }] })],
        ]).fetch,
      );
      const seeder = createSeeder({
        db: w.services.db,
        http,
        profiles: w.services.profiles,
        scheduler: w.services.scheduler,
        idMap: w.services.idMap,
      });
      const result = await seeder.run();
      expect(result.source).toBe('cinemeta');
      expect(result.queued).toBe(2);
    });
  });

  describe('seeding schedule', () => {
    it('runs once per UTC day, never in the warm-run window, and tries again after a failure', async () => {
      const { kv, store } = memoryStore();
      let t = Date.parse('2026-12-22T21:00:00Z'); // the window
      let runs = 0;
      let fail = true;
      const seeder = {
        run: async () => {
          runs += 1;
          if (fail) throw new Error('TMDB down');
          return { source: 'tmdb' as const, found: 3, queued: 0 };
        },
      };
      const logs: string[] = [];
      const stop = startSeeding(seeder as never, {
        store,
        log: (l) => logs.push(l),
        now: () => t,
        firstAfterMs: 5,
        everyMs: 20,
      });
      await new Promise((r) => setTimeout(r, 60));
      expect(runs).toBe(0); // the window
      t = Date.parse('2026-12-22T04:00:00Z');
      await vi.waitFor(() => expect(runs).toBeGreaterThan(0));
      fail = false;
      await vi.waitFor(() => expect(kv.get('seed:last')).toBe('2026-12-22'));
      const done = runs;
      await new Promise((r) => setTimeout(r, 80));
      expect(runs).toBe(done); // once a day
      stop();
    });

    it('seeding that found nothing (an outage, no id map yet) is tried again at the next tick', async () => {
      const { kv, store } = memoryStore();
      let runs = 0;
      const seeder = {
        run: async () => ({ source: 'tmdb' as const, found: runs++ === 0 ? 0 : 5, queued: 0 }),
      };
      const stop = startSeeding(seeder as never, {
        store,
        log: () => {},
        now: () => Date.parse('2026-12-22T04:00:00Z'),
        firstAfterMs: 5,
        everyMs: 20,
      });
      await vi.waitFor(() => expect(kv.get('seed:last')).toBe('2026-12-22'));
      expect(runs).toBe(2);
      stop();
    });
  });
});

describe('worker thread', () => {
  /**
   * The real thing once: the worker thread built from the sources, the serving thread's read-only connection, and the messages
   * between them (a refetch becomes a work-list row, a played token gets its `last_used` written by the worker).
   */
  const root = join(import.meta.dirname, '..');
  // Inside the project so the build finds node_modules; `node_modules/.cache` is ignored by git.
  const build = join(root, 'node_modules', '.cache', 'trailerdock-worker-test');
  let data: string;

  beforeAll(() => {
    mkdirSync(build, { recursive: true });
    execFileSync(
      process.execPath,
      [
        join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
        '-p',
        'tsconfig.build.json',
        '--outDir',
        build,
      ],
      { cwd: root, stdio: 'pipe' },
    );
    data = mkdtempSync(join(tmpdir(), 'td-worker-'));
  }, 180_000);

  afterAll(() => {
    rmSync(data, { recursive: true, force: true });
    rmSync(build, { recursive: true, force: true });
  });

  describe('bundled id map', () => {
    it('ID_MAP_REFRESH=false still loads the snapshot of the image into an empty database, and downloads nothing', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'td-bundle-'));
      const bundle = mkdtempSync(join(tmpdir(), 'td-bundle-files-'));
      try {
        const header = ['imdb', 'type', ...ID_COLUMNS].join('\t');
        const line = [
          'tt0000001',
          'movie',
          ...ID_COLUMNS.map((c) => (c === 'allocine' ? '172175' : '')),
        ].join('\t');
        const gz = gzipSync(Buffer.from(`${header}\n${line}\n`));
        writeFileSync(join(bundle, 'idmap.tsv.gz'), gz);
        writeFileSync(
          join(bundle, 'manifest.json'),
          JSON.stringify({
            schema: 1,
            built_at: '2026-12-21T13:48:04.111Z',
            rows: 1,
            column_counts: Object.fromEntries(ID_COLUMNS.map((c) => [c, c === 'allocine' ? 1 : 0])),
            sha256: createHash('sha256').update(gz).digest('hex'),
            bytes: gz.length,
          }),
        );
        const env = {
          ...process.env,
          LOG_LEVEL: 'silent',
          DATA_DIR: dir,
          PUBLIC_URL: 'https://td.example',
          ID_MAP_REFRESH: 'false',
          IDMAP_BUNDLE_DIR: bundle,
          // a download attempt would fail loudly: nothing may be fetched
          IDMAP_URL: 'https://127.0.0.1:9/idmap.tsv.gz',
          INDEX_SEED: 'false',
          JUSTWATCH_APPLE_FALLBACK: 'false',
          FILMSTARTS_AUTOCOMPLETE: 'false',
        };
        const services = createServices(loadEnv(env), { role: 'main' });
        services.profiles.ensureDefault();
        const lines: string[] = [];
        const client = startIndexClient(services, {
          log: (l) => lines.push(l),
          warmRun: () => false,
          worker: { file: join(build, 'indexer', 'worker.js'), env },
        });
        try {
          await vi.waitFor(
            () => {
              const n = services.readDb.prepare('SELECT COUNT(*) AS n FROM idmap').get() as { n: number };
              expect(n.n).toBe(1);
            },
            { timeout: 20_000, interval: 100 },
          );
        } finally {
          await client.stop();
        }
        expect(lines.filter((l) => /id map (refresh )?failed|bundled id map not loaded/.test(l))).toEqual([]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
        rmSync(bundle, { recursive: true, force: true });
      }
    }, 120_000);
  });

  describe('worker thread and read-only connection', () => {
    it('the serving thread reads read-only, the worker writes what it is told, and nothing is lost on stop', async () => {
      const env = {
        ...process.env,
        LOG_LEVEL: 'silent',
        DATA_DIR: data,
        PUBLIC_URL: 'https://td.example',
        ID_MAP_REFRESH: 'false',
        INDEX_SEED: 'false',
        JUSTWATCH_APPLE_FALLBACK: 'false',
        FILMSTARTS_AUTOCOMPLETE: 'false',
      };
      const services = createServices(loadEnv(env), { role: 'main' });
      const profile = services.profiles.ensureDefault({ preferredLanguage: 'de-DE' });
      const lines: string[] = [];
      // The serving thread's connection for reads cannot write, and its write connection gives up quickly on a lock.
      expect(services.readDb).not.toBe(services.db);
      expect(() =>
        services.readDb.exec("INSERT INTO kv (key, value, fresh_until, expires_at) VALUES ('x', '1', 1, 2)"),
      ).toThrow(/readonly/i);
      expect(services.db.prepare('PRAGMA busy_timeout').get()).toMatchObject({ timeout: 50 });

      const token = services.tokens.issue('play', {
        providerId: 'apple-tv',
        candidateId: 'c1',
        imdbId: 'tt1000001',
        type: 'movie',
        languages: ['de-DE'],
      });
      const lastUsed = () =>
        (
          services.readDb.prepare('SELECT last_used FROM tokens WHERE id = ?').get(token) as {
            last_used: number;
          }
        ).last_used;
      const issuedAt = lastUsed();

      const client = startIndexClient(services, {
        log: (line) => lines.push(line),
        warmRun: () => false,
        worker: { file: join(build, 'indexer', 'worker.js'), env },
      });
      try {
        // a refetch message: the worker puts the title into its work list (one row per profile)
        client.refetch('tt1000001', 'movie');
        await vi.waitFor(
          () => {
            const rows = services.readDb.prepare('SELECT profile_id, priority FROM bg_queue').all();
            expect(rows).toEqual([{ profile_id: profile.id, priority: 0 }]);
          },
          { timeout: 20_000, interval: 100 },
        );
        // a played token: the serving thread only remembers it, the worker writes `last_used`
        await new Promise((r) => setTimeout(r, 20));
        expect(services.tokens.resolve('play', token)).toBeTruthy();
        client.touchTokens(services.tokens.takeTouched());
        await vi.waitFor(() => expect(lastUsed()).toBeGreaterThan(issuedAt), {
          timeout: 20_000,
          interval: 100,
        });
      } finally {
        await client.stop();
      }
      expect(lines.filter((l) => /crashed|indexer error/.test(l))).toEqual([]);
    }, 120_000);
  });
});
