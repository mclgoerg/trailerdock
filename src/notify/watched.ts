/** Titles a person wants to hear about ("Tell me about new trailers"), per profile. */
import type { Db } from '../db/index.js';
import type { MediaType } from '../providers/types.js';

/** How often a watched title's sources are asked again (the provider cache still decides what really goes out). */
const REFRESH_MS = 86400_000;
/** Trailer keys remembered per title. */
const MAX_SEEN = 200;

export interface WatchedTitle {
  profileId: string;
  imdbId: string;
  type: MediaType;
}

export function createWatchedTitles(db: Db, now: () => number = () => Date.now()) {
  const get = db.prepare('SELECT seen FROM watched_titles WHERE profile_id = ? AND imdb_id = ? AND type = ?');
  return {
    /** The trailer keys already known, or undefined when the title is not watched. */
    seen(profileId: string, imdbId: string, type: MediaType): string[] | undefined {
      const row = get.get(profileId, imdbId, type) as { seen: string } | undefined;
      return row ? (JSON.parse(row.seen) as string[]) : undefined;
    },
    remember(profileId: string, imdbId: string, type: MediaType, keys: string[]): void {
      db.prepare('UPDATE watched_titles SET seen = ? WHERE profile_id = ? AND imdb_id = ? AND type = ?').run(
        JSON.stringify(keys.slice(-MAX_SEEN)),
        profileId,
        imdbId,
        type,
      );
    },
    /** `keys`: what is served today, which is not news. */
    watch(profileId: string, imdbId: string, type: MediaType, keys: string[]): void {
      db.prepare(
        'INSERT OR IGNORE INTO watched_titles (profile_id, imdb_id, type, created_at, seen, next_refresh) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(profileId, imdbId, type, now(), JSON.stringify(keys.slice(-MAX_SEEN)), now());
    },
    unwatch(profileId: string, imdbId: string, type: MediaType): void {
      db.prepare('DELETE FROM watched_titles WHERE profile_id = ? AND imdb_id = ? AND type = ?').run(
        profileId,
        imdbId,
        type,
      );
    },
    /** A deleted profile leaves nothing behind. */
    dropProfile(profileId: string): void {
      db.prepare('DELETE FROM watched_titles WHERE profile_id = ?').run(profileId);
      db.prepare('DELETE FROM notified_titles WHERE profile_id = ?').run(profileId);
    },
    /** The titles due for a refresh; each is due again in a day. */
    takeDue(limit = 20): WatchedTitle[] {
      const due = db
        .prepare(
          'SELECT profile_id, imdb_id, type FROM watched_titles WHERE next_refresh <= ? ORDER BY next_refresh LIMIT ?',
        )
        .all(now(), limit) as { profile_id: string; imdb_id: string; type: MediaType }[];
      const later = db.prepare(
        'UPDATE watched_titles SET next_refresh = ? WHERE profile_id = ? AND imdb_id = ? AND type = ?',
      );
      for (const r of due) later.run(now() + REFRESH_MS, r.profile_id, r.imdb_id, r.type);
      return due.map((r) => ({ profileId: r.profile_id, imdbId: r.imdb_id, type: r.type }));
    },
  };
}

export type WatchedTitles = ReturnType<typeof createWatchedTitles>;
