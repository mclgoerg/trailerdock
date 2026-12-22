import type { Db } from '../db/index.js';
import type { MediaType } from '../providers/types.js';

/** Series answers are redone when how they are collected changes: per season, then with the season fill. */
const MARKER = 'migrated:series-season-fill-2';

export interface SeriesReindexDeps {
  db: Db;
  store: {
    get(key: string): unknown;
    set(key: string, value: number, ttl: { fresh: number; keep: number }): void;
  };
  profiles: { list(): { id: string }[] };
  /** The indexer's work list: the series are refetched there (priority 1, so Webedia runs for them). */
  scheduler: {
    enqueue(
      profileId: string,
      imdbId: string,
      type: MediaType,
      priority: number,
      options?: { migrated?: boolean },
    ): unknown;
  };
}

/**
 * Series trailers used to come from at most three of the newest Webedia videos; they now come from one video per season.
 * Once, the series that have a Webedia answer are marked due: their published answers turn stale (a person asking for
 * one gets it refetched at once, priority 1, the old answer is served meanwhile) and they join the work list at priority 1,
 * where Webedia (0.1 request per second, a daily cap per host) refetches them. Series that never had a Webedia answer have nothing to redo.
 * The season fill (original-language pages for seasons without a preferred one) redoes the same series once more.
 */
export function reindexSeries(deps: SeriesReindexDeps): number {
  if (deps.store.get(MARKER)) return 0;
  const rows = deps.db
    .prepare("SELECT DISTINCT imdb_id FROM idx_candidates WHERE type = 'series' AND provider_id = 'webedia'")
    .all() as { imdb_id: string }[];
  const stale = deps.db.prepare(
    "UPDATE idx_answers SET fresh_until = 0 WHERE type = 'series' AND imdb_id = ?",
  );
  const profiles = deps.profiles.list();
  for (const { imdb_id } of rows) {
    stale.run(imdb_id);
    for (const profile of profiles)
      deps.scheduler.enqueue(profile.id, imdb_id, 'series', 1, { migrated: true });
  }
  deps.store.set(MARKER, 1, { fresh: 3650 * 86400, keep: 3650 * 86400 });
  return rows.length;
}

/** The Filmstarts lane is gone: its series that have a Webedia answer (the per-season redo) move to the work list once. */
const LANE_MARKER = 'migrated:fs-queue-series';

/**
 * Once: the series the retired Filmstarts lane still had in its queue and that have a Webedia answer (the ones the per-season
 * and season-fill redo is for) go into the work list at priority 1, where Webedia runs for them within its own rate and daily
 * cap. The lane's other titles (no preferred trailer yet) are left: Webedia now runs for titles a person asked for.
 */
export function moveLaneSeries(deps: SeriesReindexDeps): number {
  if (deps.store.get(LANE_MARKER)) return 0;
  const rows = deps.db
    .prepare(
      `SELECT f.profile_id, f.imdb_id FROM fs_queue f WHERE f.type = 'series' AND EXISTS
       (SELECT 1 FROM idx_candidates c WHERE c.imdb_id = f.imdb_id AND c.type = 'series' AND c.provider_id = 'webedia')`,
    )
    .all() as { profile_id: string; imdb_id: string }[];
  for (const row of rows)
    deps.scheduler.enqueue(row.profile_id, row.imdb_id, 'series', 1, { migrated: true });
  deps.store.set(LANE_MARKER, 1, { fresh: 3650 * 86400, keep: 3650 * 86400 });
  return rows.length;
}
