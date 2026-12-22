/**
 * Ported and extended from trailers-ng `src/providers/filmweb.js` (MIT, Copyright (c) 2026 skoruppa; see
 * THIRD_PARTY_NOTICES.md). Changes: TypeScript, request limiter and Cloudflare handling through `Http`, exact
 * title + year matching through the search API (the search hit's matched title must equal a known title), label
 * evidence per language ("polski dubbing" = dub, "napisy" = original audio), codec detection from the file name.
 *
 * Filmweb serves one file per video: VP9 WebM or HEVC MP4. Neither plays everywhere, so each candidate says which
 * (see `filmwebCodec`); `container` is `webm` for VP9.
 */
import { BROWSER_USER_AGENT, decodeHtml, httpsUrl } from '../net/http.js';
import { createLimiter, type Limiter } from '../net/limiter.js';
import { matchLanguage } from '../selection/language.js';
import { createMemo, priorityLane } from './memo.js';
import type { Candidate, LookupContext, MediaType, TrailerProvider } from './types.js';
import { candidateId, normalizeTitle } from './util.js';
import { versionLanguage, type WebediaSite } from './webedia.js';

const MAX_VIDEOS = 6;
const MAX_SEARCH_TITLES = 3;
const MAX_SEARCH_HITS = 5;
const WAVE = 3;
const LISTING_TTL_MS = 30 * 60_000;
const VIDEO_TTL_MS = 6 * 3600_000;
const MATCH_TTL_MS = 6 * 3600_000;
const IMAGE_ORIGIN = 'https://fwcdn.pl/webv';
const MEDIA_HOST = 'fwcdn.pl';

/**
 * Label tags: only a dub ("dubbing", "dubbingiem") or a voice-over ("lektor") is Polish audio; "napisy" (subtitles) plays the
 * original audio. "polski" alone does not count: Filmweb names the Polish-subtitled version "(polski)" too, and its files are
 * English audio there (measured 2026-12-22: Dune nr 2 and 3, Wednesday S1 nr 2, Game of Thrones S8 teaser nr 17). Such a
 * title is unmarked, so it is the original language with `provider-default` evidence.
 */
export const FILMWEB_TAGS: Pick<WebediaSite, 'dub' | 'original' | 'unmarked' | 'lang'> = {
  lang: 'pl',
  dub: /\b(dubbing\w*|lektor\w*)\b/i,
  original: /\b(napisy|napisami|napis[oó]w|oryginaln\w*|VO)\b/i,
  // Without a tag the trailer is the original-language one (a Polish production: Polish), subtitled on the site.
  unmarked: 'original',
};

/**
 * Real Polish dubs often carry no marker in the list title ("Zwiastun nr 1 (polski)" for Inside Out 2) but say so in the media
 * file name (`W_glowie_sie_nie_miesci_2___zwiastun__1__dubbing_.vp9.1080p.webm`); the page has no other field for it. `_PL` is
 * no signal (the Dune files `..._PL.h265.mp4` are English audio). Measured by audio 2026-12-22.
 */
const FILE_DUB = /[._-](?:dubbing\w*|lektor\w*)(?=[._-]|$)/i;

/** The media file name has a positive Polish dub marker. */
export function filmwebDubbedFile(url: string): boolean {
  return FILE_DUB.test(new URL(url).pathname.split('/').pop() ?? '');
}

/** A list title that offers the "Polish version" ("nr 1 polski", "sezon 2, polski"), which may be a dub or a subtitled one. */
const POLISH_VERSION = /\bpolsk\w*/i;

/** Videos named after another language (for instance "Teaser nr 1 francuski") are foreign cuts; not used. */
const FOREIGN_VERSION =
  /\b(francuski|niemiecki|angielski|hiszpa[nń]ski|w[lł]oski|japo[nń]ski|korea[nń]ski|rosyjski|chi[nń]ski|czeski|szwedzki|du[nń]ski|norweski|ukrai[nń]ski|portugalski|turecki|w[eę]gierski|holenderski|fi[nń]ski)\b/i;

/** The part of a video name that describes the version (the slug starts with the film title, which must not count). */
export function versionLabel(name: string): string {
  const at = name.search(/\b(zwiastun|teaser|trailer)\b/i);
  return at > 0 ? name.slice(at) : name;
}

export interface FilmwebListed {
  id: number;
  kind: 'trailer' | 'teaser';
  /** From the link slug, e.g. `Oppenheimer Zwiastun nr 1`; null when the list came from the JSON API. */
  name: string | null;
  thumbnail?: string;
}

export function parseFilmwebVideoList(html: string | null): FilmwebListed[] {
  if (typeof html !== 'string') return [];
  const seen = new Set<number>();
  const videos: FilmwebListed[] = [];
  for (const [, category, slug, id] of html.matchAll(
    /href=["']\/video\/(Zwiastun|Teaser)\/([^"'#]+)-(\d+)["']/g,
  )) {
    const number = Number(id);
    if (!slug || seen.has(number)) continue;
    seen.add(number);
    let name: string;
    try {
      name = decodeURIComponent(slug.replace(/\+/g, ' '));
    } catch {
      name = slug;
    }
    if (FOREIGN_VERSION.test(versionLabel(name))) continue;
    videos.push({ id: number, kind: category === 'Teaser' ? 'teaser' : 'trailer', name });
  }
  return videos;
}

function apiThumbnail(path: unknown): string | undefined {
  return typeof path === 'string' && /^\/[\w/.$-]+\.jpg$/.test(path)
    ? `${IMAGE_ORIGIN}${path.replace('$', '6')}`
    : undefined;
}

/** Fallback list from `/api/v1/film/{id}/videos` (names such as "nr 2" carry no language tag). */
export function parseFilmwebVideoApi(data: unknown): FilmwebListed[] {
  if (!Array.isArray(data)) return [];
  return (data as { id?: unknown; type?: unknown; name?: unknown; thumbnail?: unknown }[])
    .filter((v) => v?.type === 'trailer' && Number.isSafeInteger(v.id))
    .map((v) => ({
      id: v.id as number,
      kind: 'trailer' as const,
      name: typeof v.name === 'string' ? v.name : null,
      thumbnail: apiThumbnail(v.thumbnail),
    }));
}

export interface FilmwebVideo {
  url: string;
  name: string | null;
  thumbnail: string | null;
  height: number | null;
}

export function parseFilmwebVideoPage(html: string | null): FilmwebVideo | null {
  if (typeof html !== 'string') return null;
  const content = /itemprop=["']contentUrl["'][^>]*\bcontent=["']([^"']+)["']/i.exec(html)?.[1];
  const url = httpsUrl(content ? decodeHtml(content) : null);
  if (!url || new URL(url).hostname !== MEDIA_HOST || !/\.(mp4|webm)$/i.test(new URL(url).pathname))
    return null;
  const name = /data-video-name=["']([^"']+)["']/i.exec(html)?.[1];
  const thumbnail = /itemprop=["']thumbnailUrl["'][^>]*\bcontent=["']([^"']+)["']/i.exec(html)?.[1];
  const height = Number(/\.(\d{3,4})p\.(?:mp4|webm)$/i.exec(new URL(url).pathname)?.[1]);
  const thumb = httpsUrl(thumbnail ? decodeHtml(thumbnail) : null);
  return {
    url,
    name: name ? decodeHtml(name).trim() : null,
    thumbnail: thumb && new URL(thumb).hostname === MEDIA_HOST ? thumb : null,
    height: height || null,
  };
}

export type FilmwebCodec = 'vp9' | 'hevc' | 'avc' | 'av1';

/**
 * Codec of a Filmweb file. The file name usually says it (`....vp9.1080p.webm`); without a token the research
 * measured WebM = VP9 and MP4 = HEVC.
 */
export function filmwebCodec(url: string): FilmwebCodec {
  const path = new URL(url).pathname.toLowerCase();
  const token = /[._-](vp9|av1|hevc|h265|x265|h264|x264|avc)[._-]/.exec(path)?.[1];
  if (token === 'vp9' || token === 'av1') return token;
  if (token === 'hevc' || token === 'h265' || token === 'x265') return 'hevc';
  if (token) return 'avc';
  return path.endsWith('.webm') ? 'vp9' : 'hevc';
}

interface SearchHit {
  id?: unknown;
  type?: unknown;
  matchedTitle?: unknown;
}

const plainTitle = (value: string) => normalizeTitle(value.replace(/ł/g, 'l').replace(/Ł/g, 'L'));

/** Distinct known titles by normalized form, Polish title first. */
function filmwebTitles(ids: LookupContext['ids']): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const title of [ids.localTitles?.['pl'], ids.title, ...ids.titles]) {
    const key = title ? plainTitle(title) : '';
    if (!title || !key || seen.has(key)) continue;
    seen.add(key);
    out.push(title);
  }
  return out;
}

export interface FilmwebOptions {
  base?: string;
  limiter?: Limiter;
}

export function createFilmwebProvider({
  base = 'https://www.filmweb.pl',
  limiter = createLimiter({ concurrency: 2, intervalMs: 500, maxWaitMs: 4000 }),
}: FilmwebOptions = {}): TrailerProvider {
  const origin = base.replace(/\/+$/, '');
  const lane = priorityLane(limiter);
  const host = new URL(origin).hostname;
  const matches = createMemo<string | null>(MATCH_TTL_MS);
  const listings = createMemo<FilmwebListed[]>(LISTING_TTL_MS);
  const pages = createMemo<FilmwebVideo | null>(VIDEO_TTL_MS);

  const requestFor = (ctx: LookupContext, priority = false) => ({
    headers: { 'User-Agent': BROWSER_USER_AGENT, 'x-locale': 'pl_PL' },
    allowHosts: [host],
    signal: ctx.signal,
    limiter: priority ? lane : limiter,
    timeoutMs: 3500,
  });

  /** Exact title + year match through the search API; never takes the first hit. */
  async function findId(ctx: LookupContext): Promise<string | null> {
    const titles = filmwebTitles(ctx.ids);
    const year = ctx.ids.year;
    if (!titles.length || !Number.isInteger(year)) {
      ctx.log({ level: 'info', providerId: 'filmweb', message: 'no id and no title + year to search with' });
      return null;
    }
    const kind = ctx.type === 'series' ? 'serial' : 'film';
    const key = `${kind}|${year}|${titles.map(plainTitle).join('|')}`;
    const known = matches.get(key);
    if (known !== undefined) return known;
    const wanted = new Set(titles.map(plainTitle));
    const checked = new Set<number>();
    for (const title of titles.slice(0, MAX_SEARCH_TITLES)) {
      const search = await ctx.http.getJson<{ searchHits?: SearchHit[] }>(
        `${origin}/api/v1/live/search?query=${encodeURIComponent(title)}`,
        requestFor(ctx),
      );
      const hits = (search?.searchHits ?? [])
        .filter(
          (hit) =>
            hit?.type === kind &&
            Number.isSafeInteger(hit.id) &&
            !checked.has(hit.id as number) &&
            typeof hit.matchedTitle === 'string' &&
            wanted.has(plainTitle(hit.matchedTitle)),
        )
        .slice(0, MAX_SEARCH_HITS);
      const accepted: { id: number; diff: number }[] = [];
      for (const hit of hits) {
        const id = hit.id as number;
        checked.add(id);
        const info = await ctx.http.getJson<{ year?: unknown }>(
          `${origin}/api/v1/film/${id}/info`,
          requestFor(ctx, true),
        );
        const infoYear = info?.year;
        if (typeof infoYear === 'number' && Number.isInteger(infoYear) && Math.abs(infoYear - year!) <= 1)
          accepted.push({ id, diff: Math.abs(infoYear - year!) });
      }
      accepted.sort((a, b) => a.diff - b.diff);
      // Two equally good matches (same year distance) are ambiguous: refuse rather than guess.
      if (accepted.length && (accepted.length === 1 || accepted[0]!.diff < accepted[1]!.diff)) {
        matches.set(key, String(accepted[0]!.id));
        return String(accepted[0]!.id);
      }
      if (accepted.length) {
        ctx.log({ level: 'warn', providerId: 'filmweb', message: `ambiguous search match for "${title}"` });
        break;
      }
    }
    matches.set(key, null);
    return null;
  }

  async function listVideos(ctx: LookupContext, id: string): Promise<FilmwebListed[]> {
    const url = `${origin}/film/x-0-${id}/video`;
    const known = listings.get(url);
    if (known) return known;
    const fromPage = parseFilmwebVideoList(await ctx.http.getText(url, requestFor(ctx)));
    const list = fromPage.length
      ? fromPage
      : parseFilmwebVideoApi(await ctx.http.getJson(`${origin}/api/v1/film/${id}/videos`, requestFor(ctx)));
    listings.set(url, list);
    return list;
  }

  async function fetchVideos(ctx: LookupContext, id: string): Promise<Candidate[]> {
    const original = ctx.ids.originalLanguage;
    const wanted = ctx.languages;
    const wantsPolish = wanted.some((w) => matchLanguage('pl', w) !== null);
    const listed = await listVideos(ctx, id);
    const picks = listed
      .map((video, index) => ({
        video,
        index,
        // A list from the JSON API has no names: the page's own name decides later.
        version:
          video.name === null ? undefined : versionLanguage(FILMWEB_TAGS, versionLabel(video.name), original),
      }))
      .filter(
        ({ video, version }) =>
          version === undefined ||
          (version && wanted.some((w) => matchLanguage(version.lang, w) !== null)) ||
          // The original language is not Polish and the title only says "(polski)": the page's file name tells a dub from a
          // subtitled version.
          (wantsPolish && version?.evidence === 'provider-default' && POLISH_VERSION.test(video.name ?? '')),
      )
      .sort(
        (a, b) => Number(a.video.kind === 'teaser') - Number(b.video.kind === 'teaser') || a.index - b.index,
      )
      .slice(0, MAX_VIDEOS);
    ctx.log({
      level: 'info',
      providerId: 'filmweb',
      message: `${listed.length} videos for ${id}, ${picks.length} in a wanted language`,
    });

    const found: Candidate[] = [];
    let failed = 0;
    for (let at = 0; at < picks.length; at += WAVE) {
      const results = await Promise.all(
        picks.slice(at, at + WAVE).map(async ({ video }) => {
          const url = `${origin}/video/trailer/x-${video.id}`;
          const cached = pages.get(url);
          if (cached !== undefined) return cached;
          try {
            const page = parseFilmwebVideoPage(await ctx.http.getText(url, requestFor(ctx, true)));
            pages.set(url, page);
            return page;
          } catch (error) {
            // A blocked answer (Cloudflare strike, long Retry-After) stops the whole provider run.
            if ((error as { kind?: string }).kind === 'blocked') throw error;
            failed += 1;
            ctx.log({
              level: 'warn',
              providerId: 'filmweb',
              message: `video ${video.id} failed: ${(error as Error).message}`,
            });
            return null;
          }
        }),
      );
      for (const [i, page] of results.entries()) {
        const { video } = picks[at + i]!;
        if (!page) continue;
        const name = [video.name, page.name]
          .filter((n): n is string => !!n)
          .map(versionLabel)
          .join(' ');
        if (FOREIGN_VERSION.test(name)) continue;
        let version = versionLanguage(FILMWEB_TAGS, name, original);
        // Unmarked and not Polish by origin: a dub only with a positive signal in the file name, never from "polski" alone.
        if (
          (!version || (version.evidence === 'provider-default' && version.lang !== 'pl')) &&
          filmwebDubbedFile(page.url)
        ) {
          ctx.log({
            level: 'info',
            providerId: 'filmweb',
            message: `video ${video.id}: "${new URL(page.url).pathname.split('/').pop()}" is a Polish dub (file name)`,
          });
          version = { lang: 'pl', evidence: 'url-code' };
        }
        if (!version || !wanted.some((w) => matchLanguage(version.lang, w) !== null)) continue;
        const codec = filmwebCodec(page.url);
        found.push({
          id: candidateId('filmweb', new URL(page.url).pathname),
          providerId: 'filmweb',
          title: page.name ?? video.name ?? 'Zwiastun',
          sourceLabel: 'Filmweb',
          description: `filmweb · ${version.lang} · ${codec.toUpperCase()}`,
          kind: video.kind,
          url: page.url,
          container: new URL(page.url).pathname.endsWith('.webm') ? 'webm' : 'mp4',
          height: page.height ?? undefined,
          ...(codec === 'vp9' || codec === 'hevc' ? { codec } : {}),
          thumbnail: page.thumbnail ?? video.thumbnail,
          audio: [{ lang: version.lang, evidence: version.evidence }],
          order: found.length,
        });
      }
    }
    if (failed && failed === picks.length)
      throw new Error(`filmweb: all ${failed} video page fetches failed`);
    if (failed) ctx.partial(`filmweb: ${failed} of ${picks.length} video pages failed`);
    return found.slice(0, MAX_VIDEOS);
  }

  return {
    id: 'filmweb',
    // Title-search portal: a safety net for titles without a preferred trailer, never part of a warm run.
    fallback: true,
    fragile: true,
    label: 'Filmweb',
    kind: 'direct',
    languages: ['pl'],
    countries: ['PL'],
    timeoutMs: 12000,
    cacheKeyIds: (ids) => [
      ids.filmweb,
      ids.title,
      ids.titles,
      ids.year,
      ids.originalLanguage,
      ids.localTitles?.['pl'],
    ],
    // "(polski)" alone is no dub (2026-12-22), a `dubbing`/`lektor` file name is: older stored answers count as missing.
    cacheVersion: () => 'tags3',
    // Without the id map's Filmweb id the provider searches by title and year, so it can start when those are known.
    hasIds: (ids) => !!ids.filmweb || !!(ids.year && (ids.title || ids.titles.length)),
    supports: (lang, type: MediaType) =>
      (type === 'movie' || type === 'series') && matchLanguage('pl', lang) !== null,
    async fetch(ctx) {
      if (!ctx.languages.some((l) => matchLanguage('pl', l) !== null)) return [];
      let id = ctx.ids.filmweb;
      if (id && !/^\d+$/.test(id)) id = undefined;
      id ??= (await findId(ctx)) ?? undefined;
      if (!id) {
        ctx.log({ level: 'info', providerId: 'filmweb', message: 'no Filmweb id' });
        return [];
      }
      return fetchVideos(ctx, id);
    },
  };
}
