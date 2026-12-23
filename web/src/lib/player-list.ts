/** Pure helpers of the player's trailer list: labels, the info line, which trailer plays now and which one next. */
import { qualityLabel } from './format.js';
import { languageName } from './lang.js';

/** The parts of a served trailer the helpers read. */
export interface ListItem {
  title: string;
  url: string;
  season?: number;
  language?: string;
  source?: string;
  height?: number;
  key?: string;
  container?: 'hls' | 'mp4' | 'webm';
}

/** The kind and number in a stream name (`S1 · Preview · EN · Filmstarts` → `Preview`). */
function kindOf(name: string): string {
  const [first = '', second = ''] = name.split(' · ').filter((p) => !/^S\d+$/.test(p));
  // A name without a kind starts with the language code.
  return first && second && !/^(?:[A-Z]{2,3}|\?\?)$/.test(first) ? first : 'Trailer';
}

/** The words under each thumbnail: the season, plus the kind where one season has several. */
export function itemLabels(items: ListItem[]): string[] {
  const perSeason = new Map<number, number>();
  for (const i of items)
    if (i.season !== undefined) perSeason.set(i.season, (perSeason.get(i.season) ?? 0) + 1);
  return items.map((i) => {
    if (i.season === undefined) return kindOf(i.title);
    return perSeason.get(i.season)! > 1 ? `Season ${i.season} · ${kindOf(i.title)}` : `Season ${i.season}`;
  });
}

export const itemLanguage = (item: Pick<ListItem, 'language'>): string =>
  !item.language || item.language === '??' ? 'Language unknown' : languageName(item.language.toLowerCase());

/** `Season 1 preview · English · Filmstarts · 720p` */
export function infoLine(item: ListItem): string {
  const kind = kindOf(item.title);
  return [
    item.season === undefined ? kind : `Season ${item.season} ${kind.toLowerCase()}`,
    itemLanguage(item),
    item.source,
    item.height ? qualityLabel(item.height) : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Without `expire=`, which a provisional answer changes on every build. */
const stable = (url: string): string => url.replace(/([?&])expire=\d+&?/, '$1').replace(/[?&]$/, '');

/** Where the trailer that was opened is in the list; -1 when the answer served now does not hold it. */
export function findItem(items: ListItem[], opened: { url: string; key?: string }): number {
  const exact = items.findIndex((i) => i.url === opened.url);
  if (exact >= 0) return exact;
  const keyed = opened.key ? items.findIndex((i) => i.key === opened.key) : -1;
  return keyed >= 0 ? keyed : items.findIndex((i) => stable(i.url) === stable(opened.url));
}

/**
 * What plays after the current trailer left the list: the next one of the old order that is still there, else the one
 * before it, else whatever the new list starts with. -1 when the new list is empty.
 */
export function afterRemoval(before: ListItem[], current: number, after: ListItem[]): number {
  const order = [...before.slice(current + 1), ...before.slice(0, Math.max(0, current)).reverse()];
  for (const old of order) {
    const at = after.findIndex((i) => (old.key ? i.key === old.key : i.url === old.url));
    if (at >= 0) return at;
  }
  return after.length ? 0 : -1;
}

/** The arrows stay with the video's own controls (seek) and with anything that takes text or a value. */
export function arrowStep(e: {
  key: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  target: { tagName?: string; type?: string } | null;
}): -1 | 0 | 1 {
  if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return 0;
  const tag = e.target?.tagName;
  if (tag === 'VIDEO' || tag === 'SELECT' || tag === 'TEXTAREA') return 0;
  if (tag === 'INPUT' && e.target?.type !== 'checkbox') return 0;
  return e.key === 'ArrowLeft' ? -1 : e.key === 'ArrowRight' ? 1 : 0;
}

/** Said after "Other language", once the answer was rebuilt: what became of the trailer. */
export function languageMarked(stillServed: boolean, pinned: boolean): string {
  if (!stillServed) return 'Marked. Its language is no longer trusted, so it is left out.';
  return pinned
    ? 'Marked. It still plays first because you chose that, listed as language unknown.'
    : 'Marked. It is now listed as language unknown.';
}
