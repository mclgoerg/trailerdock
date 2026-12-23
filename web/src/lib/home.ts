/** `GET /api/home`: what Home needs from the index, with no heavy Insights query. */
export interface HomeReport {
  profile: { id: string; name: string; language: string };
  profileCount: number;
  index: { titles: number; answers: number; withTrailers: number; preferred: number };
  newTrailers: {
    ts: number;
    imdbId: string;
    type: 'movie' | 'series';
    title?: string;
    kind: string;
    provider?: string;
    /** The first stream of the published answer, when the index has one. */
    stream?: { title: string; url: string; container?: 'hls' | 'mp4' | 'webm' };
  }[];
  aiometadata: { answers: number; hours: { hour: string; answers: number }[]; warmShare: number | null };
  meta: { requests: number; p99Ms: number | null; non200: number };
  /** AIOMetadata asks for the same title again and again: requests without the preferred result per title of this profile. */
  asked: { imdbId: string; type: string; n: number }[];
}

/** Whole-number percent of `part` in `total`, or null without a total. */
export const percentOf = (part: number, total: number): number | null =>
  total ? Math.round((part / total) * 100) : null;

/** Bar heights (percent of the tallest, at least 4) for a sparkline. */
export function sparkHeights(values: number[]): number[] {
  const max = Math.max(0, ...values);
  return values.map((v) => (max ? Math.max(4, Math.round((v / max) * 100)) : 4));
}

/**
 * The newest request per profile and title (the list is newest first) with how often the title was asked. `asked` counts
 * the requests of one profile (`askedProfile`, its name); entries of other profiles keep 1.
 */
export function groupByTitle<T extends { imdbId: string; type: string; profileName?: string }>(
  items: T[],
  asked: { imdbId: string; type: string; n: number }[],
  askedProfile?: string,
): (T & { asked: number })[] {
  const counts = new Map(asked.map((a) => [`${a.imdbId}/${a.type}`, a.n]));
  const seen = new Set<string>();
  const out: (T & { asked: number })[] = [];
  for (const item of items) {
    const key = `${item.profileName ?? ''}|${item.imdbId}|${item.type}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const n =
      !item.profileName || item.profileName === askedProfile
        ? counts.get(`${item.imdbId}/${item.type}`)
        : undefined;
    out.push({ ...item, asked: Math.max(1, n ?? 1) });
  }
  return out;
}

const dayKey = (ts: number): string => {
  const d = new Date(ts);
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};

/** "Today", "Yesterday" or a weekday with the date (English), by the viewer's local day. */
export function dayLabel(ts: number, now: number = Date.now()): string {
  if (dayKey(ts) === dayKey(now)) return 'Today';
  const today = new Date(now);
  // Calendar arithmetic: a day is 23 or 25 hours long around a clock change.
  if (dayKey(ts) === dayKey(new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1).getTime()))
    return 'Yesterday';
  return new Date(ts).toLocaleDateString('en-US', { weekday: 'long', day: 'numeric', month: 'short' });
}

/** What grouping needs of a History row. */
interface Repeatable {
  ts: number;
  profileId: string;
  imdbId: string;
  type: string;
  result: string;
}

export interface HistoryGroup<T extends Repeatable = Repeatable> {
  /** The newest request of the group: its row links to it. */
  r: T;
  /** How many requests the row stands for. */
  n: number;
  /** Timestamp of the oldest request of the group. */
  first: number;
  day: string;
}

/**
 * One row per local day, title, profile and result when `group` is on (the list is newest first, so the first request
 * of a key is the newest). Off: one row per request. Day order is kept.
 */
export function groupRepeats<T extends Repeatable>(
  items: T[],
  group: boolean,
  now: number = Date.now(),
): HistoryGroup<T>[] {
  const out: HistoryGroup<T>[] = [];
  const byKey = new Map<string, HistoryGroup<T>>();
  for (const r of items) {
    const day = dayLabel(r.ts, now);
    const key = `${dayKey(r.ts)}|${r.profileId}|${r.imdbId}|${r.type}|${r.result}`;
    const hit = group ? byKey.get(key) : undefined;
    if (hit) {
      hit.n += 1;
      hit.first = Math.min(hit.first, r.ts);
    } else {
      const g = { r, n: 1, first: r.ts, day };
      out.push(g);
      byKey.set(key, g);
    }
  }
  return out;
}

/** Counts for the quick result filters from `/api/stats`; `all` is the total of the range. */
export function resultCounts(stats: {
  total: number;
  preferred: number;
  fallbacks: number;
  misses: number;
  youtubeOnly: number;
  providerErrors: number;
  languageUnknown?: number;
  partial: number;
}): Record<string, number> {
  return {
    '': stats.total,
    preferred: stats.preferred,
    fallback: stats.fallbacks,
    none: stats.misses,
    'provider-error': stats.providerErrors,
    'language-unknown': stats.languageUnknown ?? 0,
    'youtube-only': stats.youtubeOnly,
    partial: stats.partial,
  };
}

/** "1 title" / "N titles" style plural with thousands separators. */
export const countOf = (n: number, one: string, many = `${one}s`): string =>
  `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
