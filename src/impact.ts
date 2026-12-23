import { createHash } from 'node:crypto';
import { describeItem } from './addon/output.js';
import type { Db } from './db/index.js';
import { runsFor } from './indexer/runs.js';
import { createIndexReader, type CandidateRow, type TitleRow } from './indexer/store.js';
import { buildFromStored } from './preview.js';
import type { Registry } from './providers/index.js';
import type { MediaType } from './providers/types.js';
import { wantedLanguages } from './resolve.js';
import { baseLanguage } from './selection/language.js';
import type { Settings } from './settings/schema.js';
import { createTitleOverrides, overridesHash } from './title-overrides.js';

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
  /** Titles left out of every number: a source they need has not answered for them, so saving does not rebuild them yet. */
  unchecked: number;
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
  /** Titles this source was not asked for, or where an unasked source decides what turning it off would do. */
  unchecked: number;
  /** False when no title has an answer of this source at all. */
  asked: boolean;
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

/** Work between two turns of the event loop; shorter while a person's click or a republish is running. */
const SLICE_MS = 10;
const BUSY_SLICE_MS = 5;
const PROGRESS_MS = 400;
/** A finished result is reused this long even though the index has moved on; unchanged index: as long as it is kept. */
const MAX_AGE_MS: Record<ImpactKind, number> = { change: 10 * 60_000, sources: 60 * 60_000 };
const MAX_KEPT = 6;
/** Baselines (one per profile and saved settings) kept in memory, a few MB each for 13,000 titles. */
const MAX_BASELINES = 2;

class Superseded extends Error {}

export interface ImpactRunnerDeps {
  db: Db;
  registry: Pick<Registry, 'providers'>;
  send: (state: ImpactState) => void;
  /** Changes whenever stored candidates or a title's overrides do. */
  revision: () => number;
  /** A click or a republish is running: the passes take smaller slices. */
  busy?: () => boolean;
  /** Selects every title again instead of only those a change can affect (to check that both agree). */
  full?: boolean;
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
const signature = (items: Built['items']): string =>
  items.length
    ? createHash('sha1')
        .update(JSON.stringify(items.map((i) => [i.title, i.description, i.thumbnail])))
        .digest('base64')
        .slice(0, 16)
    : '';

const code = (b: Built | undefined, preferred: string): string =>
  !b?.items.length ? 'none' : (describeItem(b.items[0]!).language ?? baseLanguage(preferred).toUpperCase());

/** A title as the saved settings have it: all a pass needs to know without reading its candidates again. */
interface Entry {
  imdbId: string;
  type: MediaType;
  bucket: Bucket;
  trailers: number;
  code: string;
  sig: string;
  firstSig: string;
  /** Sources with a stored answer, those of them with a candidate, and enabled sources never asked. */
  rows: readonly string[];
  found: readonly string[];
  missing: readonly string[];
  /** A person pinned, hid, allowed or marked something: the title is selected again for every change. */
  own: boolean;
}

interface Baseline {
  profileId: string;
  settings: Settings;
  entries: Entry[];
  at: Map<string, number>;
  cursor: [string, string];
  complete: boolean;
  /** Titles whose candidates or overrides changed since their entry was made. */
  dirty: Set<string>;
}

interface Loaded {
  info: TitleRow;
  rows: CandidateRow[];
  build: (settings: Settings) => Built | undefined;
  own: boolean;
}

/**
 * The titles a change can affect. Only the last resort, sources turned off and lower limits say which; anything else is all
 * of them. A combination is the union.
 */
export function affectedBy(
  saved: Settings,
  draft: Settings,
): (e: Pick<Entry, 'type' | 'bucket' | 'trailers' | 'found' | 'own'>) => boolean {
  const narrow: (keyof Settings)[] = [
    'unknownLanguageLastResort',
    'enabledProviders',
    'maxTrailers',
    'maxTrailersSeries',
  ];
  const rest = (s: Settings) =>
    JSON.stringify(
      relevant({ ...s, ...(Object.fromEntries(narrow.map((k) => [k, saved[k]])) as Partial<Settings>) }),
    );
  const removed = saved.enabledProviders.filter((id) => !draft.enabledProviders.includes(id));
  const added = draft.enabledProviders.some((id) => !saved.enabledProviders.includes(id));
  if (
    rest(saved) !== rest(draft) ||
    added ||
    draft.maxTrailers > saved.maxTrailers ||
    draft.maxTrailersSeries > saved.maxTrailersSeries
  )
    return () => true;
  const lastResort = draft.unknownLanguageLastResort !== saved.unknownLanguageLastResort;
  return (e) =>
    e.own ||
    (lastResort && (draft.unknownLanguageLastResort ? e.trailers === 0 : e.bucket === 'unknown')) ||
    e.found.some((id) => removed.includes(id)) ||
    e.trailers > (e.type === 'series' ? draft.maxTrailersSeries : draft.maxTrailers);
}

export function createImpactRunner(deps: ImpactRunnerDeps) {
  const { db, registry, send } = deps;
  const now = deps.now ?? (() => Date.now());
  const reader = createIndexReader(db);
  const overrides = createTitleOverrides(db);
  const count = db.prepare('SELECT COUNT(*) AS n FROM idx_titles');
  const next = db.prepare(
    'SELECT imdb_id, type FROM idx_titles WHERE (imdb_id, type) > (?, ?) ORDER BY imdb_id, type LIMIT 1',
  );
  const kept = new Map<string, { state: ImpactState; revision: number }>();
  const baselines = new Map<string, Baseline>();
  /** Keys that are running or waiting for their turn. */
  const pending = new Map<string, ImpactState>();
  /** The one change pass; a newer edit takes its place, a save or a discard ends it. */
  let change: { key: string; profileId: string; done: Promise<void> } | undefined;
  /** Source passes run one after the other and stand still while a change pass runs. */
  let sources: Promise<void> = Promise.resolve();
  /** The newest source pass per profile: after a save, the one for the old settings stops. */
  const newest = new Map<string, string>();
  /** One list per combination of sources, shared by all entries. */
  const lists = new Map<string, readonly string[]>();
  let stopped = false;

  const list = (ids: string[]): readonly string[] => {
    const key = ids.sort().join(',');
    let found = lists.get(key);
    if (!found) lists.set(key, (found = [...ids]));
    return found;
  };

  /** Works for a slice, then lets everything that waits have its turn. */
  function slicer(superseded: () => boolean, waitFor?: () => Promise<void> | undefined) {
    let started = performance.now();
    return async () => {
      if (performance.now() - started < (deps.busy?.() ? BUSY_SLICE_MS : SLICE_MS)) return;
      await new Promise<void>((resolve) => setImmediate(resolve));
      await waitFor?.();
      if (superseded()) throw new Superseded();
      started = performance.now();
    };
  }

  function load(profileId: string, imdbId: string, type: MediaType): Loaded | undefined {
    const info = reader.title(imdbId, type);
    if (!info) return undefined;
    const rows = reader.candidates(imdbId, type);
    const own = overrides.get(profileId, imdbId, type);
    const t = now();
    return {
      info,
      rows,
      own: overridesHash(own) !== '',
      build: (settings) =>
        rows.length
          ? buildFromStored({ settings, imdbId, type, rows, info, registry, overrides: own, now: t }).built
          : undefined,
    };
  }

  function entryOf(base: Baseline, l: Loaded): Entry {
    const { imdbId, type } = l.info;
    const built = l.build(base.settings);
    return {
      imdbId,
      type,
      bucket: bucketOf(built),
      trailers: built?.items.length ?? 0,
      code: code(built, base.settings.preferredLanguage),
      sig: signature(built?.items ?? []),
      firstSig: signature(built?.items.slice(0, 1) ?? []),
      rows: list([...new Set(l.rows.map((r) => r.providerId))]),
      found: list([...new Set(l.rows.filter((r) => r.outcome.candidates.length).map((r) => r.providerId))]),
      missing: list(runsFor(base.settings, type, l.rows, registry).missing),
      own: l.own,
    };
  }

  function baselineFor(profileId: string, settings: Settings): Baseline {
    const key = impactKey('sources', profileId, settings);
    const base = baselines.get(key) ?? {
      profileId,
      settings,
      entries: [],
      at: new Map<string, number>(),
      cursor: ['', ''] as [string, string],
      complete: false,
      dirty: new Set<string>(),
    };
    baselines.delete(key);
    baselines.set(key, base);
    for (const old of baselines.keys()) {
      if (baselines.size <= MAX_BASELINES) break;
      baselines.delete(old);
    }
    return base;
  }

  /**
   * Visits every title of a baseline, making the entries that do not exist yet and remaking the ones that changed. Two passes
   * may share one baseline: each step takes at most one title, so either can carry on where the other stopped.
   */
  async function walk(
    base: Baseline,
    yieldIfDue: () => Promise<void>,
    step: () => void,
    visit: (e: Entry, load: () => Loaded) => void,
  ): Promise<void> {
    const read = (imdbId: string, type: MediaType) => load(base.profileId, imdbId, type);
    const put = (key: string, l: Loaded): Entry => {
      const entry = entryOf(base, l);
      const i = base.at.get(key) ?? base.entries.length;
      base.at.set(key, i);
      base.entries[i] = entry;
      base.dirty.delete(key);
      return entry;
    };
    for (let i = 0; ;) {
      let entry = base.entries[i];
      let loaded: Loaded | undefined;
      if (entry) {
        const key = `${entry.type}:${entry.imdbId}`;
        if (base.dirty.has(key)) {
          loaded = read(entry.imdbId, entry.type);
          if (loaded) entry = put(key, loaded);
        }
      } else if (!base.complete) {
        const row = next.get(...base.cursor) as { imdb_id: string; type: MediaType } | undefined;
        if (!row) {
          base.complete = true;
          continue;
        }
        base.cursor = [row.imdb_id, row.type];
        const key = `${row.type}:${row.imdb_id}`;
        loaded = read(row.imdb_id, row.type)!;
        entry = put(key, loaded);
        // Already appended below as a new title: it has been visited.
        if (base.at.get(key)! < i) continue;
      } else {
        // Titles that are new since the baseline was filled.
        const key = [...base.dirty].find((k) => !base.at.has(k));
        if (!key) return;
        const [type, imdbId] = key.split(':') as [MediaType, string];
        loaded = read(imdbId, type);
        if (!loaded) {
          base.dirty.delete(key);
          continue;
        }
        entry = put(key, loaded);
      }
      const known = entry;
      visit(known, () => loaded ?? read(known.imdbId, known.type)!);
      i += 1;
      step();
      await yieldIfDue();
    }
  }

  /** Counts visited titles and reports them now and then. A change pass reports no result while it runs. */
  function progress(state: ImpactState, rounds: number) {
    state.total = Number((count.get() as { n: number }).n) * rounds;
    state.done = 0;
    let told = now();
    return () => {
      state.done += 1;
      if (now() - told < PROGRESS_MS) return;
      told = now();
      state.total = Math.max(state.total, state.done);
      send({ ...state });
    };
  }

  async function changePass(
    job: Extract<ImpactJob, { kind: 'change' }>,
    state: ImpactState,
    yieldIfDue: () => Promise<void>,
  ): Promise<ChangeResult> {
    const { saved, draft } = job;
    const empty = (): Buckets => ({ preferred: 0, fallback: 0, unknown: 0, none: 0 });
    const result: ChangeResult = {
      total: 0,
      unchecked: 0,
      before: empty(),
      after: empty(),
      kinds: { gain: 0, lose: 0, drop: 0, rise: 0, other: 0 },
      titles: [],
    };
    const affected = deps.full ? () => true : affectedBy(saved, draft);
    await walk(baselineFor(job.profileId, saved), yieldIfDue, progress(state, 1), (e, loadTitle) => {
      result.total += 1;
      // Without an answer of every source there is nothing to compare with.
      if (e.missing.length) {
        result.unchecked += 1;
        return;
      }
      const from = e.bucket;
      result.before[from] += 1;
      if (!affected(e)) {
        result.after[from] += 1;
        return;
      }
      const l = loadTitle();
      const b = l.build(draft);
      const to = bucketOf(b);
      result.after[to] += 1;
      if (signature(b?.items ?? []) === e.sig) return;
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
        imdbId: e.imdbId,
        type: e.type,
        title: l.info.title ?? e.imdbId,
        ...(l.info.poster ? { poster: l.info.poster } : {}),
        requests: l.info.requests,
        kind,
        from: e.code,
        to: code(b, draft.preferredLanguage),
        fromTrailers: e.trailers,
        toTrailers: b?.items.length ?? 0,
        firstChanged: signature(b?.items.slice(0, 1) ?? []) !== e.firstSig,
      });
    });
    const order: Record<ChangeKind, number> = { lose: 0, drop: 1, gain: 2, rise: 3, other: 4 };
    result.titles.sort(
      (a, b) => order[a.kind] - order[b.kind] || b.requests - a.requests || a.imdbId.localeCompare(b.imdbId),
    );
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
    const sources: Record<string, SourceEffect> = Object.fromEntries(
      enabled.map((p) => [p.id, { without: 0, toFallback: 0, unchecked: 0, asked: false }]),
    );
    const base = baselineFor(job.profileId, saved);
    const step = progress(state, 2);
    // The baseline first: an edit made while the sources are counted then finds it complete.
    await walk(base, yieldIfDue, step, () => {});
    let total = 0;
    await walk(base, yieldIfDue, step, (e, loadTitle) => {
      total += 1;
      let l: Loaded | undefined;
      for (const [id, settings] of without) {
        const effect = sources[id]!;
        if (e.rows.includes(id)) effect.asked = true;
        if (e.missing.includes(id)) {
          effect.unchecked += 1;
          continue;
        }
        // A source without a candidate for this title changes nothing when it goes: no need to select again.
        if (e.bucket === 'none' || !e.found.includes(id)) continue;
        const after = bucketOf((l ??= loadTitle()).build(settings));
        const loses = after === 'none';
        const drops = !loses && e.bucket === 'preferred' && after !== 'preferred';
        if (!loses && !drops) continue;
        // Another source that has not answered yet may have what would be lost.
        if (e.missing.length) effect.unchecked += 1;
        else if (loses) effect.without += 1;
        else effect.toFallback += 1;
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
        // Only the source column keeps showing old numbers while it counts again.
        ...(old && job.kind === 'sources' ? { at: old.state.at, result: old.state.result } : {}),
      };
      pending.set(job.key, state);
      send({ ...state });
      if (job.kind === 'change') {
        const mine = { key: job.key, profileId: job.profileId, done: Promise.resolve() };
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
    /** The edit is gone (discarded, left): its pass ends at the next slice. */
    cancel(key: string): void {
      if (change?.key === key) change = undefined;
    },
    /** A profile was saved: a pass for one of its edits is of no use any more. */
    cancelProfile(profileId: string): void {
      if (change?.profileId === profileId) change = undefined;
    },
    /** A title's candidates or overrides changed: the baselines make its entry again. */
    touch(imdbId: string, type: MediaType): void {
      for (const base of baselines.values()) base.dirty.add(`${type}:${imdbId}`);
    },
    stop(): void {
      stopped = true;
    },
  };
}

export type ImpactRunner = ReturnType<typeof createImpactRunner>;
