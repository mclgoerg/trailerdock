import type { Alerts } from './alerts.js';
import type { Insights } from './insights.js';
import type { Upstreams } from './net/upstreams.js';

export interface WatchDeps {
  alerts: Alerts;
  insights: Insights;
  upstreams: Upstreams;
  providerMinutes: number;
  justwatchOpen?: () => boolean;
  /** Whether the id map could not be refreshed for days (the loaded map stays in use). */
  idMapStale?: () => boolean;
  /** The catalog run of the client that just ended, if any. */
  finishedRun?: () => { start: string; lookups: number; misses: number } | undefined;
  now?: () => number;
  /** The host of the configured generic addon, when there is exactly one: an addon alert can then name it. */
  addonHost?: () => string | undefined;
}

/**
 * Turns the state of the system into alerts: a host that was challenged or paused, a provider that keeps failing, the
 * JustWatch breaker, an id map that stopped updating. Called every half minute;
 * the alert keys make every condition alert once per quiet period.
 */
export function createWatcher(deps: WatchDeps) {
  const now = deps.now ?? (() => Date.now());
  const seenStrike = new Map<string, number>(
    Object.entries(deps.upstreams).map(([name, l]) => [name, l.lastStrikeAt()]),
  );

  return {
    tick(): void {
      const t = now();
      for (const [name, limiter] of Object.entries(deps.upstreams)) {
        const strike = limiter.lastStrikeAt();
        if (strike > (seenStrike.get(name) ?? 0)) {
          seenStrike.set(name, strike);
          const addon = name === 'addon' ? deps.addonHost?.() : undefined;
          deps.alerts.raise({
            kind: 'cloudflare',
            key: `strike:${name}`,
            title: `${name}${addon ? ` (${addon})` : ''}: Cloudflare challenge or rate-limit strike`,
            body: `The host was paused (${Math.round(limiter.pausedFor() / 60_000)} min left). Requests to ${name} fail fast until then.`,
          });
        }
      }
      for (const { id, since } of deps.insights.failingFor(deps.providerMinutes)) {
        const addon = id === 'stremio-addon' ? deps.addonHost?.() : undefined;
        deps.alerts.raise({
          kind: 'provider_down',
          key: `provider_down:${id}`,
          title: `Provider ${id}${addon ? ` (${addon})` : ''} has been failing for ${Math.round((t - since) / 60_000)} min`,
          body: `No successful run of ${id} since ${new Date(since).toISOString()}.`,
        });
      }
      const run = deps.finishedRun?.();
      if (run) {
        deps.alerts.raise({
          kind: 'catalog_run',
          key: `catalog_run:${run.start}`,
          title: 'Your client refreshed its catalogs',
          body: `${run.lookups} lookups, ${run.misses ? `${run.misses} not in the index yet` : 'all answered'}.`,
        });
      }
      if (deps.justwatchOpen?.()) {
        deps.alerts.raise({
          kind: 'justwatch_breaker',
          key: 'justwatch_breaker',
          title: 'JustWatch circuit breaker is open',
          body: 'Its answers stopped looking like the schema we know; it is skipped for 6 hours (Apple ids come from the id map only).',
        });
      }
      if (deps.idMapStale?.()) {
        deps.alerts.raise({
          kind: 'idmap_stale',
          key: 'idmap_stale',
          title: 'The id map has not been refreshed for three days',
          body: 'The last good map stays in use; new releases may lack provider ids until the download works again.',
        });
      }
    },
  };
}

export type Watcher = ReturnType<typeof createWatcher>;
