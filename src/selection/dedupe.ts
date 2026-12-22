/**
 * Duplicate detection. The rule (same URL, same ytId, same language with durations within ±1 s) follows trailers-ng
 * `src/select.js` `sameTrailer` (MIT, Copyright (c) 2026 skoruppa; see THIRD_PARTY_NOTICES.md).
 */
import { stableUrlKey } from '../providers/expiry.js';
import type { Candidate } from '../providers/types.js';

const DURATION_TOLERANCE_SEC = 1;

/** URL identity: lower-cased host, no fragment, no credentials or expiry parameters. */
export function normalizedUrl(url: string): string {
  try {
    const parsed = new URL(stableUrlKey(url));
    parsed.hash = '';
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname}${parsed.search}`;
  } catch {
    return url;
  }
}

/**
 * An Apple preview is identified by its `a=` / `id=` pair: the same asset comes with another storefront (`cc=`) or
 * language (`l=`) in the URL when a generic addon (Trailerio) lists it next to our own Apple provider.
 */
export function appleAssetKey(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const asset = parsed.searchParams.get('a');
    const id = parsed.searchParams.get('id');
    return /(^|\.)itunes\.apple\.com$/i.test(parsed.hostname) && asset && id
      ? `apple-asset:${asset}:${id}`
      : undefined;
  } catch {
    return undefined;
  }
}

export function identity(candidate: Candidate): string {
  if (!candidate.url) return `youtube:${candidate.ytId}`;
  return appleAssetKey(candidate.url) ?? normalizedUrl(candidate.url);
}

/**
 * `language` is the wanted language each candidate satisfies; only equal languages can be duplicates by length. Trailers of
 * two different seasons (`sameSeason` false) are only duplicates when they are the same file: season trailers often run
 * about the same time.
 */
export function sameTrailer(
  a: Candidate,
  aLanguage: string,
  b: Candidate,
  bLanguage: string,
  sameSeason = true,
): boolean {
  if (identity(a) === identity(b)) return true;
  if (aLanguage !== bLanguage || !sameSeason) return false;
  return Boolean(
    a.durationSec && b.durationSec && Math.abs(a.durationSec - b.durationSec) <= DURATION_TOLERANCE_SEC,
  );
}

/** Fills a missing thumbnail or description of the kept candidate from its duplicate. */
export function mergeInto(kept: Candidate, duplicate: Candidate): Candidate {
  return {
    ...kept,
    thumbnail: kept.thumbnail ?? duplicate.thumbnail,
    description: kept.description ?? duplicate.description,
  };
}
