import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCachedLookup, createStore } from '../src/cache/store.js';
import { openDb } from '../src/db/index.js';
import { createIdMap, ID_COLUMNS, parseIdMap } from '../src/ids/idmap.js';
import { createHttp } from '../src/net/http.js';
import { fakeFetch, fixture } from './helpers/fake-fetch.js';
import { lookupCinemeta } from '../src/ids/cinemeta.js';
import { matchAutocomplete } from '../src/ids/filmstarts.js';
import { appleFromNodes, createJustWatch, JustWatchPausedError } from '../src/ids/justwatch.js';
import { createOverrides } from '../src/ids/overrides.js';
import { createIdResolver } from '../src/ids/resolve-ids.js';
import { buildWorld, seedIdMap, type World, WORLD_IDMAP, worldRoutes } from './helpers/world.js';

describe('id map', () => {
  const HEADER = ['imdb', 'type', ...ID_COLUMNS].join('\t');
  const row = (imdb: string, type: string, ids: Partial<Record<(typeof ID_COLUMNS)[number], string>> = {}) =>
    [imdb, type, ...ID_COLUMNS.map((c) => ids[c] ?? '')].join('\t');

  const ROWS = [
    row('tt0000001', 'movie', { allocine: '172175', tmdb_movie: '16612', tvdb: '37246' }),
    row('tt11280740', 'series', {
      apple_show: 'umc.cmc.1srk2goyh2q2zdxcx605w8vtx',
      allocine_series: '26062',
      tmdb_tv: '95396',
      tvdb: '371980',
    }),
    row('tt15398776', 'movie', {
      apple_movie: 'umc.cmc.5gylew9icuhfiifdv3oxwxen8',
      allocine: '296168',
      mubi: '317388',
      tmdb_movie: '872585',
    }),
  ];

  /** A release as the data repo publishes it: the gzipped TSV and a manifest with counts and checksum. */
  function release(rows: string[] = ROWS, manifest: Record<string, unknown> = {}) {
    const gz = gzipSync(Buffer.from([HEADER, ...rows].join('\n') + '\n'));
    const parsed = parseIdMap([HEADER, ...rows].join('\n')).rows;
    const column_counts = Object.fromEntries(ID_COLUMNS.map((c) => [c, parsed.filter((r) => r[c]).length]));
    return {
      gz,
      manifest: {
        schema: 1,
        built_at: '2026-12-21T13:48:04.111Z',
        rows: parsed.length,
        column_counts,
        sha256: createHash('sha256').update(gz).digest('hex'),
        bytes: gz.length,
        ...manifest,
      },
    };
  }

  const URL_GZ = 'https://github.com/mclgoerg/trailerdock-data/releases/latest/download/idmap.tsv.gz';

  function setup(initial = release(), dbPath = ':memory:') {
    const db = openDb(dbPath);
    const store = createStore(db);
    const state = { current: initial };
    const fake = fakeFetch([
      [/manifest\.json/, () => state.current.manifest],
      // GitHub answers the release URL with a redirect to its asset host.
      [
        /releases\/latest\/download\/idmap\.tsv\.gz/,
        () =>
          new Response(null, {
            status: 302,
            headers: { location: 'https://release-assets.githubusercontent.com/x/idmap.tsv.gz' },
          }),
      ],
      [/release-assets\.githubusercontent\.com/, () => new Response(state.current.gz)],
    ]);
    const map = createIdMap(db, store, createHttp(fake.fetch), { url: URL_GZ });
    return { db, store, state, fake, map };
  }

  describe('parseIdMap', () => {
    it('finds columns by name in any order, takes the first valid id of a multi-valued cell and skips bad rows', () => {
      const text = [
        HEADER,
        row('tt0000002', 'movie', { allocine: 'abc,147163', mubi: '1,2' }),
        row('bogus', 'movie', { allocine: '1' }),
        row('tt0000003', 'movie', { apple_movie: 'not-an-apple-id' }),
      ].join('\n');
      const { rows } = parseIdMap(text);
      expect(rows.map((r) => r.imdb)).toEqual(['tt0000002', 'tt0000003']);
      expect(rows[0]).toMatchObject({ allocine: '147163', mubi: '1' });
      expect(rows[1]!.apple_movie).toBeUndefined();
      // a newer map with extra columns and a different column order
      const newer = ['type\timdb\tfuture_column\tmubi', 'movie\ttt0000004\tx\t77'].join('\n');
      expect(parseIdMap(newer).rows).toEqual([{ imdb: 'tt0000004', type: 'movie', mubi: '77' }]);
    });
  });

  describe('id map download', () => {
    const dirs: string[] = [];
    afterEach(() => {
      for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    });

    it('downloads the manifest and the file (through GitHub’s redirect), verifies them, answers by type and skips an unchanged checksum', async () => {
      const { map, fake } = setup();
      expect(map.size()).toBe(0);
      expect(await map.refresh()).toEqual({ rows: 3, changed: true });
      expect(map.size()).toBe(3);
      expect(map.lookup('tt15398776', 'movie')).toMatchObject({
        apple: { id: 'umc.cmc.5gylew9icuhfiifdv3oxwxen8', kind: 'movie', source: 'idmap' },
        allocine: '296168',
        mubi: '317388',
        tmdb: '872585',
      });
      expect(map.lookup('tt11280740', 'series')).toMatchObject({
        apple: { id: 'umc.cmc.1srk2goyh2q2zdxcx605w8vtx', kind: 'show' },
        allocineSeries: '26062',
        tmdb: '95396',
        tvdb: '371980',
      });
      expect(map.lookup('tt11280740', 'series')!.allocine).toBeUndefined();
      expect(map.lookup('tt9999999', 'movie')).toBeUndefined();
      expect(map.meta()).toMatchObject({ source: 'download', rows: 3, builtAt: '2026-12-21T13:48:04.111Z' });
      expect(fake.calls.every((u) => !/wikidata|qlever|query-next/.test(u))).toBe(true);
      // an unchanged checksum downloads nothing but the manifest
      const before = fake.calls.length;
      expect(await map.refresh()).toEqual({ rows: 3, changed: false });
      expect(fake.calls.slice(before)).toHaveLength(1);
      expect(fake.calls.at(-1)).toContain('manifest.json');
    });

    it('a new build replaces the map: rows removed upstream disappear', async () => {
      const { map, state } = setup();
      await map.refresh();
      state.current = release([
        ROWS[1]!,
        ROWS[2]!,
        row('tt0000009', 'movie', { allocine: '909', tmdb_movie: '9', tvdb: '90' }),
      ]);
      expect(await map.refresh()).toEqual({ rows: 3, changed: true });
      expect(map.lookup('tt0000001', 'movie')).toBeUndefined();
      expect(map.lookup('tt0000009', 'movie')?.allocine).toBe('909');
    });

    it('refuses a file whose checksum differs from the manifest, and a failing download, and keeps the last map', async () => {
      const { map, state, store, db } = setup();
      await map.refresh();
      const next = release([ROWS[2]!]);
      state.current = { gz: release([ROWS[0]!]).gz, manifest: next.manifest };
      await expect(map.refresh()).rejects.toThrow(/sha256/);
      expect(map.size()).toBe(3);
      expect(map.lookup('tt0000001', 'movie')?.allocine).toBe('172175');
      // a failing download on another instance keeps the old map too
      const failing = fakeFetch([[/./, () => new Response('down', { status: 503 })]]);
      const broken = createIdMap(db, store, createHttp(failing.fetch), { url: URL_GZ });
      await expect(broken.refresh()).rejects.toThrow(/HTTP 503/);
      expect(broken.lookup('tt15398776', 'movie')?.allocine).toBe('296168');
    });

    it('refuses a map whose counts disagree with the manifest (truncated or altered file) and an unsupported schema', async () => {
      const { map, state } = setup();
      const good = release();
      state.current = release(ROWS, {
        column_counts: { ...good.manifest.column_counts, allocine: 5000 },
      });
      await expect(map.refresh()).rejects.toThrow(/manifest says 5000/);
      expect(map.size()).toBe(0);
      state.current = release(ROWS, { schema: 2 });
      await expect(map.refresh()).rejects.toThrow(/schema/);
      expect(map.size()).toBe(0);
    });

    it('a refused map counts as a check: it is not downloaded again before the next daily slot', async () => {
      let t = Date.parse('2026-12-21T10:00:00Z');
      const many = Array.from({ length: 10 }, (_, i) =>
        row(`tt${String(1000000 + i)}`, 'movie', { allocine: String(100 + i), mubi: String(200 + i) }),
      );
      const db = openDb(':memory:');
      const state = { current: release(many) };
      let downloads = 0;
      const fake = fakeFetch([
        [/manifest\.json/, () => state.current.manifest],
        [
          /idmap\.tsv\.gz/,
          () => {
            downloads += 1;
            return new Response(state.current.gz);
          },
        ],
      ]);
      const map = createIdMap(db, createStore(db), createHttp(fake.fetch), { url: URL_GZ, now: () => t });
      await map.refresh();
      t = Date.parse('2026-12-22T03:30:00Z');
      state.current = release(
        many.map((r, i) =>
          i < 5 ? r : row(`tt${String(1000000 + i)}`, 'movie', { allocine: String(100 + i) }),
        ),
      );
      expect(map.isDue()).toBe(true);
      await expect(map.refresh()).rejects.toThrow(/mubi dropped/);
      expect(downloads).toBe(2);
      expect(map.isDue()).toBe(false);
      expect(map.meta()?.refused?.reason).toMatch(/mubi dropped/);
      t = Date.parse('2026-12-22T09:30:00Z'); // the old six-hourly check would download the same file again here
      expect(map.isDue()).toBe(false);
      t = Date.parse('2026-12-23T03:30:00Z');
      expect(map.isDue()).toBe(true);
    });

    it('refuses a column that fell below 80 % of the loaded map and leaves no temporary table behind', async () => {
      const many = Array.from({ length: 10 }, (_, i) =>
        row(`tt${String(1000000 + i)}`, 'movie', { allocine: String(100 + i), mubi: String(200 + i) }),
      );
      const { map, state, db } = setup(release(many));
      await map.refresh();
      // mubi drops from 10 to 5 ids
      state.current = release(
        many.map((r, i) =>
          i < 5 ? r : row(`tt${String(1000000 + i)}`, 'movie', { allocine: String(100 + i) }),
        ),
      );
      await expect(map.refresh()).rejects.toThrow(/mubi dropped from 10 to 5/);
      expect(map.lookup('tt1000009', 'movie')?.mubi).toBe('209');
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'idmap%'").all() as {
        name: string;
      }[];
      expect(tables.map((t) => t.name)).toEqual(['idmap']);
      // a column that stays above the floor loads
      state.current = release(
        many.map((r, i) =>
          i < 9 ? r : row(`tt${String(1000000 + i)}`, 'movie', { allocine: String(100 + i) }),
        ),
      );
      expect((await map.refresh()).changed).toBe(true);
    });

    it('a reader on another connection sees the old map or the new one, never a half map, and notices a map loaded after it saw the empty table', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'td-idmap-'));
      dirs.push(dir);
      const path = join(dir, 't.sqlite');
      const { map, state } = setup(release(), path);
      await map.refresh();
      const reader = createIdMap(openDb(path), createStore(openDb(path)), createHttp(fakeFetch([]).fetch));
      expect(reader.lookup('tt15398776', 'movie')?.mubi).toBe('317388');
      state.current = release([ROWS[0]!, ROWS[1]!, ROWS[2]!, row('tt0000009', 'movie', { allocine: '909' })]);
      await map.refresh();
      expect(reader.lookup('tt15398776', 'movie')?.mubi).toBe('317388');
      expect(reader.lookup('tt0000009', 'movie')?.allocine).toBe('909');
      // a reader that saw the empty table notices when another connection loads the map
      const fresh = join(dir, 'empty.sqlite');
      const loader = setup(release(), fresh);
      const early = createIdMap(openDb(fresh), createStore(openDb(fresh)), createHttp(fakeFetch([]).fetch));
      expect(early.size()).toBe(0);
      await loader.map.refresh();
      expect(early.size()).toBe(3);
      expect(early.lookup('tt15398776', 'movie')?.mubi).toBe('317388');
    });

    it('isDue: empty at once; then once per UTC day after 03:30 and never in the warm-run window; overdue after three days', async () => {
      let t = Date.parse('2026-12-21T10:00:00Z');
      const db = openDb(':memory:');
      const fake = fakeFetch([
        [/manifest\.json/, () => release().manifest],
        [/idmap\.tsv\.gz/, () => new Response(release().gz)],
      ]);
      const map = createIdMap(db, createStore(db), createHttp(fake.fetch), { url: URL_GZ, now: () => t });
      expect(map.isDue()).toBe(true); // empty
      t = Date.parse('2026-12-21T21:00:00Z');
      expect(map.isDue()).toBe(true); // an empty map cannot wait, not even for the warm-run window
      await map.refresh();
      expect(map.isDue()).toBe(false);
      t = Date.parse('2026-12-22T03:00:00Z');
      expect(map.isDue()).toBe(false); // before today's slot
      t = Date.parse('2026-12-22T03:30:00Z');
      expect(map.isDue()).toBe(true);
      t = Date.parse('2026-12-22T21:00:00Z');
      expect(map.isDue()).toBe(false); // the window; and it was due earlier, so nothing is lost by waiting
      t = Date.parse('2026-12-22T22:20:00Z');
      expect(map.isDue()).toBe(true);
      expect(map.needsRefreshOverdue()).toBe(false);
      await map.refresh();
      expect(map.isDue()).toBe(false);
      t += 4 * 86400_000;
      expect(map.needsRefreshOverdue()).toBe(true);
    });

    it('loads the bundled snapshot only into an empty map; the first download then replaces it', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'td-bundle-'));
      dirs.push(dir);
      const bundled = release([ROWS[0]!]);
      writeFileSync(join(dir, 'idmap.tsv.gz'), bundled.gz);
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify(bundled.manifest));
      const db = openDb(':memory:');
      const store = createStore(db);
      const fake = fakeFetch([
        [/manifest\.json/, () => release().manifest],
        [/idmap\.tsv\.gz/, () => new Response(release().gz)],
      ]);
      // a fixed clock: isDue() is never true inside the warm-run window (20:30 to 22:15 UTC)
      const map = createIdMap(db, store, createHttp(fake.fetch), {
        url: URL_GZ,
        bundleDir: dir,
        now: () => Date.parse('2026-12-21T10:00:00Z'),
      });
      expect(await map.loadBundled()).toEqual({ rows: 1, changed: true });
      expect(map.meta()?.source).toBe('bundle');
      expect(map.lookup('tt0000001', 'movie')?.allocine).toBe('172175');
      expect(map.isDue()).toBe(true); // a snapshot is as old as the image: the first check follows at once
      expect(map.needsRefreshOverdue()).toBe(false); // ... but it is not an alert yet
      expect(await map.loadBundled()).toBeUndefined(); // not empty any more
      await map.refresh();
      expect(map.size()).toBe(3);
      expect(map.meta()?.source).toBe('download');
    });

    it('self-build runs the vendored script, loads its output and keeps it as the next build’s baseline', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'td-selfbuild-'));
      dirs.push(dir);
      const built = release();
      writeFileSync(join(dir, 'fixture.tsv.gz'), built.gz);
      writeFileSync(join(dir, 'fixture.manifest.json'), JSON.stringify(built.manifest));
      // A stand-in for scripts/build-idmap.mjs: copies the fixture to --out like the real one writes its files.
      const script = join(dir, 'build.mjs');
      writeFileSync(
        script,
        `import { copyFileSync } from 'node:fs';
  const out = process.argv[process.argv.indexOf('--out') + 1];
  copyFileSync(${JSON.stringify(join(dir, 'fixture.tsv.gz'))}, out + '/idmap.tsv.gz');
  copyFileSync(${JSON.stringify(join(dir, 'fixture.manifest.json'))}, out + '/manifest.json');
  `,
      );
      const db = openDb(':memory:');
      const fake = fakeFetch([]);
      const map = createIdMap(db, createStore(db), createHttp(fake.fetch), {
        selfBuild: { script, dir: join(dir, 'work') },
      });
      expect(await map.refresh()).toEqual({ rows: 3, changed: true });
      expect(map.meta()?.source).toBe('self-build');
      expect(map.lookup('tt15398776', 'movie')?.mubi).toBe('317388');
      expect(fake.calls).toEqual([]); // no download
    });
  });

  describe('one-time cleanup of the retired Wikidata cache', () => {
    it('drops ids:wd:*, wdbulk:* and the old ETags once at the first start, and keeps the id map meta', async () => {
      const { loadEnv } = await import('../src/config/env.js');
      const { createServices } = await import('../src/services.js');
      const db = openDb(':memory:');
      const store = createStore(db);
      const keep = { fresh: 86400, keep: 86400 };
      store.set('ids:wd:movie:tt1', { x: 1 }, keep);
      store.set('wdbulk:stats', { x: 1 }, keep);
      store.set('idmap:etag:movie', 'v1', keep);
      store.set('ids:cinemeta:movie:tt1', { title: 'T' }, keep);
      const env = loadEnv({ DATA_DIR: ':memory:', LOG_LEVEL: 'silent', UPSTREAM_RATE_LIMITS: 'false' });
      const services = createServices(env, { db, fetchImpl: fakeFetch([]).fetch });
      expect(store.get('ids:wd:movie:tt1')).toBeUndefined();
      expect(store.get('wdbulk:stats')).toBeUndefined();
      expect(store.get('idmap:etag:movie')).toBeUndefined();
      expect(store.get('ids:cinemeta:movie:tt1')).toBeDefined(); // other caches stay
      // later wdbulk-like keys written after the cleanup are not touched again
      store.set('wdbulk:late', 1, keep);
      createServices(env, { db, fetchImpl: fakeFetch([]).fetch });
      expect(store.get('wdbulk:late')).toBeDefined();
      services.metrics.stop?.();
    });
  });
});

describe('id sources and resolver', () => {
  let world: World | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    await world?.app.close();
    world = undefined;
  });

  describe('JustWatch Apple id', () => {
    const offer = (url: string, shortName = 'itu') => ({ package: { shortName }, standardWebURL: url });
    const apple = (slug: string, id: string, kind = 'movie') =>
      `https://tv.apple.com/de/${kind}/${slug}/umc.cmc.${id}?at=1000l3V2&itscg=30200`;

    it('accepts only an exact IMDb match with an Apple TV offer of the right kind', () => {
      const nodes = [
        { content: { externalIds: { imdbId: 'tt4633694' } }, offers: [offer(apple('other', 'aaa111'))] },
        {
          content: { externalIds: { imdbId: 'tt22084616' } },
          offers: [offer('https://play.max.com/x', 'mxx'), offer(apple('spider-man', 'j7nnkr546ksfwf'))],
        },
      ];
      expect(appleFromNodes(nodes, 'tt22084616', 'movie')).toEqual({
        id: 'umc.cmc.j7nnkr546ksfwf',
        kind: 'movie',
        source: 'search',
      });
      expect(appleFromNodes(nodes, 'tt99999999', 'movie')).toBeUndefined(); // no exact IMDb match
      expect(appleFromNodes(nodes, 'tt22084616', 'series')).toBeUndefined(); // wrong kind
      expect(
        appleFromNodes(
          [{ content: { externalIds: { imdbId: 'tt1' } }, offers: [offer(apple('x', 'zzz999'), 'nfx')] }],
          'tt1',
          'movie',
        ),
      ).toBeUndefined(); // not the Apple TV Store
      // an Apple TV+ original (atp) counts like a store offer
      const atp = [
        {
          content: { externalIds: { imdbId: 'tt11280740' } },
          offers: [
            {
              package: { shortName: 'atp' },
              standardWebURL: 'https://tv.apple.com/de/show/severance/umc.cmc.1srk2goyh2q2zdxcx605w8vtx',
            },
          ],
        },
      ];
      expect(appleFromNodes(atp, 'tt11280740', 'series')).toEqual({
        id: 'umc.cmc.1srk2goyh2q2zdxcx605w8vtx',
        kind: 'show',
        source: 'search',
      });
    });
  });

  describe('Filmstarts autocomplete match', () => {
    const row = (over: Record<string, unknown>) => ({
      facet: 'series',
      entity_id: '1000002068',
      label: "Germany's Next Topmodel",
      original_label: "Germany's Next Topmodel",
      data: { year: '2006' },
      ...over,
    });
    const input = { titles: ['Germanys Next Topmodel'], year: 2006, type: 'series' as const };

    it('needs title, year (±1) and facet; sponsored rows and ambiguity are no match', () => {
      expect(matchAutocomplete([row({})], input)).toBe('1000002068');
      expect(matchAutocomplete([row({ sponsored: true })], input)).toBeUndefined();
      expect(matchAutocomplete([row({ data: { year: '2015' } })], input)).toBeUndefined();
      expect(matchAutocomplete([row({ data: { year: '2007' } })], input)).toBe('1000002068');
      expect(matchAutocomplete([row({ facet: 'movie' })], input)).toBeUndefined();
      expect(matchAutocomplete([row({}), row({ entity_id: '1000002999' })], input)).toBeUndefined();
      expect(matchAutocomplete([row({})], { ...input, year: undefined })).toBeUndefined();
      expect(matchAutocomplete([row({ label: 'Other', original_label: 'Other' })], input)).toBeUndefined();
    });
  });

  describe('id resolution with the new sources', () => {
    const GNTM = {
      meta: { name: 'Germany’s Next Topmodel – by Heidi Klum', year: '2006' },
    };
    const unknownTitle = [
      [/cinemeta.*tt0764947/, GNTM],
      [/themoviedb\.org\/3\/find\/tt0764947/, { tv_results: [{ id: 4781 }] }],
      [
        /themoviedb\.org\/3\/tv\/4781/,
        {
          id: 4781,
          name: 'Germany’s Next Top Model',
          original_language: 'de',
          first_air_date: '2006-01-01',
          translations: { translations: [{ iso_639_1: 'de', data: { name: "Germany's Next Topmodel" } }] },
        },
      ],
      [
        /filmstarts\.de\/_\/autocomplete\//,
        {
          results: [
            {
              facet: 'series',
              entity_id: '1000001049',
              label: 'Frisco King',
              sponsored: true,
              data: { year: '2026' },
            },
            {
              facet: 'series',
              entity_id: '1000002068',
              label: "Germany's Next Topmodel",
              original_label: "Germany's Next Topmodel",
              data: { year: '2006' },
            },
          ],
        },
      ],
    ] as Parameters<typeof worldRoutes>[0];

    it('TMDB titles drive the Filmstarts autocomplete for titles without an AlloCiné id (title + year match)', async () => {
      world = await buildWorld(worldRoutes(unknownTitle), {
        TMDB_API_KEY: 'k'.repeat(32),
        FILMSTARTS_AUTOCOMPLETE: 'true',
      });
      const { ids } = await world.services.ids('tt0764947', 'series');
      expect(ids.allocineSeries).toBe('1000002068');
      expect(ids.tmdbId).toBe('4781');
      expect(ids.localTitles).toMatchObject({ de: "Germany's Next Topmodel" });
      expect(ids.year).toBe(2006);
      const calls = world.fake.calls.filter((u) => u.includes('autocomplete'));
      expect(calls.length).toBeGreaterThan(0);
      // Cached: a second resolution makes no new autocomplete call.
      await world.services.ids('tt0764947', 'series');
      expect(world.fake.calls.filter((u) => u.includes('autocomplete')).length).toBe(calls.length);
    });

    it('JustWatch is asked for the Apple id only when none is known, and only an exact IMDb match counts', async () => {
      const jw = (imdb: string) => ({
        data: {
          popularTitles: {
            edges: [
              {
                node: {
                  objectType: 'MOVIE',
                  content: { title: 'The Odyssey', originalReleaseYear: 2026, externalIds: { imdbId: imdb } },
                  offers: [
                    {
                      package: { shortName: 'itu' },
                      standardWebURL:
                        'https://tv.apple.com/de/movie/the-odyssey/umc.cmc.6eajl34lcx7px4ru72dciw40r?at=1',
                    },
                  ],
                },
              },
            ],
          },
        },
      });
      world = await buildWorld(worldRoutes([[/apis\.justwatch\.com\/graphql/, () => jw('tt33764258')]]), {
        JUSTWATCH_APPLE_FALLBACK: 'true',
      });
      // The Odyssey has no Apple id in the id map: JustWatch fills it in.
      const odyssey = await world.services.ids('tt33764258', 'movie');
      expect(odyssey.ids.apple).toEqual({
        id: 'umc.cmc.6eajl34lcx7px4ru72dciw40r',
        kind: 'movie',
        source: 'search',
      });
      const jwCalls = world.fake.calls.filter((u) => u.includes('justwatch')).length;
      expect(jwCalls).toBeGreaterThan(0);
      // F1 has one in the id map: no JustWatch call.
      await world.services.ids('tt16311594', 'movie');
      expect(world.fake.calls.filter((u) => u.includes('justwatch')).length).toBe(jwCalls);
      await world.app.close();

      // A different IMDb id in the answer is not accepted.
      world = await buildWorld(worldRoutes([[/apis\.justwatch\.com\/graphql/, () => jw('tt0000001')]]), {
        JUSTWATCH_APPLE_FALLBACK: 'true',
      });
      expect((await world.services.ids('tt33764258', 'movie')).ids.apple).toBeUndefined();
    });

    it('the TMDB key never reaches a log line, the history, the API or the cache', async () => {
      const KEY = 'tmdbSECRETkey0123456789abcdef012345'; // gitleaks:allow (a made-up value for a redaction test)
      const lines: string[] = [];
      world = await buildWorld(
        worldRoutes([
          [/themoviedb\.org\/3\/find/, () => new Response('boom', { status: 500 })],
          [/themoviedb\.org/, () => new Response('boom', { status: 500 })],
        ]),
        { TMDB_API_KEY: KEY, AUTH_DISABLED: 'true' },
        { logStream: { write: (chunk: string) => void lines.push(chunk) } },
      );
      await world.app.inject(`${world.base}/meta/movie/tt16311594.json`);
      const id = world.services.history.list().items[0]!.id;
      const record = JSON.stringify(world.services.history.get(id));
      const api =
        (await world.app.inject(`/api/requests/${id}`)).body + (await world.app.inject('/api/stats')).body;
      const kv = JSON.stringify(world.services.db.prepare('SELECT key, value FROM kv').all());
      const requests = world.fake.calls.filter((u) => u.includes('themoviedb.org'));
      expect(requests.length).toBeGreaterThan(0);
      expect(requests.some((u) => u.includes(KEY))).toBe(true); // the key is sent (v3: api_key) ...
      // ... but appears nowhere we store or print.
      for (const text of [record, api, kv, lines.join('')]) expect(text).not.toContain(KEY);
    });
  });

  describe('cache-only id resolution (a burst is on)', () => {
    it('does not call JustWatch or the Filmstarts search live, but uses what is cached', async () => {
      const jw = {
        data: {
          popularTitles: {
            edges: [
              {
                node: {
                  content: {
                    title: 'The Odyssey',
                    originalReleaseYear: 2026,
                    externalIds: { imdbId: 'tt33764258' },
                  },
                  offers: [
                    {
                      package: { shortName: 'itu' },
                      standardWebURL:
                        'https://tv.apple.com/de/movie/the-odyssey/umc.cmc.6eajl34lcx7px4ru72dciw40r',
                    },
                  ],
                },
              },
            ],
          },
        },
      };
      world = await buildWorld(worldRoutes([[/apis\.justwatch\.com\/graphql/, () => jw]]), {
        JUSTWATCH_APPLE_FALLBACK: 'true',
      });
      const jwCalls = () => world!.fake.calls.filter((u) => u.includes('justwatch')).length;
      const burst = await world.services.ids.start('tt33764258', 'movie', undefined, { cacheOnly: true })
        .done;
      expect(burst.ids.apple).toBeUndefined();
      expect(jwCalls()).toBe(0);
      const quiet = await world.services.ids('tt33764258', 'movie');
      expect(quiet.ids.apple?.id).toBe('umc.cmc.6eajl34lcx7px4ru72dciw40r');
      expect(jwCalls()).toBe(1);
      // now cached: even a cache-only resolution has it
      const later = await world.services.ids.start('tt33764258', 'movie', undefined, { cacheOnly: true })
        .done;
      expect(later.ids.apple?.id).toBe('umc.cmc.6eajl34lcx7px4ru72dciw40r');
      expect(jwCalls()).toBe(1);
    });
  });

  describe('JustWatch circuit breaker', () => {
    it('five unexpected answers in a row switch it off for hours; a good answer resets the count', async () => {
      let t = 1_700_000_000_000;
      let bad = true;
      const fake = fakeFetch([
        [
          /justwatch/,
          () => (bad ? { data: { somethingElse: 1 } } : { data: { popularTitles: { edges: [] } } }),
        ],
      ]);
      const jw = createJustWatch({ http: createHttp(fake.fetch), now: () => t });
      const input = { imdbId: 'tt1', type: 'movie' as const, titles: ['A'] };
      for (let i = 0; i < 4; i += 1) await expect(jw.findApple(input)).rejects.toThrow(/unexpected shape/);
      bad = false;
      expect(await jw.findApple(input)).toBeUndefined(); // a good answer: count starts over
      bad = true;
      for (let i = 0; i < 5; i += 1) await expect(jw.findApple(input)).rejects.toThrow(/unexpected shape/);
      expect(jw.disabled()).toBe(true);
      const calls = fake.calls.length;
      await expect(jw.findApple(input)).rejects.toThrow(/paused/);
      expect(fake.calls.length).toBe(calls); // no request while open
      t += 7 * 3600_000;
      expect(jw.disabled()).toBe(false);
    });
  });

  describe('Cinemeta redirect host', () => {
    it('follows the 307 to cinemeta-live (it used to fail with "host not allowed")', async () => {
      const fake = fakeFetch([
        [
          /v3-cinemeta\.strem\.io/,
          () =>
            new Response(null, {
              status: 307,
              headers: { location: 'https://cinemeta-live.strem.io/meta/series/tt1.json' },
            }),
        ],
        [/cinemeta-live\.strem\.io/, { meta: { name: 'Show', year: '2020' } }],
      ]);
      expect(await lookupCinemeta(createHttp(fake.fetch), 'tt1', 'series')).toMatchObject({
        title: 'Show',
        year: 2020,
      });
    });
  });

  describe('cinemeta', () => {
    it('reads title, year and poster, and returns null for an unknown id', async () => {
      const fake = fakeFetch([[/cinemeta/, () => fixture('cinemeta/cinemeta-tt11280740.json')]]);
      expect(await lookupCinemeta(createHttp(fake.fetch), 'tt11280740', 'series')).toMatchObject({
        title: 'Severance',
        year: 2022,
        poster: 'https://images.metahub.space/poster/small/tt11280740/img',
      });
      const none = fakeFetch([[/cinemeta/, null]]);
      expect(await lookupCinemeta(createHttp(none.fetch), 'tt0', 'movie')).toBeNull();
    });
  });

  describe('overrides', () => {
    it('validates overrides', () => {
      const overrides = createOverrides(openDb(':memory:'));
      expect(() => overrides.set({ imdbId: 'nope', appleId: 'umc.cmc.x', kind: 'movie' })).toThrow();
      expect(() => overrides.set({ imdbId: 'tt1234567', appleId: 'evil/../id', kind: 'movie' })).toThrow();
    });
  });

  describe('id resolver', () => {
    function resolver(db = openDb(':memory:')) {
      const fake = fakeFetch([[/cinemeta.*tt33764258/, () => fixture('cinemeta/cinemeta-tt33764258.json')]]);
      const store = createStore(db);
      const overrides = createOverrides(db);
      seedIdMap(db, WORLD_IDMAP);
      return {
        fake,
        overrides,
        resolve: createIdResolver({
          http: createHttp(fake.fetch),
          cached: createCachedLookup(store),
          overrides,
          store,
          idMap: createIdMap(db, store, createHttp(fake.fetch)),
        }),
      };
    }

    it('combines the id map and Cinemeta, caches the answer and never asks Wikidata', async () => {
      const { resolve, fake } = resolver();
      const first = await resolve('tt33764258', 'movie');
      expect(first.ids).toMatchObject({
        title: 'The Odyssey',
        year: 2026,
        allocine: '1000013045',
        mubi: '432035',
        tmdbId: '1368337',
      });
      expect(first.ids.apple).toBeUndefined();
      const calls = fake.calls.length;
      await resolve('tt33764258', 'movie');
      expect(fake.calls.length).toBe(calls);
      await resolve('tt0000000', 'movie');
      expect(fake.calls.filter((u) => /wikidata|toolforge|qlever/.test(u))).toEqual([]);
    });

    it('reads series ids by type from the same row', async () => {
      const { resolve } = resolver();
      const series = await resolve('tt11280740', 'series');
      expect(series.ids.apple).toMatchObject({
        id: 'umc.cmc.1srk2goyh2q2zdxcx605w8vtx',
        kind: 'show',
        source: 'idmap',
      });
      expect(series.ids.allocineSeries).toBe('26062');
      expect(series.ids.allocine).toBeUndefined();
    });

    it('applies an override even when the ids are cached', async () => {
      const { resolve, overrides } = resolver();
      await resolve('tt33764258', 'movie');
      overrides.set({ imdbId: 'tt33764258', appleId: 'umc.cmc.6eajl34lcx7px4ru72dciw40r', kind: 'movie' });
      expect((await resolve('tt33764258', 'movie')).ids.apple).toMatchObject({ source: 'override' });
    });

    it('reports a failing source instead of throwing', async () => {
      const db = openDb(':memory:');
      const fake = fakeFetch([[/./, () => new Response('down', { status: 503 })]]);
      const resolve = createIdResolver({
        http: createHttp(fake.fetch),
        cached: createCachedLookup(createStore(db)),
        overrides: createOverrides(db),
      });
      const result = await resolve('tt1234567', 'movie');
      expect(result.error).toContain('Cinemeta');
      expect(result.ids.imdbId).toBe('tt1234567');
    });

    it('does not report an open JustWatch breaker as an id error', async () => {
      const db = openDb(':memory:');
      const http = createHttp(
        fakeFetch([[/cinemeta/, { meta: { name: 'Some Title', year: '2020' } }]]).fetch,
      );
      const resolve = createIdResolver({
        http,
        cached: createCachedLookup(createStore(db)),
        overrides: createOverrides(db),
        justwatch: {
          disabled: () => true,
          findApple: async () => {
            throw new JustWatchPausedError();
          },
        },
      });
      const out = await resolve('tt1234567', 'movie');
      expect(out.error ?? '').not.toMatch(/JustWatch/);
    });

    it('a failing early stage leaves no unhandled rejection', async () => {
      const seen: unknown[] = [];
      const listener = (reason: unknown) => seen.push(reason);
      process.on('unhandledRejection', listener);
      world = await buildWorld();
      const staged = world.services.ids.start('tt33764258', 'movie');
      void staged.done; // only the late result is awaited; the early one is dropped
      await staged.done.catch(() => {});
      await new Promise((r) => setTimeout(r, 30));
      process.off('unhandledRejection', listener);
      expect(seen).toEqual([]);
    });
  });
});

describe('JustWatch results per country (review fixes)', () => {
  let world: World | undefined;
  afterEach(async () => {
    await world?.app.close();
    world = undefined;
  });
  const apple = 'umc.cmc.6eajl34lcx7px4ru72dciw40r';
  const answer = (hit: boolean) => ({
    data: {
      popularTitles: {
        edges: hit
          ? [
              {
                node: {
                  objectType: 'MOVIE',
                  content: { title: 'The Odyssey', externalIds: { imdbId: 'tt33764258' } },
                  offers: [
                    {
                      package: { shortName: 'itu' },
                      standardWebURL: `https://tv.apple.com/de/movie/x/${apple}`,
                    },
                  ],
                },
              },
            ]
          : [],
      },
    },
  });
  const asked = (w: World, country: string) =>
    w.services.ids.start('tt33764258', 'movie', undefined, { country }).done;

  it('a miss in one country does not block another; a hit is shared by all', async () => {
    // JustWatch's catalogue: only the German one has an Apple offer
    world = await buildWorld(
      worldRoutes([
        [
          /apis\.justwatch\.com\/graphql/,
          (_url, init) => answer(JSON.parse(String(init?.body)).variables.country === 'DE'),
        ],
      ]),
      { JUSTWATCH_APPLE_FALLBACK: 'true' },
    );
    const calls = () => world!.fake.calls.filter((u) => u.includes('justwatch')).length;
    expect((await asked(world, 'US')).ids.apple).toBeUndefined();
    const afterUs = calls();
    // the US miss is cached for the US ...
    expect((await asked(world, 'US')).ids.apple).toBeUndefined();
    expect(calls()).toBe(afterUs);
    // ... but a German profile still gets its own search, and finds the id
    expect((await asked(world, 'DE')).ids.apple).toMatchObject({ id: apple });
    expect(calls()).toBeGreaterThan(afterUs);
    // the hit is shared: a French profile (a third country) makes no request
    const afterDe = calls();
    expect((await asked(world, 'FR')).ids.apple).toMatchObject({ id: apple });
    expect(calls()).toBe(afterDe);
  });

  it('a miss cached before countries were told apart (a German search) still holds for Germany', async () => {
    world = await buildWorld(worldRoutes([[/apis\.justwatch\.com\/graphql/, () => answer(true)]]), {
      JUSTWATCH_APPLE_FALLBACK: 'true',
    });
    world.services.store.set('ids:apple-jw:movie:tt33764258', null, { fresh: 7 * 86400, keep: 7 * 86400 });
    expect((await asked(world, 'DE')).ids.apple).toBeUndefined();
    expect(world.fake.calls.filter((u) => u.includes('justwatch'))).toHaveLength(0);
    // another country is not held back by it
    expect((await asked(world, 'US')).ids.apple).toMatchObject({ id: apple });
  });

  it('a rejected country falls back to the US whatever the error text says, and never opens the breaker', async () => {
    let n = 0;
    const fake = fakeFetch([
      [
        /justwatch/,
        (_url, init) => {
          n += 1;
          return JSON.parse(String(init?.body)).variables.country === 'VN'
            ? { errors: [{ message: 'unsupported locale', extensions: { code: 'BAD_REQUEST' } }], data: null }
            : { data: { popularTitles: { edges: [] } } };
        },
      ],
    ]);
    const jw = createJustWatch({ http: createHttp(fake.fetch) });
    const input = { imdbId: 'tt1', type: 'movie' as const, titles: ['A'] };
    for (let i = 0; i < 8; i += 1) expect(await jw.findApple({ ...input, country: 'VN' })).toBeUndefined();
    expect(jw.disabled()).toBe(false);
    expect(n).toBe(9); // one rejected try, then US every time
  });
});
