import { baseLanguage } from '../selection/language.js';

/**
 * Which sources an answer depends on. An answer is final once every *core* provider of the profile that ran has completed
 * (found something, found nothing, or confirmed the title is absent). Everything else is *optional*: a source that is
 * missing, paused, out of budget, timed out or only partly answered never makes an answer provisional, adds no short
 * `expire=` and causes no early re-ask; it is tried again whenever the title is refreshed anyway.
 *
 * The core set depends on the profile language (the table below) and can be changed per profile (`coreOverrides` in the
 * settings holds only the deviations from the table, so a language change brings the new language's defaults unless a
 * provider was set explicitly). JustWatch's id fallback and the generic Stremio addons are never core by default.
 */

/** The core set for every language the table does not list. */
export const CORE_DEFAULT: readonly string[] = ['apple-tv'];

/**
 * Core providers by base language: the sources that deliver the language's own audio for most titles. A provider that does
 * not support a language (or that only runs for requested titles, like Webedia and the title-search portals) is simply not
 * asked, which never makes an answer provisional. Plex/IVA is core only where it localizes (de fr es it nl en); MUBI only
 * where its dubs were the unique wins (de, pt).
 */
export const CORE_BY_LANGUAGE: Readonly<Record<string, readonly string[]>> = {
  de: ['apple-tv', 'plex', 'mubi', 'webedia'], // Filmstarts
  en: ['apple-tv', 'plex'],
  fr: ['apple-tv', 'plex', 'webedia'], // AlloCiné
  es: ['apple-tv', 'plex', 'webedia'], // SensaCine
  it: ['apple-tv', 'plex'],
  nl: ['apple-tv', 'plex'],
  pl: ['apple-tv', 'filmweb'],
  pt: ['apple-tv', 'mubi', 'webedia'], // AdoroCinema (pt-BR)
  tr: ['apple-tv', 'webedia'], // Beyazperde
  ja: ['apple-tv'],
};

export const defaultCoreFor = (language: string): readonly string[] =>
  CORE_BY_LANGUAGE[baseLanguage(language)] ?? CORE_DEFAULT;

/** What decides the core set of a profile: its language and the providers set explicitly (true = core, false = optional). */
export interface CoreSettings {
  preferredLanguage: string;
  coreOverrides?: Readonly<Record<string, boolean>>;
}

/** The effective core providers of a profile. */
export function coreProviders(settings: CoreSettings): ReadonlySet<string> {
  const core = new Set(defaultCoreFor(settings.preferredLanguage));
  for (const [id, on] of Object.entries(settings.coreOverrides ?? {})) {
    if (on) core.add(id);
    else core.delete(id);
  }
  return core;
}

/** Keeps only the deviations from the language's defaults (an override that equals the default is not stored). */
export function normalizeCoreOverrides(
  language: string,
  overrides: Readonly<Record<string, boolean>> = {},
): Record<string, boolean> {
  const defaults = new Set(defaultCoreFor(language));
  return Object.fromEntries(Object.entries(overrides).filter(([id, on]) => on !== defaults.has(id)));
}
