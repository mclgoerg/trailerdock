/**
 * Pauses per file host linked in an addon's answer. Its requests keep going through the addon's limiter (rate, global gate,
 * ledger), but a challenge, 429 or `Retry-After` from one of them leaves only that host alone, never the whole addon family.
 */
import { HttpError, type RequestOptions } from '../net/http.js';
import type { Limiter } from '../net/limiter.js';

const BASE_PAUSE_MS = 10 * 60_000;
const MAX_PAUSE_MS = 2 * 3600_000;
const MAX_HOSTS = 200;

export function createFileHosts(limiter: Limiter, now: () => number = () => Date.now()) {
  const hosts = new Map<string, { until: number; strikes: number }>();

  function pauseFor(host: string, ms: number, strikes: number): void {
    hosts.delete(host);
    // The map is bounded: the host that struck longest ago goes first.
    if (hosts.size >= MAX_HOSTS) hosts.delete(hosts.keys().next().value!);
    hosts.set(host, { until: now() + ms, strikes });
  }

  /** The limiter for requests to one file host. A paused host is refused as `blocked`: a deliberate skip, not a failure. */
  return function limiterFor(host: string): NonNullable<RequestOptions['limiter']> {
    const check = (): void => {
      if ((hosts.get(host)?.until ?? 0) > now()) throw new HttpError(`${host} is paused`, 'blocked');
    };
    const through =
      (lane: <T>(task: () => Promise<T>) => Promise<T>) =>
      async <T>(task: () => Promise<T>): Promise<T> => {
        check();
        // Again when its turn comes: the host may have struck while this request waited.
        return lane(async () => {
          check();
          return task();
        });
      };
    const strike = (baseMs: number, maxMs: number): number => {
      const strikes = (hosts.get(host)?.strikes ?? 0) + 1;
      const ms = Math.min(maxMs, baseMs * 2 ** (strikes - 1));
      pauseFor(host, ms, strikes);
      return ms;
    };
    return Object.assign(through(limiter), {
      priority: through(limiter.priority),
      strike,
      // A short 429: the retry that follows is refused.
      backoff: () => void strike(BASE_PAUSE_MS, MAX_PAUSE_MS),
      pause: (ms: number) => pauseFor(host, ms, (hosts.get(host)?.strikes ?? 0) + 1),
      settle: () => void hosts.delete(host),
    });
  };
}
