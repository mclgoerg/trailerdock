import { createHash } from 'node:crypto';
import { describeItem } from './addon/output.js';
import type { Db } from './db/index.js';
import { createIndexReader, type TitleRow } from './indexer/store.js';
import { buildFromStored } from './preview.js';
import type { Registry } from './providers/index.js';
import type { MediaType } from './providers/types.js';
import { wantedLanguages } from './resolve.js';
import { baseLanguage } from './selection/language.js';
import type { Settings } from './settings/schema.js';
import { createTitleOverrides } from './title-overrides.js';

/**
 * "What would saving this do?": the stored candidates of every indexed title, selected with the saved and with the unsaved settings.
 * No upstream request and no write. It runs in the indexer thread, in short slices with a pause after each, so index work goes first.
 */

/** Where a title stands: the preferred language, another language, a trailer of unknown language, or nothing. */
export type Bucket = 'preferred' | 'fallback' | 'unknown' | 'none';
export type Buckets = Record<Bucket, number>;

/** `drop`: from the preferred language to another one; `rise`: the reverse; `other`: the same class, another list. */
export type ChangeKind = 'gain' | 'lose' | 'drop' | 'rise' | 'other';

export interface ImpactTitle {
  imdbId: string;
  type: MediaType;
  title: string;
  poster?: string;
  requests: number;
  kind: ChangeKind;
  /** Language code of the first trailer (`DE`, `??`) or `none`. */
  from: string;
  to: string;
  fromTrailers: number;
  toTrailers: number;
  /** The first trailer a client lists is another one. */
  firstChanged: boolean;
}

export interface ChangeResult {
  total: number;
  before: Buckets;
  after: Buckets;
  kinds: Record<ChangeKind, number>;
  /** Affected titles, most asked for first. */
  titles: ImpactTitle[];
}

export interface SourceEffect {
  /** Titles that would have no trailer at all. */
  without: number;
  /** Titles that would drop from the preferred to another language. */
  toFallback: number;
}

export interface SourcesResult {
  total: number;
  sources: Record<string, SourceEffect>;
}

export type ImpactKind = 'change' | 'sources';

export interface ImpactState {
  key: string;
  kind: ImpactKind;
  status: 'running' | 'done' | 'superseded' | 'failed';
  done: number;
  total: number;
  /** When `result` was computed. A running pass may carry the previous one. */
  at?: number;
  result?: ChangeResult | SourcesResult;
}

export type ImpactJob =
  | { kind: 'change'; key: string; profileId: string; saved: Settings; draft: Settings }
  | { kind: 'sources'; key: string; profileId: string; saved: Settings };

/** The part of the settings that can change which trailers an answer lists (not the output format or the core flags). */
const relevant = (s: Settings) => [
  s.preferredLanguage,
  s.fallbackEnabled,
  s.fallbackLanguages,
  s.preferredQuality,
  [...s.enabledProviders].sort(),
  s.maxTrailers,
  s.maxTrailersSeries,
  s.fillMissingSeasons,
  s.latestSeasonFirst,
  s.unknownLanguageLastResort,
  s.addonUrls,
];

export const affectsTrailers = (saved: Settings, draft: Settings): boolean =>
  JSON.stringify(relevant(saved)) !== JSON.stringify(relevant(draft));

export function impactKey(kind: ImpactKind, profileId: string, ...settings: Settings[]): string {
  return createHash('sha1')
    .update(JSON.stringify([kind, profileId, settings.map(relevant)]))
    .digest('hex')
    .slice(0, 16);
}

export type Unknowable = 'language' | 'fallback' | 'source' | 'addon';

const sameSet = (a: readonly string[], b: readonly string[]) =>
  a.length === b.length && a.every((x) => b.includes(x));

/**
 * Candidates are stored per provider and set of wanted languages. A change that needs another set, or a source that was not asked,
 * cannot be answered from them: no number is better than a wrong one.
 */
export function unknownEffect(
  saved: Settings,
  draft: Settings,
  registry: Pick<Registry, 'providers'>,
): Unknowable | undefined {
  if (saved.preferredLanguage !== draft.preferredLanguage) return 'language';
  const types = ['movie', 'series'] as const;
  if (types.some((t) => !sameSet(wantedLanguages(saved, t), wantedLanguages(draft, t)))) return 'fallback';
  const added = registry.providers.filter(
    (p) =>
      p.kind === 'direct' &&
      draft.enabledProviders.includes(p.id) &&
      !saved.enabledProviders.includes(p.id) &&
      types.some((t) => wantedLanguages(draft, t).some((l) => p.supports(l, t))),
  );
  if (added.length) return 'source';
  if (draft.enabledProviders.includes('stremio-addon') && !sameSet(saved.addonUrls, draft.addonUrls))
    return 'addon';
  return undefined;
}

const TITLE_PAGE = 100;
const SLICE_MS = 10;
const PAUSE_MS = 8;
const MAX_PAUSE_MS = 200;
const PROGRESS_MS = 400;
/** A finished result is reused this long even though the index has moved on; unchanged index: as long as it is kept. */
const MAX_AGE_MS: Record<ImpactKind, number> = { change: 10 * 60_000, sources: 60 * 60_000 };
const MAX_KEPT = 6;

class Superseded extends Error {}

export interface ImpactRunnerDeps {
  db: Db;
  registry: Pick<Registry, 'providers'>;
  send: (state: ImpactState) => void;
  /** Changes whenever stored candidates or a title's overrides do. */
  revision: () => number;
  log?: (line: string) => void;
  now?: () => number;
}

type Built = ReturnType<typeof buildFromStored>['built'];

const bucketOf = (b: Built | undefined): Bucket =>
  !b?.items.length
    ? 'none'
    : b.result === 'preferred'
      ? 'preferred'
      : b.result === 'language-unknown'
        ? 'unknown'
        : 'fallback';

/** What a client would show, without the URLs: order, names, sources, languages, qualities. */
const signature = (b: Built | undefined): string =>
  JSON.stringify(b?.items.map((i) => [i.title, i.description, i.thumbnail]) ?? []);

const code = (b: Built | undefined, preferred: string): string =>
  !b?.items.length ? 'none' : (describeItem(b.items[0]!).language ?? baseLanguage(preferred).toUpperCase());

export function createImpactRunner(deps: ImpactRunnerDeps) {
  const { db, registry, send } = deps;
  const now = deps.now ?? (() => Date.now());
  const reader = createIndexReader(db);
  const overrides = createTitleOverrides(db);
  const count = db.prepare('SELECT COUNT(*) AS n FROM idx_titles');
  const page = db.prepare(
    `SELECT imdb_id, type, title, year, poster, released, has_ids, requests FROM idx_titles
     WHERE (imdb_id, type) > (?, ?) ORDER BY imdb_id, type LIMIT ${TITLE_PAGE}`,
  );
  const kept = new Map<string, { state: ImpactState; revision: number }>();
  /** Keys that are running or waiting for their turn. */
  const pending = new Map<string, ImpactState>();
  /** The one change pass; a newer edit takes its place. */
  let change: { key: string; done: Promise<void> } | undefined;
  /** Source passes run one after the other and stand still while a change pass runs. */
  let sources: Promise<void> = Promise.resolve();
  /** The newest source pass per profile: after a save, the one for the old settings stops. */
  const newest = new Map<string, string>();
  let stopped = false;

  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

  /** Works for `SLICE_MS`, then pauses; a late wake-up means the thread has other work, and the pause grows. */
  function slicer(superseded: () => boolean, waitFor?: () => Promise<void> | undefined) {
    let started = performance.now();
    return async () => {
      if (performance.now() - started < SLICE_MS) return;
      const asleep = performance.now();
      await sleep(PAUSE_MS);
      const lag = performance.now() - asleep - PAUSE_MS;
      if (lag > PAUSE_MS) await sleep(Math.min(MAX_PAUSE_MS, lag * 4));
      await waitFor?.();
      if (superseded()) throw new Superseded();
      started = performance.now();
    };
  }

  async function eachTitle(
    state: ImpactState,
    yieldIfDue: () => Promise<void>,
    visit: (info: TitleRow) => void,
  ): Promise<number> {
    state.total = Number((count.get() as { n: number }).n);
    state.done = 0;
    let after: [string, string] = ['', ''];
    let told = now();
    for (;;) {
      const rows = page.all(...after) as {
        imdb_id: string;
        type: MediaType;
        title: string | null;
        year: string | null;
        poster: string | null;
        released: string | null;
        has_ids: number;
        requests: number;
      }[];
      if (!rows.length) return state.done;
      for (const r of rows) {
        visit({
          imdbId: r.imdb_id,
          type: r.type,
          title: r.title ?? undefined,
          year: r.year ?? undefined,
          poster: r.poster ?? undefined,
          released: r.released ?? undefined,
          hasIds: !!r.has_ids,
          requests: Number(r.requests),
          indexedAt: 0,
          lastRequested: 0,
        });
        state.done += 1;
        if (now() - told >= PROGRESS_MS) {
          told = now();
          state.total = Math.max(state.total, state.done);
          send({ ...state });
        }
        await yieldIfDue();
      }
      const last = rows.at(-1)!;
      after = [last.imdb_id, last.type];
    }
  }

  function builder(profileId: string, info: TitleRow) {
    const rows = reader.candidates(info.imdbId, info.type);
    const own = rows.length ? overrides.get(profileId, info.imdbId, info.type) : undefined;
    const t = now();
    return {
      rows,
      build: (settings: Settings): Built | undefined =>
        rows.length
          ? buildFromStored({
              settings,
              imdbId: info.imdbId,
              type: info.type,
              rows,
              info,
              registry,
              overrides: own,
              now: t,
            }).built
          : undefined,
    };
  }

  async function changePass(
    job: Extract<ImpactJob, { kind: 'change' }>,
    state: ImpactState,
    yieldIfDue: () => Promise<void>,
  ): Promise<ChangeResult> {
    const empty = (): Buckets => ({ preferred: 0, fallback: 0, unknown: 0, none: 0 });
    const result: ChangeResult = {
      total: 0,
      before: empty(),
      after: empty(),
      kinds: { gain: 0, lose: 0, drop: 0, rise: 0, other: 0 },
      titles: [],
    };
    result.total = await eachTitle(state, yieldIfDue, (info) => {
      const { build } = builder(job.profileId, info);
      const a = build(job.saved);
      const b = build(job.draft);
      const from = bucketOf(a);
      const to = bucketOf(b);
      result.before[from] += 1;
      result.after[to] += 1;
      if (signature(a) === signature(b)) return;
      const kind: ChangeKind =
        from === 'none'
          ? 'gain'
          : to === 'none'
            ? 'lose'
            : from === 'preferred' && to !== 'preferred'
              ? 'drop'
              : to === 'preferred' && from !== 'preferred'
                ? 'rise'
                : 'other';
      result.kinds[kind] += 1;
      result.titles.push({
        imdbId: info.imdbId,
        type: info.type,
        title: info.title ?? info.imdbId,
        ...(info.poster ? { poster: info.poster } : {}),
        requests: info.requests,
        kind,
        from: code(a, job.saved.preferredLanguage),
        to: code(b, job.draft.preferredLanguage),
        fromTrailers: a?.items.length ?? 0,
        toTrailers: b?.items.length ?? 0,
        firstChanged:
          signature(a && { ...a, items: a.items.slice(0, 1) }) !==
          signature(b && { ...b, items: b.items.slice(0, 1) }),
      });
    });
    const order: Record<ChangeKind, number> = { lose: 0, drop: 1, gain: 2, rise: 3, other: 4 };
    result.titles.sort((a, b) => order[a.kind] - order[b.kind] || b.requests - a.requests);
    return result;
  }

  async function sourcesPass(
    job: Extract<ImpactJob, { kind: 'sources' }>,
    state: ImpactState,
    yieldIfDue: () => Promise<void>,
  ): Promise<SourcesResult> {
    const { saved } = job;
    const enabled = registry.providers.filter(
      (p) => p.kind === 'direct' && saved.enabledProviders.includes(p.id),
    );
    const without = new Map(
      enabled.map((p) => [
        p.id,
        { ...saved, enabledProviders: saved.enabledProviders.filter((id) => id !== p.id) },
      ]),
    );
    const sources = Object.fromEntries(enabled.map((p) => [p.id, { without: 0, toFallback: 0 }]));
    const total = await eachTitle(state, yieldIfDue, (info) => {
      const { rows, build } = builder(job.profileId, info);
      const found = new Set(rows.filter((r) => r.outcome.candidates.length).map((r) => r.providerId));
      if (!found.size) return;
      const base = bucketOf(build(saved));
      if (base === 'none') return;
      // A source without a candidate for this title changes nothing when it goes: no need to select again.
      for (const [id, settings] of without) {
        if (!found.has(id)) continue;
        const next = bucketOf(build(settings));
        if (next === 'none') sources[id]!.without += 1;
        else if (base === 'preferred' && next !== 'preferred') sources[id]!.toFallback += 1;
      }
    });
    return { total, sources };
  }

  function keep(state: ImpactState, revision: number): void {
    kept.delete(state.key);
    kept.set(state.key, { state, revision });
    for (const key of kept.keys()) {
      if (kept.size <= MAX_KEPT) break;
      kept.delete(key);
    }
  }

  async function execute(
    job: ImpactJob,
    state: ImpactState,
    superseded: () => boolean,
    waitFor?: () => Promise<void> | undefined,
  ): Promise<void> {
    const revision = deps.revision();
    const t0 = now();
    try {
      await waitFor?.();
      if (superseded()) throw new Superseded();
      const yieldIfDue = slicer(superseded, waitFor);
      const result =
        job.kind === 'change'
          ? await changePass(job, state, yieldIfDue)
          : await sourcesPass(job, state, yieldIfDue);
      const finished: ImpactState = {
        ...state,
        status: 'done',
        done: result.total,
        total: result.total,
        at: now(),
        result,
      };
      keep(finished, revision);
      send(finished);
      deps.log?.(`impact: ${job.kind} pass over ${result.total} titles in ${now() - t0}ms`);
    } catch (error) {
      const status = error instanceof Superseded ? 'superseded' : 'failed';
      if (status === 'failed') deps.log?.(`impact: ${job.kind} pass failed: ${(error as Error).message}`);
      // The same edit may have been asked for again while this pass was still winding down: its state stands.
      if (pending.get(job.key) === state)
        send({ key: state.key, kind: state.kind, status, done: state.done, total: state.total });
    } finally {
      if (pending.get(job.key) === state) pending.delete(job.key);
    }
  }

  return {
    /** Starts the pass for a job, or tells what is already known about it. */
    run(job: ImpactJob): void {
      if (stopped) return;
      if (job.kind === 'sources') newest.set(job.profileId, job.key);
      const running = pending.get(job.key);
      if (running && (job.kind === 'sources' || change?.key === job.key)) return send({ ...running });
      const old = kept.get(job.key);
      if (old && (old.revision === deps.revision() || now() - old.state.at! < MAX_AGE_MS[job.kind])) {
        // An edit that was undone and redone: the pass for the edit in between is not wanted any more.
        if (job.kind === 'change') change = undefined;
        return send(old.state);
      }
      const state: ImpactState = {
        key: job.key,
        kind: job.kind,
        status: 'running',
        done: 0,
        total: 0,
        ...(old ? { at: old.state.at, result: old.state.result } : {}),
      };
      pending.set(job.key, state);
      send({ ...state });
      if (job.kind === 'change') {
        const mine = { key: job.key, done: Promise.resolve() };
        change = mine;
        mine.done = execute(job, state, () => stopped || change !== mine).finally(() => {
          if (change === mine) change = undefined;
        });
      } else {
        sources = sources.then(() =>
          execute(
            job,
            state,
            () => stopped || newest.get(job.profileId) !== job.key,
            () => change?.done,
          ),
        );
      }
    },
    stop(): void {
      stopped = true;
    },
  };
}

export type ImpactRunner = ReturnType<typeof createImpactRunner>;
