import { baseLanguage } from '../selection/language.js';

/**
 * The default provider set of a language before the multi-language fixes (2026-12-22): the classic three for every language
 * plus the newer providers by language, Plex for all of them. Only the one-time migration compares stored settings with it
 * (a profile that still has exactly this list never chose its providers and gets the new defaults).
 */
const LEGACY_ROUND: Record<string, readonly string[] | 'all'> = {
  plex: 'all',
  itunes: 'all',
  comingsoon: ['it'],
  filmweb: ['pl'],
  ecartelera: ['es'],
  moviejones: ['de', 'en'],
  kinode: ['de', 'en'],
  mediathek: ['de'],
  ard: ['de'],
};

export function legacyDefaultProviders(language: string): string[] {
  const base = baseLanguage(language);
  return [
    'apple-tv',
    'webedia',
    'mubi',
    ...Object.entries(LEGACY_ROUND)
      .filter(([, languages]) => languages === 'all' || languages.includes(base))
      .map(([id]) => id),
  ];
}
