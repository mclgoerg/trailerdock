import { afterEach, describe, expect, it } from 'vitest';
import { RateLimitWaitError } from '../src/net/limiter.js';
import {
  createWebediaProvider,
  nominalHeightFromName,
  parseSeasonIndexes,
  parseVideoLinks,
  parseVideoObject,
  pickVideoPages,
  seasonsToRead,
  versionLanguage,
  WEBEDIA_SITES,
  type ListingEntry,
} from '../src/providers/webedia.js';
import { itemTitle } from '../src/addon/output.js';
import { parseLabel, parseSeason } from '../src/selection/label.js';
import { selectTrailers } from '../src/selection/select.js';
import type { Candidate } from '../src/providers/types.js';
import { fakeFetch, fixture } from './helpers/fake-fetch.js';
import { makeCtx } from './helpers/ctx.js';
import { buildWorld, worldRoutes, type World } from './helpers/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.app.close();
  world = undefined;
});

const site = (id: string) => WEBEDIA_SITES.find((s) => s.id === id)!;
const filmstarts = site('filmstarts');
const read = (name: string) => fixture(`webedia/${name}`);
const page = (name: string, mp4: string) =>
  `<script type="application/ld+json">${JSON.stringify({ '@type': 'VideoObject', name, contentUrl: mp4, duration: 'PT1M' })}</script>`;

const listing = (name: string, id: string, siteId: string): ListingEntry[] => {
  const html = fixture(`webedia/${name}`);
  const titles = new Map(
    [...html.matchAll(/<a class="meta-title-link" href="([^"]+)"[^>]*>([^<]*)<\/a>/g)].map(
      (m) =>
        [
          m[1]!.replaceAll('&amp;', '&'),
          m[2]!.replaceAll('&quot;', '"').replaceAll('&#039;', "'").trim(),
        ] as const,
    ),
  );
  return parseVideoLinks(html, site(siteId), id, 'series').map((path) => ({ path, title: titles.get(path) }));
};
const seasonOf = (e: ListingEntry) => parseLabel(e.title).season ?? 0;

describe('webedia: video pages and languages', () => {
  it('reads VideoObject from a JSON-LD @graph or at the top level', () => {
    const video = parseVideoObject(fixture('webedia/filmstarts-video-19591377.html'));
    expect(video).toMatchObject({ name: 'Oppenheimer Trailer DF', durationSec: 188 });
    expect(video?.url).toContain('19591377_hd_013.mp4');
    expect(
      parseVideoObject(
        '<script type="application/ld+json">{"@type":"VideoObject","contentUrl":"https://evil.example/x.mp4"}</script>',
      ),
    ).toBeNull();
    expect(parseVideoObject('<script type="application/ld+json">not json</script>')).toBeNull();
    const html =
      '<script type="application/ld+json">{"@type":"VideoObject","name":"x Trailer","contentUrl":"https://de.vid.web.acsta.net/a/1_sd_01.mp4"}</script>';
    expect(parseVideoObject(html)?.name).toBe('x Trailer');
  });
  it('extracts movie and series links', () => {
    expect(
      parseVideoLinks(fixture('webedia/filmstarts-list-odyssey.html'), filmstarts, '1000013045', 'movie'),
    ).toHaveLength(7);
    const series = parseVideoLinks(
      fixture('webedia/filmstarts-series-list-severance.html'),
      filmstarts,
      '26062',
      'series',
    );
    expect(series).toHaveLength(7);
    expect(series[0]).toMatch(/^\/serien\/26062\/videos\/\d+\/$/);
  });
  it('derives the language from title tags', () => {
    expect(versionLanguage(filmstarts, 'Die Odyssee Trailer DF', 'en')).toEqual({
      lang: 'de',
      evidence: 'label',
    });
    expect(versionLanguage(filmstarts, 'Die Odyssee Trailer (2) OV', 'en')).toEqual({
      lang: 'en',
      evidence: 'label',
    });
    expect(versionLanguage(filmstarts, 'Die Odyssee Trailer', 'en')).toEqual({
      lang: 'en',
      evidence: 'provider-default',
    });
    expect(versionLanguage(filmstarts, 'Die Odyssee Trailer OV', undefined)).toBeNull();
    const sensacine = WEBEDIA_SITES.find((s) => s.id === 'sensacine')!;
    expect(versionLanguage(sensacine, 'Tráiler', 'en')).toEqual({
      lang: 'es-ES',
      evidence: 'provider-default',
    });
  });
  it('nominal height from the file suffix', () => {
    expect(nominalHeightFromName('https://de.vid.web.acsta.net/x/1_hd_013.mp4?source=www')).toBe(720);
    expect(nominalHeightFromName('https://de.vid.web.acsta.net/x/1_sd_013.mp4')).toBe(360);
    expect(nominalHeightFromName('https://de.vid.web.acsta.net/x/1.mp4')).toBeUndefined();
  });
  function webediaFake() {
    const video = /\/kritiken\/1000013045\/trailer\/(\d+)\.html/;
    return fakeFetch([
      [
        /filmstarts\.de\/kritiken\/1000013045\/trailers\//,
        () => fixture('webedia/filmstarts-list-odyssey.html'),
      ],
      [video, (url) => fixture(`webedia/filmstarts-video-${video.exec(url)![1]}.html`)],
    ]);
  }
  it('Die Odyssee: German DF trailers with label evidence, OV as English', async () => {
    const ctx = makeCtx(webediaFake(), {
      imdbId: 'tt33764258',
      languages: ['de-DE', 'en'],
      ids: { allocine: '1000013045', originalLanguage: 'en' },
    });
    const out = await createWebediaProvider().fetch(ctx);
    const german = out.filter((c) => c.audio[0]!.lang === 'de');
    expect(german.map((c) => c.title).sort()).toEqual([
      'Die Odyssee Trailer (2) DF',
      'Die Odyssee Trailer (3) DF',
      'Die Odyssee Trailer DF',
    ]);
    expect(
      german.every((c) => c.audio[0]!.evidence === 'label' && c.container === 'mp4' && c.durationSec),
    ).toBe(true);
    expect(out.filter((c) => c.audio[0]!.lang === 'en')).toHaveLength(3);
    expect(out.every((c) => c.url!.includes('.acsta.net/'))).toBe(true);
  });
  it('fetches only as many video pages as needed and reuses the listing', async () => {
    const entry = (n: number, title: string) =>
      `<div class="meta-title"><a class="meta-title-link" href="/kritiken/77/trailer/${n}.html" >${title}</a></div>`;
    const listing = [
      entry(1, 'Film Trailer DF'),
      entry(2, 'Film Teaser DF'),
      entry(3, 'Film Trailer (2) DF'),
      entry(4, 'Film Trailer (3) DF'),
      entry(5, 'Film Interview DF'),
      entry(6, 'Film Trailer OV'),
      entry(7, 'Film Trailer (4) DF'),
    ].join('\n');
    const page = (n: number) =>
      `<script type="application/ld+json">${JSON.stringify({ '@type': 'VideoObject', name: `Film Trailer ${n} DF`, contentUrl: `https://de.vid.web.acsta.net/x/${n}_hd_013.mp4`, duration: 'PT1M' })}</script>`;
    const fake = fakeFetch([
      [/trailers\/$/, () => listing],
      [/trailer\/(\d+)\.html/, (url) => page(Number(/trailer\/(\d+)/.exec(url)![1]))],
    ]);
    const provider = createWebediaProvider();
    const ids = { allocine: '77', originalLanguage: 'en' };
    const out = await provider.fetch(makeCtx(fake, { imdbId: 'tt1', languages: ['de-DE'], ids }));
    expect(out.length).toBeGreaterThanOrEqual(3);
    const pages = fake.calls.filter((u) => /trailer\/\d+\.html/.test(u));
    // Interview and OV are never fetched; the teaser comes after the trailers; stops after the wave that had 3.
    expect(pages.some((u) => /trailer\/(5|6)\.html/.test(u))).toBe(false);
    expect(pages.length).toBeLessThanOrEqual(3);
    // A second run (another language set) does not fetch the listing or the known pages again.
    const before = fake.calls.length;
    await provider.fetch(makeCtx(fake, { imdbId: 'tt1', languages: ['de-DE', 'fr'], ids }));
    expect(fake.calls.slice(before).filter((u) => /trailers\/$/.test(u))).toHaveLength(0);
  });
  it('series: Filmstarts series path', async () => {
    const fake = fakeFetch([
      [
        /filmstarts\.de\/serien\/26062\/videos\/$/,
        () => fixture('webedia/filmstarts-series-list-severance.html'),
      ],
      [
        /filmstarts\.de\/serien\/26062\/videos\/(\d+)\//,
        (url) => {
          const id = /videos\/(\d+)\//.exec(url)![1];
          try {
            return fixture(`webedia/filmstarts-series-video-${id}.html`);
          } catch {
            return null;
          }
        },
      ],
    ]);
    const ctx = makeCtx(fake, {
      imdbId: 'tt11280740',
      type: 'series',
      ids: { allocineSeries: '26062', originalLanguage: 'en' },
    });
    const out = await createWebediaProvider().fetch(ctx);
    expect(out.length).toBeGreaterThan(0);
    expect(out.every((c) => c.audio[0]!.lang === 'en')).toBe(true);
  });
  it('supports only languages with a site; series on the sites that have series pages', () => {
    const p = createWebediaProvider();
    expect(p.supports('de-DE', 'movie')).toBe(true);
    expect(p.supports('pt-BR', 'movie')).toBe(true);
    expect(p.supports('pt-PT', 'movie')).toBe(false);
    expect(p.supports('fr', 'series')).toBe(true);
    expect(p.supports('es', 'series')).toBe(true);
    expect(p.supports('pt-BR', 'series')).toBe(true);
    expect(p.supports('tr', 'series')).toBe(false);
    expect(p.supports('de', 'series')).toBe(true);
    expect(p.supports('ja', 'movie')).toBe(false);
  });
  it('subtitle tags are original audio, never the site language; dubs are the site language', () => {
    const cases: [site: string, title: string, expected: 'original' | 'site'][] = [
      ['filmstarts', 'Trailer OV', 'original'],
      ['filmstarts', 'Trailer OmU', 'original'],
      ['filmstarts', 'Trailer OmeU', 'original'],
      ['allocine', 'Bande-annonce VOST', 'original'],
      ['allocine', 'Bande-annonce VOSTFR', 'original'],
      ['allocine', 'Bande-annonce VO', 'original'],
      ['sensacine', 'Tráiler VOSE', 'original'],
      ['sensacine', 'Tráiler Subtitulado', 'original'],
      ['sensacine', 'Tráiler VO', 'original'],
      ['adorocinema', 'Trailer Legendado', 'original'],
      ['beyazperde', 'Fragman Altyazılı', 'original'],
      ['beyazperde', 'Fragman Türkçe Altyazılı', 'original'],
      ['filmstarts', 'Trailer DF', 'site'],
      ['filmstarts', 'Trailer Deutsch', 'site'],
      ['allocine', 'Bande-annonce VF', 'site'],
      ['sensacine', 'Tráiler Castellano', 'site'],
      ['sensacine', 'Tráiler Doblado', 'site'],
      ['adorocinema', 'Trailer Dublado', 'site'],
      ['beyazperde', 'Fragman Türkçe Dublaj', 'site'],
    ];
    for (const [siteId, title, expected] of cases) {
      const r = versionLanguage(site(siteId), title, 'en');
      expect(r?.lang, `${siteId}: ${title}`).toBe(expected === 'site' ? site(siteId).lang : 'en');
      expect(r?.evidence, `${siteId}: ${title}`).toBe('label');
    }
  });

  it('OV without a known original language is skipped', () => {
    expect(versionLanguage(site('filmstarts'), 'Trailer OmU', undefined)).toBeNull();
  });
});

describe('webedia: failed sub-pages make the answer partial or failed', () => {
  const routes = (video: (url: string) => unknown) =>
    fakeFetch([
      [
        /filmstarts\.de\/kritiken\/1000013045\/trailers\//,
        () => fixture('webedia/filmstarts-list-odyssey.html'),
      ],
      [/filmstarts\.de\/kritiken\/1000013045\/trailer\/(\d+)\.html/, video as never],
    ]);
  const ids = { allocine: '1000013045', originalLanguage: 'en' };
  it('some pages failed (incl. rate-limit queue errors) → candidates plus a partial marker', async () => {
    let n = 0;
    const fake = routes((url) => {
      n += 1;
      if (n % 2 === 0) throw new RateLimitWaitError();
      return fixture(`webedia/filmstarts-video-${/trailer\/(\d+)\.html/.exec(url)![1]}.html`);
    });
    const ctx = makeCtx(fake, { imdbId: 'tt33764258', ids });
    const out = await createWebediaProvider().fetch(ctx);
    expect(out.length).toBeGreaterThan(0);
    expect(ctx.partials).toHaveLength(1);
    expect(ctx.partials[0]).toMatch(/video pages failed/);
  });
  it('all pages failed → the provider throws (provider_failed)', async () => {
    const fake = routes(() => new Response('x', { status: 503 }));
    await expect(createWebediaProvider().fetch(makeCtx(fake, { imdbId: 'tt33764258', ids }))).rejects.toThrow(
      /all 7 video page fetches failed/,
    );
  });
  it('404 pages are missing trailers, not failures', async () => {
    const ctx = makeCtx(
      routes(() => null),
      { imdbId: 'tt33764258', ids },
    );
    expect(await createWebediaProvider().fetch(ctx)).toEqual([]);
    expect(ctx.partials).toEqual([]);
  });
  it('a partial answer is cached for minutes, not for the stage TTL', async () => {
    let n = 0;
    world = await buildWorld(
      worldRoutes([
        [
          /filmstarts\.de\/kritiken\/1000013045\/trailer\/(\d+)\.html/,
          (url: string) => {
            n += 1;
            if (n % 2 === 0) return new Response('x', { status: 503 });
            return fixture(`webedia/filmstarts-video-${/trailer\/(\d+)\.html/.exec(url)![1]}.html`);
          },
        ],
      ]),
    );
    await world!.app.inject(`${world!.base}/meta/movie/tt33764258.json`);
    const row = world.services.db
      .prepare("SELECT fresh_until, expires_at FROM kv WHERE key LIKE 'prov:webedia:%'")
      .get() as { fresh_until: number; expires_at: number };
    expect(row.fresh_until - Date.now()).toBeLessThanOrEqual(15 * 60 * 1000 + 1000);
    expect(row.expires_at - Date.now()).toBeLessThanOrEqual(60 * 60 * 1000 + 1000);
    const record = world.services.history.get(world.services.history.list().items[0]!.id)!;
    expect(record.providers.find((p) => p.providerId === 'webedia')).toMatchObject({ incomplete: true });
  });
});

describe('webedia: series listings and page choice', () => {
  it('builds the series listing URLs and keeps the movie ones', () => {
    expect(site('allocine').list('24172', 'series')).toBe('/series/ficheserie-24172/videos/');
    expect(site('sensacine').list('22373', 'series')).toBe('/series/serie-22373/videos/');
    expect(site('adorocinema').list('24172', 'series')).toBe('/series/serie-24172/videos/');
    expect(site('allocine').list('172175', 'movie')).toBe('/videos/fichefilm-172175/toutes/');
    expect(site('sensacine').list('1', 'movie')).toBe('/peliculas/pelicula-1/trailers/todas/');
    expect(site('adorocinema').list('1', 'movie')).toBe('/filmes/filme-1/trailers/');
  });
  it('takes only the series own video links from a listing', () => {
    const ac = listing('allocine-series-list-loki.html', '24172', 'allocine');
    // the Guardians of the Galaxy player (`cfilm=`) and the editorial `/video/video-N/` links are not this series' videos
    expect(ac).toHaveLength(7);
    expect(ac.every((e) => e.path.includes('cserie=24172'))).toBe(true);
    expect(ac[0]!.path).toBe('/video/player_gen_cmedia=19602776&cserie=24172.html');
    // another series' id does not match
    expect(listing('allocine-series-list-loki.html', '999', 'allocine')).toHaveLength(0);
    const sc = listing('sensacine-series-list-elite.html', '22373', 'sensacine');
    expect(sc).toHaveLength(26);
    expect(sc.some((e) => e.path.includes('serie-18227'))).toBe(false);
    expect(listing('adorocinema-series-list-loki.html', '24172', 'adorocinema')).toHaveLength(5);
  });
  it('AlloCiné: the French trailer of a season; original-language pages only for seasons without one', () => {
    const entries = listing('allocine-series-list-loki.html', '24172', 'allocine');
    const fr = pickVideoPages(entries, site('allocine'), ['fr-FR'], 'en', 'series');
    expect(fr.pick.map((e) => e.title)).toEqual(['Loki - saison 1 Bande-annonce (2) VF']);
    const filled = pickVideoPages(entries, site('allocine'), ['fr-FR', 'en'], 'en', 'series');
    expect(filled.pick.map(seasonOf).sort()).toEqual([1, 2]);
    expect(filled.pick.find((e) => seasonOf(e) === 1)!.title).toContain('VF');
    expect(filled.pick.find((e) => seasonOf(e) === 2)!.title).toBe('Loki - saison 2 Bande-annonce VO');
  });
  it('AlloCiné: a season trailer beats an episode teaser ("épisode" has an accent)', () => {
    const entries = listing('allocine-series-list-got.html', '7157', 'allocine');
    const { pick } = pickVideoPages(entries, site('allocine'), ['en'], 'en', 'series');
    expect(pick.find((e) => seasonOf(e) === 7)!.title).toBe(
      'Game of Thrones - saison 7 Bande-annonce Comic-Con VO',
    );
    expect(pick.find((e) => seasonOf(e) === 2)!.title).toBe('Game of Thrones - saison 2 Teaser (3) VO');
    // making-of videos and videos of other titles are never chosen
    expect(pick.every((e) => /Bande-annonce|Teaser/i.test(e.title!))).toBe(true);
  });
  it('SensaCine: one trailer per season, trailer before teaser, announcements left out', () => {
    const entries = listing('sensacine-series-list-elite.html', '22373', 'sensacine');
    const { pick, spare } = pickVideoPages(entries, site('sensacine'), ['es-ES'], 'es', 'series');
    expect(pick.map(seasonOf).sort()).toEqual([2, 3, 4, 5, 6, 7, 8]);
    for (const season of [2, 3, 4, 5, 6, 7, 8]) {
      expect(pick.find((e) => seasonOf(e) === season)!.title).toMatch(/tr[aá]iler/i);
    }
    expect(spare.map((e) => e.title)).not.toContain('Élite - temporada 8 Anuncio del estreno');
    expect(spare.some((e) => seasonOf(e) === 2)).toBe(true);
  });
  it('AdoroCinema: dubbed teaser for pt-BR, the subtitled seasons only when the original language is wanted', () => {
    const entries = listing('adorocinema-series-list-alice.html', '27439', 'adorocinema');
    const pt = pickVideoPages(entries, site('adorocinema'), ['pt-BR'], 'ja', 'series');
    expect(pt.pick.map((e) => e.title)).toEqual(['Alice in Borderland 3ª Temporada Teaser Dublado']);
    const filled = pickVideoPages(entries, site('adorocinema'), ['pt-BR', 'ja'], 'ja', 'series');
    expect(filled.pick.map(seasonOf).sort()).toEqual([1, 2, 3]);
  });
  it('fetches the AlloCiné series listing and the page of the chosen trailer', async () => {
    const fake = fakeFetch([
      [
        /allocine\.fr\/series\/ficheserie-24172\/videos\/$/,
        () => fixture('webedia/allocine-series-list-loki.html'),
      ],
      [/cmedia=19591802&cserie=24172\.html$/, () => fixture('webedia/allocine-series-video-19591802.html')],
    ]);
    const out = await createWebediaProvider().fetch(
      makeCtx(fake, {
        imdbId: 'tt9140554',
        type: 'series',
        languages: ['fr-FR'],
        ids: { allocineSeries: '24172', originalLanguage: 'en' },
      }),
    );
    expect(fake.calls).toEqual([
      'https://www.allocine.fr/series/ficheserie-24172/videos/',
      'https://www.allocine.fr/video/player_gen_cmedia=19591802&cserie=24172.html',
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({
      title: 'Loki - saison 1 Bande-annonce (2) VF',
      sourceLabel: 'AlloCiné',
      kind: 'trailer',
      container: 'mp4',
      audio: [{ lang: 'fr-FR', evidence: 'label' }],
    });
    expect(out[0]!.url).toMatch(/^https:\/\/fr\.vid\.web\.acsta\.net\/.*19591802_hd_013\.mp4/);
  });
  it('fetches one SensaCine page per season of Élite', async () => {
    const names = new Map(
      listing('sensacine-series-list-elite.html', '22373', 'sensacine').map(
        (e) => [e.path, e.title!] as const,
      ),
    );
    const fake = fakeFetch([
      [
        /sensacine\.com\/series\/serie-22373\/videos\/$/,
        () => fixture('webedia/sensacine-series-list-elite.html'),
      ],
      [/serie-22373\/video-19570160\//, () => fixture('webedia/sensacine-series-video-19570160.html')],
      [
        /serie-22373\/video-(\d+)\//,
        (url) => {
          const path = new URL(url).pathname;
          return page(
            names.get(path)!,
            `https://es.vid.web.acsta.net/x/${/video-(\d+)/.exec(path)![1]}_hd_013.mp4`,
          );
        },
      ],
    ]);
    const out = await createWebediaProvider().fetch(
      makeCtx(fake, {
        imdbId: 'tt7134908',
        type: 'series',
        languages: ['es-ES'],
        ids: { allocineSeries: '22373', originalLanguage: 'es' },
      }),
    );
    expect(fake.calls).toHaveLength(1 + 7);
    expect(out.map((c) => parseLabel(c.title).season).sort()).toEqual([2, 3, 4, 5, 6, 7, 8]);
    expect(
      out.every((c) => c.audio[0]!.lang === 'es-ES' && c.audio[0]!.evidence === 'provider-default'),
    ).toBe(true);
    expect(out.find((c) => parseLabel(c.title).season === 5)!.url).toContain('19570160_hd_013.mp4');
  });
  it('fetches the AdoroCinema series page; fills the original language when asked', async () => {
    const fake = fakeFetch([
      [
        /adorocinema\.com\/series\/serie-24172\/videos\/$/,
        () => fixture('webedia/adorocinema-series-list-loki.html'),
      ],
      [/serie-24172\/video-19564567\//, () => fixture('webedia/adorocinema-series-video-19564567.html')],
      [
        /serie-24172\/video-(\d+)\//,
        (url) =>
          page(
            `Loki Trailer Oficial 2ª Temporada`,
            `https://br.vid.web.acsta.net/x/${/video-(\d+)/.exec(url)![1]}_hd_013.mp4`,
          ),
      ],
    ]);
    const ctx = {
      ...makeCtx(fake, {
        imdbId: 'tt9140554',
        type: 'series' as const,
        languages: ['pt-BR'],
        ids: { allocineSeries: '24172', originalLanguage: 'en' },
      }),
      fillMissingSeasons: true,
    };
    const out = await createWebediaProvider().fetch(ctx);
    // season 1: "Trailer (2) Legendado" (original audio, English); season 2: the unmarked "Trailer Oficial" (original)
    expect(out.map((c) => [parseLabel(c.title).season, c.audio[0]!.lang])).toEqual(
      expect.arrayContaining([[1, 'en']]),
    );
    expect(out.length).toBeGreaterThanOrEqual(2);
    expect(fake.calls[0]).toBe('https://www.adorocinema.com/series/serie-24172/videos/');
    // without the fill nothing in the listing is in Portuguese: no video page is fetched
    const plain = fakeFetch([
      [
        /adorocinema\.com\/series\/serie-24172\/videos\/$/,
        () => fixture('webedia/adorocinema-series-list-loki.html'),
      ],
    ]);
    const none = await createWebediaProvider().fetch(
      makeCtx(plain, {
        imdbId: 'tt9140554',
        type: 'series',
        languages: ['pt-BR'],
        ids: { allocineSeries: '24172', originalLanguage: 'en' },
      }),
    );
    expect(none).toEqual([]);
    expect(plain.calls).toHaveLength(1);
  });
});

describe('webedia: one video page per season', () => {
  const entries: [number, string][] = [
    [18, 'Game of Thrones - Staffel 8 Teaser DF'],
    [17, 'Game of Thrones - Staffel 7 Trailer (2) DF'],
    [16, 'Game of Thrones - Staffel 7 Trailer DF'],
    [15, 'Game of Thrones - Staffel 6 Trailer DF'],
    [14, 'Game of Thrones - Staffel 5 Trailer DF'],
    [13, 'Game of Thrones - Staffel 4 Trailer DF'],
    [12, 'Game of Thrones - Staffel 3 Trailer DF'],
    [11, 'Game of Thrones - Staffel 2 Trailer DF'],
    [10, 'Game of Thrones - Staffel 1 Trailer DF'],
    [9, 'Game of Thrones - Staffel 1 Trailer (2) DF'],
    [8, 'Game of Thrones - Trailer DF'],
    [7, 'Game of Thrones - Staffel 1 Trailer OV'],
  ];
  const page = (id: number, name: string) =>
    `<script type="application/ld+json">${JSON.stringify({ '@type': 'VideoObject', name, contentUrl: `https://de.vid.web.acsta.net/x/${id}_hd_013.mp4`, duration: 'PT1M' })}</script>`;
  const run = async (options: { broken?: number[]; only?: number[] } = {}) => {
    const shown = entries.filter(([id]) => !options.only || options.only.includes(id));
    const names = new Map(shown);
    const listing = shown
      .map(([id, name]) => `<a class="meta-title-link" href="/serien/77/videos/${id}/">${name}</a>`)
      .join('\n');
    const fake = fakeFetch([
      [/serien\/77\/videos\/$/, () => `<html>${listing}</html>`],
      [
        /serien\/77\/videos\/(\d+)\//,
        (url) => {
          const id = Number(/videos\/(\d+)\//.exec(url)![1]);
          // a page without a usable video object
          return options.broken?.includes(id) ? '<html></html>' : page(id, names.get(id)!);
        },
      ],
    ]);
    const out = await createWebediaProvider().fetch(
      makeCtx(fake, {
        imdbId: 'tt0944947',
        type: 'series',
        languages: ['de-DE'],
        ids: { allocineSeries: '77', originalLanguage: 'en' },
      }),
    );
    const pages = fake.calls.map((u) => Number(/videos\/(\d+)\//.exec(u)?.[1])).filter(Boolean);
    return { out, pages };
  };
  const seasonsOf = (out: { title?: string }[]) =>
    out.map((c) => parseSeason(c.title ?? '')?.season ?? 0).sort((a, b) => a - b);

  it('fetches the series-level page and one page per season (nine pages), not the newest few', async () => {
    const { out, pages } = await run();
    // the first listed video of each season; the OV video and the second trailers are left alone
    expect(pages.sort((a, b) => a - b)).toEqual([8, 10, 11, 12, 13, 14, 15, 17, 18]);
    expect(seasonsOf(out)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });
  it('tries the next page of a season only when its chosen page gave nothing', async () => {
    const { out, pages } = await run({ only: [12, 11, 10, 9, 8], broken: [10] });
    expect(pages.sort((a, b) => a - b)).toEqual([8, 9, 10, 11, 12]);
    expect(out.map((c) => c.title)).toContain('Game of Thrones - Staffel 1 Trailer (2) DF');
    // nothing is empty: no second page of any season
    const clean = await run({ only: [12, 11, 10, 9, 8] });
    expect(clean.pages.sort((a, b) => a - b)).toEqual([8, 10, 11, 12]);
  });
});

describe('webedia: season index pages', () => {
  it('reads the season index links of AlloCiné, Filmstarts, AdoroCinema and SensaCine (real anchors, season from the text)', () => {
    const fr = parseSeasonIndexes(read('allocine-series-list-got-seasons.html'), site('allocine'), '7157');
    expect(fr.map((s) => s.season)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(fr[0]).toEqual({ season: 1, path: '/series/ficheserie-7157/videos/saison-14376/' });
    const de = parseSeasonIndexes(read('filmstarts-series-seasons-got.html'), site('filmstarts'), '7157');
    expect(de.map((s) => s.season)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(de[7]!.path).toBe('/serien/7157/videos/staffel-29486/');
    // "Vídeo da temporada 1" (singular) too
    const pt = parseSeasonIndexes(read('adorocinema-series-seasons-got.html'), site('adorocinema'), '7157');
    expect(pt.map((s) => s.season)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const es = parseSeasonIndexes(
      read('sensacine-series-list-elite-seasons.html'),
      site('sensacine'),
      '22373',
    );
    expect(es.map((s) => s.season)).toEqual([2, 3, 4, 5, 6, 7, 8]);
    // another series' id and a page without the links give nothing
    expect(
      parseSeasonIndexes(read('allocine-series-list-got-seasons.html'), site('allocine'), '999'),
    ).toEqual([]);
    expect(parseSeasonIndexes(read('allocine-series-list-got.html'), site('allocine'), '7157')).toEqual([]);
    expect(parseSeasonIndexes(null, site('allocine'), '7157')).toEqual([]);
  });
  // The real index pages of Game of Thrones on AlloCiné (recorded 2026-12-22, trimmed to the trailer-like titles).
  const got = () => {
    const titles = new Map<string, string>();
    for (const name of [
      'allocine-series-list-got-seasons.html',
      'allocine-series-saison-got-1.html',
      'allocine-series-saison-got-3.html',
      'allocine-series-saison-got-4.html',
      'allocine-series-saison-got-5.html',
      'allocine-series-saison-got-6.html',
    ])
      for (const [, id, title] of read(name).matchAll(
        /<a class="meta-title-link" href="[^"]*cmedia=(\d+)&amp;cserie=7157\.html"[^>]*>([^<]*)<\/a>/g,
      ))
        titles.set(id!, title!.replaceAll('&quot;', '"').replaceAll('&#039;', "'"));
    const page = (url: string) => {
      const id = /cmedia=(\d+)&cserie/.exec(url)![1]!;
      const name = titles.get(id) ?? 'Unknown';
      return `<script type="application/ld+json">${JSON.stringify({ '@type': 'VideoObject', name, contentUrl: `https://fr.vid.web.acsta.net/nmedia/${id}_hd_013.mp4`, duration: 'PT1M' })}</script>`;
    };
    const indexes = (fail: number[] = []): [RegExp, (url: string) => string | Response][] =>
      [1, 3, 4, 5, 6].map((n) => [
        new RegExp(`videos/saison-(?:${{ 1: 14376, 3: 21093, 4: 22242, 5: 24060, 6: 26409 }[n]!})/$`),
        () =>
          fail.includes(n)
            ? new Response('boom', { status: 503 })
            : read(`allocine-series-saison-got-${n}.html`),
      ]);
    return { page, indexes };
  };
  const seasonOfCandidate = (c: Candidate) => parseLabel(c.title).season ?? 0;
  it('Game of Thrones: the seasons the listing misses are read from their index pages, one video page per season, within 14 requests', async () => {
    const { page, indexes } = got();
    const fake = fakeFetch([
      [/ficheserie-7157\/videos\/$/, () => read('allocine-series-list-got-seasons.html')],
      ...indexes(),
      [/cmedia=\d+&cserie=7157\.html$/, (url) => page(url)],
    ]);
    const ctx = makeCtx(fake, {
      imdbId: 'tt0944947',
      type: 'series',
      languages: ['fr-FR'],
      ids: { allocineSeries: '7157', originalLanguage: 'en' },
    });
    ctx.fillMissingSeasons = true; // the French profile fills seasons with the original (VO) pages
    const out = await createWebediaProvider().fetch(ctx);
    expect(out.map(seasonOfCandidate).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    // S1 and S3 to S6 are not in the listing's newest videos: found on their own pages
    expect(out.find((c) => seasonOfCandidate(c) === 1)!.title).toBe(
      'Game of Thrones - saison 1 Bande-annonce VO',
    );
    expect(out.find((c) => seasonOfCandidate(c) === 3)!.title).toMatch(/saison 3 Bande-annonce/);
    expect(out.every((c) => !/Honest Trailer/.test(c.title!))).toBe(true);
    const indexCalls = fake.calls.filter((u) => /videos\/saison-\d+\/$/.test(u));
    expect(indexCalls).toHaveLength(5);
    const pages = fake.calls.filter((u) => /cmedia=/.test(u));
    expect(new Set(pages).size).toBe(pages.length); // no page twice
    expect(pages).toHaveLength(8); // one per season, no retry needed
    expect(fake.calls.length).toBeLessThanOrEqual(14);
    expect(ctx.partials).toEqual([]);
    expect(ctx.events.some((e) => e.message.includes('5 season index pages read'))).toBe(true);
  });
  it('a season whose index page fails is skipped: the answer is partial, the other seasons are kept', async () => {
    const { page, indexes } = got();
    const fake = fakeFetch([
      [/ficheserie-7157\/videos\/$/, () => read('allocine-series-list-got-seasons.html')],
      ...indexes([3]),
      [/cmedia=\d+&cserie=7157\.html$/, (url) => page(url)],
    ]);
    const ctx = makeCtx(fake, {
      imdbId: 'tt0944947',
      type: 'series',
      languages: ['fr-FR'],
      ids: { allocineSeries: '7157', originalLanguage: 'en' },
    });
    ctx.fillMissingSeasons = true; // the French profile fills seasons with the original (VO) pages
    const out = await createWebediaProvider().fetch(ctx);
    expect(out.map(seasonOfCandidate).sort((a, b) => a - b)).toEqual([1, 2, 4, 5, 6, 7, 8]);
    expect(ctx.partials).toEqual(['allocine: 1 of 5 season index pages failed']);
  });
  it('seasons the listing already covers cost no index request: Élite is the listing plus one page per season', async () => {
    const fake = fakeFetch([
      [/serie-22373\/videos\/$/, () => read('sensacine-series-list-elite-seasons.html')],
      [
        /serie-22373\/video-(\d+)\/$/,
        (url) => {
          const id = /video-(\d+)\/$/.exec(url)![1]!;
          const title = new Map(
            [
              ...read('sensacine-series-list-elite.html').matchAll(
                /href="\/series\/serie-22373\/video-(\d+)\/"[^>]*>([^<]*)</g,
              ),
            ].map((m) => [m[1]!, m[2]!.replaceAll('&#039;', "'").trim()]),
          ).get(id)!;
          return `<script type="application/ld+json">${JSON.stringify({ '@type': 'VideoObject', name: title, contentUrl: `https://es.vid.web.acsta.net/nmedia/${id}_hd_013.mp4` })}</script>`;
        },
      ],
    ]);
    const out = await createWebediaProvider().fetch(
      makeCtx(fake, {
        imdbId: 'tt7134908',
        type: 'series',
        languages: ['es-ES'],
        ids: { allocineSeries: '22373', originalLanguage: 'es' },
      }),
    );
    expect(out.map(seasonOfCandidate).sort((a, b) => a - b)).toEqual([2, 3, 4, 5, 6, 7, 8]);
    expect(fake.calls).toHaveLength(8);
    expect(fake.calls.some((u) => /temporada-/.test(u))).toBe(false);
  });
  it('a long show with no trailer in its listing walks at most the budget: the earliest and the latest seasons first', async () => {
    const anchors = Array.from({ length: 12 }, (_, i) => {
      const n = i + 1;
      return `<h2><a class="titlebar-link" href="/series/ficheserie-5/videos/saison-${100 + n}/">Vidéos de la saison ${n}</a></h2>`;
    }).join('\n');
    const fake = fakeFetch([
      [/ficheserie-5\/videos\/$/, () => `<html><body>${anchors}</body></html>`],
      [
        /videos\/saison-(\d+)\/$/,
        (url) => {
          const n = Number(/saison-(\d+)\/$/.exec(url)![1]) - 100;
          return `<html><body><a class="meta-title-link" href="/video/player_gen_cmedia=${n}00&amp;cserie=5.html" >Show - saison ${n} Bande-annonce VO</a></body></html>`;
        },
      ],
      [
        /cmedia=(\d+)&cserie=5\.html$/,
        (url) => {
          const n = Number(/cmedia=(\d+)00&/.exec(url)![1]);
          return `<script type="application/ld+json">${JSON.stringify({ '@type': 'VideoObject', name: `Show - saison ${n} Bande-annonce VO`, contentUrl: `https://fr.vid.web.acsta.net/nmedia/${n}_hd_013.mp4` })}</script>`;
        },
      ],
    ]);
    const out = await createWebediaProvider().fetch(
      makeCtx(fake, {
        imdbId: 'tt5',
        type: 'series',
        languages: ['fr-FR'],
        ids: { allocineSeries: '5', originalLanguage: 'fr' },
      }),
    );
    expect(fake.calls.length).toBeLessThanOrEqual(14);
    expect(out.map(seasonOfCandidate).sort((a, b) => a - b)).toEqual([1, 2, 3, 10, 11, 12]);
  });
});

describe('webedia: season index pages for episode-only seasons', () => {
  const entry = (title: string): { path: string; title: string } => ({ path: `/${title}/`, title });
  const seasons = [1, 2, 3, 4].map((season) => ({ season, path: `/videos/saison-${season}/` }));

  it('reads seasons with nothing first, then seasons whose only page is an episode page', () => {
    const pick = [
      entry('Staffel 1 - Folge 10 Trailer'),
      entry('Staffel 2 Trailer'),
      entry('Staffel 3 - Folge 2 Trailer'),
    ];
    expect(seasonsToRead(pick, seasons, 4).map((s) => s.season)).toEqual([4, 1, 3]);
    expect(seasonsToRead(pick, seasons, 1).map((s) => s.season)).toEqual([4]);
    expect(seasonsToRead(pick, seasons, 2).map((s) => s.season)).toEqual([4, 1]);
    expect(seasonsToRead(pick, seasons, 0)).toEqual([]);
  });

  // A season whose listing page is an episode page: the season index is read as well and both pages are fetched.
  const listingWithEpisodePage = (indexTitle: string) => {
    const anchor = (id: number, title: string) =>
      `<a class="meta-title-link" href="/video/player_gen_cmedia=${id}&amp;cserie=7157.html">${title}</a>`;
    const video = (id: number, name: string) =>
      `<script type="application/ld+json">${JSON.stringify({ '@type': 'VideoObject', name, contentUrl: `https://fr.vid.web.acsta.net/nmedia/${id}_hd_013.mp4`, duration: 'PT1M' })}</script>`;
    const names: Record<number, string> = {
      1: 'Game of Thrones - saison 1 - épisode 10 Bande-annonce VF',
      2: indexTitle,
    };
    return fakeFetch([
      [
        /ficheserie-7157\/videos\/$/,
        () => `<a href="/series/ficheserie-7157/videos/saison-100/">Saison 1</a>${anchor(1, names[1]!)}`,
      ],
      [/videos\/saison-100\/$/, () => anchor(2, names[2]!)],
      [
        /cmedia=(\d+)&cserie=7157\.html$/,
        (url) => video(Number(/cmedia=(\d+)/.exec(url)![1]), names[Number(/cmedia=(\d+)/.exec(url)![1])]!),
      ],
    ]);
  };
  const answer = async (indexTitle: string) => {
    const fake = listingWithEpisodePage(indexTitle);
    const ctx = makeCtx(fake, {
      imdbId: 'tt0944947',
      type: 'series',
      languages: ['fr-FR'],
      ids: { allocineSeries: '7157', originalLanguage: 'en' },
    });
    ctx.fillMissingSeasons = true;
    const out = await createWebediaProvider().fetch(ctx);
    const picked = selectTrailers(
      out,
      {
        preferredLanguage: 'fr-FR',
        fallbackLanguages: [],
        fallbackEnabled: false,
        preferredQuality: 1080,
        maxTrailers: 5,
        fillMissingSeasons: true,
        maxTrailersSeries: 1,
      },
      'series',
    );
    return { fake, names: picked.selected.map((x) => itemTitle(x)) };
  };
  it('a dubbed episode page keeps its place when the index has a season trailer in another language', async () => {
    const { fake, names } = await answer('Game of Thrones - saison 1 Bande-annonce VO');
    expect(fake.calls.filter((u) => /cmedia=/.test(u))).toHaveLength(2);
    expect(names).toEqual(['S1 · Preview · FR · AlloCiné']);
  });
  it('a season trailer in the same language beats the episode page', async () => {
    const { fake, names } = await answer('Game of Thrones - saison 1 Bande-annonce VF');
    expect(fake.calls.filter((u) => /cmedia=/.test(u))).toHaveLength(2);
    expect(names).toEqual(['S1 · Trailer · FR · AlloCiné']);
  });
});
