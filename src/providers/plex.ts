/**
 * Plex / IVA (Internet Video Archive) trailers. Plex's metadata service maps an IMDb id to a Plex item and lists its
 * "extras" (trailers, featurettes), most of them licensed IVA files. Keyless: an anonymous Plex token is enough.
 * The extras are localized by the `X-Plex-Language` header, and a request in language X returns only X, so there is
 * one `/extras` request per wanted base language. Undocumented internal API: see research/sources-2.md §1.1.
 */
import { randomUUID } from 'node:crypto';
import { HttpError, httpsUrl, type Http, type RequestOptions } from '../net/http.js';
import { createLimiter, type Limiter } from '../net/limiter.js';
import { baseLanguage } from '../selection/language.js';
import { stableUrlKey } from './expiry.js';
import { namedLanguage } from './language-names.js';
import type { AudioInfo, Candidate, LookupContext, TrailerProvider } from './types.js';
import { candidateId } from './util.js';

const TOKEN_URL = 'https://plex.tv/api/v2/users/anonymous';
const META_BASE = 'https://metadata.provider.plex.tv';
const ALLOW_HOSTS = ['metadata.provider.plex.tv', 'plex.tv', 'video.internetvideoarchive.net'] as const;
const TOKEN_TTL_MS = 7 * 86400 * 1000;
const MATCH_HIT_TTL_MS = 7 * 86400 * 1000;
const MATCH_MISS_TTL_MS = 6 * 3600 * 1000;
const MATCH_CACHE_MAX = 2000;
/**
 * The IVA url never expires (`e=253370764800`, year 9999) and answers with a 302 to a CloudFront url signed for
 * about 1 h. We deliberately do not resolve that redirect: candidates are marked `viaPlay`, so they are served through
 * `/play` and the player follows the redirect right when it starts (the signature is always fresh). The stable IVA url
 * stays valid, so the answer is cached for the normal stage lifetime (it used to be capped at 45 minutes by a stand-in
 * expiry, which made every title run again, three requests each, whenever it was asked after that).
 */
/**
 * Plex's metadata service is an undocumented internal API: when it stops answering as expected (a status that is neither a
 * result nor a plain "not found", a body that is not Plex's container) the provider switches itself off instead of
 * hammering it. Five unexpected answers in a row open the breaker for 1 h; every further trip without a good answer in
 * between doubles the time, up to 24 h; a trip is final at the first unexpected answer after the break (half-open). A 429
 * pauses the host for 10 min, doubling up to 2 h. The pause lives in the host's limiter, so the indexer skips the provider
 * meanwhile (titles are degraded, not failed) and the serving thread leaves Plex alone too.
 */
const BREAKER_THRESHOLD = 5;
const BREAKER_BASE_MS = 3600_000;
const BREAKER_MAX_MS = 24 * 3600_000;

/**
 * Base languages IVA localizes (checked 2026-12-22 on Inside Out 2): a request in any other language, such as pt, pl, ja, tr, ko,
 * ru, sv or zh, answers with the same English extras, so Plex is not asked for them at all.
 */
export const PLEX_LANGUAGES: readonly string[] = ['de', 'fr', 'es', 'it', 'nl', 'en'];

/** Subtitled versions name the subtitle language, not the audio. */
const SUBTITLED =
  /(?<![\p{L}\p{N}])(subtitled|subbed|vostfr|vose|ov\s*mu|untertitel\w*|sub(?:s|titles)?)(?![\p{L}\p{N}])/iu;

/** Base language a Plex request can carry; null when IVA does not localize it. */
export function plexLanguage(language: string): string | null {
  const base = baseLanguage(language);
  return PLEX_LANGUAGES.includes(base) ? base : null;
}

/** Language named in an IVA title (`F1 (German Trailer 2)`, `French Trailer 1`, `Trailer (Deutsch)`), or null. */
export function titleLanguage(title: string): string | null {
  return SUBTITLED.test(title) ? null : namedLanguage(title);
}

interface PlexStream {
  streamType?: number;
  languageCode?: string;
}
interface PlexMedia {
  url?: string;
  bitrate?: number;
  height?: number;
  videoResolution?: string;
  Part?: { Stream?: PlexStream[] }[];
}
export interface PlexExtra {
  title?: string;
  subtype?: string;
  extraType?: number;
  duration?: number;
  thumb?: string;
  ratingKey?: string;
  Media?: PlexMedia[];
}
interface Container<T> {
  MediaContainer?: { Metadata?: T[] };
}

function mediaHeight(media: PlexMedia): number | undefined {
  const nominal = Number(media.videoResolution);
  if (Number.isFinite(nominal) && nominal > 0) return nominal;
  return media.height && media.height > 0 ? media.height : undefined;
}

/**
 * The playable IVA file of an extra. All renditions of one extra share a single url whose `videokbrate` picks the
 * rendition; the Media entry with that bitrate tells the height. Null when no url on an allowed host exists.
 */
function playable(extra: PlexExtra): { url: string; height?: number; language?: string } | null {
  const medias = (extra.Media ?? []).filter((m) => {
    const url = httpsUrl(m.url);
    return url && new URL(url).hostname === 'video.internetvideoarchive.net';
  });
  if (!medias.length) return null;
  const url = httpsUrl(medias[0]!.url)!;
  const rate = Number(new URL(url).searchParams.get('videokbrate'));
  const media = medias.find((m) => rate > 0 && m.bitrate === rate) ?? medias[0]!;
  const language = media.Part?.[0]?.Stream?.find((s) => s.streamType === 2 && s.languageCode)?.languageCode;
  return {
    url,
    height: mediaHeight(media),
    language: language ? baseLanguage(language) || undefined : undefined,
  };
}

/** Trailers and teasers only: featurettes, clips, interviews and the like are dropped. */
export function isTrailer(extra: PlexExtra): boolean {
  const title = extra.title ?? '';
  if (/featurette|behind the scenes|interview|making of|deleted scene|clip\b/i.test(title)) return false;
  return extra.extraType === 1 || extra.subtype === 'trailer';
}

/** Candidate for one extra of a request in `requested`, or null when it is not a playable trailer. */
function plexCandidate(extra: PlexExtra, requested: string, order: number): Candidate | null {
  if (!isTrailer(extra)) return null;
  const file = playable(extra);
  if (!file) return null;
  const title = extra.title?.trim() || 'Trailer';
  const labelled = titleLanguage(title);
  // Label first; else the stream's own language tag; else what the request asked for (a request in X returns only X).
  const audio: AudioInfo = labelled
    ? { lang: labelled, evidence: 'label' }
    : file.language
      ? { lang: file.language, evidence: 'provider-default' }
      : { lang: requested, evidence: 'provider-default' };
  return {
    id: candidateId('plex', stableUrlKey(file.url)),
    providerId: 'plex',
    sourceLabel: 'Plex',
    title,
    description: `Plex / IVA · ${audio.lang}`,
    kind: /teaser/i.test(title) ? 'teaser' : 'trailer',
    url: file.url,
    container: 'mp4',
    height: file.height,
    durationSec: extra.duration ? Math.round(extra.duration / 1000) : undefined,
    thumbnail: httpsUrl(extra.thumb) ?? undefined,
    audio: [audio],
    viaPlay: true,
    order,
  };
}

export interface PlexOptions {
  /** Base URL of the metadata service. */
  base?: string;
  tokenUrl?: string;
  /** Stable per-process client identifier (default: one random UUID per provider instance). */
  clientId?: string;
  limiter?: Limiter;
  now?: () => number;
}

export function createPlexProvider({
  base = META_BASE,
  tokenUrl = TOKEN_URL,
  clientId = randomUUID(),
  limiter = createLimiter({ concurrency: 2, intervalMs: 300, maxWaitMs: 4000 }),
  now = Date.now,
}: PlexOptions = {}): TrailerProvider {
  const allow = [...new Set([...ALLOW_HOSTS, new URL(base).hostname, new URL(tokenUrl).hostname])];
  let token: { value: string; at: number } | null = null;
  let tokenRequest: Promise<string> | null = null;
  const matches = new Map<string, { key: string | null; at: number }>();
  /** Matches in flight: concurrent fetches of one title (other language sets, other profiles) share one request. */
  const matching = new Map<string, Promise<string | null>>();
  const breaker = { bad: 0, trips: 0 };

  /** An answer that is not what the API gives; the fifth in a row (the first after a break) opens the breaker. */
  function unexpected(ctx: LookupContext, what: string): void {
    breaker.bad += 1;
    if (breaker.bad < (breaker.trips > 0 ? 1 : BREAKER_THRESHOLD)) return;
    const ms = Math.min(BREAKER_MAX_MS, BREAKER_BASE_MS * 2 ** breaker.trips);
    breaker.trips += 1;
    breaker.bad = 0;
    limiter.pause(ms);
    ctx.log({
      level: 'warn',
      providerId: 'plex',
      message: `plex: unexpected answers (${what}); the provider is off for ${Math.round(ms / 60_000)} min`,
    });
  }
  const healthy = (): void => {
    breaker.bad = 0;
    breaker.trips = 0;
  };

  const baseHeaders = (): Record<string, string> => ({
    Accept: 'application/json',
    'X-Plex-Client-Identifier': clientId,
    'X-Plex-Product': 'Plex Web',
    'X-Plex-Version': '4.145.1',
    'X-Plex-Platform': 'Chrome',
  });

  function getToken(http: Http, signal: AbortSignal, force: boolean): Promise<string> {
    if (!force && token && now() - token.at < TOKEN_TTL_MS) return Promise.resolve(token.value);
    tokenRequest ??= (async () => {
      try {
        // The endpoint answers 404 to a body-less POST, so send an empty JSON object.
        const options: RequestOptions = {
          method: 'POST',
          body: '{}',
          headers: { ...baseHeaders(), 'Content-Type': 'application/json' },
          allowHosts: allow,
          signal,
          limiter,
          retry429: false,
          timeoutMs: 4000,
        };
        const answer = await http.getJson<{ authToken?: string }>(tokenUrl, options);
        if (!answer?.authToken) throw new HttpError('plex: no anonymous token', 'invalid');
        token = { value: answer.authToken, at: now() };
        return token.value;
      } finally {
        tokenRequest = null;
      }
    })();
    return tokenRequest;
  }

  /** GET with the anonymous token; one token refresh and one retry on 401. */
  async function api<T>(ctx: LookupContext, url: string, language?: string): Promise<T | null> {
    for (let attempt = 0; ; attempt++) {
      const value = await getToken(ctx.http, ctx.signal, attempt > 0);
      try {
        const answer = await ctx.http.getJson<T>(url, {
          headers: {
            ...baseHeaders(),
            'X-Plex-Token': value,
            ...(language ? { 'X-Plex-Language': language } : {}),
          },
          allowHosts: allow,
          signal: ctx.signal,
          limiter,
          retry429: false,
          timeoutMs: 4500,
        });
        // Plex answers `{ MediaContainer: ... }`; a 404 (null) is a plain "no such item".
        if (answer !== null && (typeof answer !== 'object' || !('MediaContainer' in answer)))
          unexpected(ctx, 'no MediaContainer in the answer');
        else healthy();
        return answer;
      } catch (error) {
        if (attempt === 0 && error instanceof HttpError && error.status === 401) {
          token = null;
          continue;
        }
        if (error instanceof HttpError && error.status === 429 && error.kind === 'status') {
          const pause = limiter.strike(10 * 60_000, 2 * 3600_000);
          ctx.log({
            level: 'warn',
            providerId: 'plex',
            message: `plex: rate limited (HTTP 429); the host is paused for ${Math.round(pause / 60_000)} min`,
          });
        } else if (error instanceof HttpError && (error.kind === 'status' || error.kind === 'invalid')) {
          unexpected(ctx, error.message);
        }
        throw error;
      }
    }
  }

  function ratingKey(ctx: LookupContext): Promise<string | null> {
    const cacheKey = `${ctx.type}:${ctx.imdbId}`;
    const hit = matches.get(cacheKey);
    if (hit && now() - hit.at < (hit.key ? MATCH_HIT_TTL_MS : MATCH_MISS_TTL_MS))
      return Promise.resolve(hit.key);
    const pending = matching.get(cacheKey);
    if (pending) return pending;
    const type = ctx.type === 'series' ? 2 : 1;
    const url = `${base}/library/metadata/matches?type=${type}&guid=${encodeURIComponent(`imdb://${ctx.imdbId}`)}`;
    const lookup = (async () => {
      const answer = await api<Container<{ ratingKey?: string }>>(ctx, url);
      const key = answer?.MediaContainer?.Metadata?.[0]?.ratingKey ?? null;
      if (matches.size >= MATCH_CACHE_MAX) matches.delete(matches.keys().next().value as string);
      matches.set(cacheKey, { key, at: now() });
      return key;
    })().finally(() => matching.delete(cacheKey));
    matching.set(cacheKey, lookup);
    return lookup;
  }

  /** One `/extras` request in one base language. */
  async function extrasIn(ctx: LookupContext, key: string, code: string, language: string) {
    const answer = await api<Container<PlexExtra>>(
      ctx,
      `${base}/library/metadata/${encodeURIComponent(key)}/extras`,
      code,
    );
    return { code, language, extras: answer?.MediaContainer?.Metadata ?? [] };
  }

  return {
    id: 'plex',
    label: 'Plex / IVA',
    kind: 'direct',
    languages: PLEX_LANGUAGES,
    // Outlasts the host queue (`maxWaitMs` 20 s) when the indexer works on many titles at once.
    timeoutMs: 30_000,
    standalone: true,
    cacheKeyIds: () => [],
    hasIds: () => true,
    supports: (lang: string) => plexLanguage(lang) !== null,
    async fetch(ctx) {
      // One request per base language; `pt-BR` and `pt` collapse, unknown languages are not asked for.
      const wanted = new Map<string, string>();
      for (const language of ctx.languages) {
        const code = plexLanguage(language);
        if (code && !wanted.has(code)) wanted.set(code, language);
      }
      if (!wanted.size) return [];
      const key = await ratingKey(ctx);
      if (!key) {
        ctx.log({ level: 'info', providerId: 'plex', message: `no Plex match for ${ctx.imdbId}` });
        return [];
      }
      const entries = [...wanted.entries()];
      // A movie with a trailer that is labelled in the preferred language needs no other language: selection drops the fallback
      // languages as soon as the preferred one has a hit, so the first language is asked alone and the rest only when it has
      // none. A series keeps asking every language (seasons without a preferred trailer are filled from the others).
      const first =
        ctx.type === 'movie' ? await Promise.allSettled([extrasIn(ctx, key, ...entries[0]!)]) : [];
      const labelled = (r: PromiseSettledResult<Awaited<ReturnType<typeof extrasIn>>>) =>
        r.status === 'fulfilled' &&
        r.value.extras.some((extra) => {
          const found = plexCandidate(extra, r.value.language, 0);
          return found?.audio[0]?.evidence === 'label' && plexLanguage(found.audio[0].lang) === r.value.code;
        });
      const rest = first.length && labelled(first[0]!) ? [] : entries.slice(first.length);
      const settled = [
        ...first,
        ...(await Promise.allSettled(rest.map(([code, language]) => extrasIn(ctx, key, code, language)))),
      ];
      const failed = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (failed.length === settled.length) throw failed[0]!.reason;
      if (failed.length) ctx.partial(`plex: ${failed.length} of ${settled.length} language requests failed`);

      const unique = new Map<string, Candidate>();
      let order = 0;
      for (const result of settled) {
        if (result.status !== 'fulfilled') continue;
        for (const extra of result.value.extras) {
          const candidate = plexCandidate(extra, result.value.language, order);
          if (!candidate) continue;
          order++;
          if (!unique.has(candidate.id)) unique.set(candidate.id, candidate);
        }
      }
      return [...unique.values()];
    },
  };
}
