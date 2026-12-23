/**
 * Ported and extended from trailers-ng `src/providers/webedia.js` (MIT, Copyright (c) 2026 skoruppa; see
 * THIRD_PARTY_NOTICES.md). Changes: TypeScript, `@graph` JSON-LD (Filmstarts moved VideoObject into a graph),
 * series path (Filmstarts, AlloCiné, SensaCine, AdoroCinema), label vs. provider-default evidence, nominal height from `_hd_`/`_sd_`.
 */
import { BROWSER_USER_AGENT, decodeHtml, httpsUrl } from '../net/http.js';
import { createLimiter, type Limiter } from '../net/limiter.js';
import { matchLanguage } from '../selection/language.js';
import { isEpisodeTitle, parseLabel } from '../selection/label.js';
import { kindOrder, pickPerSeason, spreadSeasons } from '../selection/seasons.js';
import type { AudioInfo, Candidate, LookupContext, MediaType, TrailerProvider } from './types.js';
import { priorityLane } from './memo.js';
import { candidateId } from './util.js';

/** Hard cap on video pages per site and request. */
const MAX_VIDEO_PAGES = 8;
const MAX_CANDIDATES = 6;
/** A series: the series-level page plus one per season (or the earliest and latest seasons of a long show). */
const MAX_SERIES_PAGES = 9;
/** Pages a season whose chosen page gave nothing may add on top (its next best page). */
const RETRY_PAGES = 2;
/**
 * Requests of one series run, the listing included: the sites sit behind a 0.1 request/s limiter (burst 6), so 14 requests take
 * about 80 s of the provider's 120 s.
 */
const MAX_SERIES_REQUESTS = 14;
/** Stop fetching video pages once every wanted language has this many trailers. */
const ENOUGH_PER_LANGUAGE = 3;
/** Video pages fetched at the same time before the next wave decides whether more are needed. */
const WAVE = 3;
const LISTING_TTL_MS = 30 * 60_000;
const VIDEO_TTL_MS = 6 * 3600_000;
// Unicode-aware edges: `\b` does not work around accented letters ("épisode", "capítulo" after a space, "bölüm" at the end).
const EPISODE_NAME = /(?<![\p{L}\p{N}])(folge|episode|épisode|capítulo|episódio|bölüm)(?![\p{L}\p{N}])/iu;
const TRAILER_NAME = /bande-annonce|teaser|trailer|tr[aá]i?l?er|fragman/i;
const TEASER_NAME = /teaser/i;

export interface WebediaSite {
  id: string;
  name: string;
  /** Language of the local (dubbed) version. */
  lang: string;
  origin: string;
  list: (id: string, type: MediaType) => string | null;
  link: (id: string, type: MediaType) => RegExp;
  /** Tags meaning a dub in the site language. */
  dub: RegExp;
  /** Tags meaning original audio (including subtitled versions: OmU, VOST, ...). */
  original: RegExp;
  /** What an unmarked title means. */
  unmarked: 'original' | 'dub';
  series: boolean;
}

export const WEBEDIA_SITES: WebediaSite[] = [
  {
    id: 'allocine',
    name: 'AlloCiné',
    // The sites are tagged with their dialect: `dialect()` keeps France's VF out of fr-CA and Castilian out of Latin America.
    lang: 'fr-FR',
    origin: 'https://www.allocine.fr',
    list: (id, type) =>
      type === 'series' ? `/series/ficheserie-${id}/videos/` : `/videos/fichefilm-${id}/toutes/`,
    // The listing also shows videos of other titles (`cfilm=...`, `/video/video-N/`); only this series' players match.
    link: (id, type) =>
      new RegExp(
        `href=["'](/video/player_gen_cmedia=(\\d+)&(?:amp;)?${type === 'series' ? 'cserie' : 'cfilm'}=${id}\\.html)["']`,
        'g',
      ),
    dub: /\bVF\b/,
    original: /\b(VOST|VOSTFR|VO)\b/,
    unmarked: 'original',
    series: true,
  },
  {
    id: 'filmstarts',
    name: 'Filmstarts',
    lang: 'de',
    origin: 'https://www.filmstarts.de',
    list: (id, type) => (type === 'series' ? `/serien/${id}/videos/` : `/kritiken/${id}/trailers/`),
    link: (id, type) =>
      type === 'series'
        ? new RegExp(`href=["'](/serien/${id}/videos/(\\d+)/)["']`, 'g')
        : new RegExp(`href=["'](/kritiken/${id}/trailer/(\\d+)\\.html)["']`, 'g'),
    dub: /\b(DF|Deutsch)\b/,
    original: /\b(OV|OmU|OmeU)\b/,
    unmarked: 'original',
    series: true,
  },
  {
    id: 'sensacine',
    name: 'SensaCine',
    lang: 'es-ES',
    origin: 'https://www.sensacine.com',
    list: (id, type) =>
      type === 'series' ? `/series/serie-${id}/videos/` : `/peliculas/pelicula-${id}/trailers/todas/`,
    link: (id, type) =>
      type === 'series'
        ? new RegExp(`href=["'](/series/serie-${id}/video-(\\d+)/)["']`, 'g')
        : new RegExp(`href=["'](/peliculas/pelicula-${id}/trailer-(\\d+)/)["']`, 'g'),
    dub: /\b(Castellano|Doblado|Doblada)\b/i,
    original: /\b(VOSE|Subtitulado|VO)\b/i,
    unmarked: 'dub',
    series: true,
  },
  {
    id: 'adorocinema',
    name: 'AdoroCinema',
    lang: 'pt-BR',
    origin: 'https://www.adorocinema.com',
    list: (id, type) => (type === 'series' ? `/series/serie-${id}/videos/` : `/filmes/filme-${id}/trailers/`),
    link: (id, type) =>
      type === 'series'
        ? new RegExp(`href=["'](/series/serie-${id}/video-(\\d+)/)["']`, 'g')
        : new RegExp(`href=["'](/filmes/filme-${id}/trailer-(\\d+)/)["']`, 'g'),
    dub: /\bDublado\b/i,
    original: /\b(Legendado|Original)\b/i,
    unmarked: 'original',
    series: true,
  },
  {
    id: 'beyazperde',
    name: 'Beyazperde',
    lang: 'tr',
    origin: 'https://www.beyazperde.com',
    list: (id) => `/filmler/film-${id}/fragman/tum/`,
    link: (id) => new RegExp(`href=["'](/filmler/film-${id}/fragman-(\\d+)/)["']`, 'g'),
    dub: /(Türkçe Dublaj|Dublajlı|Türkçe)/i,
    original: /(Altyazılı|Orijinal)/i,
    unmarked: 'original',
    series: false,
  },
];

export interface VersionLanguage {
  lang: string;
  evidence: AudioInfo['evidence'];
}

/** Language of a video from its title tag: DF/VF = dub, OV/OmU/VOST = original audio. Unmarked titles are provider defaults. */
export function versionLanguage(
  site: Pick<WebediaSite, 'dub' | 'original' | 'unmarked' | 'lang'>,
  name: string,
  originalLanguage?: string,
): VersionLanguage | null {
  // Subtitled versions play the original audio, so the original tags are checked first ("Türkçe Altyazılı").
  if (site.original.test(name)) {
    return originalLanguage ? { lang: originalLanguage, evidence: 'label' } : null;
  }
  if (site.dub.test(name)) return { lang: site.lang, evidence: 'label' };
  if (site.unmarked === 'dub') return { lang: site.lang, evidence: 'provider-default' };
  return originalLanguage ? { lang: originalLanguage, evidence: 'provider-default' } : null;
}

export function parseVideoLinks(
  html: string | null,
  site: WebediaSite,
  id: string,
  type: MediaType,
): string[] {
  if (typeof html !== 'string') return [];
  const seen = new Set<string>();
  const links: string[] = [];
  for (const [, path, media] of html.matchAll(site.link(id, type))) {
    if (!path || !media || seen.has(media)) continue;
    seen.add(media);
    links.push(decodeHtml(path));
  }
  return links;
}

export interface ListingEntry {
  path: string;
  /** Title from the listing, when the markup has one (`meta-title-link`). */
  title?: string;
}

/** A series' season index page (`/videos/saison-14376/`), linked from the series' video listing. */
export interface SeasonIndex {
  season: number;
  path: string;
}

/**
 * The season index pages a series listing links to ("Vidéos de la saison 8", "Vídeos de la temporada 8", "Videos zu Staffel 8").
 * The listing itself shows only the newest videos, so a season without a trailer there may have one on its own page.
 */
export function parseSeasonIndexes(html: string | null, site: WebediaSite, id: string): SeasonIndex[] {
  if (typeof html !== 'string') return [];
  const base = site.list(id, 'series');
  if (!base) return [];
  const found = new Map<string, number>();
  for (const [, path, text] of html.matchAll(/<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([^<]*)<\/a>/g)) {
    const href = decodeHtml(path ?? '');
    if (!href.startsWith(base) || !/^[a-z]+-\d+\/$/i.test(href.slice(base.length))) continue;
    const season = parseLabel(decodeHtml(text ?? '')).season;
    if (season && !found.has(href)) found.set(href, season);
  }
  return [...found].map(([path, season]) => ({ path, season })).sort((a, b) => a.season - b.season);
}

/**
 * Like `parseVideoLinks`, plus the video title when the listing shows it. The titles let us fetch only the pages
 * that can matter (trailers in a wanted language) instead of every video of the title.
 */
function parseListingEntries(
  html: string | null,
  site: WebediaSite,
  id: string,
  type: MediaType,
): ListingEntry[] {
  const links = parseVideoLinks(html, site, id, type);
  const titles = new Map<string, string>();
  if (typeof html === 'string') {
    for (const [, path, title] of html.matchAll(
      /<a\b[^>]*class=["'][^"']*meta-title-link[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([^<]+)<\/a>/g,
    )) {
      if (path && title?.trim()) titles.set(decodeHtml(path), decodeHtml(title).trim());
    }
  }
  return links.map((path) => ({ path, ...(titles.has(path) ? { title: titles.get(path) } : {}) }));
}

/**
 * Orders the listing for fetching: trailers in a wanted language first, series-level before single episodes,
 * trailers before teasers. Entries without a title keep their listing order after the titled ones' filter is
 * skipped (a listing without titles is fetched as before).
 *
 * A series listing is newest first and holds several videos per season, so a series gets one page per season plus the
 * series-level one (`pick`, at most nine), best first. The other pages of a season (`spare`, best first) are only
 * fetched when the chosen page of that season turns out not to be usable. Within a season a page in an earlier wanted
 * language wins (the preferred language, then the original one when `wanted` lists it), so a season only gets an
 * original-language page when it has no dubbed one.
 */
export function pickVideoPages(
  entries: ListingEntry[],
  site: Pick<WebediaSite, 'dub' | 'original' | 'unmarked' | 'lang'>,
  wanted: string[],
  originalLanguage?: string,
  type: MediaType = 'movie',
  limit = MAX_SERIES_PAGES,
): { pick: ListingEntry[]; spare: ListingEntry[]; skipped: number } {
  if (!entries.some((e) => e.title)) return { pick: entries, spare: [], skipped: 0 };
  const scored: { entry: ListingEntry; rank: number; index: number }[] = [];
  const languageOf = new Map<ListingEntry, number>();
  let skipped = 0;
  for (const [index, entry] of entries.entries()) {
    const title = entry.title ?? '';
    if (!TRAILER_NAME.test(title)) {
      skipped += 1;
      continue;
    }
    const version = versionLanguage(site, title, originalLanguage);
    if (!version || !wanted.some((w) => matchLanguage(version.lang, w) !== null)) {
      skipped += 1;
      continue;
    }
    languageOf.set(
      entry,
      wanted.findIndex((w) => matchLanguage(version.lang, w) !== null),
    );
    scored.push({
      entry,
      index,
      rank: (EPISODE_NAME.test(title) ? 2 : 0) + (TEASER_NAME.test(title) ? 1 : 0),
    });
  }
  scored.sort((a, b) => a.rank - b.rank || a.index - b.index);
  if (type === 'series') {
    const { primary, spare } = pickPerSeason(
      scored.map((s) => s.entry),
      {
        title: (entry) => entry.title,
        // Within a season: a series or season trailer before an episode's, then trailer, final trailer, teaser.
        rank: (entry) =>
          languageOf.get(entry)! * 100 +
          (EPISODE_NAME.test(entry.title ?? '') ? 10 : 0) +
          kindOrder(parseLabel(entry.title).kind ?? 'trailer'),
        limit,
      },
    );
    return { pick: primary, spare, skipped };
  }
  return { pick: scored.map((s) => s.entry), spare: [], skipped };
}

/**
 * The season index pages worth reading: seasons with no page at all first, then seasons whose only page is an episode
 * page, at most `room` of them (earliest and latest first within each group).
 */
export function seasonsToRead(pick: ListingEntry[], seasons: SeasonIndex[], room: number): SeasonIndex[] {
  const seasonOf = (e: ListingEntry): number => parseLabel(e.title).season ?? 0;
  const covered = new Set(pick.map(seasonOf));
  const real = new Set(pick.filter((e) => !isEpisodeTitle(e.title)).map(seasonOf));
  const empty = seasons.filter((s) => !covered.has(s.season));
  const weak = seasons.filter((s) => covered.has(s.season) && !real.has(s.season));
  const chosen = new Set(
    spreadSeasons(
      empty.map((s) => s.season),
      room,
    ),
  );
  const rest = Math.max(0, room - chosen.size);
  for (const season of spreadSeasons(
    weak.map((s) => s.season),
    rest,
  ))
    chosen.add(season);
  return [...empty, ...weak].filter((s) => chosen.has(s.season));
}

function isoSeconds(value: unknown): number | undefined {
  const match = typeof value === 'string' ? /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value) : null;
  if (!match) return undefined;
  const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  return seconds > 0 ? seconds : undefined;
}

export interface WebediaVideo {
  url: string;
  name: string;
  thumbnail: string | null;
  durationSec?: number;
}

/** Reads the `VideoObject` from the page's JSON-LD, either at top level or inside an `@graph`. */
export function parseVideoObject(html: string | null): WebediaVideo | null {
  if (typeof html !== 'string') return null;
  for (const [, body] of html.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    let data: unknown;
    try {
      data = JSON.parse(body!);
    } catch {
      continue;
    }
    const nodes = (Array.isArray(data) ? data : [data]).flatMap((node) => {
      const graph = (node as { '@graph'?: unknown })?.['@graph'];
      return Array.isArray(graph) ? graph : [node];
    }) as Record<string, unknown>[];
    for (const item of nodes) {
      if (item?.['@type'] !== 'VideoObject') continue;
      const url = httpsUrl(item['contentUrl']);
      if (!url || !new URL(url).hostname.endsWith('.acsta.net') || !new URL(url).pathname.endsWith('.mp4'))
        return null;
      const thumb = item['thumbnailUrl'];
      return {
        url,
        name: typeof item['name'] === 'string' ? decodeHtml(item['name']).trim() : '',
        thumbnail: httpsUrl(Array.isArray(thumb) ? thumb[0] : thumb),
        durationSec: isoSeconds(item['duration']),
      };
    }
  }
  return null;
}

/** Nominal height from the file name suffix; `hd` is treated as 720p, `sd` as 360p (nominal, not measured). */
export function nominalHeightFromName(url: string): number | undefined {
  const match = /_(hd|sd)_\d+\.mp4$/.exec(new URL(url).pathname);
  return match ? (match[1] === 'hd' ? 720 : 360) : undefined;
}

export interface WebediaOptions {
  /** Replaces every site origin (test override). */
  baseOverride?: string;
  limiter?: Limiter;
}

export function createWebediaProvider({
  baseOverride,
  limiter = createLimiter({ concurrency: 4, intervalMs: 80, maxWaitMs: 4000 }),
}: WebediaOptions = {}): TrailerProvider {
  const originOf = (site: WebediaSite) => (baseOverride ? baseOverride.replace(/\/+$/, '') : site.origin);
  const siteFor = (lang: string, type: MediaType) =>
    WEBEDIA_SITES.find(
      (site) => (type === 'movie' || site.series) && matchLanguage(site.lang, lang) !== null,
    );
  // Listing pages are big (about 250 kB) and the same for every language set and re-run, so they are kept in
  // memory for a while, as are parsed video pages. A failed fetch is never stored.
  const listings = new Map<string, { at: number; entries: ListingEntry[]; seasons: SeasonIndex[] }>();
  const videos = new Map<string, { at: number; video: WebediaVideo | null }>();
  const fresh = <T extends { at: number }>(map: Map<string, T>, key: string, ttl: number): T | undefined => {
    const hit = map.get(key);
    if (hit && Date.now() - hit.at < ttl) return hit;
    map.delete(key);
    return undefined;
  };
  const remember = <T extends { at: number }>(map: Map<string, T>, key: string, value: T) => {
    if (map.size >= 400) map.delete(map.keys().next().value as string);
    map.set(key, value);
  };
  const seasonOfEntry = (entry: ListingEntry): number => parseLabel(entry.title).season ?? 0;

  async function fetchSite(
    ctx: LookupContext,
    site: WebediaSite,
    id: string,
    order: number,
  ): Promise<Candidate[]> {
    const origin = originOf(site);
    const request = {
      headers: { 'User-Agent': BROWSER_USER_AGENT },
      allowHosts: [new URL(origin).hostname],
      signal: ctx.signal,
      limiter,
      timeoutMs: 3500,
    };
    const series = ctx.type === 'series';
    // Real requests of this run (cached pages cost none): a series is bounded by `MAX_SERIES_REQUESTS`.
    let requests = 0;
    const listingUrl = `${origin}${site.list(id, ctx.type)}`;
    let listing = fresh(listings, listingUrl, LISTING_TTL_MS);
    if (!listing) {
      requests += 1;
      const html = await ctx.http.getText(listingUrl, request);
      listing = {
        at: Date.now(),
        entries: parseListingEntries(html, site, id, ctx.type),
        seasons: series ? parseSeasonIndexes(html, site, id) : [],
      };
      remember(listings, listingUrl, listing);
    }
    const { entries } = listing;
    // A series that fills seasons also wants the original-language pages, after the preferred language's.
    const original = ctx.ids.originalLanguage;
    const accepted =
      ctx.fillMissingSeasons && ctx.type === 'series' && original
        ? [...ctx.languages, original]
        : ctx.languages;
    const picked = pickVideoPages(
      entries,
      site,
      accepted,
      ctx.ids.originalLanguage,
      ctx.type,
      series ? Infinity : MAX_VIDEO_PAGES,
    );
    const { skipped } = picked;
    const spare = [...picked.spare];
    let pick = picked.pick;

    let walked = 0;
    let indexFailed = 0;
    let failed = 0;
    if (series) {
      // The listing shows the newest videos only: a season without a usable trailer there may have one on its own index page.
      // Each such season costs two requests (its index, then its video page); the earliest and the latest ones go first.
      // A season whose only page is an episode page counts as uncovered too, after the seasons with nothing at all.
      const room = Math.max(0, Math.floor((MAX_SERIES_REQUESTS - requests - pick.length) / 2));
      const todo = seasonsToRead(pick, listing.seasons, room);
      const episodeOnly = new Set(
        pick.filter((e) => isEpisodeTitle(e.title) && seasonOfEntry(e) > 0).map(seasonOfEntry),
      );
      for (const entry of pick) {
        if (!isEpisodeTitle(entry.title)) episodeOnly.delete(seasonOfEntry(entry));
      }
      for (let at = 0; at < todo.length; at += WAVE) {
        const results = await Promise.all(
          todo.slice(at, at + WAVE).map(async (index) => {
            const url = `${origin}${index.path}`;
            let page = fresh(listings, url, LISTING_TTL_MS);
            if (!page) {
              requests += 1;
              try {
                const html = await ctx.http.getText(url, { ...request, limiter: priorityLane(limiter) });
                page = {
                  at: Date.now(),
                  // Only videos that name this season themselves: the rest of an index page is making-ofs, parodies and
                  // recaps ("Honest Trailer"), which the season's own trailer must not be mistaken for.
                  entries: parseListingEntries(html, site, id, 'series').filter(
                    (e) => parseLabel(e.title).season === index.season,
                  ),
                  seasons: [],
                };
                remember(listings, url, page);
              } catch (error) {
                indexFailed += 1;
                ctx.log({
                  level: 'warn',
                  providerId: 'webedia',
                  message: `${site.id}: season ${index.season} index failed: ${(error as Error).message}`,
                });
                return null;
              }
            }
            walked += 1;
            const found = pickVideoPages(
              page.entries,
              site,
              accepted,
              ctx.ids.originalLanguage,
              'series',
              Infinity,
            );
            return { season: index.season, found };
          }),
        );
        for (const result of results) {
          if (!result) continue;
          const { season, found } = result;
          const real = found.pick.filter((e) => !isEpisodeTitle(e.title));
          if (episodeOnly.has(season) && real.length) {
            // The season index has a page of its own: the episode page only stays as a spare.
            const own = (e: ListingEntry): boolean => seasonOfEntry(e) === season && isEpisodeTitle(e.title);
            spare.push(...pick.filter(own));
            pick = pick.filter((e) => !own(e));
          } else if (episodeOnly.has(season)) {
            continue;
          }
          pick = [...pick, ...found.pick];
          spare.push(...found.spare);
        }
      }
      // More seasons than page slots: the series-level page stays, then the earliest and the latest seasons.
      const keep = new Set(
        spreadSeasons(
          [...new Set(pick.map(seasonOfEntry))].sort((a, b) => a - b),
          MAX_SERIES_PAGES,
        ),
      );
      pick = pick.filter((e) => keep.has(seasonOfEntry(e)));
    }
    const links = pick.slice(0, series ? MAX_SERIES_PAGES : MAX_VIDEO_PAGES);
    ctx.log({
      level: 'info',
      providerId: 'webedia',
      message: `${site.id}: ${entries.length} videos for ${id}${skipped ? `, ${skipped} skipped (not a trailer in a wanted language)` : ''}${series ? `, ${walked} season index pages read, ${links.length} pages chosen (one per season)` : ''}`,
    });

    const wanted = ctx.languages;
    const found: Candidate[] = [];
    let fetched = 0;
    const enough = () =>
      wanted.every(
        (w) =>
          found.filter((c) => c.audio.some((a) => matchLanguage(a.lang, w) !== null)).length >=
          ENOUGH_PER_LANGUAGE,
      );
    const fetchPages = async (batch: ListingEntry[]): Promise<void> => {
      fetched += batch.length;
      const pages = await Promise.all(
        batch.map(async ({ path }) => {
          const url = `${origin}${path}`;
          const later = { ...request, limiter: priorityLane(limiter) };
          const known = fresh(videos, url, VIDEO_TTL_MS);
          if (known) return known.video;
          requests += 1;
          try {
            const video = parseVideoObject(await ctx.http.getText(url, later));
            remember(videos, url, { at: Date.now(), video });
            return video;
          } catch (error) {
            // Includes rate-limit queue timeouts: a missing page is a missing trailer, not an empty site.
            failed += 1;
            ctx.log({
              level: 'warn',
              providerId: 'webedia',
              message: `${site.id}: video page failed: ${(error as Error).message}`,
            });
            return null;
          }
        }),
      );
      for (const video of pages) {
        if (!video || !TRAILER_NAME.test(video.name)) continue;
        const version = versionLanguage(site, video.name, ctx.ids.originalLanguage);
        if (!version) {
          ctx.log({
            level: 'info',
            providerId: 'webedia',
            message: `"${video.name}": language unknown (original language missing)`,
          });
          continue;
        }
        found.push({
          id: candidateId('webedia', new URL(video.url).pathname),
          providerId: 'webedia',
          title: video.name,
          sourceLabel: site.name,
          description: `${site.id} · ${version.lang}`,
          kind: TEASER_NAME.test(video.name) ? 'teaser' : 'trailer',
          url: video.url,
          container: 'mp4',
          height: nominalHeightFromName(video.url),
          durationSec: video.durationSec,
          thumbnail: video.thumbnail ?? undefined,
          audio: [{ lang: version.lang, evidence: version.evidence }],
          order: order * 100 + found.length,
        });
      }
    };
    // Waves: fetch a few pages, then stop as soon as every wanted language has enough trailers. A series has one
    // page per season and needs all of them.
    for (let at = 0; at < links.length && (series || !(found.length && enough())); at += WAVE) {
      await fetchPages(links.slice(at, at + WAVE));
    }
    if (series && !failed && !indexFailed) {
      // A season whose chosen page gave nothing usable (no video, another language) tries its next best page, one page per
      // uncovered season. Seasons already covered by a trailer are left alone: Filmstarts is Cloudflare-sensitive.
      const covered = new Set(found.map((c) => parseLabel(c.title).season ?? 0));
      const tried = new Set(links.map(seasonOfEntry));
      const retry: ListingEntry[] = [];
      for (const entry of spare) {
        const season = seasonOfEntry(entry);
        if (tried.has(season) && !covered.has(season) && !retry.some((r) => seasonOfEntry(r) === season))
          retry.push(entry);
      }
      const room = Math.min(RETRY_PAGES, MAX_SERIES_REQUESTS - requests);
      for (let at = 0; at < Math.min(retry.length, room); at += WAVE)
        await fetchPages(retry.slice(at, Math.min(at + WAVE, room)));
    }
    if (fetched < pick.length)
      ctx.log({
        level: 'info',
        providerId: 'webedia',
        message: `${site.id}: stopped after ${fetched} of ${pick.length} candidate pages (enough trailers per language)`,
      });
    if (failed && failed === fetched) throw new Error(`${site.id}: all ${failed} video page fetches failed`);
    if (failed || indexFailed)
      ctx.partial(
        `${site.id}: ${[failed ? `${failed} of ${fetched} video pages` : '', indexFailed ? `${indexFailed} of ${walked + indexFailed} season index pages` : ''].filter(Boolean).join(', ')} failed`,
      );
    return found.slice(0, series ? MAX_SERIES_PAGES : MAX_CANDIDATES);
  }

  return {
    id: 'webedia',
    languages: ['fr', 'de', 'es', 'pt', 'tr'],
    countries: ['FR', 'DE', 'ES', 'BR', 'TR'],
    fragile: true,
    label: 'Webedia (Filmstarts, AlloCiné, …)',
    kind: 'direct',
    // A series makes up to 14 requests behind the 0.1 request/s limiter (about 80 s for a long show; the home sites' burst
    // covers the first six): 45 s cut AlloCiné, SensaCine and AdoroCinema series off after three or four seasons.
    timeoutMs: 120_000,
    cacheKeyIds: (ids) => [ids.allocine, ids.allocineSeries, ids.originalLanguage],
    // Series answers before the season index pages only had what the listing's newest videos showed: fetch them again.
    cacheVersion: (type, fill) =>
      type === 'series' ? (fill ? 'season-index+fill' : 'season-index') : undefined,
    hasIds: (ids, type) => !!(type === 'series' ? ids.allocineSeries : ids.allocine),
    supports: (lang, type) => siteFor(lang, type) !== undefined,
    async fetch(ctx) {
      const id = ctx.type === 'series' ? ctx.ids.allocineSeries : ctx.ids.allocine;
      if (!id) {
        ctx.log({
          level: 'info',
          providerId: 'webedia',
          message: `no AlloCiné ${ctx.type === 'series' ? 'series ' : ''}id`,
        });
        return [];
      }
      const sites = [
        ...new Set(ctx.languages.map((l) => siteFor(l, ctx.type)).filter((s): s is WebediaSite => !!s)),
      ];
      if (!sites.length) return [];
      const results = await Promise.allSettled(sites.map((site, index) => fetchSite(ctx, site, id, index)));
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      if (rejected.length === results.length) throw rejected[0]!.reason as Error;
      if (rejected.length) ctx.partial(`${rejected.length} of ${results.length} sites failed`);
      return results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
    },
  };
}
