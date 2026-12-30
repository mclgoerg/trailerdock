import { createHash, randomBytes } from 'node:crypto';
import { retryBusy } from './db/index.js';
import { buildAnswer, type IndexedRun } from './answer.js';
import type { TokenPayload, Tokens } from './addon/tokens.js';
import type { CachedResult, createCachedLookup } from './cache/store.js';
import type { Insights } from './insights.js';
import { compareCandidates, type TrailerEvents } from './trailer-events.js';
import type { History } from './history/store.js';
import type { FetchTiming, RequestRecord } from './history/types.js';
import type { IdResolver } from './ids/resolve-ids.js';
import { redactText } from './log/redact.js';
import { withTiming, type Http } from './net/http.js';
import { RateLimitWaitError } from './net/limiter.js';
import type { Registry } from './providers/index.js';
import { coreProviders } from './providers/tier.js';
import type {
  AddonRun,
  Candidate,
  DecisionEvent,
  ExternalIds,
  MediaType,
  TrailerProvider,
} from './providers/types.js';
import { marketCountry } from './providers/markets.js';
import { selectTrailers } from './selection/select.js';
import type { Profiles } from './settings/store.js';
import type { Settings } from './settings/schema.js';
import { lifetimeFor, stageOf, type Stage } from './ttl.js';

const IMDB_ID = /^tt\d{5,12}$/;

/** `tt123:1:2` (series episode) → `tt123`. Returns null for anything that is not an IMDb id. */
export function parseImdbId(raw: string): string | null {
  const id = raw.split(':')[0] ?? '';
  return IMDB_ID.test(id) ? id : null;
}

/**
 * A provider run could not finish because its host's limiter refused a request (queue wait exceeded, host paused, daily
 * budget used up). That says nothing about the provider: the run is dropped (nothing cached, nothing stored) and the
 * title is tried again later.
 */
export class DeferredError extends Error {
  /** The refusal lasts (a pause, a used-up daily budget): the title is degraded and retried after hours, not minutes. */
  constructor(
    message: string,
    readonly blocked = false,
    /** Why the limiter refused: a used-up daily budget is waited out until the next UTC day, a pause for hours. */
    readonly reason: 'queue' | 'paused' | 'budget' = 'queue',
  ) {
    super(message);
    this.name = 'DeferredError';
  }
}

/** The same `Http`, calling `onDeferred` for every request the limiter refused (the error still propagates). */
function withDeferral(http: Http, onDeferred: (error: RateLimitWaitError) => void): Http {
  const watch =
    <A extends unknown[], R>(fn: (...args: A) => Promise<R>) =>
    async (...args: A): Promise<R> => {
      try {
        return await fn(...args);
      } catch (error) {
        if (error instanceof RateLimitWaitError) onDeferred(error);
        throw error;
      }
    };
  return {
    get: watch(http.get.bind(http)),
    getText: watch(http.getText.bind(http)),
    getJson: watch(http.getJson.bind(http)) as Http['getJson'],
  };
}

export interface ProviderOutcome {
  status: 'ok' | 'empty' | 'failed';
  candidates: Candidate[];
  error?: string;
  durationMs: number;
  notes: string[];
  at: number;
  /** Some sub-requests failed: the answer is incomplete and cached only briefly. */
  partial?: boolean;
  /** A refresh failed and this is the previous, stale answer. */
  refreshError?: string;
  addons?: AddonRun[];
  timing?: FetchTiming;
}

/** A stored outcome that can be trusted as a whole: it did not fail, was not partial and its last refresh did not fail. */
export const isComplete = (o: ProviderOutcome | undefined): o is ProviderOutcome =>
  !!o && o.status !== 'failed' && !o.partial && !o.refreshError;

/**
 * A partial refresh (some sub-requests failed) must not replace a complete answer with less: the candidates of the complete
 * answer that the refresh did not return are kept. The result is still marked partial (it is retried soon); a caller that
 * stores it as the answer of record may clear the flag.
 */
export function keepWhatWasComplete(
  previous: ProviderOutcome | undefined,
  next: ProviderOutcome,
): ProviderOutcome {
  if (!next.partial || !isComplete(previous)) return next;
  const have = new Set(next.candidates.map((c) => c.id));
  const kept = previous.candidates.filter((c) => !have.has(c.id));
  if (!kept.length) return next;
  return {
    ...next,
    status: 'ok',
    candidates: [...next.candidates, ...kept],
    notes: [
      ...next.notes,
      `partial refresh: ${kept.length} candidate(s) of the previous complete answer kept`,
    ],
  };
}

/** What a background run found, for the index: the ids, the title info and every provider's outcome. */
export interface WarmFound {
  ids?: ExternalIds;
  info?: Awaited<ReturnType<IdResolver>>['info'];
  idsError?: string;
  /** An optional id source could not answer (JustWatch): noted in the decision log, never a reason to fetch again. */
  idsOptionalError?: string;
  /** JustWatch's daily budget is used up and the Apple id is still missing: the title waits for the budget. */
  budgetBlocked?: boolean;
  runs: { providerId: string; languages?: string[]; outcome?: ProviderOutcome; skipped?: string }[];
}

export interface ResolveDeps {
  http: Http;
  registry: Registry;
  profiles: Profiles;
  ids: IdResolver;
  cached: ReturnType<typeof createCachedLookup>;
  history: History;
  tokens: Tokens;
  publicUrl: string;
  /** Receives every decision log line (already redacted). */
  logLine?: (line: string) => void;
  /** Re-registers the secrets hidden in addon URLs (called before the addon provider runs). */
  syncAddonSecrets?: () => void;
  now?: () => number;
  /** Small aggregates for the Insights page (coverage, provider health). */
  insights?: Insights;
  /** "New trailer found" events (a refresh that yields a new or better trailer than the answer before it). */
  trailerEvents?: TrailerEvents;
  /** Why a provider's host cannot be asked now (paused, daily budget used up); that provider is then skipped, not failed. */
  blocked?: (providerId: string) => string | undefined;
  /** Whether that block is a used-up daily budget (the provider waits for the next UTC day) rather than a pause. */
  budgetBlocked?: (providerId: string) => boolean;
  /** The candidates the index stored for a provider and language set (a read; the last resort of `findCandidate`). */
  stored?: (
    providerId: string,
    imdbId: string,
    type: MediaType,
    languages: string[],
  ) => Candidate[] | undefined;
  /** Warms the trimmed master for every `/hls` URL in an answer. */
  onHls?: (token: string, payload: TokenPayload, masterUrl?: string) => void;
}

export interface ResolveResult {
  record: RequestRecord;
  /** Cache-Control for the HTTP answer. */
  cacheControl: string;
  /** Unknown profile: nothing was resolved. */
  profileFound: boolean;
}

interface RunState {
  provider: TrailerProvider;
  startedAt: number;
  promise: Promise<void>;
  /** The wanted languages this provider supports; tokens carry them to find the same cache entry again. */
  languages?: string[];
  outcome?: ProviderOutcome;
  cached?: boolean;
  stale?: boolean;
  skipped?: string;
  /** Skipped because its host is paused or out of budget: the title is incomplete, not failed. */
  blocked?: boolean;
  /** The block is a used-up daily budget (it ends at midnight UTC). */
  budget?: boolean;
  /** The run was cut short by the host's limiter (queue wait, pause, budget): tried again later, not a failure. */
  deferred?: boolean;
}

/** Cache key part: only the ids a provider reads, so an unrelated id change (an Apple override) refetches nothing else. */
const idsKey = (provider: TrailerProvider, ids: ExternalIds): string =>
  createHash('sha1')
    .update(
      JSON.stringify(
        provider.cacheKeyIds?.(ids) ?? [
          ids.apple?.id,
          ids.allocine,
          ids.allocineSeries,
          ids.mubi,
          ids.tmdbId,
          ids.originalLanguage,
        ],
      ),
    )
    .digest('hex')
    .slice(0, 10);

/** Whether a series' seasons are filled from other languages (the original one first, then the fallback list). */
export const fillsSeasons = (settings: Settings, type?: MediaType): boolean =>
  type === 'series' && settings.fillMissingSeasons;

/** The languages a title is looked up in: the fallback list counts when fallback is on, or for a series that fills seasons. */
export function wantedLanguages(settings: Settings, type?: MediaType): string[] {
  return [
    ...new Set([
      settings.preferredLanguage,
      ...(settings.fallbackEnabled || fillsSeasons(settings, type) ? settings.fallbackLanguages : []),
    ]),
  ];
}

/**
 * Why a provider has nothing to do for the wanted languages. A source that supports them for the other media type only
 * (iTunes, moviejones.de and kino.de cover films) says so instead of claiming the language is unsupported.
 */
export function unsupportedNote(
  provider: Pick<TrailerProvider, 'supports'>,
  wanted: readonly string[],
  type: MediaType,
): string {
  const other: MediaType = type === 'movie' ? 'series' : 'movie';
  if (wanted.some((l) => provider.supports(l, other)))
    return type === 'series' ? 'films only: not asked for series' : 'series only: not asked for films';
  return `no wanted language supported (${wanted.join(', ')})`;
}

export function createResolver(deps: ResolveDeps) {
  const now = deps.now ?? (() => Date.now());

  function cacheKey(
    provider: TrailerProvider,
    imdbId: string,
    type: MediaType,
    languages: string[],
    ids: ExternalIds,
    addonUrls: string[],
    fillMissingSeasons = false,
  ) {
    const extra =
      provider.id === 'stremio-addon'
        ? createHash('sha1').update(addonUrls.join('\n')).digest('hex').slice(0, 10)
        : (provider.cacheVersion?.(type, fillMissingSeasons) ?? '');
    return `prov:${provider.id}:${type}:${imdbId}:${[...languages].sort().join(',')}:${idsKey(provider, ids)}:${extra}`;
  }

  /** Runs one provider with a hard timeout and turns every outcome into a cacheable value. */
  async function execute(
    provider: TrailerProvider,
    base: {
      imdbId: string;
      type: MediaType;
      ids: ExternalIds;
      languages: string[];
      addonUrls: string[];
      fillMissingSeasons?: boolean;
    },
    previous?: ProviderOutcome,
  ): Promise<ProviderOutcome> {
    const started = now();
    if (provider.id === 'stremio-addon') deps.syncAddonSecrets?.();
    const notes: string[] = [];
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), provider.timeoutMs ?? 12000);
    const log = (e: DecisionEvent) => notes.push(`${e.level === 'warn' ? 'warning: ' : ''}${e.message}`);
    // Logged on the runs that read the original language (the others would repeat it).
    const conflict = base.ids.originalLanguageConflict;
    if (
      conflict &&
      idsKey(provider, base.ids) !== idsKey(provider, { ...base.ids, originalLanguage: undefined })
    )
      log({
        level: 'warn',
        providerId: provider.id,
        message: `original language: TMDB says ${conflict.tmdb}, the id map (Wikidata) says ${conflict.idmap}; using ${conflict.idmap}`,
      });
    const incomplete: string[] = [];
    const addons: AddonRun[] = [];
    const ttfb: { host: string; ttfbMs: number; queueMs: number }[] = [];
    let deferredBy: RateLimitWaitError | undefined;
    const http = withTiming(
      withDeferral(deps.http, (e) => (deferredBy ??= e)),
      (t) => ttfb.push(t),
    );
    const timing = (): FetchTiming | undefined =>
      ttfb.length
        ? {
            requests: ttfb.length,
            ttfbMs: ttfb[0]!.ttfbMs,
            ttfbMaxMs: Math.max(...ttfb.map((t) => t.ttfbMs)),
            queueMaxMs: Math.max(...ttfb.map((t) => t.queueMs)),
          }
        : undefined;
    try {
      const candidates = await provider.fetch({
        imdbId: base.imdbId,
        type: base.type,
        ids: base.ids,
        languages: base.languages,
        http,
        log,
        partial: (reason) => incomplete.push(reason),
        signal: controller.signal,
        options: { addonUrls: base.addonUrls },
        addonRun: (run) => addons.push(run),
        ...(base.fillMissingSeasons ? { fillMissingSeasons: true } : {}),
      });
      // A request the limiter refused, even one the provider absorbed, makes the run incomplete in a way that is ours.
      if (deferredBy)
        throw new DeferredError(deferredBy.message, deferredBy.reason !== 'queue', deferredBy.reason);
      // Selection ranks the original language right after the preferred one when it fills seasons of a series.
      if (base.type === 'series' && base.ids.originalLanguage)
        for (const candidate of candidates) candidate.originalLanguage = base.ids.originalLanguage;
      // A refresh (there was an answer before) that found something new or better is recorded as an event.
      if (previous && previous.status !== 'failed' && provider.kind === 'direct' && deps.trailerEvents) {
        for (const change of compareCandidates(previous.candidates, candidates, base.languages))
          deps.trailerEvents.record({
            imdbId: base.imdbId,
            type: base.type,
            title: base.ids.title,
            kind: change.kind,
            provider: provider.id,
            source: change.source,
            detail: change.detail,
          });
      }
      return keepWhatWasComplete(previous, {
        status: candidates.length ? 'ok' : 'empty',
        candidates,
        durationMs: now() - started,
        notes: incomplete.length ? [...notes, `incomplete: ${incomplete.join('; ')}`] : notes,
        at: now(),
        ...(addons.length ? { addons } : {}),
        ...(timing() ? { timing: timing() } : {}),
        ...(incomplete.length ? { partial: true } : {}),
      });
    } catch (error) {
      if (error instanceof DeferredError) throw error;
      if (deferredBy)
        throw new DeferredError(deferredBy.message, deferredBy.reason !== 'queue', deferredBy.reason);
      const reason = controller.signal.aborted
        ? 'timeout'
        : redactText((error as Error)?.message ?? String(error));
      if (previous && previous.status !== 'failed') {
        return {
          ...previous,
          notes: [...previous.notes, `refresh failed: ${reason}`],
          refreshError: reason,
          at: now(),
        };
      }
      return {
        status: 'failed',
        candidates: [],
        error: reason,
        durationMs: now() - started,
        notes,
        at: now(),
        ...(addons.length ? { addons } : {}),
        ...(timing() ? { timing: timing() } : {}),
      };
    } finally {
      clearTimeout(timer);
    }
  }

  function runCached(
    provider: TrailerProvider,
    base: {
      imdbId: string;
      type: MediaType;
      ids: ExternalIds;
      languages: string[];
      addonUrls: string[];
      fillMissingSeasons?: boolean;
    },
    stage: Stage,
    force = false,
    awaitStale = false,
  ): Promise<CachedResult<ProviderOutcome>> {
    return deps.cached<ProviderOutcome>(
      cacheKey(
        provider,
        base.imdbId,
        base.type,
        base.languages,
        base.ids,
        base.addonUrls,
        base.fillMissingSeasons,
      ),
      (o) =>
        lifetimeFor(
          o.refreshError ? 'refresh-failed' : o.partial ? 'partial' : o.status,
          stage,
          o.candidates.map((c) => c.expiresAt),
          now(),
        ),
      (previous) =>
        execute(provider, base, previous).then((o) => {
          deps.insights?.provider(provider.id, o.status, o.durationMs, o.error);
          return o;
        }),
      { force, awaitStale },
    );
  }

  /**
   * Looks one candidate up again for `/hls` and `/play`: re-resolves the provider (cached) and returns the candidate
   * with the given id. `fresh` bypasses the cache, for expired links.
   */
  async function findCandidate(
    payload: {
      providerId: string;
      candidateId: string;
      imdbId: string;
      type: MediaType;
      languages: string[];
      addonUrls?: string[];
    },
    options: { fresh?: boolean } = {},
  ): Promise<Candidate | undefined> {
    const provider = deps.registry.providers.find((p) => p.id === payload.providerId);
    if (!provider) return undefined;
    // Ids from the cache first (no JustWatch or Filmstarts request for a play or a pre-build); only when
    // that does not find the candidate, the full resolution runs.
    const attempt = async (cacheOnly: boolean) => {
      const { ids } = await deps.ids.start(payload.imdbId, payload.type, undefined, { cacheOnly }).done;
      return lookup(ids);
    };
    const lookup = async (ids: ExternalIds): Promise<Candidate | undefined> => {
      const base = {
        imdbId: payload.imdbId,
        type: payload.type,
        ids,
        languages: payload.languages,
        addonUrls: payload.addonUrls ?? [],
      };
      const stage = stageOf(ids.released, now());
      let outcome: ProviderOutcome;
      try {
        outcome = (await runCached(provider, base, stage, options.fresh)).value;
      } catch (error) {
        // The host's limiter refused the fresh look-up (a pause, a full queue): the cached candidate still plays.
        if (!(error instanceof DeferredError) || !options.fresh) throw error;
        outcome = (await runCached(provider, base, stage, false)).value;
      }
      return outcome.candidates.find((c) => c.id === payload.candidateId);
    };
    try {
      return (await attempt(true)) ?? (await attempt(false));
    } catch (error) {
      // The host refused every look-up and nothing is cached: the index still has the candidate as the indexer stored it
      // (a source's links outlive the cache more often than not, and the player reports it when one did not).
      if (error instanceof DeferredError) {
        const stored = deps.stored?.(payload.providerId, payload.imdbId, payload.type, payload.languages);
        const found = stored?.find((c) => c.id === payload.candidateId);
        if (found) return found;
      }
      throw error;
    }
  }

  /**
   * Starts id resolution and the providers. Providers whose own id is already known start when the id map,
   * Cinemeta and TMDB answered, the rest after the Apple (JustWatch) and AlloCiné (Filmstarts) fallbacks.
   * `filmstarts`: the Filmstarts id search may run too.
   */
  function launch(
    imdbId: string,
    type: MediaType,
    settings: Settings,
    languages: string[],
    providers: TrailerProvider[],
    startTime: number,
    opts: { background?: boolean; filmstarts?: boolean; awaitStale?: boolean } = {},
  ) {
    const state: {
      ids?: ExternalIds;
      info?: Awaited<ReturnType<IdResolver>>['info'];
      idsError?: string;
      idsOptionalError?: string;
      budgetBlocked?: boolean;
      idsDeferred?: boolean;
      idsMs?: number;
      runs: RunState[];
    } = {
      runs: providers.map((provider) => ({ provider, startedAt: startTime, promise: Promise.resolve() })),
    };

    const pipeline = (async () => {
      const idsStarted = now();
      const staged = deps.ids.start(imdbId, type, undefined, {
        background: opts.background,
        allowFilmstarts: opts.filmstarts,
        // The AlloCiné/Filmstarts id only serves the Webedia sites: a profile without one for its languages never asks.
        searchAllocine: providers.some(
          (p) => p.id === 'webedia' && languages.some((l) => p.supports(l, type)),
        ),
        country: marketCountry(languages[0] ?? 'en', 'seed') ?? 'US',
      });
      const begun = new Set<RunState>();
      const begin = (run: RunState, ids: ExternalIds) => {
        if (begun.has(run)) return;
        begun.add(run);
        const supported = languages.filter((l) => run.provider.supports(l, type));
        if (!supported.length) {
          run.skipped = unsupportedNote(run.provider, languages, type);
          return;
        }
        const block = deps.blocked?.(run.provider.id);
        if (block) {
          run.skipped = block;
          run.blocked = true;
          run.budget = !!deps.budgetBlocked?.(run.provider.id);
          return;
        }
        run.startedAt = now();
        run.languages = supported;
        run.promise = runCached(
          run.provider,
          {
            imdbId,
            type,
            ids,
            languages: supported,
            addonUrls: settings.addonUrls,
            fillMissingSeasons: fillsSeasons(settings, type),
          },
          stageOf(ids.released, now()),
          false,
          opts.awaitStale,
        ).then(
          (r) => {
            run.outcome = r.value;
            run.cached = r.hit;
            run.stale = r.stale;
          },
          (error: Error) => {
            if (error instanceof DeferredError) {
              // A pause or a used-up budget is a block (degraded, retried after hours); a full queue is a deferral (minutes).
              run.skipped = `${error.blocked ? 'blocked' : 'deferred'}: ${error.message}`;
              if (error.blocked) {
                run.blocked = true;
                run.budget = error.reason === 'budget';
              } else run.deferred = true;
              return;
            }
            run.outcome = {
              status: 'failed',
              candidates: [],
              error: redactText(error.message),
              durationMs: now() - run.startedAt,
              notes: [],
              at: now(),
            };
          },
        );
      };

      // Fallback providers start after the others, and only when those found no preferred trailer (see below).
      const primary = state.runs.filter((r) => !r.provider.fallback);
      const fallbacks = state.runs.filter((r) => r.provider.fallback);
      for (const run of primary) if (run.provider.standalone) begin(run, { imdbId, titles: [] });
      const first = await staged.first;
      state.ids = first.ids;
      state.info = first.info;
      for (const run of primary) {
        if (!run.provider.standalone && (!run.provider.hasIds || run.provider.hasIds(first.ids, type)))
          begin(run, first.ids);
      }
      const full = await staged.done;
      state.ids = full.ids;
      state.info = full.info;
      state.idsError = full.error;
      state.idsOptionalError = full.optionalError;
      state.budgetBlocked = full.budgetBlocked;
      state.idsDeferred = full.deferred;
      state.idsMs = now() - idsStarted;
      for (const run of primary) begin(run, full.ids);
      await Promise.all(primary.map((r) => r.promise));
      if (fallbacks.length) {
        const found = selectTrailers(
          primary.flatMap((r) => r.outcome?.candidates ?? []),
          settings,
          type,
        ).resultClass;
        for (const run of fallbacks) {
          if (found === 'preferred')
            run.skipped = 'fallback: the other providers already found a preferred trailer';
          else begin(run, full.ids);
        }
        await Promise.all(fallbacks.map((r) => r.promise));
      }
    })();
    pipeline.catch(() => {});
    return { state, pipeline };
  }

  /** Titles in flight (for the progress line). */
  const warming = new Map<
    string,
    { state: { ids?: unknown; idsMs?: number; runs: RunState[] }; since: number }
  >();
  const describeWarming = (): string[] =>
    [...warming].map(
      ([key, { state, since }]) =>
        `${key} ${Math.round((now() - since) / 1000)}s ids=${state.idsMs !== undefined ? 'done' : state.ids ? 'first' : 'waiting'} ${state.runs
          .map(
            (r) =>
              `${r.provider.id}:${r.skipped ? 'skip' : r.outcome ? r.outcome.status : r.languages ? 'run' : 'wait'}`,
          )
          .join(',')}`,
    );

  /**
   * Fetches one title for the index (the indexer's unit of work): ids and every enabled direct provider, no output and
   * no history row. The provider answers land in the cache and come back through `collect`, which the indexer stores
   * as candidates. `degraded`: the title is incomplete without being wrong (an id source failed, a host is paused or
   * out of budget): it is tried again later.
   */
  async function warm(
    args: {
      profileId: string;
      imdbId: string;
      type: MediaType;
    },
    options: {
      /** A stale provider answer is refetched and waited for (the index wants the fresh one, not the old one). */
      awaitStale?: boolean;
      /**
       * A person asked for this title: bot-protected sources (Webedia) and fallback portals run too, and a used-up JustWatch
       * budget is waited out.
       */
      fragile?: boolean;
      /** Receives what the run found (ids, title info, every provider outcome) once the pipeline is done. */
      collect?: (found: WarmFound) => void;
    } = {},
  ): Promise<'warmed' | 'waiting' | 'degraded' | 'deferred' | 'failed' | 'gone'> {
    const profile = deps.profiles.get(args.profileId);
    if (!profile) return 'gone';
    const settings = profile.settings;
    const providers = deps.registry.providers.filter(
      (p) =>
        settings.enabledProviders.includes(p.id) && p.kind === 'direct' && (!p.fragile || options.fragile),
    );
    const { state, pipeline } = launch(
      args.imdbId,
      args.type,
      settings,
      wantedLanguages(settings, args.type),
      providers,
      now(),
      {
        background: true,
        filmstarts: !!options.fragile,
        awaitStale: !!options.awaitStale,
      },
    );
    const key = `${args.type}:${args.imdbId}`;
    warming.set(key, { state, since: now() });
    await pipeline.catch(() => {});
    warming.delete(key);
    options.collect?.({
      ids: state.ids,
      info: state.info,
      idsError: state.idsError,
      idsOptionalError: state.idsOptionalError,
      budgetBlocked: state.budgetBlocked,
      runs: state.runs.map((r) => ({
        providerId: r.provider.id,
        languages: r.languages,
        outcome: r.outcome,
        skipped: r.skipped,
      })),
    });
    // Only core providers decide whether the title is complete: an optional one that failed, was blocked or deferred is
    // noted in the answer's decision log and tried again when the title is refreshed anyway.
    const coreIds = coreProviders(settings);
    const core = state.runs.filter((r) => coreIds.has(r.provider.id));
    const broken = core.filter(
      (r) =>
        r.provider.kind === 'direct' &&
        !r.skipped &&
        (!r.outcome || r.outcome.status === 'failed' || r.outcome.partial),
    );
    if (broken.length) {
      const why = broken
        .map((r) => `${r.provider.id}: ${r.outcome ? (r.outcome.error ?? 'incomplete') : 'no answer'}`)
        .join('; ');
      deps.logLine?.(`background ${args.imdbId} not complete: ${why}`);
      return 'failed';
    }
    // Ids that are incomplete (a source failed, the id map not loaded yet) or a source that could not be asked (host
    // paused or out of budget) leave the title to be fetched again later.
    const blocked = core.filter((r) => r.blocked);
    // A core host whose daily budget is used up is waited out (below), not retried in hours with a degraded count.
    const paused = blocked.filter((r) => !r.budget);
    const idsDeferred = !!state.idsError && !!state.idsDeferred;
    if ((state.idsError && !idsDeferred) || paused.length || !deps.ids.mapReady()) {
      deps.logLine?.(
        `background ${args.imdbId} degraded: ${state.idsError ?? (paused.length ? paused.map((r) => `${r.provider.id}: ${r.skipped}`).join('; ') : 'the id map is not loaded yet')}`,
      );
      return 'degraded';
    }
    // A request the limiter refused (it was the queue, not the provider): the title is fetched again shortly.
    if (idsDeferred || core.some((r) => r.deferred)) {
      deps.logLine?.(
        `background ${args.imdbId} deferred: ${[
          ...(idsDeferred ? [`ids: ${state.idsError}`] : []),
          ...core.filter((r) => r.deferred).map((r) => `${r.provider.id}: ${r.skipped}`),
        ].join('; ')}`,
      );
      return 'deferred';
    }
    // A core host's day budget (Plex with its cap) is used up: the title waits for the next UTC day. JustWatch's (100 a day)
    // only holds back titles a person asked for: a catalogue of thousands could never catch up on it, so its titles are done
    // and get their Apple id at a normal refresh.
    if (blocked.length || (state.budgetBlocked && options.fragile)) {
      if (blocked.length)
        deps.logLine?.(
          `background ${args.imdbId} waits for the daily budget: ${blocked.map((r) => `${r.provider.id}: ${r.skipped}`).join('; ')}`,
        );
      return 'waiting';
    }
    return 'warmed';
  }

  /**
   * A look-up from the UI (Home, History, re-run): fetches the title like the indexer would, but a person waits for it,
   * so every provider runs. The answer is built by the same code as the published one and
   * recorded in the history with its decision log.
   */
  async function resolve(args: {
    profileId: string;
    imdbId: string;
    type: MediaType;
    rerunOf?: string;
    /** A person's retry of a title that is still without a trailer: not another "ask" for the coverage and gap counts. */
    quiet?: boolean;
  }): Promise<ResolveResult> {
    const started = now();
    const profile = deps.profiles.get(args.profileId);
    if (!profile) {
      return { profileFound: false, cacheControl: 'no-store', record: emptyRecord(args, started) };
    }
    const settings = profile.settings;
    const { imdbId, type } = args;
    const enabled = deps.registry.providers.filter(
      (p) => settings.enabledProviders.includes(p.id) && p.kind === 'direct',
    );
    const { state, pipeline } = launch(
      imdbId,
      type,
      settings,
      wantedLanguages(settings, type),
      enabled,
      started,
      {
        filmstarts: true,
      },
    );
    await pipeline.catch(() => {});

    const ids = state.ids ?? { imdbId, titles: [] };
    const runs: IndexedRun[] = state.runs.map((run) => ({
      provider: { id: run.provider.id, label: run.provider.label, kind: run.provider.kind },
      languages: run.languages,
      skipped: run.skipped,
      outcome:
        run.outcome ??
        (run.skipped
          ? undefined
          : {
              status: 'failed',
              candidates: [],
              error: 'no answer',
              durationMs: now() - started,
              notes: [],
              at: now(),
            }),
      cached: run.cached,
      stale: run.stale,
    }));
    const built = buildAnswer({
      profile,
      imdbId,
      type,
      runs,
      title: state.info?.title ?? ids.title,
      year: state.info?.year ? String(state.info.year) : undefined,
      poster: state.info?.poster,
      released: ids.released,
      hasIds: !!(ids.apple || ids.allocine || ids.allocineSeries || ids.mubi),
      idsError: state.idsError,
      optionalSkipped: optionalNotes(state.idsOptionalError, state.runs, coreProviders(settings)),
      publicUrl: deps.publicUrl,
      tokens: deps.tokens,
      onHls: deps.onHls,
      now: now(),
      timing: { idsMs: state.idsMs, totalMs: now() - started, cache: cacheMarker(state.runs) },
    });
    await retryBusy(() => {
      for (const token of built.tokens) deps.tokens.issue(token.kind, token.payload);
    });
    const record = { ...built.record!, ...(args.rerunOf ? { rerunOf: args.rerunOf } : {}) };
    try {
      deps.history.record(record);
    } catch (error) {
      deps.logLine?.(`history write failed: ${(error as Error).message}`);
    }
    for (const line of record.log.split('\n')) deps.logLine?.(line);
    if (!(args.quiet && record.result === 'none'))
      deps.insights?.answer({
        ts: started,
        profileId: profile.id,
        language: settings.preferredLanguage,
        type,
        imdbId,
        title: record.title,
        poster: record.poster,
        result: record.result,
        miss: false,
        cache: cacheMarker(state.runs),
        hasIds: !!(ids.apple || ids.allocine || ids.allocineSeries || ids.mubi),
        reason: (built.reason || undefined) as never,
        providers: record.providers,
        candidates: record.candidates,
      });
    return { record, cacheControl: record.output.cacheControl, profileFound: true };
  }

  return { resolve, findCandidate, warm, describeWarming };
}

/** What an optional source could not do in a fetch (an id fallback error, an optional provider blocked or deferred). */
export function optionalNotes(
  idsOptionalError: string | undefined,
  runs: { provider: { id: string }; skipped?: string }[],
  core: ReadonlySet<string>,
): string[] {
  return [
    ...(idsOptionalError ? [idsOptionalError] : []),
    ...runs
      .filter((r) => !core.has(r.provider.id) && /^(blocked|deferred): /.test(r.skipped ?? ''))
      .map((r) => `${r.provider.id}: ${r.skipped}`),
  ];
}

/** The history snapshot never keeps addon URLs: their path can carry a personal config token. */
export function maskSettings(settings: Settings): Settings {
  return {
    ...settings,
    addonUrls: settings.addonUrls.map((raw) => {
      try {
        return `${new URL(raw).origin}/…`;
      } catch {
        return '…';
      }
    }),
  };
}

function emptyRecord(
  args: { profileId: string; imdbId: string; type: MediaType },
  ts: number,
): RequestRecord {
  return {
    id: randomBytes(4).toString('hex'),
    ts,
    profileId: args.profileId,
    profileName: args.profileId,
    imdbId: args.imdbId,
    type: args.type,
    result: 'none',
    partial: false,
    settings: undefined as never,
    providers: [],
    candidates: [],
    output: { trailerStreams: [], trailerCount: 0, cacheControl: 'no-store' },
    log: '',
  };
}

export type Resolver = ReturnType<typeof createResolver>;

/** `hit` when every provider answer came from the cache and none was stale, `stale` when any was, else `miss`. */
export function cacheMarker(
  runs: { outcome?: unknown; cached?: boolean; stale?: boolean; skipped?: string }[],
): 'hit' | 'miss' | 'stale' {
  const active = runs.filter((r) => !r.skipped);
  if (active.some((r) => r.stale)) return 'stale';
  return active.length > 0 && active.every((r) => r.outcome && r.cached) ? 'hit' : 'miss';
}
