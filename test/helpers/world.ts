import { loadEnv } from '../../src/config/env.js';
import { DEFAULT_ENABLED_PROVIDERS } from '../../src/providers/index.js';
import { buildApp } from '../../src/app.js';
import type { Db } from '../../src/db/index.js';
import { ID_COLUMNS, type IdColumn } from '../../src/ids/idmap.js';
import { fakeFetch, fixture, type Fake, type Route } from './fake-fetch.js';
import { syntheticMp4 } from './mp4.js';

/** The four test titles as the central id map has them (ids as in the data repo's release). */
export const WORLD_IDMAP: ({ imdb: string; type: string } & Partial<Record<IdColumn, string>>)[] = [
  {
    imdb: 'tt15398776',
    type: 'movie',
    apple_movie: 'umc.cmc.5gylew9icuhfiifdv3oxwxen8',
    allocine: '296168',
    mubi: '317388',
    tmdb_movie: '872585',
  },
  {
    imdb: 'tt16311594',
    type: 'movie',
    apple_movie: 'umc.cmc.3t6dvnnr87zwd4wmvpdx5came',
    allocine: '299153',
    mubi: '391551',
    tmdb_movie: '911430',
  },
  {
    imdb: 'tt11280740',
    type: 'series',
    apple_show: 'umc.cmc.1srk2goyh2q2zdxcx605w8vtx',
    allocine_series: '26062',
    tmdb_tv: '95396',
  },
  // The Odyssey has no Apple id in the map: it comes from an override (or JustWatch).
  { imdb: 'tt33764258', type: 'movie', allocine: '1000013045', mubi: '432035', tmdb_movie: '1368337' },
];

/** Puts rows into the `idmap` table the way a loaded release would have them. */
export function seedIdMap(db: Db, rows: typeof WORLD_IDMAP = WORLD_IDMAP): void {
  // A database created by the migrations has the table without the newest column (a loaded release swaps in a full one).
  const columns = (db.prepare('PRAGMA table_info(idmap)').all() as { name: string }[]).map((c) => c.name);
  for (const c of ID_COLUMNS) if (!columns.includes(c)) db.exec(`ALTER TABLE idmap ADD COLUMN ${c} TEXT`);
  const insert = db.prepare(
    `INSERT OR REPLACE INTO idmap (imdb_id, type, ${ID_COLUMNS.join(', ')}) VALUES (?, ?, ${ID_COLUMNS.map(() => '?').join(', ')})`,
  );
  for (const r of rows) insert.run(r.imdb, r.type, ...ID_COLUMNS.map((c) => r[c] ?? null));
}

export const MEDIA = '#EXTM3U\n#EXT-X-TARGETDURATION:6\n#EXTINF:6.0,\nseg.mp4\n#EXT-X-ENDLIST\n';

const optional = (path: string) => () => {
  try {
    return fixture(path);
  } catch {
    return null;
  }
};

/** Everything the four test titles need, served from fixtures. Extra routes come first and can override. */
export function worldRoutes(extra: Route[] = []): Route[] {
  return [
    ...extra,
    // Cinemeta
    [
      /cinemeta.*\/(tt\d+)\.json/,
      (url) => fixture(`cinemeta/cinemeta-${/(tt\d+)\.json/.exec(url)![1]}.json`),
    ],
    // Apple
    [/tv\.apple\.com\/(de|fr)\/movie\/umc\.cmc\.5gyl/, () => fixture('apple/page-oppenheimer.html')],
    [/tv\.apple\.com\/(de|fr)\/movie\/umc\.cmc\.3t6d/, () => fixture('apple/page-f1.html')],
    [/tv\.apple\.com\/(de|fr)\/show\/umc\.cmc\.1srk/, () => fixture('apple/page-severance.html')],
    [/tv\.apple\.com\/de\/movie\/umc\.cmc\.6eaj/, () => fixture('apple/page-odyssey-de.html')],
    [/play-edge\.itunes\.apple\.com.*id=630807010/, () => fixture('apple/oppenheimer.master.m3u8')],
    [/play-edge\.itunes\.apple\.com.*id=1550331425/, () => fixture('apple/f1.master.m3u8')],
    [/play-edge\.itunes\.apple\.com.*id=1555088263/, () => fixture('apple/severance.master.m3u8')],
    [/play-edge\.itunes\.apple\.com.*id=1556276962/, () => fixture('apple/oppenheimer.master.m3u8')],
    [/vod-[a-z]+-aoc\.tv\.apple\.com/, () => MEDIA],
    [/tv\.apple\.com\//, null],
    // Webedia (Filmstarts)
    [
      /filmstarts\.de\/kritiken\/1000013045\/trailers\//,
      () => fixture('webedia/filmstarts-list-odyssey.html'),
    ],
    [
      /filmstarts\.de\/kritiken\/296168\/trailers\//,
      () => fixture('webedia/filmstarts-list-oppenheimer.html'),
    ],
    [/filmstarts\.de\/kritiken\/\d+\/trailers\//, null],
    [
      /filmstarts\.de\/kritiken\/\d+\/trailer\/(\d+)\.html/,
      (url) => optional(`webedia/filmstarts-video-${/trailer\/(\d+)\.html/.exec(url)![1]}.html`)(),
    ],
    [
      /filmstarts\.de\/serien\/26062\/videos\/$/,
      () => fixture('webedia/filmstarts-series-list-severance.html'),
    ],
    [
      /filmstarts\.de\/serien\/26062\/videos\/(\d+)\//,
      (url) => optional(`webedia/filmstarts-series-video-${/videos\/(\d+)\//.exec(url)![1]}.html`)(),
    ],
    // MUBI
    [/api\.mubi\.com\/v3\/films\/317388/, () => fixture('mubi/oppenheimer.json')],
    [/api\.mubi\.com\/v3\/films\/391551/, () => fixture('mubi/f1.json')],
    [/api\.mubi\.com\/v3\/films\/432035/, () => fixture('mubi/odyssey.json')],
    [/trailers\.mubicdn\.net/, () => syntheticMp4('eng')],
    [/api\.mubi\.com\//, null],
  ];
}

export interface World {
  fake: Fake;
  app: ReturnType<typeof buildApp>['app'];
  services: ReturnType<typeof buildApp>['services'];
  profileId: string;
  base: string;
}

/** Meta and stream lookups of the addon routes (the request path of the index). */
const LOOKUP = /^\/p\/[^/]+\/(meta|stream)\/(movie|series)\/(tt\d+)[^/]*\.json/;

/**
 * Lets the world's `app.inject` behave like a title that is looked up live: a request for a title the index does not know
 * is a miss (its ids are looked up as a click would), the indexer (inline) takes it, the work list is run to the end, and
 * the same request is answered again from the index. Tests that look at the miss itself build the world with `settle: false`.
 */
function settling(world: World): void {
  const inject = world.app.inject.bind(world.app) as (
    ...args: unknown[]
  ) => Promise<{ headers: Record<string, unknown> }>;
  (world.app as { inject: unknown }).inject = async (...args: unknown[]) => {
    const first = await inject(...args);
    const url = typeof args[0] === 'string' ? args[0] : ((args[0] as { url?: string })?.url ?? '');
    const title = LOOKUP.exec(url);
    if (!title || first.headers['x-index'] === 'hit') return first;
    await world.services.index!.deliver();
    await world.services.scheduler.drain();
    await world.services.index!.deliver();
    return inject(...args);
  };
}

export async function buildWorld(
  routes: Route[] = worldRoutes(),
  env: Record<string, string> = {},
  appOptions: Omit<NonNullable<Parameters<typeof buildApp>[1]>, 'fetchImpl'> = {},
  options: { settle?: boolean } = {},
): Promise<World> {
  const fake = fakeFetch(routes);
  const { app, services } = buildApp(
    loadEnv({
      LOG_LEVEL: 'silent',
      DATA_DIR: ':memory:',
      PUBLIC_URL: 'https://td.example',
      // The fixtures are German: the default profile wants de-DE.
      DEFAULT_LANGUAGE: 'de-DE',
      // The older id routes stay the default in tests; the new sources have their own tests.
      UPSTREAM_RATE_LIMITS: 'false',
      JUSTWATCH_APPLE_FALLBACK: 'false',
      FILMSTARTS_AUTOCOMPLETE: 'false',
      INDEX_INLINE: 'true',
      ...env,
    }),
    { fetchImpl: fake.fetch, ...appOptions },
  );
  await app.ready();
  seedIdMap(services.db);
  const profile = services.profiles.ensureDefault();
  // Tests run the classic providers only; the newer ones have their own tests (and no routes in the fake world).
  services.profiles.update(profile.id, { ...profile.settings, enabledProviders: DEFAULT_ENABLED_PROVIDERS });
  const profileId = profile.id;
  const world = { fake, app, services, profileId, base: `/p/${profileId}` };
  if (options.settle !== false) settling(world);
  return world;
}

export interface MetaAnswer {
  meta: {
    id: string;
    type: string;
    name: string;
    trailerStreams: { title: string; url: string; thumbnail?: string; description?: string }[];
    links?: unknown[];
  };
}
