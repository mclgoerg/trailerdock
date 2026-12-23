/** `GET /api/library*`: the indexed titles of a profile, releases and new trailers, plus the URL state of the Library page. */
export type LibraryState = 'preferred' | 'fallback' | 'unknown' | 'none';
export type LibrarySort = 'asked' | 'released' | 'added' | 'title';
export type LibraryTab = 'all' | 'releases' | 'new';
type MediaType = 'movie' | 'series';

export interface LibraryItem {
  imdbId: string;
  type: MediaType;
  title: string;
  year?: string;
  released?: string;
  state: LibraryState;
  language?: string;
  trailers: number;
  source?: string;
}
export type ReleaseItem = LibraryItem & { asked: number };
export type NewTrailerItem = LibraryItem & { ts: number; kind: string; provider?: string };

interface LibraryAbout {
  profile: { id: string; name: string; language: string };
  profiles: { id: string; name: string }[];
  tabs: { titles: number; comingUp: number; newTrailers: number };
}
export interface LibraryPageData extends LibraryAbout {
  items: LibraryItem[];
  next: string | null;
  total: number;
  counts: Record<'all' | LibraryState, number>;
}
export interface ReleasesData extends LibraryAbout {
  today: string;
  upcoming: ReleaseItem[];
  recent: ReleaseItem[];
}
export interface NewTrailersData extends LibraryAbout {
  items: NewTrailerItem[];
}

export interface LibraryView {
  tab: LibraryTab;
  state?: LibraryState;
  type?: MediaType;
  sort: LibrarySort;
  q: string;
  profile?: string;
}

const oneOf = <T extends string>(value: string | null, allowed: readonly T[]): T | undefined =>
  allowed.find((a) => a === value);

export const SORT_LABELS: Record<LibrarySort, string> = {
  asked: 'Most asked',
  released: 'Newest release',
  added: 'Recently added',
  title: 'Title A to Z',
};

/** The view a `?…` string asks for; unknown values fall back to the defaults. */
export function parseView(search: string): LibraryView {
  const p = new URLSearchParams(search);
  const state = oneOf(p.get('state'), ['preferred', 'fallback', 'unknown', 'none'] as const);
  const type = oneOf(p.get('type'), ['movie', 'series'] as const);
  const profile = p.get('profile') ?? undefined;
  return {
    tab: oneOf(p.get('tab'), ['all', 'releases', 'new'] as const) ?? 'all',
    sort: oneOf(p.get('sort'), ['asked', 'released', 'added', 'title'] as const) ?? 'asked',
    q: p.get('q') ?? '',
    ...(state ? { state } : {}),
    ...(type ? { type } : {}),
    ...(profile ? { profile } : {}),
  };
}

/** The URL of a view; defaults are left out. */
export function viewUrl(view: LibraryView): string {
  const p = new URLSearchParams();
  if (view.tab !== 'all') p.set('tab', view.tab);
  if (view.state) p.set('state', view.state);
  if (view.type) p.set('type', view.type);
  if (view.sort !== 'asked') p.set('sort', view.sort);
  if (view.q) p.set('q', view.q);
  if (view.profile) p.set('profile', view.profile);
  const query = p.toString();
  return query ? `/library?${query}` : '/library';
}

export const titlePath = (t: { type: MediaType; imdbId: string }) => `/title/${t.type}/${t.imdbId}`;

const trailerWord = (n: number) => `${n} trailer${n === 1 ? '' : 's'}`;

/** `3 trailers · Plex`; empty without a trailer. */
export const trailerLine = (i: Pick<LibraryItem, 'trailers' | 'source'>): string =>
  i.trailers ? [trailerWord(i.trailers), i.source].filter(Boolean).join(' · ') : '';

const typeName = (t: MediaType) => (t === 'series' ? 'Series' : 'Movie');

/** The line under a poster: `2026 · 3 trailers · Plex`, or `2026 · Movie` without a trailer. */
export const cardLine = (i: LibraryItem): string =>
  [i.year, trailerLine(i) || typeName(i.type)].filter(Boolean).join(' · ');

/** The line of a list row: `Movie · 1 trailer · Plex`. */
export const rowLine = (i: LibraryItem): string =>
  [typeName(i.type), trailerLine(i)].filter(Boolean).join(' · ');

const utc = (day: string, options: Intl.DateTimeFormatOptions) =>
  new Date(`${day}T00:00:00Z`).toLocaleDateString('en-GB', { ...options, timeZone: 'UTC' });

/** `24 Dec`, or with the year when it is not `today`'s. */
export const dayMonth = (day: string): string => utc(day, { day: 'numeric', month: 'short' });
export const releaseDate = (day: string, today: string): string =>
  day.slice(0, 4) === today.slice(0, 4) ? dayMonth(day) : `${dayMonth(day)} ${day.slice(0, 4)}`;
/** The small second line of a row's date: the weekday, or the year when it is not `today`'s. */
export const releaseDetail = (day: string, today: string): string =>
  day.slice(0, 4) === today.slice(0, 4) ? utc(day, { weekday: 'short' }) : day.slice(0, 4);

/**
 * "Coming up": the next `cards` titles that have a trailer as large cards (filled up with others when there are fewer),
 * then the rest with a trailer and the `shown` most asked without one as rows; the others without one stay folded.
 * `upcoming` is sorted by date, and so are all three results.
 */
export function splitUpcoming<T extends ReleaseItem>(upcoming: T[], cards = 4, shown = 2) {
  const featured = upcoming.filter((i) => i.trailers).slice(0, cards);
  for (const i of upcoming) if (featured.length < cards && !i.trailers) featured.push(i);
  const rest = upcoming.filter((i) => !featured.includes(i));
  const listedEmpty = new Set(
    rest
      .filter((i) => !i.trailers)
      .sort((a, b) => b.asked - a.asked)
      .slice(0, shown),
  );
  const order = (list: T[]) => upcoming.filter((i) => list.includes(i));
  return {
    featured: order(featured),
    rows: rest.filter((i) => i.trailers || listedEmpty.has(i)),
    folded: rest.filter((i) => !i.trailers && !listedEmpty.has(i)),
  };
}

export function countStates(items: Pick<LibraryItem, 'state'>[]): Record<'all' | LibraryState, number> {
  const counts = { all: items.length, preferred: 0, fallback: 0, unknown: 0, none: 0 };
  for (const i of items) counts[i.state] += 1;
  return counts;
}

/** `18 titles · 6 in German, 2 fallback, 10 without a trailer yet`. */
export function releaseSummary(
  items: Pick<LibraryItem, 'state'>[],
  language: string,
  upcoming: boolean,
): string {
  const c = countStates(items);
  const parts = [
    `${c.preferred} in ${language}`,
    `${c.fallback} fallback`,
    ...(c.unknown ? [`${c.unknown} language unknown`] : []),
    `${c.none} without a trailer${upcoming ? ' yet' : ''}`,
  ];
  return `${c.all.toLocaleString('en-US')} ${c.all === 1 ? 'title' : 'titles'} · ${parts.join(', ')}`;
}

/** What a trailer event means, in plain words; `source` is the display name of its provider. */
export function newTrailerNote(kind: string, source: string | undefined): string {
  const from = source ? ` from ${source}` : '';
  if (kind === 'better_language') return `Better language${from}`;
  if (kind === 'higher_quality') return `Better quality${from}`;
  if (kind === 'better_evidence') return `Language confirmed${from}`;
  return `New trailer${from}`;
}

/** The most titles one request returns. */
export const MAX_PAGE = 240;

const itemKey = (i: LibraryItem) => `${i.type}/${i.imdbId}`;

/** `items` followed by those of `more` that are not in it (the order can shift between two pages). */
export function appendItems<T extends LibraryItem>(items: T[], more: T[]): T[] {
  const seen = new Set(items.map(itemKey));
  return [...items, ...more.filter((i) => !seen.has(itemKey(i)))];
}

/**
 * The page shown again after Back, brought up to date with a reload of its first `MAX_PAGE` titles: longer lists keep
 * their tail and their cursor.
 */
export function mergeReload(shown: LibraryPageData, fresh: LibraryPageData): LibraryPageData {
  if (shown.items.length <= MAX_PAGE || shown.profile.id !== fresh.profile.id) return fresh;
  return { ...fresh, items: appendItems(fresh.items, shown.items.slice(MAX_PAGE)), next: shown.next };
}
