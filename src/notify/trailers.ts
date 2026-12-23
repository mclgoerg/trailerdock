/**
 * "A title got a trailer" notifications, decided when the indexer republishes an answer. A trailer is news only when its
 * source had already answered before the fetch behind this publish, and only against an answer built with the same
 * settings, answer format and title overrides. So a settings change, an override or a new format stays silent, and so
 * does a source that is asked for the first time (or for the first time since it failed): what it has may be old.
 */
import { createHash } from 'node:crypto';
import type { Alerts } from '../alerts.js';
import type { Db } from '../db/index.js';
import type { CandidateRow } from '../indexer/store.js';
import type { MediaType } from '../providers/types.js';
import { isComplete } from '../resolve.js';
import { createWatchedTitles } from './watched.js';

/** At most this many trailer messages an hour go out (a source coming back can fill many titles at once). */
export const MAX_PER_HOUR = 10;

/**
 * The sources that have answered for a title, from its stored rows: `provider|languages`, and for the generic addons
 * `provider|languages|host`, because one row covers several addons and a newly added one must not count as asked.
 */
export function answeredSources(rows: CandidateRow[]): Set<string> {
  const out = new Set<string>();
  for (const row of rows) {
    const base = `${row.providerId}|${row.languages}`;
    if (row.outcome.addons) {
      for (const addon of row.outcome.addons) if (addon.status === 'ok') out.add(`${base}|${addon.host}`);
    } else if (isComplete(row.outcome)) out.add(base);
  }
  return out;
}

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
  /** Per served trailer: its source had answered before the fetch behind this publish (all false without a fetch). */
  known: boolean[];
  title?: string;
  year?: string;
}

export function createTrailerNotices(
  db: Db,
  alerts: Alerts,
  publicUrl: string,
  now: () => number = () => Date.now(),
  /** The profile's name when there is more than one, so a message says whom it is for. */
  profileName: (profileId: string) => string | undefined = () => undefined,
) {
  const watched = createWatchedTitles(db, now);
  const previous = db.prepare(
    "SELECT fingerprint, trailers, COALESCE(json_extract(body, '$.overrides'), '') AS overrides FROM idx_answers WHERE profile_id = ? AND imdb_id = ? AND type = ?",
  );
  const asked = db.prepare('SELECT requests FROM idx_titles WHERE imdb_id = ? AND type = ?');
  const told = db.prepare('SELECT 1 FROM notified_titles WHERE profile_id = ? AND imdb_id = ? AND type = ?');
  const tell = db.prepare(
    'INSERT OR IGNORE INTO notified_titles (profile_id, imdb_id, type, at) VALUES (?, ?, ?, ?)',
  );
  const lastHour = db.prepare(
    "SELECT COUNT(*) AS n FROM alerts WHERE ts > ? AND kind IN ('first_trailer', 'watched_trailer') AND state != 'local'",
  );

  /** Alert keys leave the server (webhook): they carry a digest, never the profile id (it is in the manifest URL). */
  const tag = (profileId: string) => createHash('sha256').update(profileId).digest('hex').slice(0, 8);

  function raise(kind: 'first_trailer' | 'watched_trailer', key: string, p: Published, names: string[]) {
    const profile = profileName(p.profileId);
    const name = `${p.title ?? p.imdbId}${p.year ? ` (${p.year})` : ''}`;
    const hold = Number((lastHour.get(now() - 3600_000) as { n: number }).n) >= MAX_PER_HOUR;
    alerts.raise(
      {
        kind,
        key,
        title: `${kind === 'first_trailer' ? 'First trailer' : 'New trailer'}: ${name}`,
        body: [
          ...(profile ? [`Profile: ${profile}`] : []),
          ...names.slice(0, 3),
          `${publicUrl.replace(/\/+$/, '')}/title/${p.type}/${p.imdbId}`,
        ].join('\n'),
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
      const trailers = p.keys.map((key, i) => ({ key, name: p.names[i]!, known: p.known[i] }));
      const id = `${tag(p.profileId)}:${p.type}:${p.imdbId}`;
      if (seen) {
        const fresh = trailers.filter((t) => !seen.includes(t.key));
        if (!fresh.length) return;
        watched.remember(p.profileId, p.imdbId, p.type, [...seen, ...fresh.map((t) => t.key)]);
        // The first answer of a title is its baseline, not news.
        const news = comparable ? fresh.filter((t) => t.known) : [];
        if (!news.length) return;
        tell.run(p.profileId, p.imdbId, p.type, now());
        raise(
          'watched_trailer',
          `watched:${id}:${news[0]!.key}`,
          p,
          news.map((t) => t.name),
        );
        return;
      }
      const news = trailers.filter((t) => t.known);
      if (!comparable || p.before!.trailers !== 0 || !news.length) return;
      const title = asked.get(p.imdbId, p.type) as { requests: number } | undefined;
      if (!Number(title?.requests ?? 0) || told.get(p.profileId, p.imdbId, p.type)) return;
      tell.run(p.profileId, p.imdbId, p.type, now());
      raise(
        'first_trailer',
        `first:${id}`,
        p,
        news.map((t) => t.name),
      );
    },
  };
}

export type TrailerNotices = ReturnType<typeof createTrailerNotices>;
