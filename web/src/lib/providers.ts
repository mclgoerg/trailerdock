import { relativeTime } from './format.js';

/** Per-source numbers of the last 7 days (`GET /api/provider-stats`). */
export interface ProviderStat {
  id: string;
  /** Media types the source delivers for the profile's language. */
  types: ('movie' | 'series')[];
  ok: number;
  empty: number;
  failed: number;
  avgMs: number | null;
  /** Answers where only this source had the preferred-language trailer; null while the first count is still running. */
  uniqueWins: number | null;
}

export interface ProviderStats {
  days: number;
  uniqueWins: { days: number; preferred: number } | null;
  providers: ProviderStat[];
}

/** "films only" / "series only" for a source that serves just one media type in the language; empty for both or none. */
export function typesNote(types: readonly string[]): string {
  if (types.length !== 1) return '';
  return types[0] === 'movie' ? 'films only' : 'series only';
}

/** "27% found": runs that returned a trailer out of all runs (failures count); a dash without runs. */
export function foundLabel(s: Pick<ProviderStat, 'ok' | 'empty' | 'failed'>): string {
  const ran = s.ok + s.empty + s.failed;
  return ran ? `${Math.round((s.ok / ran) * 100)}% found` : 'no runs';
}

/** "1.7 s"; a source slower than a minute reads "60+ s". */
export function speedLabel(ms: number | null): string {
  if (ms === null) return '–';
  const s = ms / 1000;
  return s >= 60 ? '60+ s' : `${s.toFixed(1)} s`;
}

/** Share of the preferred answers only this source had: "10.3%", "under 0.1%"; null when not counted yet. */
export function winShare(wins: number | null, preferred: number | undefined): number | null {
  if (wins === null || !preferred) return null;
  return wins / preferred;
}

export function winLabel(share: number | null): string {
  if (share === null) return '–';
  const v = share * 100;
  if (v === 0 || v < 0.1) return 'under 0.1%';
  return `${v < 10 ? v.toFixed(1) : Math.round(v)}%`;
}

/** "Last request 2 min ago" or the first-start text. */
export function lastRequestLabel(at: number | null, now: number = Date.now()): string {
  return at === null ? 'No request yet' : `Last request ${relativeTime(at, now)}`;
}

/**
 * Whether the Connect steps still matter: until AIOMetadata has asked once, and while the last request is older than
 * `staleHours` (it stopped asking).
 */
export function connectNeedsAttention(at: number | null, now: number = Date.now(), staleHours = 48): boolean {
  return at === null || now - at > staleHours * 3600_000;
}

/** The hint about Jellyfin's cap, only when a series answer can list more trailers than Jellyfin clients show. */
export function jellyfinHint(maxTrailersSeries: number): string | null {
  return maxTrailersSeries > 8
    ? `Series answers have up to ${maxTrailersSeries} trailers; Jellyfin clients show 8 unless AIOMetadata runs with JELLYFIN_MAX_TRAILERS=${maxTrailersSeries}.`
    : null;
}
