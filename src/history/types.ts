import type { Settings } from '../settings/schema.js';
import type { AddonRun, Candidate } from '../providers/types.js';
import type { Decision, ResultClass } from '../selection/types.js';

type ProviderStatus = 'ok' | 'empty' | 'failed' | 'timeout' | 'skipped';

export interface FetchTiming {
  requests: number;
  /** Time to first byte of the provider's first request. */
  ttfbMs: number;
  ttfbMaxMs: number;
  /** Longest wait in the provider's rate-limit queue. */
  queueMaxMs: number;
}

export interface ProviderRunSummary {
  providerId: string;
  label: string;
  kind: 'direct' | 'discovery';
  status: ProviderStatus;
  durationMs: number;
  count: number;
  error?: string;
  /** Some sub-requests failed; the answer is cached briefly. */
  incomplete?: boolean;
  /** Answered from the provider cache. */
  cached?: boolean;
  /** The cached entry was stale and refreshes in the background. */
  stale?: boolean;
  notes: string[];
  /** Network timing of this run (absent for cached answers): requests, first-byte times, longest limiter wait. */
  timing?: FetchTiming;
  /** Generic addon provider only: one entry per configured addon. */
  addons?: AddonRun[];
}

export interface CandidateRecord {
  candidate: Candidate;
  result: Decision;
}

export interface OutputItem {
  title: string;
  url: string;
  thumbnail?: string;
  description?: string;
}

export interface RequestRecord {
  id: string;
  ts: number;
  profileId: string;
  profileName: string;
  imdbId: string;
  type: 'movie' | 'series';
  title?: string;
  year?: string;
  poster?: string;
  result: ResultClass;
  /** The answer was built before every provider finished. */
  partial: boolean;
  /** The lookup arrived during a warm run: kept apart from the history of real requests. */
  queued?: boolean;
  chosenProvider?: string;
  /** Settings snapshot used for this request. */
  settings: Settings;
  providers: ProviderRunSummary[];
  candidates: CandidateRecord[];
  output: { trailerStreams: OutputItem[]; trailerCount: number; cacheControl: string };
  log: string;
  /** Set on re-runs started from the UI. */
  rerunOf?: string;
}

/** Row shape for list views: no candidates, no log. */
export type RequestSummary = Omit<RequestRecord, 'candidates' | 'log' | 'settings' | 'providers'> & {
  providers: ProviderRunSummary[];
  chosen?: {
    providerId: string;
    language: string;
    evidence: string;
    /** Delivered height (capped for trimmed masters). */
    height?: number;
    /** Height of the source file or master. */
    sourceHeight?: number;
    mode: string;
    fallback: boolean;
  };
};
