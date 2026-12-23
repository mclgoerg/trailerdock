/**
 * Central secret redaction. Every log line and every API response that contains URLs passes through here.
 * Query parameters whose name looks like a credential are replaced; environment values are never included.
 */

const SECRET_PARAM = /(api_?key|token|signature|key-pair-id|policy|x-plex-token|access_token|client_secret)/i;

const REDACTED = 'REDACTED';
const URL_IN_TEXT = /https?:\/\/[^\s"'<>)\]]+/gi;
// `name=value` pairs outside URLs, e.g. in free-form error messages.
const PAIR_IN_TEXT =
  /\b([A-Za-z0-9_-]*(?:api_?key|token|signature|key-pair-id|policy|client_secret)[A-Za-z0-9_-]*)=([^\s&"'<>]+)/gi;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;

/** Redacts credential-like query parameters of one URL. Returns the input when it is not a parseable URL. */
export function redactUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return redactText(raw);
  }
  if (url.username || url.password) {
    url.username = '';
    url.password = '';
  }
  let changed = false;
  for (const name of [...url.searchParams.keys()]) {
    if (SECRET_PARAM.test(name)) {
      url.searchParams.set(name, REDACTED);
      changed = true;
    }
  }
  if (!changed && !raw.includes('@')) return raw;
  return url.href;
}

const secrets = new Set<string>();

/**
 * Registers literal secret values (e.g. `TMDB_API_KEY`, `OIDC_CLIENT_SECRET`, `SESSION_SECRET`). Every occurrence in
 * any redacted text is replaced, whatever form it appears in. Values shorter than 6 characters are ignored.
 */
export function registerSecrets(values: (string | undefined)[]): void {
  for (const value of values) if (value && value.length >= 6) secrets.add(value);
}

/** Test helper. */
export function clearSecrets(): void {
  secrets.clear();
}

/** Redacts URLs, `name=value` pairs, bearer tokens and registered secret values inside free text. */
export function redactText(text: string): string {
  let out = text;
  for (const secret of secrets) out = out.split(secret).join(REDACTED);
  return out
    .replace(URL_IN_TEXT, (match) => {
      // Trailing punctuation is not part of the URL. A loop, not a `[...]+$` regex: that one backtracks
      // quadratically on long runs of punctuation in the middle of the text.
      let end = match.length;
      while (end > 0 && '.,;:!?'.includes(match[end - 1]!)) end -= 1;
      const trimmed = match.slice(0, end);
      return redactUrl(trimmed) + match.slice(trimmed.length);
    })
    .replace(PAIR_IN_TEXT, (_m, name: string) => `${name}=${REDACTED}`)
    .replace(BEARER, `Bearer ${REDACTED}`);
}

/** Deep-redacts every string in a JSON-like value (URLs, key=value pairs); object keys stay. */
export function redactDeep<T>(value: T): T {
  if (typeof value === 'string') return redactText(value) as T;
  if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactDeep(v)])) as T;
  }
  return value;
}

let addonSecrets: string[] = [];

/** Shannon entropy in bits per character. */
function entropy(text: string): number {
  const counts = new Map<string, number>();
  for (const c of text) counts.set(c, (counts.get(c) ?? 0) + 1);
  return -[...counts.values()].reduce((sum, n) => sum + (n / text.length) * Math.log2(n / text.length), 0);
}

/** A path segment that looks like a token: uuid, long hex, or 16+ characters of mixed, high-entropy URL-safe text. */
export function looksLikeToken(segment: string): boolean {
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return true;
  if (/^[0-9a-f]{20,}$/i.test(segment)) return true;
  if (segment.length < 16 || !/^[A-Za-z0-9_\-+/=.%]+$/.test(segment)) return false;
  return /[A-Za-z]/.test(segment) && /\d/.test(segment) && entropy(segment) >= 3.2;
}

/**
 * Stremio addon URLs often carry a personal config token in the path. Registers the token-looking path segments (and
 * the whole path when it has one) of every given URL as secrets; plain words (`de`, `meta`, `addon`) stay readable.
 * Replaces the previous set, so a removed addon URL stops being redacted.
 */
export function syncAddonUrlSecrets(urls: string[]): void {
  for (const value of addonSecrets) secrets.delete(value);
  addonSecrets = [];
  for (const raw of urls) {
    try {
      const path = new URL(raw).pathname.replace(/manifest\.json$/i, '').replace(/^\/+|\/+$/g, '');
      const tokens = path.split('/').filter(looksLikeToken);
      if (tokens.length) addonSecrets.push(path, ...tokens);
    } catch {
      // not a URL: nothing to register
    }
  }
  addonSecrets = addonSecrets.filter((v) => v.length >= 6 && !secrets.has(v));
  registerSecrets(addonSecrets);
}
