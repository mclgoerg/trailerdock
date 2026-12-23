import { inTransaction, type Db } from './db/index.js';
import type { MediaType } from './providers/types.js';

/**
 * What a person said about single trailers of a title: `use` (take part although a rule dropped it), `wrong-language` and
 * `wrong-title`. Precedence: hide and `wrong-title` win over pin and `use`; a `wrong-language` trailer counts as language
 * unknown, so only the last resort, a pin or `use` bring it in.
 */
export const TITLE_MARKS = ['use', 'wrong-language', 'wrong-title'] as const;
export type TitleMark = (typeof TITLE_MARKS)[number];

/** A title never needs more than this many marked trailers; the write refuses more. */
export const MAX_MARKS = 40;

export interface Mark {
  /** `candidateKey()` of the trailer. */
  key: string;
  mark: TitleMark;
}

export function createTitleMarks(db: Db) {
  const rows = db.prepare(
    'SELECT candidate_key, mark FROM title_marks WHERE profile_id = ? AND imdb_id = ? AND type = ? ORDER BY created_at, candidate_key',
  );
  return {
    /** Oldest first. */
    list(profileId: string, imdbId: string, type: MediaType): Mark[] {
      return (rows.all(profileId, imdbId, type) as { candidate_key: string; mark: TitleMark }[]).map((r) => ({
        key: r.candidate_key,
        mark: r.mark,
      }));
    },

    /** Returns false when the limit is reached. */
    set(
      profileId: string,
      imdbId: string,
      type: MediaType,
      key: string,
      mark: TitleMark,
      now = Date.now(),
    ): boolean {
      return inTransaction(db, () => {
        const others = db
          .prepare(
            'SELECT COUNT(*) AS n FROM title_marks WHERE profile_id = ? AND imdb_id = ? AND type = ? AND NOT (candidate_key = ? AND mark = ?)',
          )
          .get(profileId, imdbId, type, key, mark) as { n: number };
        if (Number(others.n) >= MAX_MARKS) return false;
        db.prepare(
          'INSERT OR IGNORE INTO title_marks (profile_id, imdb_id, type, candidate_key, mark, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(profileId, imdbId, type, key, mark, now);
        return true;
      });
    },

    remove(profileId: string, imdbId: string, type: MediaType, key: string, mark: TitleMark): void {
      db.prepare(
        'DELETE FROM title_marks WHERE profile_id = ? AND imdb_id = ? AND type = ? AND candidate_key = ? AND mark = ?',
      ).run(profileId, imdbId, type, key, mark);
    },

    /** A deleted profile leaves nothing behind. */
    dropProfile(profileId: string): void {
      db.prepare('DELETE FROM title_marks WHERE profile_id = ?').run(profileId);
    },
  };
}
