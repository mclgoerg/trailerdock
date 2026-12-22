import type { CacheStore, createCachedLookup } from '../cache/store.js';
import type { Http } from '../net/http.js';
import { RateLimitWaitError } from '../net/limiter.js';
import type { LimitFn } from '../net/limiter.js';
import type { ExternalIds, MediaType } from '../providers/types.js';
import { lookupCinemeta, type CinemetaInfo } from './cinemeta.js';
import { countryLanguage } from './country-language.js';
import type { FilmstartsSearch } from './filmstarts.js';
import type { IdMap } from './idmap.js';
import { JustWatchPausedError, type JustWatch } from './justwatch.js';
import type { Overrides } from './overrides.js';
import type { TmdbIds, TmdbInfo } from './tmdb.js';

const DAY = 86400;

export interface IdResolution {
  ids: ExternalIds;
  info: CinemetaInfo | null;
  /** Set when a core source failed; the ids may be incomplete. */
  error?: string;
  /** An optional source (JustWatch's Apple id fallback) could not answer; the answer stays final, the title is not retried for it. */
  optionalError?: string;
  /** JustWatch's daily budget is used up: a title that still lacks an Apple id is tried again once it is available. */
  budgetBlocked?: boolean;
  /** Every failure was a request the limiter refused (not the source's fault): the title is fetched again shortly. */
  deferred?: boolean;
}

export interface IdResolverDeps {
  http: Http;
  cached: ReturnType<typeof createCachedLookup>;
  overrides: Overrides;
  /** The central id map (IMDb → Apple, AlloCiné, MUBI, TMDB, ...): the only source of provider ids, read locally. */
  idMap?: IdMap;
  /** TMDB ids and localized titles (only with an API key). */
  tmdb?: TmdbIds;
  /** Apple id fallback via JustWatch (feature flag, budgeted). */
  justwatch?: JustWatch;
  /** AlloCiné/Filmstarts id for titles the id map does not know. */
  filmstarts?: FilmstartsSearch;
  /** Playback re-resolves a candidate from this cache first (`cacheOnly`). */
  store?: CacheStore;
  cinemetaBase?: string;
  /** Cinemeta's limiter (the budget table); without one the requests are not paced. */
  cinemetaLimiter?: LimitFn;
}

export interface StagedIds {
  /** Ids from the id map, Cinemeta and TMDB: enough for providers whose own id is already there. */
  first: Promise<IdResolution>;
  /** Everything, including the Apple (JustWatch) and AlloCiné (Filmstarts) fallbacks. */
  done: Promise<IdResolution>;
}

export function createIdResolver(deps: IdResolverDeps) {
  const { http, cached, overrides } = deps;

  /**
   * `cacheOnly`: the slow, rate-limited sources (JustWatch, the Filmstarts id search) are read from the cache only
   * (playback re-resolves a candidate this way first). `background` (the indexer): the Filmstarts id search only for a
   * title somebody asked for (`allowFilmstarts`). `searchAllocine: false`: no Filmstarts search at all (the profile has no
   * Webedia site for its languages). `country`: the profile's country, for JustWatch.
   */
  function start(
    imdbId: string,
    type: MediaType,
    signal?: AbortSignal,
    {
      cacheOnly = false,
      allowFilmstarts = false,
      background = false,
      searchAllocine = true,
      country,
    }: {
      cacheOnly?: boolean;
      allowFilmstarts?: boolean;
      background?: boolean;
      /** False when no profile asking wants a Webedia site (AlloCiné, Filmstarts, SensaCine, ...): the id search is skipped. */
      searchAllocine?: boolean;
      /** ISO country of the requesting profile, for JustWatch's catalogue. */
      country?: string;
    } = {},
  ): StagedIds {
    let error: string | undefined;
    let optionalError: string | undefined;
    let budgetBlocked = false;
    const slow = <T>(...args: Parameters<typeof cached<T>>): Promise<{ value: T }> =>
      cacheOnly && deps.store
        ? Promise.resolve({ value: (deps.store.get<T>(args[0])?.value ?? null) as T })
        : cached<T>(...args);
    let refused = false;
    let broken = false;
    const note = (source: string, e: Error) => {
      error = `${error ? error + '; ' : ''}${source}: ${e.message}`;
      if (e instanceof RateLimitWaitError && e.reason === 'queue') refused = true;
      else broken = true;
    };
    const mapped = deps.idMap?.lookup(imdbId, type);

    const first = (async () => {
      const [info, tmdb] = await Promise.all([
        cached<CinemetaInfo | null>(
          `ids:cinemeta:${type}:${imdbId}`,
          (value) => (value ? { fresh: 30 * DAY, keep: 90 * DAY } : { fresh: DAY, keep: DAY }),
          () => lookupCinemeta(http, imdbId, type, signal, deps.cinemetaBase, deps.cinemetaLimiter),
        ).then(
          (r) => r.value,
          (e: Error) => {
            note('Cinemeta', e);
            return null;
          },
        ),
        deps.tmdb?.enabled
          ? cached<TmdbInfo | null>(
              `ids:tmdb:${type}:${imdbId}`,
              (value) => (value ? { fresh: 30 * DAY, keep: 90 * DAY } : { fresh: 3 * DAY, keep: 3 * DAY }),
              () => deps.tmdb!.lookup(imdbId, type, mapped?.tmdb, signal),
            ).then(
              (r) => r.value,
              (e: Error) => {
                note('TMDB', e);
                return null;
              },
            )
          : Promise.resolve(null),
      ]);

      const localTitles = tmdb?.titles ?? {};
      // English first, then German and the other localized titles.
      const titles = [
        ...new Set(
          [
            info?.title,
            localTitles['en'],
            localTitles['de'],
            tmdb?.originalTitle,
            ...Object.values(localTitles),
          ].filter((t): t is string => !!t),
        ),
      ];
      const year = info?.year ?? tmdb?.year;
      const {
        tmdb: mappedTmdb,
        tvdb,
        tvmaze,
        originalLanguages: mappedLanguages,
        ...providerIds
      } = mapped ?? {};
      // The id map (Wikidata P364) wins over TMDB when they disagree (TMDB had Minotaur tt37118301 as `fr`, Wikidata and the audio say
      // `ru`); TMDB fills in where the map has none, then a guess from Cinemeta's country (marked as such).
      const guessed = countryLanguage(info?.country);
      // A bilingual work lists several languages: TMDB's when it is one of them, else the one that matches the production
      // country, else the first.
      const mappedLanguage =
        mappedLanguages?.find((l) => l === tmdb?.originalLanguage) ??
        mappedLanguages?.find((l) => l === guessed) ??
        mappedLanguages?.[0];
      const conflict =
        tmdb?.originalLanguage && mappedLanguage && tmdb.originalLanguage !== mappedLanguage
          ? { tmdb: tmdb.originalLanguage, idmap: mappedLanguage }
          : undefined;
      const original = mappedLanguage
        ? { lang: mappedLanguage, source: 'idmap' as const }
        : tmdb?.originalLanguage
          ? { lang: tmdb.originalLanguage, source: 'tmdb' as const }
          : guessed
            ? { lang: guessed, source: 'cinemeta-country' as const }
            : undefined;
      const ids: ExternalIds = {
        ...providerIds,
        imdbId,
        titles,
        title: info?.title ?? localTitles['en'],
        year: year && Number.isFinite(year) ? year : undefined,
        tmdbId: mappedTmdb ?? tmdb?.tmdbId,
        ...(tvdb ? { tvdbId: tvdb } : {}),
        ...(tvmaze ? { tvmazeId: tvmaze } : {}),
        ...(tmdb ? { localTitles } : {}),
        // The release date comes from TMDB (key needed), Cinemeta has it too.
        originalLanguage: original?.lang,
        ...(original ? { originalLanguageSource: original.source } : {}),
        ...(conflict ? { originalLanguageConflict: conflict } : {}),
        released: tmdb?.released ?? info?.released,
      };
      // The override is local and always wins.
      const override = overrides.get(imdbId);
      if (override) ids.apple = { id: override.appleId, kind: override.kind, source: 'override' };
      return { ids, info } satisfies Omit<IdResolution, 'error'>;
    })();

    const done = (async (): Promise<IdResolution> => {
      const { ids, info } = await first;
      const titles = ids.titles;
      const needApple = !!deps.justwatch && !ids.apple && titles.length > 0;
      const needAllocine =
        !(type === 'series' ? ids.allocineSeries : ids.allocine) &&
        !!deps.filmstarts &&
        searchAllocine &&
        titles.length > 0 &&
        (!background || allowFilmstarts);
      await Promise.all([
        needApple
          ? (async () => {
              // The Apple id is the same everywhere, so a hit is shared by every profile. A miss only holds for the country that
              // was searched (a film with an Apple offer only in DE is not "not found" for a DE profile because a US one asked
              // first). Germany keeps the original key, so misses cached before the countries were told apart stay valid: they
              // were all German searches.
              const shared = `ids:apple-jw:${type}:${imdbId}`;
              const searched = country ?? 'US';
              const hit = deps.store?.get<ExternalIds['apple'] | null>(shared)?.value;
              const found = hit
                ? hit
                : await slow<ExternalIds['apple'] | null>(
                    searched === 'DE' ? shared : `${shared}:${searched}`,
                    (value) =>
                      value ? { fresh: 30 * DAY, keep: 90 * DAY } : { fresh: 7 * DAY, keep: 7 * DAY },
                    async () => {
                      const apple =
                        (await deps.justwatch!.findApple({ imdbId, type, titles, country }, signal)) ?? null;
                      if (apple) deps.store?.set(shared, apple, { fresh: 30 * DAY, keep: 90 * DAY });
                      return apple;
                    },
                  ).then(
                    (r) => r.value,
                    (e: Error) => {
                      // an open breaker means "skipped", not an error of this title
                      if (e instanceof RateLimitWaitError && e.reason === 'budget') budgetBlocked = true;
                      if (!(e instanceof JustWatchPausedError))
                        optionalError = `${optionalError ? optionalError + '; ' : ''}JustWatch: ${e.message}`;
                      return null;
                    },
                  );
              if (found) ids.apple = found;
            })()
          : Promise.resolve(),
        needAllocine && ids.year
          ? slow<string | null>(
              `ids:allocine:${type}:${imdbId}`,
              (value) => (value ? { fresh: 30 * DAY, keep: 90 * DAY } : { fresh: 3 * DAY, keep: 3 * DAY }),
              async () => (await deps.filmstarts!.findId({ titles, year: ids.year, type }, signal)) ?? null,
            ).then(
              (r) => {
                if (!r.value) return;
                if (type === 'series') ids.allocineSeries = r.value;
                else ids.allocine = r.value;
              },
              (e: Error) => note('Filmstarts search', e),
            )
          : Promise.resolve(),
      ]);
      return {
        ids,
        info,
        error,
        ...(optionalError ? { optionalError } : {}),
        ...(budgetBlocked && !ids.apple ? { budgetBlocked } : {}),
        ...(refused && !broken ? { deferred: true } : {}),
      };
    })();
    // `first` alone must never be an unhandled rejection when the caller only awaits `done`.
    first.catch(() => {});
    done.catch(() => {});
    const firstOut = first.then(({ ids, info }) => ({ ids: { ...ids }, info, error }));
    firstOut.catch(() => {}); // the caller may never await the early result (a failing early stage is handled by `done`)
    return { first: firstOut, done };
  }

  const resolveIds = async (imdbId: string, type: MediaType, signal?: AbortSignal): Promise<IdResolution> =>
    start(imdbId, type, signal).done;
  return Object.assign(resolveIds, { start, mapReady: () => !deps.idMap || deps.idMap.size() > 0 });
}

export type IdResolver = ReturnType<typeof createIdResolver>;
