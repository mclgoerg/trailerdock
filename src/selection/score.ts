import type { AudioInfo, Candidate } from '../providers/types.js';
import type { Quality } from '../hls/rewrite.js';
import { matchLanguage, matchRank, type LangMatch } from './language.js';

export const EVIDENCE_RANK: Record<AudioInfo['evidence'], number> = {
  track: 0,
  label: 1,
  'url-code': 2,
  'provider-default': 3,
  'market-code': 4,
  unknown: 99,
};

const KIND_RANK: Record<Candidate['kind'], number> = { trailer: 0, teaser: 1, clip: 2, other: 3 };

/** Provider priority: Apple, Webedia, MUBI, generic addon, then everything else. */
const PROVIDER_PRIORITY: Record<string, number> = { 'apple-tv': 0, webedia: 1, mubi: 2, 'stremio-addon': 3 };

export const providerRank = (id: string): number => PROVIDER_PRIORITY[id] ?? 9;
export const kindRank = (kind: Candidate['kind']): number => KIND_RANK[kind];

export interface AudioMatch {
  track: AudioInfo;
  /** Index into the wanted languages. */
  languageIndex: number;
  match: LangMatch;
}

/** Best (language position, match level, evidence) over all non-AD tracks that count as evidence. */
export function bestAudioMatch(audio: AudioInfo[], wanted: string[]): AudioMatch | null {
  let best: AudioMatch | null = null;
  const key = (m: AudioMatch) =>
    [m.languageIndex, matchRank(m.match), EVIDENCE_RANK[m.track.evidence]] as const;
  for (const track of audio) {
    if (track.isAudioDescription || track.evidence === 'unknown') continue;
    for (const [languageIndex, language] of wanted.entries()) {
      const match = matchLanguage(language, track.lang);
      if (!match) continue;
      const found: AudioMatch = { track, languageIndex, match };
      if (!best || compareTuples(key(found), key(best)) < 0) best = found;
    }
  }
  return best;
}

export function compareTuples(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

const qualityTarget = (quality: Quality): number => (quality === 'best-compatible' ? 1080 : quality);

/** Distance of a height to the preferred quality; unknown heights sort last. */
export function qualityDistance(height: number | undefined, quality: Quality): number {
  if (!height) return 9999;
  return Math.abs(height - qualityTarget(quality));
}

/**
 * For `best-compatible`: 0 for AVC/AAC-capable candidates (MP4s from our providers, HLS with AVC variants), 1 for
 * HLS masters without them and for VP9/HEVC/AV1 files. Other qualities do not care.
 */
export function compatibilityPenalty(candidate: Candidate, quality: Quality): number {
  if (quality !== 'best-compatible') return 0;
  if (candidate.codec) return 1;
  if (candidate.hls && !candidate.hls.avc) return 1;
  if (candidate.height && candidate.height > 1080) return 1;
  return 0;
}
