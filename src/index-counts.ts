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

/** The result classes an answer can have (`ResultClass`); the counts below read the covering index once per class. */
const RESULTS = [
  'preferred',
  'fallback',
  'language-unknown',
  'youtube-only',
  'none',
  'provider-error',
  'partial',
] as const;

/**
 * Published answers of a profile by result. Each class is one range of the narrow `idx_answers_counts` index (the rows
 * themselves carry the JSON bodies), so a cold page cache costs a few small reads per step instead of one long scan, and
 * `yieldIfDue()` gives the event loop a turn between the steps.
 */
export async function answerCounts(
  db: Db,
  profileId: string,
  yieldIfDue: () => Promise<void> = async () => {},
): Promise<Record<string, AnswerCounts>> {
  const one = db.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(trailers > 0), 0) AS withTrailers, COALESCE(SUM(provisional = 1), 0) AS provisional,
            COALESCE(SUM(optional_skipped > 0), 0) AS optionalSkipped
       FROM idx_answers WHERE profile_id = ? AND result = ?`,
  );
  const byResult: Record<string, AnswerCounts> = {};
  let counted = 0;
  for (const result of RESULTS) {
    const r = one.get(profileId, result) as unknown as AnswerCounts;
    if (Number(r.n) > 0)
      byResult[result] = {
        n: Number(r.n),
        withTrailers: Number(r.withTrailers),
        provisional: Number(r.provisional),
        optionalSkipped: Number(r.optionalSkipped),
      };
    counted += Number(r.n);
    await yieldIfDue();
  }
  const total = Number(
    (db.prepare('SELECT COUNT(*) AS n FROM idx_answers WHERE profile_id = ?').get(profileId) as { n: number })
      .n,
  );
  // A class this list does not know (a later version): one grouped pass instead of a silent undercount.
  if (total !== counted) {
    for (const r of db
      .prepare(
        `SELECT result, COUNT(*) AS n, SUM(trailers > 0) AS withTrailers, SUM(provisional = 1) AS provisional,
                SUM(optional_skipped > 0) AS optionalSkipped
           FROM idx_answers WHERE profile_id = ? GROUP BY result`,
      )
      .all(profileId) as unknown as (AnswerCounts & { result: string })[])
      byResult[r.result] = {
        n: Number(r.n),
        withTrailers: Number(r.withTrailers),
        provisional: Number(r.provisional),
        optionalSkipped: Number(r.optionalSkipped),
      };
  }
  return byResult;
}

/** Stored provider answers: `COUNT(*)` over the narrow `idx_candidates_at` index, in sixteen ranges of the time column. */
export async function candidateCount(
  db: Db,
  yieldIfDue: () => Promise<void> = async () => {},
): Promise<number> {
  const bounds = db.prepare('SELECT MIN(at) AS lo, MAX(at) AS hi FROM idx_candidates').get() as {
    lo: number | null;
    hi: number | null;
  };
  if (bounds.lo === null || bounds.hi === null) return 0;
  const STEPS = 16;
  const width = Math.max(1, Math.ceil((bounds.hi - bounds.lo + 1) / STEPS));
  const range = db.prepare('SELECT COUNT(*) AS n FROM idx_candidates WHERE at >= ? AND at < ?');
  let total = 0;
  for (let i = 0; i < STEPS; i += 1) {
    const from = bounds.lo + i * width;
    total += Number((range.get(from, from + width) as { n: number }).n);
    await yieldIfDue();
  }
  return total;
}

/** `answerCounts` per profile, kept for `ttlMs` (the scans grow with the index; the pages polling them are opened far less often than it changes). */
export function createAnswerCountsCache(db: Db, ttlMs = 60_000) {
  const perProfile = new Map<string, ReturnType<typeof createSlicedCache<Record<string, AnswerCounts>>>>();
  return {
    get(profileId: string): Promise<Record<string, AnswerCounts>> {
      let cache = perProfile.get(profileId);
      if (!cache) {
        cache = createSlicedCache({ ttlMs, compute: (y) => answerCounts(db, profileId, y) });
        perProfile.set(profileId, cache);
      }
      return cache.get();
    },
  };
}
