/**
 * Ported and extended from trailers-ng `src/providers/apple.js` and the storefront map of `src/config.js` (MIT,
 * Copyright (c) 2026 skoruppa; see THIRD_PARTY_NOTICES.md). Changes: TypeScript, region-aware storefronts,
 * track-level audio evidence, DRM check in the master and in a media playlist, trimmability probe.
 */
import { BROWSER_USER_AGENT, decodeHtml, httpsUrl } from '../net/http.js';
import { createLimiter, type Limiter } from '../net/limiter.js';
import { marketCountry } from './markets.js';
import { probeHlsMaster } from './hls-probe.js';
import type { Candidate, LookupContext, TrailerProvider } from './types.js';
import { candidateId } from './util.js';

const PREVIEW_HOSTS = ['play.itunes.apple.com', 'play-edge.itunes.apple.com'];
const MEDIA_HOSTS = ['*.apple.com'];
const MAX_STOREFRONTS = 3;

/** Storefront for a BCP-47 language: its country (`de-AT` → `at`, `es-419` → `mx`, `zh-Hant` → `tw`), else the language default. */
export function storefrontFor(language: string): string | null {
  return marketCountry(language, 'apple')?.toLowerCase() ?? null;
}

function metaContent(html: string, attribute: string, name: string): string | null {
  const pattern = new RegExp(
    `<meta\\b[^>]*\\b${attribute}=["']${name}["'][^>]*\\bcontent=["']([^"']+)["']`,
    'i',
  );
  const match = html.match(pattern);
  return match ? decodeHtml(match[1]!) : null;
}

export interface ApplePage {
  url: string;
  title: string | null;
  thumbnail: string | null;
}

export function parseApplePage(html: string | null): ApplePage | null {
  if (typeof html !== 'string') return null;
  const video = httpsUrl(
    metaContent(html, 'property', 'og:video:secure_url') ?? metaContent(html, 'property', 'og:video'),
  );
  if (!video) return null;
  const url = new URL(video);
  if (!PREVIEW_HOSTS.includes(url.hostname) || !url.pathname.endsWith('.m3u8')) return null;
  return {
    url: url.href,
    title: metaContent(html, 'name', 'apple:title'),
    thumbnail: httpsUrl(metaContent(html, 'property', 'og:image')),
  };
}

/** Identity of the media asset behind a preview URL: the same `a=`/`id=` pair is the same trailer in any storefront. */
export function assetKey(url: string): string {
  const u = new URL(url);
  return `${u.hostname}${u.pathname}|${u.searchParams.get('a') ?? ''}|${u.searchParams.get('id') ?? ''}`;
}

export interface AppleTvOptions {
  /** Base of tv.apple.com (test override). */
  base?: string;
  limiter?: Limiter;
  /** For the HLS playlists on Apple's CDN (default: `limiter`). */
  cdnLimiter?: Limiter;
}

export function createAppleTvProvider({
  base = 'https://tv.apple.com',
  limiter = createLimiter({ concurrency: 4, intervalMs: 100, maxWaitMs: 4000 }),
  cdnLimiter = limiter,
}: AppleTvOptions = {}): TrailerProvider {
  const pageHosts = [new URL(base).hostname];

  async function fetchPage(ctx: LookupContext, storefront: string): Promise<ApplePage | null> {
    const apple = ctx.ids.apple!;
    const html = await ctx.http.getText(`${base}/${storefront}/${apple.kind}/${apple.id}`, {
      headers: { 'User-Agent': BROWSER_USER_AGENT },
      allowHosts: pageHosts,
      signal: ctx.signal,
      limiter,
      timeoutMs: 4000,
    });
    const page = parseApplePage(html);
    if (!page) {
      ctx.log({
        level: 'info',
        providerId: 'apple-tv',
        message: `storefront ${storefront}: no trailer on page`,
      });
    }
    return page;
  }

  async function probePage(
    ctx: LookupContext,
    storefront: string,
    page: ApplePage,
    order: number,
  ): Promise<Candidate[]> {
    const apple = ctx.ids.apple!;
    const result = await probeHlsMaster(
      ctx.http,
      page.url,
      ctx.languages,
      { allowHosts: PREVIEW_HOSTS, signal: ctx.signal, limiter: cdnLimiter, timeoutMs: 4000 },
      MEDIA_HOSTS,
    );
    if (!result.ok) {
      ctx.log({
        level: 'info',
        providerId: 'apple-tv',
        message: `storefront ${storefront}: master rejected: ${result.reason}`,
      });
      return [];
    }
    const { probe } = result;
    ctx.log({ level: 'info', providerId: 'apple-tv', message: `storefront ${storefront}: ${probe.note}` });
    return [
      {
        id: candidateId('apple-tv', `${apple.id}|${assetKey(page.url)}`),
        providerId: 'apple-tv',
        sourceLabel: 'Apple TV',
        title: page.title ? `${page.title} · Trailer` : 'Trailer',
        kind: 'trailer',
        url: page.url,
        container: 'hls',
        height: probe.height,
        thumbnail: page.thumbnail ?? undefined,
        audio: probe.audio,
        hls: probe.hls,
        order,
      },
    ];
  }

  return {
    id: 'apple-tv',
    languages: 'all',
    label: 'Apple TV',
    kind: 'direct',
    // The host queues may hold a request for up to 20 s (`maxWaitMs`) when the indexer runs fast: the run must outlast it.
    timeoutMs: 30_000,
    cacheKeyIds: (ids) => [ids.apple?.id],
    hasIds: (ids) => !!ids.apple,
    supports: (lang) => storefrontFor(lang) !== null,
    async fetch(ctx) {
      if (!ctx.ids.apple) {
        ctx.log({
          level: 'info',
          providerId: 'apple-tv',
          message: 'no Apple id (the id map and JustWatch have none, no override set)',
        });
        return [];
      }
      const storefronts = [
        ...new Set(ctx.languages.map(storefrontFor).filter((s): s is string => !!s)),
      ].slice(0, MAX_STOREFRONTS);
      const warn = (sf: string, error: Error) => {
        // One bad storefront must not hide the others; a total failure is rethrown below.
        ctx.log({
          level: 'warn',
          providerId: 'apple-tv',
          message: `storefront ${sf} failed: ${error.message}`,
        });
        return error;
      };
      // Phase 1: pages in parallel. Phase 2: one probe per distinct asset, in storefront order, so the DE and US
      // storefront do not return the same master twice.
      const pages = await Promise.all(
        storefronts.map((sf) => fetchPage(ctx, sf).catch((e: Error) => warn(sf, e))),
      );
      const seen = new Set<string>();
      const jobs: Promise<Candidate[] | Error>[] = [];
      for (const [index, page] of pages.entries()) {
        if (!page || page instanceof Error) continue;
        const key = assetKey(page.url);
        if (seen.has(key)) {
          ctx.log({
            level: 'info',
            providerId: 'apple-tv',
            message: `storefront ${storefronts[index]}: same asset as an earlier storefront, skipped`,
          });
          continue;
        }
        seen.add(key);
        jobs.push(
          probePage(ctx, storefronts[index]!, page, index).catch((e: Error) => warn(storefronts[index]!, e)),
        );
      }
      const probed = await Promise.all(jobs);
      const errors = [...pages, ...probed].filter((p): p is Error => p instanceof Error);
      const candidates = probed.filter((p): p is Candidate[] => Array.isArray(p)).flat();
      // Every storefront failed: report the provider as failed instead of an empty answer.
      if (!candidates.length && errors.length >= storefronts.length) throw errors[0]!;
      // Some storefronts failed: what is left may lack the preferred language, so it must not get the stage TTL.
      if (errors.length) ctx.partial(`${errors.length} of ${storefronts.length} storefront requests failed`);
      return candidates;
    },
  };
}
