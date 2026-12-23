import { createHash } from 'node:crypto';
import { inTransaction, type Db } from './db/index.js';
import type { Candidate, MediaType } from './providers/types.js';
import { candidateKey } from './selection/curation.js';
import { createTitleMarks, type TitleMark } from './title-marks.js';

/** What a person decided about one title for one profile. */
export interface TitleOverrides {
  /** `candidateKey()` of the trailer that goes first (at most one). */
  pin?: string;
  /** `candidateKey()` of trailers that never take part. */
  hidden: string[];
  /** The unknown-language last resort is on for this title, whatever the profile says. */
  allowUnknown: boolean;
  /** `candidateKey()` of trailers marked `use` (`title_marks`), oldest first; absent when there is none. */
  use?: string[];
  /** Marked `wrong-language`: the stated audio language is not trusted; absent when there is none. */
  wrongLanguage?: string[];
  /** Marked `wrong-title`: never takes part; absent when there is none. */
  wrongTitle?: string[];
}

export const NO_OVERRIDES: TitleOverrides = { hidden: [], allowUnknown: false };

export type OverrideAction = 'pin' | 'hide' | 'allow-unknown';

/** A title never needs more than this many hidden trailers; the write refuses more. */
export const MAX_HIDDEN = 40;

/**
 * A short hash of what changes an answer: stored with the published answer, so "built with the overrides that are set now" can
 * be told apart from "built before the change" without comparing anything else. Empty for a title without overrides.
 */
export function overridesHash(o: TitleOverrides): string {
  const reported = o.wrongLanguage?.length || o.wrongTitle?.length;
  if (!o.pin && !o.hidden.length && !o.allowUnknown && !o.use?.length && !reported) return '';
  // Marks are only appended when there are any, so a title without them keeps the hash it had.
  const parts: unknown[] = [o.pin ?? null, [...o.hidden].sort(), o.allowUnknown];
  if (o.use?.length) parts.push([...o.use].sort());
  // An object, so it cannot be read as the `use` list.
  if (reported)
    parts.push({ language: [...(o.wrongLanguage ?? [])].sort(), title: [...(o.wrongTitle ?? [])].sort() });
  return createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 8);
}

/** Per profile and title: pin, hide and allow-unknown. Reads work on any connection; writes belong to the serving thread's person writes. */
export function createTitleOverrides(db: Db) {
  const rows = db.prepare(
    'SELECT candidate_key, action FROM title_overrides WHERE profile_id = ? AND imdb_id = ? AND type = ? ORDER BY created_at, candidate_key',
  );
  const marks = createTitleMarks(db);
  return {
    get(profileId: string, imdbId: string, type: MediaType): TitleOverrides {
      const found = rows.all(profileId, imdbId, type) as { candidate_key: string; action: OverrideAction }[];
      const marked = marks.list(profileId, imdbId, type);
      const keys = (mark: TitleMark) => marked.filter((m) => m.mark === mark).map((m) => m.key);
      const [use, wrongLanguage, wrongTitle] = [keys('use'), keys('wrong-language'), keys('wrong-title')];
      if (!found.length && !use.length && !wrongLanguage.length && !wrongTitle.length) return NO_OVERRIDES;
      const pin = found.find((r) => r.action === 'pin')?.candidate_key;
      return {
        ...(pin ? { pin } : {}),
        hidden: found.filter((r) => r.action === 'hide').map((r) => r.candidate_key),
        allowUnknown: found.some((r) => r.action === 'allow-unknown'),
        ...(use.length ? { use } : {}),
        ...(wrongLanguage.length ? { wrongLanguage } : {}),
        ...(wrongTitle.length ? { wrongTitle } : {}),
      };
    },

    /** Titles of a profile that have `allow-unknown` set (the Gaps list shows it). */
    allowedUnknown(profileId: string): Set<string> {
      const found = db
        .prepare(
          "SELECT imdb_id, type FROM title_overrides WHERE profile_id = ? AND action = 'allow-unknown'",
        )
        .all(profileId) as { imdb_id: string; type: string }[];
      return new Set(found.map((r) => `${r.type}:${r.imdb_id}`));
    },

    /**
     * Sets one override. A pin replaces the title's earlier pin; pinning a trailer takes its hide and "not this title" away,
     * and hiding it takes its pin away, so they never disagree. Returns false when the hide limit is reached.
     */
    set(
      profileId: string,
      imdbId: string,
      type: MediaType,
      action: OverrideAction,
      key: string,
      now = Date.now(),
    ): boolean {
      return inTransaction(db, () => {
        const where = [profileId, imdbId, type] as const;
        if (action === 'pin') {
          db.prepare(
            "DELETE FROM title_overrides WHERE profile_id = ? AND imdb_id = ? AND type = ? AND action = 'pin'",
          ).run(...where);
          db.prepare(
            "DELETE FROM title_overrides WHERE profile_id = ? AND imdb_id = ? AND type = ? AND action = 'hide' AND candidate_key = ?",
          ).run(...where, key);
          marks.remove(profileId, imdbId, type, key, 'wrong-title');
        } else if (action === 'hide') {
          db.prepare(
            "DELETE FROM title_overrides WHERE profile_id = ? AND imdb_id = ? AND type = ? AND action = 'pin' AND candidate_key = ?",
          ).run(...where, key);
          const hidden = db
            .prepare(
              "SELECT COUNT(*) AS n FROM title_overrides WHERE profile_id = ? AND imdb_id = ? AND type = ? AND action = 'hide' AND candidate_key != ?",
            )
            .get(...where, key) as { n: number };
          if (Number(hidden.n) >= MAX_HIDDEN) return false;
        }
        db.prepare(
          'INSERT OR IGNORE INTO title_overrides (profile_id, imdb_id, type, candidate_key, action, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        ).run(...where, action === 'allow-unknown' ? '' : key, action, now);
        return true;
      });
    },

    remove(profileId: string, imdbId: string, type: MediaType, action: OverrideAction, key: string): void {
      db.prepare(
        'DELETE FROM title_overrides WHERE profile_id = ? AND imdb_id = ? AND type = ? AND action = ? AND candidate_key = ?',
      ).run(profileId, imdbId, type, action, action === 'allow-unknown' ? '' : key);
    },

    /** A deleted profile leaves nothing behind. */
    dropProfile(profileId: string): void {
      db.prepare('DELETE FROM title_overrides WHERE profile_id = ?').run(profileId);
      marks.dropProfile(profileId);
    },
  };
}

/** The shape of a key: `k1:` and 20 hex digits (`candidateKey`). */
export const CANDIDATE_KEY = /^k1:[0-9a-f]{20}$/;

/**
 * The key of the trailer behind one served stream: a direct URL names its candidate; our `/hls` and `/play` URLs carry a token
 * whose stored payload names the candidate id. Undefined when the stored candidates no longer hold it.
 */
export function servedKey(
  url: string,
  candidates: Candidate[],
  candidateIdOf: (kind: 'hls' | 'play', token: string) => string | undefined,
): string | undefined {
  const token = /\/(hls|play)\/([A-Za-z0-9_-]{10,40})(?:\.m3u8)?(?:[?#]|$)/.exec(url);
  const found = token
    ? candidates.find((c) => c.id === candidateIdOf(token[1] as 'hls' | 'play', token[2]!))
    : candidates.find((c) => c.url === url);
  return found && candidateKey(found);
}
