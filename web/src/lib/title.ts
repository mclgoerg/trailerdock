/** Pure helpers of the title page: why a stored trailer is not served, and the index facts in words. */
import { languageName } from './lang.js';

const name = (tag: string): string => (tag === '?' ? 'another language' : languageName(tag.split('-')[0]!));
const season = (n: string | undefined): string => (n ? `Season ${n}` : 'The whole series');

/** The selection's decision reasons (`src/selection/select.ts`) in plain words; an unknown one is shown as it is. */
const REASONS: [RegExp, (m: RegExpExecArray, own: string) => string][] = [
  [/^hidden by you$/, () => 'Same trailer as one you hid'],
  [/^marked by you: not this title/, () => 'You marked it: not this title'],
  [/^copy of one marked by you: not this title/, () => 'Same trailer as one you marked: not this title'],
  [/^marked by you: other language/, () => 'You marked its language as wrong'],
  [/^copy of one marked by you: other language/, () => 'Same trailer as one you marked: other language'],
  [/^(no language information|language unknown)/, () => 'No source states the language'],
  [/YouTube/, () => 'Only on YouTube: it cannot be played directly'],
  [/^multi-audio, default (\S+), not trimmable/, (m) => `Starts in ${name(m[1]!)} and cannot be switched`],
  [/^language not available/, () => 'None of your languages'],
  [/^language .* not wanted/, (_, own) => `${own} is not one of your languages`],
  [/^fallback language (\S+) disabled/, (m) => `In ${name(m[1]!)}, and fallback is off`],
  [
    /better language evidence than a market code/,
    () => 'Language only guessed from the market; a better source won',
  ],
  [/^duplicate of/, () => 'Same trailer as one already listed'],
  [
    /^language (\S+) not needed \((\S+) available\)/,
    (m) => `In ${name(m[1]!)}; ${name(m[2]!)} trailers exist`,
  ],
  [
    /^(?:season (\d+)|the series) has a trailer in (\S+)/,
    (m) => `${season(m[1])} has a trailer in ${name(m[2]!)}`,
  ],
  [
    /^the series has trailers in (\S+): no series-level (\S+) fill/,
    (m) => `For the whole series in ${name(m[2]!)}; ${name(m[1]!)} trailers exist`,
  ],
  [/^season (\d+) already has a fill trailer/, (m) => `Season ${m[1]} already has one`],
  [/^over limit \(maxTrailers\w*=(\d+)\)/, (m) => `The list is full (${m[1]} trailers)`],
  [/^over limit \(a pinned/, () => 'The pinned trailer took its place'],
  [
    /^over limit \(no place left/,
    () => 'Marked, but the list is full. Hide one, or allow more trailers in Settings',
  ],
  [/^source is off/, () => 'Marked, but its source is off or was asked for other languages'],
  [/^over limit \(a trailer you added/, () => 'A trailer you added took its place'],
  [
    /^(?:season (\d+)|series) already has a trailer, no free slot/,
    (m) => `${season(m[1])} already has a trailer, and the list is full`,
  ],
];

/** `language` is the trailer's own language tag (`??` when unknown). */
export function plainReason(reason: string, language: string | null): string {
  const own = language && language !== '??' ? name(language) : 'This language';
  for (const [pattern, text] of REASONS) {
    const match = pattern.exec(reason);
    if (match) return text(match, own);
  }
  return reason;
}

const day = (ts: number | string, now: number): string => {
  const date = new Date(ts);
  return date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(date.getUTCFullYear() === new Date(now).getUTCFullYear() ? {} : { year: 'numeric' }),
    timeZone: 'UTC',
  });
};

/** `21 Dec`, or `17 Apr 2011` outside the current year. */
export const shortDate = (ts: number | string, now = Date.now()): string => day(ts, now);

/** `21 Dec`, or `21 Dec to 22 Dec` when the sources were asked on different days. */
export function dateSpan(from: number, to: number, now = Date.now()): string {
  const [a, b] = [day(from, now), day(to, now)];
  return a === b ? a : `${a} to ${b}`;
}

export function nextCheck(
  facts: { queued: boolean; nextRefresh: number | null; freshUntil: number | null },
  now = Date.now(),
): string {
  if (facts.queued) return 'Waiting in line';
  if (facts.nextRefresh) return facts.nextRefresh <= now ? 'Due now' : day(facts.nextRefresh, now);
  if (!facts.freshUntil) return 'At the next request';
  return facts.freshUntil <= now ? 'At the next request' : `When asked after ${day(facts.freshUntil, now)}`;
}

/** Said instead of "no trailer" when the person's hides are why nothing is served. */
export const ALL_HIDDEN = 'You hid every trailer that could be served.';

/** Why nothing is served for a title with hidden trailers, from what "Found, not used" lists. */
export function hiddenSentence(
  found: {
    marks?: string[];
    gone?: boolean;
    playable: boolean;
    language: string | null;
    reason: string | null;
  }[],
): string {
  if (found.some((f) => f.marks && !f.gone))
    return 'Nothing is served: you hid or marked trailers of this title.';
  if (found.some((f) => f.playable && f.language === '??' && !blockedCopy(f.reason)))
    return 'Nothing is served since you hid trailers. One of unknown language is listed below.';
  return ALL_HIDDEN;
}

/** The text of an empty "Found, not used". */
export function nothingFound(indexed: boolean, served: number, hidden: number): string {
  if (!indexed) return 'Nothing has been looked up yet.';
  if (hidden) {
    const yours = `the ${hidden === 1 ? 'one' : hidden} you hid`;
    return served
      ? `Everything the sources have is in the list above, or among ${yours}.`
      : `The only trailers that could be listed here are ${yours}.`;
  }
  return served
    ? 'Everything the sources have is in the list above.'
    : 'The sources have no trailer for this title.';
}

type MarkedRow = {
  marks?: ('wrong-language' | 'wrong-title')[];
  used: boolean;
  served?: boolean;
  gone?: boolean;
  reason: string | null;
};

/** What a row with a "Not this title" or "Other language" mark says. */
export function markText(row: MarkedRow): string {
  const hid = row.reason === 'hidden by you' ? ', and you hid it' : '';
  if (row.marks?.includes('wrong-title')) return `You marked it: not this title${hid}`;
  const said = `You marked its language as wrong${hid}`;
  return row.served ? `${said}. Still served, as language unknown` : said;
}

/** A copy of a hidden or "Not this title" trailer: "Use it anyway" would do nothing for it. */
export const blockedCopy = (reason: string | null): boolean =>
  reason === 'hidden by you' || !!reason?.startsWith('copy of one marked by you: not this title');

/**
 * Said instead of "no source states its language" when the trailer that plays first is unknown because a person marked it;
 * undefined otherwise.
 */
export function markedSentence(
  first: { key?: string; source: string } | undefined,
  wrongLanguage: string[] | undefined,
): string | undefined {
  if (!first?.key || !wrongLanguage?.includes(first.key)) return undefined;
  return `You marked the language of the ${first.source} trailer as wrong, so it is served as language unknown.`;
}
