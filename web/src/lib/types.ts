// Type-only imports from the server: nothing of it ends up in the bundle.
import type { RequestRecord, RequestSummary } from '../../../src/history/types';
import type { Settings } from '../../../src/settings/schema';
import type { createTitlePage } from '../../../src/title-page';

export type { RequestRecord, RequestSummary, Settings };

export interface Profile {
  id: string;
  name: string;
  createdAt: number;
  manifestUrl: string;
  /** `env` or `file`: the environment manages this profile and the UI shows it read-only. */
  managed: 'env' | 'file' | null;
  settings: Settings;
}

export interface ProviderStatus {
  id: string;
  label: string;
  kind: 'direct' | 'discovery';
  requiresEnv: string[];
  /** Base languages the provider delivers (`all` = asked per language) and the countries it is tied to. */
  languages?: string[] | 'all';
  countries?: string[];
  available: boolean;
  reason?: string;
  /** Base languages for which the provider is core by default, and whether it is core for languages the table does not list. */
  coreLanguages: string[];
  coreFallback: boolean;
  last: { status: string; error?: string; at: number; durationMs: number } | null;
}

export interface Override {
  imdbId: string;
  appleId: string;
  kind: 'movie' | 'show';
}

export type CoverageLevel = 'well' | 'partial' | 'limited' | 'none';

export interface LanguageCoverage {
  tag: string;
  level: CoverageLevel;
  sources: {
    id: string;
    label: string;
    evidence: 'track' | 'label' | 'market-code';
    core: boolean;
    types: string[];
  }[];
  /** The tag as the caller asked for it (the answer's `tag` is canonical). */
  asked: string;
  /** The provider set a profile in this language starts with. */
  defaultProviders: string[];
  /** Sources off by default for the language; present in a list they do not make it "edited". */
  optIn: string[];
  hint: string;
}

export interface SessionInfo {
  user: { name?: string; email?: string } | null;
  authDisabled: boolean;
  /** The language new profiles start with (PROFILE_LANGUAGE / DEFAULT_LANGUAGE, else en-US). */
  defaultLanguage: string;
  /** How people sign in: `none` when the UI is locked (never seen here, the API would answer 503). */
  authMode: 'oidc' | 'password' | 'proxy' | 'none';
  /** Proxy mode: where "Sign out" goes; empty means the proxy offers none. */
  logoutUrl: string;
  publicUrl: string;
}

export interface ValidationIssue {
  path: string;
  message: string;
}

export interface DeliveredItem {
  id: string;
  imdbId: string;
  type: 'movie' | 'series';
  title?: string;
  year?: string;
  profileId: string;
  profileName?: string;
  ts: number;
  result: 'preferred' | 'fallback';
  language: string;
  evidence: string;
  height?: number;
  providerId: string;
  container?: 'hls' | 'mp4' | 'webm';
  url: string;
  trailerCount: number;
}

interface AttentionItem {
  id: string;
  imdbId: string;
  type: 'movie' | 'series';
  title?: string;
  year?: string;
  profileName?: string;
  ts: number;
  result: RequestSummary['result'];
  reason: string;
}

interface StatsProvider {
  id: string;
  label: string;
  kind: 'direct' | 'discovery';
  status: 'online' | 'failing' | 'idle' | 'disabled';
  reason?: string;
  error?: string;
}

export interface Stats {
  range: '24h' | '7d';
  since: number;
  total: number;
  preferred: number;
  preferredShare: number | null;
  preferredLanguage?: string;
  profiles: {
    profileId: string;
    name: string;
    language: string;
    total: number;
    preferred: number;
    share: number;
  }[];
  fallbacks: number;
  misses: number;
  youtubeOnly: number;
  providerErrors: number;
  languageUnknown: number;
  partial: number;
  recent: DeliveredItem[];
  attention: AttentionItem[];
  attentionTotal: number;
  /** Titles that did not get the preferred language, per result class. */
  attentionByCause: Record<string, number>;
  /** Configured profiles (a profile name is only shown when there is more than one). */
  profileCount: number;
  providers: { online: number; total: number; registered: number; list: StatsProvider[] };
  /** Index state for the status line (`ready` is null without lookups). */
  index: {
    ready: number | null;
    queued: number;
    pauses: { name: string; seconds: number }[];
  };
}

export interface AddonStat {
  host: string;
  runs: number;
  direct: number;
  youtube: number;
  avgMs: number;
  failed: number;
}

interface ResultCounts {
  [result: string]: number;
}
interface PerformanceReport {
  from: string;
  to: string;
  meta: {
    requests: number;
    non200: number;
    byStatus: Record<string, number>;
    p50Ms: number | null;
    p95Ms: number | null;
    p99Ms: number | null;
    maxBucketMs: number | null;
  };
  misses: {
    interactive: { requests: number; misses: number; rate: number | null };
    warmRun: { requests: number; misses: number; rate: number | null };
  };
  eventLoop: { p99Ms: number | null; maxMs: number | null; windows: number };
  eventLoopNow: { p50: number; p99: number; max: number; at: number };
  hours: { hour: string; requests: number; non200: number; p99Ms: number | null; elP99Ms: number }[];
}
interface UpstreamReportDay {
  day: string;
  total: number;
  throttled: number;
  errors: number;
  hosts: { host: string; requests: number; throttled: number; errors: number }[];
}
interface UniqueWins {
  days: number;
  at: number;
  preferred: number;
  byProvider: Record<string, number>;
}
export interface InsightsReport {
  range: '24h' | '7d' | '30d';
  profileCount: number;
  index: {
    ready: number | null;
    titles: number;
    answers: number;
    withTrailers: number;
    provisional: number;
    optionalSkipped: number;
    candidates: number | null;
    byResult: Record<string, number>;
    byType: Record<'movie' | 'series', Record<string, number>>;
    dropped: number;
  };
  performance: PerformanceReport;
  upstream: UpstreamReportDay[];
  coverage: {
    total: number;
    results: ResultCounts;
    byType: { key: string; total: number; results: ResultCounts }[];
    byLanguage: { key: string; total: number; results: ResultCounts }[];
    byProfile: { profileId: string; name: string; language: string; total: number; results: ResultCounts }[];
    noneReasons: Record<string, number>;
  };
  topNone: {
    profileId: string;
    imdbId: string;
    type: string;
    language: string;
    title?: string;
    poster?: string;
    reason: string;
    n: number;
    lastTs: number;
  }[];
  providers: {
    health: {
      id: string;
      ok: number;
      empty: number;
      failed: number;
      timeout: number;
      skipped: number;
      successRate: number | null;
      errorRate: number | null;
      avgMs: number | null;
      p50: number | null;
      p95: number | null;
      lastError?: { at: number; message: string };
    }[];
    uniqueWins: UniqueWins | null;
    pauses: Record<string, number>;
    justwatchBreakerOpen: boolean;
    idMap: {
      titles: number;
      source?: 'download' | 'bundle' | 'self-build';
      builtAt?: string;
      partial?: boolean;
      checkedAt?: number;
    };
  };
  queue: {
    queued: number;
    delayed: number;
    byPriority?: number[];
    perHour: number;
    doneToday: number;
    /** Seconds the indexer waits for the id maps after a start; 0 when running. */
    waitingSeconds: number;
    /** How long a person waited until the index knew a title: clicks (p0) and stale answers (p1), the range's period. */
    timeToIndex: Record<'p0' | 'p1', { n: number; medianMs: number | null; p95Ms: number | null }>;
  };
  budget: {
    requestsToday: number;
    requestsCap: number;
    /** Host families with requests today or a daily cap of their own. */
    families: { name: string; used: number; cap: number | null }[];
    hosts: { host: string; requests: number; throttled: number; errors: number }[];
  };
  aiometadata: {
    hours: { hour: string; answers: number; cold: number; warm: number }[];
    coldWarm: { cold: number; warm: number; warmShare: number | null };
  };
  alerts: {
    counts: Record<string, number>;
    last: {
      id: number;
      ts: number;
      kind: string;
      title: string;
      body: string;
      state: string;
      attempts: number;
      lastError?: string;
    }[];
    transports: string[];
  };
  newTrailers: {
    id: number;
    ts: number;
    imdbId: string;
    type: string;
    title?: string;
    kind: string;
    provider?: string;
    detail: string;
  }[];
}

/** The dry run: what unsaved settings would answer for an indexed title (`POST /api/preview`). */
export interface PreviewAnswer {
  imdbId: string;
  indexed: boolean;
  type: 'movie' | 'series';
  title?: string;
  result?: string;
  reason?: string;
  /** Stream names in the order clients list them. */
  items: string[];
  /** Enabled sources without a stored answer for these settings. */
  missing: string[];
}

/** Is AIOMetadata asking? (`GET /api/connect`) */
export interface ConnectInfo {
  lastRequestAt: number | null;
  answers24h: number;
  warmShare: number | null;
}

/** `GET /api/answers/:type/:imdbId`: what the index serves for a title now (not what a past request delivered). */
export interface ServedItem {
  n: number;
  title: string;
  description?: string;
  thumbnail?: string;
  url: string;
  container?: 'hls' | 'mp4' | 'webm';
  season?: number;
  /** Base language code as in the stream name (`DE`). */
  language?: string;
  source?: string;
  height?: number;
  fallback: boolean;
  /** The name says `??`: no source states the audio language. */
  languageUnknown?: boolean;
  /** Key of the trailer for `PUT /api/title-overrides`; absent when the stored candidates no longer hold it. */
  key?: string;
}

/** One trailer a title override names, with what the stored candidates say about it. */
export interface OverrideTrailer {
  key: string;
  title: string | null;
  source: string | null;
  height: number | null;
  /** The stored candidates no longer hold this trailer. */
  gone?: boolean;
}

/** What a person pinned, hid or allowed for one title and profile. */
export interface TitleOverridesView {
  pin?: OverrideTrailer;
  hidden: OverrideTrailer[];
  allowUnknown: boolean;
  /** Keys of trailers marked "Other language". */
  wrongLanguage?: string[];
}

export interface ServedAnswer {
  profileId: string;
  imdbId: string;
  type: 'movie' | 'series';
  title?: string;
  result: string;
  reason: string;
  trailers: number;
  builtAt: number;
  freshUntil: number;
  provisional: boolean;
  /** The profile's settings now (what the sentence and the strip are judged by). */
  settings: {
    preferredLanguage: string;
    fallbackEnabled: boolean;
    fillMissingSeasons: boolean;
    latestSeasonFirst: boolean;
    unknownLanguageLastResort: boolean;
  };
  /** False while the profile's settings or the title's overrides changed since the answer was built. */
  current: boolean;
  overrides: TitleOverridesView;
  items: ServedItem[];
}

/** `GET /api/title/:type/:imdbId`: what the title page shows beside the served answer. */
export type TitleInfo = ReturnType<ReturnType<typeof createTitlePage>['get']> & {
  profiles: { id: string; name: string }[];
};
