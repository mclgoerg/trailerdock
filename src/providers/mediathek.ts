/**
 * MediathekViewWeb: one keyless query over the public broadcasters' Mediatheks (ARD, ZDF, 3sat, SWR, ...). The
 * request is `POST /api/query` with a text/plain JSON body; the show title is ANDed with "Trailer" in the title.
 *
 * Matching is by title: the entry's topic (the show or film) equals a known title, or one segment of the entry title
 * does ("Trailer: Babylon Berlin Staffel 5" has the topic "Babylon Berlin"). The duration must be at most three
 * minutes. For films the publication year must lie near the release year; shows span years and skip that check.
 *
 * Language: the label decides. "(OmU)" and "(Originalversion)" (and `_originalversion_` in the file name) are the
 * original audio; "Audiodeskription" is a German audio-description track, flagged so selection drops it; a plain
 * trailer is German. The API has no geo field and no depublication date; geo-restricted paths (`/de/`, `/dach/`)
 * are ranked after open ones, and an end date is only used when an entry carries one.
 */
import { httpsUrl } from '../net/http.js';
import { createLimiter, type Limiter } from '../net/limiter.js';
import { matchLanguage } from '../selection/language.js';
import { createCache, hasTitle, knownTitles } from './german.js';
import type { AudioInfo, Candidate, ExternalIds, LookupContext, TrailerProvider } from './types.js';
import { candidateId, normalizeTitle } from './util.js';

const MAX_CANDIDATES = 6;
const MAX_DURATION_SEC = 180;
const PAGE_SIZE = 40;
const CACHE_TTL_MS = 3 * 3600_000;
const SOON_SEC = 30 * 86400;
const TRAILER_NAME = /trailer|teaser/i;
const TEASER_NAME = /teaser/i;
const ORIGINAL_TAG =
  /\((?:[^)]*\b)?(OmU|OmeU|OV|Originalversion|Originalfassung|Original mit Untertitel)\b[^)]*\)/i;
const AD_TAG = /audiodeskription|audiodescription|h[öo]rfilm|\(AD\)/i;

/** The fields of an MVW entry this provider reads. `end` fields are optional: the live API does not send them. */
export interface MvwEntry {
  channel?: string;
  topic?: string;
  title?: string;
  timestamp?: number;
  duration?: number;
  url_video?: string;
  url_video_low?: string;
  url_video_hd?: string;
  url_website?: string;
  end?: number;
  [key: string]: unknown;
}

export interface MvwAnswer {
  err?: unknown;
  result?: { results?: MvwEntry[]; queryInfo?: { filmlisteTimestamp?: number } };
}

export function buildQuery(title: string) {
  return {
    queries: [
      { fields: ['title', 'topic'], query: title },
      { fields: ['title'], query: 'Trailer' },
    ],
    sortBy: 'timestamp',
    sortOrder: 'desc',
    future: false,
    offset: 0,
    size: PAGE_SIZE,
  };
}

/** Title segments without bracketed tags: "Trailer: X Staffel 2 (OmU)" -> ["Trailer", "X Staffel 2"]. */
function segments(title: string): string[] {
  return title
    .replace(/\([^)]*\)/g, ' ')
    .split(/\s[-–—|]\s|[:|]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** A segment equals a known title, or starts with one followed by a season marker ("X Staffel 5"). */
function segmentIsTitle(segment: string, known: Set<string>): boolean {
  const key = normalizeTitle(segment);
  if (known.has(key)) return true;
  const season = /^(.*?)\s+(?:staffel|season|folge|episode|teil)\s*\d+\b.*$/.exec(key);
  return !!season && known.has(season[1]!);
}

export function entryMatches(entry: MvwEntry, ids: ExternalIds, type: 'movie' | 'series'): boolean {
  const known = new Set(knownTitles(ids).map(normalizeTitle));
  const topicOk = !!entry.topic && known.has(normalizeTitle(entry.topic));
  const titleOk = !!entry.title && segments(entry.title).some((s) => segmentIsTitle(s, known));
  // The topic of a magazine can equal a film title only by accident: a film needs a title hit or a topic hit plus year.
  if (!topicOk && !titleOk) return false;
  if (type === 'movie' && ids.year && entry.timestamp) {
    const published = new Date(entry.timestamp * 1000).getUTCFullYear();
    if (published < ids.year - 2 || published > ids.year + 2) return false;
  }
  return true;
}

/** Epoch seconds of a real depublication date: only when it lies in the next 30 days; null when absent or far off. */
export function endEpoch(entry: MvwEntry, nowSec: number): number | null | 'gone' {
  const raw = entry['end'] ?? entry['endTimestamp'] ?? entry['depublication'];
  const end = typeof raw === 'number' && Number.isFinite(raw) && raw > 1e9 ? raw : null;
  if (!end) return null;
  if (end <= nowSec) return 'gone';
  return end - nowSec <= SOON_SEC ? end : null;
}

export interface EntryLanguage {
  audio: AudioInfo;
  /** An audio-description or otherwise unusable version. */
  skip?: boolean;
}

/** Language of an entry from its title tags and file name. Null when the original language is needed but unknown. */
export function entryLanguage(title: string, url: string, originalLanguage?: string): EntryLanguage | null {
  const file = decodeURIComponent(new URL(url).pathname.split('/').pop() ?? '');
  if (AD_TAG.test(title) || /_audiodeskription_|_ad_/i.test(file)) {
    return { audio: { lang: 'de', evidence: 'label', isAudioDescription: true } };
  }
  const tagged = ORIGINAL_TAG.test(title);
  if (tagged || /_originalversion_/i.test(file)) {
    return originalLanguage
      ? { audio: { lang: originalLanguage, evidence: tagged ? 'label' : 'url-code' } }
      : null;
  }
  return { audio: { lang: 'de', evidence: 'label' } };
}

/** Geo class from the path: `/int/` and `/none/` are open, `/de/`, `/dach/` and `geo/` paths are restricted. */
export function geoOpen(url: string): boolean {
  const path = new URL(url).pathname;
  return !/\/(de|dach|at|ch)\/|\/geo\//i.test(path) || /\/(int|none)\//i.test(path);
}

function bestUrl(entry: MvwEntry): { url: string; height?: number } | null {
  for (const raw of [entry.url_video_hd, entry.url_video, entry.url_video_low]) {
    const url = httpsUrl(raw);
    if (!url || !/\.mp4$/i.test(new URL(url).pathname)) continue;
    const size = /(\d{3,4})x(\d{3,4})/.exec(new URL(url).pathname);
    return { url, height: size ? Number(size[2]) : undefined };
  }
  return null;
}

export interface MediathekOptions {
  base?: string;
  limiter?: Limiter;
}

export function createMediathekProvider({
  base = 'https://mediathekviewweb.de',
  limiter = createLimiter({ concurrency: 1, intervalMs: 1000, maxWaitMs: 4000 }),
}: MediathekOptions = {}): TrailerProvider {
  const origin = base.replace(/\/+$/, '');
  const answers = createCache<MvwEntry[]>(CACHE_TTL_MS);

  async function query(ctx: LookupContext, title: string): Promise<MvwEntry[]> {
    const known = answers.get(title);
    if (known) return known.value;
    const response = await ctx.http.get(`${origin}/api/query`, {
      method: 'POST',
      body: JSON.stringify(buildQuery(title)),
      headers: { 'Content-Type': 'text/plain', Accept: 'application/json' },
      allowHosts: [new URL(origin).hostname],
      signal: ctx.signal,
      limiter,
      timeoutMs: 3500,
      maxBytes: 2 * 1024 * 1024,
      retry429: false,
    });
    if (response.status < 200 || response.status >= 300)
      throw new Error(`MediathekViewWeb: HTTP ${response.status}`);
    let data: MvwAnswer;
    try {
      data = JSON.parse(response.text()) as MvwAnswer;
    } catch {
      throw new Error('MediathekViewWeb: answer is not JSON');
    }
    if (data.err) throw new Error('MediathekViewWeb: the API reported an error');
    const results = Array.isArray(data.result?.results) ? data.result.results : [];
    answers.set(title, results);
    return results;
  }

  return {
    id: 'mediathek',
    // Title-search portal: a safety net for titles without a preferred trailer, never part of a warm run.
    fallback: true,
    fragile: true,
    label: 'MediathekViewWeb (ARD/ZDF/arte)',
    kind: 'direct',
    languages: ['de'],
    countries: ['DE', 'AT', 'CH'],
    timeoutMs: 12000,
    cacheKeyIds: (ids) => [ids.localTitles?.['de'], ids.title, ids.titles, ids.year, ids.originalLanguage],
    hasIds: (ids) => hasTitle(ids),
    // German audio is the point; the original-version (OmU) trailers of German shows are German too.
    supports: (lang) => matchLanguage('de', lang) !== null,
    async fetch(ctx) {
      const titles = knownTitles(ctx.ids);
      if (!titles.length) {
        ctx.log({ level: 'info', providerId: 'mediathek', message: 'no title to search for' });
        return [];
      }
      const nowSec = Math.floor(Date.now() / 1000);
      let matched: MvwEntry[] = [];
      // One query; the second title is tried only when the first one found no matching entry.
      for (const title of titles.slice(0, 2)) {
        const entries = await query(ctx, title);
        matched = entries.filter(
          (e) =>
            !!e.title &&
            TRAILER_NAME.test(e.title) &&
            typeof e.duration === 'number' &&
            e.duration > 0 &&
            e.duration <= MAX_DURATION_SEC &&
            entryMatches(e, ctx.ids, ctx.type),
        );
        if (matched.length) break;
      }
      const out: { candidate: Candidate; open: boolean }[] = [];
      for (const entry of matched) {
        const media = bestUrl(entry);
        if (!media) continue;
        const end = endEpoch(entry, nowSec);
        if (end === 'gone') continue;
        const language = entryLanguage(entry.title!, media.url, ctx.ids.originalLanguage);
        if (!language) {
          ctx.log({
            level: 'info',
            providerId: 'mediathek',
            message: `"${entry.title}": original version but the original language is unknown, skipped`,
          });
          continue;
        }
        const channel = entry.channel ?? '';
        out.push({
          open: geoOpen(media.url),
          candidate: {
            id: candidateId('mediathek', new URL(media.url).pathname),
            providerId: 'mediathek',
            title: entry.title,
            sourceLabel: channel ? `Mediathek ${channel}` : 'Mediathek',
            description: `MediathekViewWeb · ${channel}${entry.topic ? ` · ${entry.topic}` : ''}`,
            kind: TEASER_NAME.test(entry.title!) ? 'teaser' : 'trailer',
            url: media.url,
            container: 'mp4',
            height: media.height,
            durationSec: entry.duration,
            audio: [language.audio],
            ...(end ? { expiresAt: end } : {}),
          },
        });
      }
      // Geo-open paths first, then the newest (the API answers newest first).
      return out
        .map((entry, index) => ({ ...entry, index }))
        .sort((a, b) => Number(b.open) - Number(a.open) || a.index - b.index)
        .slice(0, MAX_CANDIDATES)
        .map(({ candidate }, order) => ({ ...candidate, order }));
    },
  };
}
