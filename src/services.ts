import { join } from 'node:path';
import { createTokens, type Tokens } from './addon/tokens.js';
import { createTrimmedMasters, type TrimmedMasters } from './hls/masters.js';
import { createCounters, type Counters } from './counters.js';
import { createMetrics, persistMetrics, type Metrics } from './metrics.js';
import { createAlerts, type Alerts } from './alerts.js';
import { createNotifications, type Notifications } from './notify/channels.js';
import { catalogRuns, hourStart } from './catalog-runs.js';
import { createInsights, type Insights } from './insights.js';
import {
  createTitleWatch,
  createTrailerEvents,
  type TitleWatch,
  type TrailerEvents,
} from './trailer-events.js';
import { createWatcher, type Watcher } from './watch.js';
import { createScheduler, type Scheduler } from './indexer/scheduler.js';
import {
  createLedger,
  createUpstreams,
  hostBlock,
  parseDailyCaps,
  type DailyCaps,
  type Ledger,
} from './net/upstreams.js';
import { createIdMap, type IdMap } from './ids/idmap.js';
import { createTmdbIds } from './ids/tmdb.js';
import { createJustWatch } from './ids/justwatch.js';
import { createFilmstartsSearch } from './ids/filmstarts.js';
import { createCachedLookup, createStore, type CacheStore } from './cache/store.js';
import type { Env } from './config/env.js';
import { providerBase } from './config/env.js';
import { DatabaseSync } from 'node:sqlite';
import { openDb, SERVING_BUSY_TIMEOUT_MS, type Db } from './db/index.js';
import { registerSecrets, syncAddonUrlSecrets } from './log/redact.js';
import { createHistory, type History } from './history/store.js';
import { createOverrides, type Overrides } from './ids/overrides.js';
import { createIdResolver, type IdResolver } from './ids/resolve-ids.js';
import { createHttp, defaultFetch, type FetchLike, type Http } from './net/http.js';
import {
  buildRegistry,
  defaultProvidersFor,
  ROUND_PROVIDER_LANGUAGES,
  type Registry,
} from './providers/index.js';
import { createIndexReader, languageKey } from './indexer/store.js';
import { createResolver, type Resolver } from './resolve.js';
import type { MediaType } from './providers/types.js';
import { legacyDefaultProviders } from './settings/legacy-defaults.js';
import { applyManaged, profileDefaults, readManaged, type ManagedResult } from './settings/managed.js';
import { createProfiles, type Profiles } from './settings/store.js';

export interface Services {
  /** The profiles (and overrides) that the env or `CONFIG_FILE` manages; empty when everything is managed in the UI. */
  managed: ManagedResult;
  /** Call after profiles change: keeps the redaction of addon URL tokens current. */
  syncAddonSecrets: () => void;
  env: Env;
  db: Db;
  http: Http;
  registry: Registry;
  profiles: Profiles;
  overrides: Overrides;
  ids: IdResolver;
  store: CacheStore;
  cached: ReturnType<typeof createCachedLookup>;
  history: History;
  tokens: Tokens;
  resolver: Resolver;
  upstreams: ReturnType<typeof createUpstreams>;
  /** Daily caps that replace the budget table's (`UPSTREAM_DAILY_CAPS`). */
  dailyCaps: DailyCaps;
  hlsMasters: TrimmedMasters;
  counters: Counters;
  metrics: Metrics;
  idMap: IdMap;
  /** The indexer's work list and its runner (it only runs in the indexer thread, or inline in tests). */
  scheduler: Scheduler;
  /** Upstream requests per host and day; only where the indexer's budgets apply. */
  ledger?: Ledger;
  alerts: Alerts;
  notifications: Notifications;
  insights: Insights;
  watcher: Watcher;
  trailerEvents: TrailerEvents;
  titleWatch: TitleWatch;
  /** TMDB ids and lists (only with an API key). */
  tmdb?: ReturnType<typeof createTmdbIds>;
  justwatch?: ReturnType<typeof createJustWatch>;
  /** Read-only connection of the request path; the plain connection where a second one is not possible. */
  readDb: Db;
  /** Points the scheduler at the unit of work (the indexer's `index`). */
  useWarm: (warm: WarmFn) => void;
  /** Sends the performance counters elsewhere (the serving thread hands them to the indexer: it never writes). */
  useMetricsSink: (sink: Parameters<typeof createMetrics>[0]['sink']) => void;
  /** The indexer handle and the request path (set by `buildApp`). */
  index?: import('./indexer/client.js').IndexClient;
  indexAnswers?: import('./indexer/serve.js').IndexAnswers;
}

type WarmFn = (item: {
  profileId: string;
  imdbId: string;
  type: MediaType;
  priority?: number;
}) => Promise<'warmed' | 'waiting' | 'degraded' | 'deferred' | 'failed' | 'gone'>;

export interface ServiceOptions {
  fetchImpl?: FetchLike;
  db?: Db;
  registry?: Registry;
  logLine?: (line: string) => void;
  /** `indexer`: the worker thread's view. It does not run the one-off profile migrations or create the default profile. */
  role?: 'main' | 'indexer';
}

export function createServices(env: Env, options: ServiceOptions = {}): Services {
  registerSecrets([
    env.TMDB_API_KEY,
    env.OIDC_CLIENT_SECRET,
    env.SESSION_SECRET,
    env.TELEGRAM_BOT_TOKEN,
    env.ADMIN_PASSWORD,
    env.ADMIN_PASSWORD_HASH,
  ]);
  const db =
    options.db ?? openDb(env.DATA_DIR === ':memory:' ? ':memory:' : join(env.DATA_DIR, 'trailerdock.sqlite'));
  const baseFetch = options.fetchImpl ?? defaultFetch;
  // Performance baseline counters: flushed to SQLite by a timer (server.ts), never on the request path.
  const role = options.role ?? 'main';
  // Where the performance counters go: this connection, or (index mode, serving thread) the indexer thread.
  const sinks: { metrics?: Parameters<typeof createMetrics>[0]['sink'] } = {};
  const metrics = createMetrics({
    sink: (batch) => (sinks.metrics ?? ((b) => persistMetrics(db, b)))(batch),
    log: options.logLine,
    // The indexer thread's event loop is not what answers requests; only the serving thread samples it.
    ...(role === 'indexer' ? { eventLoopEveryMs: 0 } : {}),
  });
  const http = createHttp(
    env.TRACE_HTTP
      ? async (url, init) => {
          const t0 = Date.now();
          const { hostname, pathname } = new URL(url);
          let status: number | string = 'error';
          try {
            const res = await baseFetch(url, init);
            status = res.status;
            return res;
          } finally {
            process.stderr.write(
              `trace http ${hostname} ${pathname.slice(0, 40)} ${status} ${Date.now() - t0}ms\n`,
            );
          }
        }
      : baseFetch,
    (event) => metrics.upstream(event),
  );
  // The serving thread must not wait long for the indexer's write lock (a synchronous wait stalls every request): its
  // background writes skip or hand over, a person's writes retry without blocking (`retryBusy`).
  if (role === 'main' && !options.db && !env.INDEX_INLINE && env.DATA_DIR !== ':memory:')
    db.exec(`PRAGMA busy_timeout = ${SERVING_BUSY_TIMEOUT_MS}`);
  const store = createStore(db);
  const counters = createCounters(db);
  // Daily request budgets, the request ledger and the global request rate belong to the indexer (the serving thread's
  // playback and UI look-ups only keep the per-host rates).
  const indexes = role === 'indexer' || env.INDEX_INLINE;
  const ledger = env.UPSTREAM_RATE_LIMITS && indexes ? createLedger({ db, counters, store }) : undefined;
  const dailyCaps = parseDailyCaps(env.UPSTREAM_DAILY_CAPS);
  const upstreams = createUpstreams({
    polite: env.UPSTREAM_RATE_LIMITS,
    dailyCaps,
    ...(ledger
      ? { indexer: { ledger, globalPerSec: env.INDEX_REQUESTS_PER_SEC } }
      : indexes
        ? {}
        : { pauses: { until: (name: string) => store.get<number>(`pause:${name}`)?.value ?? 0 } }),
  });
  const registry = options.registry ?? buildRegistry(env, upstreams);
  const cached = createCachedLookup(store);
  // The serving thread keeps parsed profiles in memory; the indexer reads fresh.
  const profiles = createProfiles(db, role === 'main' ? { cacheMs: 30_000 } : {});
  const readDb: Db =
    role === 'main' && env.DATA_DIR !== ':memory:' && !options.db
      ? (() => {
          const conn = new DatabaseSync(join(env.DATA_DIR, 'trailerdock.sqlite'), { readOnly: true });
          conn.exec('PRAGMA busy_timeout = 50');
          return conn;
        })()
      : db;
  const overrides = createOverrides(db);
  const indexReader = createIndexReader(readDb);
  const history = createHistory(db, env.HISTORY_LIMIT);
  // Its own Http: no request trace and no metrics, the notification addresses and tokens are secrets.
  const notifications = createNotifications({ db, http: createHttp(baseFetch), env });
  const alerts = createAlerts(db, () => notifications.transports(), {
    quietMs: env.ALERT_QUIET_HOURS * 3600_000,
    log: options.logLine,
  });
  const insights = createInsights({ db });
  const trailerEvents = createTrailerEvents(db);
  const titleWatch = createTitleWatch(db);
  const tokens = createTokens(db);

  const justwatchClient = env.JUSTWATCH_APPLE_FALLBACK
    ? createJustWatch({ http, limiter: upstreams.justwatch })
    : undefined;
  const startedAt = Date.now();
  const idMap = createIdMap(db, store, http, {
    url: env.IDMAP_URL,
    bundleDir: env.IDMAP_BUNDLE_DIR || undefined,
    limiter: upstreams.idmap,
    ...(env.IDMAP_SELF_BUILD
      ? {
          selfBuild: {
            script: join(process.cwd(), 'scripts', 'build-idmap.mjs'),
            dir: join(env.DATA_DIR, 'idmap-build'),
          },
        }
      : {}),
    log: options.logLine,
  });
  const tmdbBase = providerBase(env, 'TMDB', 'https://api.themoviedb.org/3');
  const tmdb = env.TMDB_API_KEY
    ? createTmdbIds({ http, apiKey: env.TMDB_API_KEY, base: tmdbBase, limiter: upstreams.tmdb })
    : undefined;
  const ids = createIdResolver({
    http,
    cached,
    overrides,
    store,
    idMap,
    cinemetaLimiter: upstreams.cinemeta,
    tmdb,
    // JustWatch (100 requests a day) is the indexer's; playback and UI look-ups on the serving thread never spend it.
    justwatch: indexes ? justwatchClient : undefined,
    filmstarts: env.FILMSTARTS_AUTOCOMPLETE
      ? createFilmstartsSearch({ http, limiter: upstreams.webedia })
      : undefined,
  });
  const syncAddonSecrets = () => syncAddonUrlSecrets(profiles.list().flatMap((p) => p.settings.addonUrls));
  syncAddonSecrets();
  const late: { masters?: TrimmedMasters; warm?: WarmFn } = {};
  const resolver = createResolver({
    http,
    registry,
    profiles,
    ids,
    cached,
    history,
    tokens,
    publicUrl: env.PUBLIC_URL,
    onHls: (token, payload, masterUrl) => late.masters?.prewarm(token, payload, masterUrl),
    insights,
    trailerEvents,
    blocked: (providerId) => hostBlock(upstreams, providerId)?.message,
    budgetBlocked: (providerId) => hostBlock(upstreams, providerId)?.reason === 'budget',
    stored: (providerId, imdbId, type, languages) => {
      try {
        return indexReader
          .candidates(imdbId, type)
          .find((r) => r.providerId === providerId && r.languages === languageKey(languages))?.outcome
          .candidates;
      } catch {
        return undefined;
      }
    },
    logLine: options.logLine,
    syncAddonSecrets,
  });
  const hlsMasters = createTrimmedMasters({
    cached,
    http,
    findCandidate: (payload) => resolver.findCandidate(payload),
    limiter: upstreams['apple-cdn'],
    drop: (key) => store.delete(key),
    log: options.logLine,
  });
  late.masters = hlsMasters;
  // A fresh install waits (two minutes at most) for the bundled or downloaded id map before it indexes anything.
  const idMapWaitMs = (): number => (idMap.size() === 0 && Date.now() - startedAt < 120_000 ? 5_000 : 0);
  const scheduler = createScheduler({
    db,
    counters,
    run: (item) => (late.warm ? late.warm(item) : resolver.warm(item)),
    budget: { used: () => ledger?.total() ?? 0, cap: env.INDEX_DAILY_BUDGET },
    describe: () => resolver.describeWarming(),
    waitFor: idMapWaitMs,
    concurrency: env.INDEX_CONCURRENCY,
    log: options.logLine,
  });
  const watcher = createWatcher({
    alerts,
    insights,
    upstreams,
    providerMinutes: env.ALERT_PROVIDER_MINUTES,
    addonHost: () => {
      const urls = profiles.list().flatMap((p) => p.settings.addonUrls);
      const hosts = new Set(urls.map((url) => new URL(url).hostname));
      return hosts.size === 1 ? [...hosts][0] : undefined;
    },
    justwatchOpen: () => !!justwatchClient?.disabled(),
    idMapStale: () => idMap.size() > 0 && idMap.needsRefreshOverdue(),
    // A run that ended within the last three hours; older ones are not news.
    finishedRun: () => {
      const run = catalogRuns(db, 1).at(-1);
      const sinceEnd = run ? Date.now() - (hourStart(run.end) + 3600_000) : -1;
      return run && sinceEnd >= 3600_000 && sinceEnd < 3 * 3600_000 ? run : undefined;
    },
  });
  // Managed profiles are written at the end of this function; without any the first start creates a default profile.
  const managedConfig = role === 'main' ? readManaged(env) : null;
  if (role === 'main' && !managedConfig) profiles.ensureDefault(profileDefaults(env));
  // KinoCheck and TMDB video discovery are retired (they find YouTube ids, nothing playable): once, profiles lose them.
  if (role === 'main' && !store.get('migrated:retire-discovery')) {
    const retired = new Set(['kinocheck', 'tmdb']);
    for (const p of profiles.list()) {
      if (p.settings.enabledProviders.some((id) => retired.has(id)))
        profiles.update(p.id, {
          ...p.settings,
          enabledProviders: p.settings.enabledProviders.filter((id) => !retired.has(id)),
        });
    }
    store.set('migrated:retire-discovery', 1, { fresh: 3650 * 86400, keep: 3650 * 86400 });
  }
  // The per-title Wikidata answers, the bulk-map bookkeeping and the old id map's ETags are not used any more (about 5.9 MB of
  // cached rows): removed once. The tables `id_map` and `wd_bulk` stay, unused, so the previous image still starts.
  if (role === 'main' && !store.get('migrated:drop-wikidata-cache')) {
    db.prepare(
      "DELETE FROM kv WHERE key LIKE 'ids:wd:%' OR key LIKE 'wdbulk:%' OR key LIKE 'idmap:etag:%' OR key = 'idmap:refreshed'",
    ).run();
    store.set('migrated:drop-wikidata-cache', 1, { fresh: 3650 * 86400, keep: 3650 * 86400 });
  }
  // The providers of the providers round are switched on once for existing profiles, per profile language; a profile that
  // turns one off afterwards stays off.
  if (role === 'main' && !store.get('migrated:providers-round')) {
    for (const p of profiles.list()) {
      const add = Object.keys(ROUND_PROVIDER_LANGUAGES).filter(
        (id) =>
          defaultProvidersFor(p.settings.preferredLanguage).includes(id) &&
          !p.settings.enabledProviders.includes(id),
      );
      if (add.length)
        profiles.update(p.id, { ...p.settings, enabledProviders: [...p.settings.enabledProviders, ...add] });
    }
    store.set('migrated:providers-round', 1, { fresh: 3650 * 86400, keep: 3650 * 86400 });
  }
  // Multi-language fixes: a profile whose provider list is still exactly the old default of its language (it never chose its
  // providers) gets the new default (no Plex where IVA has no localization, Webedia only where it has a site). Lists the owner
  // edited stay as they are; core overrides are deviations from the defaults and need no migration.
  if (role === 'main' && !store.get('migrated:multilang-defaults')) {
    for (const p of profiles.list()) {
      const language = p.settings.preferredLanguage;
      const old = new Set(legacyDefaultProviders(language));
      const current = p.settings.enabledProviders;
      if (current.length === old.size && current.every((id) => old.has(id)))
        profiles.update(p.id, { ...p.settings, enabledProviders: defaultProvidersFor(language) });
    }
    store.set('migrated:multilang-defaults', 1, { fresh: 3650 * 86400, keep: 3650 * 86400 });
  }
  // Env/file-managed profiles are authoritative: written now (after the migrations above), so the indexer thread reads
  // the same values from the database. It hears about changed ones through `managed.changed` (see `buildApp`).
  const managed = applyManaged(managedConfig, profiles, overrides);
  if (managed.changed.length || managed.ids.size) syncAddonSecrets();
  return {
    managed,
    readDb,
    useWarm: (warm: WarmFn) => {
      late.warm = warm;
    },
    useMetricsSink: (sink: Parameters<typeof createMetrics>[0]['sink']) => {
      sinks.metrics = sink;
    },
    counters,
    metrics,
    idMap,
    scheduler,
    ...(ledger ? { ledger } : {}),
    alerts,
    notifications,
    insights,
    watcher,
    trailerEvents,
    titleWatch,
    justwatch: justwatchClient,
    tmdb,
    hlsMasters,
    upstreams,
    dailyCaps,
    syncAddonSecrets,
    env,
    db,
    http,
    registry,
    profiles,
    overrides,
    ids,
    store,
    cached,
    history,
    tokens,
    resolver,
  };
}
