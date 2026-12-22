/**
 * kino.de (Stroeer): film pages `/film/{slug}-{year}/` carry their videos inline, each as a `VideoObject` JSON-LD
 * block (MP4 on `reels-cdn.stroeermb.de`). The title names the language ("Trailer deutsch", "Trailer 2 Englisch").
 * That label is the only language evidence: the `mdhd` box of these files is wrong, so nothing is probed.
 * The slug is built from the title and year; when it does not exist, the site search is used. Films only.
 */
import { BROWSER_USER_AGENT, decodeHtml, httpsUrl } from '../net/http.js';
import { createLimiter, type Limiter } from '../net/limiter.js';
import { matchLanguage } from '../selection/language.js';
import { parseMaster } from '../probe/hls.js';
import {
  CHALLENGE,
  createCache,
  hasTitle,
  priorityOf,
  isoSeconds,
  knownTitles,
  titleMatches,
  yearMatches,
} from './german.js';
import type { Candidate, ExternalIds, LookupContext, TrailerProvider } from './types.js';
import { candidateId } from './util.js';

const MAX_CANDIDATES = 6;
/** Playlist fetches (to learn the best height) per lookup. */
const MAX_HEIGHT_PROBES = 3;
const PAGE_TTL_MS = 6 * 3600_000;
const CDN_HOST = 'reels-cdn.stroeermb.de';
const TRAILER_NAME = /trailer|teaser/i;
const TEASER_NAME = /teaser/i;
const ORIGINAL_TAG = /\b(OV|OmU|OmeU|Originalversion|Originalfassung)\b/i;
const DUB_TAG = /\b(deutsch|DF|German)\b/i;

/** Language words after "Trailer" in the titles ("Trailer Englisch"). */
const LANGUAGE_WORDS: Record<string, string> = {
  englisch: 'en',
  english: 'en',
  französisch: 'fr',
  franzoesisch: 'fr',
  spanisch: 'es',
  italienisch: 'it',
  japanisch: 'ja',
  koreanisch: 'ko',
  polnisch: 'pl',
  schwedisch: 'sv',
  dänisch: 'da',
  niederländisch: 'nl',
  türkisch: 'tr',
  russisch: 'ru',
  portugiesisch: 'pt',
};

export interface TitleLanguage {
  lang: string;
  evidence: 'label';
}

/**
 * Language of a video from its title: "Trailer deutsch" is German, "Trailer Englisch" English, "(OV)" the original
 * language. A title without any tag is unknown (null): the site does not say what an unmarked trailer is.
 */
export function titleLanguage(name: string, originalLanguage?: string): TitleLanguage | null {
  const word = Object.keys(LANGUAGE_WORDS).find((w) => new RegExp(`\\b${w}\\b`, 'i').test(name));
  if (word) return { lang: LANGUAGE_WORDS[word]!, evidence: 'label' };
  if (ORIGINAL_TAG.test(name)) return originalLanguage ? { lang: originalLanguage, evidence: 'label' } : null;
  if (DUB_TAG.test(name)) return { lang: 'de', evidence: 'label' };
  return null;
}

export function slugify(title: string): string {
  return title
    .toLowerCase()
    .replace(/ä/g, 'ae')
    .replace(/ö/g, 'oe')
    .replace(/ü/g, 'ue')
    .replace(/ß/g, 'ss')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export interface SearchHit {
  path: string;
  title: string;
  year: number;
}

/** Film hits of the search page (`/film/{slug}-{year}/`; news and sub pages under a film are ignored). */
export function parseSearch(html: string | null): SearchHit[] {
  if (typeof html !== 'string') return [];
  const hits: SearchHit[] = [];
  for (const [, path, year, title] of html.matchAll(
    /<a class="alice-teaser-link" href="(?:https:)?\/\/www\.kino\.de(\/film\/[a-z0-9-]+-(\d{4})\/)"[^>]*>([^<]+)<\/a>/g,
  )) {
    hits.push({ path: path!, year: Number(year), title: decodeHtml(title!).trim() });
  }
  return hits;
}

export function pickHit(hits: SearchHit[], ids: ExternalIds): SearchHit | null {
  return hits.find((hit) => yearMatches(hit.year, ids) && titleMatches(hit.title, ids)) ?? null;
}

function jsonLdNodes(html: string): Record<string, unknown>[] {
  const nodes: Record<string, unknown>[] = [];
  for (const [, body] of html.matchAll(
    /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    try {
      const data: unknown = JSON.parse(body!);
      for (const node of Array.isArray(data) ? data : [data]) {
        if (node && typeof node === 'object') nodes.push(node as Record<string, unknown>);
      }
    } catch {
      // A broken block does not hide the others.
    }
  }
  return nodes;
}

export interface FilmPage {
  name?: string;
  year?: number;
}

/** The film itself (`Movie` JSON-LD): its title and release year, to check that the page is the film we asked for. */
export function parseFilm(html: string | null): FilmPage | null {
  if (typeof html !== 'string') return null;
  const movie = jsonLdNodes(html).find((node) => node['@type'] === 'Movie');
  if (!movie) return null;
  const year = /^(\d{4})/.exec(String(movie['datePublished'] ?? ''))?.[1];
  return {
    name: typeof movie['name'] === 'string' ? movie['name'] : undefined,
    year: year ? Number(year) : undefined,
  };
}

export interface KinoVideo {
  /** Numeric video id inside the CDN path. */
  videoId: string;
  name: string;
  url: string;
  durationSec?: number;
  thumbnail: string | null;
  regions?: string[];
}

/** All videos on a film page, from their `VideoObject` blocks; only MP4s on the Stroeer reels CDN. */
export function parseVideos(html: string | null): KinoVideo[] {
  if (typeof html !== 'string') return [];
  const videos: KinoVideo[] = [];
  for (const node of jsonLdNodes(html)) {
    if (node['@type'] !== 'VideoObject') continue;
    const url = httpsUrl(node['contentUrl']);
    const parsed = url ? new URL(url) : null;
    const id = parsed ? /^\/(\d+)\/v4\/\d+p\.mp4$/.exec(parsed.pathname)?.[1] : undefined;
    if (!url || !parsed || parsed.hostname !== CDN_HOST || !id || videos.some((v) => v.videoId === id))
      continue;
    const regions = node['regionsAllowed'];
    videos.push({
      videoId: id,
      name: typeof node['name'] === 'string' ? decodeHtml(node['name']).trim() : '',
      url,
      durationSec: isoSeconds(node['duration']),
      thumbnail: httpsUrl(node['thumbnailUrl']),
      regions: Array.isArray(regions) ? regions.filter((r): r is string => typeof r === 'string') : undefined,
    });
  }
  return videos;
}

const mp4Url = (videoId: string, height: number) => `https://${CDN_HOST}/${videoId}/v4/${height}p.mp4`;

export interface KinodeOptions {
  base?: string;
  limiter?: Limiter;
}

export function createKinodeProvider({
  base = 'https://www.kino.de',
  limiter = createLimiter({ concurrency: 1, intervalMs: 1000, maxWaitMs: 4000 }),
}: KinodeOptions = {}): TrailerProvider {
  const origin = base.replace(/\/+$/, '');
  const host = new URL(origin).hostname;
  const pages = createCache<string | null>(PAGE_TTL_MS);
  const heights = createCache<number | null>(PAGE_TTL_MS, 600);

  async function page(ctx: LookupContext, url: string, priority = false): Promise<string | null> {
    const known = pages.get(url);
    if (known) return known.value;
    const html = await ctx.http.getText(url, {
      headers: { 'User-Agent': BROWSER_USER_AGENT },
      allowHosts: [host],
      signal: ctx.signal,
      limiter: priority ? priorityOf(limiter) : limiter,
      timeoutMs: 3500,
    });
    if (html && CHALLENGE.test(html.slice(0, 4000))) throw new Error('kino.de: bot challenge page');
    pages.set(url, html);
    return html;
  }

  /** Best height the HLS master lists (the MP4 ladder is the same); null when it cannot be read. */
  async function bestHeight(ctx: LookupContext, videoId: string): Promise<number | null> {
    const url = `https://${CDN_HOST}/${videoId}/v4/playlist.m3u8`;
    const known = heights.get(url);
    if (known) return known.value;
    const text = await ctx.http.getText(url, {
      allowHosts: [CDN_HOST],
      signal: ctx.signal,
      limiter: priorityOf(limiter),
      timeoutMs: 3500,
      maxBytes: 256 * 1024,
    });
    const found = text
      ? Math.max(0, ...(parseMaster(text, url)?.variants.map((v) => v.height ?? 0) ?? []))
      : 0;
    const value = found > 0 ? found : null;
    heights.set(url, value);
    return value;
  }

  async function findFilm(ctx: LookupContext): Promise<string | null> {
    const titles = knownTitles(ctx.ids);
    const year = ctx.ids.year!;
    const accept = (film: FilmPage | null) =>
      !!film && yearMatches(film.year, ctx.ids) && titleMatches(film.name, ctx.ids);
    // 1. The slug from the German title and the year: one request when it exists.
    const slugPath = `/film/${slugify(titles[0]!)}-${year}/`;
    const direct = await page(ctx, `${origin}${slugPath}`, true);
    if (direct && accept(parseFilm(direct))) return direct;
    // 2. The site search, by the next title when the first one found nothing.
    for (const title of titles.slice(0, 2)) {
      const url = `${origin}/se/?q=${encodeURIComponent(title)}`;
      const hit = pickHit(parseSearch(await page(ctx, url)), ctx.ids);
      if (!hit || hit.path === slugPath) continue;
      const html = await page(ctx, `${origin}${hit.path}`, true);
      if (html && accept(parseFilm(html))) return html;
    }
    return null;
  }

  return {
    id: 'kinode',
    // Title-search portal: a safety net for titles without a preferred trailer, never part of a warm run.
    fallback: true,
    fragile: true,
    label: 'kino.de',
    kind: 'direct',
    languages: ['de', 'en'],
    countries: ['DE'],
    timeoutMs: 12000,
    cacheKeyIds: (ids) => [ids.localTitles?.['de'], ids.title, ids.titles, ids.year, ids.originalLanguage],
    hasIds: (ids) => hasTitle(ids),
    supports: (lang, type) =>
      type === 'movie' && (matchLanguage('de', lang) !== null || matchLanguage('en', lang) !== null),
    async fetch(ctx) {
      if (ctx.type !== 'movie') return [];
      if (!hasTitle(ctx.ids) || !ctx.ids.year) {
        ctx.log({ level: 'info', providerId: 'kinode', message: 'no title or year to match on' });
        return [];
      }
      const html = await findFilm(ctx);
      if (!html) {
        ctx.log({ level: 'info', providerId: 'kinode', message: 'no exact title and year match' });
        return [];
      }
      const chosen: { video: KinoVideo; lang: TitleLanguage }[] = [];
      for (const video of parseVideos(html)) {
        if (!TRAILER_NAME.test(video.name)) continue;
        const lang = titleLanguage(video.name, ctx.ids.originalLanguage);
        if (!lang) {
          ctx.log({
            level: 'info',
            providerId: 'kinode',
            message: `"${video.name}": no language tag, skipped`,
          });
          continue;
        }
        if (!ctx.languages.some((w) => matchLanguage(w, lang.lang) !== null)) continue;
        chosen.push({ video, lang });
      }
      // German trailers first: they are what this source is for.
      chosen.sort((a, b) => Number(b.lang.lang === 'de') - Number(a.lang.lang === 'de'));

      let failed = 0;
      let probed = 0;
      const candidates: Candidate[] = [];
      for (const { video, lang } of chosen.slice(0, MAX_CANDIDATES)) {
        let height = Number(/\/(\d+)p\.mp4$/.exec(video.url)?.[1]) || undefined;
        if (probed < MAX_HEIGHT_PROBES) {
          probed += 1;
          try {
            const best = await bestHeight(ctx, video.videoId);
            if (best && (!height || best > height)) height = best;
          } catch (error) {
            failed += 1;
            ctx.log({
              level: 'warn',
              providerId: 'kinode',
              message: `playlist of ${video.videoId} failed: ${(error as Error).message}`,
            });
          }
        }
        candidates.push({
          id: candidateId('kinode', video.videoId),
          providerId: 'kinode',
          title: video.name,
          sourceLabel: 'kino.de',
          description: `kino.de · ${lang.lang}`,
          kind: TEASER_NAME.test(video.name) ? 'teaser' : 'trailer',
          url: height ? mp4Url(video.videoId, height) : video.url,
          container: 'mp4',
          height,
          durationSec: video.durationSec,
          thumbnail: video.thumbnail ?? undefined,
          audio: [{ lang: lang.lang, evidence: lang.evidence }],
          order: candidates.length,
        });
      }
      if (failed) ctx.partial(`kinode: ${failed} of ${probed} playlist requests failed`);
      return candidates;
    },
  };
}
