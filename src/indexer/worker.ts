/**
 * The indexer thread: owns the write connection, the provider fetches and the scheduler. The serving thread reads the
 * index through its own read-only connection and talks to this thread only through `postMessage`.
 */
import { parentPort, workerData } from 'node:worker_threads';
import { loadEnv } from '../config/env.js';
import { startIdMapRefresh } from '../ids/idmap-schedule.js';
import { createImpactRunner } from '../impact.js';
import { prunePerf } from '../metrics.js';
import { createServices } from '../services.js';
import { clearBudgetRepeats } from './budget-repeats.js';
import { createIndexer } from './core.js';
import { createSeeder, startSeeding } from './seeding.js';
import { handleMessage, type FromIndexer, type ToIndexer } from './client.js';
import { moveLaneSeries, reindexSeries } from './series-reindex.js';

const port = parentPort!;
const post = (msg: FromIndexer) => port.postMessage(msg);
const log = (line: string) => post({ t: 'log', line });
process.on('unhandledRejection', (reason) =>
  post({
    t: 'error',
    message: `unhandledRejection: ${reason instanceof Error ? reason.message : String(reason)}`,
  }),
);

const env = loadEnv((workerData as { env: NodeJS.ProcessEnv }).env);
const services = createServices(env, { role: 'indexer', logLine: log });
const indexer = createIndexer(services, { log });
services.useWarm((item) => indexer.index(item));

// Answers published by an older build (other stream names, another ordering) are rebuilt from the stored candidates:
// local selection only, no upstream request.
void Promise.all(
  services.profiles
    .list()
    .map((profile) =>
      indexer
        .republishProfile(profile.id)
        .catch((error: Error) => log(`index: republish failed for ${profile.id}: ${error.message}`)),
    ),
)
  // A title override whose message was lost while this thread was away is applied now.
  .then(() => indexer.reconcileOverrides())
  .catch((error: Error) => log(`index: override reconcile failed: ${error.message}`));

try {
  const due = reindexSeries(services);
  if (due) log(`index: ${due} series with a Webedia answer are due for the per-season fill`);
  const moved = moveLaneSeries(services);
  if (moved) log(`index: ${moved} series from the retired Filmstarts lane moved to priority 1`);
} catch (error) {
  log(`index: series re-index failed: ${(error as Error).message}`);
}

try {
  const moved = services.scheduler.demoteOld(10 * 60_000);
  if (moved) log(`index: ${moved} clicks older than 10 min moved to catalogue priority`);
} catch (error) {
  log(`index: priority migration failed: ${(error as Error).message}`);
}

try {
  const cleared = clearBudgetRepeats(services);
  if (cleared)
    log(`index: ${cleared} finished titles removed from the list (daily re-runs for JustWatch's budget)`);
} catch (error) {
  log(`index: clearing the budget re-runs failed: ${(error as Error).message}`);
}

services.metrics.start();
// The central id map (snapshot, daily download, swap) is this thread's work, so the serving thread never stalls on it.
// `ID_MAP_REFRESH=false` turns off the download only: the snapshot shipped in the image is still loaded into an empty database
// (a local file, no request), so a fresh instance without refresh does not start without a map.
const stopIdMap = env.ID_MAP_REFRESH
  ? startIdMapRefresh(services.idMap, { log })
  : (() => {
      services.idMap
        .loadBundled()
        .catch((error: Error) => log(`bundled id map not loaded: ${error.message}`));
      return () => {};
    })();
services.scheduler.start();
// What is popular, upcoming or trending in the profiles' regions goes into the work list once a day (seed priority).
const stopSeeding = env.INDEX_SEED
  ? startSeeding(
      createSeeder({
        db: services.db,
        http: services.http,
        profiles: services.profiles,
        scheduler: services.scheduler,
        idMap: services.idMap,
        tmdb: services.tmdb,
        cinemetaLimiter: services.upstreams.cinemeta,
        log,
      }),
      { store: services.store, log },
    )
  : () => {};
// The request ledger reaches SQLite every few seconds (a restart keeps counting); recent titles come due daily.
const ledger = setInterval(() => services.ledger?.flush(), 5000);
const feed = setInterval(() => {
  try {
    indexer.feedWatch();
  } catch (error) {
    log(`index: title watch failed: ${(error as Error).message}`);
  }
}, 60_000);
// `COUNT(*)` walks the whole candidate table: done here, at most every ten minutes, never on the serving thread.
let candidates: { n: number; at: number } | undefined;
const candidateCount = (): number => {
  if (!candidates || Date.now() - candidates.at > 10 * 60_000)
    candidates = {
      n: Number((services.db.prepare('SELECT COUNT(*) AS n FROM idx_candidates').get() as { n: number }).n),
      at: Date.now(),
    };
  return candidates.n;
};
const stats = setInterval(() => {
  services.syncAddonSecrets();
  post({
    t: 'stats',
    queue: services.scheduler.stats(),
    pauses: Object.fromEntries(
      Object.entries(services.upstreams)
        .map(([name, limiter]) => [name, Math.round(limiter.pausedFor() / 1000)] as const)
        .filter(([, seconds]) => seconds > 0),
    ),
    providers: services.insights
      .providerHealth(7)
      .map(({ id, p50, p95, lastError }) => ({ id, p50, p95, ...(lastError ? { lastError } : {}) })),
    candidates: candidateCount(),
  });
}, 5000);
// Alerts: the conditions this thread sees (provider failures, upstream pauses, the id map) become alerts every half minute
// and the outbox is delivered from here too, so the serving thread does none of it.
const watch = setInterval(() => {
  try {
    services.watcher.tick();
  } catch (error) {
    log(`watcher: ${(error as Error).message}`);
  }
  void services.alerts.flush().catch(() => {});
}, 30_000);
// Housekeeping (every write of it belongs here): expired cache rows, tokens, counters, alerts, insights, performance rows.
const housekeeping = () => {
  try {
    services.store.purgeExpired();
    services.tokens.prune();
    services.counters.prune();
    services.alerts.prune();
    services.insights.prune();
    prunePerf(services.db);
    services.db.prepare('DELETE FROM idx_latency WHERE ts < ?').run(Date.now() - 14 * 86400_000);
  } catch (error) {
    log(`housekeeping: ${(error as Error).message}`);
  }
};
const sweep = setInterval(housekeeping, 6 * 3600_000);
sweep.unref();
setTimeout(housekeeping, 10 * 60_000).unref();

const impact = createImpactRunner({
  db: services.db,
  registry: services.registry,
  revision: indexer.revision,
  busy: indexer.busy,
  send: (state) => post({ t: 'impact', state }),
  log,
});

indexer.onChange(impact.touch);

port.on('message', (msg: ToIndexer) => {
  if (msg.t === 'stop') {
    clearInterval(stats);
    clearInterval(watch);
    clearInterval(feed);
    clearInterval(ledger);
    stopIdMap();
    stopSeeding();
    impact.stop();
    services.scheduler.stop();
    services.ledger?.flush();
    services.metrics.stop();
    services.db.close();
    process.exit(0);
  }
  if (msg.t === 'profile') impact.cancelProfile(msg.profileId);
  if (msg.t === 'impact') impact.run(msg.job);
  else if (msg.t === 'impact-cancel') impact.cancel(msg.key);
  else handleMessage(indexer, services, msg, log);
  if (msg.t === 'notes') post({ t: 'ack' });
});
post({ t: 'ready' });
