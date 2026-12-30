import { buildAnswer, fingerprint } from '../answer.js';
import { inTransaction } from '../db/index.js';
import { asUrgent } from '../net/limiter.js';
import type { MediaType } from '../providers/types.js';
import {
  isComplete,
  keepWhatWasComplete,
  optionalNotes,
  type ProviderOutcome,
  type WarmFound,
} from '../resolve.js';
import type { Services } from '../services.js';
import type { Note } from './notes.js';
import { coreProviders } from '../providers/tier.js';
import { stageOf } from '../ttl.js';
import { createTitleOverrides, overridesHash } from '../title-overrides.js';
import { PRIORITY, isRequested } from './scheduler.js';
import { runsFor } from './runs.js';
import { createIndexReader, createIndexWriter, languageKey } from './store.js';
import { answeredSources, createTrailerNotices } from '../notify/trailers.js';
import { createWatchedTitles } from '../notify/watched.js';

/**
 * What is stored for a provider after a run: a partial refresh (some requests failed) never replaces a complete stored
 * answer with less; the candidates it did not return are kept and the row stays a complete one (the provider cache retries
 * the partial run soon).
 */
function storable(previous: ProviderOutcome | undefined, next: ProviderOutcome): ProviderOutcome {
  if (!next.partial || !isComplete(previous)) return next;
  return { ...keepWhatWasComplete(previous, next), partial: undefined };
}

/** Lookups of a warm run are reported within this gap; a longer pause means a new run. */
const WARM_GAP_MS = 60_000;
/** A new warm run moves the requested titles that were taken this long before its detection down. */
const WARM_LOOKBACK_MS = 30_000;

export type IndexOutcome = 'warmed' | 'waiting' | 'degraded' | 'deferred' | 'failed' | 'gone';

export interface IndexItem {
  profileId: string;
  imdbId: string;
  type: MediaType;
  /** See `PRIORITY`: 0 click, 1 requested stale, 2 seed or catalogue, 3 refresh, 4 backfill. */
  priority?: number;
}

type IndexerServices = Pick<
  Services,
  | 'env'
  | 'db'
  | 'profiles'
  | 'registry'
  | 'tokens'
  | 'resolver'
  | 'history'
  | 'insights'
  | 'titleWatch'
  | 'scheduler'
  | 'hlsMasters'
  | 'alerts'
>;

/**
 * The indexer: fetches what the providers know about a title (through the existing resolver, which keeps its provider
 * cache and limiters), stores the candidates per provider, and publishes the answer of every profile from them. The
 * request path only reads what this wrote.
 */
export function createIndexer(
  services: IndexerServices,
  options: { now?: () => number; log?: (line: string) => void } = {},
) {
  const { db, profiles, registry, resolver, history, insights, titleWatch, scheduler, tokens } = services;
  const now = options.now ?? (() => Date.now());
  const log = options.log ?? (() => {});
  const publicUrl = services.env.PUBLIC_URL;
  const reader = createIndexReader(db);
  const writer = createIndexWriter(db);
  const titleOverrides = createTitleOverrides(db);
  const notices = createTrailerNotices(db, services.alerts, publicUrl, now, (id) =>
    profiles.list().length > 1 ? profiles.get(id)?.name : undefined,
  );
  const watched = createWatchedTitles(db, now);
  /** When the request path last reported lookups of a warm run (catalogue traffic), for the demotion below. */
  let lastWarmNote = 0;
  /** Counts changes of stored candidates and title overrides: what the settings-impact results are based on. */
  let revision = 0;
  let changedTitle: ((imdbId: string, type: MediaType) => void) | undefined;
  const changed = (imdbId: string, type: MediaType): void => {
    revision += 1;
    changedTitle?.(imdbId, type);
  };
  /** Clicks, requested refreshes and republishes under way: the settings-impact passes give way to them. */
  let urgent = 0;
  const urgently = async <T>(when: boolean, work: () => Promise<T>): Promise<T> => {
    if (when) urgent += 1;
    try {
      return await work();
    } finally {
      if (when) urgent -= 1;
    }
  };
  /** Requested titles taken in the last moments: a warm run recognised later moves them down. */
  const recentRequested: { at: number; profileId: string; imdbId: string; type: MediaType }[] = [];

  /** Stores what a run found: the title info and one row per provider outcome (a failed run never replaces a good row). */
  function store(imdbId: string, type: MediaType, found: WarmFound): void {
    const at = now();
    const existing = reader.candidates(imdbId, type);
    changed(imdbId, type);
    inTransaction(db, () => {
      for (const run of found.runs) {
        const o = run.outcome;
        if (!o || run.skipped) continue;
        const languages = run.languages ?? [];
        const previous = existing.find(
          (r) => r.providerId === run.providerId && r.languages === [...languages].sort().join(','),
        );
        if (o.status === 'failed' && previous && previous.outcome.status !== 'failed') continue;
        writer.saveCandidate(imdbId, type, run.providerId, languages, storable(previous?.outcome, o));
      }
      const ids = found.ids;
      writer.saveTitle({
        imdbId,
        type,
        title: found.info?.title ?? ids?.title,
        year: found.info?.year ? String(found.info.year) : ids?.year ? String(ids.year) : undefined,
        poster: found.info?.poster,
        released: ids?.released,
        hasIds: !!(ids?.apple || ids?.allocine || ids?.allocineSeries || ids?.mubi),
        at,
      });
    });
  }

  /**
   * Builds and stores the answer of one profile for one title from the stored candidates. `fetched`: a fetch just ran, so
   * missing providers are not a reason to fetch again. Returns `needs-fetch` when providers have never been fetched.
   */
  function publish(
    profileId: string,
    imdbId: string,
    type: MediaType,
    opts: {
      fetched?: boolean;
      prewarm?: boolean;
      record?: 'regular' | 'none';
      idsError?: string;
      optionalSkipped?: string[];
      /**
       * This publish follows a fetch: the sources that had answered before it (`answeredSources`). Only their trailers
       * may be told as new.
       */
      answered?: ReadonlySet<string>;
    } = {},
  ): 'published' | 'needs-fetch' | 'gone' {
    const profile = profiles.get(profileId);
    if (!profile) return 'gone';
    const rows = reader.candidates(imdbId, type);
    const info = reader.title(imdbId, type);
    const { runs, missing } = runsFor(profile.settings, type, rows, registry);
    if (!opts.fetched && missing.length) return 'needs-fetch';
    const t = now();
    const overrides = titleOverrides.get(profileId, imdbId, type);
    const built = buildAnswer({
      profile,
      imdbId,
      type,
      runs,
      title: info?.title,
      year: info?.year,
      poster: info?.poster,
      released: info?.released,
      hasIds: info?.hasIds,
      overrides,
      idsError: opts.idsError,
      optionalSkipped: opts.optionalSkipped,
      publicUrl,
      tokens,
      onHls: opts.prewarm
        ? (token, payload, masterUrl) => services.hlsMasters.prewarm(token, payload, masterUrl)
        : undefined,
      now: t,
    });
    const before = notices.before(profileId, imdbId, type);
    const print = fingerprint(profile.settings, publicUrl);
    const overridden = overridesHash(overrides);
    inTransaction(db, () => {
      for (const token of built.tokens) tokens.issue(token.kind, token.payload);
      writer.putAnswer({
        profileId,
        imdbId,
        type,
        fingerprint: print,
        // `overrides` says which pins, hides and allows this answer was built with (absent: none).
        body: {
          name: info?.title ?? imdbId,
          items: built.items,
          ...(overridden ? { overrides: overridden } : {}),
        },
        result: built.result,
        reason: built.reason,
        trailers: built.items.length,
        builtAt: t,
        freshUntil: built.freshUntil,
        provisional: built.provisional,
        optionalSkipped: built.optionalSkipped.length,
      });
      if (built.recentStage) titleWatch.touch(profileId, imdbId, type, info?.released);
    });
    try {
      notices.published({
        profileId,
        imdbId,
        type,
        before,
        fingerprint: print,
        overrides: overridden,
        keys: built.served.map((s) => s.key),
        names: built.items.map((i) => i.title),
        known: built.served.map((s) => {
          const languages = runs.find((r) => r.provider.id === s.providerId)?.languages;
          if (!languages || !opts.answered) return false;
          const row = `${s.providerId}|${languageKey(languages)}`;
          return opts.answered.has(row) || opts.answered.has(`${row}|${s.sourceLabel}`);
        }),
        title: info?.title,
        year: info?.year,
      });
    } catch (error) {
      log(`trailer notice failed: ${(error as Error).message}`);
    }
    if (opts.record && opts.record !== 'none' && built.record) {
      try {
        history.record(built.record);
      } catch (error) {
        log(`history write failed: ${(error as Error).message}`);
      }
    }
    return 'published';
  }

  /**
   * The scheduler's unit of work: fetch with the existing resolver, store the candidates, publish every profile's answer.
   * A title a person asked for (priority 0 and 1) also gets the bot-protected sources and the fallback portals; seeds,
   * catalogue traffic, refreshes and backfill never touch them.
   */
  const index = (item: IndexItem): Promise<IndexOutcome> =>
    urgently(isRequested(item.priority), () => indexTitle(item));
  async function indexTitle(item: IndexItem): Promise<IndexOutcome> {
    let found: WarmFound | undefined;
    const requested = isRequested(item.priority);
    const fetch = () =>
      resolver.warm(item, { awaitStale: true, fragile: requested, collect: (f) => (found = f) });
    const outcome = await (requested ? asUrgent(fetch) : fetch());
    if (outcome === 'gone') return outcome;
    const ran = found as WarmFound | undefined;
    const answered = answeredSources(reader.candidates(item.imdbId, item.type));
    if (ran) store(item.imdbId, item.type, ran);
    try {
      publish(item.profileId, item.imdbId, item.type, {
        fetched: true,
        prewarm: true,
        idsError:
          ran?.idsError ??
          (outcome === 'deferred' ? 'some sources were deferred (rate limit queue)' : undefined),
        optionalSkipped:
          ran && profiles.get(item.profileId)
            ? optionalNotes(
                ran.idsOptionalError,
                ran.runs.map((r) => ({ provider: { id: r.providerId }, skipped: r.skipped })),
                coreProviders(profiles.get(item.profileId)!.settings),
              )
            : undefined,
        record: requested ? 'regular' : 'none',
        answered,
      });
      // Other profiles with the same candidates (their languages and providers permitting) get their answer too.
      for (const other of profiles.list()) {
        if (other.id !== item.profileId)
          publish(other.id, item.imdbId, item.type, { prewarm: false, record: 'none', answered });
      }
    } catch (error) {
      log(`publish ${item.imdbId} failed: ${(error as Error).message}`);
    }
    return outcome;
  }

  /** Republishes every answer of a profile whose settings fingerprint is out of date (local selection only). */
  const republishProfile = (profileId: string): Promise<number> => urgently(true, () => republish(profileId));
  async function republish(profileId: string): Promise<number> {
    const profile = profiles.get(profileId);
    if (!profile) return 0;
    const print = fingerprint(profile.settings, publicUrl);
    const rows = db
      .prepare('SELECT imdb_id, type FROM idx_answers WHERE profile_id = ? AND fingerprint != ?')
      .all(profileId, print) as { imdb_id: string; type: MediaType }[];
    let done = 0;
    for (const [i, row] of rows.entries()) {
      const result = publish(profileId, row.imdb_id, row.type, { record: 'none' });
      if (result === 'needs-fetch') scheduler.enqueue(profileId, row.imdb_id, row.type, PRIORITY.backfill);
      else done += 1;
      if (i % 100 === 99) await new Promise((resolve) => setImmediate(resolve));
    }
    if (rows.length) log(`index: republished ${done} of ${rows.length} answers for profile ${profileId}`);
    return done;
  }

  /**
   * A person changed a title's pin, hide or allow: its answer is rebuilt from the stored candidates (local selection, no upstream
   * request). Providers that were never fetched are not a reason to fetch now: the title goes to the work list instead.
   */
  function republishTitle(profileId: string, imdbId: string, type: MediaType): void {
    changed(imdbId, type);
    if (publish(profileId, imdbId, type, { record: 'none' }) !== 'needs-fetch') return;
    // Providers never fetched: the override still applies to what is stored now (the answer is provisional), and the fetch
    // waits in the work list at the lowest priority. A person's override is no reason to ask upstream sooner.
    publish(profileId, imdbId, type, { fetched: true, record: 'none' });
    scheduler.enqueue(profileId, imdbId, type, PRIORITY.backfill);
  }

  /**
   * At start: answers whose stored overrides hash differs from what is set now (the message of a change was lost while this thread
   * restarted, or an override was removed) are rebuilt from the stored candidates. Local selection only.
   */
  function reconcileOverrides(): number {
    const keys = new Map<string, { profileId: string; imdbId: string; type: MediaType }>();
    const add = (r: { profile_id: string; imdb_id: string; type: MediaType }) =>
      keys.set(`${r.profile_id}:${r.type}:${r.imdb_id}`, {
        profileId: r.profile_id,
        imdbId: r.imdb_id,
        type: r.type,
      });
    const rows = (sql: string) =>
      db.prepare(sql).all() as { profile_id: string; imdb_id: string; type: MediaType }[];
    for (const r of rows('SELECT DISTINCT profile_id, imdb_id, type FROM title_overrides')) add(r);
    for (const r of rows('SELECT DISTINCT profile_id, imdb_id, type FROM title_marks')) add(r);
    for (const r of rows(
      "SELECT profile_id, imdb_id, type FROM idx_answers WHERE json_extract(body, '$.overrides') IS NOT NULL",
    ))
      add(r);
    const stored = db.prepare(
      "SELECT json_extract(body, '$.overrides') AS hash FROM idx_answers WHERE profile_id = ? AND imdb_id = ? AND type = ?",
    );
    let done = 0;
    for (const k of keys.values()) {
      const answer = stored.get(k.profileId, k.imdbId, k.type) as { hash: string | null } | undefined;
      if (!answer || !profiles.get(k.profileId)) continue;
      if ((answer.hash ?? '') === overridesHash(titleOverrides.get(k.profileId, k.imdbId, k.type))) continue;
      republishTitle(k.profileId, k.imdbId, k.type);
      done += 1;
    }
    if (done) log(`index: ${done} answers rebuilt for changed title overrides`);
    return done;
  }

  /**
   * The request path's batches: request statistics, the work they ask for and the coverage aggregates. A miss or a stale
   * answer is a click (priority 0 or 1) at a low request rate; during a warm run (a sustained high rate) it is catalogue
   * traffic and gets priority 2 or 3, so a person's click is never queued behind the catalogue.
   */
  function onNotes(batch: Note[]): void {
    inTransaction(db, () => {
      for (const note of batch) {
        writer.touchTitle(note.imdbId, note.type, note.ts, note.n);
        for (const token of note.tokens ?? []) tokens.issue(token.kind, token.payload);
      }
    });
    for (const note of batch) {
      const profile = profiles.get(note.profileId);
      if (!profile) continue;
      // A title nobody had asked for is new in the index.
      if (note.kind === 'miss') changed(note.imdbId, note.type);
      if (note.kind === 'miss' || note.kind === 'stale') {
        const priority =
          note.kind === 'miss'
            ? note.warm
              ? PRIORITY.seed
              : PRIORITY.click
            : note.warm
              ? PRIORITY.refresh
              : PRIORITY.requestedStale;
        scheduler.enqueue(note.profileId, note.imdbId, note.type, priority);
        if (priority <= PRIORITY.requestedStale)
          recentRequested.push({
            at: now(),
            profileId: note.profileId,
            imdbId: note.imdbId,
            type: note.type,
          });
      } else if (note.kind === 'republish') {
        const result = publish(note.profileId, note.imdbId, note.type, { record: 'none' });
        if (result === 'needs-fetch')
          scheduler.enqueue(
            note.profileId,
            note.imdbId,
            note.type,
            note.warm ? PRIORITY.backfill : PRIORITY.requestedStale,
          );
      }
      for (let i = 0; i < note.n; i += 1) {
        insights.answer({
          ts: note.ts,
          profileId: note.profileId,
          language: note.served.language,
          type: note.type,
          imdbId: note.imdbId,
          title: note.served.title,
          poster: note.served.poster,
          result: note.served.result,
          // A miss is no coverage sample (nothing was looked up yet); it still counts as a cold answer.
          miss: note.kind === 'miss',
          cache: note.kind === 'hit' ? 'hit' : 'miss',
          hasIds: true,
          reason: (note.served.reason || undefined) as never,
          providers: [],
          candidates: [],
        });
      }
    }
    // The first lookups of a warm run were taken for clicks before the rate showed it: move those down once it does.
    while (recentRequested.length && recentRequested[0]!.at < now() - WARM_LOOKBACK_MS)
      recentRequested.shift();
    if (batch.some((n) => n.warm)) {
      if (now() - lastWarmNote > WARM_GAP_MS) {
        const moved = scheduler.demote(recentRequested);
        if (moved) log(`index: warm run detected, ${moved} early lookups moved down to catalogue priority`);
      }
      lastWarmNote = now();
    }
  }

  /**
   * Upcoming and recently released titles (the title watch) are refreshed at least daily: the due ones go into the work
   * list at priority 3 and are watched again in a day, or no longer once they are not recent any more. The provider
   * answers of a recent title are only a day fresh, so the run refetches what went stale.
   */
  function feedWatch(limit = 50): number {
    const due = titleWatch.due(limit);
    for (const row of due) {
      scheduler.enqueue(row.profileId, row.imdbId, row.type, PRIORITY.refresh);
      titleWatch.done(row, stageOf(titleWatch.released(row), now()) === 'recent');
    }
    // Titles a person watches are refreshed daily, however old they are.
    const followed = watched.takeDue();
    for (const row of followed) scheduler.enqueue(row.profileId, row.imdbId, row.type, PRIORITY.refresh);
    return due.length + followed.length;
  }

  return {
    index,
    publish,
    store,
    republishProfile,
    republishTitle,
    reconcileOverrides,
    onNotes,
    feedWatch,
    revision: () => revision,
    busy: () => urgent > 0,
    onChange: (listener: (imdbId: string, type: MediaType) => void): void => {
      changedTitle = listener;
    },
    reader,
    writer,
  };
}

export type Indexer = ReturnType<typeof createIndexer>;
