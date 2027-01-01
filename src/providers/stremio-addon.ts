/**
 * Generic Stremio trailer addon (meta or stream resource), e.g. Trailerio or trailers-ng. Compatible addons plug in
 * through the same provider interface; their direct URLs become candidates, `ytId` entries become discovery
 * candidates. Language evidence comes from the title (`label`), a URL language code (`url-code`) or, for HLS, the
 * master itself (`track`).
 */
import { createLimiter, type Limiter } from '../net/limiter.js';
import { httpsUrl } from '../net/http.js';
import { parseTag } from '../selection/language.js';
import { pickPerSeason } from '../selection/seasons.js';
import { trailerLanguage } from './mubi.js';
import { parseExpiry, stableUrlKey } from './expiry.js';
import { createFileHosts } from './file-hosts.js';
import { probeHlsMaster } from './hls-probe.js';
import type { AudioInfo, Candidate, LookupContext, TrailerProvider } from './types.js';
import { LANGUAGE_NAMES, namedLanguage } from './language-names.js';
import { candidateId } from './util.js';

const MAX_ENTRIES = 8;
/** A series: one entry per season (the series-level one included) and the rest of the usual entries. */
const MAX_SERIES_ENTRIES = 9;
/** One request to an addon. */
const ADDON_BUDGET_MS = 2800;
/** One addon's whole run, the waits in the rate-limit queues included (they say nothing about the addon). */
const ADDON_RUN_MS = 20_000;
const RESOURCE_TTL_MS = 6 * 3600_000;

/** `· DE`: the two-letter code after the separator that TrailerDock's own stream names (and other addons') use. */
const CODE_AFTER_DOT = new RegExp(`·\\s*(${Object.keys(LANGUAGE_NAMES).join('|').toUpperCase()})\\s*(?:·|$)`);

/** Cues beyond the name table that addons use for a language. */
const CUES: [RegExp, string][] = [
  [/\bvf\b/i, 'fr'],
  [/\bgermany\b|\bDE\s*(dub|dubbed)\b/i, 'de'],
];

/** The language a trailer title names: a language word (any language of the shared name table), `· XX` or a cue like VF. */
export function languageFromTitle(title: string | undefined): string | null {
  if (!title) return null;
  return (
    namedLanguage(title) ??
    CODE_AFTER_DOT.exec(title.trim())?.[1]?.toLowerCase() ??
    CUES.find(([pattern]) => pattern.test(title))?.[1] ??
    null
  );
}

/** Apple preview URLs carry `l=de-DE`; MUBI file names carry `_de_de_`. */
export function languageFromUrl(url: string): string | null {
  try {
    const u = new URL(url);
    const l = u.searchParams.get('l');
    if (l && parseTag(l)) return l;
    const mubi = trailerLanguage(u.pathname);
    if (mubi) return mubi;
  } catch {
    // not a URL
  }
  return null;
}

/**
 * What a language from the URL is worth: Apple's `l=de-DE` names the audio of the preview, but a MUBI file name's market code only
 * names the storefront (an F1 `fr_fr` file is English audio), so a language that came from it is `market-code` evidence.
 */
export function urlEvidence(url: string): 'url-code' | 'market-code' {
  try {
    const u = new URL(url);
    const l = u.searchParams.get('l');
    return !(l && parseTag(l)) && trailerLanguage(u.pathname) ? 'market-code' : 'url-code';
  } catch {
    return 'url-code';
  }
}

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtu.be',
  'www.youtube-nocookie.com',
  'youtube-nocookie.com',
]);
const DIRECT_EXT = /\.(mp4|m3u8|webm)$/i;
const YT_ID = /^[\w-]{6,20}$/;

/** YouTube id of a watch/embed/shorts/youtu.be URL, or null when the URL is not a YouTube URL. */
export function youtubeIdFromUrl(raw: string): { isYoutube: boolean; id: string | null } {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { isYoutube: false, id: null };
  }
  const host = url.hostname.toLowerCase();
  // googlevideo.com serves YouTube's own streams (short-lived signed URLs): never a direct source either.
  if (host === 'googlevideo.com' || host.endsWith('.googlevideo.com')) return { isYoutube: true, id: null };
  if (!YOUTUBE_HOSTS.has(host)) return { isYoutube: false, id: null };
  const parts = url.pathname.split('/').filter(Boolean);
  const candidate =
    url.hostname.toLowerCase() === 'youtu.be'
      ? parts[0]
      : (url.searchParams.get('v') ??
        (['embed', 'shorts', 'v', 'live'].includes(parts[0] ?? '') ? parts[1] : undefined));
  return { isYoutube: true, id: candidate && YT_ID.test(candidate) ? candidate : null };
}

interface RawEntry {
  title?: string;
  description?: string;
  url?: string;
  ytId?: string;
  thumbnail?: string;
}

/** Entries of a meta or stream answer: `trailerStreams`, `links[].trailers`, `trailers`, `streams`. */
export function parseAddonEntries(body: unknown): RawEntry[] {
  const out: RawEntry[] = [];
  const meta = (body as { meta?: Record<string, unknown> } | null)?.meta;
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  if (meta) {
    for (const s of Array.isArray(meta['trailerStreams'])
      ? (meta['trailerStreams'] as Record<string, unknown>[])
      : []) {
      out.push({
        title: str(s['title']) ?? str(s['name']),
        description: str(s['description']),
        url: str(s['url']),
        ytId: str(s['ytId']),
        thumbnail: str(s['thumbnail']),
      });
    }
    for (const l of Array.isArray(meta['links']) ? (meta['links'] as Record<string, unknown>[]) : []) {
      if (str(l['trailers']))
        out.push({ title: str(l['provider']) ?? str(l['title']) ?? str(l['name']), url: str(l['trailers']) });
    }
    for (const t of Array.isArray(meta['trailers']) ? (meta['trailers'] as Record<string, unknown>[]) : []) {
      const ytId = str(t['ytId']) ?? str(t['source']) ?? str(t['key']);
      if (ytId) out.push({ title: str(t['name']) ?? str(t['title']), ytId });
      else if (str(t['url'])) out.push({ title: str(t['name']) ?? str(t['title']), url: str(t['url']) });
    }
  }
  const streams = (body as { streams?: unknown } | null)?.streams;
  for (const s of Array.isArray(streams) ? (streams as Record<string, unknown>[]) : []) {
    out.push({
      title: str(s['title']) ?? str(s['name']),
      description: str(s['description']),
      url: str(s['url']),
      ytId: str(s['ytId']),
      thumbnail: str(s['thumbnail']),
    });
  }
  return out;
}

/** Base URL of an addon from the configured text: strips `manifest.json`, requires https. */
export function addonBase(raw: string): string | null {
  const url = httpsUrl(raw.trim().replace(/manifest\.json$/i, ''));
  return url ? url.replace(/\/*$/, '/') : null;
}

export function createStremioAddonProvider({
  limiter = createLimiter({ concurrency: 2, intervalMs: 150, maxWaitMs: 4000 }),
}: { limiter?: Limiter } = {}): TrailerProvider {
  // Which resource an addon serves rarely changes: remembered so a warm burst needs one request per title.
  const resources = new Map<string, { at: number; resource: 'meta' | 'stream' }>();
  const fileHost = createFileHosts(limiter);

  async function fromAddon(
    ctx: LookupContext,
    base: string,
    addonIndex: number,
    signal: AbortSignal,
  ): Promise<{ candidates: Candidate[]; failed: number }> {
    let failed = 0;
    const host = new URL(base).hostname;
    const request = { allowHosts: [host], signal, limiter, timeoutMs: ADDON_BUDGET_MS };
    let known = resources.get(base);
    if (!known || Date.now() - known.at > RESOURCE_TTL_MS) {
      const manifest = await ctx.http.getJson<{ resources?: unknown[] }>(`${base}manifest.json`, request);
      const hasStream = (manifest?.resources ?? []).some(
        (r) => (typeof r === 'string' ? r : (r as { name?: string })?.name) === 'stream',
      );
      known = { at: Date.now(), resource: hasStream ? 'stream' : 'meta' };
      resources.set(base, known);
    }
    const resource = known.resource;
    const body = await ctx.http.getJson(
      `${base}${resource}/${ctx.type}/${encodeURIComponent(ctx.imdbId)}.json`,
      request,
    );
    const all = parseAddonEntries(body);
    // The first entries of a series are not one per season: choose across the seasons before cutting the list.
    const entries =
      ctx.type === 'series'
        ? (({ primary, spare }) => [...primary, ...spare])(
            pickPerSeason(all, { title: (e) => e.title, limit: MAX_SERIES_ENTRIES }),
          ).slice(0, MAX_SERIES_ENTRIES)
        : all.slice(0, MAX_ENTRIES);
    ctx.log({
      level: 'info',
      providerId: 'stremio-addon',
      message: `${host}: ${resource} answer with ${entries.length} entries`,
    });

    const out: Candidate[] = [];
    for (const [index, entry] of entries.entries()) {
      const order = addonIndex * 100 + index;
      if (entry.ytId) {
        out.push({
          id: candidateId('stremio-addon', `yt:${entry.ytId}`),
          providerId: 'stremio-addon',
          title: entry.title,
          kind: 'trailer',
          ytId: entry.ytId,
          thumbnail: httpsUrl(entry.thumbnail) ?? undefined,
          audio: languageFromTitle(entry.title)
            ? [{ lang: languageFromTitle(entry.title)!, evidence: 'label' }]
            : [],
          order,
        });
        continue;
      }
      const url = httpsUrl(entry.url);
      if (!url) continue;
      const yt = youtubeIdFromUrl(url);
      if (yt.isYoutube) {
        // A YouTube link is never a direct source: it becomes a discovery candidate (or is dropped without an id).
        if (!yt.id) {
          ctx.log({
            level: 'info',
            providerId: 'stremio-addon',
            message: `${host}: YouTube URL without a video id dropped`,
          });
          continue;
        }
        out.push({
          id: candidateId('stremio-addon', `yt:${yt.id}`),
          providerId: 'stremio-addon',
          title: entry.title,
          kind: 'trailer',
          ytId: yt.id,
          thumbnail: httpsUrl(entry.thumbnail) ?? undefined,
          audio: languageFromTitle(entry.title)
            ? [{ lang: languageFromTitle(entry.title)!, evidence: 'label' }]
            : [],
          order,
        });
        continue;
      }
      // A link to the addon's own host is a request to the addon; any other host is paused on its own.
      const linkHost = new URL(url).hostname;
      const fileLimiter = linkHost === host ? limiter : fileHost(linkHost);
      if (!DIRECT_EXT.test(new URL(url).pathname)) {
        // No video extension: accept only when the server says it is video or HLS.
        const type = await ctx.http
          .get(url, { publicOnly: true, headersOnly: true, signal, limiter: fileLimiter, timeoutMs: 2000 })
          .then((r) => (r.status >= 200 && r.status < 300 ? (r.headers.get('content-type') ?? '') : ''))
          .catch((error: Error) => {
            if ((error as { kind?: string }).kind !== 'blocked') failed += 1;
            ctx.log({
              level: 'warn',
              providerId: 'stremio-addon',
              message: `${new URL(url).hostname}: content type check failed: ${error.message}`,
            });
            return null;
          });
        if (type === null) continue;
        if (!/^video\/|mpegurl/i.test(type)) {
          ctx.log({
            level: 'info',
            providerId: 'stremio-addon',
            message: `${new URL(url).hostname}: not a direct video (no .mp4/.m3u8/.webm, content-type "${type || 'unknown'}"), dropped`,
          });
          continue;
        }
      }
      const isHls = /\.m3u8$/i.test(new URL(url).pathname);
      const titleLang = languageFromTitle(entry.title);
      const urlLang = languageFromUrl(url);
      // An explicit language tag in the URL (Apple's `l=de-DE`) is firmer than a word in the title; a MUBI market code is not.
      const urlFirst = !!urlLang && urlEvidence(url) === 'url-code';
      const audio: AudioInfo[] =
        titleLang && !urlFirst
          ? [{ lang: titleLang, evidence: 'label' }]
          : urlLang
            ? [{ lang: urlLang, evidence: urlEvidence(url) }]
            : [];
      const candidate: Candidate = {
        id: candidateId('stremio-addon', stableUrlKey(url)),
        providerId: 'stremio-addon',
        sourceLabel: host,
        title: entry.title,
        description: entry.description,
        kind: 'trailer',
        url,
        container: isHls ? 'hls' : 'mp4',
        thumbnail: httpsUrl(entry.thumbnail) ?? undefined,
        audio,
        expiresAt: parseExpiry(url),
        order,
      };
      const heightFromTitle = /(\d{3,4})p/.exec(entry.title ?? '')?.[1];
      if (heightFromTitle) candidate.height = Number(heightFromTitle);
      if (isHls) {
        // Third-party URL: public hosts only, and only the master's own host family.
        const probe = await probeHlsMaster(
          ctx.http,
          url,
          ctx.languages,
          { publicOnly: true, signal, limiter: fileLimiter, timeoutMs: 2000 },
          undefined,
        ).catch((error: Error) => {
          // A blocked host is a deliberate refusal, not a transient failure.
          if ((error as { kind?: string }).kind !== 'blocked') failed += 1;
          ctx.log({
            level: 'warn',
            providerId: 'stremio-addon',
            message: `${new URL(url).hostname}: HLS probe failed: ${error.message}`,
          });
          return null;
        });
        if (!probe) continue;
        if (!probe.ok) {
          ctx.log({
            level: 'info',
            providerId: 'stremio-addon',
            message: `${new URL(url).hostname}: HLS rejected: ${probe.reason}`,
          });
          continue;
        }
        // Keep the title/URL evidence when the master lists no usable tracks.
        if (probe.probe.audio.length) candidate.audio = probe.probe.audio;
        candidate.hls = probe.probe.hls;
        candidate.height = probe.probe.height ?? candidate.height;
      }
      out.push(candidate);
    }
    return { candidates: out, failed };
  }

  return {
    id: 'stremio-addon',
    languages: 'all',
    label: 'Generic Stremio trailer addon',
    kind: 'direct',
    timeoutMs: 30_000,
    cacheKeyIds: () => [],
    supports: () => true,
    async fetch(ctx) {
      const bases = ctx.options.addonUrls.map(addonBase).filter((b): b is string => !!b);
      if (!bases.length) {
        ctx.log({ level: 'info', providerId: 'stremio-addon', message: 'no addon URLs configured' });
        return [];
      }
      // Every addon runs under its own time budget, so a slow one never costs the answers of the others.
      const results = await Promise.allSettled(
        bases.map(async (base, index) => {
          const started = Date.now();
          const host = new URL(base).hostname;
          const budget = AbortSignal.timeout(ADDON_RUN_MS);
          const signal = AbortSignal.any([ctx.signal, budget]);
          try {
            const run = await fromAddon(ctx, base, index, signal);
            const direct = run.candidates.filter((c) => c.url).length;
            ctx.addonRun?.({
              host,
              status: budget.aborted ? 'timeout' : run.failed ? 'failed' : 'ok',
              durationMs: Date.now() - started,
              direct,
              youtube: run.candidates.length - direct,
            });
            return run;
          } catch (error) {
            // A request that got no answer in its own time, or a run over its whole time.
            const slow = budget.aborted || (error as { kind?: string }).kind === 'timeout';
            ctx.addonRun?.({
              host,
              status: slow ? 'timeout' : 'failed',
              durationMs: Date.now() - started,
              direct: 0,
              youtube: 0,
            });
            throw slow
              ? new Error(`no answer within ${(budget.aborted ? ADDON_RUN_MS : ADDON_BUDGET_MS) / 1000} s`)
              : error;
          }
        }),
      );
      const candidates = results.flatMap((r) => (r.status === 'fulfilled' ? r.value.candidates : []));
      const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
      const failedRequests = results.reduce((n, r) => n + (r.status === 'fulfilled' ? r.value.failed : 0), 0);
      for (const [i, r] of results.entries()) {
        if (r.status === 'rejected') {
          ctx.log({
            level: 'warn',
            providerId: 'stremio-addon',
            message: `${new URL(bases[i]!).hostname}: ${(r.reason as Error).message}`,
          });
        }
      }
      // Nothing came back and something failed: that is a provider failure, not an empty answer.
      if (!candidates.length && (rejected.length === results.length || failedRequests > 0)) {
        throw (
          (rejected[0]?.reason as Error | undefined) ?? new Error(`${failedRequests} sub-request(s) failed`)
        );
      }
      if (rejected.length || failedRequests) {
        ctx.partial(`${rejected.length} addon(s) and ${failedRequests} sub-request(s) failed`);
      }
      return candidates;
    },
  };
}
