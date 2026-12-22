import { priorityLane } from './memo.js';
import { decodeHtml } from '../net/http.js';
import { normalizeTitle } from './util.js';
import type { ExternalIds } from './types.js';

/** Titles to search for and to match against: German first, then the main and the known titles. */
export function knownTitles(ids: ExternalIds): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const title of [ids.localTitles?.['de'], ids.title, ...ids.titles]) {
    const trimmed = title?.trim();
    const key = trimmed ? normalizeTitle(trimmed) : '';
    if (!trimmed || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function hasTitle(ids: ExternalIds): boolean {
  return knownTitles(ids).length > 0;
}

/** True when `title` equals one of the known titles after normalization (exact, never a prefix or substring). */
export function titleMatches(title: string | undefined, ids: ExternalIds): boolean {
  const key = title ? normalizeTitle(decodeHtml(title)) : '';
  return !!key && knownTitles(ids).some((known) => normalizeTitle(known) === key);
}

/** Release years differ by at most one (festival vs. cinema release). Unknown years never match. */
export function yearMatches(year: number | undefined, ids: ExternalIds): boolean {
  return !!year && !!ids.year && Math.abs(year - ids.year) <= 1;
}

export function isoSeconds(value: unknown): number | undefined {
  const match =
    typeof value === 'string' ? /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/.exec(value) : null;
  if (!match) return undefined;
  const seconds =
    Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Math.round(Number(match[3] ?? 0));
  return seconds > 0 ? seconds : undefined;
}

/** Small bounded in-memory cache with a TTL; failed fetches are never stored by callers. */
export function createCache<T>(ttlMs: number, max = 300) {
  const map = new Map<string, { at: number; value: T }>();
  return {
    get(key: string): { value: T } | undefined {
      const hit = map.get(key);
      if (hit && Date.now() - hit.at < ttlMs) return hit;
      map.delete(key);
      return undefined;
    },
    set(key: string, value: T) {
      if (map.size >= max) map.delete(map.keys().next().value as string);
      map.set(key, { at: Date.now(), value });
    },
  };
}

export const CHALLENGE = /<title>\s*(just a moment|attention required)|cf-chl-|challenge-platform/i;

/**
 * `limiter.priority` as a limiter that still strikes: `http.get` needs `strike`/`pause`/`backoff`/`settle` on the
 * object it is given to turn a Cloudflare challenge or a ban into a pause of the whole host.
 */
export const priorityOf = priorityLane;
