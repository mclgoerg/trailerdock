import type { Db } from './db/index.js';
import { EVIDENCE_RANK } from './selection/score.js';
import { matchLanguage } from './selection/language.js';
import type { Candidate, MediaType } from './providers/types.js';

type TrailerChangeKind = 'new_candidate' | 'better_language' | 'better_evidence' | 'higher_quality';

export interface TrailerChange {
  kind: TrailerChangeKind;
  detail: string;
  /** The generic addon (host) it came from: the provider id alone does not say which. */
  source?: string;
}

const addonOf = (c: Candidate): { source?: string } =>
  c.providerId === 'stremio-addon' && c.sourceLabel ? { source: c.sourceLabel } : {};

export interface TrailerEvent {
  id: number;
  ts: number;
  profileId?: string;
  imdbId: string;
  type: MediaType;
  title?: string;
  kind: TrailerChangeKind;
  provider?: string;
  source?: string;
  detail: string;
}

/** Position of the best wanted language a candidate carries (0 = the preferred one), or Infinity. */
function languageRank(c: Candidate, languages: string[]): number {
  let best = Infinity;
  for (const track of c.audio) {
    if (track.isAudioDescription || track.evidence === 'unknown') continue;
    languages.forEach((w, i) => {
      if (matchLanguage(w, track.lang)) best = Math.min(best, i);
    });
  }
  return best;
}

/** Lower is better (`track` = 0). */
const evidenceOf = (c: Candidate): number =>
  Math.min(99, ...c.audio.filter((a) => !a.isAudioDescription).map((a) => EVIDENCE_RANK[a.evidence] ?? 99));

/** Best direct candidate: wanted language first (preferred before fallbacks), then evidence, then height. */
function best(candidates: Candidate[], languages: string[]) {
  return candidates
    .filter((c) => c.url)
    .map((c) => ({ c, lang: languageRank(c, languages), evidence: evidenceOf(c), height: c.height ?? 0 }))
    .filter((x) => x.lang !== Infinity)
    .sort((a, b) => a.lang - b.lang || a.evidence - b.evidence || b.height - a.height)[0];
}

/**
 * What a refresh changed for the better: a candidate in a wanted language that was not there before, a better
 * language (a fallback became the preferred one), better evidence for the same language, or a higher quality.
 * Language-agnostic: the wanted languages are whatever the profile asks for.
 */
export function compareCandidates(
  prev: Candidate[],
  next: Candidate[],
  languages: string[],
): TrailerChange[] {
  const changes: TrailerChange[] = [];
  const before = best(prev, languages);
  const after = best(next, languages);
  if (!after) return changes;
  const known = new Set(prev.map((c) => c.id));
  const fresh = next.filter((c) => c.url && !known.has(c.id) && languageRank(c, languages) !== Infinity);
  if (!before) {
    changes.push({
      kind: 'new_candidate',
      ...addonOf(after.c),
      detail: `${fresh.length || 1} trailer(s) in a wanted language: ${after.c.title ?? after.c.providerId}`,
    });
    return changes;
  }
  if (after.lang < before.lang)
    changes.push({
      kind: 'better_language',
      ...addonOf(after.c),
      detail: `${after.c.title ?? after.c.providerId} (wanted language #${after.lang + 1} instead of #${before.lang + 1})`,
    });
  else if (after.lang === before.lang && after.evidence < before.evidence)
    changes.push({
      kind: 'better_evidence',
      ...addonOf(after.c),
      detail: `${after.c.title ?? after.c.providerId}: stronger language evidence`,
    });
  else if (after.lang === before.lang && after.evidence === before.evidence && after.height > before.height)
    changes.push({
      kind: 'higher_quality',
      ...addonOf(after.c),
      detail: `${after.c.title ?? after.c.providerId}: ${after.height}p instead of ${before.height}p`,
    });
  if (!changes.length && fresh.length)
    changes.push({
      kind: 'new_candidate',
      ...addonOf(fresh[0]!),
      detail: `${fresh.length} more trailer(s): ${fresh[0]!.title ?? fresh[0]!.providerId}`,
    });
  return changes;
}

export function createTrailerEvents(db: Db, now: () => number = () => Date.now()) {
  const insert = db.prepare(
    'INSERT INTO trailer_events (ts, profile_id, imdb_id, type, title, kind, provider, detail, source) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
  );
  const lastForTitle = db.prepare(
    'SELECT ts FROM trailer_events WHERE imdb_id = ? AND type = ? AND kind = ? AND provider IS ? ORDER BY ts DESC LIMIT 1',
  );
  const toEvent = (r: Record<string, unknown>): TrailerEvent => ({
    id: Number(r['id']),
    ts: Number(r['ts']),
    ...(r['profile_id'] ? { profileId: String(r['profile_id']) } : {}),
    imdbId: String(r['imdb_id']),
    type: r['type'] as MediaType,
    ...(r['title'] ? { title: String(r['title']) } : {}),
    kind: r['kind'] as TrailerChangeKind,
    ...(r['provider'] ? { provider: String(r['provider']) } : {}),
    ...(r['source'] ? { source: String(r['source']) } : {}),
    detail: String(r['detail']),
  });
  return {
    /** Records "new trailer found"; the same change for the same title and provider is not repeated within a day. */
    record(e: Omit<TrailerEvent, 'id' | 'ts'>): boolean {
      const last = lastForTitle.get(e.imdbId, e.type, e.kind, e.provider ?? null) as
        { ts: number } | undefined;
      if (last && now() - last.ts < 86400_000) return false;
      insert.run(
        now(),
        e.profileId ?? null,
        e.imdbId,
        e.type,
        e.title ?? null,
        e.kind,
        e.provider ?? null,
        e.detail,
        e.source ?? null,
      );
      return true;
    },
    recent(limit = 30): TrailerEvent[] {
      return (
        db.prepare('SELECT * FROM trailer_events ORDER BY ts DESC, id DESC LIMIT ?').all(limit) as Record<
          string,
          unknown
        >[]
      ).map(toEvent);
    },
    since(ts: number): TrailerEvent[] {
      return (
        db.prepare('SELECT * FROM trailer_events WHERE ts > ? ORDER BY ts').all(ts) as Record<
          string,
          unknown
        >[]
      ).map(toEvent);
    },
  };
}

export type TrailerEvents = ReturnType<typeof createTrailerEvents>;

export interface WatchRow {
  profileId: string;
  imdbId: string;
  type: MediaType;
}

/** Titles whose providers are refreshed at least daily: upcoming or released within the last 60 days. */
export function createTitleWatch(db: Db, now: () => number = () => Date.now()) {
  const upsert = db.prepare(
    `INSERT INTO title_watch (profile_id, imdb_id, type, released, stage, next_refresh) VALUES (?, ?, ?, ?, 'recent', ?)
     ON CONFLICT (profile_id, imdb_id, type) DO UPDATE SET released = COALESCE(excluded.released, released)`,
  );
  return {
    /** Called when an answer for a recent title is given: the title is watched from then on (first refresh in a day). */
    touch(profileId: string, imdbId: string, type: MediaType, released?: string): void {
      upsert.run(profileId, imdbId, type, released ?? null, now() + 86400_000);
    },
    /** Puts a title into the watch (or moves its next refresh earlier): a new trailer was announced for it. */
    schedule(profileId: string, imdbId: string, type: MediaType, atMs: number): void {
      db.prepare(
        `INSERT INTO title_watch (profile_id, imdb_id, type, released, stage, next_refresh) VALUES (?, ?, ?, NULL, 'recent', ?)
         ON CONFLICT (profile_id, imdb_id, type) DO UPDATE SET next_refresh = MIN(next_refresh, excluded.next_refresh)`,
      ).run(profileId, imdbId, type, atMs);
    },
    due(limit = 5): WatchRow[] {
      return (
        db
          .prepare(
            'SELECT profile_id, imdb_id, type FROM title_watch WHERE next_refresh <= ? ORDER BY next_refresh LIMIT ?',
          )
          .all(now(), limit) as { profile_id: string; imdb_id: string; type: MediaType }[]
      ).map((r) => ({ profileId: r.profile_id, imdbId: r.imdb_id, type: r.type }));
    },
    /** Refreshed: next one in a day, or no longer watched once the title is not recent any more. */
    done(row: WatchRow, stillRecent: boolean): void {
      if (!stillRecent) {
        db.prepare('DELETE FROM title_watch WHERE profile_id = ? AND imdb_id = ? AND type = ?').run(
          row.profileId,
          row.imdbId,
          row.type,
        );
        return;
      }
      db.prepare(
        'UPDATE title_watch SET next_refresh = ? WHERE profile_id = ? AND imdb_id = ? AND type = ?',
      ).run(now() + 86400_000, row.profileId, row.imdbId, row.type);
    },
    released(row: WatchRow): string | undefined {
      return (
        (
          db
            .prepare('SELECT released FROM title_watch WHERE profile_id = ? AND imdb_id = ? AND type = ?')
            .get(row.profileId, row.imdbId, row.type) as { released: string | null } | undefined
        )?.released ?? undefined
      );
    },
    size: (): number =>
      Number((db.prepare('SELECT COUNT(*) AS n FROM title_watch').get() as { n: number }).n),
  };
}

export type TitleWatch = ReturnType<typeof createTitleWatch>;
