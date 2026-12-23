import type { Candidate } from '../providers/types.js';
import type { SourceLabel } from './label.js';

/** How a selected candidate is put into the answer. */
export type DeliveryMode =
  /** The candidate URL as is. */
  | 'direct'
  /** Our own trimmed master at `/hls/:token.m3u8`. */
  | 'hls-trim'
  /** A stable `/play/:token` redirect, for expiring URLs. */
  | 'play';

export interface SelectedItem {
  candidate: Candidate;
  /** 1-based position in the answer. */
  n: number;
  mode: DeliveryMode;
  /** The wanted language this item satisfies. */
  language: string;
  /** Index into the wanted languages (0 = preferred). */
  languageIndex: number;
  /** `unknown`: no source states the language (the last resort, or a pinned trailer of that kind). */
  evidence: 'track' | 'label' | 'url-code' | 'provider-default' | 'market-code' | 'unknown';
  /** Effective nominal height; for trimmed HLS the cap applied. */
  height?: number;
  fallback: boolean;
  /** Why it is listed when the normal rules would not have (a pin, the last resort). */
  note?: string;
  /** Kind, number and (series only) season read from the source title. */
  label: SourceLabel;
}

export type Decision =
  | {
      decision: 'selected';
      n: number;
      mode: DeliveryMode;
      language: string;
      /** Height of what is delivered: a trimmed master is capped at the preferred quality. */
      height?: number;
      /** Why a trailer is there when the normal rules would not have put it there (a pin, the last resort). */
      note?: string;
    }
  | { decision: 'dropped'; reason: string };

export interface DecisionEntry {
  candidateId: string;
  providerId: string;
  /** Exactly one per candidate. */
  result: Decision;
}

export type ResultClass =
  | 'preferred'
  | 'fallback'
  /** Every trailer is one no source states the language of (the last resort, or a pin of such a trailer). */
  | 'language-unknown'
  | 'youtube-only'
  | 'none'
  | 'provider-error'
  | 'partial';

export interface SelectionResult {
  selected: SelectedItem[];
  decisions: DecisionEntry[];
  /** Selection-level class: preferred, fallback, youtube-only or none. The resolver adds error/partial. */
  resultClass: Extract<ResultClass, 'preferred' | 'fallback' | 'language-unknown' | 'youtube-only' | 'none'>;
}
