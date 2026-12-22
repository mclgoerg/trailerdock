import type { Candidate } from '../providers/types.js';
import { parseLabel, type LabelKind } from './label.js';

/** Trailer, then final trailer, teaser, clip: the order in which one trailer per season is chosen. */
const KIND_ORDER: Record<LabelKind | Candidate['kind'], number> = {
  trailer: 0,
  final: 1,
  teaser: 2,
  clip: 3,
  other: 4,
};

export const kindOrder = (kind: LabelKind | Candidate['kind']): number => KIND_ORDER[kind];

/** Kind rank of a source title; a title without a recognisable kind counts as a trailer. */
const titleKindRank = (title: string | undefined): number => kindOrder(parseLabel(title).kind ?? 'trailer');

/**
 * At most `limit` of the seasons (sorted ascending, 0 = series-level): the series-level one always stays, the rest of the slots go
 * half to the earliest and half to the latest seasons.
 */
export function spreadSeasons(seasons: number[], limit: number): number[] {
  if (seasons.length <= limit) return seasons;
  const numbered = seasons.filter((s) => s > 0);
  const level = seasons.includes(0);
  const slots = limit - (level ? 1 : 0);
  const early = Math.ceil(slots / 2);
  const late = slots - early;
  return [
    ...(level ? [0] : []),
    ...numbered.slice(0, early),
    ...(late > 0 ? numbered.slice(-late) : []),
  ].filter((s, i, all) => all.indexOf(s) === i);
}

export interface SeasonPick<T> {
  /** At most one item per season (series-level counts as one), in input order, at most `limit` of them. */
  primary: T[];
  /** The other items, best of each season first; they only fill what the limit leaves free. */
  spare: T[];
}

/**
 * One item per season for series: the best of each season (by `rank`, lower is better; ties keep the input order), with
 * the series-level one (no season) always kept. Over the limit, the earliest and the latest seasons are kept so that
 * both the spoiler-safe and the latest-first order have what they start with.
 */
export function pickPerSeason<T>(
  items: T[],
  options: { title: (item: T) => string | undefined; rank?: (item: T) => number; limit: number },
): SeasonPick<T> {
  const groups = new Map<number, { item: T; index: number; rank: number }[]>();
  for (const [index, item] of items.entries()) {
    const season = parseLabel(options.title(item)).season ?? 0;
    const entry = { item, index, rank: options.rank?.(item) ?? titleKindRank(options.title(item)) };
    const group = groups.get(season);
    if (group) group.push(entry);
    else groups.set(season, [entry]);
  }
  for (const group of groups.values()) group.sort((a, b) => a.rank - b.rank || a.index - b.index);

  let seasons = [...groups.keys()].sort((a, b) => a - b);
  if (seasons.length > options.limit) {
    seasons = spreadSeasons(seasons, options.limit);
  }
  const chosen = new Set(seasons);
  const primary = seasons
    .map((s) => groups.get(s)![0]!)
    .sort((a, b) => a.index - b.index)
    .map((e) => e.item);
  const spare = [...groups.entries()]
    .sort(([a], [b]) => a - b)
    .flatMap(([season, group]) => (chosen.has(season) ? group.slice(1) : group))
    .map((e) => e.item);
  return { primary, spare };
}
