import { createHash, randomBytes } from 'node:crypto';
import { buildOutputItems, type OutputContext } from './addon/output.js';
import type { TokenPayload } from './addon/tokens.js';
import { renderLog } from './history/log.js';
import type { CandidateRecord, OutputItem, ProviderRunSummary, RequestRecord } from './history/types.js';
import { classifyNone, type NoneReason } from './insights.js';
import { redactUrl } from './log/redact.js';
import type { Candidate } from './providers/types.js';
import { candidateKey } from './selection/curation.js';
import { selectTrailers } from './selection/select.js';
import type { TitleOverrides } from './title-overrides.js';
import type { ResultClass } from './selection/types.js';
import type { Settings } from './settings/schema.js';
import { lifetimeFor, stageOf } from './ttl.js';
import { coreProviders } from './providers/tier.js';
import { fillsSeasons, maskSettings, type ProviderOutcome } from './resolve.js';

/** How long AIOMetadata may keep a provisional answer (providers failed or answered incompletely). */
const PROVISIONAL_TTL_SEC = 15 * 60;

/** How long AIOMetadata may keep an answer for an upcoming or recent title. */
const RECENT_EXPIRE_SEC = 24 * 3600;

/** One provider as the index knows it: what it answered for the languages it was asked for, or why it did not run. */
export interface IndexedRun {
  provider: { id: string; label: string; kind: 'direct' | 'discovery' };
  languages?: string[];
  outcome?: ProviderOutcome;
  skipped?: string;
  /** A fetch made for this build (a UI look-up) says whether each answer came from the provider cache. */
  cached?: boolean;
  stale?: boolean;
}

/**
 * An optional source that failed or answered partly must not make the answer go stale within minutes (an early re-ask):
 * it is fetched again when the answer is refreshed anyway.
 */
const troubledOptional = (run: IndexedRun, core: ReadonlySet<string>): boolean =>
  !core.has(run.provider.id) &&
  !!run.outcome &&
  (run.outcome.status === 'failed' || !!run.outcome.partial || !!run.outcome.refreshError);

/** Bumped when the selection or the stream names change, so published answers are rebuilt from the stored candidates. */
const ANSWER_FORMAT = 9;

/** The part of a profile that decides what an answer contains; a change makes published answers stale (not wrong). */
export function fingerprint(settings: Settings, publicUrl: string): string {
  return createHash('sha1')
    .update(
      JSON.stringify([
        ANSWER_FORMAT,
        settings.preferredLanguage,
        settings.fallbackEnabled || settings.fillMissingSeasons ? settings.fallbackLanguages : [],
        settings.preferredQuality,
        [...settings.enabledProviders].sort(),
        settings.maxTrailers,
        settings.maxTrailersSeries,
        settings.latestSeasonFirst,
        settings.fillMissingSeasons,
        settings.addonUrls,
        [...coreProviders(settings)].sort(),
        publicUrl.replace(/\/+$/, ''),
        settings.unknownLanguageLastResort,
        // The languages above are listed for the season fill too, so the switch itself has to count. Only when it is off:
        // answers built with it on keep their fingerprint.
        ...(!settings.fallbackEnabled && settings.fillMissingSeasons && settings.fallbackLanguages.length
          ? ['no-fallback']
          : []),
      ]),
    )
    .digest('hex')
    .slice(0, 12);
}

export interface AnswerInput {
  profile: { id: string; name: string; settings: Settings };
  imdbId: string;
  type: 'movie' | 'series';
  runs: IndexedRun[];
  title?: string;
  year?: string;
  poster?: string;
  released?: string;
  /** False when no provider id could be mapped (the none-reason then says so). */
  hasIds?: boolean;
  /** A core id source failed (the answer is provisional). */
  idsError?: string;
  /** Optional sources that could not answer in the fetch behind this build (an id fallback, a blocked provider): only noted. */
  optionalSkipped?: string[];
  publicUrl: string;
  /** Stores nothing on the request path: `compute` only; the indexer passes `issue`. */
  tokens: { compute: (kind: 'hls' | 'play', payload: TokenPayload) => string };
  /** Called for every `/hls` URL (the indexer builds the trimmed master ahead of the first play). */
  onHls?: OutputContext['onHls'];
  now: number;
  /** A history note for the decision log. */
  note?: string;
  /** A fetch made for this build: how long the ids took, the total and whether the answer came from the cache. */
  timing?: { idsMs?: number; totalMs: number; cache: 'hit' | 'miss' | 'stale' };
  /** What a person pinned, hid or allowed for this title and profile. */
  overrides?: TitleOverrides;
  /** Only the items are wanted (the request path): no history record, no decision log. */
  lean?: boolean;
}

export interface BuiltAnswer {
  /** Absent for a `lean` build. */
  record?: RequestRecord;
  items: OutputItem[];
  /** Identity and source of each served trailer, in the order of `items`. */
  served: { key: string; providerId: string; sourceLabel?: string }[];
  result: ResultClass;
  reason: NoneReason | '';
  /** A core provider failed or answered incompletely: the URLs expire after 15 minutes so AIOMetadata asks again soon. */
  provisional: boolean;
  /** Optional sources that failed, answered partly or were skipped: noted in the decision log, never provisional. */
  optionalSkipped: string[];
  /** Epoch ms until which the answer counts as fresh (the earliest provider freshness). */
  freshUntil: number;
  recentStage: boolean;
  /** The tokens an answer refers to, so the indexer can store them (the request path cannot). */
  tokens: { kind: 'hls' | 'play'; payload: TokenPayload }[];
}

/**
 * Selection and output for one title from candidates that are already known: CPU only, no network, no database. The
 * same function builds the published answer (indexer) and, while none is published yet, the answer on the request
 * path.
 */
export function buildAnswer(input: AnswerInput): BuiltAnswer {
  const { profile, imdbId, type, now } = input;
  const settings = profile.settings;
  const core = coreProviders(settings);
  const id = randomBytes(4).toString('hex');
  const providers: ProviderRunSummary[] = input.runs.map((run) => {
    const base = { providerId: run.provider.id, label: run.provider.label, kind: run.provider.kind };
    if (run.skipped) return { ...base, status: 'skipped', durationMs: 0, count: 0, notes: [run.skipped] };
    if (!run.outcome)
      return { ...base, status: 'skipped', durationMs: 0, count: 0, notes: ['not indexed yet'] };
    const o = run.outcome;
    return {
      ...base,
      status: o.status,
      durationMs: o.durationMs,
      count: o.candidates.length,
      error: o.error ?? o.refreshError,
      incomplete: o.partial,
      cached: run.cached ?? true,
      ...(run.stale ? { stale: true } : {}),
      notes: o.notes,
      ...(o.addons ? { addons: o.addons } : {}),
      // Network timing only describes a run that happened now, not a cached answer.
      ...(o.timing && run.cached === false ? { timing: o.timing } : {}),
    };
  });
  const candidates: Candidate[] = input.runs.flatMap((run) => run.outcome?.candidates ?? []);
  const selection = selectTrailers(candidates, settings, type, input.overrides);

  // A direct URL that carries a credential is served through our own stable `/play/<token>`.
  const toPlay = (item: (typeof selection.selected)[number]) => {
    item.mode = 'play';
    const decision = selection.decisions.find((d) => d.candidateId === item.candidate.id)?.result;
    if (decision?.decision === 'selected') decision.mode = 'play';
  };
  for (const item of selection.selected) {
    if (item.mode === 'direct' && item.candidate.url && redactUrl(item.candidate.url) !== item.candidate.url)
      toPlay(item);
  }
  // Only core providers make an answer provisional; an optional one that failed or answered partly is just noted.
  const trouble = (p: ProviderRunSummary) =>
    p.incomplete || (p.kind === 'direct' && (p.status === 'failed' || p.status === 'timeout'));
  // A core provider that was fetched for this answer but gave none (blocked, deferred) has not completed either.
  const coreMissing = input.runs.some(
    (run) =>
      core.has(run.provider.id) &&
      !run.outcome &&
      (!run.skipped || /^(blocked|deferred): /.test(run.skipped)),
  );
  const provisionalProviders =
    !!input.idsError || coreMissing || providers.some((p) => core.has(p.providerId) && trouble(p));
  const optionalSkipped = [
    ...(input.optionalSkipped ?? []),
    ...providers
      .filter((p) => !core.has(p.providerId) && trouble(p))
      .map((p) => `${p.providerId}: ${p.error ?? (p.incomplete ? 'incomplete' : p.status)}`),
  ];
  const provisional = selection.selected.length > 0 && provisionalProviders;
  const stage = stageOf(input.released, now);
  const recentStage = stage === 'recent';
  if (provisional || (selection.selected.length > 0 && recentStage)) {
    for (const item of selection.selected) if (item.mode === 'direct') toPlay(item);
  }

  const tokens: BuiltAnswer['tokens'] = [];
  const outputCtx: OutputContext = {
    expireAt: provisional
      ? Math.floor(now / 1000) + PROVISIONAL_TTL_SEC
      : selection.selected.length > 0 && recentStage
        ? Math.floor(now / 1000) + RECENT_EXPIRE_SEC
        : undefined,
    publicUrl: input.publicUrl,
    tokens: {
      issue(kind, payload) {
        tokens.push({ kind, payload });
        return input.tokens.compute(kind, payload);
      },
    } as OutputContext['tokens'],
    onHls: input.onHls,
    imdbId,
    type,
    settings,
    languagesFor: (providerId) =>
      input.runs.find((r) => r.provider.id === providerId)?.languages ?? [
        settings.preferredLanguage,
        ...(settings.fallbackEnabled || fillsSeasons(settings, type) ? settings.fallbackLanguages : []),
      ],
  };
  const items = buildOutputItems(selection.selected, outputCtx);

  const anyFailed = providers.some(
    (p) => core.has(p.providerId) && p.kind === 'direct' && (p.status === 'failed' || p.status === 'timeout'),
  );
  let result: ResultClass = selection.resultClass;
  if ((result === 'none' || result === 'youtube-only') && anyFailed) result = 'provider-error';
  const noTrailer = ['none', 'youtube-only', 'partial', 'provider-error'].includes(result);
  const unknownOnly = result === 'language-unknown';

  const merged = new Map(selection.selected.map((s) => [s.candidate.id, s.candidate]));
  const candidateRecords: CandidateRecord[] = candidates.map((candidate, i) => ({
    candidate: merged.get(candidate.id) ?? candidate,
    result: selection.decisions[i]!.result,
  }));
  const urls = new Map(selection.selected.map((s, i) => [s.n, items[i]!.url]));
  const cacheControl = items.length ? 'public, max-age=3600' : 'public, max-age=900';

  let record: RequestRecord | undefined;
  if (!input.lean) {
    record = {
      id,
      ts: now,
      profileId: profile.id,
      profileName: profile.name,
      imdbId,
      type,
      title: input.title,
      year: input.year,
      poster: input.poster,
      result,
      partial: provisional,
      chosenProvider: selection.selected[0]?.candidate.providerId,
      settings: maskSettings(settings),
      providers,
      candidates: candidateRecords,
      output: { trailerStreams: items, trailerCount: items.length, cacheControl },
      log: '',
    };
    const lines = renderLog({
      id,
      ts: now,
      profileName: profile.name,
      imdbId,
      type,
      title: input.title,
      settings,
      providers,
      candidates: candidateRecords,
      urls,
      heights: new Map(selection.selected.map((s) => [s.n, s.height ?? undefined] as const)),
      result,
      partial: provisional,
      trailerCount: items.length,
      idsError: input.idsError,
      ...(input.timing ? { idsMs: input.timing.idsMs, totalMs: input.timing.totalMs } : {}),
      cache: input.timing?.cache ?? 'hit',
    });
    if (input.note) lines.splice(lines.length - 1, 0, input.note);
    if (optionalSkipped.length)
      lines.splice(
        lines.length - 1,
        0,
        `optional sources skipped (the answer stays final): ${optionalSkipped.join('; ')}`,
      );
    record.log = lines.join('\n');
  }

  // Freshness: the earliest of the provider answers that ran (the same lifetimes the provider cache used).
  let freshSec = Infinity;
  for (const run of input.runs) {
    const o = run.outcome;
    if (!o) continue;
    if (troubledOptional(run, core)) continue;
    const life = lifetimeFor(
      o.refreshError ? 'refresh-failed' : o.partial ? 'partial' : o.status,
      stage,
      // Expiring links are served through `/play`, which resolves at play time: they do not age the answer.
      [],
      o.at,
    );
    freshSec = Math.min(freshSec, life.fresh);
  }
  const outcomes = input.runs.filter((r) => r.outcome && !troubledOptional(r, core));
  const freshUntil = outcomes.length
    ? Math.min(...outcomes.map((r) => r.outcome!.at)) + (Number.isFinite(freshSec) ? freshSec : 3600) * 1000
    : now + 3600_000;
  return {
    record,
    items,
    served: selection.selected.map(({ candidate }) => ({
      key: candidateKey(candidate),
      providerId: candidate.providerId,
      sourceLabel: candidate.sourceLabel,
    })),
    result,
    reason: unknownOnly
      ? 'language_unknown'
      : noTrailer
        ? classifyNone({
            result,
            hasIds: input.hasIds ?? true,
            providers,
            candidates: candidateRecords,
          })
        : '',
    provisional,
    optionalSkipped,
    freshUntil,
    recentStage,
    tokens,
  };
}
