import type { Db } from '../db/index.js';
import type { Http } from '../net/http.js';
import type { LimitFn } from '../net/limiter.js';
import { marketCountry } from '../providers/markets.js';
import type { MediaType } from '../providers/types.js';
import { PRIORITY, type Scheduler } from './scheduler.js';
import type { IdMap } from '../ids/idmap.js';
import type { TmdbIds } from '../ids/tmdb.js';
import type { Profiles } from '../settings/store.js';

const CINEMETA = 'https://v3-cinemeta.strem.io';

/** The TMDB region of a profile language (`de-DE` → `DE`, `pt-BR` → `BR`, `es-419` → `MX`, `fr` → `FR`; unknown: `US`). */
export function regionOf(language: string): string {
  return marketCountry(language, 'seed') ?? 'US';
}

export interface SeederDeps {
  db: Db;
  http: Http;
  profiles: Pick<Profiles, 'list'>;
  scheduler: Pick<Scheduler, 'enqueue'>;
  idMap: Pick<IdMap, 'byTmdb' | 'size'>;
  /** With a TMDB key: popular, upcoming and trending per profile region. Without: Cinemeta's top catalogues. */
  tmdb?: Pick<TmdbIds, 'enabled' | 'lists'>;
  cinemetaBase?: string;
  cinemetaLimiter?: LimitFn;
  log?: (line: string) => void;
}

/**
 * The daily seeding: titles people are likely to open soon (what is popular, upcoming or trending in a profile's region) go
 * into the work list at seed priority, within the daily budget, so the index knows them before the first click. Titles a
 * profile already has an answer for are left to the regular refresh.
 */
export function createSeeder(deps: SeederDeps) {
  const log = deps.log ?? (() => {});
  const known = deps.db.prepare(
    'SELECT 1 FROM idx_answers WHERE profile_id = ? AND imdb_id = ? AND type = ?',
  );

  /** Cinemeta's top catalogue: three pages of 100 for movies and for series, a keyless fallback. */
  async function cinemetaTop(): Promise<{ imdbId: string; type: MediaType }[]> {
    const base = deps.cinemetaBase ?? CINEMETA;
    const out: { imdbId: string; type: MediaType }[] = [];
    for (const type of ['movie', 'series'] as const) {
      for (const skip of [0, 100, 200]) {
        const path = skip ? `/catalog/${type}/top/skip=${skip}.json` : `/catalog/${type}/top.json`;
        const answer = await deps.http
          .getJson<{ metas?: { id?: string }[] }>(`${base}${path}`, {
            allowHosts: [new URL(base).hostname, 'cinemeta-live.strem.io'],
            limiter: deps.cinemetaLimiter,
            timeoutMs: 8000,
          })
          .catch(() => null);
        for (const meta of answer?.metas ?? [])
          if (meta.id && /^tt\d{5,12}$/.test(meta.id)) out.push({ imdbId: meta.id, type });
      }
    }
    return out;
  }

  async function tmdbLists(regions: string[]): Promise<{ imdbId: string; type: MediaType }[]> {
    const out: { imdbId: string; type: MediaType }[] = [];
    for (const region of regions) {
      for (const [kind, type] of [
        ['movie', 'movie'],
        ['tv', 'series'],
      ] as const) {
        const ids = await deps.tmdb!.lists(kind, region);
        for (const imdbId of deps.idMap.byTmdb(kind, ids).values()) out.push({ imdbId, type });
      }
    }
    return out;
  }

  return {
    /** Collects the lists and queues what is new. Returns how many titles were put into the work list. */
    async run(): Promise<{ source: 'tmdb' | 'cinemeta'; found: number; queued: number }> {
      const profiles = deps.profiles.list();
      if (!profiles.length || deps.idMap.size() === 0) return { source: 'cinemeta', found: 0, queued: 0 };
      const source = deps.tmdb?.enabled ? 'tmdb' : 'cinemeta';
      const regions = [...new Set(profiles.map((p) => regionOf(p.settings.preferredLanguage)))];
      const titles = new Map<string, { imdbId: string; type: MediaType }>();
      for (const t of source === 'tmdb' ? await tmdbLists(regions) : await cinemetaTop())
        titles.set(`${t.type}:${t.imdbId}`, t);
      let queued = 0;
      for (const profile of profiles) {
        for (const { imdbId, type } of titles.values()) {
          if (known.get(profile.id, imdbId, type)) continue;
          if (deps.scheduler.enqueue(profile.id, imdbId, type, PRIORITY.seed) === 'queued') queued += 1;
        }
      }
      log(
        `seeding (${source}, regions ${regions.join(', ')}): ${titles.size} titles found, ${queued} queued`,
      );
      return { source, found: titles.size, queued };
    },
  };
}

export type Seeder = ReturnType<typeof createSeeder>;

/** Whether a UTC minute of the day lies in the AIOMetadata warm-run window (20:30 to 22:15), when nothing is started. */
export const inWarmWindow = (t: number): boolean => {
  const minute = Math.floor((t % 86400_000) / 60_000);
  return minute >= 20 * 60 + 30 && minute < 22 * 60 + 15;
};

/**
 * Runs the seeder once per UTC day: a first check shortly after the start, then every hour. Never inside the warm-run window;
 * a failed run, or one that found nothing, is tried again at the next tick. Returns the stop function.
 */
export function startSeeding(
  seeder: Seeder,
  options: {
    store: {
      get<T>(key: string): { value: T } | undefined;
      set(key: string, value: unknown, life: { fresh: number; keep: number }): void;
    };
    log: (line: string) => void;
    now?: () => number;
    firstAfterMs?: number;
    everyMs?: number;
  },
): () => void {
  const now = options.now ?? (() => Date.now());
  let busy = false;
  const tick = async (): Promise<void> => {
    const today = new Date(now()).toISOString().slice(0, 10);
    if (busy || inWarmWindow(now()) || options.store.get<string>('seed:last')?.value === today) return;
    busy = true;
    try {
      const result = await seeder.run();
      // Nothing found (an outage, the id map not loaded yet): the next tick tries again instead of skipping the day.
      if (result.found > 0) options.store.set('seed:last', today, { fresh: 3 * 86400, keep: 3 * 86400 });
    } catch (error) {
      options.log(`seeding failed: ${(error as Error).message}`);
    } finally {
      busy = false;
    }
  };
  const first = setTimeout(() => void tick(), options.firstAfterMs ?? 2 * 60_000);
  const timer = setInterval(() => void tick(), options.everyMs ?? 3600_000);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
