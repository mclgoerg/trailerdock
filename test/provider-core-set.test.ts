import { afterEach, describe, expect, it } from 'vitest';
import { buildAnswer, type IndexedRun } from '../src/answer.js';
import { createCounters } from '../src/counters.js';
import { createCachedLookup, createStore } from '../src/cache/store.js';
import { openDb } from '../src/db/index.js';
import { createIdResolver } from '../src/ids/resolve-ids.js';
import { createScheduler, PRIORITY, type RunOutcome } from '../src/indexer/scheduler.js';
import { createHttp } from '../src/net/http.js';
import { RateLimitWaitError } from '../src/net/limiter.js';
import { coreProviders, defaultCoreFor } from '../src/providers/tier.js';
import { fingerprint } from '../src/answer.js';
import { settingsSchema } from '../src/settings/schema.js';
import type { Candidate } from '../src/providers/types.js';
import type { ProviderOutcome } from '../src/resolve.js';
import { fakeFetch } from './helpers/fake-fetch.js';
import { probeHlsMaster } from '../src/providers/hls-probe.js';
import { selectTrailers } from '../src/selection/select.js';
import { buildWorld, MEDIA, worldRoutes, type MetaAnswer, type World } from './helpers/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.app.close();
  world = undefined;
});

const NOW = Date.parse('2026-12-22T10:00:00Z');

const candidate = (providerId: string): Candidate => ({
  id: `${providerId}-1`,
  providerId,
  kind: 'trailer',
  url: `https://cdn.example/${providerId}.mp4`,
  container: 'mp4',
  height: 1080,
  audio: [{ lang: 'de', evidence: 'track', isDefault: true }],
});

const ok = (providerId: string, extra: Partial<ProviderOutcome> = {}): ProviderOutcome => ({
  status: 'ok',
  candidates: [candidate(providerId)],
  durationMs: 5,
  notes: [],
  at: NOW,
  ...extra,
});

const meta = (id: string) => ({ id, label: id, kind: 'direct' as const });

/** An answer built from the given runs for a German profile (the world's default one). */
async function answerFrom(
  runs: IndexedRun[],
  extra: { idsError?: string; optionalSkipped?: string[]; coreOverrides?: Record<string, boolean> } = {},
) {
  world ??= await buildWorld(worldRoutes(), {});
  const stored = world.services.profiles.get(world.profileId)!;
  const { coreOverrides, ...rest } = extra;
  const profile = coreOverrides
    ? { ...stored, settings: settingsSchema.parse({ ...stored.settings, coreOverrides }) }
    : stored;
  return buildAnswer({
    profile,
    imdbId: 'tt15398776',
    type: 'movie',
    runs,
    publicUrl: 'https://td.example',
    tokens: world.services.tokens,
    now: NOW,
    ...rest,
  });
}

const core = (settings: object) => [...coreProviders(settingsSchema.parse(settings))].sort();

describe('the core set depends on the language (default table)', () => {
  it('the core set per language (default table): the table and coreProviders agree', () => {
    const table: [string, string[]][] = [
      ['de-DE', ['apple-tv', 'mubi', 'plex', 'webedia']],
      ['fr-FR', ['apple-tv', 'plex', 'webedia']],
      ['es-ES', ['apple-tv', 'plex', 'webedia']],
      ['it-IT', ['apple-tv', 'plex']], // ComingSoon is optional
      ['pl-PL', ['apple-tv', 'filmweb']], // IVA has no Polish
      ['pt-BR', ['apple-tv', 'mubi', 'webedia']],
      ['tr-TR', ['apple-tv', 'webedia']],
      ['en-US', ['apple-tv', 'plex']],
      ['nl-NL', ['apple-tv', 'plex']],
      ['ja-JP', ['apple-tv']],
      ['ko-KR', ['apple-tv']], // a language the table does not list gets the fallback set
    ];
    for (const [language, expected] of table) {
      expect(core({ preferredLanguage: language }), language).toEqual(expected);
      expect([...defaultCoreFor(language)].sort(), language).toEqual(expected);
    }
  });

  it('the generic addon, JustWatch and the fallback packs are never core by default', () => {
    for (const language of ['de-DE', 'fr', 'it', 'pl', 'en'])
      for (const id of ['stremio-addon', 'itunes', 'ecartelera', 'mediathek', 'ard', 'moviejones', 'kinode'])
        expect(core({ preferredLanguage: language })).not.toContain(id);
  });
});

describe('a profile can change what is core', () => {
  it('de with Webedia set to optional: the set shrinks, only the deviation is stored', () => {
    const settings = settingsSchema.parse({ preferredLanguage: 'de-DE', coreOverrides: { webedia: false } });
    expect(settings.coreOverrides).toEqual({ webedia: false });
    expect(core(settings)).toEqual(['apple-tv', 'mubi', 'plex']);
    // an override that equals the language default is not stored
    const same = settingsSchema.parse({
      preferredLanguage: 'de-DE',
      coreOverrides: { webedia: true, plex: true, itunes: false },
    });
    expect(same.coreOverrides).toEqual({});
  });

  it('any enabled provider can be made core, e.g. the generic addon', () => {
    expect(core({ preferredLanguage: 'en', coreOverrides: { 'stremio-addon': true } })).toEqual([
      'apple-tv',
      'plex',
      'stremio-addon',
    ]);
  });

  it('a language change brings the new defaults, except for providers that were set explicitly', () => {
    const german = settingsSchema.parse({ preferredLanguage: 'de-DE', coreOverrides: { webedia: false } });
    const polish = settingsSchema.parse({ ...german, preferredLanguage: 'pl-PL' });
    // Filmweb is a core default of Polish again, Webedia stays what the user chose (optional, and not core in Polish anyway)
    expect(core(polish)).toEqual(['apple-tv', 'filmweb']);
    const french = settingsSchema.parse({ ...german, preferredLanguage: 'fr-FR' });
    expect(core(french)).toEqual(['apple-tv', 'plex']); // the explicit choice survives the change
    const plain = settingsSchema.parse({ ...german, preferredLanguage: 'fr-FR', coreOverrides: {} });
    expect(core(plain)).toEqual(['apple-tv', 'plex', 'webedia']);
    // and back: the deviation is against the new language's defaults
    expect(settingsSchema.parse({ ...plain, preferredLanguage: 'it-IT' }).coreOverrides).toEqual({});
  });

  it('is validated: only booleans, only provider ids, strict object', () => {
    expect(settingsSchema.safeParse({ coreOverrides: { plex: 'yes' } }).success).toBe(false);
    expect(settingsSchema.safeParse({ coreOverrides: { 'Not An Id': true } }).success).toBe(false);
    expect(settingsSchema.safeParse({ coreOverrides: [] }).success).toBe(false);
    expect(settingsSchema.parse({}).coreOverrides).toEqual({});
  });

  it('changes the answer fingerprint, so published answers are rebuilt', () => {
    const base = settingsSchema.parse({ preferredLanguage: 'de-DE' });
    const changed = settingsSchema.parse({ preferredLanguage: 'de-DE', coreOverrides: { webedia: false } });
    expect(fingerprint(changed, 'https://td.example')).not.toBe(fingerprint(base, 'https://td.example'));
  });

  it('decides finality: a failed Webedia makes a German answer provisional, unless the profile set it optional', async () => {
    const failedWebedia = {
      status: 'failed' as const,
      candidates: [],
      error: 'HTTP 503',
      durationMs: 5,
      notes: [],
      at: NOW,
    };
    const runs = (): IndexedRun[] => [
      { provider: meta('apple-tv'), languages: ['de-DE'], outcome: ok('apple-tv') },
      { provider: meta('webedia'), languages: ['de-DE'], outcome: failedWebedia },
    ];
    expect((await answerFrom(runs())).provisional).toBe(true);
    const relaxed = await answerFrom(runs(), { coreOverrides: { webedia: false } });
    expect(relaxed.provisional).toBe(false);
    expect(relaxed.optionalSkipped).toEqual(['webedia: HTTP 503']);
    // the other way round: the generic addon marked core makes its failure count
    const strict = await answerFrom(
      [
        { provider: meta('apple-tv'), languages: ['de-DE'], outcome: ok('apple-tv') },
        {
          provider: meta('stremio-addon'),
          languages: ['de-DE'],
          outcome: { ...failedWebedia, error: 'timeout' },
        },
      ],
      { coreOverrides: { 'stremio-addon': true } },
    );
    expect(strict.provisional).toBe(true);
  });
});

describe('an answer is final when every core provider completed', () => {
  it('a generic addon that timed out leaves the answer final: no short expire, no early re-ask, a note in the log', async () => {
    const built = await answerFrom([
      { provider: meta('apple-tv'), languages: ['de-DE'], outcome: ok('apple-tv') },
      {
        provider: meta('stremio-addon'),
        languages: ['de-DE'],
        outcome: {
          status: 'failed',
          candidates: [],
          error: 'timeout',
          durationMs: 12000,
          notes: [],
          at: NOW,
        },
      },
    ]);
    expect(built.items.length).toBeGreaterThan(0);
    expect(built.provisional).toBe(false);
    expect(built.items.every((i) => !/[?&]expire=/.test(i.url))).toBe(true);
    expect(built.optionalSkipped).toEqual(['stremio-addon: timeout']);
    // the failed optional source (a 60 s lifetime) does not age the answer
    expect(built.freshUntil - NOW).toBeGreaterThan(24 * 3600_000);
  });

  it('a partial addon answer or a fallback portal that failed is final too', async () => {
    const built = await answerFrom([
      { provider: meta('mubi'), languages: ['de-DE'], outcome: ok('mubi') },
      {
        provider: meta('stremio-addon'),
        languages: ['de-DE'],
        outcome: ok('stremio-addon', { partial: true }),
      },
      {
        provider: meta('moviejones'),
        languages: ['de-DE'],
        outcome: { status: 'failed', candidates: [], error: 'HTTP 503', durationMs: 5, notes: [], at: NOW },
      },
    ]);
    expect(built.provisional).toBe(false);
    expect(built.freshUntil - NOW).toBeGreaterThan(24 * 3600_000);
    expect(built.optionalSkipped).toHaveLength(2);
    expect(built.record!.log).toContain('optional sources skipped (the answer stays final)');
  });

  it('JustWatch cap reached: the id source note keeps the answer final', async () => {
    const built = await answerFrom(
      [{ provider: meta('apple-tv'), languages: ['de-DE'], outcome: ok('apple-tv') }],
      { optionalSkipped: ['JustWatch: daily budget used up'] },
    );
    expect(built.provisional).toBe(false);
    expect(built.optionalSkipped).toEqual(['JustWatch: daily budget used up']);
  });

  it('a core Plex answer that is partial is still provisional (short expire)', async () => {
    const built = await answerFrom([
      { provider: meta('plex'), languages: ['de-DE'], outcome: ok('plex', { partial: true }) },
    ]);
    expect(built.provisional).toBe(true);
    expect(built.items.every((i) => /[?&]expire=\d+/.test(i.url))).toBe(true);
    expect(built.optionalSkipped).toEqual([]);
  });

  it('a failed core provider and a failed core id source are provisional', async () => {
    const failed = {
      status: 'failed' as const,
      candidates: [],
      error: 'HTTP 500',
      durationMs: 5,
      notes: [],
      at: NOW,
    };
    const one = await answerFrom([
      { provider: meta('apple-tv'), languages: ['de-DE'], outcome: ok('apple-tv') },
      { provider: meta('plex'), languages: ['de-DE'], outcome: failed },
    ]);
    expect(one.provisional).toBe(true);
    const two = await answerFrom(
      [{ provider: meta('apple-tv'), languages: ['de-DE'], outcome: ok('apple-tv') }],
      { idsError: 'Cinemeta: HTTP 500' },
    );
    expect(two.provisional).toBe(true);
  });
});

describe('the id resolver treats JustWatch as optional', () => {
  const resolver = (findApple: () => Promise<undefined>) => {
    const db = openDb(':memory:');
    const http = createHttp(
      fakeFetch([[/cinemeta/, () => ({ meta: { name: 'Odyssey', year: '2026' } })]]).fetch,
    );
    return createIdResolver({
      http,
      cached: createCachedLookup(createStore(db)),
      overrides: { get: () => undefined } as never,
      justwatch: { findApple } as never,
    });
  };

  it('a used-up daily budget is no error: it is reported as optional and as budget-blocked', async () => {
    const r = await resolver(() => {
      throw new RateLimitWaitError('daily budget used up', 'budget');
    }).start('tt33764258', 'movie').done;
    expect(r.error).toBeUndefined();
    expect(r.deferred).toBeUndefined();
    expect(r.optionalError).toContain('JustWatch');
    expect(r.budgetBlocked).toBe(true);
  });

  it('a JustWatch failure is optional too, without the budget flag (no retry before the title refreshes)', async () => {
    const r = await resolver(() => {
      throw new Error('HTTP 500');
    }).start('tt33764258', 'movie').done;
    expect(r.error).toBeUndefined();
    expect(r.optionalError).toContain('HTTP 500');
    expect(r.budgetBlocked).toBeUndefined();
  });
});

describe('the scheduler and the JustWatch budget', () => {
  const setup = (outcome: () => RunOutcome) => {
    const db = openDb(':memory:');
    let t = Date.parse('2026-12-22T10:00:00Z');
    let runs = 0;
    const scheduler = createScheduler({
      db,
      counters: createCounters(db, () => t),
      run: async () => {
        runs += 1;
        return outcome();
      },
      budget: { used: () => 0, cap: 1000 },
      concurrency: 1,
      now: () => t,
    });
    return { scheduler, db, runs: () => runs, tick: (ms: number) => (t += ms) };
  };

  it('a title waiting for the budget is tried again after midnight UTC, not hours later and not in a storm', async () => {
    const results: RunOutcome[] = ['waiting', 'warmed'];
    const { scheduler, runs, tick } = setup(() => results.shift() ?? 'warmed');
    scheduler.enqueue('p', 'tt0000001', 'movie', PRIORITY.seed);
    await scheduler.drain(5);
    expect(runs()).toBe(1);
    expect(scheduler.stats().delayed).toBe(1);
    tick(3 * 3600_000); // 13:00: still the same UTC day
    await scheduler.drain(5);
    expect(runs()).toBe(1);
    tick(11 * 3600_000 + 120_000); // just after 00:00 of the next day
    await scheduler.drain(5);
    expect(runs()).toBe(2);
    expect(scheduler.stats().delayed).toBe(0);
  });

  it('gives up waiting after a week without counting the title as degraded', async () => {
    const { scheduler, runs, tick, db } = setup(() => 'waiting');
    scheduler.enqueue('p', 'tt0000002', 'movie', PRIORITY.seed);
    for (let day = 0; day < 12; day += 1) {
      await scheduler.drain(5);
      tick(24 * 3600_000);
    }
    expect(runs()).toBe(8);
    expect((db.prepare('SELECT COUNT(*) AS n FROM bg_queue').get() as { n: number }).n).toBe(0);
  });
});

describe('settings API', () => {
  const H = { 'x-trailerdock': '1' };
  const put = (settings: unknown) =>
    world!.app.inject({
      method: 'PUT',
      url: `/api/profiles/${world!.profileId}`,
      headers: H,
      payload: { settings } as never,
    });

  it('stores only deviations, rejects bad values, and lists the language defaults per provider', async () => {
    world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true' });
    const saved = await put({ preferredLanguage: 'de-DE', coreOverrides: { webedia: false, plex: true } });
    expect(saved.statusCode).toBe(200);
    expect(saved.json().settings.coreOverrides).toEqual({ webedia: false });
    expect((await put({ coreOverrides: { webedia: 'no' } })).statusCode).toBe(400);
    const providers = (await world.app.inject('/api/providers')).json().providers as {
      id: string;
      coreLanguages: string[];
      coreFallback: boolean;
    }[];
    const by = Object.fromEntries(providers.map((p) => [p.id, p]));
    expect(by['apple-tv']).toMatchObject({ coreFallback: true });
    expect(by['apple-tv']!.coreLanguages).toContain('pl');
    expect(by['filmweb']).toMatchObject({ coreLanguages: ['pl'], coreFallback: false });
    expect(by['stremio-addon']).toMatchObject({ coreLanguages: [], coreFallback: false });
  });
});

describe('provider cache keys and quality-aware selection', () => {
  const meta = async (w: World, type: string, id: string) =>
    (await w.app.inject(`${w.base}/meta/${type}/${id}.json`)).json() as MetaAnswer;

  it('an Apple override refetches Apple but not Webedia or MUBI', async () => {
    world = await buildWorld();
    await meta(world, 'movie', 'tt33764258');
    const count = (needle: string) => world!.fake.calls.filter((c) => c.includes(needle)).length;
    const before = {
      mubi: count('api.mubi.com'),
      filmstarts: count('filmstarts.de'),
    };
    world.services.overrides.set({
      imdbId: 'tt33764258',
      appleId: 'umc.cmc.6eajl34lcx7px4ru72dciw40r',
      kind: 'movie',
    });
    world.services.index!.refetch('tt33764258', 'movie'); // what the API does after an override
    await world.services.scheduler.drain();
    const answer = await meta(world, 'movie', 'tt33764258');
    expect(count('api.mubi.com')).toBe(before.mubi);
    expect(count('filmstarts.de')).toBe(before.filmstarts);
    expect(count('tv.apple.com/de/movie/umc.cmc.6eaj')).toBe(1);
    expect(answer.meta.trailerStreams.some((s) => s.url.includes('play-edge.itunes.apple.com'))).toBe(true);
  });

  const ladder = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Deutsch",LANGUAGE="de",URI="https://c.example/a.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="https://c.example/ae.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,CODECS="hvc1.2.4.L93.B0,mp4a.40.2",AUDIO="a",RESOLUTION=1920x1080',
    'https://c.example/v1080.m3u8',
  ].join('\n');

  it('selection uses the profile quality: no trailer is output when /hls would 404', async () => {
    const fake = fakeFetch([
      [/master/, ladder],
      [/\.m3u8/, MEDIA],
    ]);
    const probe = await probeHlsMaster(
      createHttp(fake.fetch),
      'https://c.example/master.m3u8',
      ['de-DE'],
      {},
    );
    if (!probe.ok) throw new Error('probe failed');
    const candidate: Candidate = {
      id: 'c1',
      providerId: 'apple-tv',
      kind: 'trailer',
      url: 'https://c.example/master.m3u8',
      container: 'hls',
      audio: probe.probe.audio,
      hls: probe.probe.hls,
    };
    const settings = {
      preferredLanguage: 'de-DE',
      fallbackLanguages: [],
      fallbackEnabled: false,
      maxTrailers: 5,
    };
    expect(selectTrailers([candidate], { ...settings, preferredQuality: 1080 }).selected).toHaveLength(1);
    const at720 = selectTrailers([candidate], { ...settings, preferredQuality: 720 });
    expect(at720.selected).toEqual([]);
    expect(at720.decisions[0]!.result).toMatchObject({
      decision: 'dropped',
      reason: expect.stringContaining('not trimmable'),
    });
  });
});
