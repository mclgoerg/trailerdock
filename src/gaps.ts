import type { Db } from './db/index.js';
import type { Candidate } from './providers/types.js';
import { statesNoLanguage } from './selection/curation.js';
import { answerCounts as countAnswers, type AnswerCounts } from './index-counts.js';
import { createTitleOverrides } from './title-overrides.js';

/** Why a title is on the Gaps list: the none-reason, refined by what the stored provider answers hold. */
export type GapKind =
  | 'language_unknown'
  | 'no_ids'
  | 'nothing_found'
  | 'other_languages'
  | 'only_youtube'
  | 'provider_failed'
  | 'removed_by_you';

export interface GapCandidate {
  providerId: string;
  /** Short source name the provider gave the candidate (e.g. `IMDb`). */
  label?: string;
  height?: number;
  /** BCP-47 tags with a stated audio language; empty when no source says what is spoken. */
  languages: string[];
}

export interface GapSummary {
  /** Distinct trailers and teasers with a playable file URL in the stored provider answers (YouTube-only ones are in `youtube`). */
  total: number;
  /** The first few files, best resolution first. */
  top: GapCandidate[];
  /** Distinct trailers that only exist on YouTube. */
  youtube: number;
  /** Stated audio languages of the YouTube trailers. */
  youtubeLanguages: string[];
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
  /** The title allows the unknown-language last resort on its own (`title_overrides`); the profile switch is `GapsReport.lastResort`. */
  allowUnknown: boolean;
  /** A playable trailer whose audio language no source states is stored, so the last resort could serve it. */
  unknownFile: boolean;
}

const TOP = 3;

const statedLanguages = (c: Candidate): string[] => [
  ...new Set(c.audio.filter((a) => a.evidence !== 'unknown').map((a) => a.lang)),
];

/** Compact summary of the candidates a title has in the index (pure: takes the parsed candidates). */
export function summarizeCandidates(candidates: Candidate[]): GapSummary {
  // The same file comes from several rows (one per provider and language set) and several sources.
  const seen = new Set<string>();
  const files: GapCandidate[] = [];
  let youtube = 0;
  const youtubeLanguages = new Set<string>();
  for (const c of candidates) {
    if (c.kind !== 'trailer' && c.kind !== 'teaser') continue;
    const key = c.url ?? c.ytId;
    if (!key || seen.has(key)) continue;
    seen.add(key);
    if (c.url) {
      files.push({
        providerId: c.providerId,
        ...(c.sourceLabel ? { label: c.sourceLabel } : {}),
        ...(c.height ? { height: c.height } : {}),
        languages: statedLanguages(c),
      });
    } else {
      youtube += 1;
      for (const lang of statedLanguages(c)) youtubeLanguages.add(lang);
    }
  }
  files.sort((a, b) => (b.height ?? 0) - (a.height ?? 0));
  return { total: files.length, top: files.slice(0, TOP), youtube, youtubeLanguages: [...youtubeLanguages] };
}

/** The Gaps category of a title without a trailer; `onlyUnknownAudio`: no file trailer states its audio language. */
export function gapKind(reason: string, summary: GapSummary, onlyUnknownAudio: boolean): GapKind {
  const any = summary.total + summary.youtube;
  if (reason === 'removed_by_you') return 'removed_by_you';
  // The reason was noted when the title was asked for; ids found since then show in the stored candidates.
  if (reason === 'no_ids' && !any) return 'no_ids';
  if (reason === 'provider_failed' && !any) return 'provider_failed';
  if (summary.total && onlyUnknownAudio) return 'language_unknown';
  if (summary.total) return 'other_languages';
  if (summary.youtube) return 'only_youtube';
  if (reason === 'only_youtube') return 'only_youtube';
  if (reason === 'only_other_languages') return 'other_languages';
  return 'nothing_found';
}

export interface GapsReport {
  profileId: string;
  /** The profile's "Last resort: language unknown" switch: every title may then be served with a trailer of unknown language. */
  lastResort: boolean;
  /** Titles of this profile's published answers, and how many have no trailer. */
  index: { titles: number; withoutTrailer: number };
  items: GapItem[];
  /** Shown titles per kind (muted ones left out). */
  counts: Partial<Record<GapKind, number>>;
  muted: GapItem[];
}

const LIMIT = 50;
const MUTED_LIMIT = 200;

export function createGaps({
  db,
  now = () => Date.now(),
  answerCounts = async (profileId) => countAnswers(db, profileId),
}: {
  db: Db;
  now?: () => number;
  /** The published answers of a profile by result (the serving thread passes its cached read). */
  answerCounts?: (profileId: string) => Promise<Record<string, AnswerCounts>>;
}) {
  const candidatesOf = db.prepare(
    'SELECT outcome FROM idx_candidates WHERE imdb_id = ? AND type = ? ORDER BY provider_id LIMIT 40',
  );
  // Muted titles are left out in the query, so the limit counts only titles that are shown.
  const asked = db.prepare(
    `SELECT n.profile_id AS profileId, n.imdb_id AS imdbId, n.type, n.language, n.title, n.poster, n.reason, n.n, n.last_ts AS lastTs
     FROM none_titles n
     WHERE n.profile_id = ? AND n.last_ts >= ?
       AND NOT EXISTS (SELECT 1 FROM muted_titles m WHERE m.profile_id = n.profile_id AND m.imdb_id = n.imdb_id AND m.type = n.type)
     ORDER BY n.n DESC, n.last_ts DESC LIMIT ?`,
  );
  // Every muted title of the profile (no range), so it can always be unmuted; the details are what none_titles still knows.
  const mutedRows = db.prepare(
    `SELECT m.profile_id AS profileId, m.imdb_id AS imdbId, m.type, COALESCE(n.language, '') AS language, n.title, n.poster,
            COALESCE(n.reason, '') AS reason, COALESCE(n.n, 0) AS n, COALESCE(n.last_ts, 0) AS lastTs
     FROM muted_titles m LEFT JOIN none_titles n ON n.profile_id = m.profile_id AND n.imdb_id = m.imdb_id AND n.type = m.type
     WHERE m.profile_id = ? ORDER BY m.muted_at DESC LIMIT ?`,
  );
  const overrides = createTitleOverrides(db);

  function summaryOf(
    imdbId: string,
    type: string,
  ): { summary: GapSummary; onlyUnknownAudio: boolean; unknownFile: boolean } {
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
    // YouTube trailers do not count: they are no file the index could serve.
    const onlyUnknownAudio = !all.some(
      (c) => (c.kind === 'trailer' || c.kind === 'teaser') && c.url && statedLanguages(c).length > 0,
    );
    const unknownFile = all.some(
      (c) => (c.kind === 'trailer' || c.kind === 'teaser') && !!c.url && statesNoLanguage(c.audio),
    );
    return { summary, onlyUnknownAudio, unknownFile };
  }

  type Row = Omit<GapItem, 'kind' | 'candidates' | 'asked' | 'allowUnknown' | 'unknownFile'> & {
    n: number;
  };
  /** Reads the stored candidates of each row; `yieldIfDue()` is awaited between titles. */
  async function items(profileId: string, rows: Row[], yieldIfDue: () => Promise<void>): Promise<GapItem[]> {
    const allowed = overrides.allowedUnknown(profileId);
    const out: GapItem[] = [];
    for (const { n, ...r } of rows) {
      const { summary, onlyUnknownAudio, unknownFile } = summaryOf(r.imdbId, r.type);
      out.push({
        ...r,
        asked: Number(n),
        lastTs: Number(r.lastTs),
        kind: gapKind(r.reason, summary, onlyUnknownAudio),
        candidates: summary,
        allowUnknown: allowed.has(`${r.type}:${r.imdbId}`),
        unknownFile,
      });
      await yieldIfDue();
    }
    return out;
  }
  const mostAsked = (
    profileId: string,
    days: number,
    limit: number,
    yieldIfDue: () => Promise<void> = async () => {},
  ) =>
    items(profileId, asked.all(profileId, now() - days * 86400_000, limit) as unknown as Row[], yieldIfDue);

  return {
    /** The most-asked titles alone: what a few rows cost, without the muted list and the index counts. */
    mostAsked,

    /**
     * `yieldIfDue()` is awaited between titles: each one reads its stored provider answers, which is a cold-cache disk read
     * per title (the serving thread passes its slice scheduler).
     */
    async report(
      profileId: string,
      days: number,
      lastResort = false,
      yieldIfDue: () => Promise<void> = async () => {},
    ): Promise<GapsReport> {
      const listed = await mostAsked(profileId, days, LIMIT, yieldIfDue);
      const muted = await items(
        profileId,
        mutedRows.all(profileId, MUTED_LIMIT) as unknown as Row[],
        yieldIfDue,
      );
      const counts: Partial<Record<GapKind, number>> = {};
      for (const i of listed) counts[i.kind] = (counts[i.kind] ?? 0) + 1;
      // A title served only as a last resort (language unknown) is still a gap: no trailer in a language anyone vouches for.
      const byResult = Object.entries(await answerCounts(profileId));
      const titles = byResult.reduce((n, [, c]) => n + c.n, 0);
      const bare = byResult.reduce(
        (n, [result, c]) => n + (result === 'language-unknown' ? c.n : c.n - c.withTrailers),
        0,
      );
      return {
        profileId,
        lastResort,
        index: { titles, withoutTrailer: bare },
        items: listed,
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
