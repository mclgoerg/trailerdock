/**
 * What the title page shows beside the served answer: the stored candidates that are not served (the same selection the
 * answer is built with, over what the index holds), the facts of the index and the title's requests. Reads only, by primary
 * key or a narrow index; no upstream request.
 */
import type { Db } from './db/index.js';
import { runsFor } from './indexer/runs.js';
import { createIndexReader } from './indexer/store.js';
import type { Registry } from './providers/index.js';
import type { Candidate, MediaType } from './providers/types.js';
import {
  candidateKey,
  listable,
  UNKNOWN_LANGUAGE,
  WRONG_LANGUAGE_COPY_REASON,
} from './selection/curation.js';
import { selectTrailers } from './selection/select.js';
import type { Settings } from './settings/schema.js';
import type { TitleOverrides } from './title-overrides.js';

/** A marked trailer of a source the profile does not use now, or stored for other languages. */
export const NOT_ASKED_REASON = 'source is off or was asked for other languages';

export interface FoundTrailer {
  key: string;
  title: string | null;
  source: string | null;
  /** A language tag, or `??` when no source states it. */
  language: string | null;
  height: number | null;
  thumbnail: string | null;
  /** False: there is no direct URL (YouTube only), so it cannot be used. */
  playable: boolean;
  /** Marked "use it anyway". */
  used: boolean;
  /** Why the rules leave it out (the selection's words); null when it is in the answer. */
  reason: string | null;
  /** Marked, but no stored answer of any source holds it any more. */
  gone?: boolean;
  /** What a person marked as wrong about this file; absent when nothing. */
  marks?: ('wrong-language' | 'wrong-title')[];
  /** In the answer although it is marked (a pin, "use it anyway" or the last resort). */
  served?: boolean;
}

/**
 * Every trailer the index holds that the rules do not serve, one row per file, plus the marked ones (so a mark can be
 * taken back where it was set). Hidden trailers have their own list, unless they are also marked. The order is the stored one, so a mark does not move a
 * row. `stored` is everything the index holds for the title, also from sources and languages the profile does not use now.
 */
export function foundTrailers(
  candidates: Candidate[],
  settings: Settings,
  type: MediaType,
  overrides: TitleOverrides,
  stored: Candidate[] = candidates,
): FoundTrailer[] {
  const { decisions } = selectTrailers(candidates, settings, type, overrides);
  const served = new Set<string>();
  const reasons = new Map<string, string>();
  const first = new Map<string, Candidate>();
  for (const [i, candidate] of candidates.entries()) {
    const key = candidateKey(candidate);
    const result = decisions[i]!.result;
    if (result.decision === 'selected') served.add(key);
    // "duplicate of …" says less than the reason the trailer itself got.
    else if (!reasons.has(key) || reasons.get(key)!.startsWith('duplicate of'))
      reasons.set(key, result.reason);
    const known = first.get(key);
    if (!known || (!known.thumbnail && candidate.thumbnail)) first.set(key, candidate);
  }
  const used = new Set(overrides.use);
  const hidden = new Set(overrides.hidden);
  const wrongLanguage = new Set(overrides.wrongLanguage);
  const wrongTitle = new Set(overrides.wrongTitle);
  const marksOf = (key: string): NonNullable<FoundTrailer['marks']> => [
    ...(wrongLanguage.has(key) ? ['wrong-language' as const] : []),
    ...(wrongTitle.has(key) ? ['wrong-title' as const] : []),
  ];
  const row = (key: string, c: Candidate, reason: string | null): FoundTrailer => {
    const marks = marksOf(key);
    const unknown = marks.includes('wrong-language') || reason === WRONG_LANGUAGE_COPY_REASON;
    return {
      key,
      title: c.title ?? null,
      source: c.sourceLabel ?? c.providerId,
      language: unknown ? UNKNOWN_LANGUAGE : (listable(0, c, 0).language ?? null),
      height: c.height ?? null,
      thumbnail: c.thumbnail ?? null,
      playable: !!c.url,
      used: used.has(key),
      reason,
      ...(marks.length ? { marks } : {}),
      ...(marks.length && served.has(key) ? { served: true } : {}),
    };
  };
  const rows: FoundTrailer[] = [];
  for (const [key, c] of first) {
    if (!marksOf(key).length && (hidden.has(key) || (served.has(key) && !used.has(key)))) continue;
    rows.push(row(key, c, served.has(key) ? null : (reasons.get(key) ?? null)));
  }
  for (const key of new Set([...used, ...wrongLanguage, ...wrongTitle])) {
    if (first.has(key) || (hidden.has(key) && !marksOf(key).length)) continue;
    const elsewhere = stored.find((c) => candidateKey(c) === key);
    rows.push(
      elsewhere
        ? row(key, elsewhere, NOT_ASKED_REASON)
        : {
            key,
            title: null,
            source: null,
            language: null,
            height: null,
            thumbnail: null,
            playable: false,
            used: used.has(key),
            reason: null,
            gone: true,
            ...(marksOf(key).length ? { marks: marksOf(key) } : {}),
          },
    );
  }
  return rows;
}

export function createTitlePage(db: Db, registry: Pick<Registry, 'providers'>) {
  const reader = createIndexReader(db);
  const firstSeen = db.prepare('SELECT first_seen FROM idx_titles WHERE imdb_id = ? AND type = ?');
  const watched = db.prepare(
    'SELECT next_refresh FROM title_watch WHERE profile_id = ? AND imdb_id = ? AND type = ?',
  );
  const queued = db.prepare('SELECT 1 FROM bg_queue WHERE profile_id = ? AND imdb_id = ? AND type = ?');
  const freshUntil = db.prepare(
    'SELECT fresh_until FROM idx_answers WHERE profile_id = ? AND imdb_id = ? AND type = ?',
  );
  // By IMDb id alone (it names one title): the type is not in the index, and reading it would load each wide history row.
  const requests = db.prepare(
    'SELECT id, ts, result FROM requests WHERE profile_id = ? AND imdb_id = ? AND queued = 0 ORDER BY ts DESC LIMIT 20',
  );

  return {
    get(
      profile: { id: string; settings: Settings },
      imdbId: string,
      type: MediaType,
      overrides: TitleOverrides,
    ) {
      const rows = reader.candidates(imdbId, type);
      const info = reader.title(imdbId, type);
      const { runs } = runsFor(profile.settings, type, rows, registry);
      const candidates = runs.flatMap((r) => r.outcome?.candidates ?? []);
      const key = [profile.id, imdbId, type] as const;
      const seen = firstSeen.get(imdbId, type) as { first_seen: number } | undefined;
      const next = watched.get(...key) as { next_refresh: number } | undefined;
      const fresh = freshUntil.get(...key) as { fresh_until: number } | undefined;
      const checked = rows.map((r) => r.at);
      return {
        profileId: profile.id,
        imdbId,
        type,
        /** The index holds what the sources said about the title. */
        indexed: rows.length > 0,
        title: info?.title ?? null,
        year: info?.year ?? null,
        released: info?.released ?? null,
        facts: {
          requests: info?.requests ?? 0,
          lastRequested: info?.lastRequested || null,
          indexedSince: seen ? Number(seen.first_seen) : null,
          checkedFrom: checked.length ? Math.min(...checked) : null,
          checkedTo: checked.length ? Math.max(...checked) : null,
          /** A scheduled refresh (recent and upcoming titles); else the answer is refreshed when asked after `freshUntil`. */
          nextRefresh: next ? Number(next.next_refresh) : null,
          freshUntil: fresh ? Number(fresh.fresh_until) : null,
          queued: !!queued.get(...key),
        },
        found: foundTrailers(
          candidates,
          profile.settings,
          type,
          overrides,
          rows.flatMap((r) => r.outcome.candidates),
        ),
        used: overrides.use ?? [],
        requests: (requests.all(profile.id, imdbId) as { id: string; ts: number; result: string }[]).map(
          (r) => ({
            id: r.id,
            ts: Number(r.ts),
            result: r.result,
          }),
        ),
      };
    },
  };
}
