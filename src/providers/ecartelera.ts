/**
 * eCartelera (Spanish). The site has no ids we could map from, so a title is accepted only when a search hit's title
 * equals a known title (normalized) and its year is within one year of ours: the first hit is never taken.
 * Flow: `/buscar/?q=` -> `/{peliculas|series}/{slug}/videos/` -> video page; the page's JSON-LD names the MP4 on
 * `v1.ecartelera.com` (the HLS ladder of the same video is not used). Labels give the language ("Tráiler español" =
 * dub, "VOSE" = original audio with Spanish subtitles, "eng" = English).
 */
import { BROWSER_USER_AGENT, decodeHtml, httpsUrl } from '../net/http.js';
import { createLimiter, type Limiter } from '../net/limiter.js';
import { matchLanguage } from '../selection/language.js';
import { createMemo, priorityLane } from './memo.js';
import type { Candidate, LookupContext, MediaType, TrailerProvider } from './types.js';
import { candidateId, normalizeTitle } from './util.js';
import { versionLanguage, type VersionLanguage, type WebediaSite } from './webedia.js';

const MAX_SEARCH_TITLES = 3;
const MAX_VIDEO_PAGES = 4;
const MAX_CANDIDATES = 6;
const WAVE = 2;
const ENOUGH_PER_LANGUAGE = 2;
const MATCH_TTL_MS = 6 * 3600_000;
const LISTING_TTL_MS = 30 * 60_000;
const VIDEO_TTL_MS = 6 * 3600_000;
const TRAILER_NAME = /tr[aá]iler|trailer|teaser/i;
const TEASER_NAME = /teaser/i;
const MEDIA_HOST = 'v1.ecartelera.com';

/** Label tags: "español" is the dub; "VOSE" and the like are the original audio. */
const ECARTELERA_TAGS: Pick<WebediaSite, 'dub' | 'original' | 'unmarked' | 'lang'> = {
  lang: 'es-ES',
  dub: /\b(espa[nñ]ol|castellano|doblad[oa])\b/i,
  original: /\b(VOSE|VOS|VO|V\.O\.|subtitulad[oa]|sub)\b/i,
  // A title without a language word is the studio's original-language trailer.
  unmarked: 'original',
};

/** A language named in the label ("eng", "en inglés") is that language's audio, whatever the film's original is. */
const NAMED_LANGUAGES: [RegExp, string][] = [
  [/\b(eng|english|ingl[eé]s)\b/i, 'en'],
  [/\b(french|franc[eé]s)\b/i, 'fr'],
  [/\b(german|alem[aá]n)\b/i, 'de'],
  [/\b(italian|italiano)\b/i, 'it'],
  [/\b(portuguese|portugu[eé]s)\b/i, 'pt'],
];

export function ecarteleraVersion(label: string, originalLanguage?: string): VersionLanguage | null {
  // Subtitled versions play the original audio, so "VOSE" wins over everything else in the label.
  if (ECARTELERA_TAGS.original.test(label)) return versionLanguage(ECARTELERA_TAGS, label, originalLanguage);
  for (const [pattern, lang] of NAMED_LANGUAGES) if (pattern.test(label)) return { lang, evidence: 'label' };
  return versionLanguage(ECARTELERA_TAGS, label, originalLanguage);
}

export interface SearchThing {
  type: 'peliculas' | 'series';
  slug: string;
  title: string;
  year?: number;
}

/** Film and series results of a search page (`sr-thing` cards); people, news and videos are ignored. */
export function parseSearchResults(html: string | null): SearchThing[] {
  if (typeof html !== 'string') return [];
  const out: SearchThing[] = [];
  for (const [, type, slug, title, meta] of html.matchAll(
    /<a class="sr-thing" href="https?:\/\/[^/"]+\/(peliculas|series)\/([a-z0-9-]+)\/">[\s\S]*?<span class="sr-thing__title">([\s\S]*?)<\/span>\s*<span class="sr-thing__meta">([\s\S]*?)<\/span>/g,
  )) {
    const year = Number(/\b(1[89]\d\d|20\d\d)\b/.exec(meta ?? '')?.[1]);
    out.push({
      type: type as SearchThing['type'],
      slug: slug!,
      title: decodeNumeric(title ?? '').trim(),
      ...(year ? { year } : {}),
    });
  }
  return out;
}

function decodeNumeric(value: string): string {
  return decodeHtml(value.replace(/&#0*39;/g, "'").replace(/&#x27;/gi, "'"));
}

export interface ListedVideo {
  /** Path of the video page. */
  path: string;
  title: string;
}

/**
 * Videos of a title's `/videos/` page. Two templates exist: the current one (`fm-vid` cards inside the section marked
 * `data-fm-kinds`, which also has a sidebar with videos of other titles) and the old series one (`i-tit` headings).
 */
export function parseVideoListing(html: string | null): ListedVideo[] {
  if (typeof html !== 'string') return [];
  const start = html.indexOf('data-fm-kinds');
  const end = start >= 0 ? html.indexOf('</section>', start) : -1;
  const scoped = start >= 0 ? html.slice(start, end >= 0 ? end : undefined) : html;
  const out: ListedVideo[] = [];
  const seen = new Set<string>();
  const add = (href: string | undefined, title: string | undefined) => {
    const path = href ? /^https?:\/\/[^/]+(\/videos\/[a-z0-9-]+\/)$/.exec(decodeHtml(href))?.[1] : undefined;
    if (!path || !title || seen.has(path)) return;
    seen.add(path);
    out.push({
      path,
      title: decodeNumeric(title)
        .replace(/<[^>]+>/g, '')
        .trim(),
    });
  };
  if (start >= 0) {
    for (const [, href, title] of scoped.matchAll(
      /<a class="fm-vid" href="([^"]+)"[\s\S]*?<span class="fm-vid__title">([\s\S]*?)<\/span>\s*(?:<\/span>)?\s*<time/g,
    ))
      add(href, title);
  } else {
    for (const [, href, title] of scoped.matchAll(
      /<h2 class="i-tit"><a href="([^"]+)">([\s\S]*?)<\/a><\/h2>/g,
    ))
      add(href, title);
  }
  return out;
}

export interface EcarteleraVideo {
  url: string;
  name: string;
  thumbnail: string | null;
  durationSec?: number;
}

function isoSeconds(value: unknown): number | undefined {
  const match = typeof value === 'string' ? /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(value) : null;
  if (!match) return undefined;
  const seconds = Number(match[1] ?? 0) * 3600 + Number(match[2] ?? 0) * 60 + Number(match[3] ?? 0);
  return seconds > 0 ? seconds : undefined;
}

/** The `VideoObject` of a video page: an https MP4 on `v1.ecartelera.com`. */
export function parseVideoPage(html: string | null): EcarteleraVideo | null {
  if (typeof html !== 'string') return null;
  for (const [, body] of html.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    let data: Record<string, unknown>;
    try {
      data = JSON.parse(body!) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (data?.['@type'] !== 'VideoObject') continue;
    const url = httpsUrl(data['contentUrl']);
    if (!url || new URL(url).hostname !== MEDIA_HOST || !new URL(url).pathname.endsWith('.mp4')) return null;
    const thumb = httpsUrl(data['thumbnailUrl']);
    return {
      url,
      name: typeof data['name'] === 'string' ? data['name'].trim() : '',
      thumbnail: thumb && /(^|\.)ecartelera\.com$/.test(new URL(thumb).hostname) ? thumb : null,
      durationSec: isoSeconds(data['duration']),
    };
  }
  return null;
}

/** Known titles worth searching with, distinct by normalized form (Spanish title first). */
function ecarteleraTitles(ids: LookupContext['ids']): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const title of [ids.localTitles?.['es'], ids.title, ...ids.titles]) {
    const key = title ? normalizeTitle(title) : '';
    if (!title || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(title);
  }
  return out;
}

/** The one result whose title equals a wanted title and whose year is within one year; ties are refused. */
export function pickMatch(
  results: SearchThing[],
  type: MediaType,
  titles: string[],
  year: number,
): SearchThing | null {
  const wanted = new Set(titles.map(normalizeTitle));
  const kind = type === 'series' ? 'series' : 'peliculas';
  const ok = results
    .filter(
      (r) =>
        r.type === kind &&
        r.year !== undefined &&
        Math.abs(r.year - year) <= 1 &&
        wanted.has(normalizeTitle(r.title)),
    )
    .sort((a, b) => Math.abs(a.year! - year) - Math.abs(b.year! - year));
  if (!ok.length) return null;
  if (ok.length > 1 && Math.abs(ok[0]!.year! - year) === Math.abs(ok[1]!.year! - year)) return null;
  return ok[0]!;
}

export interface EcarteleraOptions {
  base?: string;
  limiter?: Limiter;
}

export function createEcarteleraProvider({
  base = 'https://www.ecartelera.com',
  limiter = createLimiter({ concurrency: 2, intervalMs: 500, maxWaitMs: 4000 }),
}: EcarteleraOptions = {}): TrailerProvider {
  const origin = base.replace(/\/+$/, '');
  const lane = priorityLane(limiter);
  const baseHost = new URL(origin).hostname;
  const matches = createMemo<SearchThing | null>(MATCH_TTL_MS);
  const listings = createMemo<ListedVideo[]>(LISTING_TTL_MS);
  const videos = createMemo<EcarteleraVideo | null>(VIDEO_TTL_MS);

  const requestFor = (ctx: LookupContext, priority = false) => ({
    headers: { 'User-Agent': BROWSER_USER_AGENT },
    allowHosts: [baseHost, MEDIA_HOST],
    signal: ctx.signal,
    limiter: priority ? lane : limiter,
    timeoutMs: 3500,
  });

  async function findTitle(ctx: LookupContext): Promise<SearchThing | null> {
    const titles = ecarteleraTitles(ctx.ids);
    const year = ctx.ids.year;
    if (!titles.length || year === undefined || !Number.isInteger(year)) {
      ctx.log({ level: 'info', providerId: 'ecartelera', message: 'no title and year to search with' });
      return null;
    }
    const key = `${ctx.type}|${year}|${titles.map(normalizeTitle).join('|')}`;
    const known = matches.get(key);
    if (known !== undefined) return known;
    for (const title of titles.slice(0, MAX_SEARCH_TITLES)) {
      const html = await ctx.http.getText(
        `${origin}/buscar/?q=${encodeURIComponent(title)}`,
        requestFor(ctx),
      );
      const hit = pickMatch(parseSearchResults(html), ctx.type, titles, year);
      if (hit) {
        matches.set(key, hit);
        return hit;
      }
    }
    matches.set(key, null);
    return null;
  }

  async function fetchTitle(ctx: LookupContext): Promise<Candidate[]> {
    const thing = await findTitle(ctx);
    if (!thing) {
      ctx.log({ level: 'info', providerId: 'ecartelera', message: 'no exact title + year match' });
      return [];
    }
    const listingUrl = `${origin}/${thing.type}/${thing.slug}/videos/`;
    let listed = listings.get(listingUrl);
    if (!listed) {
      listed = parseVideoListing(await ctx.http.getText(listingUrl, requestFor(ctx)));
      listings.set(listingUrl, listed);
    }
    const original = ctx.ids.originalLanguage;
    const wanted = ctx.languages;
    const picks = listed
      .filter((v) => TRAILER_NAME.test(v.title))
      .map((video, index) => ({ video, index, version: ecarteleraVersion(video.title, original) }))
      .filter(({ version }) => version && wanted.some((w) => matchLanguage(version.lang, w) !== null))
      .sort(
        (a, b) =>
          Number(TEASER_NAME.test(a.video.title)) - Number(TEASER_NAME.test(b.video.title)) ||
          a.index - b.index,
      )
      .slice(0, MAX_VIDEO_PAGES);
    ctx.log({
      level: 'info',
      providerId: 'ecartelera',
      message: `${thing.type}/${thing.slug}: ${listed.length} videos, ${picks.length} trailers in a wanted language`,
    });

    const found: Candidate[] = [];
    let failed = 0;
    let fetched = 0;
    const enough = () =>
      wanted.every(
        (w) =>
          found.filter((c) => c.audio.some((a) => matchLanguage(a.lang, w) !== null)).length >=
          ENOUGH_PER_LANGUAGE,
      );
    for (let at = 0; at < picks.length && !(found.length && enough()); at += WAVE) {
      const results = await Promise.all(
        picks.slice(at, at + WAVE).map(async ({ video }) => {
          const url = `${origin}${video.path}`;
          const cached = videos.get(url);
          if (cached !== undefined) return cached;
          fetched += 1;
          try {
            const page = parseVideoPage(await ctx.http.getText(url, requestFor(ctx, true)));
            videos.set(url, page);
            return page;
          } catch (error) {
            // A blocked answer (Cloudflare strike, long Retry-After) stops the whole provider run.
            if ((error as { kind?: string }).kind === 'blocked') throw error;
            failed += 1;
            ctx.log({
              level: 'warn',
              providerId: 'ecartelera',
              message: `video page failed: ${(error as Error).message}`,
            });
            return null;
          }
        }),
      );
      for (const [i, page] of results.entries()) {
        const { video, version } = picks[at + i]!;
        if (!page) continue;
        found.push({
          id: candidateId('ecartelera', new URL(page.url).pathname),
          providerId: 'ecartelera',
          title: video.title,
          sourceLabel: 'eCartelera',
          description: `ecartelera · ${version!.lang}`,
          kind: TEASER_NAME.test(video.title) ? 'teaser' : 'trailer',
          url: page.url,
          container: 'mp4',
          // The page offers one MP4, the source of the 360-1080p HLS ladder; its top rung (1080p) is assumed, not
          // measured.
          height: 1080,
          durationSec: page.durationSec,
          thumbnail: page.thumbnail ?? undefined,
          audio: [{ lang: version!.lang, evidence: version!.evidence }],
          order: found.length,
        });
      }
    }
    if (failed && failed === fetched) throw new Error(`ecartelera: all ${failed} video page fetches failed`);
    if (failed) ctx.partial(`ecartelera: ${failed} of ${fetched} video pages failed`);
    return found.slice(0, MAX_CANDIDATES);
  }

  return {
    id: 'ecartelera',
    label: 'eCartelera',
    kind: 'direct',
    languages: ['es'],
    countries: ['ES'],
    timeoutMs: 12000,
    fragile: true,
    fallback: true,
    cacheKeyIds: (ids) => [ids.title, ids.titles, ids.year, ids.originalLanguage, ids.localTitles?.['es']],
    hasIds: (ids) => !!(ids.year && (ids.title || ids.titles.length || ids.localTitles?.['es'])),
    supports: (lang, type) =>
      (type === 'movie' || type === 'series') && matchLanguage(ECARTELERA_TAGS.lang, lang) !== null,
    async fetch(ctx) {
      if (!ctx.languages.some((l) => matchLanguage(ECARTELERA_TAGS.lang, l) !== null)) return [];
      return fetchTitle(ctx);
    },
  };
}
