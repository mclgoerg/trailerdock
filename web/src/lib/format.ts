export const RESULT_LABEL: Record<string, string> = {
  preferred: 'Preferred',
  fallback: 'Fallback',
  'youtube-only': 'YouTube only',
  none: 'None',
  'provider-error': 'Provider error',
  partial: 'No trailer yet',
  'language-unknown': 'Language unknown',
};

/** CSS class suffix per result class: green, amber, orange, red, grey. */
export const RESULT_TONE: Record<string, string> = {
  preferred: 'green',
  fallback: 'amber',
  'youtube-only': 'orange',
  none: 'red',
  'provider-error': 'grey',
  partial: 'grey',
  'language-unknown': 'amber',
};

export function relativeTime(ts: number, now: number = Date.now()): string {
  const s = Math.round((now - ts) / 1000);
  if (s < 45) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

/** "42 s", "3 min", "2.5 h" for a span in milliseconds. */
export function spanLabel(ms: number): string {
  const s = ms / 1000;
  if (s < 90) return `${Math.max(1, Math.round(s))} s`;
  if (s < 5400) return `${Math.round(s / 60)} min`;
  return `${Math.round(s / 360) / 10} h`;
}

export function absoluteTime(ts: number): string {
  return new Date(ts).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
}

export function qualityLabel(q: number | string): string {
  return q === 'best-compatible' ? 'Best compatible (H.264/AAC ≤ 1080p)' : `${q}p`;
}

export function moveItem<T>(items: T[], from: number, to: number): T[] {
  if (to < 0 || to >= items.length || from === to) return items;
  const copy = [...items];
  const [item] = copy.splice(from, 1);
  copy.splice(to, 0, item as T);
  return copy;
}

/** Same settings, ignoring key order: used for the "unsaved changes" state. */
export function sameJson(a: unknown, b: unknown): boolean {
  return JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
}

function sortKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([x], [y]) => x.localeCompare(y))
        .map(([k, v]) => [k, sortKeys(v)]),
    );
  }
  return value;
}

interface TrackInfo {
  lang: string;
  isDefault?: boolean;
  isAudioDescription?: boolean;
}

/** "12 tracks · default en · trimmed to de" for a multi-audio master; "de-DE" style line for single audio. */
export function tracksSummary(
  audio: TrackInfo[],
  hls?: { multiAudio: boolean; defaultLang?: string; trimmable: Record<string, string[]> },
): string {
  const plain = audio.filter((a) => !a.isAudioDescription);
  const languages = [...new Set(plain.map((a) => a.lang))];
  if (!hls?.multiAudio)
    return languages.length
      ? `${languages.length} track${languages.length === 1 ? '' : 's'} · ${languages.join(', ')}`
      : 'no audio information';
  const trimmed = [...new Set(Object.values(hls.trimmable).flat())];
  const ad = audio.length - plain.length;
  return [
    `${languages.length} tracks`,
    hls.defaultLang ? `default ${hls.defaultLang}` : undefined,
    trimmed.length ? `trimmed to ${trimmed.join(', ')}` : 'not trimmable',
    ad ? `${ad} audio description` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** "Source: 2160p · 11-track master · trimmed to de-DE": what the delivered trailer was made from. */
export function sourceLine(
  candidate: { height?: number; container?: string; audio: TrackInfo[]; hls?: { multiAudio: boolean } },
  decision: { mode: string; language: string },
): string {
  const parts: string[] = [candidate.height ? `${candidate.height}p` : ''];
  if (candidate.container === 'hls') {
    const tracks = new Set(candidate.audio.filter((a) => !a.isAudioDescription).map((a) => a.lang)).size;
    parts.push(candidate.hls?.multiAudio ? `${tracks}-track master` : 'single-audio master');
    if (decision.mode === 'hls-trim') parts.push(`trimmed to ${decision.language}`);
  } else {
    parts.push(`${(candidate.container ?? 'file').toUpperCase()} file`);
  }
  return `Source: ${parts.filter(Boolean).join(' · ')}`;
}

/** "TMDB_API_KEY not set" → "no API key". */
export function shortReason(reason: string | undefined): string {
  if (!reason) return 'disabled';
  return /_API_KEY/.test(reason) ? 'no API key' : reason;
}

const n = (v: number): string => v.toLocaleString('en-US');

/**
 * The one status line of Home: "Working · 2 sources failing · Index 98% ready · 1,204 queued". A paused upstream
 * turns it amber and names the pause instead of the queue.
 */
export function statusLine(input: {
  failing: number;
  index: { ready: number | null; queued: number; pauses: { name: string; seconds: number }[] };
}): { tone: 'ok' | 'warn'; text: string } {
  const { failing, index } = input;
  const pause = [...index.pauses].sort((a, b) => b.seconds - a.seconds)[0];
  const parts = [pause ? 'Paused' : 'Working'];
  if (failing) parts.push(`${failing} source${failing === 1 ? '' : 's'} failing`);
  if (pause)
    parts.push(`${pause.name} pushed back, resumes in ${Math.max(1, Math.ceil(pause.seconds / 60))} min`);
  if (index.ready !== null) parts.push(`Index ${Math.floor(index.ready * 100)}% ready`);
  if (index.queued && !pause) parts.push(`${n(index.queued)} queued`);
  return { tone: pause || failing ? 'warn' : 'ok', text: parts.join(' · ') };
}

/** "de → en" for the fallback order, "Off" when fallback is disabled, "no languages" when the list is empty. */
export function fallbackSummary(enabled: boolean, languages: string[]): string {
  if (!enabled) return 'Off';
  return languages.length ? languages.map((t) => t.split('-')[0]!.toLowerCase()).join(' → ') : 'no languages';
}

/** Chip label for one cause on Home: "14 fallbacks", "1 no trailer". */
export function causeLabel(result: string, count: number): string {
  const plural = count === 1 ? '' : 's';
  switch (result) {
    case 'fallback':
      return `${n(count)} fallback${plural}`;
    case 'youtube-only':
      return `${n(count)} YouTube only`;
    case 'provider-error':
      return `${n(count)} provider error${plural}`;
    case 'partial':
      return `${n(count)} not found yet`;
    case 'language-unknown':
      return `${n(count)} language unknown`;
    default:
      return `${n(count)} no trailer`;
  }
}

/** A small share as text: "41%", "3.2%", "<0.5%", "0%"; a dash without a base. */
export function smallShare(part: number, total: number): string {
  if (!total) return '–';
  const v = (part / total) * 100;
  if (part === 0) return '0%';
  if (v < 0.5) return '<0.5%';
  return v < 10 ? `${v.toFixed(1)}%` : `${Math.round(v)}%`;
}

const EVIDENCE_TEXT: Record<string, string> = {
  track: 'language read from the audio track',
  label: 'language taken from the title',
  'url-code': 'language taken from the file name',
  'provider-default': "the source's default language",
  'market-code': 'language guessed from a market code (audio not verified)',
};

/** One trailer of an answer as the sentence and the season strip see it. `language` is a display name. */
export interface AnswerItem {
  language: string;
  /** In the profile's preferred language (the others are fallback or fill). */
  preferred: boolean;
  season?: number;
  provider: string;
}

/** `seasons 1 to 5`, `season 3`, `seasons 1, 4 and 6`: consecutive runs of three or more are written as a range. */
export function seasonsText(seasons: number[]): string {
  const sorted = [...new Set(seasons)].sort((a, b) => a - b);
  const runs: number[][] = [];
  for (const s of sorted) {
    const last = runs[runs.length - 1];
    if (last && last[last.length - 1] === s - 1) last.push(s);
    else runs.push([s]);
  }
  const words = runs.flatMap((run) =>
    run.length >= 3 ? [`${run[0]} to ${run[run.length - 1]}`] : run.map(String),
  );
  const list =
    words.length > 1 ? `${words.slice(0, -1).join(', ')} and ${words[words.length - 1]}` : words[0];
  return `${sorted.length === 1 ? 'season' : 'seasons'} ${list ?? ''}`.trim();
}

const unique = <T>(values: T[]): T[] => [...new Set(values)];

/** `1 German trailer (MUBI)`: a count, the language and the sources. */
const countText = (items: AnswerItem[], language: string): string =>
  `${items.length} ${language} trailer${items.length === 1 ? '' : 's'} (${unique(items.map((i) => i.provider)).join(', ')})`;

/**
 * The sentences when the answer holds preferred-language trailers and others. A season without a preferred trailer is
 * filled from another language; a trailer without a season is a fallback.
 */
function mixedSentence(items: AnswerItem[], wanted: string, latestFirst: boolean | undefined): string {
  const seasoned = (list: AnswerItem[]) => list.filter((i) => i.season !== undefined);
  const plain = (list: AnswerItem[]) => list.filter((i) => i.season === undefined);
  const preferred = items.filter((i) => i.preferred);
  const others = items.filter((i) => !i.preferred);
  const seasonsOf = (list: AnswerItem[]) => list.map((i) => i.season!);
  const parts: string[] = [];
  if (seasoned(preferred).length) {
    const providers = unique(seasoned(preferred).map((i) => i.provider)).join(', ');
    parts.push(`${wanted} trailers for ${seasonsText(seasonsOf(seasoned(preferred)))} (${providers}).`);
  }
  if (plain(preferred).length)
    parts.push(`${seasoned(preferred).length ? '+' : ''}${countText(plain(preferred), wanted)}.`);
  if (seasoned(others).length) {
    const fill = seasoned(others);
    const text = seasonsText(seasonsOf(fill));
    const one = unique(seasonsOf(fill)).length === 1;
    const languages = unique(fill.map((i) => i.language)).join(' and ');
    parts.push(
      `${text[0]!.toUpperCase()}${text.slice(1)} ${one ? 'has' : 'have'} none in ${wanted}, so ${one ? 'it gets' : 'they get'} ${languages} (fill missing seasons).`,
    );
  }
  if (plain(others).length) {
    const languages = unique(plain(others).map((i) => i.language)).join(' and ');
    parts.push(`${plain(others).length} more in ${languages} (fallback).`);
  }
  const first = items[0]?.season;
  if (first !== undefined)
    parts.push(`${latestFirst ? 'Latest season first' : 'Spoiler-safe order'} puts S${first} first.`);
  return parts.join(' ');
}

/**
 * One sentence on Detail that says why this answer came out: what the answer holds per language (the preferred-language
 * trailers and the fill or fallback ones), or why there is no trailer. `language`/`wanted` are display names. Without
 * `items` it describes the first trailer only.
 */
export function whySentence(input: {
  result: string;
  wanted: string;
  chosen?: { language: string; provider: string; evidence?: string; height?: number };
  /** Every trailer of the answer, in order. */
  items?: AnswerItem[];
  latestSeasonFirst?: boolean;
  failedProvider?: string;
  fallbackEnabled: boolean;
}): string {
  const { result, wanted, chosen, items } = input;
  if (
    items?.some((i) => i.preferred) &&
    items.some((i) => !i.preferred) &&
    (result === 'preferred' || result === 'fallback')
  )
    return mixedSentence(items, wanted, input.latestSeasonFirst);
  if (chosen && (result === 'preferred' || result === 'fallback')) {
    const how = EVIDENCE_TEXT[chosen.evidence ?? ''];
    const lead =
      result === 'preferred'
        ? `Best ${wanted} match: ${chosen.provider}`
        : `No ${wanted} trailer found, so the first fallback with a trailer was used: ${chosen.language} from ${chosen.provider}`;
    return `${lead}${how ? `, ${how}` : ''}${chosen.height ? `, ${chosen.height}p` : ''}.`;
  }
  switch (result) {
    case 'language-unknown':
      return `No source has a ${wanted} trailer. ${chosen ? `The ${chosen.provider} trailer is` : 'A trailer is'} served as a last resort: no source states its audio language.`;
    case 'youtube-only':
      return `Only YouTube trailers exist in ${wanted}, and those cannot play directly.`;
    case 'provider-error':
      return `${input.failedProvider ?? 'A source'} failed and no other source had a ${wanted} trailer.`;
    case 'partial':
      return 'The lookup did not finish. The title is looked up again in the background.';
    default:
      return input.fallbackEnabled
        ? `No source has a trailer in ${wanted} or a fallback language.`
        : `No source has a ${wanted} trailer, and fallback is off.`;
  }
}

/** The name as a client may show it: Odin, for example, cuts after about 28 characters. */
export function clientName(name: string, max = 28): string {
  return name.length > max ? `${name.slice(0, max - 1).trimEnd()}…` : name;
}

/** Seasons 1 to the last one with a trailer, each with its language code (empty when no trailer covers the season). */
export function seasonStrip(items: { season?: number; language?: string }[]): {
  season: number;
  language?: string;
}[] {
  const last = Math.max(0, ...items.map((i) => i.season ?? 0));
  return Array.from({ length: last }, (_, i) => ({
    season: i + 1,
    language: items.find((it) => it.season === i + 1)?.language,
  }));
}

/** One line for an addon's last 7 days, or undefined when it has not run yet. */
export function addonSummary(stat: {
  runs: number;
  direct: number;
  youtube: number;
  avgMs: number;
  failed: number;
}): string {
  const parts = [
    `${stat.runs} run${stat.runs === 1 ? '' : 's'}`,
    `${stat.direct} direct`,
    `${stat.youtube} YouTube-only`,
    `avg ${(stat.avgMs / 1000).toFixed(1)} s`,
  ];
  if (stat.failed) parts.push(`${stat.failed} failed or timed out`);
  return `Last 7 days: ${parts.join(' · ')}`;
}

export const YOUTUBE_ONLY_HINT =
  'This addon only returns YouTube links – it adds latency but no playable trailers.';

/** An addon that answered with YouTube links but never a directly playable URL. */
export const isYoutubeOnly = (stat: { direct: number; youtube: number }): boolean =>
  stat.direct === 0 && stat.youtube > 0;

export function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

/** Plain-English label of why a title ended without a trailer (independent of the wanted language). */
export const NONE_REASON_LABEL: Record<string, string> = {
  no_ids: 'No ids: no source knows this title yet',
  no_source: 'No source has a trailer for it',
  only_youtube: 'Only YouTube trailers exist',
  // Covers trailers stated to be in another language and trailers whose language no source states.
  only_other_languages: 'A trailer exists, but none is stated to be in a wanted language',
  provider_failed: 'A provider failed or timed out',
  language_unknown: "Served with the trailer's audio language unknown",
  removed_by_you: 'You hid or marked every trailer that could be used',
};

export const pct = (v: number | null | undefined): string =>
  v === null || v === undefined ? '–' : `${Math.round(v * 100)}%`;

/** "37 preferred · 5 fallback · 12 none" for a result tally, largest first, zero entries left out. */
export function resultSummary(results: Record<string, number>): string {
  return Object.entries(results)
    .filter(([, n]) => n > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${n.toLocaleString('en-US')} ${k.replace('-', ' ')}`)
    .join(' · ');
}

/**
 * Share of titles that got a trailer to play, or null: `preferred`, `fallback` and `language-unknown` (a trailer whose language no
 * source states, served as a last resort). Only `preferred` counts as starting in the preferred language (`preferredShare`).
 */
export function coverageShare(results: Record<string, number>): number | null {
  const total = Object.values(results).reduce((a, b) => a + b, 0);
  return total
    ? ((results['preferred'] ?? 0) + (results['fallback'] ?? 0) + (results['language-unknown'] ?? 0)) / total
    : null;
}

/** Share of `preferred` alone in a tally (the trailer starts in the profile's preferred language), or null. */
export function preferredShare(results: Record<string, number>): number | null {
  const total = Object.values(results).reduce((a, b) => a + b, 0);
  return total ? (results['preferred'] ?? 0) / total : null;
}
