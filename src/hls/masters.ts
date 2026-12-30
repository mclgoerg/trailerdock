import type { createCachedLookup } from '../cache/store.js';
import type { TokenPayload } from '../addon/tokens.js';
import type { Http } from '../net/http.js';
import type { LimitFn } from '../net/limiter.js';
import type { Candidate } from '../providers/types.js';
import { qualitySchema } from '../settings/schema.js';
import { rewriteMaster } from './rewrite.js';

const APPLE_MASTER_HOSTS = ['play.itunes.apple.com', 'play-edge.itunes.apple.com'];
/** The trimmed master is served from the cache for a day; after that it is rebuilt in the background (a stale entry is
 * kept for six more hours, and dropped as soon as a rebuild finds the source untrimmable). */
export const TRIMMED_LIFE = { fresh: 24 * 3600, keep: 30 * 3600 };

/** A trimmed master that cannot be built: 404 when the source cannot be trimmed, 502 when it cannot be fetched. */
export class TrimError extends Error {
  constructor(
    readonly status: 404 | 502,
    message: string,
  ) {
    super(message);
    this.name = 'TrimError';
  }
}

export interface TrimmedMastersDeps {
  cached: ReturnType<typeof createCachedLookup>;
  http: Http;
  findCandidate: (payload: TokenPayload) => Promise<Candidate | undefined>;
  /** The shared limiter of Apple's CDN: the master fetch counts against it like every other playlist request. */
  limiter?: LimitFn;
  /** Removes a cache entry (a rebuild that fails with 404 must not leave the old playlist behind). */
  drop?: (key: string) => void;
  log?: (line: string) => void;
}

/**
 * Trimmed HLS masters, built once and cached (24 h fresh, stale-while-revalidate for a week). The resolve step
 * warms the entry for every `/hls` URL it hands out, so the first play does not depend on a live Apple fetch; a stale
 * entry is rebuilt in the background while the old one keeps playing.
 */
export function createTrimmedMasters(deps: TrimmedMastersDeps) {
  async function build(payload: TokenPayload, token: string, knownMaster?: string): Promise<string> {
    const quality = qualitySchema.safeParse(payload.quality);
    if (!payload.language || !quality.success) throw new TrimError(404, 'not trimmable: bad token');
    // The pre-build knows the master URL of the selected candidate: no id resolution, no provider run.
    const masterUrl = knownMaster ?? (await deps.findCandidate(payload))?.hls?.masterUrl;
    if (!masterUrl) throw new TrimError(404, 'not trimmable: candidate no longer available');
    let res;
    try {
      res = await deps.http.get(masterUrl, {
        ...(payload.providerId === 'apple-tv' ? { allowHosts: APPLE_MASTER_HOSTS } : { publicOnly: true }),
        maxBytes: 4 * 1024 * 1024,
        timeoutMs: 5000,
        ...(payload.providerId === 'apple-tv' && deps.limiter ? { limiter: deps.limiter } : {}),
      });
    } catch {
      throw new TrimError(502, 'source master unavailable');
    }
    if (res.status < 200 || res.status >= 300) throw new TrimError(502, 'source master unavailable');
    const result = rewriteMaster(res.text(), res.url, { language: payload.language, quality: quality.data });
    if (!result.ok) {
      deps.log?.(`hls ${token} ${payload.imdbId} not trimmable: ${result.reason}`);
      throw new TrimError(404, `not trimmable: ${result.reason}`);
    }
    const { stats } = result;
    deps.log?.(
      `hls ${token} ${payload.imdbId} ${payload.language} audio=${stats.audioTag} renditions ${stats.renditionsBefore}->${stats.renditionsAfter} variants ${stats.variantsBefore}->${stats.variantsAfter} pathway=${stats.pathway}`,
    );
    return result.playlist;
  }

  const get = (token: string, payload: TokenPayload, knownMaster?: string) =>
    deps.cached<string>(`hls:trim:${token}`, TRIMMED_LIFE, async () => {
      try {
        return await build(payload, token, knownMaster);
      } catch (error) {
        if (error instanceof TrimError && error.status === 404) deps.drop?.(`hls:trim:${token}`);
        throw error;
      }
    });

  return {
    /** The trimmed playlist for a token: cached, or built now. Throws `TrimError`. */
    get,
    /** Builds the entry in the background when it is missing or stale; never throws. */
    prewarm(token: string, payload: TokenPayload, masterUrl?: string): void {
      // Without a known master URL nothing is built ahead: the first play does it (cached ids only).
      if (!masterUrl) return;
      void get(token, payload, masterUrl).catch(() => {});
    },
  };
}

export type TrimmedMasters = ReturnType<typeof createTrimmedMasters>;
