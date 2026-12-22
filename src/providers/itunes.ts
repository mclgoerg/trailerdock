/**
 * iTunes Store movie previews. The keyless lookup API (`itunes.apple.com/lookup?id=…&country=…`) returns a
 * `previewUrl`: an unsigned SD MP4 (640 px) that carries the storefront's dub (measured: `deu` in DE, `fra` in FR).
 * Works by iTunes store id only (Wikidata P6398); iTunes search returns no movies. Movies only.
 */
import { httpsUrl } from '../net/http.js';
import { createLimiter, type Limiter } from '../net/limiter.js';
import { baseLanguage } from '../selection/language.js';
import { storefrontFor } from './apple-tv.js';
import { mp4AudioLanguage } from './mp4-probe.js';
import type { AudioInfo, Candidate, LookupContext, TrailerProvider } from './types.js';
import { candidateId } from './util.js';

const API_BASE = 'https://itunes.apple.com';
const PROBE_BYTES = 256 * 1024;
const PREVIEW_HOSTS = ['*.itunes.apple.com', '*.mzstatic.com'] as const;

interface LookupResult {
  trackId?: number | string;
  trackName?: string;
  kind?: string;
  previewUrl?: string;
}

/** ISO 639-2 (mdhd) → base language, for the few tags that matter here. */
const mdhdBase = (code: string) => baseLanguage(code);

/** Height from the file name (`….640x354.h264lc.U.p.m4v`), else the SD default. */
export function previewHeight(url: string): number {
  const height = Number(/\.(\d{3,4})x(\d{3,4})\./.exec(url)?.[2]);
  return height >= 144 && height <= 2160 ? height : 360;
}

export interface ItunesOptions {
  base?: string;
  limiter?: Limiter;
}

export function createItunesProvider({
  base = API_BASE,
  limiter = createLimiter({ concurrency: 2, intervalMs: 300, maxWaitMs: 4000 }),
}: ItunesOptions = {}): TrailerProvider {
  const apiHost = new URL(base).hostname;
  // mdhd language per preview file (files never change), so a refresh does not probe again.
  const probes = new Map<string, string | null>();

  async function probe(ctx: LookupContext, url: string): Promise<string | null> {
    const key = new URL(url).pathname;
    const known = probes.get(key);
    if (known !== undefined) return known;
    const head = await ctx.http
      .get(url, {
        range: `bytes=0-${PROBE_BYTES - 1}`,
        allowHosts: PREVIEW_HOSTS,
        signal: ctx.signal,
        limiter,
        retry429: false,
        timeoutMs: 3500,
        maxBytes: PROBE_BYTES + 1024,
      })
      .catch(() => null);
    const track = head && (head.status === 206 || head.status === 200) ? mp4AudioLanguage(head.body) : null;
    // A failed probe is not remembered; a real answer, with or without a tag, is.
    if (head) {
      if (probes.size >= 500) probes.delete(probes.keys().next().value as string);
      probes.set(key, track);
    }
    return track;
  }

  async function forStorefront(
    ctx: LookupContext,
    storefront: string,
    language: string,
    order: number,
  ): Promise<Candidate | null> {
    const id = ctx.ids.itunes!;
    const url = `${base}/lookup?id=${encodeURIComponent(id)}&country=${storefront}&entity=movie`;
    const answer = await ctx.http.getJson<{ results?: LookupResult[] }>(url, {
      allowHosts: [apiHost],
      signal: ctx.signal,
      limiter,
      retry429: false,
      timeoutMs: 4000,
    });
    const hit = answer?.results?.find((r) => String(r.trackId) === id) ?? answer?.results?.[0];
    const preview = httpsUrl(hit?.previewUrl);
    if (!hit || !preview || !PREVIEW_HOSTS.some((h) => new URL(preview).hostname.endsWith(h.slice(1)))) {
      ctx.log({ level: 'info', providerId: 'itunes', message: `${storefront}: no preview for id ${id}` });
      return null;
    }
    const wanted = baseLanguage(language);
    // Tagged with the storefront's country (`de-AT`, `es-MX`): the preview is that store's, so the dialect is known.
    const tagged = `${wanted}-${storefront.toUpperCase()}`;
    const track = await probe(ctx, preview);
    let audio: AudioInfo;
    if (track && mdhdBase(track) === wanted) {
      audio = { lang: tagged, evidence: 'track' };
      ctx.log({
        level: 'info',
        providerId: 'itunes',
        message: `${storefront}: mdhd ${track} confirms "${wanted}"`,
      });
    } else if (track) {
      ctx.log({
        level: 'info',
        providerId: 'itunes',
        message: `${storefront}: mdhd says ${track}, not "${wanted}": preview skipped`,
      });
      return null;
    } else {
      // No tag, or the header lies beyond the probe window (moov at the end of the file).
      audio = { lang: tagged, evidence: 'provider-default' };
      ctx.log({
        level: 'info',
        providerId: 'itunes',
        message: `${storefront}: no mdhd audio language; keeping storefront default "${wanted}"`,
      });
    }
    return {
      id: candidateId('itunes', new URL(preview).pathname),
      providerId: 'itunes',
      sourceLabel: 'iTunes',
      title: hit.trackName ? `${hit.trackName} · Trailer` : 'Trailer',
      description: `iTunes ${storefront.toUpperCase()} · ${audio.lang}`,
      kind: 'trailer',
      url: preview,
      container: 'mp4',
      height: previewHeight(preview),
      lowFi: true,
      audio: [audio],
      order,
    };
  }

  return {
    id: 'itunes',
    label: 'iTunes previews',
    kind: 'direct',
    languages: 'all',
    // Cheap SD safety net: only when the other providers found no preferred trailer.
    fallback: true,
    // 20 calls a minute is Apple's documented ceiling: interactive lookups only, never a warm run.
    fragile: true,
    timeoutMs: 12000,
    cacheKeyIds: (ids) => [ids.itunes],
    hasIds: (ids, type) => !!ids.itunes && type === 'movie',
    supports: (lang, type) => type === 'movie' && storefrontFor(lang) !== null,
    async fetch(ctx) {
      if (ctx.type !== 'movie') return [];
      if (!ctx.ids.itunes) {
        ctx.log({ level: 'info', providerId: 'itunes', message: 'no iTunes id' });
        return [];
      }
      // One lookup per wanted storefront; identical previews collapse by id.
      const storefronts = new Map<string, string>();
      for (const language of ctx.languages) {
        const storefront = storefrontFor(language);
        if (storefront && !storefronts.has(storefront)) storefronts.set(storefront, language);
      }
      const settled = await Promise.allSettled(
        [...storefronts].map(([storefront, language], index) =>
          forStorefront(ctx, storefront, language, index),
        ),
      );
      const failed = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (settled.length && failed.length === settled.length) throw failed[0]!.reason;
      if (failed.length) ctx.partial(`itunes: ${failed.length} of ${settled.length} lookups failed`);
      const unique = new Map<string, Candidate>();
      for (const result of settled) {
        if (result.status === 'fulfilled' && result.value && !unique.has(result.value.id))
          unique.set(result.value.id, result.value);
      }
      return [...unique.values()];
    },
  };
}
