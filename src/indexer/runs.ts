import type { IndexedRun } from '../answer.js';
import type { Registry } from '../providers/index.js';
import type { Candidate, MediaType } from '../providers/types.js';
import { unsupportedNote, wantedLanguages, type ProviderOutcome } from '../resolve.js';
import type { Settings } from '../settings/schema.js';
import { languageKey, type CandidateRow } from './store.js';

/**
 * Rows stored before the final polish round (2026-12-22) carry `url-code`/`provider-default` evidence for MUBI files, which only have a
 * market code (MUBI's own provider and generic addons listing a `trailers.mubicdn.net` file): they count as `market-code` without
 * waiting for the title's next refresh.
 */
const isMubiFile = (c: Candidate): boolean => {
  if (c.providerId === 'mubi') return true;
  try {
    return !!c.url && new URL(c.url).hostname === 'trailers.mubicdn.net';
  } catch {
    return false;
  }
};

function withCurrentEvidence(outcome: ProviderOutcome): ProviderOutcome {
  const stale = (c: Candidate): boolean =>
    isMubiFile(c) && c.audio.some((a) => a.evidence === 'url-code' || a.evidence === 'provider-default');
  if (!outcome.candidates.some(stale)) return outcome;
  return {
    ...outcome,
    candidates: outcome.candidates.map((c) =>
      stale(c)
        ? {
            ...c,
            audio: c.audio.map((a) =>
              a.evidence === 'url-code' || a.evidence === 'provider-default'
                ? { ...a, evidence: 'market-code' as const }
                : a,
            ),
          }
        : c,
    ),
  };
}

/**
 * The provider runs a profile's answer is built from: for every enabled direct provider the stored outcome for the
 * languages it supports. `missing` lists non-fallback providers without a stored outcome (never indexed with these
 * settings): the answer is incomplete until the indexer fetched them.
 */
export function runsFor(
  settings: Settings,
  type: MediaType,
  rows: CandidateRow[],
  registry: Pick<Registry, 'providers'>,
): { runs: IndexedRun[]; missing: string[] } {
  const wanted = wantedLanguages(settings, type);
  const runs: IndexedRun[] = [];
  const missing: string[] = [];
  for (const provider of registry.providers) {
    if (provider.kind !== 'direct' || !settings.enabledProviders.includes(provider.id)) continue;
    const meta = { id: provider.id, label: provider.label, kind: provider.kind };
    const supported = wanted.filter((l) => provider.supports(l, type));
    if (!supported.length) {
      runs.push({ provider: meta, skipped: unsupportedNote(provider, wanted, type) });
      continue;
    }
    const key = languageKey(supported);
    const row = rows.find((r) => r.providerId === provider.id && r.languages === key);
    if (row)
      runs.push({
        provider: meta,
        languages: supported,
        outcome: withCurrentEvidence(row.outcome),
      });
    else if (provider.fallback || provider.fragile)
      // Fallback and bot-protected sources run for requested titles only: no row is not a hole.
      runs.push({ provider: meta, skipped: 'not fetched (fallback or interactive-only source)' });
    else {
      runs.push({ provider: meta, languages: supported });
      missing.push(provider.id);
    }
  }
  return { runs, missing };
}
