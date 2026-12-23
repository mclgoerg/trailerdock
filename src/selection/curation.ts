/**
 * What a person decided about one title (`title_overrides`) and the unknown-language last resort, as pure helpers for
 * `selectTrailers`: hidden trailers, the pinned one and the one trailer no source states the language of.
 */
import { createHash } from 'node:crypto';
import type { Quality } from '../hls/rewrite.js';
import type { AudioInfo, Candidate } from '../providers/types.js';
import { identity } from './dedupe.js';
import { baseLanguage } from './language.js';
import { parseLabel } from './label.js';
import type { Qualified } from './select.js';
import { compatibilityPenalty, kindRank, providerRank, qualityDistance } from './score.js';

/**
 * The key of a trailer in `title_overrides`: a short hash of its dedupe identity (`identity()`). The identity drops
 * signed-URL parameters (`Expires`, `Signature`, …) and the Apple storefront, so a re-signed link or the same file from
 * another source keeps its key across refreshes. A hash, because an identity is a whole URL (it can be long, and a
 * parameter the dedupe does not know may be a credential, which must not reach the API or the database).
 */
export const candidateKey = (candidate: Candidate): string =>
  `k1:${createHash('sha1').update(identity(candidate)).digest('hex').slice(0, 20)}`;

/** The language code in a stream name when no source states the audio language. */
export const UNKNOWN_LANGUAGE = '??';

export const HIDDEN_REASON = 'hidden by you';

/** The same shape as `TitleOverrides`, but only what selection reads. */
export interface Curation {
  pin?: string;
  hidden: readonly string[];
  allowUnknown: boolean;
  /** Trailers that take part although a rule dropped them ("Use it anyway"), oldest first. */
  use?: readonly string[];
}

export const USED_NOTE = 'used anyway';
/** Why a marked trailer is not served: the title page tells it apart from a rule that dropped it. */
export const NO_PLACE_REASON = 'over limit (no place left for an added trailer)';

/** No audio track at all, or none with evidence: the trailer's language is not stated anywhere. */
export const statesNoLanguage = (audio: AudioInfo[]): boolean =>
  !audio.length || audio.every((a) => a.evidence === 'unknown');

/** The language a pinned trailer is listed under: its default (else first) stated track, `??` when none is stated. */
function pinnedLanguage(audio: AudioInfo[]): { language: string; evidence: Qualified['evidence'] } {
  const stated = audio.filter((a) => !a.isAudioDescription && a.evidence !== 'unknown');
  const track = stated.find((a) => a.isDefault) ?? stated[0];
  return track
    ? { language: track.lang, evidence: track.evidence as Qualified['evidence'] }
    : { language: UNKNOWN_LANGUAGE, evidence: 'unknown' };
}

/**
 * A trailer the normal rules dropped, made listable: the pin of a trailer in a language nobody asked for, or one whose
 * language is unknown. It plays as the source delivers it (a multi-audio master starts in its own default).
 */
export function listable(index: number, candidate: Candidate, wantedCount: number): Qualified {
  const { language, evidence } = pinnedLanguage(candidate.audio);
  return {
    index,
    candidate,
    // Past the wanted languages, so it counts as a fallback (or, when unknown, as no language at all).
    languageIndex: wantedCount,
    match: 'loose',
    evidence,
    mode: candidate.expiresAt || candidate.viaPlay ? 'play' : 'direct',
    height: candidate.height,
    language,
  };
}

/**
 * The one trailer the last resort offers when an answer would otherwise be empty: a playable trailer or teaser whose audio
 * language no source states, the best by kind, quality and source rank. For a series the title-level one (no season in its
 * title) goes first: the last resort does not fill seasons.
 */
export function pickLastResort(
  candidates: Candidate[],
  skip: (index: number) => boolean,
  quality: Quality,
  series: boolean,
): number | undefined {
  const pool = candidates
    .map((candidate, index) => ({ candidate, index }))
    .filter(
      ({ candidate: c, index }) =>
        !skip(index) && !!c.url && (c.kind === 'trailer' || c.kind === 'teaser') && statesNoLanguage(c.audio),
    );
  const key = ({ candidate: c, index }: (typeof pool)[number]): number[] => [
    series && parseLabel(c.title).season ? 1 : 0,
    kindRank(c.kind),
    compatibilityPenalty(c, quality),
    qualityDistance(c.height, quality),
    providerRank(c.providerId),
    c.order ?? 0,
    index,
  ];
  pool.sort((a, b) => {
    const [x, y] = [key(a), key(b)];
    for (let i = 0; i < x.length; i += 1) if (x[i] !== y[i]) return x[i]! - y[i]!;
    return 0;
  });
  return pool[0]?.index;
}

const DURATION_TOLERANCE_SEC = 1;
const primaryLanguage = (c: Candidate): string =>
  baseLanguage(c.audio.find((a) => !a.isAudioDescription && a.evidence !== 'unknown')?.lang) || '?';

/**
 * Hiding a file hides its copies: the same trailer from another source (another URL, same language and season, the same length
 * within a second, as the dedupe sees it), so a hidden trailer does not come back as its twin.
 */
export function hiddenTwin(candidate: Candidate, hidden: Candidate[]): boolean {
  if (!candidate.durationSec) return false;
  return hidden.some(
    (h) =>
      !!h.durationSec &&
      Math.abs(h.durationSec - candidate.durationSec!) <= DURATION_TOLERANCE_SEC &&
      primaryLanguage(h) === primaryLanguage(candidate) &&
      parseLabel(h.title).season === parseLabel(candidate.title).season,
  );
}
