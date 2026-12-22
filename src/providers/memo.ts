import type { Limiter } from '../net/limiter.js';
/** Small in-memory TTL cache for parsed pages of the language-pack providers (a failed fetch is never stored). */
export interface Memo<T> {
  get(key: string): T | undefined;
  set(key: string, value: T): void;
}

export function createMemo<T>(ttlMs: number, maxEntries = 400): Memo<T> {
  const map = new Map<string, { at: number; value: T }>();
  return {
    get(key) {
      const hit = map.get(key);
      if (hit && Date.now() - hit.at < ttlMs) return hit.value;
      map.delete(key);
      return undefined;
    },
    set(key, value) {
      if (map.size >= maxEntries) map.delete(map.keys().next().value as string);
      map.set(key, { at: Date.now(), value });
    },
  };
}

/**
 * The limiter's priority lane with the same strike / pause / settle hooks, so a request sent through it still
 * detects a Cloudflare challenge (`limiter.priority` alone is a bare function and would hide it from `http.ts`).
 */
export function priorityLane(
  limiter: Limiter,
): Limiter['priority'] & Pick<Limiter, 'backoff' | 'strike' | 'pause' | 'settle'> {
  return Object.assign(<T>(task: () => Promise<T>) => limiter.priority(task), {
    backoff: limiter.backoff,
    strike: limiter.strike,
    pause: limiter.pause,
    settle: limiter.settle,
  });
}
