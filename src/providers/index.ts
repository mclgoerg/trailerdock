import { providerBase, type Env } from '../config/env.js';
import { baseLanguage } from '../selection/language.js';
import { createUpstreams, type Upstreams } from '../net/upstreams.js';
import { createArdProvider } from './ard.js';
import { createComingsoonProvider } from './comingsoon.js';
import { createEcarteleraProvider } from './ecartelera.js';
import { createFilmwebProvider } from './filmweb.js';
import { createItunesProvider } from './itunes.js';
import { createKinodeProvider } from './kinode.js';
import { createMediathekProvider } from './mediathek.js';
import { createMoviejonesProvider } from './moviejones.js';
import { createPlexProvider } from './plex.js';
import { createAppleTvProvider } from './apple-tv.js';
import { createMubiProvider } from './mubi.js';
import { createStremioAddonProvider } from './stremio-addon.js';
import type { TrailerProvider } from './types.js';
import { createWebediaProvider } from './webedia.js';

interface ProviderInfo {
  id: string;
  label: string;
  kind: TrailerProvider['kind'];
  requiresEnv: string[];
  languages?: readonly string[] | 'all';
  countries?: readonly string[];
  /** False when a required environment value is missing; the provider is then never run. */
  available: boolean;
  reason?: string;
}

export interface Registry {
  /** Providers that can run (required env present). */
  providers: TrailerProvider[];
  /** All known providers, including unavailable ones, for the UI. */
  info: ProviderInfo[];
}

/** The classic direct providers (the generic addon is opt-in). */
export const DEFAULT_ENABLED_PROVIDERS = ['apple-tv', 'webedia', 'mubi'];

/**
 * Languages (base codes) of the classic providers where they are not `all`: Webedia only has sites for these. A test keeps
 * both tables equal to each provider's `languages`.
 */
export const CLASSIC_PROVIDER_LANGUAGES: Record<string, readonly string[] | 'all'> = {
  'apple-tv': 'all',
  webedia: ['fr', 'de', 'es', 'pt', 'tr'],
  mubi: 'all',
};

/**
 * Languages (base codes) of the providers added in the providers round, so that a profile gets exactly those that can
 * deliver its language (`all`: asked per language). Plex/IVA localizes only these six (checked 2026-12-22): a request in
 * another language answers with the same English extras.
 */
export const ROUND_PROVIDER_LANGUAGES: Record<string, readonly string[] | 'all'> = {
  plex: ['de', 'fr', 'es', 'it', 'nl', 'en'],
  itunes: 'all',
  comingsoon: ['it'],
  filmweb: ['pl'],
  ecartelera: ['es'],
  moviejones: ['de', 'en'],
  kinode: ['de', 'en'],
  mediathek: ['de'],
  ard: ['de'],
};

/** Every provider id the registry offers (a test keeps this equal to the registry). */
export const PROVIDER_IDS: readonly string[] = [
  ...Object.keys(CLASSIC_PROVIDER_LANGUAGES),
  ...Object.keys(ROUND_PROVIDER_LANGUAGES),
  'stremio-addon',
];

/**
 * Providers that support a language but are not on by default for it. moviejones.de and kino.de also carry English originals,
 * but they are German portals: English profiles had 0 wins from them in 79 runs, so they stay an opt-in there.
 */
const OPT_IN_LANGUAGES: Record<string, readonly string[]> = { moviejones: ['en'], kinode: ['en'] };

/** The providers that support a language but are off by default for it (their presence does not make a list "edited"). */
export const optInProvidersFor = (language: string): string[] => {
  const base = baseLanguage(language);
  return Object.entries(OPT_IN_LANGUAGES)
    .filter(([, languages]) => languages.includes(base))
    .map(([id]) => id);
};

/** The default provider set for a profile language: every classic and newer provider that covers it (opt-ins excluded). */
export function defaultProvidersFor(language: string): string[] {
  const base = baseLanguage(language);
  return Object.entries({ ...CLASSIC_PROVIDER_LANGUAGES, ...ROUND_PROVIDER_LANGUAGES })
    .filter(
      ([id, languages]) =>
        (languages === 'all' || languages.includes(base)) && !OPT_IN_LANGUAGES[id]?.includes(base),
    )
    .map(([id]) => id);
}

/** Registering a provider means adding one entry here; selection and output need no change. */
export function buildRegistry(env: Env, upstreams: Upstreams = createUpstreams()): Registry {
  const webediaBase = env.PROVIDER_BASE_OVERRIDE_WEBEDIA;
  const all: TrailerProvider[] = [
    createAppleTvProvider({
      base: providerBase(env, 'APPLE', 'https://tv.apple.com'),
      limiter: upstreams.apple,
      cdnLimiter: upstreams['apple-cdn'],
    }),
    createWebediaProvider({ baseOverride: webediaBase, limiter: upstreams.webedia }),
    createMubiProvider({ base: providerBase(env, 'MUBI', 'https://api.mubi.com'), limiter: upstreams.mubi }),
    createPlexProvider({ limiter: upstreams.plex }),
    createItunesProvider({ limiter: upstreams.itunes }),
    createComingsoonProvider({ limiter: upstreams.comingsoon }),
    createFilmwebProvider({ limiter: upstreams.filmweb }),
    createEcarteleraProvider({ limiter: upstreams.ecartelera }),
    createMoviejonesProvider({ limiter: upstreams.moviejones }),
    createKinodeProvider({ limiter: upstreams.kinode }),
    createMediathekProvider({ limiter: upstreams.mediathek }),
    createArdProvider({ limiter: upstreams.mediathek }),
    createStremioAddonProvider({ limiter: upstreams.addon }),
  ];
  const missing = (p: TrailerProvider) =>
    (p.requiresEnv ?? []).filter((name) => !(env as unknown as Record<string, unknown>)[name]);
  const info = all.map((p): ProviderInfo => {
    const absent = missing(p);
    return {
      id: p.id,
      label: p.label,
      kind: p.kind,
      requiresEnv: p.requiresEnv ?? [],
      languages: p.languages,
      countries: p.countries,
      available: absent.length === 0,
      reason: absent.length ? `${absent.join(', ')} not set` : undefined,
    };
  });
  return { providers: all.filter((p) => missing(p).length === 0), info };
}
