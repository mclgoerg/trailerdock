import type { Http } from '../net/http.js';
import type { LimitFn } from '../net/limiter.js';
import type { MediaType } from '../providers/types.js';

export interface CinemetaInfo {
  title?: string;
  year?: number;
  poster?: string;
  /** `YYYY-MM-DD`, when Cinemeta knows the release date (it also gives upcoming titles). */
  released?: string;
  /** The first production country (Cinemeta lists them comma-separated, e.g. "Poland, France"). */
  country?: string;
}

const CINEMETA = 'https://v3-cinemeta.strem.io';

/** Title, year and poster for the UI and for title matching. Null when Cinemeta does not know the id. */
export async function lookupCinemeta(
  http: Http,
  imdbId: string,
  type: MediaType,
  signal?: AbortSignal,
  base: string = CINEMETA,
  limiter?: LimitFn,
): Promise<CinemetaInfo | null> {
  const data = await http.getJson<{
    meta?: {
      name?: string;
      year?: string;
      releaseInfo?: string;
      released?: string;
      poster?: string;
      country?: string;
    };
  }>(`${base}/meta/${type}/${encodeURIComponent(imdbId)}.json`, {
    // v3-cinemeta redirects some titles (307) to cinemeta-live: both hosts are Cinemeta's own.
    allowHosts: [new URL(base).hostname, 'cinemeta-live.strem.io'],
    timeoutMs: 4000,
    signal,
    limiter,
  });
  const meta = data?.meta;
  if (!meta) return null;
  const year = Number(/^(\d{4})/.exec(meta.year ?? meta.releaseInfo ?? meta.released ?? '')?.[1]);
  const poster =
    typeof meta.poster === 'string' && meta.poster.startsWith('https://') ? meta.poster : undefined;
  const released = /^\d{4}-\d{2}-\d{2}/.exec(meta.released ?? '')?.[0];
  const country =
    typeof meta.country === 'string' ? meta.country.split(',')[0]?.trim() || undefined : undefined;
  return {
    title: meta.name,
    year: Number.isFinite(year) && year > 0 ? year : undefined,
    poster,
    released,
    ...(country ? { country } : {}),
  };
}
