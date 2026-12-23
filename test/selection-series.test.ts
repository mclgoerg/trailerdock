import { describe, expect, it, afterEach } from 'vitest';
import { itemTitle, itemTitles, itemDescription } from '../src/addon/output.js';
import { appleAssetKey } from '../src/selection/dedupe.js';
import { parseLabel, parseSeason } from '../src/selection/label.js';
import { selectTrailers, type SelectionSettings } from '../src/selection/select.js';
import { pickVideoPages, WEBEDIA_SITES, createWebediaProvider } from '../src/providers/webedia.js';
import { pickPerSeason } from '../src/selection/seasons.js';
import { fingerprint } from '../src/answer.js';
import { DEFAULT_SETTINGS, settingsSchema, type Settings } from '../src/settings/schema.js';
import { type AudioInfo, type Candidate } from '../src/providers/types.js';
import { fillsSeasons, wantedLanguages } from '../src/resolve.js';
import { fakeFetch } from './helpers/fake-fetch.js';
import { buildWorld, worldRoutes, type MetaAnswer, type World } from './helpers/world.js';
import { makeCtx } from './helpers/ctx.js';
import { openDb, migrate } from '../src/db/index.js';
import { moveLaneSeries, reindexSeries } from '../src/indexer/series-reindex.js';

describe('series', () => {
  const base: SelectionSettings = {
    preferredLanguage: 'de-DE',
    fallbackLanguages: ['en'],
    fallbackEnabled: false,
    preferredQuality: 1080,
    maxTrailers: 5,
  };

  let seq = 0;
  function cand(partial: Partial<Candidate> & { audio?: AudioInfo[] }): Candidate {
    seq += 1;
    return {
      id: `n${seq}`,
      providerId: 'webedia',
      sourceLabel: 'Filmstarts',
      kind: 'trailer',
      url: `https://cdn.example/n${seq}.mp4`,
      container: 'mp4',
      audio: [{ lang: 'de', evidence: 'label' }],
      ...partial,
    };
  }

  describe('season parsing (all languages)', () => {
    const cases: [string, number | undefined][] = [
      ['Game of Thrones - Staffel 7 Trailer (Deutsch)', 7],
      ['Staffel 1: Offizieller Trailer', 1],
      ['Season 2 Official Trailer', 2],
      ['Season Two Trailer', 2],
      ['Saison 3 Bande-annonce VF', 3],
      ['Temporada 4 Tráiler', 4],
      ['Stagione 5 Trailer', 5],
      ['Sezon 6 Fragman', 6],
      ['Seizoen 2 Trailer', 2],
      ['Trailer zur vierten Staffel', 4],
      ['Bande-annonce de la deuxième saison', 2],
      ['Tráiler de la tercera temporada', 3],
      ['The 2nd Season Trailer', 2],
      ['7. Staffel Teaser', 7],
      ['3ª temporada | Trailer', 3],
      ['S2 Trailer', 2],
      ['S02E05 Clip', undefined],
      ['Severance · Trailer', undefined],
      ['Oppenheimer Trailer (2) DF', undefined],
      ['Game of Thrones Final Season Trailer', undefined],
      ['シーズン2 予告編', 2],
      ['第3期 予告', 3],
    ];
    it('reads the season number in every language and ignores episode and series names', () => {
      for (const [title, season] of cases) expect(parseSeason(title)?.season, title).toBe(season);
    });
  });

  describe('label parsing: kind and number without a language list', () => {
    const cases: [string, Partial<ReturnType<typeof parseLabel>>][] = [
      ['Trailer (2) DF', { kind: 'trailer', number: 2 }],
      ['Trailer 3 OmU', { kind: 'trailer', number: 3 }],
      ['Bande-annonce 3 VF', { kind: 'trailer', number: 3 }],
      ['Bande-annonce n°2', { kind: 'trailer', number: 2 }],
      ['Tráiler 2 (Castellano)', { kind: 'trailer', number: 2 }],
      ['Trailer #4', { kind: 'trailer', number: 4 }],
      ['German Trailer 2', { kind: 'trailer', number: 2 }],
      ['Second Trailer', { kind: 'trailer', number: 2 }],
      ['deuxième bande-annonce', { kind: 'trailer', number: 2 }],
      ['Teaser', { kind: 'teaser' }],
      ['Teaser Trailer 2', { kind: 'teaser', number: 2 }],
      ['Final Trailer', { kind: 'final' }],
      ['Tráiler final', { kind: 'final' }],
      ['Dernière bande-annonce', { kind: 'final' }],
      ['Staffel 8 Teaser (Deutsch)', { kind: 'teaser', season: 8 }],
      ['Staffel 2 Trailer 3', { kind: 'trailer', number: 3, season: 2 }],
      ['Trailer 4K', { kind: 'trailer' }],
      ['Trailer 2024', { kind: 'trailer' }],
      ['Featurette: Making of', { kind: 'clip' }],
    ];
    it('reads kind, number and season from labels in every language', () => {
      for (const [title, expected] of cases) expect(parseLabel(title), title).toEqual(expected);
    });
  });

  describe('stream names', () => {
    const select = (cs: Candidate[], settings = base, type?: 'movie' | 'series') =>
      selectTrailers(cs, settings, type).selected;

    it('leads with the kind and number, short enough for a phone tile', () => {
      const [a, b, c] = select([
        cand({ title: 'Trailer (3) DF', height: 720 }),
        cand({ title: 'Teaser DF', height: 720 }),
        cand({ title: 'Final Trailer DF', height: 720, sourceLabel: 'Plex', providerId: 'plex' }),
      ]);
      const names = itemTitles([a!, b!, c!]);
      expect(names).toEqual(
        expect.arrayContaining([
          'Trailer 3 · DE · Filmstarts',
          'Teaser · DE · Filmstarts',
          'Final Trailer · DE · Plex',
        ]),
      );
      expect(names.every((n) => n.length <= 30)).toBe(true);
    });

    it('names a trailer by kind, number, language and source in each language', () => {
      const cases = [
        ['en', 'Official Trailer 2', 'Trailer 2 · EN · Apple TV', 'Apple TV'],
        ['fr', 'Bande-annonce 3 VF', 'Trailer 3 · FR · AlloCiné', 'AlloCiné'],
        ['es', 'Tráiler 2 (Castellano)', 'Trailer 2 · ES · SensaCine', 'SensaCine'],
        ['de', 'Teaser DF', 'Teaser · DE · Filmstarts', 'Filmstarts'],
      ] as const;
      for (const [lang, title, expected, source] of cases) {
        const [item] = select([cand({ title, sourceLabel: source, audio: [{ lang, evidence: 'label' }] })], {
          ...base,
          preferredLanguage: lang,
        });
        expect(itemTitle(item!), lang).toBe(expected);
      }
    });

    it('keeps names distinct: quality where heights differ, a counter otherwise', () => {
      const picked = select([
        cand({ title: 'Trailer DF', height: 720 }),
        cand({ title: 'Trailer DF', height: 1080, durationSec: 99 }),
      ]);
      expect(itemTitles(picked)).toEqual([
        'Trailer · DE · Filmstarts · 1080p',
        'Trailer · DE · Filmstarts · 720p',
      ]);
      const same = select([
        cand({ title: 'Trailer DF', height: 720, durationSec: 60 }),
        cand({ title: 'Trailer DF', height: 720, durationSec: 90 }),
      ]);
      const names = itemTitles(same);
      expect(new Set(names).size).toBe(2);
    });

    it('puts the long form into the description', () => {
      const [item] = select([cand({ title: 'Staffel 7 Trailer (2) DF', height: 720 })], base, 'series');
      expect(itemDescription(item!)).toBe(
        'Staffel 7 Trailer (2) DF · Filmstarts · German audio (label) · 720p',
      );
    });
  });

  const seasonsOfMovie = () =>
    Array.from({ length: 8 }, (_, i) =>
      cand({ title: `Staffel ${i + 1} Trailer DF`, height: 720, order: i + 1 }),
    );

  describe('spoiler-safe series order', () => {
    // Game of Thrones: Filmstarts lists seasons 7, 7, 6 and the season 8 teaser; Trailerio has "Staffel 1".
    const got = () => [
      cand({ title: 'Staffel 7 Trailer (2) DF', height: 720 }),
      cand({ title: 'Staffel 7 Trailer DF', height: 720 }),
      cand({ title: 'Staffel 6 Trailer DF', height: 720 }),
      cand({ title: 'Staffel 8 Teaser DF', height: 720, kind: 'teaser' }),
      cand({
        title: 'Staffel 1: Offizieller Trailer',
        providerId: 'stremio-addon',
        sourceLabel: 'trailerio.cc',
        height: 720,
      }),
    ];
    const seasons = (settings: SelectionSettings) =>
      selectTrailers(got(), settings, 'series').selected.map((s) => s.label.season);

    it('starts with season 1 then ascends, latest first on request, series-level trailers sit with season 1', () => {
      expect(seasons(base)).toEqual([1, 6, 7, 7, 8]);
      expect(seasons({ ...base, latestSeasonFirst: true })).toEqual([8, 7, 7, 6, 1]);
      const r = selectTrailers(
        [
          cand({ title: 'Staffel 3 Trailer DF' }),
          cand({ title: 'Trailer DF' }),
          cand({ title: 'Staffel 2 Teaser DF' }),
        ],
        base,
        'series',
      );
      expect(r.selected.map((s) => s.label.season)).toEqual([undefined, 2, 3]);
    });

    it('ignores seasons for movies and keeps maxTrailers', () => {
      expect(selectTrailers(seasonsOfMovie(), { ...base, maxTrailers: 3 }, 'movie').selected).toHaveLength(3);
      const r = selectTrailers(
        [cand({ title: 'Season 3 Trailer DF' }), cand({ title: 'Trailer DF' })],
        base,
        'movie',
      );
      expect(r.selected.every((s) => s.label.season === undefined)).toBe(true);
    });

    it('names carry the season prefix', () => {
      const picked = selectTrailers(got(), base, 'series').selected;
      const names = itemTitles(picked);
      expect(names[0]).toBe('S1 · Trailer · DE · trailerio.cc');
      expect(names.at(-1)).toBe('S8 · Teaser · DE · Filmstarts');
    });

    it('fetches one page per season plus the series-level one, not the newest ones', () => {
      const site = WEBEDIA_SITES.find((s) => s.id === 'filmstarts')!;
      const entries = [
        { path: '/v/8', title: 'Staffel 8 Teaser DF' },
        { path: '/v/7b', title: 'Staffel 7 Trailer (2) DF' },
        { path: '/v/7a', title: 'Staffel 7 Trailer DF' },
        { path: '/v/6', title: 'Staffel 6 Trailer DF' },
        { path: '/v/1', title: 'Staffel 1 Trailer DF' },
        { path: '/v/0', title: 'Trailer DF' },
        { path: '/v/1e', title: 'Staffel 1 Folge 2 Trailer DF' },
      ];
      const series = pickVideoPages(entries, site, ['de-DE'], 'en', 'series');
      expect(series.pick.map((e) => e.path).sort()).toEqual(['/v/0', '/v/1', '/v/6', '/v/7b', '/v/8']);
      expect(series.spare.map((e) => e.path).sort()).toEqual(['/v/1e', '/v/7a']);
      const movie = pickVideoPages(entries, site, ['de-DE'], 'en').pick.map((e) => e.path);
      expect(movie[0]).toBe('/v/7b');
    });
  });

  describe('one trailer per season', () => {
    // Game of Thrones as the owner saw it in Odin: MUBI (series-level), then only S6, S7, S7 Trailer 2 and the S8 teaser.
    const seasons = (n: number) =>
      Array.from({ length: n }, (_, i) =>
        cand({ title: `Staffel ${i + 1} Trailer DF`, height: 720, order: i + 1 }),
      );
    const got = () => [
      cand({ title: 'Official Trailer', providerId: 'mubi', sourceLabel: 'MUBI', height: 1080, order: 0 }),
      ...seasons(8).map((c, i) =>
        i === 7 ? { ...c, title: 'Staffel 8 Teaser DF', kind: 'teaser' as const } : c,
      ),
      cand({ title: 'Staffel 7 Trailer (2) DF', height: 720, order: 20 }),
      cand({ title: 'Staffel 7 Teaser DF', height: 720, kind: 'teaser', order: 21 }),
    ];
    const run = (settings: Partial<SelectionSettings> = {}, cs = got()) =>
      selectTrailers(cs, { ...base, ...settings }, 'series');
    const seasonsOf = (r: ReturnType<typeof run>) => r.selected.map((s) => s.label.season);

    it('keeps the series-level trailer and every season 1 to 8, in ascending order, with the cap at 8', () => {
      const r = run();
      expect(seasonsOf(r)).toEqual([undefined, 1, 2, 3, 4, 5, 6, 7]);
    });

    it('with a limit of 10, a second trailer of a season fills the free slots after every season', () => {
      const r = run({ maxTrailersSeries: 10 });
      expect(seasonsOf(r)).toEqual([undefined, 1, 2, 3, 4, 5, 6, 7, 7, 8]);
      // the second S7 is the numbered trailer, the teaser only comes when a slot is left
      expect(r.selected.filter((s) => s.label.season === 7).map((s) => s.label.number ?? 1)).toEqual([1, 2]);
      expect(run({ maxTrailersSeries: 11 as number }).selected).toHaveLength(11);
    });

    it('latest season first reverses the order and drops the oldest seasons at the cap', () => {
      const r = run({ latestSeasonFirst: true });
      expect(seasonsOf(r)).toEqual([8, 7, 6, 5, 4, 3, 2, undefined]);
    });

    it('picks the trailer over the final trailer, teaser and clip of the same season', () => {
      const r = run({}, [
        cand({ title: 'Staffel 2 Clip DF', kind: 'clip', height: 1080 }),
        cand({ title: 'Staffel 2 Teaser DF', kind: 'teaser', height: 1080 }),
        cand({ title: 'Staffel 2 Final Trailer DF', height: 1080 }),
        cand({ title: 'Staffel 2 Trailer DF', height: 720 }),
      ]);
      expect(r.selected[0]!.candidate.title).toBe('Staffel 2 Trailer DF');
      // with free slots the others follow in that order
      expect(r.selected.map((s) => s.label.kind)).toEqual(['trailer', 'final', 'teaser', 'clip']);
    });

    it('prefers the better evidence, then the quality, inside a season', () => {
      const [a, b] = [
        cand({
          title: 'Staffel 3 Trailer',
          height: 1080,
          audio: [{ lang: 'de', evidence: 'provider-default' }],
        }),
        cand({ title: 'Staffel 3 Trailer DF', height: 720 }),
      ];
      const r = run({ maxTrailersSeries: 1 }, [a!, b!]);
      expect(r.selected[0]!.candidate.id).toBe(b!.id);
    });

    it('long shows keep the series-level trailer, then the seasons the order starts with', () => {
      const cs = () => [cand({ title: 'Trailer DF', order: 0 }), ...seasons(12)];
      expect(seasonsOf(run({ maxTrailersSeries: 5 }, cs()))).toEqual([undefined, 1, 2, 3, 4]);
      expect(seasonsOf(run({ maxTrailersSeries: 5, latestSeasonFirst: true }, cs()))).toEqual([
        12,
        11,
        10,
        9,
        undefined,
      ]);
    });

    it('gives one trailer per season for titles in French, Spanish, Italian and English', () => {
      const cases: [string, (n: number) => string][] = [
        ['fr', (n) => `Saison ${n} Bande-annonce VF`],
        ['es', (n) => `Temporada ${n} Tráiler (Castellano)`],
        ['it', (n) => `Stagione ${n} Trailer ITA`],
        ['en', (n) => `Season ${n} Official Trailer`],
      ];
      for (const [lang, title] of cases) {
        const cs = [1, 2, 3].flatMap((n) => [
          cand({ title: title(n), audio: [{ lang, evidence: 'label' }], height: 720 }),
          cand({ title: `${title(n)} 2`, audio: [{ lang, evidence: 'label' }], height: 720 }),
        ]);
        const r = selectTrailers(cs, { ...base, preferredLanguage: lang, maxTrailersSeries: 3 }, 'series');
        expect(seasonsOf(r), lang).toEqual([1, 2, 3]);
      }
    });
  });

  describe('Apple asset dedupe across providers', () => {
    const apple = (cc: string, extra = '') =>
      `https://play-edge.itunes.apple.com/WebObjects/MZPlayLocal.woa/hls/subscription/playlist.m3u8?cc=${cc}&svcId=tvs.vds.4029&a=1856536100&isExternal=true&id=1550331910&l=de-DE${extra}`;

    it('reads the asset from a= and id=', () => {
      expect(appleAssetKey(apple('DE'))).toBe(appleAssetKey(apple('US', '&aec=UHD')));
      expect(appleAssetKey('https://cdn.example/x.mp4?a=1&id=2')).toBeUndefined();
    });

    it('keeps one entry when Trailerio lists the asset our Apple provider found', () => {
      const own = cand({
        providerId: 'apple-tv',
        sourceLabel: 'Apple TV',
        url: apple('DE'),
        container: 'hls',
        audio: [{ lang: 'de', evidence: 'track', isDefault: true }],
        height: 1080,
      });
      const addon = cand({
        providerId: 'stremio-addon',
        sourceLabel: 'trailerio.cc',
        url: apple('US', '&aec=UHD'),
        container: 'hls',
        audio: [{ lang: 'de', evidence: 'label' }],
        height: 1080,
      });
      const mubi = cand({ providerId: 'mubi', sourceLabel: 'MUBI', height: 1080 });
      const r = selectTrailers([addon, own, mubi], base);
      expect(r.selected.map((s) => s.candidate.providerId)).toEqual(['apple-tv', 'mubi']);
      expect(r.decisions.find((d) => d.candidateId === addon.id)!.result).toMatchObject({
        decision: 'dropped',
        reason: `duplicate of ${own.id}`,
      });
    });
  });

  describe('per-season page choice', () => {
    const title = (t: string) => ({ title: t });
    it('keeps one item per season, the series-level one, and spreads a long show over both ends', () => {
      const items = [
        title('Trailer'),
        ...Array.from({ length: 12 }, (_, i) => title(`Season ${i + 1} Trailer`)),
      ];
      const { primary, spare } = pickPerSeason(items, { title: (i) => i.title, limit: 9 });
      expect(primary.map((i) => i.title)).toEqual([
        'Trailer',
        'Season 1 Trailer',
        'Season 2 Trailer',
        'Season 3 Trailer',
        'Season 4 Trailer',
        'Season 9 Trailer',
        'Season 10 Trailer',
        'Season 11 Trailer',
        'Season 12 Trailer',
      ]);
      expect(spare).toHaveLength(4); // seasons 5 to 8
    });

    it('chooses the trailer before the teaser of the same season', () => {
      const { primary, spare } = pickPerSeason([title('Season 2 Teaser'), title('Season 2 Trailer')], {
        title: (i) => i.title,
        limit: 9,
      });
      expect(primary).toEqual([title('Season 2 Trailer')]);
      expect(spare).toEqual([title('Season 2 Teaser')]);
    });
  });

  describe('maxTrailersSeries', () => {
    it('defaults to 8, is validated and is part of the answer fingerprint', () => {
      expect(DEFAULT_SETTINGS.maxTrailersSeries).toBe(8);
      expect(DEFAULT_SETTINGS.maxTrailers).toBe(5);
      expect(settingsSchema.safeParse({ maxTrailersSeries: 0 }).success).toBe(false);
      expect(settingsSchema.safeParse({ maxTrailersSeries: 12 }).success).toBe(true);
      expect(settingsSchema.safeParse({ maxTrailersSeries: 21 }).success).toBe(false);
      const a = fingerprint(DEFAULT_SETTINGS, 'https://td.example');
      const b = fingerprint({ ...DEFAULT_SETTINGS, maxTrailersSeries: 6 }, 'https://td.example');
      expect(a).not.toBe(b);
    });
  });
});

describe('season fill', () => {
  const base: SelectionSettings = {
    preferredLanguage: 'de-DE',
    fallbackLanguages: ['en'],
    fallbackEnabled: false,
    fillMissingSeasons: true,
    preferredQuality: 1080,
    maxTrailers: 5,
  };

  let seq = 0;
  function cand(partial: Partial<Candidate> & { audio?: AudioInfo[] }): Candidate {
    seq += 1;
    return {
      id: `f${seq}`,
      providerId: 'webedia',
      sourceLabel: 'Filmstarts',
      kind: 'trailer',
      url: `https://cdn.example/f${seq}.mp4`,
      container: 'mp4',
      height: 720,
      originalLanguage: 'en',
      audio: [{ lang: 'de', evidence: 'label' }],
      ...partial,
    };
  }
  const de = (title: string, extra: Partial<Candidate> = {}) => cand({ title, ...extra });
  const ov = (title: string, extra: Partial<Candidate> = {}) =>
    cand({ title, audio: [{ lang: 'en', evidence: 'label' }], ...extra });

  /** Game of Thrones on Filmstarts: German for S6 to S8 only, original-language trailers for S1 to S5 (and the series). */
  const got = (): Candidate[] => [
    de('Game of Thrones - Staffel 8 Teaser DF', { kind: 'teaser' }),
    de('Game of Thrones - Staffel 7 Trailer DF'),
    de('Game of Thrones - Staffel 7 Trailer (2) DF'),
    de('Game of Thrones - Staffel 6 Trailer DF'),
    ov('Game of Thrones - Staffel 8 Trailer OV'),
    ov('Game of Thrones - Staffel 6 Trailer OV'),
    ov('Game of Thrones - Staffel 5 Trailer OV'),
    ov('Game of Thrones - Staffel 4 Trailer OV'),
    ov('Game of Thrones - Staffel 3 Trailer OV'),
    ov('Game of Thrones - Staffel 2 Trailer OV'),
    ov('Game of Thrones - Staffel 1 Trailer OV'),
    ov('Game of Thrones - Trailer OV'),
    cand({
      title: 'Game of Thrones',
      providerId: 'mubi',
      sourceLabel: 'MUBI',
      audio: [{ lang: 'de', evidence: 'url-code' }],
    }),
  ];

  const run = (settings: Partial<SelectionSettings> = {}, cs = got()) =>
    selectTrailers(cs, { ...base, ...settings }, 'series');
  const seasonsOf = (r: ReturnType<typeof run>) => r.selected.map((s) => s.label.season);
  const langsOf = (r: ReturnType<typeof run>) => r.selected.map((s) => s.language);

  describe('season fill: Game of Thrones with German S6 to S8 and original S1 to S5', () => {
    it('mixes the languages in spoiler-safe order: the series-level German trailer, S1 to S5 original, S6 to S8 German', () => {
      const r = run({ maxTrailersSeries: 10 });
      expect(seasonsOf(r)).toEqual([undefined, 1, 2, 3, 4, 5, 6, 7, 7, 8]);
      expect(langsOf(r)).toEqual(['de-DE', 'en', 'en', 'en', 'en', 'en', 'de-DE', 'de-DE', 'de-DE', 'de-DE']);
      expect(r.selected[0]!.candidate.providerId).toBe('mubi');
      expect(r.resultClass).toBe('preferred');
      // the names show the language of each trailer
      expect(itemTitles(run({ maxTrailersSeries: 9 }).selected)).toEqual([
        'Trailer · DE · MUBI',
        'S1 · Trailer · EN · Filmstarts',
        'S2 · Trailer · EN · Filmstarts',
        'S3 · Trailer · EN · Filmstarts',
        'S4 · Trailer · EN · Filmstarts',
        'S5 · Trailer · EN · Filmstarts',
        'S6 · Trailer · DE · Filmstarts',
        'S7 · Trailer · DE · Filmstarts',
        'S8 · Teaser · DE · Filmstarts',
      ]);
    });

    it('keeps the cap: the preferred seasons take their slots first, the fill takes what is left (display order stays by season)', () => {
      const r = run();
      // 4 German slots (series-level, S6, S7, S8), then the fill: S1 to S4. The English S5 is left out, not the German S8.
      expect(seasonsOf(r)).toEqual([undefined, 1, 2, 3, 4, 6, 7, 8]);
      expect(langsOf(r)).toEqual(['de-DE', 'en', 'en', 'en', 'en', 'de-DE', 'de-DE', 'de-DE']);
      expect(JSON.stringify(r.decisions)).toContain('maxTrailersSeries=8');
    });

    it('a fill trailer never pushes out a preferred season, however small the cap', () => {
      const r = run({ maxTrailersSeries: 5 });
      expect(seasonsOf(r)).toEqual([undefined, 1, 6, 7, 8]);
      expect(run({ maxTrailersSeries: 4 }).selected.every((s) => !s.fallback)).toBe(true);
      expect(seasonsOf(run({ maxTrailersSeries: 3 }))).toEqual([undefined, 6, 7]);
    });

    it('latest season first reverses the mixed order', () => {
      const r = run({ latestSeasonFirst: true, maxTrailersSeries: 9 });
      expect(seasonsOf(r)).toEqual([8, 7, 6, 5, 4, 3, 2, 1, undefined]);
      expect(langsOf(r).slice(0, 3)).toEqual(['de-DE', 'de-DE', 'de-DE']);
    });

    it('a season with a German trailer never also gets the original-language one', () => {
      const r = run({ maxTrailersSeries: 10 });
      const dropped = r.decisions
        .filter((d) => d.result.decision === 'dropped')
        .map((d) => JSON.stringify(d.result));
      expect(dropped.some((d) => d.includes('has a trailer in de-DE'))).toBe(true);
      expect(r.selected.filter((s) => s.label.season === 8).map((s) => s.language)).toEqual(['de-DE']);
    });

    it('with the switch off, only the German seasons remain', () => {
      const r = run({ fillMissingSeasons: false });
      expect(seasonsOf(r)).toEqual([undefined, 6, 7, 7, 8]);
      expect(r.selected.every((s) => !s.fallback)).toBe(true);
    });
  });

  describe('season fill: slots and series-level fill', () => {
    // Wednesday on Filmweb for a Polish profile: Polish S1 and S2 trailers, English series-level ones from Plex and MUBI.
    const pl = (title: string, extra: Partial<Candidate> = {}) =>
      cand({ title, providerId: 'filmweb', audio: [{ lang: 'pl', evidence: 'label' }], ...extra });
    const wednesday = (): Candidate[] => [
      ov('Wednesday Trailer', { providerId: 'plex' }),
      ov('Wednesday Trailer 2', { providerId: 'plex' }),
      ov('Wednesday Teaser', { providerId: 'plex', kind: 'teaser' }),
      ov('Wednesday', { providerId: 'mubi' }),
      pl('Wednesday Zwiastun nr 1 (sezon 1)'),
      pl('Wednesday Teaser nr 2 (sezon 2)', { kind: 'teaser' }),
      pl('Wednesday Zwiastun nr 2 (sezon 2)'),
    ];
    const runPl = (settings: Partial<SelectionSettings> = {}, cs = wednesday()) =>
      run({ preferredLanguage: 'pl-PL', fallbackLanguages: ['en'], maxTrailersSeries: 8, ...settings }, cs);

    it('no series-level fill when the series has any preferred trailer; both Polish seasons keep their slots', () => {
      const r = runPl();
      expect(langsOf(r).every((l) => l === 'pl-PL')).toBe(true);
      expect(seasonsOf(r)).toEqual([1, 2, 2]);
      expect(JSON.stringify(r.decisions)).toContain('no series-level en fill');
    });

    it('at most one fill trailer per empty season, none of them a second one', () => {
      const cs = [
        pl('Wednesday Zwiastun nr 1 (sezon 1)'),
        ov('Wednesday Season 2 Trailer'),
        ov('Wednesday Season 2 Teaser', { kind: 'teaser' }),
        ov('Wednesday Season 3 Trailer'),
        ov('Wednesday Season 3 Trailer 2'),
      ];
      const r = runPl({ maxTrailersSeries: 12 }, cs);
      expect(seasonsOf(r)).toEqual([1, 2, 3]);
      expect(langsOf(r)).toEqual(['pl-PL', 'en', 'en']);
      expect(JSON.stringify(r.decisions)).toContain('already has a fill trailer');
    });

    it('with no preferred trailer anywhere and fallback on, the old rule holds (every fallback trailer counts)', () => {
      const r = runPl(
        { fallbackEnabled: true, maxTrailersSeries: 12 },
        wednesday().filter((c) => c.providerId !== 'filmweb'),
      );
      expect(r.selected.length).toBe(4);
      expect(r.resultClass).toBe('fallback');
    });
  });

  describe('season fill and the global fallback switch', () => {
    const english = () => [1, 2].map((n) => ov(`Season ${n} Trailer`));

    it('a series with no preferred trailer at all follows fallbackEnabled: off gives nothing, on a fallback answer', () => {
      const off = run({}, english());
      expect(off.selected).toHaveLength(0);
      expect(JSON.stringify(off.decisions)).toContain('fallback language en disabled');
      expect(off.resultClass).toBe('none');
      const on = run({ fallbackEnabled: true }, english());
      expect(seasonsOf(on)).toEqual([1, 2]);
      expect(on.resultClass).toBe('fallback');
    });

    it('with fallback on and the preferred language present the fill is per season; with fill off only the preferred language', () => {
      const r = run({ fallbackEnabled: true, maxTrailersSeries: 10 });
      expect(seasonsOf(r)).toEqual([undefined, 1, 2, 3, 4, 5, 6, 7, 7, 8]);
      expect(r.resultClass).toBe('preferred');
      const off = run({ fallbackEnabled: true, fillMissingSeasons: false });
      expect(off.selected.every((s) => s.language === 'de-DE')).toBe(true);
    });

    it('the settings help: fillsSeasons and the languages a series is looked up in', () => {
      const settings = settingsSchema.parse({
        preferredLanguage: 'de-DE',
        fallbackEnabled: false,
        fallbackLanguages: ['en'],
      });
      expect(DEFAULT_SETTINGS.fillMissingSeasons).toBe(true);
      expect(fillsSeasons(settings, 'series')).toBe(true);
      expect(fillsSeasons(settings, 'movie')).toBe(false);
      expect(wantedLanguages(settings, 'series')).toEqual(['de-DE', 'en']);
      expect(wantedLanguages(settings, 'movie')).toEqual(['de-DE']);
      expect(wantedLanguages({ ...settings, fillMissingSeasons: false }, 'series')).toEqual(['de-DE']);
    });

    it('is part of the answer fingerprint', () => {
      const on = settingsSchema.parse({});
      const off = settingsSchema.parse({ fillMissingSeasons: false });
      expect(fingerprint(on, 'https://x')).not.toBe(fingerprint(off, 'https://x'));
    });

    it('the fallback switch changes the fingerprint while the season fill is on, and answers built with it on keep theirs', () => {
      const print = (over: object) =>
        fingerprint(settingsSchema.parse({ fallbackLanguages: ['en'], ...over }), 'https://x');
      expect(print({ fallbackEnabled: true })).not.toBe(print({ fallbackEnabled: false }));
      expect(print({ fallbackEnabled: true })).toBe('14d9f4df5f8b');
      // Without fallback languages the switch decides nothing.
      const none = { fallbackLanguages: [] };
      expect(print({ ...none, fallbackEnabled: true })).toBe(print({ ...none, fallbackEnabled: false }));
    });
  });

  describe('season fill: the original language comes before the fallback list', () => {
    const lang = (code: string) => [{ lang: code, evidence: 'label' as const }];

    it('French profile: S1 original (en), S2 French, S3 Korean original before the English fallback', () => {
      const cs = [
        cand({ title: 'Saison 1 Bande-annonce VOST', audio: lang('en'), originalLanguage: 'ko' }),
        cand({ title: 'Saison 2 Bande-annonce VF', audio: lang('fr'), originalLanguage: 'ko' }),
        cand({ title: 'Saison 2 Bande-annonce VOST', audio: lang('ko'), originalLanguage: 'ko' }),
        cand({ title: 'Saison 3 Bande-annonce VOST', audio: lang('en'), originalLanguage: 'ko' }),
        cand({ title: 'Saison 3 Bande-annonce VOST coréen', audio: lang('ko'), originalLanguage: 'ko' }),
      ];
      const r = selectTrailers(cs, { ...base, preferredLanguage: 'fr-FR' }, 'series');
      expect(r.selected.map((s) => [s.label.season, s.language])).toEqual([
        [1, 'en'],
        [2, 'fr-FR'],
        [3, 'ko'],
      ]);
      expect(r.resultClass).toBe('preferred');
    });

    it('a series whose original language is the preferred one needs no fill', () => {
      const cs = [
        cand({ title: 'Staffel 1 Trailer', originalLanguage: 'de' }),
        ov('Season 2 Trailer', { originalLanguage: 'de' }),
      ];
      const r = run({}, cs);
      expect(seasonsOf(r)).toEqual([1, 2]);
      expect(langsOf(r)).toEqual(['de-DE', 'en']);
    });
  });

  describe('Webedia: original-language pages only for seasons without a dubbed one', () => {
    const site = WEBEDIA_SITES.find((s) => s.id === 'filmstarts')!;
    const entries = [
      { path: '/serien/77/videos/9/', title: 'Game of Thrones - Staffel 8 Trailer OV' },
      { path: '/serien/77/videos/8/', title: 'Game of Thrones - Staffel 8 Teaser DF' },
      { path: '/serien/77/videos/7/', title: 'Game of Thrones - Staffel 6 Trailer DF' },
      { path: '/serien/77/videos/6/', title: 'Game of Thrones - Staffel 6 Trailer OV' },
      { path: '/serien/77/videos/5/', title: 'Game of Thrones - Staffel 1 Trailer OV' },
      { path: '/serien/77/videos/4/', title: 'Game of Thrones - Staffel 2 Trailer OV' },
    ];

    it('without the fill OV pages are not wanted; with it a season takes its German page first and OV only when it has none', () => {
      const plain = pickVideoPages(entries, site, ['de-DE'], 'en', 'series').pick;
      expect(plain.map((e) => e.path)).toEqual(['/serien/77/videos/7/', '/serien/77/videos/8/']);
      const { pick, spare } = pickVideoPages(entries, site, ['de-DE', 'en'], 'en', 'series');
      expect(pick.map((e) => e.path).sort()).toEqual(
        [
          '/serien/77/videos/4/',
          '/serien/77/videos/5/',
          '/serien/77/videos/7/',
          '/serien/77/videos/8/',
        ].sort(),
      );
      // the OV page of a season that has a German one is only a spare
      expect(spare.map((e) => e.path).sort()).toEqual(['/serien/77/videos/6/', '/serien/77/videos/9/']);
    });

    it('fetches one page per season and never bursts: German S6 to S8, OV S1 to S5', async () => {
      const names: [number, string][] = [
        [30, 'Game of Thrones - Staffel 8 Teaser DF'],
        [29, 'Game of Thrones - Staffel 7 Trailer DF'],
        [28, 'Game of Thrones - Staffel 6 Trailer DF'],
        [27, 'Game of Thrones - Staffel 5 Trailer OV'],
        [26, 'Game of Thrones - Staffel 4 Trailer OV'],
        [25, 'Game of Thrones - Staffel 3 Trailer OV'],
        [24, 'Game of Thrones - Staffel 2 Trailer OV'],
        [23, 'Game of Thrones - Staffel 1 Trailer OV'],
        [22, 'Game of Thrones - Staffel 8 Trailer OV'],
        [21, 'Game of Thrones - Staffel 6 Trailer OV'],
      ];
      const listing = names
        .map(([id, name]) => `<a class="meta-title-link" href="/serien/77/videos/${id}/">${name}</a>`)
        .join('\n');
      const page = (id: number, name: string) =>
        `<script type="application/ld+json">${JSON.stringify({ '@type': 'VideoObject', name, contentUrl: `https://de.vid.web.acsta.net/x/${id}_hd_013.mp4`, duration: 'PT1M' })}</script>`;
      const byId = new Map(names);
      const fake = fakeFetch([
        [/serien\/77\/videos\/$/, () => `<html>${listing}</html>`],
        [
          /serien\/77\/videos\/(\d+)\//,
          (url) => {
            const id = Number(/videos\/(\d+)\//.exec(url)![1]);
            return page(id, byId.get(id)!);
          },
        ],
      ]);
      const ctx = {
        ...makeCtx(fake, {
          imdbId: 'tt0944947',
          type: 'series',
          languages: ['de-DE'],
          ids: { allocineSeries: '77', originalLanguage: 'en' },
        }),
        fillMissingSeasons: true,
      };
      const out = await createWebediaProvider().fetch(ctx);
      const pages = fake.calls.map((u) => Number(/videos\/(\d+)\//.exec(u)?.[1])).filter(Boolean);
      expect(pages.sort((a, b) => a - b)).toEqual([23, 24, 25, 26, 27, 28, 29, 30]);
      expect(
        out
          .map((c) => [parseSeason(c.title ?? '')?.season, c.audio[0]!.lang] as const)
          .sort((a, b) => a[0]! - b[0]!),
      ).toEqual([
        [1, 'en'],
        [2, 'en'],
        [3, 'en'],
        [4, 'en'],
        [5, 'en'],
        [6, 'de'],
        [7, 'de'],
        [8, 'de'],
      ]);
      expect(createWebediaProvider().cacheVersion?.('series', true)).not.toBe(
        createWebediaProvider().cacheVersion?.('series', false),
      );
    });
  });

  describe('season fill through the index (Apple German, Filmstarts only in the original language)', () => {
    let world: World | undefined;
    afterEach(async () => {
      await world?.app.close();
      world = undefined;
    });
    const run = async (change: Partial<Settings>) => {
      // The original language comes from TMDB (the id map has none): Severance is English.
      world = await buildWorld(
        worldRoutes([
          [
            /themoviedb\.org\/3\/tv\/95396/,
            { id: 95396, name: 'Severance', original_language: 'en', first_air_date: '2022-02-18' },
          ],
        ]),
        { TMDB_API_KEY: 'k'.repeat(32) },
        {},
        { settle: false },
      );
      const w = world;
      const profile = w.services.profiles.get(w.profileId)!;
      w.services.profiles.update(w.profileId, { ...profile.settings, ...change });
      await w.services.ids('tt11280740', 'series');
      const url = `${w.base}/meta/series/tt11280740.json`;
      await w.app.inject(url);
      await w.services.index!.deliver();
      await w.services.scheduler.drain();
      await w.services.index!.deliver();
      return (await w.app.inject(url)).json() as MetaAnswer;
    };

    it('on: the original-language Filmstarts trailer is added, named with its language; off: the German Apple trailer only', async () => {
      const on = await run({ fillMissingSeasons: true, fallbackEnabled: false });
      const onNames = on.meta.trailerStreams.map((t) => t.title);
      expect(onNames.some((n) => n.endsWith('· DE · Apple TV'))).toBe(true);
      expect(onNames.some((n) => / · EN · Filmstarts$/.test(n))).toBe(true);
      await world?.app.close();
      const off = await run({ fillMissingSeasons: false, fallbackEnabled: false });
      const offNames = off.meta.trailerStreams.map((t) => t.title);
      expect(offNames.some((n) => n.endsWith('· DE · Apple TV'))).toBe(true);
      expect(offNames.some((n) => n.includes('Filmstarts'))).toBe(false);
    });
  });

  describe('season fill regressions: episode references, season dedupe, empty season pages', () => {
    it('an episode reference is not the number of the trailer', () => {
      expect(parseLabel('Game Of Thrones - staffel 1 - folge 10 Trailer OV')).toEqual({
        kind: 'trailer',
        season: 1,
        episode: true,
      });
      expect(parseLabel('Game Of Thrones - staffel 5 - folge 10 Trailer (2) OV')).toEqual({
        kind: 'trailer',
        season: 5,
        number: 2,
        episode: true,
      });
      expect(parseLabel('Season 2 Episode 4 Teaser')).toEqual({ kind: 'teaser', season: 2, episode: true });
      expect(parseLabel('Saison 3 Bande-annonce 2')).toEqual({ kind: 'trailer', season: 3, number: 2 });
    });

    it('trailers of different seasons of about the same length are not duplicates; the same season still dedupes by length, and the same file never counts twice', () => {
      const cs = [
        ov('Game of Thrones - Staffel 1 Trailer OV', { durationSec: 41 }),
        ov('Game of Thrones - Staffel 3 Trailer OV', { durationSec: 40 }),
        ov('Game of Thrones - Staffel 4 Trailer OV', { durationSec: 35 }),
        ov('Game of Thrones - Staffel 5 Trailer OV', { durationSec: 35 }),
      ];
      expect(seasonsOf(run({ fallbackEnabled: true }, cs))).toEqual([1, 3, 4, 5]);
      const same = ov('Staffel 1 Trailer OV', { durationSec: 41 });
      const dup = [
        same,
        ov('Staffel 1 Trailer (2) OV', { durationSec: 41 }),
        ov('Staffel 2 Trailer OV', { url: same.url }),
      ];
      expect(run({ fallbackEnabled: true, maxTrailersSeries: 10 }, dup).selected).toHaveLength(1);
    });

    it('a season whose chosen page has no video takes its next page even after nine pages', async () => {
      const entries: [number, string][] = [
        ...[8, 7, 6, 5, 4, 3, 2, 1].map((n): [number, string] => [
          10 + n,
          `Game of Thrones - Staffel ${n} Trailer DF`,
        ]),
        [9, 'Game of Thrones - Trailer DF'],
        [30, 'Game of Thrones - Staffel 8 Teaser DF'],
      ];
      const names = new Map(entries);
      const listing = entries
        .map(([id, name]) => `<a class="meta-title-link" href="/serien/77/videos/${id}/">${name}</a>`)
        .join('\n');
      const page = (id: number, name: string) =>
        `<script type="application/ld+json">${JSON.stringify({ '@type': 'VideoObject', name, contentUrl: `https://de.vid.web.acsta.net/x/${id}_hd_013.mp4`, duration: 'PT1M' })}</script>`;
      const fake = fakeFetch([
        [/serien\/77\/videos\/$/, () => `<html>${listing}</html>`],
        [
          /serien\/77\/videos\/(\d+)\//,
          (url) => {
            const id = Number(/videos\/(\d+)\//.exec(url)![1]);
            return id === 18 ? '<html></html>' : page(id, names.get(id)!);
          },
        ],
      ]);
      const out = await createWebediaProvider().fetch(
        makeCtx(fake, {
          imdbId: 'tt0944947',
          type: 'series',
          ids: { allocineSeries: '77', originalLanguage: 'en' },
        }),
      );
      const pages = fake.calls.map((u) => Number(/videos\/(\d+)\//.exec(u)?.[1])).filter(Boolean);
      expect(pages).toHaveLength(10);
      expect(pages).toContain(30);
      expect(out.map((c) => parseSeason(c.title ?? '')?.season ?? 0).sort((a, b) => a - b)).toEqual([
        0, 1, 2, 3, 4, 5, 6, 7, 8,
      ]);
    });
  });
});

describe('series re-index', () => {
  describe('re-index of series with a Webedia answer', () => {
    it('marks their answers stale and queues them at priority 1 (Webedia runs for them), once', () => {
      const db = openDb(':memory:');
      migrate(db);
      const outcome = JSON.stringify({ status: 'ok', candidates: [] });
      const cand = db.prepare(
        'INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES (?, ?, ?, ?, ?, ?)',
      );
      cand.run('tt1', 'series', 'webedia', 'de-DE', outcome, 1);
      cand.run('tt2', 'series', 'mubi', 'de-DE', outcome, 1);
      cand.run('tt3', 'movie', 'webedia', 'de-DE', outcome, 1);
      const answer = db.prepare(
        'INSERT INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, reason, trailers, built_at, fresh_until, provisional) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)',
      );
      for (const [id, type] of [
        ['tt1', 'series'],
        ['tt2', 'series'],
        ['tt3', 'movie'],
      ] as const)
        answer.run('p1', id, type, 'x', '{}', 'preferred', '', 1, 1, 9_999_999_999_999);
      const kv = new Map<string, unknown>();
      const added: string[] = [];
      const deps = {
        db,
        store: {
          get: (key: string) => kv.get(key),
          set: (key: string, value: number) => void kv.set(key, value),
        },
        profiles: { list: () => [{ id: 'p1' }] },
        scheduler: {
          enqueue: (p: string, i: string, t: string, priority: number) =>
            void added.push(`${p}:${i}:${t}:${priority}`),
        },
      };
      expect(reindexSeries(deps)).toBe(1);
      expect(added).toEqual(['p1:tt1:series:1']);
      const fresh = (id: string) =>
        (db.prepare('SELECT fresh_until AS f FROM idx_answers WHERE imdb_id = ?').get(id) as { f: number }).f;
      expect(fresh('tt1')).toBe(0);
      expect(fresh('tt2')).toBeGreaterThan(0);
      expect(fresh('tt3')).toBeGreaterThan(0);
      expect(reindexSeries(deps)).toBe(0);
      expect(added).toHaveLength(1);
      db.close();
    });

    it('moves the series of the retired Filmstarts lane that have a Webedia answer to priority 1, once', () => {
      const db = openDb(':memory:');
      const lane = db.prepare(
        'INSERT INTO fs_queue (profile_id, imdb_id, type, added_at) VALUES (?, ?, ?, 1)',
      );
      for (const [id, type] of [
        ['tt1', 'series'], // has a Webedia answer: the redo is for it
        ['tt2', 'series'], // never had one: left alone
        ['tt3', 'movie'], // a movie: left alone
      ] as const)
        lane.run('p1', id, type);
      const candidate = db.prepare(
        "INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES (?, ?, 'webedia', 'de-DE', '{}', 1)",
      );
      candidate.run('tt1', 'series');
      candidate.run('tt3', 'movie');
      const kv = new Map<string, unknown>();
      const added: string[] = [];
      const deps = {
        db,
        store: { get: (k: string) => kv.get(k), set: (k: string, v: number) => void kv.set(k, v) },
        profiles: { list: () => [{ id: 'p1' }] },
        scheduler: {
          enqueue: (p: string, i: string, t: string, priority: number) =>
            void added.push(`${p}:${i}:${t}:${priority}`),
        },
      };
      expect(moveLaneSeries(deps)).toBe(1);
      expect(added).toEqual(['p1:tt1:series:1']);
      expect(moveLaneSeries(deps)).toBe(0);
      db.close();
    });
  });
});
