import type { Db } from '../db/index.js';

export interface AppleOverride {
  imdbId: string;
  appleId: string;
  kind: 'movie' | 'show';
}

const APPLE_ID = /^umc\.cmc\.[a-z0-9]+$/i;

/** Manual Apple id per IMDb id: the last resort when the id map and JustWatch find nothing. */
export function createOverrides(db: Db) {
  return {
    get(imdbId: string): AppleOverride | undefined {
      const row = db
        .prepare('SELECT imdb_id, apple_id, kind FROM apple_overrides WHERE imdb_id = ?')
        .get(imdbId) as { imdb_id: string; apple_id: string; kind: 'movie' | 'show' } | undefined;
      return row && { imdbId: row.imdb_id, appleId: row.apple_id, kind: row.kind };
    },
    set(override: AppleOverride): void {
      if (!/^tt\d{5,12}$/.test(override.imdbId)) throw new Error('invalid IMDb id');
      if (!APPLE_ID.test(override.appleId)) throw new Error('invalid Apple id');
      if (override.kind !== 'movie' && override.kind !== 'show') throw new Error('invalid kind');
      db.prepare(
        'INSERT OR REPLACE INTO apple_overrides (imdb_id, apple_id, kind, created_at) VALUES (?, ?, ?, ?)',
      ).run(override.imdbId, override.appleId, override.kind, Date.now());
    },
    delete(imdbId: string): void {
      db.prepare('DELETE FROM apple_overrides WHERE imdb_id = ?').run(imdbId);
    },
    list(): AppleOverride[] {
      return (
        db.prepare('SELECT imdb_id, apple_id, kind FROM apple_overrides ORDER BY created_at DESC').all() as {
          imdb_id: string;
          apple_id: string;
          kind: 'movie' | 'show';
        }[]
      ).map((row) => ({ imdbId: row.imdb_id, appleId: row.apple_id, kind: row.kind }));
    },
  };
}

export type Overrides = ReturnType<typeof createOverrides>;
