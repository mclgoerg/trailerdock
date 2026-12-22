import { afterEach, describe, expect, it, vi } from 'vitest';
import { createLimiter, type Limiter } from '../src/net/limiter.js';
import { createArdProvider, pickTeaser, streamAudio } from '../src/providers/ard.js';
import {
  COMINGSOON_TAGS,
  createComingsoonProvider,
  parseComingsoonCards,
  parseComingsoonVideo,
} from '../src/providers/comingsoon.js';
import {
  createEcarteleraProvider,
  ecarteleraVersion,
  parseSearchResults,
  parseVideoListing,
  parseVideoPage,
  pickMatch,
} from '../src/providers/ecartelera.js';
import {
  createFilmwebProvider,
  filmwebCodec,
  filmwebDubbedFile,
  FILMWEB_TAGS,
  parseFilmwebVideoApi,
  parseFilmwebVideoList,
  parseFilmwebVideoPage,
  versionLabel,
} from '../src/providers/filmweb.js';
import { createItunesProvider } from '../src/providers/itunes.js';
import {
  createKinodeProvider,
  parseFilm as parseKinoFilm,
  parseSearch as parseKinoSearch,
  parseVideos as parseKinoVideos,
  pickHit as pickKinoHit,
  titleLanguage,
} from '../src/providers/kinode.js';
import {
  buildQuery,
  createMediathekProvider,
  entryLanguage,
  entryMatches,
  geoOpen,
  type MvwAnswer,
} from '../src/providers/mediathek.js';
import {
  createMoviejonesProvider,
  parseSearch as parseMjSearch,
  parseTrailerCards,
  parseVideo as parseMjVideo,
  pickHit as pickMjHit,
  trailerLanguage,
} from '../src/providers/moviejones.js';
import { createPlexProvider } from '../src/providers/plex.js';
import type { ExternalIds } from '../src/providers/types.js';
import { versionLanguage } from '../src/providers/webedia.js';
import { makeCtx } from './helpers/ctx.js';
import { fakeFetch, fixture, type Route } from './helpers/fake-fetch.js';

const fast = () => createLimiter({ concurrency: 4, intervalMs: 0, maxWaitMs: 2000 });
const externalIds = (extra: Partial<ExternalIds> = {}): ExternalIds => ({
  imdbId: 'tt0',
  titles: [],
  ...extra,
});
const cloudflare403 = () =>
  new Response('<html><title>Just a moment...</title></html>', {
    status: 403,
    headers: {
      server: 'cloudflare',
      'content-type': 'text/html; charset=UTF-8',
      'cf-mitigated': 'challenge',
    },
  });

/** A real limiter that counts how many requests went through it (every request must). */
function spyLimiter(): Limiter & { used: () => number } {
  const real = fast();
  let used = 0;
  const wrap =
    (fn: Limiter | Limiter['priority']) =>
    <T>(task: () => Promise<T>) => {
      used += 1;
      return fn(task);
    };
  const spy = Object.assign(wrap(real), real, { priority: wrap(real.priority), used: () => used });
  return spy as unknown as Limiter & { used: () => number };
}

afterEach(() => vi.useRealTimers());

describe('moviejones', () => {
  const search = fixture('moviejones/search-oppenheimer.html');
  const film = fixture('moviejones/film-oppenheimer.html');
  const OPP = { title: 'Oppenheimer', titles: ['Oppenheimer'], year: 2023, originalLanguage: 'en' };

  it('reads the search hits and maps by exact normalized title and year', () => {
    {
      const hits = parseMjSearch(search);
      expect(hits).toContainEqual({
        id: '50357',
        slug: 'oppenheimer',
        title: 'Oppenheimer',
        kind: 'Film',
        year: 2023,
      });
      expect(hits).toContainEqual({
        id: '43853',
        slug: 'norman',
        title: 'Norman',
        kind: 'Film',
        year: 2016,
        altTitle: 'Norman - The Moderate Rise and Tragic Fall of a New York Fixer',
      });
    }
    {
      const hits = parseMjSearch(search);
      expect(pickMjHit(hits, externalIds(OPP))?.id).toBe('50357');
      expect(pickMjHit(hits, externalIds({ ...OPP, year: 2024 }))?.id).toBe('50357');
      expect(pickMjHit(hits, externalIds({ ...OPP, year: 2019 }))).toBeNull();
      expect(pickMjHit(hits, externalIds({ ...OPP, year: undefined }))).toBeNull();
      expect(pickMjHit(hits, externalIds({ title: 'Oppenheim', titles: [], year: 2023 }))).toBeNull();
      expect(pickMjHit(hits, externalIds({ title: 'Opp', titles: [], year: 2023 }))).toBeNull();
      // The original title shown under the German one counts.
      expect(
        pickMjHit(
          hits,
          externalIds({
            titles: ['Norman - The Moderate Rise and Tragic Fall of a New York Fixer'],
            year: 2016,
          }),
        )?.id,
      ).toBe('43853');
      expect(pickMjHit(hits, externalIds({ title: 'Norman', year: 2016 }))?.id).toBe('43853');
      expect(
        pickMjHit(
          [{ id: '1', slug: 's', title: 'Oppenheimer', kind: 'Serie', year: 2023 }],
          externalIds(OPP),
        ),
      ).toBeNull();
    }
  });
  it('reads the VideoObject and trailer cards and tags languages: _dt is url-code, inLanguage and the original language are labels', () => {
    {
      expect(parseMjVideo(film)).toMatchObject({
        url: 'https://www.moviejones.de/trailer/oppenheimer_trl2_dt.mp4',
        name: 'Oppenheimer Trailer 2 (dt.)',
        lang: 'de',
      });
      expect(parseMjVideo(film.replace('www.moviejones.de/trailer', 'evil.example/trailer'))).toBeNull();
      expect(parseTrailerCards(film).map((c) => c.title)).toEqual([
        '"Oppenheimer" Trailer 2',
        '"Oppenheimer" Trailer 1 (dt.)',
        '"Oppenheimer" Trailer 1',
      ]);
    }
    {
      const v = (url: string, name: string, lang?: string) => ({
        url: `https://www.moviejones.de/trailer/${url}`,
        name,
        lang,
      });
      expect(trailerLanguage(v('x_trl1_dt.mp4', 'X Trailer 1 (dt.)', 'de'))).toEqual({
        lang: 'de',
        evidence: 'url-code',
      });
      expect(trailerLanguage(v('x_trl1.mp4', 'X Trailer 1 (dt.)'))).toEqual({
        lang: 'de',
        evidence: 'label',
      });
      expect(trailerLanguage(v('x_trl1.mp4', 'X Trailer 1', 'en'))).toEqual({
        lang: 'en',
        evidence: 'label',
      });
      expect(trailerLanguage(v('x_trl1.mp4', 'X Trailer 1'), 'fr')).toEqual({
        lang: 'fr',
        evidence: 'label',
      });
      expect(trailerLanguage(v('x_trl1.mp4', 'X Trailer 1'))).toBeNull();
    }
  });
  const routes = () =>
    fakeFetch([
      [/moviejones\.de\/suche\//, () => search],
      [/filme\/50357\/oppenheimer\.html/, () => film],
      [/trailer\/oppenheimer-trailer-2_21479/, () => fixture('moviejones/trailer-oppenheimer-en.html')],
      [/trailer\/oppenheimer-trailer-1-dt_21267/, () => fixture('moviejones/trailer-oppenheimer-1-dt.html')],
    ]);
  it('returns DF with url-code and OV with label evidence', async () => {
    const fake = routes();
    const ctx = makeCtx(fake, { imdbId: 'tt15398776', ids: OPP, languages: ['de-DE', 'en'] });
    const provider = createMoviejonesProvider({ limiter: fast() });
    const found = await provider.fetch(ctx);
    expect(found.map((c) => [c.url!.split('/').pop(), c.audio[0]!.lang, c.audio[0]!.evidence])).toEqual([
      ['oppenheimer_trl2_dt.mp4', 'de', 'url-code'],
      ['oppenheimer_trl2.mp4', 'en', 'label'],
      ['oppenheimer_trl1_dt.mp4', 'de', 'url-code'],
    ]);
    expect(found[0]).toMatchObject({ providerId: 'moviejones', container: 'mp4', kind: 'trailer' });
    expect(provider).toMatchObject({
      id: 'moviejones',
      label: 'moviejones.de',
      kind: 'direct',
      languages: ['de', 'en'],
      countries: ['DE'],
    });
  });
  it('rejects wrong hits without opening a film page; series are unsupported', async () => {
    const fake = routes();
    const provider = createMoviejonesProvider({ limiter: fast() });
    expect(await provider.fetch(makeCtx(fake, { imdbId: 'tt1', ids: { ...OPP, year: 1999 } }))).toEqual([]);
    expect(fake.calls.filter((u) => u.includes('/filme/'))).toHaveLength(0);
    expect(await provider.fetch(makeCtx(fake, { imdbId: 'tt1', type: 'series', ids: OPP }))).toEqual([]);
    expect(provider.supports('de-DE', 'series')).toBe(false);
    expect(provider.supports('de-DE', 'movie')).toBe(true);
    expect(provider.supports('fr', 'movie')).toBe(false);
    expect(provider.hasIds!(externalIds(), 'movie')).toBe(false);
    expect(provider.hasIds!(externalIds({ titles: ['A'] }), 'movie')).toBe(true);
  });
  it('reports failed trailer pages as partial', async () => {
    const fake = fakeFetch([
      [/moviejones\.de\/suche\//, () => search],
      [/filme\/50357\/oppenheimer\.html/, () => film],
      [/\/trailer\//, () => new Response('x', { status: 500 })],
    ]);
    const ctx = makeCtx(fake, { imdbId: 'tt15398776', ids: OPP, languages: ['de-DE', 'en'] });
    const found = await createMoviejonesProvider({ limiter: fast() }).fetch(ctx);
    expect(found).toHaveLength(1);
    expect(ctx.partials).toHaveLength(1);
  });
});

describe('kino.de', () => {
  const oppPage = fixture('kinode/film-oppenheimer-2023.html');
  const f1Page = fixture('kinode/film-f1-der-film-2025.html');
  const master = fixture('kinode/playlist-1080.m3u8');
  const OPP = { title: 'Oppenheimer', titles: ['Oppenheimer'], year: 2023, originalLanguage: 'en' };
  const F1 = {
    title: 'F1',
    titles: ['F1'],
    localTitles: { de: 'F1 - Der Film' },
    year: 2025,
    originalLanguage: 'en',
  };
  it('reads the language label, the search hits (exact title and year) and the film page (CDN MP4s only)', () => {
    {
      expect(titleLanguage('Oppenheimer | Trailer deutsch #2')).toEqual({ lang: 'de', evidence: 'label' });
      expect(titleLanguage('F1 – Teaser-Trailer Deutsch')?.lang).toBe('de');
      expect(titleLanguage('Oppenheimer - Trailer 2 Englisch')).toEqual({ lang: 'en', evidence: 'label' });
      expect(titleLanguage('Anatomie - Trailer Französisch')?.lang).toBe('fr');
      expect(titleLanguage('X Trailer (OV)', 'ja')).toEqual({ lang: 'ja', evidence: 'label' });
      expect(titleLanguage('X Trailer (OmU)')).toBeNull();
      expect(titleLanguage('X - Trailer 1')).toBeNull();
    }
    {
      const hits = parseKinoSearch(fixture('kinode/search-oppenheimer.html'));
      expect(hits[0]).toEqual({ path: '/film/oppenheimer-2023/', title: 'Oppenheimer', year: 2023 });
      expect(hits.every((h) => /^\/film\/[a-z0-9-]+-\d{4}\/$/.test(h.path))).toBe(true);
      expect(pickKinoHit(hits, externalIds(OPP))?.path).toBe('/film/oppenheimer-2023/');
      expect(pickKinoHit(hits, externalIds({ ...OPP, year: 2020 }))).toBeNull();
      expect(pickKinoHit(hits, externalIds({ ...OPP, title: 'Oppenheimer 2', titles: [] }))).toBeNull();
    }
    {
      expect(parseKinoFilm(oppPage)).toEqual({ name: 'Oppenheimer', year: 2023 });
      const videos = parseKinoVideos(oppPage);
      expect(videos.map((v) => v.name)).toEqual([
        'Oppenheimer - Trailer 2 Englisch',
        'Oppenheimer | Trailer deutsch #2',
        'Oscars 2024: Alle Gewinner der Preisverleihung',
      ]);
      expect(videos[0]).toMatchObject({
        videoId: '1683954414',
        url: 'https://reels-cdn.stroeermb.de/1683954414/v4/1080p.mp4',
        durationSec: 186,
        regions: ['DE', 'AT', 'CH'],
      });
      expect(parseKinoVideos(oppPage.replaceAll('reels-cdn.stroeermb.de', 'evil.example'))).toEqual([]);
    }
  });
  const routes = (page = oppPage, playlist = master) =>
    fakeFetch([
      [/kino\.de\/film\/oppenheimer-2023\//, () => page],
      [/playlist\.m3u8/, () => playlist],
    ]);
  it('returns German first, English labelled, and skips the non-trailer video', async () => {
    const fake = routes();
    const ctx = makeCtx(fake, { imdbId: 'tt15398776', ids: OPP, languages: ['de-DE', 'en'] });
    const provider = createKinodeProvider({ limiter: fast() });
    const found = await provider.fetch(ctx);
    expect(found.map((c) => [c.title, c.audio[0]!.lang, c.audio[0]!.evidence, c.height])).toEqual([
      ['Oppenheimer | Trailer deutsch #2', 'de', 'label', 1080],
      ['Oppenheimer - Trailer 2 Englisch', 'en', 'label', 1080],
    ]);
    expect(found[0]).toMatchObject({
      providerId: 'kinode',
      container: 'mp4',
      url: expect.stringContaining('/v4/1080p.mp4'),
    });
    expect(fake.calls.some((u) => u.endsWith('.mp4'))).toBe(false);
    expect(provider).toMatchObject({
      id: 'kinode',
      label: 'kino.de',
      kind: 'direct',
      languages: ['de', 'en'],
      countries: ['DE'],
    });
  });
  it('picks the best height the ladder lists, up to 2160p', async () => {
    const withUhd =
      master +
      '\n#EXT-X-STREAM-INF:PROGRAM-ID=1,BANDWIDTH=12000000,NAME="2160p",RESOLUTION=3840x2160\n2160p.m3u8\n';
    const ctx = makeCtx(routes(oppPage, withUhd), { imdbId: 'tt15398776', ids: OPP, languages: ['de-DE'] });
    const [c] = await createKinodeProvider({ limiter: fast() }).fetch(ctx);
    expect(c!.height).toBe(2160);
    expect(c!.url).toBe('https://reels-cdn.stroeermb.de/1170703652/v4/2160p.mp4');
  });
  it('keeps the page MP4 and reports partial when the playlist fails', async () => {
    const fake = fakeFetch([
      [/kino\.de\/film\//, () => oppPage],
      [/playlist\.m3u8/, () => new Response('x', { status: 500 })],
    ]);
    const ctx = makeCtx(fake, { imdbId: 'tt15398776', ids: OPP, languages: ['de-DE'] });
    const found = await createKinodeProvider({ limiter: fast() }).fetch(ctx);
    expect(found[0]!.url).toContain('1080p.mp4');
    expect(ctx.partials).toHaveLength(1);
  });
  it('uses the German title for the slug', async () => {
    const fake = fakeFetch([
      [/kino\.de\/film\/f1-der-film-2025\//, () => f1Page],
      [/playlist\.m3u8/, () => master],
    ]);
    const ctx = makeCtx(fake, { imdbId: 'tt16311594', ids: F1, languages: ['de-DE'] });
    const found = await createKinodeProvider({ limiter: fast() }).fetch(ctx);
    expect(found.map((c) => c.audio[0]!.lang)).toEqual(['de']);
    expect(found[0]!.kind).toBe('teaser');
  });
  it('falls back to the search when the slug does not exist, and rejects a page for another film', async () => {
    const fake = fakeFetch([
      [/kino\.de\/film\/oppenheimer-2023\//, () => oppPage],
      [/kino\.de\/film\/oppenheimer-der-film-2023\//, () => null],
      [/kino\.de\/se\//, () => fixture('kinode/search-oppenheimer.html')],
      [/playlist\.m3u8/, () => master],
    ]);
    const ctx = makeCtx(fake, {
      imdbId: 'tt15398776',
      ids: { ...OPP, localTitles: { de: 'Oppenheimer - Der Film' } },
      languages: ['de-DE'],
    });
    expect((await createKinodeProvider({ limiter: fast() }).fetch(ctx)).length).toBe(1);
    expect(fake.calls.some((u) => u.includes('/se/'))).toBe(true);
    // The Oppenheimer page behind an F1 slug: wrong film, so nothing is returned.
    const wrong = makeCtx(
      fakeFetch([
        [/kino\.de\/film\/f1-der-film-2025\//, () => oppPage],
        [/kino\.de\/se\//, () => fixture('kinode/search-oppenheimer.html')],
      ]),
      { imdbId: 'tt16311594', ids: F1 },
    );
    expect(await createKinodeProvider({ limiter: fast() }).fetch(wrong)).toEqual([]);
  });
});

describe('MediathekViewWeb', () => {
  const babylon = fixture('mediathek/query-babylon-berlin.json');
  const BB = { title: 'Babylon Berlin', titles: ['Babylon Berlin'], originalLanguage: 'de' };
  const answer = (): MvwAnswer => JSON.parse(babylon) as MvwAnswer;
  const serve = (body: unknown, onRequest?: (init: RequestInit) => void) =>
    fakeFetch([
      [
        'mediathekviewweb.de/api/query',
        (_url, init) => {
          onRequest?.(init);
          return typeof body === 'string' ? body : JSON.stringify(body);
        },
      ],
    ]);
  const run = (
    body: unknown,
    extra: Parameters<typeof makeCtx>[1],
    onRequest?: (init: RequestInit) => void,
  ) => {
    const ctx = makeCtx(serve(body, onRequest), extra);
    return createMediathekProvider({ limiter: fast() })
      .fetch(ctx)
      .then((found) => ({ found, ctx }));
  };
  it('sends one text/plain POST with ANDed queries; Babylon Berlin gives German label trailers, geo-open paths first', async () => {
    {
      let seen: RequestInit | undefined;
      await run(babylon, { imdbId: 'tt4378376', type: 'series', ids: BB }, (init) => (seen = init));
      expect(seen!.method).toBe('POST');
      expect((seen!.headers as Record<string, string>)['Content-Type']).toBe('text/plain');
      expect(JSON.parse(seen!.body as string)).toEqual(buildQuery('Babylon Berlin'));
      expect(buildQuery('X').queries).toEqual([
        { fields: ['title', 'topic'], query: 'X' },
        { fields: ['title'], query: 'Trailer' },
      ]);
    }
    {
      const { found } = await run(babylon, { imdbId: 'tt4378376', type: 'series', ids: BB });
      expect(found.map((c) => c.title)).toEqual([
        'Trailer: Babylon Berlin Staffel 5',
        'Trailer zur vierten Staffel',
        'Trailer zur dritten Staffel',
        'Trailer: Das Babylon Berlin Game - Eine Nacht im Moka Efti',
      ]);
      expect(found[0]).toMatchObject({
        providerId: 'mediathek',
        container: 'mp4',
        height: 1080,
        durationSec: 108,
        audio: [{ lang: 'de', evidence: 'label' }],
      });
      expect(found[0]!.url).toContain('/int/');
      expect(found.at(-1)!.url).toContain('/geo/de-at-ch/');
      expect(found.every((c) => c.expiresAt === undefined)).toBe(true);
    }
  });
  it('OmU is the original language, and unknown without it', async () => {
    const swarm = fixture('mediathek/query-der-schwarm.json');
    const base = { imdbId: 'tt11128776', type: 'series' as const };
    const withOriginal = await run(swarm, {
      ...base,
      ids: { title: 'Der Schwarm', titles: [], originalLanguage: 'en' },
    });
    expect(withOriginal.found[0]).toMatchObject({ audio: [{ lang: 'en', evidence: 'label' }] });
    const without = await run(swarm, { ...base, ids: { title: 'Der Schwarm', titles: [] } });
    expect(without.found).toEqual([]);
    expect(without.ctx.events.some((e) => /original language is unknown/.test(e.message))).toBe(true);
  });
  it('tags (Audiodeskription, _originalversion_, OmU) and geo paths are classified', () => {
    {
      expect(entryLanguage('Trailer (Audiodeskription)', 'https://a.example/x/y.mp4')).toEqual({
        audio: { lang: 'de', evidence: 'label', isAudioDescription: true },
      });
      expect(entryLanguage('Trailer (OmU)', 'https://a.example/x.mp4', 'fr')).toEqual({
        audio: { lang: 'fr', evidence: 'label' },
      });
      expect(entryLanguage('Trailer (Originalversion)', 'https://a.example/x.mp4', 'fr')?.audio.lang).toBe(
        'fr',
      );
      expect(entryLanguage('Trailer', 'https://a.example/x_originalversion_1280.mp4', 'fr')).toEqual({
        audio: { lang: 'fr', evidence: 'url-code' },
      });
      expect(entryLanguage('Trailer (OmU)', 'https://a.example/x.mp4')).toBeNull();
      expect(entryLanguage('Trailer zur vierten Staffel', 'https://a.example/x.mp4')).toEqual({
        audio: { lang: 'de', evidence: 'label' },
      });
    }
    {
      expect(geoOpen('https://x.example/int/2026/a.mp4')).toBe(true);
      expect(geoOpen('https://x.example/none/zdf/a.mp4')).toBe(true);
      expect(geoOpen('https://swr-pd.ard-mcdn.de/swr/geo/de-at-ch/a.mp4')).toBe(false);
      expect(geoOpen('https://x.example/dach/a.mp4')).toBe(false);
    }
  });
  it('matches by title or topic, duration, year window; drops other shows and long videos', async () => {
    const data = answer();
    const base = data.result!.results![0]!;
    const entries = [
      { ...base, topic: 'Babylon Prag', title: 'Trailer: Babylon Prag' },
      { ...base, topic: 'Berlin Magazin', title: 'Trailer: Babylon Berlin Staffel 4' },
      { ...base, topic: 'Berlin Magazin', title: 'Trailer: Babylon Berlinale' },
      { ...base, title: 'Making of Babylon Berlin' },
      { ...base, duration: 600 },
      { ...base, duration: 90, title: 'Trailer: Babylon Berlin (Audiodeskription)' },
    ];
    const { found } = await run(
      { ...data, result: { results: entries } },
      { imdbId: 'tt4378376', type: 'series', ids: BB },
    );
    expect(found.map((c) => c.title)).toEqual([
      'Trailer: Babylon Berlin Staffel 4',
      'Trailer: Babylon Berlin (Audiodeskription)',
    ]);
    expect(found[1]!.audio[0]!.isAudioDescription).toBe(true);

    const movie = { ...base, timestamp: Date.UTC(2023, 5, 1) / 1000 };
    expect(entryMatches(movie, externalIds({ ...BB, year: 2023 }), 'movie')).toBe(true);
    expect(entryMatches(movie, externalIds({ ...BB, year: 1981 }), 'movie')).toBe(false);
    expect(entryMatches(movie, externalIds({ ...BB, year: 1981 }), 'series')).toBe(true);
  });
  it('applies an end date when an entry has one', async () => {
    const data = answer();
    const nowSec = Math.floor(Date.now() / 1000);
    const [a, b, c] = data.result!.results!;
    const { found } = await run(
      { ...data, result: { results: [{ ...a!, end: nowSec + 5 * 86400 }, { ...b!, end: nowSec - 60 }, c!] } },
      { imdbId: 'tt4378376', type: 'series', ids: BB },
    );
    expect(found).toHaveLength(2);
    expect(found[0]!.expiresAt).toBe(nowSec + 5 * 86400);
    expect(found[1]!.expiresAt).toBeUndefined();
  });
  it('an empty answer is empty; an error answer or a non-JSON body throws', async () => {
    const empty = await run(fixture('mediathek/query-empty.json'), {
      imdbId: 'tt17009710',
      ids: { title: 'Anatomie eines Falls', titles: [] },
    });
    expect(empty.found).toEqual([]);
    const ids2 = { imdbId: 'tt4378376', type: 'series' as const, ids: BB };
    await expect(run({ err: ['boom'] }, ids2)).rejects.toThrow(/error/);
    await expect(run('<html>nope</html>', ids2)).rejects.toThrow(/not JSON/);
  });
});

describe('ARD Mediathek', () => {
  const searchAnatomie = fixture('ard/search-anatomie-eines-falls.json');
  const grouping = fixture('ard/grouping-anatomie-eines-falls.json');
  const item = fixture('ard/item-trailer-anatomie-eines-falls.json');
  const ANAT = { title: 'Anatomie eines Falls', titles: ['Anatomy of a Fall'], originalLanguage: 'fr' };

  const serve = (over: { item?: string; grouping?: string; search?: string } = {}) =>
    fakeFetch([
      [/widgets\/ard\/search\/grouping/, () => over.search ?? searchAnatomie],
      [/pages\/ard\/grouping\//, () => over.grouping ?? grouping],
      [/pages\/ard\/item\//, () => over.item ?? item],
    ]);
  const run = (fake: ReturnType<typeof serve>, extra: Partial<Parameters<typeof makeCtx>[1]> = {}) =>
    createArdProvider({ limiter: fast() }).fetch(
      makeCtx(fake, { imdbId: 'tt17009710', ids: ANAT, ...extra }),
    );
  it('picks the exact title with the fitting asset type', () => {
    const teasers = (JSON.parse(searchAnatomie) as { teasers: never[] }).teasers;
    expect(pickTeaser(teasers, externalIds(ANAT), 'movie')?.id).toBe(
      'Y3JpZDovL2Rhc2Vyc3RlLmRlL2FuYXRvbWllZWluZXNmYWxsczI',
    );
    expect(pickTeaser(teasers, externalIds(ANAT), 'series')).toBeNull();
    expect(pickTeaser(teasers, externalIds({ title: 'Anatomie', titles: [] }), 'movie')).toBeNull();
    const babylon = (JSON.parse(fixture('ard/search-babylon-berlin.json')) as { teasers: never[] }).teasers;
    expect(
      pickTeaser(babylon, externalIds({ title: 'Babylon Berlin', titles: [] }), 'series')?.id,
    ).toBeTruthy();
    expect(pickTeaser(babylon, externalIds({ title: 'Babylon Berlin', titles: [] }), 'movie')).toBeNull();
    expect(pickTeaser(babylon, externalIds({ title: 'Berlin', titles: [] }), 'series')).toBeNull();
    expect(pickTeaser(babylon, externalIds({ title: 'Babylon Prag', titles: [] }), 'movie')).toBeNull();
  });
  it('follows search, grouping trailer and item; German MP4 on an open path', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-21T12:00:00Z'));
    const fake = serve();
    const found = await run(fake);
    expect(fake.calls).toHaveLength(3);
    expect(fake.calls[2]).toContain('/pages/ard/item/Y3JpZDovL2FyZC5kZS92aWRlby0xMDk0NQ?mcV6=true');
    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      providerId: 'ard',
      title: 'Trailer: Anatomie eines Falls',
      container: 'mp4',
      height: 1080,
      durationSec: 33,
      audio: [{ lang: 'de', evidence: 'label' }],
    });
    expect(found[0]!.url).toMatch(/\/int\/.*1920x1080.*\.mp4$/);
    expect(found[0]!.url).not.toContain('klaresprache');
    // availableTo is 2027-01-11, 21 days away: a real expiry.
    expect(found[0]!.expiresAt).toBe(Date.parse('2027-01-11T22:59:00Z') / 1000);
  });
  it('sets no expiry when the end is far off and drops depublished trailers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-10-01T12:00:00Z'));
    expect((await run(serve()))[0]!.expiresAt).toBeUndefined();
    vi.setSystemTime(new Date('2027-02-01T12:00:00Z'));
    expect(await run(serve())).toEqual([]);
  });
  it('skips shows without a trailer, geo-restricted paths and blocked items', async () => {
    const parsed = JSON.parse(grouping) as { trailer: Record<string, unknown> };
    const noTrailer = JSON.stringify({ ...parsed, trailer: undefined });
    expect(await run(serve({ grouping: noTrailer }))).toEqual([]);
    expect(await run(serve({ item: item.replaceAll('/int/', '/de/') }))).toEqual([]);
    expect(await run(serve({ item: item.replace('"geoblocked": false', '"geoblocked": true') }))).toEqual([]);
    const wrong = JSON.stringify({
      ...parsed,
      trailer: { ...parsed.trailer, coreAssetType: 'EXTRA_MAKING_OF' },
    });
    expect(await run(serve({ grouping: wrong }))).toEqual([]);
  });
  it('language: declared code, OmU is the original, description tracks are flagged', () => {
    const media = (kind: string, code = 'deu') => ({ audios: [{ kind, languageCode: code }] });
    expect(streamAudio(media('standard'), 'Trailer')).toEqual({ lang: 'de', evidence: 'label' });
    expect(streamAudio(media('standard'), 'Trailer (OmU)', 'fr')).toEqual({ lang: 'fr', evidence: 'label' });
    expect(streamAudio(media('audio-description'), 'Trailer')?.isAudioDescription).toBe(true);
    expect(streamAudio({ audios: [] }, 'Trailer')).toBeNull();
  });
});

describe('ComingSoon.it', () => {
  const videoPage = (vid: string, description = 'Trailer in Italiano') =>
    `<script type="application/ld+json">{"@type":"VideoObject","name":"X","description":"${description}","thumbnailUrl":"https://mr.comingsoon.it/imgdb/video/${vid}_big.jpg","contentUrl":"https://video.comingsoon.it/MP4/${vid}.mp4"}</script>`;
  it('tag table: "in Italiano" is the dub, subtitled or original wording is the original audio', () => {
    const v = (name: string) => versionLanguage(COMINGSOON_TAGS, name, 'en');
    expect(v('Il Nuovo Trailer Ufficiale in Italiano del Film - HD')).toEqual({
      lang: 'it',
      evidence: 'label',
    });
    expect(v('Dark 3: Il Trailer italiano Ufficiale della Serie TV Netflix - HD')).toEqual({
      lang: 'it',
      evidence: 'label',
    });
    expect(v('Trailer sottotitolato in italiano')).toEqual({ lang: 'en', evidence: 'label' });
    expect(v('Trailer VOST')).toEqual({ lang: 'en', evidence: 'label' });
    expect(v('Il Nuovo Trailer Ufficiale del Film - HD')).toEqual({
      lang: 'en',
      evidence: 'provider-default',
    });
    expect(versionLanguage(COMINGSOON_TAGS, 'Il Trailer', undefined)).toBeNull();
  });
  it('parses the listing cards, the default video and the page JSON-LD; files must be https on a comingsoon.it host', () => {
    {
      const html = fixture('comingsoon/listing-oppenheimer.html');
      const cards = parseComingsoonCards(html, '61803');
      expect(cards).toHaveLength(9);
      expect(cards[0]).toEqual({
        vid: '40375',
        title: 'Il Nuovo Trailer Ufficiale in Italiano del Film - HD',
      });
      expect(cards.find((c) => c.vid === '40761')?.title).toBe("Le riprese per l'IMAX - HD");
      // Cards that link to another title's id are not ours.
      expect(parseComingsoonCards(html, '99999')).toEqual([]);
      expect(parseComingsoonVideo(html)).toMatchObject({
        vid: '40375',
        url: 'https://video.comingsoon.it/MP4/40375.mp4',
        thumbnail: 'https://mr.comingsoon.it/imgdb/video/40375_big.jpg',
      });
      expect(
        parseComingsoonCards(fixture('comingsoon/listing-dark-series.html'), '1746').map((c) => c.vid),
      ).toEqual(['34073', '31934', '27703']);
    }
    {
      const ld = (url: string) =>
        `<script type="application/ld+json">{"@type":"VideoObject","contentUrl":"${url}"}</script>`;
      expect(parseComingsoonVideo(ld('https://video.comingsoon.it/MP4/1.mp4'))?.vid).toBe('1');
      expect(parseComingsoonVideo(ld('http://video.comingsoon.it/MP4/1.mp4'))).toBeNull();
      expect(parseComingsoonVideo(ld('https://video.comingsoon.it.evil.example/MP4/1.mp4'))).toBeNull();
      expect(parseComingsoonVideo(ld('https://evil.example/MP4/1.mp4'))).toBeNull();
      expect(parseComingsoonVideo(ld('https://video.comingsoon.it/other/1.mp4'))).toBeNull();
    }
  });
  it('Oppenheimer: Italian dubs, HD only where the file answers, SD otherwise', async () => {
    const limiter = spyLimiter();
    const fake = fakeFetch([
      [/MP4\/40375HD\.mp4/, new Response('x', { status: 206 })],
      [/MP4\/39581HD\.mp4/, () => new Response('nope', { status: 404 })],
      [/video\/\?vid=39581/, fixture('comingsoon/video-39581.html')],
      [/film\/x\/61803\/video\/$/, fixture('comingsoon/listing-oppenheimer.html')],
    ]);
    const ctx = makeCtx(fake, {
      imdbId: 'tt15398776',
      ids: { comingsoon: '61803', originalLanguage: 'en' },
      languages: ['it'],
    });
    const result = await createComingsoonProvider({ limiter }).fetch(ctx);
    expect(result.map((c) => [c.url, c.height])).toEqual([
      ['https://video.comingsoon.it/MP4/40375HD.mp4', 720],
      ['https://video.comingsoon.it/MP4/39581.mp4', 360],
    ]);
    expect(result.every((c) => c.audio[0]!.lang === 'it' && c.audio[0]!.evidence === 'label')).toBe(true);
    expect(result[0]).toMatchObject({ providerId: 'comingsoon', container: 'mp4', kind: 'trailer' });
    // listing + 1 video page (the default video's JSON-LD is in the listing) + 2 HD checks, all through the limiter.
    expect(fake.calls).toHaveLength(4);
    expect(limiter.used()).toBe(4);
    expect(ctx.partials).toEqual([]);
  });
  it('keeps the original-language trailers when that language is wanted too, and caches the pages', async () => {
    const fake = fakeFetch([
      [/MP4\/\d+HD\.mp4/, new Response('x', { status: 206 })],
      [/\?vid=(\d+)/, (url) => videoPage(/vid=(\d+)/.exec(url)![1]!, 'x')],
      [/film\/x\/61803\/video\/$/, fixture('comingsoon/listing-oppenheimer.html')],
    ]);
    const provider = createComingsoonProvider({ limiter: fast() });
    const ask = () =>
      makeCtx(fake, {
        imdbId: 'tt15398776',
        ids: { comingsoon: '61803', originalLanguage: 'en' },
        languages: ['it', 'en'],
      });
    const first = await provider.fetch(ask());
    expect(first.some((c) => c.audio[0]!.lang === 'en' && c.audio[0]!.evidence === 'provider-default')).toBe(
      true,
    );
    expect(first.length).toBeLessThanOrEqual(6);
    const calls = fake.calls.length;
    expect(await provider.fetch(ask())).toEqual(first);
    expect(fake.calls).toHaveLength(calls);
  });
  it('series: reads /serietv/{slug}/{id}/video/ with the series id', async () => {
    const fake = fakeFetch([
      [/serietv\/x\/1746\/video\/$/, fixture('comingsoon/listing-dark-series.html')],
      [/\?vid=31934/, videoPage('31934', 'Il Trailer Italiano Ufficiale della Serie TV - HD')],
      [/MP4\/\d+HD\.mp4/, () => new Response('nope', { status: 404 })],
    ]);
    const provider = createComingsoonProvider({ limiter: fast() });
    const ctx = makeCtx(fake, {
      imdbId: 'tt5753856',
      type: 'series',
      ids: { comingsoonSeries: '1746', originalLanguage: 'de' },
      languages: ['it'],
    });
    expect(provider.hasIds!(ctx.ids, 'series')).toBe(true);
    expect(provider.hasIds!(ctx.ids, 'movie')).toBe(false);
    const result = await provider.fetch(ctx);
    expect(result.map((c) => c.url)).toContain('https://video.comingsoon.it/MP4/34073.mp4');
    expect(fake.calls[0]).toBe('https://www.comingsoon.it/serietv/x/1746/video/');
  });
  it('all video pages failing is an error; some failing is a partial answer', async () => {
    const listing = fixture('comingsoon/listing-oppenheimer.html').replace(
      /<script type="application\/ld\+json">[\s\S]*?<\/script>/,
      '',
    );
    const make = (okVid: string | null) =>
      fakeFetch([
        [/MP4\/\d+HD\.mp4/, new Response('x', { status: 206 })],
        [
          /\?vid=(\d+)/,
          (url) =>
            /vid=(\d+)/.exec(url)![1] === okVid ? videoPage(okVid) : new Response('x', { status: 500 }),
        ],
        [/film\/x\/61803\/video\/$/, listing],
      ]);
    const ids = { comingsoon: '61803', originalLanguage: 'en' };
    await expect(
      createComingsoonProvider({ limiter: fast() }).fetch(
        makeCtx(make(null), { imdbId: 'tt1', ids, languages: ['it'] }),
      ),
    ).rejects.toThrow(/video page fetches failed/);
    const partial = makeCtx(make('40375'), { imdbId: 'tt1', ids, languages: ['it'] });
    const result = await createComingsoonProvider({ limiter: fast() }).fetch(partial);
    expect(result).toHaveLength(1);
    expect(partial.partials).toHaveLength(1);
  });
});

describe('Filmweb', () => {
  it('tag table: polski dubbing is the dub, napisy the original audio, and "polski" alone is a subtitled version (real names)', () => {
    {
      const v = (name: string, original?: string) =>
        versionLanguage(FILMWEB_TAGS, versionLabel(name), original);
      expect(v('Film Zwiastun polski dubbing', 'en')).toEqual({ lang: 'pl', evidence: 'label' });
      expect(v('Film Zwiastun PL')).toBeNull();
      expect(v('Film Zwiastun z polskimi napisami', 'en')).toEqual({ lang: 'en', evidence: 'label' });
      expect(v('Film Zwiastun napisy', 'fr')).toEqual({ lang: 'fr', evidence: 'label' });
      // Unmarked: the original audio, which for a Polish production is Polish.
      expect(v('Wśród nocnej ciszy sezon 1 Zwiastun nr 1', 'pl')).toEqual({
        lang: 'pl',
        evidence: 'provider-default',
      });
      expect(v('Oppenheimer Zwiastun nr 1', 'en')).toEqual({ lang: 'en', evidence: 'provider-default' });
      expect(v('Oppenheimer Zwiastun nr 1')).toBeNull();
      // A film title that contains "polski" must not count as a dub marker.
      expect(v('Polski film Zwiastun nr 1', 'en')).toEqual({ lang: 'en', evidence: 'provider-default' });
    }
    {
      const v = (name: string, original?: string) =>
        versionLanguage(FILMWEB_TAGS, versionLabel(name), original);
      for (const [name, original] of [
        ['Diuna: Część druga Zwiastun nr 3 (polski)', 'en'],
        ['Diuna: Część druga Zwiastun nr 2 (polski)', 'en'],
        ['Wednesday Zwiastun nr 2 (sezon 1, polski)', 'en'],
        ['Gra o tron Teaser nr 17 (sezon 8, polski)', 'en'],
      ] as const)
        expect(v(name, original), name).toEqual({ lang: 'en', evidence: 'provider-default' });
      // a Polish production tagged "polski" is Polish because it is the original, not because of the tag
      expect(v('Kler Zwiastun nr 1 (polski)', 'pl')).toEqual({ lang: 'pl', evidence: 'provider-default' });
      expect(v('Kler Zwiastun nr 1 (polski)')).toBeNull();
      // dubbing and voice-over stay Polish audio
      expect(v('Diuna Zwiastun (polski dubbing)', 'en')).toEqual({ lang: 'pl', evidence: 'label' });
      expect(v('Film Zwiastun polski lektor', 'en')).toEqual({ lang: 'pl', evidence: 'label' });
      expect(v('Film Zwiastun (dubbingiem)', 'en')).toEqual({ lang: 'pl', evidence: 'label' });
      // subtitles win over the "polski" in "polskie napisy"
      expect(v('Film Zwiastun (polskie napisy)', 'en')).toEqual({ lang: 'en', evidence: 'label' });
    }
  });
  const run = (
    routes: Route[],
    ids: { filmweb: string; originalLanguage?: string },
    languages = ['pl-PL'],
  ) => {
    const fake = fakeFetch(routes);
    return {
      fake,
      result: createFilmwebProvider({ limiter: fast() }).fetch(
        makeCtx(fake, { imdbId: 'tt1', ids, languages }),
      ),
    };
  };
  it('parses the list (foreign cuts skipped), the page and the API fallback; marks the codec', () => {
    {
      const list = parseFilmwebVideoList(fixture('filmweb/list-oppenheimer.html'));
      expect(list.map((v) => [v.id, v.kind, v.name])).toEqual([
        [65242, 'trailer', 'Oppenheimer Zwiastun nr 2'],
        [63619, 'trailer', 'Oppenheimer Zwiastun nr 1'],
      ]);
      const stille = parseFilmwebVideoList(fixture('filmweb/list-stille-nacht.html'));
      expect(stille.map((v) => [v.id, v.kind])).toEqual([
        [75096, 'trailer'],
        [75076, 'teaser'],
        [75049, 'teaser'],
      ]);
      expect(stille[0]!.name).toBe('Wśród nocnej ciszy sezon 1 Zwiastun nr 1');
      expect(parseFilmwebVideoPage(fixture('filmweb/video-oppenheimer.html'))).toMatchObject({
        url: 'https://fwcdn.pl/video/trailer/Oppenheimer___Official_Trailer.vp9.1080p.webm',
        name: 'Zwiastun nr 1',
        height: 1080,
      });
      expect(parseFilmwebVideoApi(JSON.parse(fixture('filmweb/videos-api-oppenheimer.json')))).toEqual([
        {
          id: 65242,
          kind: 'trailer',
          name: 'nr 2',
          thumbnail: 'https://fwcdn.pl/webv/52/42/65242/65242.6.jpg',
        },
      ]);
      const evil = '<span itemprop="contentUrl" content="https://evil.example/a.vp9.1080p.webm"></span>';
      expect(parseFilmwebVideoPage(evil)).toBeNull();
      expect(
        parseFilmwebVideoPage('<span itemprop="contentUrl" content="http://fwcdn.pl/a.webm"></span>'),
      ).toBeNull();
    }
    {
      expect(filmwebCodec('https://fwcdn.pl/video/x/a.vp9.1080p.webm')).toBe('vp9');
      expect(filmwebCodec('https://fwcdn.pl/video/x/a.hevc.1080p.mp4')).toBe('hevc');
      expect(filmwebCodec('https://fwcdn.pl/video/x/a.h265.720p.mp4')).toBe('hevc');
      expect(filmwebCodec('https://fwcdn.pl/video/x/a.h264.720p.mp4')).toBe('avc');
      expect(filmwebCodec('https://fwcdn.pl/video/x/a.1080p.mp4')).toBe('hevc');
      expect(filmwebCodec('https://fwcdn.pl/video/x/a.1080p.webm')).toBe('vp9');
    }
  });
  it('Stille Nacht: by id, Polish production, WebM and HEVC candidates', async () => {
    const limiter = spyLimiter();
    const fake = fakeFetch([
      [/film\/x-0-10098719\/video$/, fixture('filmweb/list-stille-nacht.html')],
      [/video\/trailer\/x-75096/, fixture('filmweb/video-stille-nacht.html')],
      [
        /video\/trailer\/x-75076/,
        '<div data-video-name="Teaser nr 2"><span itemprop="contentUrl" content="https://fwcdn.pl/video/f/1/Teaser.hevc.1080p.mp4"></span></div>',
      ],
      [/video\/trailer\/x-75049/, () => '<p>no player</p>'],
    ]);
    const ctx = makeCtx(fake, {
      imdbId: 'tt38961437',
      type: 'series',
      ids: { filmweb: '10098719', originalLanguage: 'pl' },
      languages: ['pl-PL'],
    });
    const result = await createFilmwebProvider({ limiter }).fetch(ctx);
    expect(result.map((c) => [c.container, c.description, c.height])).toEqual([
      ['webm', 'filmweb · pl · VP9', 1080],
      ['mp4', 'filmweb · pl · HEVC', 1080],
    ]);
    expect(result[0]!.audio).toEqual([{ lang: 'pl', evidence: 'provider-default' }]);
    expect(result[0]!.kind).toBe('trailer');
    expect(result[1]!.kind).toBe('teaser');
    expect(limiter.used()).toBe(fake.calls.length);
  });
  describe('search by title and year', () => {
    const routes = () =>
      fakeFetch([
        [/api\/v1\/live\/search\?query=Oppenheimer/, fixture('filmweb/search-oppenheimer.json')],
        [/api\/v1\/film\/10002817\/info/, fixture('filmweb/info-oppenheimer.json')],
        [/api\/v1\/film\/194010\/info/, { title: 'Oppenheimer', year: 1980, type: 'serial' }],
        [/film\/x-0-(10002817|194010)\/video$/, fixture('filmweb/list-oppenheimer.html')],
        [/video\/trailer\/x-/, fixture('filmweb/video-oppenheimer.html')],
      ]);
    const ask = (fake: ReturnType<typeof routes>, ids: object, type: 'movie' | 'series' = 'movie') =>
      makeCtx(fake, { imdbId: 'tt15398776', type, ids, languages: ['pl', 'en'] });

    it('takes the hit whose title equals ours and whose year is within one year', async () => {
      const fake = routes();
      const result = await createFilmwebProvider({ limiter: fast() }).fetch(
        ask(fake, { title: 'Oppenheimer', titles: ['Oppenheimer'], year: 2024, originalLanguage: 'en' }),
      );
      expect(result.length).toBeGreaterThan(0);
      expect(fake.calls[0]).toContain('/api/v1/live/search?query=Oppenheimer');
      // Only the film hit is looked up (the series and person hits are not of the wanted type).
      expect(fake.calls.filter((c) => c.endsWith('/info'))).toEqual([
        'https://www.filmweb.pl/api/v1/film/10002817/info',
      ]);
    });
    it('rejects a wrong year and a wrong title', async () => {
      const wrongYear = routes();
      const ctx1 = ask(wrongYear, { title: 'Oppenheimer', titles: [], year: 2019, originalLanguage: 'en' });
      expect(await createFilmwebProvider({ limiter: fast() }).fetch(ctx1)).toEqual([]);
      expect(ctx1.events.at(-1)!.message).toBe('no Filmweb id');
      expect(wrongYear.calls.some((c) => c.includes('/film/x-0-'))).toBe(false);

      const wrongTitle = fakeFetch([
        [/live\/search/, fixture('filmweb/search-oppenheimer.json')],
        [/info/, fixture('filmweb/info-oppenheimer.json')],
      ]);
      const ctx2 = ask(wrongTitle, { title: 'Barbie', titles: ['Barbie'], year: 2023 });
      expect(await createFilmwebProvider({ limiter: fast() }).fetch(ctx2)).toEqual([]);
      // No hit matched the title, so not even an info request was made.
      expect(wrongTitle.calls).toHaveLength(1);
    });
    it('refuses two equally good matches', async () => {
      const search = {
        searchHits: [
          { id: 1, type: 'film', matchedTitle: 'Dune' },
          { id: 2, type: 'film', matchedTitle: 'Dune' },
        ],
      };
      const fake = fakeFetch([
        [/live\/search/, search],
        [/film\/1\/info/, { year: 2020 }],
        [/film\/2\/info/, { year: 2022 }],
      ]);
      const ctx = makeCtx(fake, {
        imdbId: 'tt1',
        ids: { title: 'Dune', titles: [], year: 2021 },
        languages: ['pl'],
      });
      expect(await createFilmwebProvider({ limiter: fast() }).fetch(ctx)).toEqual([]);
      expect(ctx.events.some((e) => /ambiguous/.test(e.message))).toBe(true);
    });
  });

  it('file names: `dubbing` and `lektor` tokens only; `_PL`, `_pl_` and `polski` are no signal', () => {
    const f = (name: string) => filmwebDubbedFile(`https://fwcdn.pl/video/f/16/1/${name}`);
    expect(f('W_glowie_sie_nie_miesci_2___zwiastun__1__dubbing_.vp9.1080p.webm')).toBe(true);
    expect(f('Film_zwiastun_lektor.vp9.1080p.webm')).toBe(true);
    expect(f('Diuna_Czesc_druga___Oficjalny_zwiastun__2_PL.h265.1080p.mp4')).toBe(false);
    expect(f('got_vi_trailer_v2_120_pl_web.h265.720p.mp4')).toBe(false);
    expect(f('Film_polski_zwiastun.vp9.1080p.webm')).toBe(false);
    expect(f('Dubbingham_trailer.mp4')).toBe(false);
    // the directory of the URL is not the file name
    expect(filmwebDubbedFile('https://fwcdn.pl/video/dubbing/1/trailer.mp4')).toBe(false);
  });
  it('Inside Out 2 (original en): "nr 1 (polski)" and "nr 2 (polski)" are dubs by their file names; the unmarked English cut is not fetched', async () => {
    const { fake, result } = run(
      [
        [/film\/x-0-10019716\/video$/, fixture('filmweb/list-inside-out-2.html')],
        [/video\/trailer\/x-67170$/, fixture('filmweb/video-inside-out-2-67170.html')],
        [/video\/trailer\/x-68413$/, fixture('filmweb/video-inside-out-2-68413.html')],
      ],
      { filmweb: '10019716', originalLanguage: 'en' },
    );
    const found = await result;
    expect(found.map((c) => [c.audio, c.codec, c.container])).toEqual([
      [[{ lang: 'pl', evidence: 'url-code' }], 'vp9', 'webm'],
      [[{ lang: 'pl', evidence: 'url-code' }], 'vp9', 'webm'],
    ]);
    expect(found[0]!.url).toContain('zwiastun__1__dubbing_');
    // listing + the two "(polski)" pages; "nr 1", "nr 2", "nr 3" without the Polish marker and the spot are not asked for
    expect(fake.calls).toHaveLength(3);
  });
  it('Dune: "(polski)" files without a dub marker are not Polish for a Polish profile, but the original English audio when English is a fallback', async () => {
    {
      const { fake, result } = run(
        [
          [/film\/x-0-10003481\/video$/, fixture('filmweb/list-dune-2.html')],
          [/video\/trailer\/x-65800$/, fixture('filmweb/video-dune-2-65800.html')],
          [/video\/trailer\/x-67539$/, fixture('filmweb/video-dune-2-67539.html')],
        ],
        { filmweb: '10003481', originalLanguage: 'en' },
      );
      expect(await result).toEqual([]);
      expect(fake.calls).toHaveLength(3); // the pages were read to look for a dub signal
    }
    {
      const { result } = run(
        [
          [/film\/x-0-10003481\/video$/, fixture('filmweb/list-dune-2.html')],
          [/video\/trailer\/x-65800$/, fixture('filmweb/video-dune-2-65800.html')],
          [/video\/trailer\/x-67539$/, fixture('filmweb/video-dune-2-67539.html')],
        ],
        { filmweb: '10003481', originalLanguage: 'en' },
        ['pl-PL', 'en'],
      );
      expect((await result).map((c) => c.audio)).toEqual([
        [{ lang: 'en', evidence: 'provider-default' }],
        [{ lang: 'en', evidence: 'provider-default' }],
      ]);
    }
  });
  it('a profile without Polish asks for no extra pages for "(polski)" entries', async () => {
    const { fake, result } = run(
      [[/film\/x-0-10019716\/video$/, fixture('filmweb/list-inside-out-2.html')]],
      { filmweb: '10019716', originalLanguage: 'en' },
      ['de-DE'],
    );
    expect(await result).toEqual([]);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('eCartelera', () => {
  it('tag table: Tráiler español = dub, VOSE = original, named languages win', () => {
    expect(ecarteleraVersion("Tráiler español 'Oppenheimer'", 'en')).toEqual({
      lang: 'es-ES',
      evidence: 'label',
    });
    expect(ecarteleraVersion('Tráiler en español', 'en')).toEqual({ lang: 'es-ES', evidence: 'label' });
    expect(ecarteleraVersion("Tráiler VOSE 'Dune'", 'en')).toEqual({ lang: 'en', evidence: 'label' });
    expect(ecarteleraVersion("Tráiler VOSE 'Dune'")).toBeNull();
    // Subtitled in Spanish: still the original audio.
    expect(ecarteleraVersion('Tráiler español VOSE', 'fr')).toEqual({ lang: 'fr', evidence: 'label' });
    expect(ecarteleraVersion("Tráiler eng 'F1'", 'en')).toEqual({ lang: 'en', evidence: 'label' });
    expect(ecarteleraVersion('Tráiler inglés', 'fr')).toEqual({ lang: 'en', evidence: 'label' });
    expect(ecarteleraVersion("Teaser tráiler 'Oppenheimer'", 'en')).toEqual({
      lang: 'en',
      evidence: 'provider-default',
    });
    expect(ecarteleraVersion('Tráiler parte 5', 'es')).toEqual({ lang: 'es', evidence: 'provider-default' });
  });
  it('parses the search results and accepts only an exact title with a year within one', () => {
    {
      expect(parseSearchResults(fixture('ecartelera/search-oppenheimer.html'))).toEqual([
        { type: 'peliculas', slug: 'oppenheimer', title: 'Oppenheimer', year: 2023 },
      ]);
      expect(parseSearchResults(fixture('ecartelera/search-la-casa-de-papel.html'))).toEqual([
        { type: 'series', slug: 'la-casa-de-papel', title: 'La casa de papel', year: 2017 },
      ]);
    }
    {
      const results = [
        { type: 'peliculas' as const, slug: 'dune-1984', title: 'Dune', year: 1984 },
        { type: 'peliculas' as const, slug: 'dune', title: 'Dune', year: 2021 },
        { type: 'peliculas' as const, slug: 'dune-parte-dos', title: 'Dune: Parte dos', year: 2021 },
        { type: 'series' as const, slug: 'dune-serie', title: 'Dune', year: 2021 },
      ];
      expect(pickMatch(results, 'movie', ['Dune'], 2021)?.slug).toBe('dune');
      expect(pickMatch(results, 'movie', ['Dune'], 2022)?.slug).toBe('dune');
      expect(pickMatch(results, 'movie', ['Dune'], 2023)).toBeNull();
      expect(pickMatch(results, 'movie', ['Duna'], 2021)).toBeNull();
      expect(pickMatch(results, 'movie', ['Dune: Parte 2'], 2021)).toBeNull();
      expect(pickMatch(results, 'series', ['Dune'], 2021)?.slug).toBe('dune-serie');
      // Diacritics and case do not matter, a different word does.
      expect(
        pickMatch([{ type: 'peliculas', slug: 'a', title: 'Ánimas', year: 2020 }], 'movie', ['animas'], 2020)
          ?.slug,
      ).toBe('a');
      // Two hits at the same distance are ambiguous.
      const tie = [
        { type: 'peliculas' as const, slug: 'a', title: 'Luz', year: 2019 },
        { type: 'peliculas' as const, slug: 'b', title: 'Luz', year: 2021 },
      ];
      expect(pickMatch(tie, 'movie', ['Luz'], 2020)).toBeNull();
      expect(pickMatch(tie, 'movie', ['Luz'], 2021)?.slug).toBe('b');
    }
  });
  it('parses both listing templates and reads the MP4 from the page JSON-LD (https, v1.ecartelera.com only)', () => {
    {
      const film = parseVideoListing(fixture('ecartelera/videos-oppenheimer.html'));
      expect(film.map((v) => v.path)).toEqual([
        '/videos/nominadas-oscar-2024-mejor-pelicula/',
        '/videos/entrevista-christopher-nolan-oppenheimer/',
        '/videos/videocritica-oppenheimer/',
        '/videos/trailer-espanol-2-oppenheimer/',
        '/videos/trailer-espanol-oppenheimer/',
        '/videos/teaser-oppenheimer/',
      ]);
      expect(film[3]!.title).toBe("Tráiler español #2 'Oppenheimer'");
      const series = parseVideoListing(fixture('ecartelera/videos-la-casa-de-papel.html'));
      expect(series).toHaveLength(15);
      expect(series.map((v) => v.path)).not.toContain(
        '/videos/trailer-en-espanol-boiuna-la-leyenda-del-amazonas-2026/',
      );
      expect(series.find((v) => v.path.includes('trailer-vose'))?.title).toBe(
        "Tráiler VOSE 'La casa de papel: Corea' #2",
      );
    }
    {
      expect(parseVideoPage(fixture('ecartelera/video-trailer-espanol-oppenheimer.html'))).toMatchObject({
        url: 'https://v1.ecartelera.com/video/31500/31552.mp4',
        durationSec: 122,
      });
      const ld = (url: string) =>
        `<script type="application/ld+json">{"@type":"VideoObject","contentUrl":"${url}"}</script>`;
      expect(parseVideoPage(ld('http://v1.ecartelera.com/a.mp4'))).toBeNull();
      expect(parseVideoPage(ld('https://evil.example/a.mp4'))).toBeNull();
      expect(parseVideoPage(ld('https://v1.ecartelera.com/a/playlist.m3u8'))).toBeNull();
    }
  });
  const movieRoutes = (extra: Route[] = []) =>
    fakeFetch([
      ...extra,
      [/buscar\/\?q=(Oppenheimer|Barbie)/, fixture('ecartelera/search-oppenheimer.html')],
      [/peliculas\/oppenheimer\/videos\/$/, fixture('ecartelera/videos-oppenheimer.html')],
      [
        /videos\/trailer-espanol-oppenheimer\/$/,
        fixture('ecartelera/video-trailer-espanol-oppenheimer.html'),
      ],
      [
        /videos\/trailer-espanol-2-oppenheimer\/$/,
        fixture('ecartelera/video-trailer-espanol-oppenheimer.html')
          .replaceAll('31500/31552', '32100/32167')
          .replace('"PT2M2S"', '"PT3M3S"'),
      ],
    ]);
  const oppenheimer = { title: 'Oppenheimer', titles: ['Oppenheimer'], year: 2023, originalLanguage: 'en' };
  it('Oppenheimer: Spanish dubs only, MP4 on v1.ecartelera.com, limiter used for every request, cached', async () => {
    const limiter = spyLimiter();
    const fake = movieRoutes();
    const provider = createEcarteleraProvider({ limiter });
    const ctx = makeCtx(fake, { imdbId: 'tt15398776', ids: oppenheimer, languages: ['es-ES'] });
    const result = await provider.fetch(ctx);
    expect(result.map((c) => c.url)).toEqual([
      'https://v1.ecartelera.com/video/32100/32167.mp4',
      'https://v1.ecartelera.com/video/31500/31552.mp4',
    ]);
    expect(result.every((c) => c.audio[0]!.lang === 'es-ES' && c.audio[0]!.evidence === 'label')).toBe(true);
    expect(result[0]).toMatchObject({
      providerId: 'ecartelera',
      container: 'mp4',
      kind: 'trailer',
      durationSec: 183,
    });
    expect(fake.calls).toHaveLength(4);
    expect(limiter.used()).toBe(4);
    expect(
      await provider.fetch(makeCtx(fake, { imdbId: 'tt15398776', ids: oppenheimer, languages: ['es'] })),
    ).toEqual(result);
    expect(fake.calls).toHaveLength(4);
  });
  it('the English teaser comes with a wanted English profile (provider default), not with Spanish only', async () => {
    const fake = movieRoutes([
      [/videos\/teaser-oppenheimer\/$/, fixture('ecartelera/video-trailer-espanol-oppenheimer.html')],
    ]);
    const spanishOnly = makeCtx(fake, { imdbId: 'tt15398776', ids: oppenheimer, languages: ['es'] });
    expect(
      (await createEcarteleraProvider({ limiter: fast() }).fetch(spanishOnly)).some(
        (c) => c.kind === 'teaser',
      ),
    ).toBe(false);
    const english = makeCtx(fake, { imdbId: 'tt15398776', ids: oppenheimer, languages: ['en'] });
    expect(await createEcarteleraProvider({ limiter: fast() }).fetch(english)).toEqual([]);
    const both = makeCtx(fake, { imdbId: 'tt15398776', ids: oppenheimer, languages: ['es', 'en'] });
    const result = await createEcarteleraProvider({ limiter: fast() }).fetch(both);
    expect(result.find((c) => c.kind === 'teaser')).toMatchObject({
      audio: [{ lang: 'en', evidence: 'provider-default' }],
    });
  });
  it('series: La casa de papel by its Spanish title and start year, VOSE as the original audio', async () => {
    const fake = fakeFetch([
      [/buscar\/\?q=La%20casa%20de%20papel/, fixture('ecartelera/search-la-casa-de-papel.html')],
      [/series\/la-casa-de-papel\/videos\/$/, fixture('ecartelera/videos-la-casa-de-papel.html')],
      [
        /videos\/(trailer-vose-casa-papel-corea-2|trailer-final-parte-5-volumen-2-casa-papel)\/$/,
        (url) =>
          fixture('ecartelera/video-vose-lcdp.html').replace(
            '30500/30567',
            url.includes('final') ? '29700/29715' : '30500/30567',
          ),
      ],
      [
        /videos\/(trailer-casa-papel-juego-moviles|trailer-parte5-la-casa-de-papel)\/$/,
        fixture('ecartelera/video-vose-lcdp.html'),
      ],
    ]);
    const ctx = makeCtx(fake, {
      imdbId: 'tt6468322',
      type: 'series',
      ids: {
        title: 'Money Heist',
        titles: ['Money Heist'],
        localTitles: { es: 'La casa de papel' },
        year: 2017,
        originalLanguage: 'es',
      },
      languages: ['es'],
    });
    const result = await createEcarteleraProvider({ limiter: fast() }).fetch(ctx);
    expect(fake.calls[0]).toContain('/buscar/?q=La%20casa%20de%20papel');
    expect(fake.calls[1]).toBe('https://www.ecartelera.com/series/la-casa-de-papel/videos/');
    expect(result.length).toBeGreaterThan(0);
    expect(result.length).toBeLessThanOrEqual(6);
    expect(result.every((c) => c.audio[0]!.lang === 'es')).toBe(true);
    // A movie search never accepts the series entry.
    const movie = makeCtx(fakeFetch([[/buscar/, fixture('ecartelera/search-la-casa-de-papel.html')]]), {
      imdbId: 'tt6468322',
      ids: { title: 'La casa de papel', titles: [], year: 2017 },
      languages: ['es'],
    });
    expect(await createEcarteleraProvider({ limiter: fast() }).fetch(movie)).toEqual([]);
  });
  it('all video pages failing is an error; some failing is a partial answer', async () => {
    const make = (ok: boolean) =>
      fakeFetch([
        [/buscar/, fixture('ecartelera/search-oppenheimer.html')],
        [/peliculas\/oppenheimer\/videos\/$/, fixture('ecartelera/videos-oppenheimer.html')],
        [
          /videos\/trailer-espanol-oppenheimer\/$/,
          () =>
            ok
              ? fixture('ecartelera/video-trailer-espanol-oppenheimer.html')
              : new Response('x', { status: 500 }),
        ],
        [/videos\/trailer-espanol-2-oppenheimer\/$/, () => new Response('x', { status: 500 })],
      ]);
    await expect(
      createEcarteleraProvider({ limiter: fast() }).fetch(
        makeCtx(make(false), { imdbId: 'tt1', ids: oppenheimer, languages: ['es'] }),
      ),
    ).rejects.toThrow(/video page fetches failed/);
    const partial = makeCtx(make(true), { imdbId: 'tt1', ids: oppenheimer, languages: ['es'] });
    expect(await createEcarteleraProvider({ limiter: fast() }).fetch(partial)).toHaveLength(1);
    expect(partial.partials).toHaveLength(1);
  });
});
describe('portals: a blocked or failing host is an error, never an empty answer', () => {
  const oppenheimer = { title: 'Oppenheimer', titles: ['Oppenheimer'], year: 2023, originalLanguage: 'en' };
  const portals: {
    name: string;
    host: string;
    make: (limiter: Limiter) => { fetch: (ctx: ReturnType<typeof makeCtx>) => Promise<unknown> };
    ctx: Parameters<typeof makeCtx>[1];
  }[] = [
    {
      name: 'moviejones',
      host: 'moviejones.de',
      make: (limiter) => createMoviejonesProvider({ limiter }),
      ctx: { imdbId: 'tt1', ids: oppenheimer },
    },
    {
      name: 'kino.de',
      host: 'kino.de',
      make: (limiter) => createKinodeProvider({ limiter }),
      ctx: { imdbId: 'tt1', ids: oppenheimer },
    },
    {
      name: 'mediathek',
      host: 'mediathekviewweb.de',
      make: (limiter) => createMediathekProvider({ limiter }),
      ctx: { imdbId: 'tt4378376', type: 'series', ids: { title: 'Babylon Berlin', titles: [] } },
    },
    {
      name: 'ard',
      host: 'ardmediathek.de',
      make: (limiter) => createArdProvider({ limiter }),
      ctx: { imdbId: 'tt1', ids: { title: 'Anatomie eines Falls', titles: [] } },
    },
    {
      name: 'comingsoon',
      host: 'comingsoon',
      make: (limiter) => createComingsoonProvider({ limiter }),
      ctx: { imdbId: 'tt1', ids: { comingsoon: '61803' }, languages: ['it'] },
    },
    {
      name: 'filmweb',
      host: 'filmweb',
      make: (limiter) => createFilmwebProvider({ limiter }),
      ctx: { imdbId: 'tt1', ids: { filmweb: '1' }, languages: ['pl'] },
    },
    {
      name: 'ecartelera',
      host: 'ecartelera',
      make: (limiter) => createEcarteleraProvider({ limiter }),
      ctx: { imdbId: 'tt1', ids: oppenheimer, languages: ['es'] },
    },
  ];

  it('a Cloudflare challenge is an error and pauses the limiter', async () => {
    for (const p of portals) {
      const limiter = fast();
      const ctx = makeCtx(fakeFetch([[p.host, cloudflare403]]), p.ctx);
      await expect(p.make(limiter).fetch(ctx), p.name).rejects.toThrow(/Cloudflare/);
      expect(limiter.pausedFor(), p.name).toBeGreaterThan(0);
    }
  });

  it('a plain HTTP error is an error too', async () => {
    for (const p of portals) {
      const ctx = makeCtx(fakeFetch([[p.host, () => new Response('x', { status: 503 })]]), p.ctx);
      await expect(p.make(fast()).fetch(ctx), p.name).rejects.toThrow(/503/);
    }
  });

  it('a challenge page served with status 200 is an error (moviejones, kino.de)', async () => {
    for (const p of portals.slice(0, 2)) {
      const ctx = makeCtx(fakeFetch([[p.host, () => '<html><title>Just a moment...</title></html>']]), p.ctx);
      await expect(p.make(fast()).fetch(ctx), p.name).rejects.toThrow(/challenge/);
    }
  });

  it('a challenge on a video page stops the run (Filmweb, eCartelera)', async () => {
    const list = (path: string) => `<a href="${path}"></a>`;
    const filmweb = fakeFetch([
      [/film\/x-0-1\/video$/, list('/video/Zwiastun/Film+Zwiastun+polski+dubbing-1')],
      [/video\/trailer/, cloudflare403],
    ]);
    await expect(
      createFilmwebProvider({ limiter: fast() }).fetch(
        makeCtx(filmweb, { imdbId: 'tt1', ids: { filmweb: '1' }, languages: ['pl'] }),
      ),
    ).rejects.toThrow(/Cloudflare/);
    const ecartelera = fakeFetch([
      [/buscar/, fixture('ecartelera/search-oppenheimer.html')],
      [/videos\/$/, fixture('ecartelera/videos-oppenheimer.html')],
      [/videos\/[a-z0-9-]+\/$/, cloudflare403],
    ]);
    await expect(
      createEcarteleraProvider({ limiter: fast() }).fetch(
        makeCtx(ecartelera, { imdbId: 'tt1', ids: oppenheimer, languages: ['es'] }),
      ),
    ).rejects.toThrow(/Cloudflare/);
  });
});

describe('portals: no id', () => {
  it('ComingSoon without an id returns nothing and makes no request', async () => {
    const fake = fakeFetch([]);
    const ctx = makeCtx(fake, { imdbId: 'tt1', ids: {}, languages: ['it'] });
    expect(await createComingsoonProvider({ limiter: fast() }).fetch(ctx)).toEqual([]);
    expect(fake.calls).toEqual([]);
  });
});

describe('portals: what each provider declares and which ids its cache key reads', () => {
  const scope = (
    provider: {
      supports: (language: string, type: 'movie' | 'series') => boolean;
      hasIds?: (ids: ExternalIds, type: 'movie' | 'series') => boolean;
    },
    yes: [string, 'movie' | 'series'][],
    no: [string, 'movie' | 'series'][],
  ) => {
    for (const [language, type] of yes)
      expect(provider.supports(language, type), `${language} ${type}`).toBe(true);
    for (const [language, type] of no)
      expect(provider.supports(language, type), `${language} ${type}`).toBe(false);
  };
  const titled = { imdbId: 'tt1', titles: ['X'], year: 2000 };

  it('languages and series support', () => {
    const moviejones = createMoviejonesProvider({ limiter: fast() });
    expect(moviejones).toMatchObject({
      id: 'moviejones',
      kind: 'direct',
      languages: ['de', 'en'],
      countries: ['DE'],
    });
    scope(
      moviejones,
      [['de-DE', 'movie']],
      [
        ['de-DE', 'series'],
        ['fr', 'movie'],
      ],
    );
    expect(moviejones.hasIds!(externalIds(), 'movie')).toBe(false);
    expect(moviejones.hasIds!(externalIds({ titles: ['A'] }), 'movie')).toBe(true);

    const kino = createKinodeProvider({ limiter: fast() });
    expect(kino).toMatchObject({ id: 'kinode', kind: 'direct', languages: ['de', 'en'], countries: ['DE'] });
    scope(kino, [['en', 'movie']], [['de', 'series']]);

    const mediathek = createMediathekProvider({ limiter: fast() });
    expect(mediathek).toMatchObject({ id: 'mediathek', kind: 'direct', languages: ['de'] });
    scope(mediathek, [['de-DE', 'series']], [['en', 'movie']]);
    expect(mediathek.hasIds!(externalIds(), 'movie')).toBe(false);

    const ard = createArdProvider({ limiter: fast() });
    expect(ard).toMatchObject({ id: 'ard', kind: 'direct', languages: ['de'], countries: ['DE'] });
    scope(
      ard,
      [
        ['de', 'movie'],
        ['de', 'series'],
      ],
      [['fr', 'movie']],
    );

    const comingsoon = createComingsoonProvider({ limiter: fast() });
    expect(comingsoon).toMatchObject({ id: 'comingsoon', languages: ['it'], countries: ['IT'] });
    scope(
      comingsoon,
      [
        ['it-IT', 'movie'],
        ['it', 'series'],
      ],
      [['de', 'movie']],
    );
    expect(comingsoon.hasIds!({ imdbId: 'tt1', titles: [], comingsoonSeries: '1746' }, 'series')).toBe(true);
    expect(comingsoon.hasIds!({ imdbId: 'tt1', titles: [], comingsoonSeries: '1746' }, 'movie')).toBe(false);

    const filmweb = createFilmwebProvider({ limiter: fast() });
    expect(filmweb).toMatchObject({ id: 'filmweb', languages: ['pl'], countries: ['PL'], kind: 'direct' });
    expect(filmweb.timeoutMs).toBeLessThanOrEqual(12000);
    scope(
      filmweb,
      [
        ['pl', 'movie'],
        ['pl-PL', 'series'],
      ],
      [['de', 'movie']],
    );
    expect(filmweb.hasIds!({ imdbId: 'tt1', titles: [] }, 'movie')).toBe(false);
    expect(filmweb.hasIds!({ imdbId: 'tt1', titles: [], filmweb: '1' }, 'movie')).toBe(true);
    expect(filmweb.hasIds!(titled, 'movie')).toBe(true);

    const ecartelera = createEcarteleraProvider({ limiter: fast() });
    expect(ecartelera).toMatchObject({
      id: 'ecartelera',
      languages: ['es'],
      countries: ['ES'],
      kind: 'direct',
    });
    // eCartelera is Spain's: Latin American profiles are not served Castilian files
    scope(
      ecartelera,
      [
        ['es-ES', 'movie'],
        ['es', 'series'],
      ],
      [
        ['es-MX', 'movie'],
        ['pt', 'movie'],
      ],
    );
    expect(ecartelera.hasIds!({ imdbId: 'tt1', titles: ['X'] }, 'movie')).toBe(false);
    expect(ecartelera.hasIds!(titled, 'movie')).toBe(true);

    const itunes = createItunesProvider({ limiter: fast() });
    expect(itunes).toMatchObject({ id: 'itunes', kind: 'direct', languages: 'all' });
    scope(
      itunes,
      [['de-AT', 'movie']],
      [
        ['de', 'series'],
        ['xx', 'movie'],
      ],
    );

    expect(createPlexProvider({ limiter: fast() })).toMatchObject({
      id: 'plex',
      kind: 'direct',
      standalone: true,
      languages: ['de', 'fr', 'es', 'it', 'nl', 'en'],
    });
  });

  it('cache keys use only the ids the provider reads', () => {
    expect(
      createComingsoonProvider({ limiter: fast() }).cacheKeyIds!({
        imdbId: 'tt1',
        titles: ['x'],
        comingsoon: '5',
        year: 2000,
      }),
    ).toEqual(['5', undefined, undefined]);
    expect(
      createFilmwebProvider({ limiter: fast() }).cacheKeyIds!({
        imdbId: 'tt1',
        titles: ['A'],
        title: 'B',
        year: 2000,
        originalLanguage: 'pl',
        localTitles: { pl: 'C', de: 'D' },
        tmdbId: '5',
      }),
    ).toEqual([undefined, 'B', ['A'], 2000, 'pl', 'C']);
    expect(
      createEcarteleraProvider({ limiter: fast() }).cacheKeyIds!({
        imdbId: 'tt1',
        titles: ['A'],
        title: 'B',
        year: 2000,
        originalLanguage: 'en',
        localTitles: { es: 'C' },
        mubi: '9',
      }),
    ).toEqual(['B', ['A'], 2000, 'en', 'C']);
    expect(
      createItunesProvider({ limiter: fast() }).cacheKeyIds!({ imdbId: 'tt1', titles: [], itunes: '1' }),
    ).toEqual(['1']);
    expect(createPlexProvider({ limiter: fast() }).cacheKeyIds!({ imdbId: 'tt1', titles: [] })).toEqual([]);
  });
});
