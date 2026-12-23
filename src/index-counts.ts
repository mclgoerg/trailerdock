import type { Db } from './db/index.js';
import { createSlicedCache } from './sliced.js';

export interface AnswerCounts {
  n: number;
  withTrailers: number;
  /** A core provider failed or answered partly (the URLs expire early). */
  provisional: number;
  /** An optional source did not answer (the answer is final). */
  optionalSkipped: number;
}

/**
 * Published answers of a profile by result: one grouped pass over the narrow `idx_answers_counts` index (the rows themselves
 * carry the JSON bodies, a plain scan reads every page).
 */
export function answerCounts(db: Db, profileId: string): Record<string, AnswerCounts> {
  const rows = db
    .prepare(
      `SELECT result, COUNT(*) AS n, SUM(trailers > 0) AS withTrailers, SUM(provisional = 1) AS provisional,
              SUM(optional_skipped > 0) AS optionalSkipped
         FROM idx_answers WHERE profile_id = ? GROUP BY result`,
    )
    .all(profileId) as unknown as (AnswerCounts & { result: string })[];
  return Object.fromEntries(
    rows.map((r) => [
      r.result,
      {
        n: Number(r.n),
        withTrailers: Number(r.withTrailers),
        provisional: Number(r.provisional),
        optionalSkipped: Number(r.optionalSkipped),
      },
    ]),
  );
}

/** `answerCounts` per profile, kept for `ttlMs` (the scans grow with the index; the pages polling them are opened far less often than it changes). */
export function createAnswerCountsCache(db: Db, ttlMs = 60_000) {
  const perProfile = new Map<string, ReturnType<typeof createSlicedCache<Record<string, AnswerCounts>>>>();
  return {
    get(profileId: string): Promise<Record<string, AnswerCounts>> {
      let cache = perProfile.get(profileId);
      if (!cache) {
        cache = createSlicedCache({ ttlMs, compute: async () => answerCounts(db, profileId) });
        perProfile.set(profileId, cache);
      }
      return cache.get();
    },
  };
}
