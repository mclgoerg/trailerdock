import { afterEach, describe, expect, it } from 'vitest';
import { assetKey, createAppleTvProvider, parseApplePage, storefrontFor } from '../src/providers/apple-tv.js';
import { fakeFetch, fixture, type Route } from './helpers/fake-fetch.js';
import { makeCtx } from './helpers/ctx.js';
import { buildWorld, MEDIA, type World, worldRoutes } from './helpers/world.js';
import { createLimiter, RateLimitWaitError } from '../src/net/limiter.js';
import { createItunesProvider } from '../src/providers/itunes.js';
import { createPlexProvider, isTrailer, plexLanguage, titleLanguage } from '../src/providers/plex.js';
import { syntheticMp4 } from './helpers/mp4.js';
import { itemDescription } from '../src/addon/output.js';
import { mp4AudioLanguage } from '../src/providers/mp4-probe.js';
import {
  createMubiProvider,
  mubiCountry,
  trailerAudio,
  trailerLanguage,
  trailerOptions,
} from '../src/providers/mubi.js';
import { type AudioInfo, type Candidate } from '../src/providers/types.js';
import { type SelectionSettings, selectTrailers } from '../src/selection/select.js';
import { readFileSync } from 'node:fs';
import { runsFor } from '../src/indexer/runs.js';
import { languageKey, type CandidateRow } from '../src/indexer/store.js';
import type { Registry } from '../src/providers/index.js';
import { DEFAULT_SETTINGS } from '../src/settings/schema.js';
import { createHttp } from '../src/net/http.js';
import { probeHlsMaster } from '../src/providers/hls-probe.js';
import { describeMaster, mediaPlaylistHasDrm, nominalHeight, parseMaster } from '../src/probe/hls.js';

let world: World | undefined;
afterEach(async () => {
  await world?.app.close();
  world = undefined;
});

function appleFake(page: string, master: string, media = MEDIA) {
  return fakeFetch([
    [/tv\.apple\.com\/de\/(movie|show)\//, () => fixture(`apple/${page}`)],
    [/play-edge\.itunes\.apple\.com/, () => master],
    [/vod-.*\.apple\.com/, () => media],
  ]);
}

describe('apple storefronts', () => {
  it('maps languages and regions', () => {
    expect(storefrontFor('de-DE')).toBe('de');
    expect(storefrontFor('de-AT')).toBe('at');
    expect(storefrontFor('pt-BR')).toBe('br');
    expect(storefrontFor('pt')).toBe('pt');
    expect(storefrontFor('en')).toBe('us');
    expect(storefrontFor('ja')).toBe('jp');
    expect(storefrontFor('xx')).toBeNull();
  });
});

describe('apple page', () => {
  it('reads og:video, title and image, and rejects foreign hosts', () => {
    const page = parseApplePage(fixture('apple/page-f1.html'));
    expect(page?.url).toContain(
      'play-edge.itunes.apple.com/WebObjects/MZPlayLocal.woa/hls/subscription/playlist.m3u8?cc=DE&svcId=',
    );
    expect(page?.title).toBe('F1 Der Film');
    expect(parseApplePage('<meta property="og:video" content="https://evil.example/x.m3u8">')).toBeNull();
    expect(
      parseApplePage('<meta property="og:video" content="http://play-edge.itunes.apple.com/x.m3u8">'),
    ).toBeNull();
  });
});

describe('apple-tv provider', () => {
  const apple = (id: string, kind: 'movie' | 'show') => ({
    apple: { id, kind, source: 'idmap' as const },
  });

  it('Oppenheimer: single-audio de-DE master with track evidence, default, trimmable', async () => {
    const fake = appleFake('page-oppenheimer.html', fixture('apple/oppenheimer.master.m3u8'));
    const ctx = makeCtx(fake, {
      imdbId: 'tt15398776',
      ids: apple('umc.cmc.5gylew9icuhfiifdv3oxwxen8', 'movie'),
    });
    const [c] = await createAppleTvProvider().fetch(ctx);
    expect(c).toMatchObject({
      providerId: 'apple-tv',
      container: 'hls',
      kind: 'trailer',
      audio: [{ lang: 'de-DE', evidence: 'track', isDefault: true }],
      hls: {
        multiAudio: false,
        defaultLang: 'de-DE',
        trimmable: expect.objectContaining({ '1080': ['de-DE'] }),
        avc: true,
      },
    });
    expect(c!.url).toContain('cc=DE');
    expect(c!.height).toBe(1080);
  });

  it('F1: multi-audio master, English default, trimmable to German; AD flagged', async () => {
    const fake = appleFake('page-f1.html', fixture('apple/f1.master.m3u8'));
    const ctx = makeCtx(fake, {
      imdbId: 'tt16311594',
      ids: apple('umc.cmc.3t6dvnnr87zwd4wmvpdx5came', 'movie'),
    });
    const [c] = await createAppleTvProvider().fetch(ctx);
    expect(c!.hls).toMatchObject({
      multiAudio: true,
      defaultLang: 'en',
      trimmable: expect.objectContaining({ '1080': ['de'] }),
    });
    expect(c!.audio.some((a) => a.lang === 'en' && a.isDefault)).toBe(true);
    expect(c!.audio.some((a) => a.lang === 'de' && a.isAudioDescription)).toBe(true);
    expect(c!.audio.every((a) => a.evidence === 'track')).toBe(true);
    expect(c!.height).toBe(2160);
  });

  it('Severance (series) uses the show path', async () => {
    const fake = appleFake('page-severance.html', fixture('apple/severance.master.m3u8'));
    const ctx = makeCtx(fake, {
      imdbId: 'tt11280740',
      type: 'series',
      ids: apple('umc.cmc.1srk2goyh2q2zdxcx605w8vtx', 'show'),
    });
    const out = await createAppleTvProvider().fetch(ctx);
    expect(out).toHaveLength(1);
    expect(fake.calls[0]).toContain('/de/show/umc.cmc.1srk2goyh2q2zdxcx605w8vtx');
  });

  it('follows the slug redirect of the page', async () => {
    const fake = fakeFetch([
      [
        /tv\.apple\.com\/de\/movie\/umc\.cmc\.5g/,
        () =>
          new Response(null, {
            status: 301,
            headers: { location: '/de/movie/oppenheimer/umc.cmc.5gylew9icuhfiifdv3oxwxen8' },
          }),
      ],
      [/tv\.apple\.com\/de\/movie\/oppenheimer/, () => fixture('apple/page-oppenheimer.html')],
      [/play-edge/, () => fixture('apple/oppenheimer.master.m3u8')],
      [/vod-/, () => MEDIA],
    ]);
    const out = await createAppleTvProvider().fetch(
      makeCtx(fake, { imdbId: 'tt15398776', ids: apple('umc.cmc.5gylew9icuhfiifdv3oxwxen8', 'movie') }),
    );
    expect(out).toHaveLength(1);
  });

  it('rejects a DRM master and a DRM media playlist', async () => {
    const drmMaster = fixture('apple/oppenheimer.master.m3u8').replace(
      '#EXT-X-VERSION:7',
      '#EXT-X-VERSION:7\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://x"',
    );
    const ctx1 = makeCtx(appleFake('page-oppenheimer.html', drmMaster), {
      imdbId: 'tt15398776',
      ids: apple('umc.cmc.5gylew9icuhfiifdv3oxwxen8', 'movie'),
    });
    expect(await createAppleTvProvider().fetch(ctx1)).toEqual([]);
    expect(ctx1.events.some((e) => e.message.includes('DRM'))).toBe(true);

    const keyed = '#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k"\n#EXTINF:6,\ns.mp4\n';
    const ctx2 = makeCtx(
      appleFake('page-oppenheimer.html', fixture('apple/oppenheimer.master.m3u8'), keyed),
      { imdbId: 'tt15398776', ids: apple('umc.cmc.5gylew9icuhfiifdv3oxwxen8', 'movie') },
    );
    expect(await createAppleTvProvider().fetch(ctx2)).toEqual([]);
    expect(ctx2.events.some((e) => e.message.includes('media playlist'))).toBe(true);
  });

  it('one storefront fails, the other works: candidates plus a partial marker; no failure is not partial; every storefront failing throws', async () => {
    const page = (de: unknown, us: unknown) =>
      fakeFetch([
        [/tv\.apple\.com\/de\//, () => de as never],
        [/tv\.apple\.com\/us\//, () => us as never],
        [/play-edge/, () => fixture('apple/f1.master.m3u8')],
        [/vod-/, () => MEDIA],
      ]);
    const ids = { apple: apple('umc.cmc.3t6dvnnr87zwd4wmvpdx5came', 'movie').apple };
    const ask = (fake: ReturnType<typeof page>) =>
      makeCtx(fake, { imdbId: 'tt16311594', languages: ['de-DE', 'en'], ids });

    const half = ask(page(fixture('apple/page-f1.html'), new Response('x', { status: 503 })));
    expect(await createAppleTvProvider().fetch(half)).toHaveLength(1);
    expect(half.partials).toEqual(['1 of 2 storefront requests failed']);

    const whole = ask(page(fixture('apple/page-f1.html'), fixture('apple/page-f1.html')));
    await createAppleTvProvider().fetch(whole);
    expect(whole.partials).toEqual([]);

    const down = fakeFetch([[/./, () => new Response('x', { status: 503 })]]);
    await expect(createAppleTvProvider().fetch(ask(down as never))).rejects.toThrow();
  });

  it('DE and US storefront with the same a=/id= produce a single candidate; different assets are both kept', async () => {
    const ids = { apple: apple('umc.cmc.3t6dvnnr87zwd4wmvpdx5came', 'movie').apple };
    const fake = fakeFetch([
      [/tv\.apple\.com\/(de|us)\//, () => fixture('apple/page-f1.html')],
      [/play-edge/, () => fixture('apple/f1.master.m3u8')],
      [/vod-/, () => MEDIA],
    ]);
    const ctx = makeCtx(fake, { imdbId: 'tt16311594', languages: ['de-DE', 'en'], ids });
    expect(await createAppleTvProvider().fetch(ctx)).toHaveLength(1);
    expect(fake.calls.filter((c) => c.includes('/playlist.m3u8'))).toHaveLength(1);
    expect(assetKey('https://play-edge.itunes.apple.com/x/playlist.m3u8?cc=DE&a=1&id=2')).toBe(
      assetKey('https://play-edge.itunes.apple.com/x/playlist.m3u8?cc=US&id=2&a=1&l=en-US'),
    );

    const different = fakeFetch([
      [/tv\.apple\.com\/de\//, () => fixture('apple/page-f1.html')],
      [/tv\.apple\.com\/us\//, () => fixture('apple/page-oppenheimer.html')],
      [/id=1550331425/, () => fixture('apple/f1.master.m3u8')],
      [/id=630807010/, () => fixture('apple/oppenheimer.master.m3u8')],
      [/vod-/, () => MEDIA],
    ]);
    const out = await createAppleTvProvider().fetch(
      makeCtx(different, { imdbId: 'tt1', languages: ['de-DE', 'en'], ids }),
    );
    expect(out).toHaveLength(2);
  });

  it('a probe failure (master 503) makes the answer partial and the cached answer short-lived', async () => {
    world = await buildWorld(
      worldRoutes([
        [/tv\.apple\.com\/us\/movie\/umc\.cmc\.3t6d/, () => fixture('apple/page-oppenheimer.html')],
        [/play-edge\.itunes\.apple\.com.*id=630807010/, () => new Response('x', { status: 503 })],
      ]),
    );
    const profile = world.services.profiles.get(world.profileId)!;
    world.services.profiles.update(world.profileId, {
      ...profile.settings,
      fallbackEnabled: true,
      fallbackLanguages: ['en'],
    });
    await world.app.inject(`${world.base}/meta/movie/tt16311594.json`);
    const row = world.services.db
      .prepare("SELECT fresh_until FROM kv WHERE key LIKE 'prov:apple-tv:%'")
      .get() as { fresh_until: number };
    expect(row.fresh_until - Date.now()).toBeLessThanOrEqual(15 * 60_000 + 1000);
  });

  it('refuses redirects to foreign hosts (allowlist on every hop)', async () => {
    const fake = fakeFetch([
      [
        /tv\.apple\.com/,
        () => new Response(null, { status: 302, headers: { location: 'https://evil.example/x' } }),
      ],
    ]);
    const ctx = makeCtx(fake, {
      imdbId: 'tt1',
      ids: { apple: { id: 'umc.cmc.abc', kind: 'movie', source: 'idmap' } },
    });
    await expect(createAppleTvProvider().fetch(ctx)).rejects.toThrow(/not allowed/);
    expect(fake.calls).toHaveLength(1);
  });
});

const fast = () => createLimiter({ concurrency: 4, intervalMs: 0, maxWaitMs: 1000 });
const NOW = 1_800_000_000_000;
const TOKEN_URL = 'https://plex.tv/api/v2/users/anonymous';

const header = (init: RequestInit, name: string): string | undefined =>
  (init.headers as Record<string, string> | undefined)?.[name];

interface PlexFake {
  fake: ReturnType<typeof fakeFetch>;
  tokens: { count: number };
  /** `language` header of every /extras request, in order. */
  extras: string[];
  matches: string[];
}

/** Plex answers from fixtures; `reject401` makes the first extras call fail with a stale-token 401. */
function plexFake(
  opts: { reject401?: boolean; match?: string; extras?: Record<string, string> } = {},
): PlexFake {
  const state: PlexFake = { fake: null as never, tokens: { count: 0 }, extras: [], matches: [] };
  let rejected = false;
  const extrasByLanguage = opts.extras ?? { de: 'plex/extras-oppenheimer-de.json' };
  const routes: Route[] = [
    [
      TOKEN_URL,
      (_url, init) => {
        state.tokens.count++;
        expect(init.method).toBe('POST');
        expect(header(init, 'X-Plex-Client-Identifier')).toBeTruthy();
        expect(header(init, 'X-Plex-Product')).toBeTruthy();
        expect(header(init, 'X-Plex-Version')).toBeTruthy();
        return { authToken: `token-${state.tokens.count}` };
      },
    ],
    [
      '/library/metadata/matches',
      (url, init) => {
        state.matches.push(url);
        expect(header(init, 'X-Plex-Token')).toMatch(/^token-/);
        return opts.match === undefined ? fixture('plex/match-oppenheimer.json') : opts.match;
      },
    ],
    [
      /\/extras$/,
      (_url, init) => {
        const language = header(init, 'X-Plex-Language') ?? '';
        state.extras.push(language);
        if (opts.reject401 && !rejected) {
          rejected = true;
          return new Response('unauthorized', { status: 401 });
        }
        const file = extrasByLanguage[language];
        return file ? fixture(file) : { MediaContainer: { size: 0 } };
      },
    ],
  ];
  state.fake = fakeFetch(routes);
  return state;
}

describe('plex language names', () => {
  it('reads the language from English and native names; plain titles and subtitled versions name nothing', () => {
    const named: [string, string][] = [
      ['F1 (German Trailer 2)', 'de'],
      ['Oppenheimer (French Trailer 1)', 'fr'],
      ['Oppenheimer (Spanish/Spain Trailer 1)', 'es'],
      ['Film (Brazilian Portuguese Trailer)', 'pt-BR'],
      ['Film (Canadian French Trailer)', 'fr-CA'],
      ['Film (Latin American Spanish Trailer 1)', 'es-419'],
      ['Film (Cantonese Trailer)', 'yue'],
      ['Film (English Trailer)', 'en'],
      // native names, including non-Latin scripts
      ['Trailer (Deutsch)', 'de'],
      ['Bande-annonce (Français)', 'fr'],
      ['予告編 日本語', 'ja'],
      ['예고편 (한국어)', 'ko'],
      ['预告片 (中文)', 'zh'],
      ['Трейлер (Русский)', 'ru'],
      ['Ελληνικά trailer', 'el'],
      ['Trailer (Čeština)', 'cs'],
    ];
    for (const [title, code] of named) expect(titleLanguage(title), title).toBe(code);
    expect(titleLanguage('Oppenheimer Trailer')).toBeNull();
    expect(titleLanguage('Film (French Subtitled Trailer)')).toBeNull();
    expect(titleLanguage('Film (German Trailer, English Subtitles)')).toBeNull();
    // A word that merely contains a name is no match.
    expect(titleLanguage('Germane Trailer')).toBeNull();
  });

  it('asks only for languages IVA localizes (de fr es it nl en); every other language is not queried', () => {
    expect(plexLanguage('de-AT')).toBe('de');
    expect(plexLanguage('en-GB')).toBe('en');
    expect(plexLanguage('nl')).toBe('nl');
    for (const other of ['pt-BR', 'pl', 'ja', 'tr', 'ko', 'ru', 'sv', 'zh', 'pt-PT', 'nb', 'xx'])
      expect(plexLanguage(other)).toBeNull();
    const provider = createPlexProvider({ limiter: fast() });
    expect(provider.supports('it', 'movie')).toBe(true);
    expect(provider.supports('nl', 'series')).toBe(true);
    expect(provider.supports('ja', 'movie')).toBe(false);
    expect(provider.supports('pt-BR', 'movie')).toBe(false);
  });

  it('keeps trailers and teasers, drops featurettes', () => {
    expect(isTrailer({ title: 'F1 (German Teaser Trailer)', subtype: 'trailer', extraType: 1 })).toBe(true);
    expect(
      isTrailer({ title: 'The Cast (German Featurette)', subtype: 'behindTheScenes', extraType: 5 }),
    ).toBe(false);
    expect(isTrailer({ title: 'A Featurette', subtype: 'trailer', extraType: 1 })).toBe(false);
  });
});

describe('plex provider', () => {
  const make = () => createPlexProvider({ limiter: fast(), clientId: 'test-client', now: () => NOW });

  it('F1 de: label evidence, 1080p, teaser kind, served via /play, no redirect resolution', async () => {
    const s = plexFake({ match: fixture('plex/match-f1.json'), extras: { de: 'plex/extras-f1-de.json' } });
    const ctx = makeCtx(s.fake, { imdbId: 'tt16311594', languages: ['de-DE'] });
    const out = await make().fetch(ctx);
    expect(out.map((c) => [c.title, c.kind])).toEqual([
      ['F1 (German Trailer 2)', 'trailer'],
      ['F1 (German Teaser Trailer)', 'teaser'],
    ]);
    expect(out[0]).toMatchObject({
      providerId: 'plex',
      container: 'mp4',
      height: 1080,
      durationSec: 144,
      audio: [{ lang: 'de', evidence: 'label' }],
      viaPlay: true,
    });
    // No stand-in expiry: the cached answer is not capped at 45 minutes any more.
    expect(out[0]!.expiresAt).toBeUndefined();
    expect(out[0]!.url).toMatch(
      /^https:\/\/video\.internetvideoarchive\.net\/video\.mp4\?.*publishedid=425675/,
    );
    expect(out[0]!.id).toMatch(/^[0-9a-f]{12}$/);
    expect(new Set(out.map((c) => c.id)).size).toBe(2);
    // Token POST, match, extras: nothing else (the IVA redirect is not resolved).
    expect(s.fake.calls.map((u) => new URL(u).hostname)).toEqual([
      'plex.tv',
      'metadata.provider.plex.tv',
      'metadata.provider.plex.tv',
    ]);
    expect(s.matches[0]).toContain('type=1');
    expect(decodeURIComponent(s.matches[0]!)).toContain('guid=imdb://tt16311594');
    expect(s.fake.calls[2]).toContain('/library/metadata/61b0a23cc2629c42c5fe61cd/extras');
  });
  it('asks once per wanted base language with the X-Plex-Language header; unknown languages are skipped (series)', async () => {
    const s = plexFake({
      extras: { de: 'plex/extras-oppenheimer-de.json', fr: 'plex/extras-oppenheimer-fr.json' },
    });
    const ctx = makeCtx(s.fake, {
      imdbId: 'tt15398776',
      type: 'series',
      languages: ['de-DE', 'de-AT', 'fr', 'xx', 'fr-CA'],
    });
    const out = await make().fetch(ctx);
    expect([...s.extras].sort()).toEqual(['de', 'fr']);
    expect(s.matches).toHaveLength(1);
    expect(out.map((c) => c.audio[0]!.lang)).toEqual(['de', 'de', 'fr', 'fr']);
    expect(out.every((c) => c.audio[0]!.evidence === 'label')).toBe(true);
  });
  describe('requests per title', () => {
    const both = { de: 'plex/extras-oppenheimer-de.json', en: 'plex/extras-f1-de.json' };

    it('a movie with a trailer labelled in the preferred language asks that language alone (match + one extras call)', async () => {
      const s = plexFake({ extras: both });
      const out = await make().fetch(
        makeCtx(s.fake, { imdbId: 'tt15398776', languages: ['de-DE', 'en-US'] }),
      );
      expect(s.extras).toEqual(['de']);
      expect(s.matches).toHaveLength(1);
      expect(s.fake.calls).toHaveLength(3); // token, match, extras
      expect(out.every((c) => c.audio[0]!.lang === 'de')).toBe(true);
    });
    it('a movie without a labelled preferred trailer also asks the fallback language', async () => {
      const s = plexFake({ extras: { en: 'plex/extras-oppenheimer-de.json' } });
      await make().fetch(makeCtx(s.fake, { imdbId: 'tt15398776', languages: ['de-DE', 'en-US'] }));
      expect(s.extras).toEqual(['de', 'en']);
      expect(s.matches).toHaveLength(1);
    });
    it('titles share one token, and concurrent fetches of a title share one match request', async () => {
      const s = plexFake({ extras: both });
      const provider = make();
      await Promise.all([
        provider.fetch(makeCtx(s.fake, { imdbId: 'tt15398776', languages: ['de-DE'] })),
        provider.fetch(makeCtx(s.fake, { imdbId: 'tt15398776', languages: ['de-DE', 'en-US'] })),
        provider.fetch(makeCtx(s.fake, { imdbId: 'tt15398776', languages: ['en-US'] })),
      ]);
      expect(s.matches).toHaveLength(1);
      expect(s.tokens.count).toBe(1);
      await provider.fetch(makeCtx(s.fake, { imdbId: 'tt0000009', languages: ['de-DE'] }));
      expect(s.tokens.count).toBe(1);
    });
  });

  it('a Plex answer keeps its normal cache lifetime (no stand-in expiry capping it at 45 minutes)', async () => {
    const { lifetimeFor } = await import('../src/ttl.js');
    const s = plexFake();
    const out = await make().fetch(makeCtx(s.fake, { imdbId: 'tt15398776', languages: ['de'] }));
    const life = lifetimeFor(
      'ok',
      'released',
      out.map((c) => c.expiresAt),
      NOW,
    );
    expect(life.fresh).toBe(7 * 86400);
  });
  it('caches the token and the match; one refresh on 401, then a retry', async () => {
    const s = plexFake();
    const provider = make();
    await provider.fetch(makeCtx(s.fake, { imdbId: 'tt15398776', languages: ['de'] }));
    await provider.fetch(makeCtx(s.fake, { imdbId: 'tt15398776', languages: ['de'] }));
    expect(s.tokens.count).toBe(1);
    expect(s.matches).toHaveLength(1);
    await provider.fetch(makeCtx(s.fake, { imdbId: 'tt0000001', languages: ['de'] }));
    expect(s.tokens.count).toBe(1);

    const stale = plexFake({ reject401: true });
    const refreshed = await make().fetch(makeCtx(stale.fake, { imdbId: 'tt15398776', languages: ['de'] }));
    expect(refreshed).toHaveLength(2);
    expect(stale.tokens.count).toBe(2);
    expect(stale.extras).toEqual(['de', 'de']);
  });
  it('refreshes an aged token (7 days)', async () => {
    const s = plexFake();
    let now = NOW;
    const provider = createPlexProvider({ limiter: fast(), now: () => now });
    await provider.fetch(makeCtx(s.fake, { imdbId: 'tt15398776', languages: ['de'] }));
    now += 6 * 86400 * 1000;
    await provider.fetch(makeCtx(s.fake, { imdbId: 'tt0000002', languages: ['de'] }));
    expect(s.tokens.count).toBe(1);
    now += 2 * 86400 * 1000;
    await provider.fetch(makeCtx(s.fake, { imdbId: 'tt0000003', languages: ['de'] }));
    expect(s.tokens.count).toBe(2);
  });
  it('gives up on a second 401 instead of looping', async () => {
    const fake = fakeFetch([
      [TOKEN_URL, { authToken: 'x' }],
      [/matches/, () => new Response('no', { status: 401 })],
    ]);
    await expect(
      createPlexProvider({ limiter: fast() }).fetch(
        makeCtx(fake, { imdbId: 'tt15398776', languages: ['de'] }),
      ),
    ).rejects.toMatchObject({ status: 401 });
    expect(fake.calls.filter((u) => u.includes('matches'))).toHaveLength(2);
  });
  it('series use type=2; a missing match or empty extras give no candidates', async () => {
    const s = plexFake({ match: fixture('plex/match-oppenheimer.json') });
    await make().fetch(makeCtx(s.fake, { imdbId: 'tt6468322', type: 'series', languages: ['de'] }));
    expect(s.matches[0]).toContain('type=2');

    const none = plexFake({ match: JSON.stringify({ MediaContainer: { size: 0 } }) });
    const ctx = makeCtx(none.fake, { imdbId: 'tt9999999', languages: ['de'] });
    expect(await make().fetch(ctx)).toEqual([]);
    expect(none.extras).toEqual([]);
    expect(ctx.events[0]!.message).toContain('no Plex match');

    const gone = fakeFetch([
      [TOKEN_URL, { authToken: 'x' }],
      [/matches/, null],
    ]);
    expect(
      await createPlexProvider({ limiter: fast() }).fetch(
        makeCtx(gone, { imdbId: 'tt1', languages: ['de'] }),
      ),
    ).toEqual([]);

    const unsupported = plexFake();
    expect(await make().fetch(makeCtx(unsupported.fake, { imdbId: 'tt1', languages: ['xx'] }))).toEqual([]);
    expect(unsupported.fake.calls).toEqual([]);
  });
  it('reports a partial answer when one language fails, and throws when all fail', async () => {
    const fake = fakeFetch([
      [TOKEN_URL, { authToken: 'x' }],
      [/matches/, () => fixture('plex/match-oppenheimer.json')],
      [
        /\/extras$/,
        (_url, init) =>
          header(init, 'X-Plex-Language') === 'fr'
            ? new Response('boom', { status: 500 })
            : fixture('plex/extras-oppenheimer-de.json'),
      ],
    ]);
    const ctx = makeCtx(fake, { imdbId: 'tt15398776', type: 'series', languages: ['de', 'fr'] });
    expect(await createPlexProvider({ limiter: fast() }).fetch(ctx)).toHaveLength(2);
    expect(ctx.partials).toHaveLength(1);

    const down = fakeFetch([
      [TOKEN_URL, { authToken: 'x' }],
      [/metadata/, () => new Response('boom', { status: 500 })],
    ]);
    await expect(
      createPlexProvider({ limiter: fast() }).fetch(
        makeCtx(down, { imdbId: 'tt15398776', languages: ['de'] }),
      ),
    ).rejects.toThrow();
  });
  it('falls back to the stream language, then to the requested language, when the title names none', async () => {
    const extra = (title: string, code?: string) => ({
      title,
      subtype: 'trailer',
      extraType: 1,
      duration: 90000,
      Media: [
        {
          url: 'https://video.internetvideoarchive.net/video.mp4?customerid=1&e=253370764800&videokbrate=5000&publishedid=7&h=ab',
          bitrate: 5000,
          videoResolution: '1080',
          Part: [{ Stream: [{ streamType: 1 }, ...(code ? [{ streamType: 2, languageCode: code }] : [])] }],
        },
      ],
    });
    const fake = fakeFetch([
      [TOKEN_URL, { authToken: 'x' }],
      [/matches/, () => fixture('plex/match-oppenheimer.json')],
      [
        /\/extras$/,
        {
          MediaContainer: {
            Metadata: [
              extra('Film Trailer', 'it'),
              {
                ...extra('Film Trailer 2'),
                Media: [
                  {
                    ...extra('x').Media[0],
                    url: 'https://video.internetvideoarchive.net/video.mp4?publishedid=8',
                  },
                ],
              },
              { ...extra('Unplayable Trailer'), Media: [{ url: 'https://evil.example/x.mp4' }] },
            ],
          },
        },
      ],
    ]);
    const out = await createPlexProvider({ limiter: fast() }).fetch(
      makeCtx(fake, { imdbId: 'tt1', languages: ['it'] }),
    );
    expect(out.map((c) => c.audio[0])).toEqual([
      { lang: 'it', evidence: 'provider-default' },
      { lang: 'it', evidence: 'provider-default' },
    ]);
    expect(out).toHaveLength(2);
  });
});

describe('itunes provider', () => {
  const lookup = (cc: string) => fixture(`itunes/lookup-odyssey-${cc}.json`);
  const itunesFake = (heads: Record<string, Uint8Array | null>) =>
    fakeFetch([
      [
        /video-ssl\.itunes\.apple\.com/,
        (url) => heads[/\/(d7e16816|2e137da0)/.exec(url)?.[1] === 'd7e16816' ? 'de' : 'fr'] ?? null,
      ],
      [/itunes\.apple\.com\/lookup\?.*country=de/, () => lookup('de')],
      [/itunes\.apple\.com\/lookup\?.*country=fr/, () => lookup('fr')],
    ]);
  const ids = { itunes: '6822007631' };
  it('Odyssey de + fr: one lookup per storefront, mdhd confirms the dub (track evidence)', async () => {
    const fake = itunesFake({ de: syntheticMp4('deu'), fr: syntheticMp4('fra') });
    const ctx = makeCtx(fake, { imdbId: 'tt33764258', ids, languages: ['de-DE', 'fr', 'de'] });
    const out = await createItunesProvider({ limiter: fast() }).fetch(ctx);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({
      providerId: 'itunes',
      container: 'mp4',
      kind: 'trailer',
      height: 354,
      title: 'Die Odyssee · Trailer',
      audio: [{ lang: 'de-DE', evidence: 'track' }],
    });
    expect(out[0]!.url).toMatch(/^https:\/\/video-ssl\.itunes\.apple\.com\/.*\.m4v$/);
    expect(out[1]).toMatchObject({
      title: "L'Odyssée · Trailer",
      audio: [{ lang: 'fr-FR', evidence: 'track' }],
    });
    const lookups = fake.calls.filter((u) => u.includes('/lookup'));
    expect(lookups).toHaveLength(2);
    expect(lookups[0]).toContain('id=6822007631&country=de&entity=movie');
    expect(lookups[1]).toContain('country=fr');
  });
  it('keeps the storefront default when mdhd is absent (und or moov past the probe window)', async () => {
    const fake = itunesFake({ de: syntheticMp4('und') });
    const [c] = await createItunesProvider({ limiter: fast() }).fetch(
      makeCtx(fake, { imdbId: 'tt1', ids, languages: ['de'] }),
    );
    expect(c!.audio).toEqual([{ lang: 'de-DE', evidence: 'provider-default' }]);
    const cut = itunesFake({ de: new Uint8Array(1024) });
    const ctx = makeCtx(cut, { imdbId: 'tt1', ids, languages: ['de'] });
    expect((await createItunesProvider({ limiter: fast() }).fetch(ctx))[0]!.audio[0]!.evidence).toBe(
      'provider-default',
    );
    expect(ctx.events.some((e) => e.message.includes('no mdhd'))).toBe(true);
  });
  it('skips a preview whose mdhd disagrees with the storefront', async () => {
    const ctx = makeCtx(itunesFake({ de: syntheticMp4('eng') }), { imdbId: 'tt1', ids, languages: ['de'] });
    expect(await createItunesProvider({ limiter: fast() }).fetch(ctx)).toEqual([]);
    expect(ctx.events.some((e) => e.message.includes('mdhd says eng'))).toBe(true);
  });
  it('probes a file once', async () => {
    const fake = itunesFake({ de: syntheticMp4('deu') });
    const provider = createItunesProvider({ limiter: fast() });
    await provider.fetch(makeCtx(fake, { imdbId: 'tt1', ids, languages: ['de'] }));
    await provider.fetch(makeCtx(fake, { imdbId: 'tt1', ids, languages: ['de'] }));
    expect(fake.calls.filter((u) => u.includes('video-ssl'))).toHaveLength(1);
  });
  it('returns nothing without an id, for series, for unknown languages and for an empty lookup', async () => {
    const fake = fakeFetch([]);
    const none = makeCtx(fake, { imdbId: 'tt1', languages: ['de'] });
    expect(await createItunesProvider({ limiter: fast() }).fetch(none)).toEqual([]);
    expect(none.events[0]!.message).toContain('no iTunes id');
    expect(
      await createItunesProvider({ limiter: fast() }).fetch(
        makeCtx(fake, { imdbId: 'tt1', ids, type: 'series' }),
      ),
    ).toEqual([]);
    expect(
      await createItunesProvider({ limiter: fast() }).fetch(
        makeCtx(fake, { imdbId: 'tt1', ids, languages: ['xx'] }),
      ),
    ).toEqual([]);
    expect(fake.calls).toEqual([]);
    const empty = fakeFetch([[/lookup/, { resultCount: 0, results: [] }]]);
    expect(
      await createItunesProvider({ limiter: fast() }).fetch(
        makeCtx(empty, { imdbId: 'tt1', ids, languages: ['de'] }),
      ),
    ).toEqual([]);
  });
});

describe('plex breaker', () => {
  const HOUR = 3600_000;

  /** A Plex that answers `status` to every metadata call (the token endpoint works). */
  function brokenPlex(state: { status: number }) {
    return fakeFetch([
      [TOKEN_URL, () => ({ authToken: 'token-1' })],
      ['/library/metadata/matches', () => new Response('x', { status: state.status })],
      [/\/extras$/, () => ({ MediaContainer: { size: 0 } })],
    ]);
  }
  const clock = { t: 1_800_000_000_000 };
  const timed = () => createLimiter({ concurrency: 4, intervalMs: 0, maxWaitMs: 1000, now: () => clock.t });

  it('five unexpected answers switch the host off for 1 h, the next failure after the break for 2 h, a good answer resets it', async () => {
    const state = { status: 500 };
    const fake = brokenPlex(state);
    const limiter = timed();
    const provider = createPlexProvider({ limiter, clientId: 'c', now: () => clock.t });
    const ask = (n: number) =>
      provider.fetch(makeCtx(fake, { imdbId: `tt${1000000 + n}` })).then(
        () => 'ok',
        (e: Error) => e,
      );
    for (let i = 0; i < 4; i += 1) expect(await ask(i)).toBeInstanceOf(Error);
    expect(limiter.pausedFor()).toBe(0); // four are not enough
    await ask(4);
    expect(limiter.pausedFor()).toBe(HOUR); // the fifth opens the breaker for an hour
    expect(await ask(5)).toBeInstanceOf(RateLimitWaitError); // and nothing is sent meanwhile
    const sent = fake.calls.length;
    await ask(6);
    expect(fake.calls.length).toBe(sent);

    clock.t += HOUR + 1000; // the break is over: one probe
    await ask(7);
    expect(limiter.pausedFor()).toBe(2 * HOUR); // it failed, so the break doubles

    clock.t += 2 * HOUR + 1000;
    state.status = 200; // a probe that works (a 200 with Plex's container) resets everything
    const quiet = fakeFetch([
      [TOKEN_URL, () => ({ authToken: 'token-1' })],
      ['/library/metadata/matches', () => ({ MediaContainer: { size: 0 } })],
    ]);
    expect(await provider.fetch(makeCtx(quiet, { imdbId: 'tt1000009' }))).toEqual([]);
    for (let i = 0; i < 5; i += 1) await ask(20 + i);
    expect(limiter.pausedFor()).toBe(HOUR); // back to one hour, not four
  });
  it('a 200 without the container counts as unexpected; a 429 pauses the host for 10 min', async () => {
    const limiter = timed();
    const provider = createPlexProvider({ limiter, clientId: 'c', now: () => clock.t });
    const odd = fakeFetch([
      [TOKEN_URL, () => ({ authToken: 'token-1' })],
      ['/library/metadata/matches', () => ({ html: 'maintenance' })],
    ]);
    for (let i = 0; i < 5; i += 1)
      await provider.fetch(makeCtx(odd, { imdbId: `tt${2000000 + i}` })).catch(() => {});
    expect(limiter.pausedFor()).toBe(HOUR);

    const limited = timed();
    const other = createPlexProvider({ limiter: limited, clientId: 'c', now: () => clock.t });
    const busy = fakeFetch([
      [TOKEN_URL, () => ({ authToken: 'token-1' })],
      ['/library/metadata/matches', () => new Response('slow down', { status: 429 })],
    ]);
    await expect(other.fetch(makeCtx(busy, { imdbId: 'tt3000001' }))).rejects.toThrow(/429/);
    expect(limited.pausedFor()).toBe(10 * 60_000);
  });
});

describe('mubi provider', () => {
  it('maps countries and parses the language code from the file name, including a third market code', () => {
    expect(mubiCountry('de-DE')).toBe('DE');
    expect(mubiCountry('de')).toBe('DE');
    expect(mubiCountry('pt-BR')).toBe('BR');
    expect(mubiCountry('xx')).toBeNull();
    expect(
      trailerLanguage(
        'https://trailers.mubicdn.net/1/optimised/1080p-t-x-2025_de_de_807.5_1920_1080_1778048168.mp4',
      ),
    ).toBe('de');
    // Without the duration field: `_en_us_<w>_<h>_<ts>`.
    expect(
      trailerLanguage(
        'https://trailers.mubicdn.net/9/optimised/720p-t-breaking-bad_en_us_1280_720_1741944527.mp4',
      ),
    ).toBe('en');
    expect(trailerLanguage('https://trailers.mubicdn.net/1/x.mp4')).toBeNull();
    const lang = (name: string) => trailerLanguage(`https://trailers.mubicdn.net/1/optimised/${name}`);
    expect(lang('1080p-t-kimi-no-na-wa_en_us_jp_1003.389_1920_1080_1780534750.mp4')).toBe('en');
    expect(lang('1080p-t-kimi-no-na-wa_en_us_1768.411_1920_1080_1780532740.mp4')).toBe('en');
    expect(lang('1080p-t-shoplifters_en_us_1542278661.mp4')).toBe('en');
    expect(lang('720p-t-spirited-away_en_us_1280_720_1538865854.mp4')).toBe('en');
    expect(lang('720p-t-oppenheimer-2022_pt_br_1507.154_1280_720_1671413185.mp4')).toBe('pt');
    expect(lang('720p-t-oppenheimer-2022_it_it_1491.814_1280_720_1671412978.mp4')).toBe('it');
  });
  it('the audio is a guess from the market code and the original language, always `market-code` evidence', () => {
    // English original: the other markets' files are probably dubs (F1 `fr_fr` and Dune `pt_br` turned out to be English audio)
    for (const code of ['fr', 'es', 'it', 'pt', 'de'])
      expect(trailerAudio(code, 'en')).toEqual({ lang: code, evidence: 'market-code' });
    expect(trailerAudio('en', 'en')).toEqual({ lang: 'en', evidence: 'market-code' });
    // Foreign original in the English market (Shoplifters, Spirited Away, Kimi no na wa): probably the original audio, subtitled
    // (the Spirited Away `en_us` file is an English dub: only a guess)
    expect(trailerAudio('en', 'ja')).toEqual({ lang: 'ja', evidence: 'market-code' });
    expect(trailerAudio('en', 'es')).toEqual({ lang: 'es', evidence: 'market-code' });
    expect(trailerAudio('fr', 'ja')).toEqual({ lang: 'ja', evidence: 'market-code' });
    // The market's own language
    expect(trailerAudio('fr', 'fr-FR')).toEqual({ lang: 'fr', evidence: 'market-code' });
    // Original unknown: the code is all there is
    expect(trailerAudio('en')).toEqual({ lang: 'en', evidence: 'market-code' });
    expect(trailerAudio('de')).toEqual({ lang: 'de', evidence: 'market-code' });
  });
  const japanese = (file: string) => ({
    optimised_trailers: [
      { url: `https://trailers.mubicdn.net/1/optimised/1080p-t-${file}`, profile: '1080p' },
      { url: `https://trailers.mubicdn.net/1/optimised/240p-t-${file}`, profile: '240p' },
    ],
  });
  it('Kimi no na wa: the `_en_us_jp_` file is Japanese audio for a Japanese profile and no English hit', async () => {
    const fake = fakeFetch([
      [
        /api\.mubi\.com\/v3\/films\//,
        () => japanese('kimi-no-na-wa_en_us_jp_1003.389_1920_1080_1780534750.mp4'),
      ],
      [/trailers\.mubicdn\.net/, () => syntheticMp4('eng')],
    ]);
    const ctx = makeCtx(fake, {
      imdbId: 'tt5311514',
      languages: ['ja'],
      ids: { mubi: '155526', originalLanguage: 'ja' },
    });
    const found = await createMubiProvider().fetch(ctx);
    expect(found.map((c) => c.audio)).toEqual([[{ lang: 'ja', evidence: 'market-code' }]]);
    expect(found[0]!.url).toContain('kimi-no-na-wa_en_us_jp_');
    // English profile: the same file says "ja", which an English profile does not want (selection drops it)
    const en = await createMubiProvider().fetch(
      makeCtx(fake, {
        imdbId: 'tt5311514',
        languages: ['en'],
        ids: { mubi: '155526', originalLanguage: 'ja' },
      }),
    );
    expect(en.map((c) => c.audio[0]!.lang)).toEqual(['ja']);
  });
  it('a French file of a Korean original is guessed as the original audio; the mdhd tag (it repeats the market) is not even read', async () => {
    const fake = fakeFetch([
      [/api\.mubi\.com\/v3\/films\//, () => japanese('parasite_fr_fr_1280_720_1538865854.mp4')],
      [/trailers\.mubicdn\.net/, () => syntheticMp4('fra')],
    ]);
    const [c] = await createMubiProvider().fetch(
      makeCtx(fake, { imdbId: 'tt6751668', languages: ['fr'], ids: { mubi: '1', originalLanguage: 'ko' } }),
    );
    expect(c!.audio).toEqual([{ lang: 'ko', evidence: 'market-code' }]);
    expect(fake.calls.filter((u) => u.includes('mubicdn'))).toHaveLength(0);
  });
  it('orders trailer options by height', () => {
    const options = trailerOptions(JSON.parse(fixture('mubi/odyssey.json')));
    expect(options.map((o) => o.height)).toEqual([1080, 720, 240]);
  });
  it('reads the audio language from mdhd (MUBI files say "eng" even when dubbed: encoder default)', () => {
    expect(mp4AudioLanguage(syntheticMp4('eng'))).toBe('eng');
    expect(mp4AudioLanguage(syntheticMp4('ger'))).toBe('ger');
    expect(mp4AudioLanguage(syntheticMp4('und'))).toBeNull();
    expect(mp4AudioLanguage(new Uint8Array([1, 2, 3]))).toBeNull();
  });
  const mubiFake = (name: string, head: Uint8Array = syntheticMp4('eng')) =>
    fakeFetch([
      [/api\.mubi\.com\/v3\/films\//, () => fixture(`mubi/${name}.json`)],
      [/trailers\.mubicdn\.net/, () => head],
    ]);
  it('Odyssey: German trailer with market-code evidence, marked as not verified in the description, 1080p', async () => {
    const fake = mubiFake('odyssey');
    const ctx = makeCtx(fake, { imdbId: 'tt33764258', ids: { mubi: '432035' } });
    const [c] = await createMubiProvider().fetch(ctx);
    expect(c).toMatchObject({
      providerId: 'mubi',
      container: 'mp4',
      height: 1080,
      audio: [{ lang: 'de', evidence: 'market-code' }],
    });
    expect(c!.url).toContain('1080p-t-the-odyssey-2025_de_de_');
    expect(c!.description).toBe('MUBI · market de · audio not verified');
    // `mdhd` repeats the market or the encoder default: the file is not probed at all
    expect(fake.calls.filter((u) => u.includes('mubicdn'))).toHaveLength(0);
  });
  const filmFile = (file: string) => ({
    optimised_trailers: [
      { url: `https://trailers.mubicdn.net/1/optimised/1080p-t-${file}`, profile: '1080p' },
    ],
  });
  it('F1, Dune and Spirited Away: the file is market-code evidence, never track, label or url-code', async () => {
    const cases = [
      // [file, profile language, original language, guessed audio language, description]
      ['f1_fr_fr_100.5_1920_1080_1.mp4', 'fr', 'en', 'fr', 'MUBI · market fr · audio not verified'],
      ['dune_pt_br_100.5_1920_1080_1.mp4', 'pt-BR', 'en', 'pt', 'MUBI · market pt · audio not verified'],
      [
        'spirited-away_en_us_1280_720_1538865854.mp4',
        'ja',
        'ja',
        'ja',
        'MUBI · market en, ja assumed (original language) · audio not verified',
      ],
    ] as const;
    for (const [file, lang, original, audio, text] of cases) {
      const fake = fakeFetch([[/api\.mubi\.com/, () => filmFile(file)]]);
      const [c] = await createMubiProvider().fetch(
        makeCtx(fake, { imdbId: 'tt1', languages: [lang], ids: { mubi: '1', originalLanguage: original } }),
      );
      expect(c!.audio, file).toEqual([{ lang: audio, evidence: 'market-code' }]);
      expect(c!.description, file).toBe(text);
      expect(fake.calls.filter((u) => u.includes('mubicdn'))).toHaveLength(0);
    }
  });

  it('sends the country header and one request per distinct country', async () => {
    const seen: string[] = [];
    const fake = fakeFetch([
      [
        /api\.mubi\.com/,
        (_u, init) => {
          seen.push((init.headers as Record<string, string>)['Client-Country']!);
          return fixture('mubi/oppenheimer.json');
        },
      ],
      [/mubicdn/, () => syntheticMp4('eng')],
    ]);
    await createMubiProvider().fetch(
      makeCtx(fake, { imdbId: 'tt15398776', languages: ['de-DE', 'de', 'en'], ids: { mubi: '317388' } }),
    );
    expect(seen.sort()).toEqual(['DE', 'US']);
  });
});

describe('mubi: a market code is the weakest evidence in selection', () => {
  const settings = (
    preferredLanguage: string,
    extra: Partial<SelectionSettings> = {},
  ): SelectionSettings => ({
    preferredLanguage,
    fallbackLanguages: [],
    fallbackEnabled: false,
    preferredQuality: 1080,
    maxTrailers: 5,
    ...extra,
  });

  let seq = 0;
  function cand(providerId: string, audio: AudioInfo, extra: Partial<Candidate> = {}): Candidate {
    seq += 1;
    return {
      id: `c${seq}`,
      providerId,
      sourceLabel: providerId,
      title: 'Trailer',
      kind: 'trailer',
      url: `https://cdn.example/${providerId}/${seq}.mp4`,
      container: 'mp4',
      audio: [audio],
      ...extra,
    };
  }
  const mubi = (lang: string, extra: Partial<Candidate> = {}) =>
    cand('mubi', { lang, evidence: 'market-code' }, { sourceLabel: 'MUBI', ...extra });
  const dropped = (r: ReturnType<typeof selectTrailers>, c: Candidate): string => {
    const d = r.decisions.find((x) => x.candidateId === c.id)!.result;
    return d.decision === 'dropped' ? d.reason : 'selected';
  };

  it('a market-code file gives way to a source with a track or a label (F1 fr, Dune pt-BR, Spirited Away ja)', () => {
    const apple = cand('apple-tv', { lang: 'fr', evidence: 'track' });
    const m = mubi('fr');
    const r = selectTrailers([m, apple], settings('fr-FR'));
    expect(r.selected.map((s) => s.candidate.id)).toEqual([apple.id]);
    expect(dropped(r, m)).toBe('fr-FR has a trailer with better language evidence than a market code');
    // a label counts too (AlloCiné VF, AdoroCinema "Dublado")
    const label = cand('webedia', { lang: 'fr', evidence: 'label' });
    expect(selectTrailers([m, label], settings('fr-FR')).selected.map((s) => s.candidate.id)).toEqual([
      label.id,
    ]);
    const adoro = cand('webedia', { lang: 'pt', evidence: 'label' });
    expect(
      selectTrailers([mubi('pt'), adoro], settings('pt-BR')).selected.map((s) => s.candidate.id),
    ).toEqual([adoro.id]);
    const track = cand('apple-tv', { lang: 'ja', evidence: 'track' });
    expect(
      selectTrailers([mubi('ja'), track], settings('ja-JP')).selected.map((s) => s.candidate.id),
    ).toEqual([track.id]);
  });

  it('is still used where it is the only option, and says so in the description', () => {
    const m = mubi('ja', {
      description: 'MUBI · market en, ja assumed (original language) · audio not verified',
    });
    const r = selectTrailers([m], settings('ja-JP'));
    expect(r.selected).toHaveLength(1);
    expect(r.selected[0]!.evidence).toBe('market-code');
    expect(r.resultClass).toBe('preferred');
    expect(itemDescription(r.selected[0]!)).toContain('Japanese market file (audio not verified)');
    expect(itemDescription(r.selected[0]!)).not.toContain('(market-code)');
  });
  it('only a track or a label displaces it: Plex (provider-default) keeps its place beside it, ranked above', () => {
    const plex = cand('plex', { lang: 'en', evidence: 'provider-default' }, { height: 720 });
    const m = mubi('en', { height: 1080 });
    const r = selectTrailers([m, plex], settings('en-US'));
    expect(r.selected.map((s) => s.candidate.providerId)).toEqual(['plex', 'mubi']);
  });
  it('a MUBI file in the fallback language does not disturb a preferred language it has no competitor for', () => {
    const appleEn = cand('apple-tv', { lang: 'en', evidence: 'track' });
    const m = mubi('fr');
    const r = selectTrailers(
      [m, appleEn],
      settings('fr-FR', { fallbackEnabled: true, fallbackLanguages: ['en'] }),
    );
    // French exists only as a market code: it is still the preferred language and wins over the fallback
    expect(r.selected.map((s) => s.candidate.providerId)).toEqual(['mubi']);
  });
  it('series: the series-level MUBI trailer stays as the only series-level option, and yields to a labelled one', () => {
    const level = mubi('fr', { title: 'Trailer' });
    const season = cand(
      'webedia',
      { lang: 'fr', evidence: 'label' },
      { title: 'Lupin - saison 1 Bande-annonce VF' },
    );
    const only = selectTrailers([level], settings('fr-FR'), 'series');
    expect(only.selected.map((s) => s.candidate.id)).toEqual([level.id]);
    const both = selectTrailers([level, season], settings('fr-FR'), 'series');
    expect(both.selected.map((s) => s.candidate.id)).toEqual([season.id]);
  });
});

const masterFixture = (name: string) =>
  readFileSync(new URL(`./fixtures/apple/${name}.master.m3u8`, import.meta.url), 'utf8');
const BASE = 'https://play-edge.itunes.apple.com/WebObjects/MZPlayLocal.woa/hls/playlist.m3u8';

describe('hls master parsing', () => {
  it('maps odd cinema sizes to the nominal tier', () => {
    expect(nominalHeight(1920, 870)).toBe(1080);
    expect(nominalHeight(3840, 2160)).toBe(2160);
    expect(nominalHeight(2560, 1440)).toBe(1440);
    expect(nominalHeight(1280, 720)).toBe(720);
    expect(nominalHeight(480, 270)).toBe(270);
    expect(nominalHeight(undefined, undefined)).toBeNull();
  });
  it('describes the F1 UHD master: English default, German present, audio description flagged', () => {
    const master = parseMaster(masterFixture('f1'), BASE)!;
    const summary = describeMaster(master);
    expect(summary.multiAudio).toBe(true);
    expect(summary.defaultLang).toBe('en');
    expect(summary.drm).toBe(false);
    expect(summary.maxHeight).toBe(2160);
    expect(summary.audio.some((a) => a.lang === 'de' && !a.isAudioDescription && !a.isDefault)).toBe(true);
    expect(summary.audio.some((a) => a.lang === 'de' && a.isAudioDescription)).toBe(true);
    expect(master.variants.length).toBe(477);
    expect(master.iframeCount).toBeGreaterThan(0);
  });
  it('describes the Oppenheimer store master as single-audio de-DE', () => {
    const summary = describeMaster(parseMaster(masterFixture('oppenheimer'), BASE)!);
    expect(summary.multiAudio).toBe(false);
    expect(summary.defaultLang).toBe('de-DE');
    expect(summary.audio.map((a) => a.lang)).toEqual(['de-DE']);
  });
  it('flags DRM via SESSION-KEY and EXT-X-KEY but not METHOD=NONE', () => {
    const base = '#EXTM3U\n';
    expect(parseMaster(`${base}#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://x"\n`, BASE)!.drm).toBe(true);
    expect(parseMaster(`${base}#EXT-X-KEY:METHOD=AES-128,URI="https://k"\n`, BASE)!.drm).toBe(true);
    expect(parseMaster(`${base}#EXT-X-KEY:METHOD=NONE\n`, BASE)!.drm).toBe(false);
  });
  it('resolves relative variant URIs and drops non-https ones', () => {
    const text = [
      '#EXTM3U',
      '#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080',
      'v/1080.m3u8',
      '#EXT-X-STREAM-INF:BANDWIDTH=2',
      'http://insecure.example/x.m3u8',
    ].join('\r\n');
    const [a, b] = parseMaster(text, 'https://cdn.example/a/master.m3u8')!.variants;
    expect(a!.uri).toBe('https://cdn.example/a/v/1080.m3u8');
    expect(b!.uri).toBeNull();
  });
  it('reads quoted values with commas and equals signs, comments between STREAM-INF and the URI, media playlists, EXT-X-DEFINE and VIDEO renditions', () => {
    const text = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n\n# a comment\nv.m3u8\n';
    expect(parseMaster(text, 'https://cdn.example/m.m3u8')!.variants[0]!.uri).toBe(
      'https://cdn.example/v.m3u8',
    );
    const named =
      '#EXTM3U\n#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Deutsch, Dub=1 (HE)",LANGUAGE="de",URI="https://c.example/a.m3u8"\n';
    const [rendition] = parseMaster(named, BASE)!.audio;
    expect(rendition!.name).toBe('Deutsch, Dub=1 (HE)');
    expect(rendition!.language).toBe('de');
    expect(rendition!.groupId).toBe('a');
    expect(parseMaster('#EXTM3U\n#EXTINF:6,\ns.ts', BASE)!.isMediaPlaylist).toBe(true);
    expect(parseMaster('#EXTM3U\n#EXT-X-DEFINE:NAME="a",VALUE="b"', BASE)!.hasDefine).toBe(true);
    expect(
      parseMaster('#EXTM3U\n#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="v",NAME="x"', BASE)!.hasVideoRenditions,
    ).toBe(true);
  });

  it('flags encrypted media playlists only', () => {
    expect(
      mediaPlaylistHasDrm('#EXTM3U\n#EXT-X-KEY:METHOD=SAMPLE-AES,URI="skd://k"\n#EXTINF:6,\ns.mp4'),
    ).toBe(true);
    expect(mediaPlaylistHasDrm('#EXTM3U\n#EXT-X-KEY:METHOD=NONE\n#EXTINF:6,\ns.mp4')).toBe(false);
    expect(mediaPlaylistHasDrm('#EXTM3U\n#EXTINF:6,\ns.mp4')).toBe(false);
  });

  it('the recorded masters carry no host-specific steering data', () => {
    for (const name of ['oppenheimer', 'f1', 'severance']) {
      for (const [, b64] of masterFixture(name).matchAll(/base64,([A-Za-z0-9+/=]+)/g)) {
        const decoded = Buffer.from(b64!, 'base64').toString();
        expect(decoded, name).not.toMatch(/Mozilla|Linux/);
        expect(decoded, name).toContain('asn=0');
        expect(decoded, name).toContain('region=XX');
      }
    }
  });
});

describe('probeHlsMaster', () => {
  const ladder = [
    '#EXTM3U',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Deutsch",LANGUAGE="de",URI="https://c.example/a.m3u8"',
    '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="https://c.example/ae.m3u8"',
    '#EXT-X-STREAM-INF:BANDWIDTH=5000000,CODECS="hvc1.2.4.L93.B0,mp4a.40.2",AUDIO="a",RESOLUTION=1920x1080',
    'https://c.example/v1080.m3u8',
  ].join('\n');

  it('a master with only 1080p+ HEVC is trimmable at 1080 and 2160 but not at 720 or best-compatible', async () => {
    const fake = fakeFetch([
      [/master/, ladder],
      [/v1080|\.m3u8/, MEDIA],
    ]);
    const result = await probeHlsMaster(
      createHttp(fake.fetch),
      'https://c.example/master.m3u8',
      ['de-DE'],
      {},
    );
    expect(result.ok && result.probe.hls.trimmable).toEqual({
      '2160': ['de'],
      '1080': ['de'],
      '720': [],
      'best-compatible': [],
    });
  });
  it('probes the media playlist under the redirected base', async () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Deutsch",LANGUAGE="de",DEFAULT=YES,URI="audio/de.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="avc1.640028,mp4a.40.2",AUDIO="a",RESOLUTION=1920x1080',
      'video/1080.m3u8',
    ].join('\n');
    const fake = fakeFetch([
      [
        /short\.example\/m\.m3u8/,
        () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://cdn.example/deep/path/master.m3u8' },
          }),
      ],
      [/cdn\.example\/deep\/path\/master\.m3u8/, master],
      [/cdn\.example\/deep\/path\/video\/1080\.m3u8/, MEDIA],
    ]);
    const result = await probeHlsMaster(
      createHttp(fake.fetch),
      'https://short.example/m.m3u8',
      ['de-DE'],
      {},
    );
    expect(result.ok && result.probe.hls.trimmable['1080']).toEqual(['de']);
    expect(fake.calls).toContain('https://cdn.example/deep/path/video/1080.m3u8');
  });
});

describe('providers without their id', () => {
  it('Apple TV and MUBI return nothing and make no request when the id map has no id', async () => {
    const fake = fakeFetch([]);
    expect(await createAppleTvProvider().fetch(makeCtx(fake, { imdbId: 'tt33764258' }))).toEqual([]);
    expect(await createMubiProvider().fetch(makeCtx(fake, { imdbId: 'tt1' }))).toEqual([]);
    expect(fake.calls).toEqual([]);
  });
});

describe('mubi: stored rows are read with the market-code evidence class', () => {
  it('a MUBI file stored with url-code evidence counts as market-code, other files are untouched', () => {
    let seq = 0;
    const cand = (providerId: string, audio: AudioInfo, extra: Partial<Candidate> = {}): Candidate => {
      seq += 1;
      return {
        id: `c${seq}`,
        providerId,
        sourceLabel: providerId,
        title: 'Trailer',
        kind: 'trailer',
        url: `https://cdn.example/${providerId}/${seq}.mp4`,
        container: 'mp4',
        audio: [audio],
        ...extra,
      };
    };
    const provider = (id: string) => ({ id, label: id, kind: 'direct', supports: () => true });
    const registry = {
      providers: [provider('mubi'), provider('apple-tv'), provider('stremio-addon')],
    } as unknown as Registry;
    const settings = {
      ...DEFAULT_SETTINGS,
      preferredLanguage: 'de-DE',
      enabledProviders: ['mubi', 'apple-tv', 'stremio-addon'],
    };
    const old = (providerId: string): Candidate => cand(providerId, { lang: 'de', evidence: 'url-code' });
    const viaAddon = cand(
      'stremio-addon',
      { lang: 'en', evidence: 'url-code' },
      { url: 'https://trailers.mubicdn.net/1/optimised/1080p-t-f1_en_us_100_1920_1080_1.mp4' },
    );
    const outcome = (c: Candidate) => ({
      status: 'ok' as const,
      candidates: [c],
      durationMs: 1,
      notes: [],
      at: 1,
    });
    const languages = languageKey(['de-DE']);
    const { runs } = runsFor(
      settings,
      'movie',
      [
        { providerId: 'mubi', languages, outcome: outcome(old('mubi')) },
        { providerId: 'apple-tv', languages, outcome: outcome(old('apple-tv')) },
        { providerId: 'stremio-addon', languages, outcome: outcome(viaAddon) },
      ] as unknown as CandidateRow[],
      registry,
    );
    const evidence = (id: string) =>
      runs.find((r) => r.provider.id === id)!.outcome!.candidates[0]!.audio[0]!.evidence;
    expect(evidence('mubi')).toBe('market-code');
    expect(evidence('apple-tv')).toBe('url-code');
    // a generic addon listing a MUBI file
    expect(evidence('stremio-addon')).toBe('market-code');
  });
});
