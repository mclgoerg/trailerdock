/**
 * ComingSoon.it (Italian). Maps through the site's own ids (Wikidata P7132 film / P11871 series), reads the
 * `/film/{slug}/{id}/video/` (series: `/serietv/...`) listing, then the `?vid=` pages. The listing's cards carry the
 * video titles ("... in Italiano" = Italian dub); a page's JSON-LD names the SD file (`video.comingsoon.it/MP4/{vid}.mp4`).
 * The HD file (`{vid}HD.mp4`) is not named anywhere, so it is used only after a one-byte range request proved it exists.
 */
import { BROWSER_USER_AGENT, decodeHtml, HttpError, httpsUrl } from '../net/http.js';
import { createLimiter, type Limiter } from '../net/limiter.js';
import { matchLanguage } from '../selection/language.js';
import { createMemo, priorityLane } from './memo.js';
import type { Candidate, LookupContext, MediaType, TrailerProvider } from './types.js';
import { candidateId } from './util.js';
import { versionLanguage, type WebediaSite } from './webedia.js';

const MAX_VIDEO_PAGES = 4;
const MAX_CANDIDATES = 6;
const WAVE = 2;
const ENOUGH_PER_LANGUAGE = 2;
const LISTING_TTL_MS = 30 * 60_000;
const VIDEO_TTL_MS = 6 * 3600_000;
const TRAILER_NAME = /trailer|teaser/i;
const TEASER_NAME = /teaser/i;
const MEDIA_HOST = /(^|\.)comingsoon\.it$/;

/** Label tags of the site: "in Italiano" is the dub; subtitled or original-language versions keep the film's audio. */
export const COMINGSOON_TAGS: Pick<WebediaSite, 'dub' | 'original' | 'unmarked' | 'lang'> = {
  lang: 'it',
  dub: /\bitalian[oa]\b/i,
  original: /\b(sottotitolat[oai]|sub[ -]?ita|VOST|VOSTIT|VO|lingua originale|versione originale)\b/i,
  // "Il Nuovo Trailer Ufficiale del Film" (no language word) is the studio's original-language trailer.
  unmarked: 'original',
};

export interface ComingsoonCard {
  vid: string;
  title: string;
}

/** Video cards of one title's listing page (cards of other titles are ignored through the id in the link). */
export function parseComingsoonCards(html: string | null, id: string): ComingsoonCard[] {
  if (typeof html !== 'string') return [];
  const seen = new Set<string>();
  const cards: ComingsoonCard[] = [];
  const pattern = new RegExp(
    `<a\\b[^>]*href=["']/(?:film|serietv)/[^/"']+/${id}/video/\\?vid=(\\d+)["'][^>]*title=["']([^"']*)["']`,
    'g',
  );
  for (const [, vid, title] of html.matchAll(pattern)) {
    if (!vid || seen.has(vid)) continue;
    seen.add(vid);
    cards.push({ vid, title: decodeHtml(title ?? '').trim() });
  }
  return cards;
}

export interface ComingsoonVideo {
  /** The SD file named by the page. */
  url: string;
  vid: string;
  description: string;
  thumbnail: string | null;
}

/** The `VideoObject` of a video page; only https files on comingsoon.it hosts count. */
export function parseComingsoonVideo(html: string | null): ComingsoonVideo | null {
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
    const vid = url ? /\/MP4\/(\d+)\.mp4$/.exec(new URL(url).pathname)?.[1] : undefined;
    if (!url || !vid || !MEDIA_HOST.test(new URL(url).hostname)) return null;
    const thumb = httpsUrl(data['thumbnailUrl']);
    return {
      url,
      vid,
      description: typeof data['description'] === 'string' ? decodeHtml(data['description']).trim() : '',
      thumbnail: thumb && MEDIA_HOST.test(new URL(thumb).hostname) ? thumb : null,
    };
  }
  return null;
}

export interface ComingsoonOptions {
  base?: string;
  limiter?: Limiter;
}

export function createComingsoonProvider({
  base = 'https://www.comingsoon.it',
  limiter = createLimiter({ concurrency: 2, intervalMs: 500, maxWaitMs: 4000 }),
}: ComingsoonOptions = {}): TrailerProvider {
  const origin = base.replace(/\/+$/, '');
  const lane = priorityLane(limiter);
  const baseHost = new URL(origin).hostname;
  const listings = createMemo<{ cards: ComingsoonCard[]; defaultVideo: ComingsoonVideo | null }>(
    LISTING_TTL_MS,
  );
  const videos = createMemo<ComingsoonVideo | null>(VIDEO_TTL_MS);
  const hdFiles = createMemo<boolean>(VIDEO_TTL_MS);

  const listPath = (id: string, type: MediaType) =>
    type === 'series' ? `/serietv/x/${id}/video/` : `/film/x/${id}/video/`;

  async function fetchTitle(ctx: LookupContext, id: string): Promise<Candidate[]> {
    const request = {
      headers: { 'User-Agent': BROWSER_USER_AGENT },
      allowHosts: [baseHost, 'video.comingsoon.it'],
      signal: ctx.signal,
      limiter,
      timeoutMs: 3500,
    };
    // The slug in the path is not checked by the site: a wrong one redirects to the canonical URL.
    const listingUrl = `${origin}${listPath(id, ctx.type)}`;
    let listing = listings.get(listingUrl);
    if (!listing) {
      const html = await ctx.http.getText(listingUrl, request);
      const cards = parseComingsoonCards(html, id);
      // The page's own JSON-LD names the file of the video it shows, so that video needs no page of its own.
      listing = { cards, defaultVideo: parseComingsoonVideo(html) };
      // An empty answer is cached too (the title has no videos), a failed fetch threw above.
      listings.set(listingUrl, listing);
    }
    const original = ctx.ids.originalLanguage;
    const wanted = ctx.languages;
    const picks = listing.cards
      .filter((card) => TRAILER_NAME.test(card.title))
      .map((card, index) => ({
        card,
        index,
        version: versionLanguage(COMINGSOON_TAGS, card.title, original),
      }))
      .filter(({ version }) => version && wanted.some((w) => matchLanguage(version.lang, w) !== null))
      .sort(
        (a, b) =>
          Number(TEASER_NAME.test(a.card.title)) - Number(TEASER_NAME.test(b.card.title)) ||
          a.index - b.index,
      )
      .slice(0, MAX_VIDEO_PAGES);
    ctx.log({
      level: 'info',
      providerId: 'comingsoon',
      message: `${listing.cards.length} videos for ${id}, ${picks.length} trailers in a wanted language`,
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
      const wave = picks.slice(at, at + WAVE);
      const results = await Promise.all(
        wave.map(async ({ card, version }) => {
          const pageUrl = `${origin}${listPath(id, ctx.type)}?vid=${card.vid}`;
          let video = listing.defaultVideo?.vid === card.vid ? listing.defaultVideo : videos.get(pageUrl);
          if (video === undefined) {
            fetched += 1;
            try {
              video = parseComingsoonVideo(await ctx.http.getText(pageUrl, { ...request, limiter: lane }));
              videos.set(pageUrl, video);
            } catch (error) {
              failed += 1;
              ctx.log({
                level: 'warn',
                providerId: 'comingsoon',
                message: `video ${card.vid} failed: ${(error as Error).message}`,
              });
              return null;
            }
          }
          if (!video) {
            ctx.log({
              level: 'info',
              providerId: 'comingsoon',
              message: `video ${card.vid}: no file named on the page`,
            });
            return null;
          }
          let url = video.url;
          let height = 360;
          // The card title says "- HD" when an HD file should exist; the file itself is checked, never guessed.
          if (/\bHD\b/.test(card.title)) {
            const hd = video.url.replace(/\.mp4$/, 'HD.mp4');
            let exists = hdFiles.get(hd);
            if (exists === undefined) {
              const head = await ctx.http
                .get(hd, {
                  range: 'bytes=0-0',
                  headersOnly: true,
                  allowHosts: ['video.comingsoon.it'],
                  signal: ctx.signal,
                  limiter: lane,
                  timeoutMs: 3500,
                })
                .catch((error: unknown) => {
                  // A challenge or pause must surface; any other failure only means "HD not confirmed".
                  if (error instanceof HttpError && error.kind === 'blocked') throw error;
                  return null;
                });
              exists = head ? head.status === 200 || head.status === 206 : undefined;
              if (exists !== undefined) hdFiles.set(hd, exists);
            }
            if (exists) {
              url = hd;
              height = 720;
            }
          }
          return { card, version: version!, video, url, height };
        }),
      );
      for (const item of results) {
        if (!item) continue;
        const { card, version, video, url, height } = item;
        found.push({
          id: candidateId('comingsoon', new URL(video.url).pathname),
          providerId: 'comingsoon',
          title: card.title,
          sourceLabel: 'ComingSoon.it',
          description: `comingsoon · ${version.lang}`,
          kind: TEASER_NAME.test(card.title) ? 'teaser' : 'trailer',
          url,
          container: 'mp4',
          // Nominal, not measured: the HD file is treated as 720p and the SD file as 360p, like Webedia's names.
          height,
          thumbnail: video.thumbnail ?? undefined,
          audio: [{ lang: version.lang, evidence: version.evidence }],
          order: found.length,
        });
      }
    }
    if (failed && failed === fetched) throw new Error(`comingsoon: all ${failed} video page fetches failed`);
    if (failed) ctx.partial(`comingsoon: ${failed} of ${fetched} video pages failed`);
    return found.slice(0, MAX_CANDIDATES);
  }

  return {
    id: 'comingsoon',
    label: 'ComingSoon.it',
    kind: 'direct',
    languages: ['it'],
    countries: ['IT'],
    timeoutMs: 12000,
    fragile: true,
    fallback: true,
    cacheKeyIds: (ids) => [ids.comingsoon, ids.comingsoonSeries, ids.originalLanguage],
    hasIds: (ids, type) => !!(type === 'series' ? ids.comingsoonSeries : ids.comingsoon),
    supports: (lang) => matchLanguage('it', lang) !== null,
    async fetch(ctx) {
      const id = ctx.type === 'series' ? ctx.ids.comingsoonSeries : ctx.ids.comingsoon;
      if (!id) {
        ctx.log({
          level: 'info',
          providerId: 'comingsoon',
          message: `no ComingSoon ${ctx.type === 'series' ? 'series ' : ''}id`,
        });
        return [];
      }
      if (!/^\d+$/.test(id)) {
        ctx.log({ level: 'warn', providerId: 'comingsoon', message: `unusable ComingSoon id "${id}"` });
        return [];
      }
      if (!ctx.languages.some((l) => matchLanguage('it', l) !== null)) return [];
      return fetchTitle(ctx, id);
    },
  };
}
