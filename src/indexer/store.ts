import type { Db } from '../db/index.js';
import type { ProviderOutcome } from '../resolve.js';
import type { MediaType } from '../providers/types.js';

/** Cache key part for the languages a provider was asked for. */
export const languageKey = (languages: readonly string[]): string => [...languages].sort().join(',');

export interface AnswerRow {
  profileId: string;
  imdbId: string;
  type: MediaType;
  fingerprint: string;
  body: {
    name: string;
    items: { title: string; url: string; thumbnail?: string; description?: string }[];
    /** Hash of the title's overrides this answer was built with (`overridesHash`); absent when it had none. */
    overrides?: string;
  };
  result: string;
  reason: string;
  trailers: number;
  builtAt: number;
  freshUntil: number;
  provisional: boolean;
  /** Optional sources that did not answer (not a reason to fetch again): counted in Insights. */
  optionalSkipped?: number;
}

export interface CandidateRow {
  providerId: string;
  languages: string;
  outcome: ProviderOutcome;
  at: number;
}

export interface TitleRow {
  imdbId: string;
  type: MediaType;
  title?: string;
  year?: string;
  poster?: string;
  released?: string;
  hasIds: boolean;
  indexedAt: number;
  lastRequested: number;
  requests: number;
}

/** What the request path reads: published answers and, while there is none, the candidates of a title. */
export function createIndexReader(db: Db) {
  const answer = db.prepare(
    'SELECT fingerprint, body, result, reason, trailers, built_at, fresh_until, provisional FROM idx_answers WHERE profile_id = ? AND imdb_id = ? AND type = ?',
  );
  const candidates = db.prepare(
    'SELECT provider_id, languages, outcome, at FROM idx_candidates WHERE imdb_id = ? AND type = ?',
  );
  const title = db.prepare(
    'SELECT title, year, poster, released, has_ids, indexed_at, last_requested, requests FROM idx_titles WHERE imdb_id = ? AND type = ?',
  );
  const sample = db.prepare('SELECT DISTINCT imdb_id, type FROM idx_candidates LIMIT ?');
  return {
    /** A few indexed titles (start-up warm-up of the request path). */
    sample(limit: number): { imdbId: string; type: MediaType }[] {
      return (sample.all(limit) as { imdb_id: string; type: MediaType }[]).map((r) => ({
        imdbId: r.imdb_id,
        type: r.type,
      }));
    },
    answer(profileId: string, imdbId: string, type: MediaType): AnswerRow | undefined {
      const r = answer.get(profileId, imdbId, type) as
        | {
            fingerprint: string;
            body: string;
            result: string;
            reason: string;
            trailers: number;
            built_at: number;
            fresh_until: number;
            provisional: number;
          }
        | undefined;
      if (!r) return undefined;
      return {
        profileId,
        imdbId,
        type,
        fingerprint: r.fingerprint,
        body: JSON.parse(r.body) as AnswerRow['body'],
        result: r.result,
        reason: r.reason,
        trailers: Number(r.trailers),
        builtAt: Number(r.built_at),
        freshUntil: Number(r.fresh_until),
        provisional: !!r.provisional,
      };
    },
    candidates(imdbId: string, type: MediaType): CandidateRow[] {
      return (
        candidates.all(imdbId, type) as {
          provider_id: string;
          languages: string;
          outcome: string;
          at: number;
        }[]
      ).map((r) => ({
        providerId: r.provider_id,
        languages: r.languages,
        outcome: JSON.parse(r.outcome) as ProviderOutcome,
        at: Number(r.at),
      }));
    },
    title(imdbId: string, type: MediaType): TitleRow | undefined {
      const r = title.get(imdbId, type) as
        | {
            title: string | null;
            year: string | null;
            poster: string | null;
            released: string | null;
            has_ids: number;
            indexed_at: number;
            last_requested: number;
            requests: number;
          }
        | undefined;
      if (!r) return undefined;
      return {
        imdbId,
        type,
        title: r.title ?? undefined,
        year: r.year ?? undefined,
        poster: r.poster ?? undefined,
        released: r.released ?? undefined,
        hasIds: !!r.has_ids,
        indexedAt: Number(r.indexed_at),
        lastRequested: Number(r.last_requested),
        requests: Number(r.requests),
      };
    },
  };
}

export type IndexReader = ReturnType<typeof createIndexReader>;

/** What the indexer writes (a single writer connection). */
export function createIndexWriter(db: Db) {
  const touch = db.prepare(
    `INSERT INTO idx_titles (imdb_id, type, first_seen, last_requested, requests) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (imdb_id, type) DO UPDATE SET last_requested = MAX(last_requested, excluded.last_requested),
       requests = requests + excluded.requests`,
  );
  const saveTitle = db.prepare(
    `INSERT INTO idx_titles (imdb_id, type, title, year, poster, released, has_ids, first_seen, indexed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (imdb_id, type) DO UPDATE SET title = COALESCE(excluded.title, title), year = COALESCE(excluded.year, year),
       poster = COALESCE(excluded.poster, poster), released = COALESCE(excluded.released, released),
       has_ids = excluded.has_ids, indexed_at = excluded.indexed_at`,
  );
  const saveCandidate = db.prepare(
    'INSERT OR REPLACE INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const putAnswer = db.prepare(
    `INSERT OR REPLACE INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, reason, trailers, built_at, fresh_until, provisional, optional_skipped, first_stream)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  return {
    touchTitle(imdbId: string, type: MediaType, at: number, requests: number): void {
      touch.run(imdbId, type, at, at, requests);
    },
    saveTitle(t: {
      imdbId: string;
      type: MediaType;
      title?: string;
      year?: string;
      poster?: string;
      released?: string;
      hasIds: boolean;
      at: number;
    }): void {
      saveTitle.run(
        t.imdbId,
        t.type,
        t.title ?? null,
        t.year ?? null,
        t.poster ?? null,
        t.released ?? null,
        t.hasIds ? 1 : 0,
        t.at,
        t.at,
      );
    },
    saveCandidate(
      imdbId: string,
      type: MediaType,
      providerId: string,
      languages: readonly string[],
      outcome: ProviderOutcome,
    ): void {
      saveCandidate.run(
        imdbId,
        type,
        providerId,
        languageKey(languages),
        JSON.stringify(outcome),
        outcome.at,
      );
    },
    putAnswer(a: AnswerRow): void {
      putAnswer.run(
        a.profileId,
        a.imdbId,
        a.type,
        a.fingerprint,
        JSON.stringify(a.body),
        a.result,
        a.reason,
        a.trailers,
        a.builtAt,
        a.freshUntil,
        a.provisional ? 1 : 0,
        a.optionalSkipped ?? 0,
        a.body.items[0]?.title ?? null,
      );
    },
  };
}
