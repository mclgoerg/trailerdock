/**
 * ARD Mediathek: the page gateway has a title search, show pages with a top-level `trailer` (`EXTRA_TRAILER`) and an
 * item page with the media streams. Keyless, three requests per title: search -> `pages/{partner}/grouping/{id}` ->
 * `pages/{partner}/item/{id}?mcV6=true`.
 *
 * Matching is by exact normalized title and asset type (SINGLE for films, *SERIES for shows); the search has no
 * year, so nothing weaker than an exact title is accepted. Language comes from `audios[].languageCode` (a declared
 * field, so `label` evidence). Only unsigned MP4s on geo-open paths (`/int/`, `/none/`) are returned; the item's
 * `availableTo` is the real depublication date and sets `expiresAt` when it is less than 30 days away.
 */
import { createLimiter, type Limiter } from '../net/limiter.js';
import { httpsUrl } from '../net/http.js';
import { formatTag, matchLanguage, parseTag } from '../selection/language.js';
import { createCache, hasTitle, priorityOf, titleMatches } from './german.js';
import type { AudioInfo, Candidate, LookupContext, MediaType, TrailerProvider } from './types.js';
import { candidateId } from './util.js';

const CACHE_TTL_MS = 3 * 3600_000;
const SOON_SEC = 30 * 86400;
const MAX_DURATION_SEC = 300;
const ID = /^[A-Za-z0-9_-]+$/;
const PARTNER = /^[a-z0-9-]+$/;
const ORIGINAL_TAG = /\((?:[^)]*\b)?(OmU|OmeU|OV|Originalversion|Originalfassung)\b[^)]*\)/i;

interface Link {
  id?: string;
  partner?: string;
}

export interface ArdTeaser {
  id?: string;
  coreAssetType?: string;
  longTitle?: string;
  mediumTitle?: string;
  shortTitle?: string;
  links?: { target?: Link };
}

export interface ArdMedia {
  url?: string;
  mimeType?: string;
  audios?: { kind?: string; languageCode?: string }[];
  maxVResolutionPx?: number;
  videoCodec?: string;
}

interface ArdItem {
  widgets?: {
    type?: string;
    availableTo?: string;
    geoblocked?: boolean;
    mediaCollection?: {
      embedded?: {
        meta?: { title?: string; durationSeconds?: number; images?: { url?: string }[] };
        isGeoBlocked?: boolean;
        streams?: { kind?: string; media?: ArdMedia[] }[];
      };
    };
  }[];
}

/** The search hit that is the title: exact (normalized) title and the asset type that fits the media type. */
export function pickTeaser(
  teasers: ArdTeaser[] | undefined,
  ids: Parameters<typeof titleMatches>[1],
  type: MediaType,
): ArdTeaser | null {
  const fits = (asset?: string) => (type === 'movie' ? asset === 'SINGLE' : /SERIES/.test(asset ?? ''));
  return (
    (teasers ?? []).find(
      (t) =>
        !!t.id &&
        fits(t.coreAssetType) &&
        [t.longTitle, t.mediumTitle, t.shortTitle].some((title) => titleMatches(title, ids)),
    ) ?? null
  );
}

/** Language of the stream from its `audios`; null when it has none or only a description track. */
export function streamAudio(media: ArdMedia, title: string, originalLanguage?: string): AudioInfo | null {
  const audio = media.audios?.[0];
  const tag = parseTag(audio?.languageCode);
  if (!audio || !tag) return null;
  const lang = formatTag(tag);
  if (/description|audiodeskription/i.test(audio.kind ?? '')) {
    return { lang, evidence: 'label', isAudioDescription: true };
  }
  // Subtitled originals ("(OmU)") play the original audio, whatever the label field says.
  if (ORIGINAL_TAG.test(title) && originalLanguage) return { lang: originalLanguage, evidence: 'label' };
  return { lang, evidence: 'label' };
}

/** Geo-open path: ARD `/int/` and ZDF-stack `/none/`; `/de/`, `/dach/` and the rest are restricted. */
export function geoOpen(url: string): boolean {
  return /\/(int|none)\//.test(new URL(url).pathname);
}

export interface ArdOptions {
  base?: string;
  limiter?: Limiter;
}

export function createArdProvider({
  base = 'https://api.ardmediathek.de',
  limiter = createLimiter({ concurrency: 1, intervalMs: 1000, maxWaitMs: 4000 }),
}: ArdOptions = {}): TrailerProvider {
  const origin = base.replace(/\/+$/, '');
  const host = new URL(origin).hostname;
  const cache = createCache<Candidate[]>(CACHE_TTL_MS);

  const get = <T>(ctx: LookupContext, url: string, priority: boolean) =>
    ctx.http.getJson<T>(url, {
      allowHosts: [host],
      signal: ctx.signal,
      limiter: priority ? priorityOf(limiter) : limiter,
      timeoutMs: 3500,
    });

  async function lookup(ctx: LookupContext, title: string): Promise<Candidate[]> {
    const search = await get<{ teasers?: ArdTeaser[] }>(
      ctx,
      `${origin}/page-gateway/widgets/ard/search/grouping?searchString=${encodeURIComponent(title)}`,
      false,
    );
    const teaser = pickTeaser(search?.teasers, ctx.ids, ctx.type);
    const teaserId = teaser?.links?.target?.id ?? teaser?.id;
    if (!teaser || !teaserId || !ID.test(teaserId)) return [];
    const partner = PARTNER.test(teaser.links?.target?.partner ?? '')
      ? teaser.links!.target!.partner!
      : 'ard';
    const grouping = await get<{
      trailer?: { coreAssetType?: string; title?: string; links?: { target?: Link } };
    }>(ctx, `${origin}/page-gateway/pages/${partner}/grouping/${teaserId}`, true);
    const trailer = grouping?.trailer;
    const trailerId = trailer?.links?.target?.id;
    if (trailer?.coreAssetType !== 'EXTRA_TRAILER' || !trailerId || !ID.test(trailerId)) {
      ctx.log({ level: 'info', providerId: 'ard', message: `"${title}": the show has no trailer` });
      return [];
    }
    const trailerPartner = PARTNER.test(trailer.links?.target?.partner ?? '')
      ? trailer.links!.target!.partner!
      : partner;
    const item = await get<ArdItem>(
      ctx,
      `${origin}/page-gateway/pages/${trailerPartner}/item/${trailerId}?mcV6=true`,
      true,
    );
    const widget = item?.widgets?.find((w) => w.mediaCollection);
    const embedded = widget?.mediaCollection?.embedded;
    if (!widget || !embedded || widget.geoblocked || embedded.isGeoBlocked) return [];

    const nowSec = Math.floor(Date.now() / 1000);
    const availableTo = widget.availableTo ? Date.parse(widget.availableTo) / 1000 : NaN;
    if (Number.isFinite(availableTo) && availableTo <= nowSec) return [];
    const trailerTitle = embedded.meta?.title ?? trailer.title ?? title;
    const duration = embedded.meta?.durationSeconds;
    if (duration && duration > MAX_DURATION_SEC) return [];

    // The plain ("main") stream; speech-optimized variants carry the same audio and are not offered.
    const streams = (embedded.streams ?? []).filter((s) => !s.kind || s.kind === 'main');
    const mp4s = streams
      .flatMap((s) => s.media ?? [])
      .filter((m) => m.mimeType === 'video/mp4' && httpsUrl(m.url) && geoOpen(m.url!))
      .filter((m) => !/klaresprache/i.test(m.url!))
      .sort((a, b) => (b.maxVResolutionPx ?? 0) - (a.maxVResolutionPx ?? 0));
    const best = mp4s[0];
    if (!best) return [];
    const audio = streamAudio(best, trailerTitle, ctx.ids.originalLanguage);
    if (!audio) return [];
    return [
      {
        id: candidateId('ard', new URL(best.url!).pathname),
        providerId: 'ard',
        title: trailerTitle,
        sourceLabel: 'ARD Mediathek',
        description: `ARD Mediathek · ${audio.lang}`,
        kind: /teaser/i.test(trailerTitle) ? 'teaser' : 'trailer',
        url: best.url,
        container: 'mp4',
        height: best.maxVResolutionPx,
        durationSec: duration,
        thumbnail: httpsUrl(embedded.meta?.images?.[0]?.url) ?? undefined,
        audio: [audio],
        ...(Number.isFinite(availableTo) && availableTo - nowSec <= SOON_SEC
          ? { expiresAt: availableTo }
          : {}),
        order: 0,
      },
    ];
  }

  return {
    id: 'ard',
    // Title-search portal: a safety net for titles without a preferred trailer, never part of a warm run.
    fallback: true,
    fragile: true,
    label: 'ARD Mediathek',
    kind: 'direct',
    languages: ['de'],
    countries: ['DE'],
    timeoutMs: 12000,
    cacheKeyIds: (ids) => [ids.localTitles?.['de'], ids.title, ids.titles, ids.originalLanguage],
    hasIds: (ids) => hasTitle(ids),
    supports: (lang) => matchLanguage('de', lang) !== null,
    async fetch(ctx) {
      const titles = [ctx.ids.localTitles?.['de'], ctx.ids.title, ...ctx.ids.titles].filter(
        (t, i, all): t is string => !!t?.trim() && all.findIndex((o) => o?.trim() === t.trim()) === i,
      );
      if (!titles.length) {
        ctx.log({ level: 'info', providerId: 'ard', message: 'no title to search for' });
        return [];
      }
      // The German title only: the ARD catalogue is German, and every extra title costs three requests.
      const title = titles[0]!;
      const key = `${ctx.type}\n${title}`;
      const known = cache.get(key);
      if (known) return known.value;
      const found = await lookup(ctx, title);
      cache.set(key, found);
      return found;
    },
  };
}
