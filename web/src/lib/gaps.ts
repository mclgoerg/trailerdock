import { providerName } from './media.js';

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
  label?: string;
  height?: number;
  languages: string[];
}

export interface GapSummary {
  /** Distinct trailers and teasers with a playable file URL in the stored provider answers. */
  total: number;
  /** The first few files, best resolution first. */
  top: GapCandidate[];
  /** Distinct trailers that only exist on YouTube, and the audio languages they state. */
  youtube: number;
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
  /** This title allows the last resort on its own (set with "Allow"). */
  allowUnknown: boolean;
  /** A playable trailer with no stated audio language is stored: the last resort could serve it. */
  unknownFile: boolean;
}

export interface GapsReport {
  range: '24h' | '7d' | '30d';
  profileId: string;
  profileName: string;
  /** The profile's switch "Last resort: language unknown" is on: every title may be served that way. */
  lastResort: boolean;
  index: { titles: number; withoutTrailer: number };
  items: GapItem[];
  counts: Partial<Record<GapKind, number>>;
  muted: GapItem[];
}

export const GAP_KIND_LABEL: Record<GapKind, string> = {
  language_unknown: 'Language unknown',
  no_ids: 'No ids',
  nothing_found: 'Nothing found',
  other_languages: 'Other languages',
  only_youtube: 'Only YouTube',
  provider_failed: 'Source failed',
  removed_by_you: 'Marked by you',
};

/** Tone of the kind label: amber = something playable exists, violet = ids are missing, red = nothing or an error. */
export const GAP_KIND_TONE: Record<GapKind, 'amber' | 'violet' | 'red'> = {
  language_unknown: 'amber',
  other_languages: 'amber',
  only_youtube: 'amber',
  no_ids: 'violet',
  nothing_found: 'red',
  provider_failed: 'red',
  removed_by_you: 'amber',
};

/** "1 title" / "3 titles". */
export const plural = (n: number, one: string, many = `${one}s`): string =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;

/** Up to two letters or digits from the first letters of the first two words, for a title without a poster. */
export function titleInitials(title: string | null | undefined): string {
  const words = (title ?? '')
    .split(/\s+/)
    .map((w) => w.replace(/[^\p{L}\p{N}]/gu, ''))
    .filter(Boolean);
  if (!words.length) return '?';
  const letters =
    words.length > 1 ? `${[...words[0]!][0]}${[...words[1]!][0]}` : [...words[0]!].slice(0, 2).join('');
  return letters.toUpperCase();
}

const describe = (c: GapCandidate): string => {
  const source = providerName(c.providerId);
  const detail = [c.label && c.label !== source ? c.label : '', c.height ? `${c.height}p` : '']
    .filter(Boolean)
    .join(', ');
  return detail ? `${source} (${detail})` : source;
};

/** "a YouTube trailer in de", "2 YouTube trailers". */
function youtubePhrase(summary: GapSummary): string {
  const langs = summary.youtubeLanguages.length ? ` in ${summary.youtubeLanguages.join(', ')}` : '';
  return `${summary.youtube === 1 ? 'a YouTube trailer' : `${summary.youtube} YouTube trailers`}${langs}`;
}

/** The one-line "what the index holds" for a title on the Gaps list, from the stored candidates. */
export function gapDetail(kind: GapKind, summary: GapSummary): string {
  const any = summary.total + summary.youtube;
  if (kind === 'removed_by_you') return 'You hid or marked every trailer that could be used';
  if (kind === 'no_ids') return 'No source knows this title yet';
  if (kind === 'provider_failed' && !any) return 'A source failed or timed out, nothing stored';
  if (!any) return 'Every source answered, none has a trailer';
  const tube = summary.youtube ? youtubePhrase(summary) : '';
  if (!summary.total) return `${tube[0]!.toUpperCase()}${tube.slice(1)}, no file to serve`;
  const sources = [...new Set(summary.top.map((c) => describe(c)))];
  const head = `${plural(summary.total, 'trailer')} from ${sources.slice(0, 2).join(' and ')}`;
  const more = summary.total > summary.top.length ? ` (+${summary.total - summary.top.length} more)` : '';
  const langs = [...new Set(summary.top.flatMap((c) => c.languages))];
  const middle =
    kind === 'language_unknown'
      ? ', audio language not stated'
      : langs.length
        ? `, in ${langs.join(', ')}`
        : '';
  return `${head}${more}${middle}${tube ? `; also ${tube}` : ''}`;
}
