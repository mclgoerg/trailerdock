export type Engine = 'file' | 'hls.js' | 'native' | 'unsupported';

/**
 * hls.js wherever Media Source Extensions exist, so the audio track and level it plays can be reported. Safari plays
 * HLS itself (its default audio track wins). Without either, HLS cannot play.
 */
export function chooseEngine(o: {
  hlsWanted: boolean;
  mse: boolean;
  safari: boolean;
  nativeHls: boolean;
}): Engine {
  if (!o.hlsWanted) return 'file';
  if (o.safari && o.nativeHls) return 'native';
  if (o.mse) return 'hls.js';
  return o.nativeHls ? 'native' : 'unsupported';
}

const CODEC = "This browser can't play this format.";

/** Plain English for hls.js error `details`. */
export function hlsErrorMessage(details: string): string {
  switch (details) {
    case 'manifestLoadError':
    case 'manifestLoadTimeOut':
    case 'manifestParsingError':
      return 'The trailer playlist could not be loaded.';
    case 'levelLoadError':
    case 'levelLoadTimeOut':
    case 'audioTrackLoadError':
    case 'audioTrackLoadTimeOut':
    case 'fragLoadError':
    case 'fragLoadTimeOut':
      return 'A video segment could not be loaded; the source may be offline.';
    case 'manifestIncompatibleCodecsError':
    case 'bufferIncompatibleCodecsError':
    case 'bufferAddCodecError':
    case 'bufferCreateError':
    case 'fragParsingError':
    case 'remuxAllocError':
      return CODEC;
    case 'internalException':
      return 'The player hit an internal error. Try again.';
    default:
      return `Playback failed (${details}).`;
  }
}

/** Plain English for `MediaError.code` of a `<video>`. */
export function mediaErrorMessage(code: number | undefined): string {
  switch (code) {
    case 1:
      return 'Playback was interrupted.';
    case 2:
      return 'The file could not be loaded (network error).';
    case 3:
    case 4:
      return CODEC;
    default:
      return 'The browser could not play this trailer.';
  }
}

/** Our own stable URLs: they say more about a failure than the player can. */
export function isOwnUrl(url: string): boolean {
  try {
    return /^\/(play|hls)\//.test(new URL(url, 'https://x.invalid').pathname);
  } catch {
    return false;
  }
}

/** What the status of our own `/play` or `/hls` URL means for a person; undefined when it says nothing. */
export function ownUrlProblem(url: string, status: number, body = ''): string | undefined {
  const path = new URL(url, 'https://x.invalid').pathname;
  if (path.startsWith('/play/') && (status === 404 || status === 410))
    return 'Link expired – re-run the request.';
  if (path.startsWith('/hls/')) {
    if (status === 404) {
      const reason = /^not trimmable: (.+)$/.exec(body.trim())?.[1];
      return `Trailer could not be trimmed${reason ? ` (${reason})` : ''}.`;
    }
    if (status === 502) return 'The source of this trailer is temporarily unavailable.';
  }
  return undefined;
}

/** A URL that went through the history's redaction no longer plays. */
export const SECRET_LINK_MESSAGE =
  'This link contains a secret and is not stored – re-run the request to play it.';
export const isRedactedUrl = (url: string): boolean => url.includes('=REDACTED');
