import { describe, expect, it } from 'vitest';
import { baseLanguage, matchLanguage, matchRank, parseTag, pickTag } from '../src/selection/language.js';
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import { createCachedLookup, createStore } from '../src/cache/store.js';
import { openDb } from '../src/db/index.js';
import { lookupCinemeta } from '../src/ids/cinemeta.js';
import { countryLanguage } from '../src/ids/country-language.js';
import { createIdMap, ID_COLUMNS, parseIdMap } from '../src/ids/idmap.js';
import { createOverrides } from '../src/ids/overrides.js';
import { createIdResolver } from '../src/ids/resolve-ids.js';
import { type TmdbIds, type TmdbInfo } from '../src/ids/tmdb.js';
import { createHttp } from '../src/net/http.js';
import { fakeFetch } from './helpers/fake-fetch.js';
import { buildWorld, seedIdMap, worldRoutes, WORLD_IDMAP } from './helpers/world.js';

describe('matchLanguage levels', () => {
  it('ranks exact above region-less above another region of the same dialect, case-insensitively', () => {
    expect(matchLanguage('de-DE', 'de-de')).toBe('exact');
    expect(matchLanguage('de', 'DE')).toBe('exact');
    // a regionless tag stands for its language's primary region: de is de-DE, so these are two spellings of one dialect
    expect(matchLanguage('de-DE', 'de')).toBe('exact');
    expect(matchLanguage('de', 'de-DE')).toBe('exact');
    expect(matchLanguage('de', 'de-AT')).toBe('base');
    expect(matchLanguage('de-AT', 'de')).toBe('base');
    expect(matchLanguage('de-DE', 'de-AT')).toBe('region');
    expect(matchLanguage('en-GB', 'en')).toBe('base');
    expect(matchLanguage('es-ES', 'es')).toBe('exact');
    expect(matchLanguage('fr-FR', 'fr')).toBe('exact');
    expect(matchLanguage('es', 'es-MX')).toBe('base');
    expect(matchLanguage('es', 'es-ES')).toBe('exact');
    expect(matchRank('exact')).toBeLessThan(matchRank('base'));
    expect(matchRank('base')).toBeLessThan(matchRank('region'));
    expect(matchRank(null)).toBe(Infinity);
  });

  it('matches regions within one dialect weakly', () => {
    expect(matchLanguage('es-MX', 'es-AR')).toBe('region');
    expect(matchLanguage('es-419', 'es-MX')).toBe('region');
    expect(matchLanguage('fr-FR', 'fr-BE')).toBe('region');
    expect(matchLanguage('pt-PT', 'pt-AO')).toBe('region');
  });

  it('never equates distinct dialects or explicit different regions', () => {
    expect(matchLanguage('pt-PT', 'pt-BR')).toBeNull();
    expect(matchLanguage('es-ES', 'es-MX')).toBeNull();
    expect(matchLanguage('es-ES', 'es-419')).toBeNull();
    expect(matchLanguage('es-MX', 'es-ES')).toBeNull();
    expect(matchLanguage('es-419', 'es-ES')).toBeNull();
    expect(matchLanguage('fr-FR', 'fr-CA')).toBeNull();
    expect(matchLanguage('fr-CA', 'fr-FR')).toBeNull();
    expect(matchLanguage('fr-CA', 'fr-BE')).toBeNull();
    expect(matchLanguage('zh-CN', 'zh-TW')).toBeNull();
    expect(matchLanguage('zh-Hans-CN', 'zh-Hans-SG')).toBeNull();
  });

  it('a regionless tag that stands for another dialect only matches loosely, below a same-dialect region', () => {
    // es-MX: an es-419 or es-AR track is a region match; bare `es` is Castilian
    expect(matchLanguage('es-MX', 'es-419')).toBe('region');
    expect(matchLanguage('es-MX', 'es')).toBe('loose');
    expect(matchRank(matchLanguage('es-MX', 'es-419'))).toBeLessThan(matchRank(matchLanguage('es-MX', 'es')));
    expect(matchLanguage('fr-CA', 'fr')).toBe('loose');
    expect(matchLanguage('pt-BR', 'pt')).toBe('loose');
  });

  it('Chinese: the script follows the region, so zh-Hant no longer matches zh-CN', () => {
    expect(matchLanguage('zh-Hans', 'zh-Hant')).toBeNull();
    expect(matchLanguage('zh-Hant', 'zh-CN')).toBeNull();
    expect(matchLanguage('zh-Hans', 'zh-TW')).toBeNull();
    expect(matchLanguage('zh-Hant', 'zh-TW')).toBe('base');
    expect(matchLanguage('zh-Hant', 'zh-HK')).toBe('base');
    expect(matchLanguage('zh-Hans', 'zh-CN')).toBe('base');
    expect(matchLanguage('zh-Hans-CN', 'zh-CN')).toBe('base');
    expect(matchLanguage('zh-TW', 'zh-TW')).toBe('exact');
    expect(matchLanguage('zh', 'zh-Hant')).toBe('base');
  });
});

describe('tag parsing', () => {
  it('rejects other languages and garbage, and extracts the base language', () => {
    expect(matchLanguage('de-DE', 'en')).toBeNull();
    expect(matchLanguage('de-DE', '')).toBeNull();
    expect(matchLanguage('de-DE', undefined)).toBeNull();
    expect(parseTag('not a tag')).toBeNull();
    expect(baseLanguage('pt_BR')).toBe('pt');
    expect(baseLanguage(null)).toBe('');
  });

  it('maps ISO 639-2/B and 639-2/T codes to 639-1', () => {
    expect(matchLanguage('de-DE', 'deu')).toBe('exact');
    expect(matchLanguage('de', 'ger')).toBe('exact');
    expect(matchLanguage('fr', 'fre')).toBe('exact');
    expect(matchLanguage('fr', 'fra')).toBe('exact');
    expect(baseLanguage('eng')).toBe('en');
    expect(baseLanguage('zho')).toBe('zh');
  });

  it('does not equate an extlang with its macrolanguage', () => {
    expect(matchLanguage('zh', 'zh-yue')).toBeNull();
    expect(matchLanguage('zh-yue', 'zh')).toBeNull();
    expect(matchLanguage('zh-yue', 'yue')).toBe('exact');
    expect(matchLanguage('zh', 'zh-cmn')).toBe('exact');
    expect(parseTag('zh-yue-HK')).toEqual({ language: 'yue', region: 'HK' });
  });

  it('picks one deterministic tag', () => {
    expect(pickTag('fr', ['fr-CA', 'fr-FR'])).toBe('fr-FR');
    expect(pickTag('fr', ['fr-CA', 'fr-FR', 'fr'])).toBe('fr');
    expect(pickTag('es', ['es-MX', 'es-AR'])).toBe('es-AR');
    expect(pickTag('de', ['en'])).toBeNull();
  });
});

describe('original language', () => {
  const URL_GZ = 'https://github.com/mclgoerg/trailerdock-data/releases/latest/download/idmap.tsv.gz';
  type Cols = Partial<Record<(typeof ID_COLUMNS)[number], string>>;

  /** A release as the data repo publishes it; `without` leaves a column out of the header (an older release). */
  function release(rows: { imdb: string; type: string; cols: Cols }[], without: string[] = []) {
    const columns = ID_COLUMNS.filter((c) => !without.includes(c));
    const text =
      [
        ['imdb', 'type', ...columns].join('\t'),
        ...rows.map((r) => [r.imdb, r.type, ...columns.map((c) => r.cols[c] ?? '')].join('\t')),
      ].join('\n') + '\n';
    const gz = gzipSync(Buffer.from(text));
    const parsed = parseIdMap(text).rows;
    return {
      gz,
      manifest: {
        schema: 1,
        rows: parsed.length,
        column_counts: Object.fromEntries(columns.map((c) => [c, parsed.filter((r) => r[c]).length])),
        sha256: createHash('sha256').update(gz).digest('hex'),
      },
    };
  }

  const TITLES = Array.from({ length: 10 }, (_, i) => ({
    imdb: `tt${String(1000000 + i)}`,
    type: 'movie',
    cols: {
      filmweb: String(100 + i),
      tmdb_movie: String(200 + i),
      original_language: i < 8 ? 'pl' : '',
    } as Cols,
  }));

  function mapSetup(initial = release(TITLES)) {
    const db = openDb(':memory:');
    const state = { current: initial };
    const fake = fakeFetch([
      [/manifest\.json/, () => state.current.manifest],
      [/idmap\.tsv\.gz/, () => new Response(state.current.gz)],
    ]);
    return { db, state, map: createIdMap(db, createStore(db), createHttp(fake.fetch), { url: URL_GZ }) };
  }

  describe('id map: original_language column', () => {
    it('parses the column, takes the first valid code of a cell and drops anything else', () => {
      const text = [
        'imdb\ttype\toriginal_language',
        'tt0000001\tmovie\tpl',
        'tt0000002\tmovie\txx1,fr',
        'tt0000003\tmovie\tPOL',
        'tt0000004\tmovie\t',
      ].join('\n');
      expect(parseIdMap(text).rows.map((r) => r.original_language)).toEqual([
        'pl',
        'fr',
        undefined,
        undefined,
      ]);
      expect(
        parseIdMap('imdb\ttype\toriginal_language\ntt0000001\tmovie\tfr,pl,x').rows[0]!.original_language,
      ).toBe('fr,pl');
    });

    it('loads it into the table and exposes it as originalLanguage (new full table, old shape replaced)', async () => {
      const { db, map } = mapSetup();
      // The migrated table has no such column; the swap replaces it with a fully built one.
      expect(
        (db.prepare('PRAGMA table_info(idmap)').all() as { name: string }[]).map((c) => c.name),
      ).not.toContain('original_language');
      await map.refresh();
      expect(
        (db.prepare('PRAGMA table_info(idmap)').all() as { name: string }[]).map((c) => c.name),
      ).toContain('original_language');
      expect(map.lookup('tt1000000', 'movie')).toMatchObject({ filmweb: '100', originalLanguages: ['pl'] });
      expect(map.lookup('tt1000009', 'movie')?.originalLanguages).toBeUndefined();
      expect(map.counts().original_language).toBe(8);
    });

    it('accepts a release without the column (no 80 % floor for an absent optional column) and the first one with it', async () => {
      const { map, state } = mapSetup();
      await map.refresh();
      state.current = release(TITLES, ['original_language']);
      expect(await map.refresh()).toMatchObject({ changed: true });
      expect(map.lookup('tt1000000', 'movie')).toMatchObject({ filmweb: '100' });
      expect(map.lookup('tt1000000', 'movie')?.originalLanguages).toBeUndefined();
      state.current = release(TITLES);
      await map.refresh();
      expect(map.lookup('tt1000001', 'movie')?.originalLanguages).toEqual(['pl']);
    });

    it('still applies the floor when the column is present but shrank', async () => {
      const { map, state } = mapSetup();
      await map.refresh();
      state.current = release(
        TITLES.map((t, i) => ({ ...t, cols: { ...t.cols, original_language: i < 2 ? 'pl' : '' } })),
      );
      await expect(map.refresh()).rejects.toThrow(/original_language dropped/);
    });
  });

  describe('country to language', () => {
    it('maps the first country of a list to its main language and knows nothing about unclear cases', () => {
      expect(countryLanguage('Poland')).toBe('pl');
      expect(countryLanguage('Poland, United Kingdom, France')).toBe('pl');
      expect(countryLanguage(' france ')).toBe('fr');
      expect(countryLanguage('Brazil')).toBe('pt');
      expect(countryLanguage('South Korea')).toBe('ko');
      expect(countryLanguage('United States, Poland')).toBe('en');
      expect(countryLanguage('Canada')).toBeUndefined();
      expect(countryLanguage('Switzerland')).toBeUndefined();
      expect(countryLanguage('')).toBeUndefined();
      expect(countryLanguage(undefined)).toBeUndefined();
    });

    it('Cinemeta keeps the first country only, and none when it gives none', async () => {
      const fake = fakeFetch([
        [/cinemeta/, { meta: { name: 'Cold War', year: '2018', country: 'Poland, United Kingdom, France' } }],
      ]);
      expect(await lookupCinemeta(createHttp(fake.fetch), 'tt6543652', 'movie')).toMatchObject({
        country: 'Poland',
      });
      const none = fakeFetch([[/cinemeta/, { meta: { name: 'X', year: '2018' } }]]);
      expect(await lookupCinemeta(createHttp(none.fetch), 'tt1', 'movie')).not.toHaveProperty('country');
    });
  });

  describe('original language sources in the id resolver', () => {
    function resolver({
      cinemeta = { name: 'Kler', year: '2018', country: 'Poland' } as Record<string, string> | null,
      mapped = {} as Cols,
      tmdbLanguage = undefined as string | undefined,
    } = {}) {
      const db = openDb(':memory:');
      const store = createStore(db);
      seedIdMap(db, [{ imdb: 'tt7983142', type: 'movie', filmweb: '1', ...mapped }]);
      const tmdb = {
        enabled: true,
        lookup: async (): Promise<TmdbInfo> => ({ tmdbId: '1', titles: {}, originalLanguage: tmdbLanguage }),
      } as unknown as TmdbIds;
      const fake = fakeFetch([[/cinemeta/, cinemeta ? { meta: cinemeta } : null]]);
      const http = createHttp(fake.fetch);
      return createIdResolver({
        http,
        cached: createCachedLookup(store),
        overrides: createOverrides(db),
        store,
        idMap: createIdMap(db, store, http),
        ...(tmdbLanguage ? { tmdb } : {}),
      });
    }

    it('the id map (Wikidata P364) wins over TMDB, over Cinemeta, and works without a TMDB key; the conflict is kept for the decision log', async () => {
      // Minotaur tt37118301: TMDB says fr, Wikidata says ru, the audio is Russian
      const { ids } = await resolver({ mapped: { original_language: 'ru' }, tmdbLanguage: 'fr' })(
        'tt7983142',
        'movie',
      );
      expect(ids).toMatchObject({
        originalLanguage: 'ru',
        originalLanguageSource: 'idmap',
        originalLanguageConflict: { tmdb: 'fr', idmap: 'ru' },
      });
      const noKey = await resolver({ mapped: { original_language: 'de' } })('tt7983142', 'movie');
      expect(noKey.ids).toMatchObject({ originalLanguage: 'de', originalLanguageSource: 'idmap' });
    });

    it('TMDB fills in where the map has no language; agreeing sources or a bilingual map entry listing it are no conflict', async () => {
      const alone = await resolver({ tmdbLanguage: 'es' })('tt7983142', 'movie');
      expect(alone.ids).toMatchObject({ originalLanguage: 'es', originalLanguageSource: 'tmdb' });
      const agree = await resolver({ mapped: { original_language: 'es' }, tmdbLanguage: 'es' })(
        'tt7983142',
        'movie',
      );
      expect(agree.ids.originalLanguage).toBe('es');
      expect(agree.ids).not.toHaveProperty('originalLanguageConflict');
      const bilingual = await resolver({ mapped: { original_language: 'fr,pl' }, tmdbLanguage: 'fr' })(
        'tt7983142',
        'movie',
      );
      expect(bilingual.ids).toMatchObject({ originalLanguage: 'fr' });
      expect(bilingual.ids).not.toHaveProperty('originalLanguageConflict');
    });

    it('a bilingual work in the map takes the language of the production country, else the first', async () => {
      const both = { original_language: 'fr,pl' };
      expect((await resolver({ mapped: both })('tt7983142', 'movie')).ids.originalLanguage).toBe('pl');
      const other = { name: 'X', year: '2018', country: 'Canada' };
      expect((await resolver({ mapped: both, cinemeta: other })('tt7983142', 'movie')).ids).toMatchObject({
        originalLanguage: 'fr',
        originalLanguageSource: 'idmap',
      });
    });

    it('the Cinemeta country is the last fallback and is marked as a guess', async () => {
      const { ids } = await resolver()('tt7983142', 'movie');
      expect(ids).toMatchObject({ originalLanguage: 'pl', originalLanguageSource: 'cinemeta-country' });
    });

    it('stays unset when nothing is known (unclear country, no map value)', async () => {
      const { ids } = await resolver({ cinemeta: { name: 'Kler', year: '2018', country: 'Canada' } })(
        'tt7983142',
        'movie',
      );
      expect(ids.originalLanguage).toBeUndefined();
      expect(ids).not.toHaveProperty('originalLanguageSource');
    });
  });
});

describe('original language: id map over TMDB', () => {
  it('the id map (Wikidata ru) beats TMDB (fr) and is used and logged on the runs that read the language', async () => {
    const world = await buildWorld(
      worldRoutes([
        [
          /api\.themoviedb\.org\/3\/movie\/911430/,
          { title: 'F1', original_language: 'fr', release_date: '2025-06-25' },
        ],
      ]),
      { TMDB_API_KEY: 'k'.repeat(32) },
    );
    seedIdMap(
      world.services.db,
      WORLD_IDMAP.map((r) => (r.imdb === 'tt16311594' ? { ...r, original_language: 'ru' } : r)),
    );
    const ids = await world.services.ids('tt16311594', 'movie');
    expect(ids.ids).toMatchObject({
      originalLanguage: 'ru',
      originalLanguageSource: 'idmap',
      originalLanguageConflict: { tmdb: 'fr', idmap: 'ru' },
    });
    await world.app.inject(`${world.base}/meta/movie/tt16311594.json`);
    const record = world.services.history.get(world.services.history.list().items[0]!.id)!;
    expect(record.log).toContain(
      'warning: original language: TMDB says fr, the id map (Wikidata) says ru; using ru',
    );
  });
});

describe('regionless tags and scripts (review fixes)', () => {
  it('a regionless wish and its primary region are the same dialect, in both directions', () => {
    for (const [a, b] of [
      ['fr', 'fr-FR'],
      ['es', 'es-ES'],
      ['de', 'de-DE'],
      ['en', 'en-US'],
      ['it', 'it-IT'],
      ['cs', 'cs-CZ'],
    ] as const) {
      expect(matchLanguage(a, b), `${a} vs ${b}`).toBe('exact');
      expect(matchLanguage(b, a), `${b} vs ${a}`).toBe('exact');
    }
    // another region of the language is not the primary one
    expect(matchLanguage('fr', 'fr-CA')).toBe('base');
    expect(matchLanguage('es', 'es-419')).toBe('base');
    expect(matchLanguage('en', 'en-GB')).toBe('base');
    expect(matchLanguage('pt', 'pt-BR')).toBe('base');
    expect(matchLanguage('pt', 'pt-PT')).toBe('exact');
  });

  it('a track that names a script is compared by script, never as a regionless tag of another dialect', () => {
    expect(matchLanguage('zh-TW', 'zh-Hant')).toBe('base');
    expect(matchLanguage('zh-TW', 'cmn-Hant')).toBe('base');
    expect(matchLanguage('zh-HK', 'cmn-Hant')).toBe('base');
    expect(matchLanguage('zh-CN', 'zh-Hans')).toBe('base');
    expect(matchLanguage('zh-TW', 'zh-Hans')).toBeNull();
    // a truly regionless Chinese track is Mainland's: still a loose match for Taiwan
    expect(matchLanguage('zh-TW', 'zh')).toBe('loose');
  });

  it('pickTag prefers the tag that was asked for when a regionless spelling is equally good', () => {
    expect(pickTag('pt-PT', ['pt', 'pt-PT', 'pt-BR'])).toBe('pt-PT');
    expect(pickTag('pt-BR', ['pt', 'pt-PT', 'pt-BR'])).toBe('pt-BR');
    expect(pickTag('de-DE', ['de', 'de-DE'])).toBe('de-DE');
    expect(pickTag('fr', ['fr-FR', 'fr'])).toBe('fr');
  });
});
