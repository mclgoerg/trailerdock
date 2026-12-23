import { relativeTime, sameJson } from './format.js';

export type ImpactBucket = 'preferred' | 'fallback' | 'unknown' | 'none';
export type ImpactKind = 'gain' | 'lose' | 'drop' | 'rise' | 'other';

export interface ImpactTitle {
  imdbId: string;
  type: 'movie' | 'series';
  title: string;
  poster?: string;
  kind: ImpactKind;
  from: string;
  to: string;
  fromTrailers: number;
  toTrailers: number;
  firstChanged: boolean;
}

export interface ChangeCounts {
  total: number;
  unchecked: number;
  before: Record<ImpactBucket, number>;
  after: Record<ImpactBucket, number>;
  kinds: Record<ImpactKind, number>;
  changed: number;
  examples: ImpactTitle[];
}

export interface SourceEffect {
  without: number;
  toFallback: number;
  unchecked: number;
  asked: boolean;
}

export interface PassState<R> {
  key: string;
  status: 'running' | 'done' | 'superseded' | 'failed';
  done: number;
  total: number;
  at?: number;
  result?: R;
}

export type ImpactAnswer =
  | { status: 'unaffected' }
  | { status: 'unknown'; why: 'language' | 'fallback' | 'source' | 'addon' }
  | PassState<ChangeCounts>;

export type SourceImpact = PassState<{ total: number; sources: Record<string, SourceEffect> }>;

const n = (v: number) => v.toLocaleString('en-US');
const titles = (v: number) => `${n(v)} title${v === 1 ? '' : 's'}`;

export const UNKNOWN_WHY: Record<'language' | 'fallback' | 'source' | 'addon', string> = {
  language: 'The preferred language changed.',
  fallback: 'The fallback languages change what sources are asked for.',
  source: 'A source was turned on that has not been asked with these settings.',
  addon: 'The generic addons changed.',
};

export interface Headline {
  text: string;
  tone: 'gain' | 'lose' | 'plain';
}

/** The big line of the panel: titles that gain or lose a trailer first, a changed list only when neither happens. */
export function headline(r: Pick<ChangeCounts, 'kinds' | 'changed'>): Headline[] {
  const { gain, lose } = r.kinds;
  const parts: Headline[] = [];
  if (gain) parts.push({ tone: 'gain', text: `+${titles(gain)} ${gain === 1 ? 'gets' : 'get'} a trailer` });
  if (lose)
    parts.push({ tone: 'lose', text: `${titles(lose)} ${lose === 1 ? 'loses its' : 'lose their'} trailer` });
  if (parts.length) return parts;
  return [
    {
      tone: 'plain',
      text: r.changed
        ? `${titles(r.changed)} ${r.changed === 1 ? 'changes its' : 'change their'} trailers`
        : 'No title changes',
    },
  ];
}

export function detail(r: Pick<ChangeCounts, 'kinds' | 'changed' | 'after'>, language: string): string {
  const { gain, lose, drop, rise, other } = r.kinds;
  const out = [`${n(r.after.none)} ${r.after.none === 1 ? 'has' : 'have'} none after this change.`];
  if (drop) out.push(`${n(drop)} ${drop === 1 ? 'drops' : 'drop'} from ${language} to another language.`);
  if (rise) out.push(`${n(rise)} ${rise === 1 ? 'gets' : 'get'} ${language} instead of another language.`);
  if (other && (gain || lose || drop || rise))
    out.push(`${n(other)} more ${other === 1 ? 'gets' : 'get'} a different list.`);
  if (!drop && !rise && !other && (gain || lose)) out.push('No other title changes.');
  return out.join(' ');
}

/** Share of the titles with a trailer, in whole percent. */
export const withTrailer = (b: Record<ImpactBucket, number>, total: number): number =>
  total ? Math.round(((total - b.none) / total) * 100) : 0;

export function exampleLabel(t: ImpactTitle): string {
  if (t.from !== t.to) return `${t.from} → ${t.to}`;
  if (t.fromTrailers !== t.toTrailers) return `${t.fromTrailers} → ${t.toTrailers} trailers`;
  return t.firstChanged ? 'another first trailer' : 'other trailers further down';
}

/** Nothing is said when most titles could not be checked. */
export const mostlyUnchecked = (unchecked: number, total: number): boolean => unchecked * 2 > total;

/** The lines of the "If turned off" cell: without, to a fallback, not checked. */
export function sourceCell(e: SourceEffect, total: number): [string, string, string] {
  if (!e.asked || mostlyUnchecked(e.unchecked, total)) return ['not known yet', '', ''];
  const without = e.without ? `${titles(e.without)} without` : 'no title without';
  const fallback = e.toFallback ? `${n(e.toFallback)} to a fallback` : '';
  return [without, fallback, e.unchecked ? `${n(e.unchecked)} not checked yet` : ''];
}

/** Why the numbers of a change can still move after saving. */
export function bounds(
  saved: { enabledProviders: string[]; fillMissingSeasons?: boolean },
  draft: { enabledProviders: string[]; fillMissingSeasons?: boolean },
): string[] {
  const out: string[] = [];
  if (saved.enabledProviders.some((id) => !draft.enabledProviders.includes(id)))
    out.push('Losses are at most this: sources asked only as a fallback may fill some gaps later.');
  if (draft.fillMissingSeasons && !saved.fillMissingSeasons)
    out.push('For series this is at least: season fill looks up more pages after saving.');
  return out;
}

export const checkedAt = (at: number, now: number = Date.now()): string => `checked ${relativeTime(at, now)}`;

export const progress = (p: { done: number; total: number }): string =>
  p.total ? `Checking ${n(p.done)} of ${n(p.total)} titles…` : 'Checking your index…';

/** How many settings (and the name) differ from what is saved. */
export function changeCount<S extends object>(saved: S, draft: S, renamed: boolean): number {
  const keys = new Set([...Object.keys(saved), ...Object.keys(draft)]) as Set<keyof S & string>;
  return (renamed ? 1 : 0) + [...keys].filter((k) => !sameJson(saved[k], draft[k])).length;
}

/** What follows "1 change · " in the save bar; nothing when the change cannot touch trailers. */
export function saveSummary(a: ImpactAnswer | undefined): { text: string; tone: Headline['tone'] }[] {
  if (!a || a.status === 'unaffected') return [];
  if (a.status === 'unknown') return [{ tone: 'plain', text: 'effect not known yet' }];
  if (a.status === 'running') return [{ tone: 'plain', text: 'checking the effect…' }];
  if (a.status !== 'done' || !a.result) return [];
  if (mostlyUnchecked(a.result.unchecked, a.result.total))
    return [{ tone: 'plain', text: 'effect not known yet' }];
  const { gain, lose } = a.result.kinds;
  const out: { text: string; tone: Headline['tone'] }[] = [];
  if (gain) out.push({ tone: 'gain', text: `+${titles(gain)} with a trailer` });
  if (lose) out.push({ tone: 'lose', text: `−${titles(lose)} with a trailer` });
  if (out.length) return out;
  const { changed } = a.result;
  return [{ tone: 'plain', text: changed ? `${titles(changed)} changed` : 'no title changes' }];
}
