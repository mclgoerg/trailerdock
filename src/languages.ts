import { defaultCoreFor } from './providers/tier.js';
import { defaultProvidersFor, optInProvidersFor, type Registry } from './providers/index.js';
import type { MediaType } from './providers/types.js';
import { formatTag, matchLanguage, parseTag } from './selection/language.js';

/**
 * What TrailerDock can do for a language, computed from the provider registry: which providers answer for the tag (their
 * own `supports()`), how they know the audio language, and a level. The Settings page groups the picker with it and shows
 * the hint, so a language nobody serves is not offered as if it worked.
 */

export type CoverageLevel = 'well' | 'partial' | 'limited' | 'none';

/** How a provider knows the language of a trailer: `track` is verified audio, `market-code` a guess. */
export type Evidence = 'track' | 'label' | 'market-code';

const EVIDENCE: Record<string, Evidence> = {
  'apple-tv': 'track',
  itunes: 'track',
  mubi: 'market-code',
  plex: 'label',
  webedia: 'label',
  comingsoon: 'label',
  filmweb: 'label',
  ecartelera: 'label',
  moviejones: 'label',
  kinode: 'label',
  mediathek: 'label',
  ard: 'label',
};

const EVIDENCE_TEXT: Record<Evidence, string> = {
  track: 'audio tracks',
  label: 'labels',
  'market-code': 'market file, audio not verified',
};

/**
 * Languages whose results were measured on a live instance (research/multilang-check, 2026-12-22): the share of titles with a
 * trailer in the language and the trailers per title. Everything else is judged by the sources alone. A regional tag counts as
 * measured when its dialect is: `es-MX` is not covered by `es` (Spain), `pt` is not covered by `pt-BR`.
 */
const MEASURED: Record<string, CoverageLevel> = {
  de: 'well',
  en: 'well',
  fr: 'well',
  es: 'well',
  it: 'well',
  'pt-BR': 'well',
  pl: 'partial',
  ja: 'partial',
};

export interface CoverageSource {
  id: string;
  label: string;
  evidence: Evidence;
  /** Core: an answer waits for this source by default. */
  core: boolean;
  types: MediaType[];
}

export interface Coverage {
  tag: string;
  level: CoverageLevel;
  sources: CoverageSource[];
  /** The provider set a profile in this language starts with. */
  defaultProviders: string[];
  /** Sources that support the language but are off by default (not an edit when present in a list). */
  optIn: string[];
  hint: string;
}

function measuredLevel(tag: string): CoverageLevel | undefined {
  const parsed = parseTag(tag);
  if (!parsed) return undefined;
  for (const [entry, level] of Object.entries(MEASURED)) {
    const match = matchLanguage(tag, entry);
    // `pt` must not take `pt-BR`'s measurement: the entry's region has to be named by the tag.
    if ((match === 'exact' || match === 'base') && (parsed.region || !parseTag(entry)?.region)) return level;
  }
  return undefined;
}

const sentence = (sources: CoverageSource[], defaults: string[]): string => {
  // A source that supports the language but is not on by default says so (the German portals for English).
  const parts = sources.map(
    (s) => `${s.label} (${EVIDENCE_TEXT[s.evidence]}${defaults.includes(s.id) ? '' : ', off by default'})`,
  );
  return `Sources: ${parts.join(', ')}.`;
};

export function languageCoverage(registry: Registry, language: string): Coverage | null {
  const parsed = parseTag(language);
  if (!parsed) return null;
  const tag = formatTag(parsed);
  const core = new Set(defaultCoreFor(tag));
  const sources: CoverageSource[] = [];
  for (const p of registry.providers) {
    // Generic addons are the user's own sources; the discovery providers never return playable trailers.
    if (p.kind !== 'direct' || p.id === 'stremio-addon') continue;
    const types = (['movie', 'series'] as const).filter((type) => p.supports(tag, type));
    if (!types.length) continue;
    sources.push({
      id: p.id,
      label: p.label,
      evidence: EVIDENCE[p.id] ?? 'label',
      core: core.has(p.id),
      types: [...types],
    });
  }
  // Verified sources first: a market-code guess is listed last.
  sources.sort((a, b) => Number(a.evidence === 'market-code') - Number(b.evidence === 'market-code'));
  // iTunes previews come from the same stores as Apple TV: not a second opinion on the language.
  const known = new Set(
    sources.filter((s) => s.evidence !== 'market-code' && s.id !== 'itunes').map((s) => s.id),
  );
  const level: CoverageLevel =
    measuredLevel(tag) ?? (known.size >= 2 ? 'partial' : sources.length ? 'limited' : 'none');
  const hint =
    level === 'none'
      ? 'No source delivers this language, so profiles in it get no trailers.'
      : `${sentence(sources, defaultProvidersFor(tag))}${
          level === 'limited' || level === 'partial'
            ? ' Most foreign films have no trailer in this language; consider turning on the fallback to the original language.'
            : ''
        }`;
  return {
    tag,
    level,
    sources,
    defaultProviders: defaultProvidersFor(tag),
    optIn: optInProvidersFor(tag),
    hint,
  };
}
