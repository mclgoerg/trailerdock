import type { Db } from './db/index.js';
import type { Candidate } from './providers/types.js';

/** Why a title is on the Gaps list: the none-reason, refined by what the stored provider answers hold. */
export type GapKind =
  'language_unknown' | 'no_ids' | 'nothing_found' | 'other_languages' | 'only_youtube' | 'provider_failed';

export interface GapCandidate {
  providerId: string;
  /** Short source name the provider gave the candidate (e.g. `IMDb`). */
  label?: string;
  height?: number;
  /** BCP-47 tags with a stated audio language; empty when no source says what is spoken. */
  languages: string[];
}

export interface GapSummary {
  /** Trailers and teasers with a playable URL or YouTube id in the stored provider answers. */
  total: number;
  /** The first few, best resolution first. */
  top: GapCandidate[];
}

export interface GapItem {
  profileId: string;
  imdbId: string;
  type: string;
  language: string;
  title: string | null;
  poster: string | null;
  reason: string;
  kind: GapKind;
  asked: number;
  lastTs: number;
  candidates: GapSummary;
}

const TOP = 3;

/** Compact summary of the candidates a title has in the index (pure: takes the parsed candidates). */
export function summarizeCandidates(candidates: Candidate[]): GapSummary {
  const usable = candidates
    .filter((c) => (c.kind === 'trailer' || c.kind === 'teaser') && (c.url || c.ytId))
    .map<GapCandidate>((c) => ({
      providerId: c.providerId,
      ...(c.sourceLabel ? { label: c.sourceLabel } : {}),
      ...(c.height ? { height: c.height } : {}),
      languages: [...new Set(c.audio.filter((a) => a.evidence !== 'unknown').map((a) => a.lang))],
    }))
    .sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
  return { total: usable.length, top: usable.slice(0, TOP) };
}

/** The Gaps category of a title without a trailer. */
export function gapKind(reason: string, summary: GapSummary, onlyUnknownAudio: boolean): GapKind {
  // The reason was noted when the title was asked for; ids found since then show in the stored candidates.
  if (reason === 'no_ids' && !summary.total) return 'no_ids';
  if (reason === 'provider_failed' && !summary.total) return 'provider_failed';
  if (summary.total && onlyUnknownAudio) return 'language_unknown';
  if (reason === 'only_youtube') return 'only_youtube';
  if (reason === 'only_other_languages' || summary.total) return 'other_languages';
  return 'nothing_found';
}

export interface GapsReport {
  profileId: string;
  /** Titles of this profile's published answers, and how many have no trailer. */
  index: { titles: number; withoutTrailer: number };
  items: GapItem[];
  /** Shown titles per kind (muted ones left out). */
  counts: Partial<Record<GapKind, number>>;
  muted: GapItem[];
}

const LIMIT = 50;

export function createGaps({ db, now = () => Date.now() }: { db: Db; now?: () => number }) {
  const candidatesOf = db.prepare(
    'SELECT outcome FROM idx_candidates WHERE imdb_id = ? AND type = ? ORDER BY provider_id LIMIT 40',
  );
  const asked = db.prepare(
    `SELECT n.profile_id AS profileId, n.imdb_id AS imdbId, n.type, n.language, n.title, n.poster, n.reason, n.n, n.last_ts AS lastTs,
            EXISTS (SELECT 1 FROM muted_titles m WHERE m.profile_id = n.profile_id AND m.imdb_id = n.imdb_id AND m.type = n.type) AS muted
     FROM none_titles n WHERE n.profile_id = ? AND n.last_ts >= ? ORDER BY n.n DESC, n.last_ts DESC LIMIT ?`,
  );
  const indexTitles = db.prepare(
    'SELECT COUNT(*) AS titles, COALESCE(SUM(trailers = 0), 0) AS bare FROM idx_answers WHERE profile_id = ?',
  );

  function summaryOf(imdbId: string, type: string): { summary: GapSummary; onlyUnknownAudio: boolean } {
    const all: Candidate[] = [];
    for (const row of candidatesOf.all(imdbId, type) as { outcome: string }[]) {
      try {
        const outcome = JSON.parse(row.outcome) as { candidates?: Candidate[] };
        all.push(...(outcome.candidates ?? []));
      } catch {
        // an unreadable stored answer counts as nothing
      }
    }
    const summary = summarizeCandidates(all);
    const onlyUnknownAudio = !all.some(
      (c) =>
        (c.kind === 'trailer' || c.kind === 'teaser') &&
        (c.url || c.ytId) &&
        c.audio.some((a) => a.evidence !== 'unknown'),
    );
    return { summary, onlyUnknownAudio };
  }

  return {
    report(profileId: string, days: number): GapsReport {
      const rows = asked.all(profileId, now() - days * 86400_000, LIMIT) as unknown as (Omit<
        GapItem,
        'kind' | 'candidates' | 'asked'
      > & { n: number; muted: number })[];
      const items: GapItem[] = [];
      const muted: GapItem[] = [];
      for (const r of rows) {
        const { summary, onlyUnknownAudio } = summaryOf(r.imdbId, r.type);
        const { n, muted: isMuted, ...rest } = r;
        const item: GapItem = {
          ...rest,
          asked: Number(n),
          lastTs: Number(r.lastTs),
          kind: gapKind(r.reason, summary, onlyUnknownAudio),
          candidates: summary,
        };
        (Number(isMuted) ? muted : items).push(item);
      }
      const counts: Partial<Record<GapKind, number>> = {};
      for (const i of items) counts[i.kind] = (counts[i.kind] ?? 0) + 1;
      const idx = indexTitles.get(profileId) as { titles: number; bare: number };
      return {
        profileId,
        index: { titles: Number(idx.titles), withoutTrailer: Number(idx.bare) },
        items,
        counts,
        muted,
      };
    },

    mute(profileId: string, imdbId: string, type: string): void {
      db.prepare(
        'INSERT OR IGNORE INTO muted_titles (profile_id, imdb_id, type, muted_at) VALUES (?, ?, ?, ?)',
      ).run(profileId, imdbId, type, now());
    },

    unmute(profileId: string, imdbId: string, type: string): void {
      db.prepare('DELETE FROM muted_titles WHERE profile_id = ? AND imdb_id = ? AND type = ?').run(
        profileId,
        imdbId,
        type,
      );
    },
  };
}

export type Gaps = ReturnType<typeof createGaps>;
