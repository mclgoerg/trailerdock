/**
 * "A title got a trailer" notifications, decided when the indexer republishes an answer. Only a publish that follows a
 * fetch announces anything, and only against an answer built with the same settings, answer format and title overrides:
 * a settings change, an override or a new format republishes many titles at once and stays silent.
 */
import type { Alerts } from '../alerts.js';
import type { Db } from '../db/index.js';
import type { MediaType } from '../providers/types.js';
import { createWatchedTitles } from './watched.js';

/** At most this many trailer messages an hour go out (a source coming back can fill many titles at once). */
export const MAX_PER_HOUR = 10;

export interface PublishedBefore {
  fingerprint: string;
  trailers: number;
  overrides: string;
}

export interface Published {
  profileId: string;
  imdbId: string;
  type: MediaType;
  before: PublishedBefore | undefined;
  fingerprint: string;
  overrides: string;
  /** Identity and name of every served trailer. */
  keys: string[];
  names: string[];
  title?: string;
  year?: string;
  /** This publish follows a fetch. */
  announce: boolean;
}

export function createTrailerNotices(
  db: Db,
  alerts: Alerts,
  publicUrl: string,
  now: () => number = () => Date.now(),
) {
  const watched = createWatchedTitles(db, now);
  const previous = db.prepare(
    "SELECT fingerprint, trailers, COALESCE(json_extract(body, '$.overrides'), '') AS overrides FROM idx_answers WHERE profile_id = ? AND imdb_id = ? AND type = ?",
  );
  const asked = db.prepare('SELECT requests FROM idx_titles WHERE imdb_id = ? AND type = ?');
  const told = db.prepare('SELECT 1 FROM notified_titles WHERE imdb_id = ? AND type = ?');
  const tell = db.prepare('INSERT OR IGNORE INTO notified_titles (imdb_id, type, at) VALUES (?, ?, ?)');
  const lastHour = db.prepare(
    "SELECT COUNT(*) AS n FROM alerts WHERE ts > ? AND kind IN ('first_trailer', 'watched_trailer') AND state != 'local'",
  );

  function raise(kind: 'first_trailer' | 'watched_trailer', key: string, p: Published, names: string[]) {
    const name = `${p.title ?? p.imdbId}${p.year ? ` (${p.year})` : ''}`;
    const hold = Number((lastHour.get(now() - 3600_000) as { n: number }).n) >= MAX_PER_HOUR;
    alerts.raise(
      {
        kind,
        key,
        title: `${kind === 'first_trailer' ? 'First trailer' : 'New trailer'}: ${name}`,
        body: `${names.slice(0, 3).join('\n')}\n${publicUrl.replace(/\/+$/, '')}/title/${p.type}/${p.imdbId}`,
      },
      { hold },
    );
    if (hold)
      alerts.raise({
        kind,
        key: 'trailers_held',
        title: 'More new trailers',
        body: `More than ${MAX_PER_HOUR} titles got a trailer within an hour. The rest is listed under Insights, Activity.`,
      });
  }

  return {
    /** The answer as it is now, before the new one replaces it. */
    before(profileId: string, imdbId: string, type: MediaType): PublishedBefore | undefined {
      const row = previous.get(profileId, imdbId, type) as unknown as PublishedBefore | undefined;
      return row && { ...row, trailers: Number(row.trailers) };
    },

    published(p: Published): void {
      const comparable =
        !!p.before && p.before.fingerprint === p.fingerprint && p.before.overrides === p.overrides;
      const seen = watched.seen(p.profileId, p.imdbId, p.type);
      if (seen) {
        const fresh = p.keys
          .map((key, i) => ({ key, name: p.names[i]! }))
          .filter((t) => !seen.includes(t.key));
        if (!fresh.length) return;
        watched.remember(p.profileId, p.imdbId, p.type, [...seen, ...fresh.map((t) => t.key)]);
        // A title that had no answer yet was not republished: its trailers are new.
        if (!p.announce || (p.before && !comparable)) return;
        tell.run(p.imdbId, p.type, now());
        raise(
          'watched_trailer',
          `watched:${p.type}:${p.imdbId}:${fresh[0]!.key}`,
          p,
          fresh.map((t) => t.name),
        );
        return;
      }
      if (!p.announce || !comparable || p.before!.trailers !== 0 || !p.keys.length) return;
      const title = asked.get(p.imdbId, p.type) as { requests: number } | undefined;
      if (!Number(title?.requests ?? 0) || told.get(p.imdbId, p.type)) return;
      tell.run(p.imdbId, p.type, now());
      raise('first_trailer', `first:${p.type}:${p.imdbId}`, p, p.names);
    },
  };
}

export type TrailerNotices = ReturnType<typeof createTrailerNotices>;
