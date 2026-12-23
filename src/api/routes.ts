import type { FastifyInstance, FastifyReply } from 'fastify';
import { CORE_BY_LANGUAGE, CORE_DEFAULT } from '../providers/tier.js';
import { z, ZodError } from 'zod';
import { retryBusy } from '../db/index.js';
import { describeItem } from '../addon/output.js';
import { createIndexReader } from '../indexer/store.js';
import { fingerprint } from '../answer.js';
import { addonStats, computeStats } from '../history/stats.js';
import { createSlicedCache, sliceScheduler } from '../sliced.js';
import { createAnswerCountsCache, typeCounts } from '../index-counts.js';
import { registerNotifyRoutes } from './notify-routes.js';
import { createWatchedTitles } from '../notify/watched.js';
import { createGaps } from '../gaps.js';
import { registerLibraryApi } from './library.js';
import type { ProviderRunSummary } from '../history/types.js';
import type { Candidate } from '../providers/types.js';
import { candidateKey } from '../selection/curation.js';
import {
  CANDIDATE_KEY,
  createTitleOverrides,
  overridesHash,
  servedKey,
  type TitleOverrides,
} from '../title-overrides.js';
import { createUniqueWins } from '../insights.js';
import { readTimeToIndex } from '../indexer/scheduler.js';
import { readPerf, readUpstream } from '../metrics.js';
import { hourKey } from '../counters.js';
import { dailyCapOf, UPSTREAM_NAMES } from '../net/upstreams.js';
import { redactDeep } from '../log/redact.js';
import { parseImdbId } from '../resolve.js';
import { previewAnswer } from '../preview.js';
import { registerTitleRoutes } from './title-routes.js';
import { registerImpactApi } from './impact.js';
import type { Services } from '../services.js';
import { languageCoverage } from '../languages.js';
import { defaultProvidersFor, optInProvidersFor } from '../providers/index.js';
import { parseTag } from '../selection/language.js';
import { profileDefaults } from '../settings/managed.js';
import { settingsSchema } from '../settings/schema.js';
import { PROFILE_ID, type Profile } from '../settings/store.js';

const REQUEST_ID = /^[0-9a-f]{8}$/;

/** Every body is parsed: wrong types are a 400, never a 500. */
const profileBody = z
  .object({
    name: z.string().trim().min(1).max(60).optional(),
    settings: z.unknown().optional(),
  })
  .strict();
const overrideBody = z
  .object({ appleId: z.string().trim().max(80), kind: z.enum(['movie', 'show']) })
  .strict();
const resolveBody = z
  .object({
    imdbId: z.string().trim().max(40),
    type: z.enum(['movie', 'series']).default('movie'),
    profileId: z.string().regex(PROFILE_ID).optional(),
    quiet: z.boolean().optional(),
  })
  .strict();

const previewBody = z
  .object({
    imdbId: z.string().trim().max(40),
    // Absent: the type the index knows (films first).
    type: z.enum(['movie', 'series']).optional(),
    // The unsaved settings of the form; absent: the profile's saved settings.
    settings: z.unknown().optional(),
    profileId: z.string().regex(PROFILE_ID).optional(),
  })
  .strict();

const badId = (reply: FastifyReply) =>
  reply
    .code(400)
    .send({ error: 'validation', issues: [{ path: 'imdbId', message: 'must look like tt1234567' }] });

class UnknownProvider extends Error {}

function validation(reply: FastifyReply, error: ZodError) {
  return reply.code(400).send({
    error: 'validation',
    issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
  });
}

/** Authenticated JSON API of the web UI. Responses never contain secrets; URLs pass through the redaction. */
export function registerApi(
  app: FastifyInstance,
  services: Services,
  authInfo: { mode: 'oidc' | 'password' | 'proxy' | 'none'; logoutUrl: string },
  options: { warmCaches?: boolean } = {},
): void {
  const { profiles, history, resolver, overrides, registry, env } = services;
  const manifestUrl = (id: string) => `${env.PUBLIC_URL.replace(/\/+$/, '')}/p/${id}/manifest.json`;
  /** `env` or `file` for a profile the environment manages (read-only here), else null. */
  const managedOf = (id: string) => services.managed.ids.get(id) ?? null;
  const present = (p: Profile) => ({
    id: p.id,
    name: p.name,
    createdAt: p.createdAt,
    manifestUrl: manifestUrl(p.id),
    managed: managedOf(p.id),
    settings: p.settings,
  });
  const managedConflict = (reply: FastifyReply, source: string) =>
    reply.code(409).send({ error: `managed by ${source}` });
  const knownProviders = new Set(registry.info.map((p) => p.id));
  // Discovery providers (YouTube ids only) are diagnostics of the old path: the UI no longer lists them.
  const discovery = new Set(registry.info.filter((p) => p.kind === 'discovery').map((p) => p.id));
  const uniqueWins = createUniqueWins({
    db: services.db,
    settingsOf: (id) => profiles.get(id)?.settings,
  });

  /** Share of lookups answered from the local index (known empty answers included) over `hours`; null without data. */
  function readiness(hours: number): number | null {
    const { interactive, warmRun } = readPerf(services.db, hours).misses;
    const requests = interactive.requests + warmRun.requests;
    return requests ? 1 - (interactive.misses + warmRun.misses) / requests : null;
  }
  /** The indexer's work list and the upstream pauses it reports. */
  const indexerState = () => {
    const live = services.index?.stats();
    const queue = live?.queue ?? services.scheduler.stats();
    const pauses =
      live?.pauses ??
      Object.fromEntries(
        Object.entries(services.upstreams)
          .map(([name, l]) => [name, Math.round(l.pausedFor() / 1000)] as const)
          .filter(([, s]) => s > 0),
      );
    return { queue, pauses };
  };
  function assertProviders(ids: string[]) {
    const unknown = ids.filter((id) => !knownProviders.has(id));
    if (unknown.length) throw new UnknownProvider(`unknown provider: ${unknown.join(', ')}`);
  }

  // Validation problems are 400s with field paths; anything unexpected is a plain 500 without internals.
  app.setErrorHandler((raw, req, reply) => {
    const error = raw as Error;
    if (error instanceof ZodError) return validation(reply, error);
    if (error instanceof UnknownProvider) {
      return reply
        .code(400)
        .send({ error: 'validation', issues: [{ path: 'enabledProviders', message: error.message }] });
    }
    const status = (error as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) return reply.code(status).send({ error: error.message });
    req.log.error(error);
    return reply.code(500).send({ error: 'internal error' });
  });

  /**
   * Latest status and error per provider, from the newest requests. Kept for 30 s and read in slices: it parses the wide
   * `providers` column of 100 history rows, and Home and Settings both ask on every load.
   */
  type Health = { status: string; error?: string; at: number; durationMs: number };
  const providerHealthCache = createSlicedCache({
    ttlMs: 30_000,
    compute: async (yieldIfDue) => {
      const seen = new Map<string, Health>();
      const ids = services.db
        .prepare('SELECT id, ts FROM requests WHERE queued = 0 ORDER BY ts DESC LIMIT 100')
        .all() as { id: string; ts: number }[];
      const providersOf = services.db.prepare('SELECT providers FROM requests WHERE id = ?');
      for (const { id, ts } of ids) {
        const row = providersOf.get(id) as { providers: string } | undefined;
        for (const p of row ? (JSON.parse(row.providers) as ProviderRunSummary[]) : []) {
          if (!seen.has(p.providerId) && p.status !== 'skipped')
            seen.set(p.providerId, { status: p.status, error: p.error, at: ts, durationMs: p.durationMs });
        }
        await yieldIfDue();
      }
      return seen;
    },
  });
  const providerHealth = () => providerHealthCache.get();
  const addonStatsCache = createSlicedCache({
    ttlMs: 10 * 60_000,
    compute: (yieldIfDue) => addonStats(services.db, Date.now(), yieldIfDue),
  });

  /** Coverage of language tags from the provider registry (`?tags=de-DE,pt-BR`, at most 100), for the pickers and hints. */
  app.get<{ Querystring: { tags?: string | string[] } }>('/api/language-coverage', async (req, reply) => {
    const raw = req.query.tags;
    const tags = (typeof raw === 'string' ? raw : raw === undefined ? '' : '\u0000')
      .split(',')
      .map((t) => t.trim())
      .filter(Boolean);
    if (!tags.length || tags.length > 100 || tags.some((t) => t.length > 35 || !parseTag(t))) {
      return reply.code(400).send({
        error: 'validation',
        issues: [{ path: 'tags', message: 'one to 100 BCP-47 tags, comma separated' }],
      });
    }
    // One answer per asked tag, in the order asked; `asked` is the tag as it was written, so a caller can match them up.
    const asked = [...new Set(tags)];
    return { languages: asked.map((t) => ({ asked: t, ...languageCoverage(registry, t)! })) };
  });

  app.get('/api/session', async (req) => ({
    user: req.user ? { name: req.user.name, email: req.user.email } : null,
    authDisabled: env.AUTH_DISABLED,
    defaultLanguage: settingsSchema.parse(profileDefaults(env)).preferredLanguage,
    authMode: authInfo.mode,
    logoutUrl: authInfo.logoutUrl,
    publicUrl: env.PUBLIC_URL,
  }));

  /** Counts, latest deliveries and exceptions for the Home page. */
  app.get<{ Querystring: { range?: string } }>('/api/stats', async (req, reply) => {
    const range = z.enum(['24h', '7d']).safeParse(req.query.range ?? '24h');
    if (!range.success) {
      return reply
        .code(400)
        .send({ error: 'validation', issues: [{ path: 'range', message: 'must be 24h or 7d' }] });
    }
    const health = await providerHealth();
    const online = registry.info.filter((p) => p.available && !discovery.has(p.id));
    const status = (id: string) => {
      const last = health.get(id)?.status;
      return last === undefined ? 'idle' : last === 'failed' || last === 'timeout' ? 'failing' : 'online';
    };
    const { queue, pauses } = indexerState();
    return redactDeep({
      ...computeStats(services.db, range.data),
      profileCount: profiles.list().length,
      // One status line on Home: how ready the index is, what waits and which upstream pushed back.
      index: {
        ready: readiness(range.data === '24h' ? 24 : 24 * 7),
        queued: queue.queued,
        pauses: Object.entries(pauses)
          .filter(([, seconds]) => seconds > 0)
          .map(([name, seconds]) => ({ name, seconds })),
      },
      providers: {
        online: online.filter((p) => status(p.id) === 'online').length,
        total: online.length,
        registered: registry.info.length - discovery.size,
        list: registry.info
          .filter((p) => !discovery.has(p.id))
          .map((p) => ({
            id: p.id,
            label: p.label,
            kind: p.kind,
            status: p.available ? status(p.id) : 'disabled',
            reason: p.reason,
            error: health.get(p.id)?.error,
          })),
      },
    });
  });

  /**
   * What the index holds: titles, published answers by result, stored provider answers. Read in small steps over narrow
   * covering indexes (see `index-counts.ts`) and kept for a minute: Insights is opened far less often than the index changes.
   */
  const answerCounts = createAnswerCountsCache(services.db);
  const indexCountsCache = createSlicedCache({
    ttlMs: 60_000,
    compute: async (yieldIfDue) => {
      const byResult: Record<string, number> = {};
      const total = { n: 0, withTrailers: 0, provisional: 0, optionalSkipped: 0 };
      const byType: Record<'movie' | 'series', Record<string, number>> = { movie: {}, series: {} };
      for (const { id } of profiles.list()) {
        for (const [result, c] of Object.entries(await answerCounts.get(id))) {
          byResult[result] = (byResult[result] ?? 0) + c.n;
          total.n += c.n;
          total.withTrailers += c.withTrailers;
          total.provisional += c.provisional;
          total.optionalSkipped += c.optionalSkipped;
        }
        await yieldIfDue();
        for (const { type, result, n } of typeCounts(services.db, id)) {
          const counts = byType[type as 'movie' | 'series'];
          if (counts) counts[result] = (counts[result] ?? 0) + n;
        }
        await yieldIfDue();
      }
      const titles = Number(
        (services.db.prepare('SELECT COUNT(*) AS n FROM idx_titles').get() as { n: number }).n,
      );
      await yieldIfDue();
      return {
        titles,
        answers: total.n,
        withTrailers: total.withTrailers,
        provisional: total.provisional,
        optionalSkipped: total.optionalSkipped,
        // Counted by the indexer thread (it owns the writes; a count walks the 98 MB table): null until its first report.
        candidates: services.index?.stats()?.candidates ?? null,
        byResult,
        byType,
      };
    },
  });
  // After a restart the first visit would pay for cold pages: fill the slow caches now, in slices, before anyone asks.
  if (options.warmCaches)
    setImmediate(() => {
      for (const cache of [providerHealthCache, indexCountsCache]) cache.get().catch(() => undefined);
    });
  async function indexCounts() {
    return { ...(await indexCountsCache.get()), dropped: services.index?.notes.dropped() ?? 0 };
  }

  /**
   * Coverage, index and budget, sources (with unique preferred wins), activity (alerts, new trailers) and the advanced
   * diagnostics (performance, upstream requests, AIOMetadata traffic), from small aggregates.
   */
  app.get<{ Querystring: { range?: string } }>('/api/insights', async (req, reply) => {
    const range = z.enum(['24h', '7d', '30d']).safeParse(req.query.range ?? '7d');
    if (!range.success)
      return reply
        .code(400)
        .send({ error: 'validation', issues: [{ path: 'range', message: 'must be 24h, 7d or 30d' }] });
    const days = range.data === '24h' ? 1 : range.data === '7d' ? 7 : 30;
    const hours = days * 24;
    const { insights, alerts, idMap } = services;
    const profileNames = Object.fromEntries(profiles.list().map((p) => [p.id, p.name]));
    const coverage = insights.coverage(days);
    services.metrics.flush();
    const live = services.index?.stats();
    const { queue, pauses } = indexerState();
    const upstreamDays = readUpstream(services.db, Math.min(days, 7));
    const today = new Date().toISOString().slice(0, 10);
    const traffic = insights.aiometadata(24 * Math.min(days, 7));
    const aiometadata = { hours: traffic.hours, coldWarm: traffic.coldWarm };
    return redactDeep({
      range: range.data,
      profileCount: profiles.list().length,
      performance: {
        ...readPerf(services.db, hours),
        eventLoopNow: services.metrics.eventLoop(),
      },
      upstream: upstreamDays.map((d) => ({ ...d, hosts: d.hosts.slice(0, 12) })),
      coverage: {
        ...coverage,
        byProfile: coverage.byProfile.map((p) => ({ ...p, name: profileNames[p.profileId] ?? p.profileId })),
      },
      topNone: insights.topNone(20, days),
      providers: {
        // Index mode: latencies, last errors and pauses live in the indexer thread (it makes the requests).
        health: insights
          .providerHealth(days)
          .filter((h) => !discovery.has(h.id))
          .map((h) => {
            const p = live?.providers.find((x) => x.id === h.id);
            return p ? { ...h, p50: p.p50, p95: p.p95, lastError: p.lastError ?? h.lastError } : h;
          }),
        uniqueWins: uniqueWins.get(),
        pauses,
        justwatchBreakerOpen: !!services.justwatch?.disabled(),
        idMap: { titles: idMap.size(), ...(idMap.meta() ?? {}) },
      },
      // The indexer's work list: backlog by priority and how long a person waited for a title to be indexed.
      queue: {
        queued: queue.queued,
        delayed: queue.delayed,
        byPriority: queue.byPriority,
        perHour: queue.perHour,
        doneToday: queue.doneToday,
        waitingSeconds: queue.waitingSeconds,
        timeToIndex: readTimeToIndex(services.db, hours),
      },
      // Upstream requests of the indexer today (UTC day) against the daily budget, per host family with its own cap, and
      // per host name from the request counters.
      budget: {
        requestsToday: queue.requestsToday,
        requestsCap: queue.budget,
        families: UPSTREAM_NAMES.map((name) => ({
          name,
          used: services.counters.get(`req:${name}`),
          cap: dailyCapOf(name, services.dailyCaps) ?? null,
        }))
          .filter((f) => f.used > 0 || f.cap !== null)
          .sort((a, b) => b.used - a.used),
        hosts: upstreamDays.find((d) => d.day === today)?.hosts ?? [],
      },
      index: { ...(await indexCounts()), ready: readiness(hours) },
      aiometadata,
      alerts: { counts: alerts.counts(), last: alerts.last(15), transports: alerts.transports() },
      newTrailers: services.trailerEvents.recent(30),
    });
  });

  /** Index counts and the newest trailers of a profile, kept for a minute and read in slices: Home polls every 30 s and the scan grows with the index. */
  const homeCaches = new Map<
    string,
    ReturnType<typeof createSlicedCache<Awaited<ReturnType<typeof computeHomeIndex>>>>
  >();
  function homeIndex(profileId: string) {
    let cache = homeCaches.get(profileId);
    if (!cache) {
      cache = createSlicedCache({ ttlMs: 60_000, compute: (y) => computeHomeIndex(profileId, y) });
      homeCaches.set(profileId, cache);
    }
    return cache.get();
  }
  /** `container` of a stream URL: own `/hls/<token>.m3u8` is HLS; for `/play/<token>` the stored candidate says. */
  function containerOf(url: string, imdbId: string, type: string): 'hls' | 'mp4' | 'webm' | undefined {
    const m = /\/(hls|play)\/([\w-]+)(?:\.m3u8)?(?:\?|$)/.exec(url);
    if (!m) return undefined;
    if (m[1] === 'hls') return 'hls';
    const token = services.db
      .prepare("SELECT payload FROM tokens WHERE id = ? AND kind = 'play'")
      .get(m[2]!) as { payload: string } | undefined;
    if (!token) return undefined;
    const { providerId, candidateId } = JSON.parse(token.payload) as {
      providerId: string;
      candidateId: string;
    };
    const rows = services.db
      .prepare('SELECT outcome FROM idx_candidates WHERE imdb_id = ? AND type = ? AND provider_id = ?')
      .all(imdbId, type, providerId) as { outcome: string }[];
    for (const row of rows) {
      const found = (
        JSON.parse(row.outcome) as { candidates?: { id: string; container?: 'hls' | 'mp4' | 'webm' }[] }
      ).candidates?.find((c) => c.id === candidateId);
      if (found) return found.container;
    }
    return undefined;
  }
  async function computeHomeIndex(profileId: string, yieldIfDue: () => Promise<void>) {
    const { db } = services;
    const byResult = await answerCounts.get(profileId);
    const stream = db.prepare(
      'SELECT body FROM idx_answers WHERE profile_id = ? AND imdb_id = ? AND type = ?',
    );
    const seen = new Set<string>();
    const events = services.trailerEvents
      .recent(60)
      .filter((e) => !seen.has(`${e.imdbId}/${e.type}`) && seen.add(`${e.imdbId}/${e.type}`))
      .slice(0, 8);
    const newTrailers = [];
    for (const e of events) {
      const row = stream.get(profileId, e.imdbId, e.type) as { body: string } | undefined;
      const first = row
        ? (JSON.parse(row.body) as { items?: { title: string; url: string }[] }).items?.[0]
        : undefined;
      const container = first?.url ? containerOf(first.url, e.imdbId, e.type) : undefined;
      newTrailers.push({
        ts: e.ts,
        imdbId: e.imdbId,
        type: e.type,
        ...(e.title ? { title: e.title } : {}),
        kind: e.kind,
        ...(e.provider ? { provider: e.provider } : {}),
        ...(first?.url
          ? { stream: { title: first.title, url: first.url, ...(container ? { container } : {}) } }
          : {}),
      });
      await yieldIfDue();
    }
    return {
      index: {
        titles: Number((db.prepare('SELECT COUNT(*) AS n FROM idx_titles').get() as { n: number }).n),
        answers: Object.values(byResult).reduce((n, r) => n + r.n, 0),
        withTrailers: Object.values(byResult).reduce((n, r) => n + r.withTrailers, 0),
        preferred: byResult['preferred']?.n ?? 0,
      },
      newTrailers,
    };
  }

  /**
   * Home from the index: what the index holds for one profile, the newest trailers with a stream that plays, AIOMetadata
   * traffic and answer time of the last 24 hours, and how often each title that needed attention was asked. Small
   * aggregates and primary-key reads only (no upstream request, no history scan beyond 24 hours).
   */
  app.get<{ Querystring: { profile?: string } }>('/api/home', async (req, reply) => {
    const all = profiles.list();
    const wanted = req.query.profile;
    const profile = wanted ? all.find((p) => p.id === wanted) : all[0];
    if (!profile) return reply.code(404).send({ error: wanted ? 'unknown profile' : 'no profile' });
    const { db, insights } = services;
    services.metrics.flush();
    const { index, newTrailers } = await homeIndex(profile.id);
    const traffic = insights.aiometadata(24);
    // Twenty-four hourly slots, hours without traffic as zero (the sparkline keeps its time axis).
    const answersOf = new Map(traffic.hours.map((h) => [h.hour, h.answers]));
    const hours = Array.from({ length: 24 }, (_, i) => {
      const hour = hourKey(Date.now() - (23 - i) * 3600_000);
      return { hour, answers: answersOf.get(hour) ?? 0 };
    });
    const { p99Ms, non200, requests } = readPerf(db, 24).meta;
    // Requests without the preferred result of this profile in 24 h, per title: the 50 most asked.
    const asked = (
      db
        .prepare(
          "SELECT imdb_id AS imdbId, type, COUNT(*) AS n FROM requests INDEXED BY requests_stats WHERE ts >= ? AND queued = 0 AND profile_id = ? AND result != 'preferred' GROUP BY imdb_id, type ORDER BY n DESC LIMIT 50",
        )
        .all(Date.now() - 24 * 3600_000, profile.id) as { imdbId: string; type: string; n: number }[]
    ).map((r) => ({ imdbId: r.imdbId, type: r.type, n: Number(r.n) }));
    return redactDeep({
      profile: { id: profile.id, name: profile.name, language: profile.settings.preferredLanguage },
      profileCount: all.length,
      index,
      newTrailers,
      aiometadata: {
        answers: hours.reduce((n, h) => n + h.answers, 0),
        hours,
        warmShare: traffic.coldWarm.warmShare,
      },
      meta: { requests, p99Ms, non200 },
      asked,
    });
  });

  const library = registerLibraryApi(
    app,
    { db: services.readDb, profiles, publicUrl: env.PUBLIC_URL },
    options,
  );
  registerNotifyRoutes(app, services);

  /** "Send test alert": goes out through the configured transports, once, only when someone presses the button. */
  app.post('/api/alerts/test', async () => redactDeep({ alert: await services.alerts.sendTest() }));

  /** Per-addon results of the generic addon provider, last 7 days. */
  app.get('/api/addon-stats', async () => ({ addons: await addonStatsCache.get() }));

  app.get('/api/providers', async () => {
    const health = await providerHealth();
    return {
      providers: registry.info
        .filter((p) => !discovery.has(p.id))
        .map((p) => ({
          ...p,
          last: health.get(p.id) ?? null,
          // Base languages for which the provider is core by default (the Settings page derives the default from these);
          // `coreFallback`: it is core for every language the table does not list.
          coreLanguages: Object.entries(CORE_BY_LANGUAGE)
            .filter(([, ids]) => ids.includes(p.id))
            .map(([language]) => language),
          coreFallback: CORE_DEFAULT.includes(p.id),
        })),
    };
  });

  // ---- profiles and settings ----
  app.get('/api/profiles', async () => ({ profiles: profiles.list().map(present) }));

  // Checks the id map source now (session + CSRF like every non-public route); the result is in the log and under
  // `GET /api/admin/idmap`.
  app.post('/api/admin/idmap-refresh', async (_req, reply) => {
    // The indexer thread downloads and swaps the map (the serving thread never does); the result is in the log.
    services.index?.refreshIdMap();
    return reply.code(202).send({ started: true });
  });
  app.get('/api/admin/idmap', async () => ({
    titles: services.idMap.size(),
    perColumn: services.idMap.counts(),
    running: services.idMap.running(),
    meta: services.idMap.meta() ?? null,
  }));

  app.post('/api/profiles', async (req, reply) => {
    const body = profileBody.parse(req.body ?? {});
    // A new profile starts in the installation's language (PROFILE_LANGUAGE / DEFAULT_LANGUAGE) unless it brings its own.
    const given = body.settings ?? {};
    const plain = typeof given === 'object' && given !== null && !Array.isArray(given);
    const settings = settingsSchema.parse(plain ? { ...profileDefaults(env), ...given } : given);
    assertProviders(settings.enabledProviders);
    const created = await retryBusy(() => profiles.create(body.name ?? 'profile', settings));
    services.syncAddonSecrets();
    return reply.code(201).send(present(created));
  });

  app.get<{ Params: { id: string } }>('/api/profiles/:id', async (req, reply) => {
    const p = PROFILE_ID.test(req.params.id) ? profiles.get(req.params.id) : undefined;
    return p ? present(p) : reply.code(404).send({ error: 'not found' });
  });

  app.put<{ Params: { id: string } }>('/api/profiles/:id', async (req, reply) => {
    const existing = PROFILE_ID.test(req.params.id) ? profiles.get(req.params.id) : undefined;
    if (!existing) return reply.code(404).send({ error: 'not found' });
    const managed = managedOf(existing.id);
    if (managed) return managedConflict(reply, managed);
    // The manifest URL never changes; only name and settings do.
    const body = profileBody.parse(req.body ?? {});
    const parsed = settingsSchema.parse(body.settings ?? existing.settings);
    // A provider list that is still the old language's default was never chosen: a language change brings the new defaults.
    // Opt-in providers (and lists saved when they were still on by default) do not count as an edit.
    const before = defaultProvidersFor(existing.settings.preferredLanguage);
    const optIn = optInProvidersFor(existing.settings.preferredLanguage);
    const current = parsed.enabledProviders.filter((id) => !optIn.includes(id));
    const untouched = current.length === before.length && before.every((id) => current.includes(id));
    const settings =
      parsed.preferredLanguage !== existing.settings.preferredLanguage && untouched
        ? { ...parsed, enabledProviders: defaultProvidersFor(parsed.preferredLanguage) }
        : parsed;
    assertProviders(settings.enabledProviders);
    const saved = await retryBusy(() => {
      if (body.name !== undefined) profiles.rename(existing.id, body.name);
      return profiles.update(existing.id, settings)!;
    });
    services.index?.profileChanged(saved.id);
    services.syncAddonSecrets();
    return present(saved);
  });

  app.delete<{ Params: { id: string } }>('/api/profiles/:id', async (req, reply) => {
    if (profiles.list().length <= 1)
      return reply.code(409).send({ error: 'the last profile cannot be deleted' });
    if (!PROFILE_ID.test(req.params.id) || !profiles.get(req.params.id))
      return reply.code(404).send({ error: 'not found' });
    const id = req.params.id;
    const managed = managedOf(id);
    if (managed) return managedConflict(reply, managed);
    await retryBusy(() => {
      profiles.delete(id);
      titleOverridesWrite.dropProfile(id);
      createWatchedTitles(services.db).dropProfile(id);
    });
    services.syncAddonSecrets();
    return reply.code(204).send();
  });

  // ---- history ----
  app.get<{
    Querystring: { result?: string; provider?: string; limit?: string; offset?: string; queued?: string };
  }>('/api/requests', async (req) => {
    const { result, provider } = req.query;
    const { items, total } = await history.listSliced(
      {
        result: result && /^[a-z-]{1,20}$/.test(result) ? result : undefined,
        provider: provider && /^[a-z0-9-]{1,40}$/.test(provider) ? provider : undefined,
        // lookups of a warm run are kept apart: ?queued=1 lists them
        queued: req.query.queued === '1',
        limit: Math.min(Math.max(Number(req.query.limit) || 50, 1), 200),
        offset: Math.max(Number(req.query.offset) || 0, 0),
      },
      sliceScheduler(),
    );
    return redactDeep({ items, total });
  });

  app.get<{ Params: { id: string } }>('/api/requests/:id', async (req, reply) => {
    const record = REQUEST_ID.test(req.params.id) ? history.get(req.params.id) : undefined;
    return record ? redactDeep(record) : reply.code(404).send({ error: 'not found' });
  });

  app.get<{ Params: { id: string } }>('/api/requests/:id/log.txt', async (req, reply) => {
    const record = REQUEST_ID.test(req.params.id) ? history.get(req.params.id) : undefined;
    if (!record) return reply.code(404).send({ error: 'not found' });
    return reply
      .header('Content-Type', 'text/plain; charset=utf-8')
      .header(
        'Content-Disposition',
        `attachment; filename="trailerdock-${record.imdbId}-${record.id}.log.txt"`,
      )
      .send(`${record.log}\n`);
  });

  /** Re-runs a request with the profile's current settings; provider answers come from the cache. */
  app.post<{ Params: { id: string } }>('/api/requests/:id/rerun', async (req, reply) => {
    const record = REQUEST_ID.test(req.params.id) ? history.get(req.params.id) : undefined;
    if (!record) return reply.code(404).send({ error: 'not found' });
    if (!profiles.get(record.profileId))
      return reply.code(409).send({ error: 'the profile of this request no longer exists' });
    const result = await resolver.resolve({
      profileId: record.profileId,
      imdbId: record.imdbId,
      type: record.type,
      rerunOf: record.id,
    });
    return redactDeep(result.record);
  });

  // ---- Apple id overrides ----
  app.get('/api/overrides', async () => ({ overrides: overrides.list() }));

  app.put<{ Params: { imdbId: string } }>('/api/overrides/:imdbId', async (req, reply) => {
    const imdbId = parseImdbId(req.params.imdbId);
    if (!imdbId) return badId(reply);
    const body = overrideBody.parse(req.body ?? {});
    try {
      await retryBusy(() => overrides.set({ imdbId, appleId: body.appleId, kind: body.kind }));
      // The ids of the title changed: the index fetches it again (the Apple source reads the new id).
      services.index?.refetch(imdbId, body.kind === 'show' ? 'series' : 'movie');
    } catch (error) {
      return reply
        .code(400)
        .send({ error: 'validation', issues: [{ path: 'appleId', message: (error as Error).message }] });
    }
    return overrides.get(imdbId);
  });

  app.delete<{ Params: { imdbId: string } }>('/api/overrides/:imdbId', async (req, reply) => {
    const imdbId = parseImdbId(req.params.imdbId);
    if (!imdbId) return badId(reply);
    const before = overrides.get(imdbId);
    await retryBusy(() => overrides.delete(imdbId));
    if (before) services.index?.refetch(imdbId, before.kind === 'show' ? 'series' : 'movie');
    return reply.code(204).send();
  });

  // ---- Gaps: the most-asked titles without a trailer, and the per-profile mute list ----
  const gapsRead = createGaps({ db: services.readDb, answerCounts: (id) => answerCounts.get(id) });
  const gapsWrite = createGaps({ db: services.db });
  const mutedParams = z
    .object({
      profileId: z.string().regex(PROFILE_ID),
      type: z.enum(['movie', 'series']),
      imdbId: z.string().trim().max(40),
    })
    .strict();

  app.get<{ Querystring: { range?: string; profile?: string; limit?: string } }>(
    '/api/gaps',
    async (req, reply) => {
      const range = z.enum(['24h', '7d', '30d']).safeParse(req.query.range ?? '7d');
      if (!range.success)
        return reply
          .code(400)
          .send({ error: 'validation', issues: [{ path: 'range', message: 'must be 24h, 7d or 30d' }] });
      const profileId = req.query.profile ?? profiles.list()[0]!.id;
      if (!PROFILE_ID.test(profileId) || !profiles.get(profileId))
        return reply.code(404).send({ error: 'not found' });
      const days = range.data === '24h' ? 1 : range.data === '7d' ? 7 : 30;
      const limit = z.coerce.number().int().min(1).max(50).optional().safeParse(req.query.limit);
      if (!limit.success)
        return reply
          .code(400)
          .send({ error: 'validation', issues: [{ path: 'limit', message: 'must be 1 to 50' }] });
      // With a limit (the Overview's few rows): those titles only, without the muted list and the index counts.
      if (limit.data)
        return redactDeep({
          range: range.data,
          profileName: profiles.get(profileId)!.name,
          profileId,
          lastResort: profiles.get(profileId)!.settings.unknownLanguageLastResort,
          items: await gapsRead.mostAsked(profileId, days, limit.data, sliceScheduler()),
        });
      return redactDeep({
        range: range.data,
        profileName: profiles.get(profileId)!.name,
        ...(await gapsRead.report(
          profileId,
          days,
          profiles.get(profileId)!.settings.unknownLanguageLastResort,
          sliceScheduler(),
        )),
      });
    },
  );

  for (const method of ['PUT', 'DELETE'] as const) {
    app.route<{ Params: Record<string, string> }>({
      method,
      url: '/api/muted/:profileId/:type/:imdbId',
      handler: async (req, reply) => {
        const params = mutedParams.parse(req.params);
        const imdbId = parseImdbId(params.imdbId);
        if (!imdbId) return badId(reply);
        if (!profiles.get(params.profileId)) return reply.code(404).send({ error: 'not found' });
        await retryBusy(() =>
          method === 'PUT'
            ? gapsWrite.mute(params.profileId, imdbId, params.type)
            : gapsWrite.unmute(params.profileId, imdbId, params.type),
        );
        return reply.code(204).send();
      },
    });
  }

  // ---- what is served now ----
  const indexReader = createIndexReader(services.readDb);

  // ---- Pin, hide and allow-unknown per title ----
  const titleOverridesRead = createTitleOverrides(services.readDb);
  const tokenPayload = services.readDb.prepare('SELECT payload FROM tokens WHERE id = ? AND kind = ?');
  const titleOverridesWrite = createTitleOverrides(services.db);
  const titleParams = z
    .object({
      profileId: z.string().regex(PROFILE_ID),
      type: z.enum(['movie', 'series']),
      imdbId: z.string().trim().max(40),
    })
    .strict();
  const titleOverrideBody = z
    .object({ action: z.enum(['pin', 'hide', 'allow-unknown']), key: z.string().max(40).optional() })
    .strict()
    .superRefine((body, ctx) => {
      if (body.action === 'allow-unknown' ? body.key !== undefined : !CANDIDATE_KEY.test(body.key ?? ''))
        ctx.addIssue({
          code: 'custom',
          path: ['key'],
          message:
            body.action === 'allow-unknown' ? 'allow-unknown takes no key' : 'a trailer key is required',
        });
    });

  /** The overrides with what the stored candidates say about each trailer they name (a trailer that is gone is marked). */
  function describeOverrides(o: TitleOverrides, candidates: Candidate[]) {
    const info = (key: string) => {
      const c = candidates.find((x) => candidateKey(x) === key);
      return c
        ? {
            key,
            title: c.title ?? null,
            source: c.sourceLabel ?? c.providerId,
            height: c.height ?? null,
          }
        : { key, title: null, source: null, height: null, gone: true };
    };
    return {
      ...(o.pin ? { pin: info(o.pin) } : {}),
      hidden: o.hidden.map(info),
      allowUnknown: o.allowUnknown,
      ...(o.wrongLanguage ? { wrongLanguage: o.wrongLanguage } : {}),
    };
  }
  const storedCandidates = (imdbId: string, type: 'movie' | 'series') =>
    indexReader.candidates(imdbId, type).flatMap((r) => r.outcome.candidates);

  /** The title's current overrides; the same shape as `overrides` in `GET /api/answers`. */
  app.get<{ Params: Record<string, string> }>(
    '/api/title-overrides/:profileId/:type/:imdbId',
    async (req, reply) => {
      const params = titleParams.parse(req.params);
      const imdbId = parseImdbId(params.imdbId);
      if (!imdbId) return badId(reply);
      if (!profiles.get(params.profileId)) return reply.code(404).send({ error: 'not found' });
      return redactDeep(
        describeOverrides(
          titleOverridesRead.get(params.profileId, imdbId, params.type),
          storedCandidates(imdbId, params.type),
        ),
      );
    },
  );

  /**
   * A person's write. The answer is rebuilt from the stored candidates by the indexer thread (a message, no upstream request);
   * `GET /api/answers` says `current: false` until that has happened.
   */
  app.put<{ Params: Record<string, string> }>(
    '/api/title-overrides/:profileId/:type/:imdbId',
    async (req, reply) => {
      const params = titleParams.parse(req.params);
      const body = titleOverrideBody.parse(req.body ?? {});
      const imdbId = parseImdbId(params.imdbId);
      if (!imdbId) return badId(reply);
      if (!profiles.get(params.profileId)) return reply.code(404).send({ error: 'not found' });
      const candidates = storedCandidates(imdbId, params.type);
      if (body.key && !candidates.some((c) => c.url && candidateKey(c) === body.key))
        return reply.code(400).send({
          error: 'validation',
          issues: [{ path: 'key', message: 'not a playable trailer of this title' }],
        });
      const ok = await retryBusy(() =>
        titleOverridesWrite.set(params.profileId, imdbId, params.type, body.action, body.key ?? ''),
      );
      if (!ok) return reply.code(409).send({ error: 'too many hidden trailers' });
      services.index?.titleChanged(params.profileId, imdbId, params.type);
      library.expire(params.profileId);
      return redactDeep(
        describeOverrides(titleOverridesWrite.get(params.profileId, imdbId, params.type), candidates),
      );
    },
  );

  app.delete<{ Params: Record<string, string>; Querystring: { action?: string; key?: string } }>(
    '/api/title-overrides/:profileId/:type/:imdbId',
    async (req, reply) => {
      const params = titleParams.parse(req.params);
      const body = titleOverrideBody.parse({
        action: req.query.action,
        ...(req.query.key !== undefined ? { key: req.query.key } : {}),
      });
      const imdbId = parseImdbId(params.imdbId);
      if (!imdbId) return badId(reply);
      if (!profiles.get(params.profileId)) return reply.code(404).send({ error: 'not found' });
      await retryBusy(() =>
        titleOverridesWrite.remove(params.profileId, imdbId, params.type, body.action, body.key ?? ''),
      );
      services.index?.titleChanged(params.profileId, imdbId, params.type);
      library.expire(params.profileId);
      return reply.code(204).send();
    },
  );

  /**
   * The answer the index serves for a title and profile (what AIOMetadata and its clients get), read from the serving thread's
   * connection: no upstream request. The history keeps what was delivered at request time; this is what is served now.
   */
  app.get<{ Params: { type: string; imdbId: string }; Querystring: { profile?: string } }>(
    '/api/answers/:type/:imdbId',
    async (req, reply) => {
      const type = req.params.type === 'movie' || req.params.type === 'series' ? req.params.type : undefined;
      if (!type)
        return reply
          .code(400)
          .send({ error: 'validation', issues: [{ path: 'type', message: 'movie or series' }] });
      const imdbId = parseImdbId(req.params.imdbId);
      if (!imdbId) return badId(reply);
      const wanted = req.query.profile;
      if (wanted !== undefined && !PROFILE_ID.test(wanted))
        return reply.code(404).send({ error: 'not found' });
      const profile = wanted ? profiles.get(wanted) : profiles.list()[0];
      if (!profile) return reply.code(404).send({ error: 'not found' });
      const row = indexReader.answer(profile.id, imdbId, type);
      if (!row) return reply.code(404).send({ error: 'not found' });
      const overrides = titleOverridesRead.get(profile.id, imdbId, type);
      const candidates = indexReader.candidates(imdbId, type).flatMap((r) => r.outcome.candidates);
      const candidateIdOf = (kind: 'hls' | 'play', token: string): string | undefined => {
        const found = tokenPayload.get(token, kind) as { payload: string } | undefined;
        return found ? (JSON.parse(found.payload) as { candidateId?: string }).candidateId : undefined;
      };
      return redactDeep({
        profileId: profile.id,
        imdbId,
        type,
        title: row.body.name === imdbId ? undefined : row.body.name,
        result: row.result,
        reason: row.reason,
        trailers: row.trailers,
        builtAt: row.builtAt,
        freshUntil: row.freshUntil,
        provisional: row.provisional,
        /** The profile's settings as they are now (the answer may still be built with older ones). */
        settings: {
          preferredLanguage: profile.settings.preferredLanguage,
          fallbackEnabled: profile.settings.fallbackEnabled,
          fillMissingSeasons: profile.settings.fillMissingSeasons,
          latestSeasonFirst: profile.settings.latestSeasonFirst,
          unknownLanguageLastResort: profile.settings.unknownLanguageLastResort,
        },
        /**
         * False while the profile's settings or the title's overrides changed since the answer was built (it is republished
         * soon).
         */
        current:
          row.fingerprint === fingerprint(profile.settings, env.PUBLIC_URL) &&
          (row.body.overrides ?? '') === overridesHash(overrides),
        overrides: describeOverrides(overrides, candidates),
        items: row.body.items.map((item, i) => ({
          n: i + 1,
          title: item.title,
          description: item.description,
          thumbnail: item.thumbnail,
          url: item.url,
          // `/play` redirects, so the URL alone does not say what the player gets: the stored candidate does.
          container: candidates.find(
            (c) =>
              c.title && item.description?.startsWith(`${c.title} · ${c.sourceLabel ?? c.providerId} · `),
          )?.container,
          ...describeItem(item),
          key: servedKey(item.url, candidates, candidateIdOf),
        })),
      });
    },
  );

  /** Lets the UI resolve an IMDb id on demand. */
  app.post('/api/resolve', async (req, reply) => {
    const body = resolveBody.parse(req.body ?? {});
    const imdbId = parseImdbId(body.imdbId);
    if (!imdbId) return badId(reply);
    const profileId = body.profileId ?? profiles.list()[0]!.id;
    if (!profiles.get(profileId)) return reply.code(404).send({ error: 'not found' });
    return redactDeep(
      (await resolver.resolve({ profileId, imdbId, type: body.type, quiet: body.quiet })).record,
    );
  });

  // ---- Title page: index facts, unused trailers, refresh and marks ----
  registerTitleRoutes(app, services, library.expire);

  // ---- Settings: what a change or a source turned off would do ----
  registerImpactApi(app, services, assertProviders);

  // ---- Settings: provider numbers, dry run, Connect ----

  /** Per source: what it supports for a language, 7-day outcomes and speed, unique preferred wins. Small aggregates only. */
  app.get<{ Querystring: { language?: string } }>('/api/provider-stats', async (req, reply) => {
    const language = req.query.language ?? profiles.list()[0]?.settings.preferredLanguage ?? 'en-US';
    if (typeof language !== 'string' || language.length > 35 || !parseTag(language))
      return reply.code(400).send({
        error: 'validation',
        issues: [{ path: 'language', message: 'must be a BCP-47 tag' }],
      });
    const wins = uniqueWins.get();
    const health = services.insights.providerHealth(7);
    return {
      days: 7,
      uniqueWins: wins ? { days: wins.days, preferred: wins.preferred } : null,
      providers: registry.providers
        .filter((p) => p.kind === 'direct')
        .map((p) => {
          const h = health.find((x) => x.id === p.id);
          return {
            id: p.id,
            // The media types the source delivers for this language (a source that supports one type is "films only" or
            // "series only").
            types: (['movie', 'series'] as const).filter((t) => p.supports(language, t)),
            ok: h?.ok ?? 0,
            empty: h?.empty ?? 0,
            failed: (h?.failed ?? 0) + (h?.timeout ?? 0),
            avgMs: h?.avgMs ?? null,
            uniqueWins: wins ? (wins.byProvider[p.id] ?? 0) : null,
          };
        }),
    };
  });
  /**
   * Dry run: the answer the unsaved settings would give for a title, selected from the stored candidates. Works for a
   * profile the environment manages too (it saves nothing). No upstream request, no write.
   */
  app.post('/api/preview', async (req, reply) => {
    const body = previewBody.parse(req.body ?? {});
    const imdbId = parseImdbId(body.imdbId);
    if (!imdbId) return badId(reply);
    const profile = profiles.get(body.profileId ?? profiles.list()[0]!.id);
    if (!profile) return reply.code(404).send({ error: 'not found' });
    const settings = settingsSchema.parse(body.settings ?? profile.settings);
    assertProviders(settings.enabledProviders);
    const types = body.type ? [body.type] : (['movie', 'series'] as const);
    const run = (type: 'movie' | 'series') => {
      const rows = indexReader.candidates(imdbId, type);
      return previewAnswer({
        settings,
        imdbId,
        type,
        rows,
        info: indexReader.title(imdbId, type),
        registry,
        overrides: titleOverridesRead.get(profile.id, imdbId, type),
        now: Date.now(),
      });
    };
    const first = run(types[0]!);
    return { imdbId, ...(first.indexed || types.length < 2 ? first : run(types[1]!)) };
  });

  /** Is AIOMetadata asking? The last meta request, the traffic of 24 h and how much of it was answered warm. */
  app.get('/api/connect', async () => {
    services.metrics.flush();
    const traffic = services.insights.aiometadata(24);
    const last = services.readDb.prepare('SELECT MAX(last_requested) AS at FROM idx_titles').get() as {
      at: number | null;
    };
    return {
      lastRequestAt: last.at ? Number(last.at) : null,
      answers24h: traffic.hours.reduce((n, h) => n + h.answers, 0),
      warmShare: traffic.coldWarm.warmShare,
    };
  });
}
