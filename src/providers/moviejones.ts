/**
 * moviejones.de: German film portal with own-server MP4 trailers. Search page -> film page (`/filme/{id}/{slug}.html`)
 * -> trailer pages; the `VideoObject` JSON-LD carries the MP4 and `inLanguage`. Films only.
 *
 * Language evidence: German trailers carry `(dt.)` in the title, `_dt` in the file name and `inLanguage: de`. The
 * file name counts as `url-code`. Trailers without the tag are the original version (`inLanguage` says which).
 * The files have the moov box at the end and no probe-able header, so nothing is probed.
 */
import { BROWSER_USER_AGENT, decodeHtml, httpsUrl } from '../net/http.js';
import { createLimiter, type Limiter } from '../net/limiter.js';
import { baseLanguage, matchLanguage } from '../selection/language.js';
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
import { candidateId, normalizeTitle } from './util.js';

const MAX_CANDIDATES = 6;
/** Trailer pages fetched besides the film page (which already shows one trailer). */
const MAX_TRAILER_PAGES = 3;
const PAGE_TTL_MS = 6 * 3600_000;
const TEASER_NAME = /teaser/i;
const DUB = /\(dt\.?\)/i;

export interface SearchHit {
  id: string;
  slug: string;
  title: string;
  year?: number;
  /** `Film` or `Serie`. */
  kind: string;
  /** Original title shown under the German one. */
  altTitle?: string;
}

const strip = (html: string) => decodeHtml(html.replace(/<[^>]+>/g, '')).trim();

/** Reads the hits of the search page: the best-hit card and the "Filme" list. Series and people are ignored. */
export function parseSearch(html: string | null): SearchHit[] {
  if (typeof html !== 'string') return [];
  const hits: SearchHit[] = [];
  for (const [, block] of html.matchAll(/<article class="karte such-bester">([\s\S]*?)<\/article>/g)) {
    const href = /<h2><a href="\/filme\/(\d+)\/([^"]+)\.html"[^>]*>([\s\S]*?)<\/a>/.exec(block!);
    if (!href) continue;
    const meta = /<span class="marke">([^<]*)<\/span><span>(\d{4})<\/span>/.exec(block!);
    hits.push({
      id: href[1]!,
      slug: href[2]!,
      title: strip(href[3]!),
      kind: meta?.[1]?.trim() ?? 'Film',
      year: meta ? Number(meta[2]) : undefined,
    });
  }
  for (const [, id, slug, block] of html.matchAll(
    /<a class="such-werk" href="\/filme\/(\d+)\/([^"]+)\.html"[^>]*>([\s\S]*?)<\/a>/g,
  )) {
    const title = /<b>([\s\S]*?)<\/b>/.exec(block!)?.[1];
    const [kind, year, alt] = (/<small>([\s\S]*?)<\/small>/.exec(block!)?.[1] ?? '')
      .split('·')
      .map((part) => strip(part));
    if (!title) continue;
    hits.push({
      id: id!,
      slug: slug!,
      title: strip(title),
      kind: kind || 'Film',
      year: /^\d{4}$/.test(year ?? '') ? Number(year) : undefined,
      altTitle: alt || undefined,
    });
  }
  return hits;
}

/** The hit whose title (or original title) equals a known title and whose year is within one of the known year. */
export function pickHit(hits: SearchHit[], ids: ExternalIds): SearchHit | null {
  return (
    hits.find(
      (hit) =>
        hit.kind === 'Film' &&
        yearMatches(hit.year, ids) &&
        (titleMatches(hit.title, ids) || titleMatches(hit.altTitle, ids)),
    ) ?? null
  );
}

export interface TrailerCard {
  path: string;
  title: string;
}

/** Trailer cards of a film page, in page order. */
export function parseTrailerCards(html: string | null): TrailerCard[] {
  if (typeof html !== 'string') return [];
  const cards: TrailerCard[] = [];
  for (const [, path, title] of html.matchAll(
    /<h3 class="trailer-karte-titel"><a href="(\/filme\/\d+\/trailer\/[^"#]+\.html)[^"]*"[^>]*>([\s\S]*?)<\/a>/g,
  )) {
    cards.push({ path: decodeHtml(path!), title: strip(title!) });
  }
  return cards;
}

export interface MoviejonesVideo {
  url: string;
  name: string;
  lang?: string;
  thumbnail: string | null;
  durationSec?: number;
}

function findVideoObject(node: unknown): Record<string, unknown> | null {
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findVideoObject(item);
      if (found) return found;
    }
    return null;
  }
  if (!node || typeof node !== 'object') return null;
  const record = node as Record<string, unknown>;
  if (record['@type'] === 'VideoObject') return record;
  for (const value of Object.values(record)) {
    const found = findVideoObject(value);
    if (found) return found;
  }
  return null;
}

/** The `VideoObject` of a film or trailer page (nested in the `Movie` node), restricted to the site's own MP4s. */
export function parseVideo(html: string | null, host = 'www.moviejones.de'): MoviejonesVideo | null {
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
    const item = findVideoObject(data);
    if (!item) continue;
    const url = httpsUrl(item['contentUrl']);
    if (!url || new URL(url).hostname !== host || !new URL(url).pathname.endsWith('.mp4')) return null;
    const thumb = item['thumbnailUrl'];
    return {
      url,
      name: typeof item['name'] === 'string' ? decodeHtml(item['name']).trim() : '',
      lang: typeof item['inLanguage'] === 'string' ? item['inLanguage'] : undefined,
      thumbnail: httpsUrl(Array.isArray(thumb) ? thumb[0] : thumb),
      durationSec: isoSeconds(item['duration']),
    };
  }
  return null;
}

export interface TrailerLanguage {
  lang: string;
  evidence: 'url-code' | 'label';
}

/**
 * Language of a trailer. German: `(dt.)` in the name, `_dt` in the file name or `inLanguage: de`; the file name is
 * `url-code`, the rest `label`. Other languages come from `inLanguage` only (`label`); a trailer without any tag
 * is the original version, and its language is the original language of the film when known.
 */
export function trailerLanguage(
  video: Pick<MoviejonesVideo, 'url' | 'name' | 'lang'>,
  originalLanguage?: string,
): TrailerLanguage | null {
  const file = new URL(video.url).pathname.split('/').pop() ?? '';
  if (/_dt\.mp4$/i.test(file)) return { lang: 'de', evidence: 'url-code' };
  if (DUB.test(video.name) || baseLanguage(video.lang) === 'de') return { lang: 'de', evidence: 'label' };
  if (video.lang && /^[a-z]{2}(-[A-Za-z]{2})?$/.test(video.lang))
    return { lang: video.lang, evidence: 'label' };
  return originalLanguage ? { lang: originalLanguage, evidence: 'label' } : null;
}

export interface MoviejonesOptions {
  base?: string;
  limiter?: Limiter;
}

export function createMoviejonesProvider({
  base = 'https://www.moviejones.de',
  limiter = createLimiter({ concurrency: 1, intervalMs: 1000, maxWaitMs: 4000 }),
}: MoviejonesOptions = {}): TrailerProvider {
  const origin = base.replace(/\/+$/, '');
  const host = new URL(origin).hostname;
  const pages = createCache<string | null>(PAGE_TTL_MS);
  const searches = createCache<SearchHit[]>(PAGE_TTL_MS);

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
    if (html && CHALLENGE.test(html.slice(0, 4000))) throw new Error('moviejones.de: bot challenge page');
    pages.set(url, html);
    return html;
  }

  return {
    id: 'moviejones',
    // Title-search portal: a safety net for titles without a preferred trailer, never part of a warm run.
    fallback: true,
    fragile: true,
    label: 'moviejones.de',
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
      const titles = knownTitles(ctx.ids);
      if (!titles.length || !ctx.ids.year) {
        ctx.log({ level: 'info', providerId: 'moviejones', message: 'no title or year to match on' });
        return [];
      }
      let hit: SearchHit | null = null;
      // The German title first, then (at most once more) the next distinct one.
      for (const title of titles.slice(0, 2)) {
        const url = `${origin}/suche/?q=${encodeURIComponent(title)}`;
        let hits = searches.get(url)?.value;
        if (!hits) {
          hits = parseSearch(await page(ctx, url));
          searches.set(url, hits);
        }
        hit = pickHit(hits, ctx.ids);
        if (hit) break;
      }
      if (!hit) {
        ctx.log({ level: 'info', providerId: 'moviejones', message: 'no exact title and year match' });
        return [];
      }
      const filmPath = `/filme/${hit.id}/${hit.slug}.html`;
      const filmHtml = await page(ctx, `${origin}${filmPath}`, true);
      if (!filmHtml) return [];

      const videos: { video: MoviejonesVideo; lang: TrailerLanguage }[] = [];
      const add = (video: MoviejonesVideo | null) => {
        if (!video || videos.some((v) => v.video.url === video.url)) return;
        const lang = trailerLanguage(video, ctx.ids.originalLanguage);
        if (lang) videos.push({ video, lang });
      };
      add(parseVideo(filmHtml, host));

      // The other trailers are on their own pages: fetch those in a wanted language (by the tag in the title).
      const cards = parseTrailerCards(filmHtml).filter((card) => {
        const german = DUB.test(card.title);
        const lang = german ? 'de' : ctx.ids.originalLanguage;
        return !!lang && ctx.languages.some((w) => matchLanguage(w, lang) !== null);
      });
      let failed = 0;
      let fetched = 0;
      for (const card of cards) {
        if (fetched >= MAX_TRAILER_PAGES) break;
        // The film page's own trailer is already known by its title.
        if (videos.some((v) => normalizeTitle(v.video.name) === normalizeTitle(card.title))) continue;
        fetched += 1;
        try {
          add(parseVideo(await page(ctx, `${origin}${card.path}`, true), host));
        } catch (error) {
          failed += 1;
          ctx.log({
            level: 'warn',
            providerId: 'moviejones',
            message: `trailer page failed: ${(error as Error).message}`,
          });
        }
      }
      if (failed && failed === fetched && !videos.length)
        throw new Error('moviejones.de: all trailer pages failed');
      if (failed) ctx.partial(`moviejones: ${failed} of ${fetched} trailer pages failed`);

      const candidates: Candidate[] = videos.map(({ video, lang }, index) => ({
        id: candidateId('moviejones', new URL(video.url).pathname),
        providerId: 'moviejones',
        title: video.name || undefined,
        sourceLabel: 'moviejones.de',
        description: `moviejones.de · ${lang.lang}`,
        kind: TEASER_NAME.test(video.name) ? 'teaser' : 'trailer',
        url: video.url,
        container: 'mp4',
        durationSec: video.durationSec,
        thumbnail: video.thumbnail ?? undefined,
        audio: [{ lang: lang.lang, evidence: lang.evidence }],
        order: index,
      }));
      return candidates.slice(0, MAX_CANDIDATES);
    },
  };
}
