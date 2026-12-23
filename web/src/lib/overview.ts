/** Pure helpers of the Insights overview. */
import { GAP_KIND_LABEL, type GapItem, type GapKind } from './gaps.js';

/** Shares of one title type: preferred, fallback, language unknown, and what is left. */
export function typeShares(results: Record<string, number>) {
  const total = Object.values(results).reduce((a, b) => a + b, 0);
  const share = (key: string) => (total ? (results[key] ?? 0) / total : 0);
  const preferred = share('preferred');
  const fallback = share('fallback');
  const unknown = share('language-unknown');
  return {
    total,
    preferred,
    fallback,
    unknown,
    none: total ? Math.max(0, 1 - preferred - fallback - unknown) : 0,
  };
}

/** Allow where a trailer of unknown language is stored (unless the profile allows it anyway), else mute. */
export function mostAskedAction(
  g: Pick<GapItem, 'kind' | 'unknownFile' | 'allowUnknown'>,
  lastResort: boolean,
): 'allow' | 'undo' | 'mute' {
  if (lastResort || !(g.kind === 'language_unknown' || g.unknownFile)) return 'mute';
  return g.allowUnknown ? 'undo' : 'allow';
}

export const mostAskedReason = (kind: GapKind): string =>
  kind === 'no_ids'
    ? 'No source knows it yet'
    : kind === 'nothing_found'
      ? 'No source has one'
      : GAP_KIND_LABEL[kind];
