import type { Http } from '../net/http.js';

export type MediaType = 'movie' | 'series';

export interface ExternalIds {
  imdbId: string;
  /** Wikidata item id (no longer filled: the id map has no Wikidata ids). */
  wikidataId?: string;
  title?: string;
  /** Known titles (labels, Cinemeta), used for exact title matching in the Apple fallback. */
  titles: string[];
  year?: number;
  /** ISO 639-1 code of the original language: the id map (Wikidata P364), else TMDB, else a guess from Cinemeta's country. */
  originalLanguage?: string;
  /** Where `originalLanguage` came from; `cinemeta-country` is a guess (a co-production may be in another language). */
  originalLanguageSource?: 'tmdb' | 'idmap' | 'cinemeta-country';
  /** TMDB and the id map (Wikidata P364) name different original languages; the id map's is used and the conflict is logged. */
  originalLanguageConflict?: { tmdb: string; idmap: string };
  /** `YYYY-MM-DD`. */
  released?: string;
  apple?: { id: string; kind: 'movie' | 'show'; source: 'idmap' | 'search' | 'override' };
  allocine?: string;
  allocineSeries?: string;
  mubi?: string;
  /** iTunes store id (Wikidata P6398). */
  itunes?: string;
  /** ComingSoon.it film / series id (Wikidata P7132 / P11871). */
  comingsoon?: string;
  comingsoonSeries?: string;
  /** Filmweb id (Wikidata P5032). */
  filmweb?: string;
  tmdbId?: string;
  rottenTomatoes?: string;
  /** From the id map. */
  tvdbId?: string;
  tvmazeId?: string;
  /** Localized titles by base language (TMDB translations). */
  localTitles?: Record<string, string>;
}

export interface DecisionEvent {
  level: 'info' | 'warn';
  providerId?: string;
  message: string;
}

interface ProviderOptions {
  /** Base URLs of generic Stremio trailer addons (settings of the profile). */
  addonUrls: string[];
}

/** One generic addon's run inside the addon provider, kept in the history for the per-addon stats. */
export interface AddonRun {
  /** Host only: the path can carry a personal token. */
  host: string;
  status: 'ok' | 'failed' | 'timeout';
  durationMs: number;
  /** Entries that are directly playable (mp4/m3u8/webm). */
  direct: number;
  /** Entries that are YouTube ids or links only. */
  youtube: number;
}

export interface LookupContext {
  imdbId: string;
  type: MediaType;
  ids: ExternalIds;
  /** Ordered wanted languages (preferred first, fallbacks only when enabled). */
  languages: string[];
  http: Http;
  log: (event: DecisionEvent) => void;
  /**
   * A provider calls this when part of its answer is missing (failed sub-requests). The answer is then cached with
   * a short TTL; a provider that got nothing at all throws instead.
   */
  partial: (reason: string) => void;
  signal: AbortSignal;
  options: ProviderOptions;
  /**
   * Series only: seasons without a trailer in the preferred language are filled from the original and fallback languages,
   * so a provider that picks pages per language (Webedia) also wants the original-language ones.
   */
  fillMissingSeasons?: boolean;
  /** Reports one generic addon's run (stats in Settings). */
  addonRun?: (run: AddonRun) => void;
}

export interface AudioInfo {
  /** BCP-47 as given by the source, e.g. `de`, `de-DE`, `pt-BR`. */
  lang: string;
  /**
   * `market-code` is the weakest: the language is guessed from a market code in a file name (MUBI), which names the storefront,
   * not the audio. `unknown` never counts.
   */
  evidence: 'track' | 'label' | 'url-code' | 'provider-default' | 'market-code' | 'unknown';
  isDefault?: boolean;
  isAudioDescription?: boolean;
}

export interface HlsInfo {
  multiAudio: boolean;
  /** Language that plays by default in the source master. */
  defaultLang?: string;
  /**
   * Normalized audio tags the master can be trimmed to, per preferred quality (`2160`, `1080`, `720`,
   * `best-compatible`): the rewrite succeeded and neither the master nor the probed media playlist has DRM.
   * A cap can leave no variant, so trimmability depends on the profile's quality.
   */
  trimmable: Record<string, string[]>;
  /** The master offers plain AVC + AAC variants (needed for `best-compatible`). */
  avc: boolean;
  /** Source master URL, fetched again when `/hls/:token.m3u8` is served. */
  masterUrl: string;
}

export interface Candidate {
  /** Stable hash of provider + source url/id. */
  id: string;
  providerId: string;
  title?: string;
  /** Short source name for titles, e.g. `Apple TV`, `Filmstarts`. */
  sourceLabel?: string;
  description?: string;
  kind: 'trailer' | 'teaser' | 'clip' | 'other';
  url?: string;
  ytId?: string;
  container?: 'mp4' | 'hls' | 'webm';
  height?: number;
  /** Set only when the source delivers something other than AVC (Filmweb: VP9, HEVC); `best-compatible` ranks it last. */
  codec?: 'vp9' | 'hevc' | 'av1';
  durationSec?: number;
  thumbnail?: string;
  audio: AudioInfo[];
  /** Epoch seconds; set for signed or expiring URLs. It also caps how long the provider's answer is cached. */
  expiresAt?: number;
  /**
   * Always served through `/play` although the URL itself does not expire (it redirects to a short-lived signed link that is
   * resolved at play time). Unlike `expiresAt` it does not age the provider's cached answer.
   */
  viaPlay?: boolean;
  hls?: HlsInfo;
  /**
   * A low-resolution safety-net preview (iTunes): ranks below every other source of the same language and kind, whatever
   * its language match level says, so a storefront-tagged SD file never beats a real trailer of the same language.
   */
  lowFi?: boolean;
  /** Position inside the provider answer; the last tie-breaker. */
  order?: number;
  /** Series: the title's original language (ISO 639-1), stamped by the resolver; selection ranks it first when filling seasons. */
  originalLanguage?: string;
}

export interface TrailerProvider {
  id: string;
  label: string;
  /** `discovery` = YouTube/ids only, never returned to clients. */
  kind: 'direct' | 'discovery';
  requiresEnv?: string[];
  /**
   * Base languages the provider can deliver (`'all'` when the source is multilingual and asked per language), and
   * the countries / storefronts it is tied to. Shown in Settings and the README matrix; `supports()` stays the rule.
   */
  languages?: readonly string[] | 'all';
  countries?: readonly string[];
  /** Hard stop of one provider run in ms. The answer deadline is shorter; a slow run finishes in the background. */
  timeoutMs?: number;
  /** Ids this provider reads; the provider cache is keyed on them only (an unrelated id change must not refetch). */
  cacheKeyIds?(ids: ExternalIds): unknown[];
  /** Part of the cache key for a media type: changing it makes the stored answers of that type count as missing. */
  cacheVersion?(type: MediaType, fillMissingSeasons?: boolean): string | undefined;
  /**
   * Sits behind bot protection (Cloudflare): the indexer runs it only for titles a person asked for (priority 0 and 1), so
   * seeds, catalogue traffic and refreshes cannot get the host's address challenged.
   */
  fragile?: boolean;
  /**
   * Runs only when the other direct providers found no trailer that starts in the preferred language (Selection says
   * `preferred`): title-search portals and cheap SD sources are a safety net, not a second opinion on every title.
   */
  fallback?: boolean;
  /** Needs no ids besides the IMDb id: starts at once, in parallel with id resolution. */
  standalone?: boolean;
  /** True when the id this provider needs is known, so it can start before the slow id fallbacks finish. */
  hasIds?(ids: ExternalIds, type: MediaType): boolean;
  supports(lang: string, type: MediaType): boolean;
  fetch(ctx: LookupContext): Promise<Candidate[]>;
}
