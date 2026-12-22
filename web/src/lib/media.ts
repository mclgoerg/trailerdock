const HOST = 'https://images.metahub.space';

export const backdropUrl = (imdbId: string) => `${HOST}/background/medium/${imdbId}/img`;
export const logoUrl = (imdbId: string) => `${HOST}/logo/medium/${imdbId}/img`;
export const posterUrl = (imdbId: string) => `${HOST}/poster/small/${imdbId}/img`;

/** Display names of the providers in the UI. */
const PROVIDER_NAMES: Record<string, string> = {
  'apple-tv': 'Apple TV',
  webedia: 'Webedia',
  mubi: 'MUBI',
  'stremio-addon': 'Addon',
  kinocheck: 'KinoCheck',
  tmdb: 'TMDB',
  plex: 'Plex / IVA',
  itunes: 'iTunes previews',
  comingsoon: 'ComingSoon.it',
  filmweb: 'Filmweb',
  ecartelera: 'eCartelera',
  moviejones: 'moviejones.de',
  kinode: 'kino.de',
  mediathek: 'MediathekViewWeb',
  ard: 'ARD Mediathek',
};
export const providerName = (id: string): string => PROVIDER_NAMES[id] ?? id;

/** Upstream limiter names (pauses) that are not provider ids. */
const UPSTREAM_NAMES: Record<string, string> = {
  apple: 'Apple TV',
  justwatch: 'JustWatch',
  addon: 'Generic addons',
  cinemeta: 'Cinemeta',
  idmap: 'Id map (GitHub)',
};
export const upstreamName = (id: string): string => UPSTREAM_NAMES[id] ?? providerName(id);

/** `de-DE` → `DE`. */
export const langBadge = (tag: string): string => tag.split('-')[0]!.toUpperCase();

export function isHls(url: string, container?: string): boolean {
  if (container) return container === 'hls';
  try {
    return /\.m3u8$/i.test(new URL(url, 'https://x.invalid').pathname);
  } catch {
    return false;
  }
}
