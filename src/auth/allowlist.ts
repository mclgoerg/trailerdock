/**
 * Routes that work without a session. Everything else is protected. The patterns are fully anchored and match the
 * raw path; any path with encoded separators, dot segments or empty segments is never public.
 */
const PUBLIC_ROUTES: { methods: readonly string[]; pattern: RegExp }[] = [
  { methods: ['GET', 'HEAD', 'OPTIONS'], pattern: /^\/p\/[A-Za-z0-9_-]+\/manifest\.json$/ },
  {
    methods: ['GET', 'HEAD', 'OPTIONS'],
    pattern: /^\/p\/[A-Za-z0-9_-]+\/(meta|stream)\/(movie|series)\/[^/]+\.json$/,
  },
  { methods: ['GET', 'HEAD', 'OPTIONS'], pattern: /^\/hls\/[A-Za-z0-9_-]+\.m3u8$/ },
  { methods: ['GET', 'HEAD'], pattern: /^\/play\/[A-Za-z0-9_-]+$/ },
  { methods: ['GET', 'HEAD'], pattern: /^\/health$/ },
  { methods: ['GET'], pattern: /^\/auth\/(login|callback)$/ },
  // The login and error pages are inline HTML; only the icon is a file.
  { methods: ['GET', 'HEAD'], pattern: /^\/favicon\.svg$/ },
];

/** Encoded `.`, `/`, `\` and NUL, backslashes, `..` and `//` all disqualify a path from the allowlist. */
const SUSPICIOUS = /%2e|%2f|%5c|%00|\\|\.\.|\/\/|%25/i;

export function pathOf(rawUrl: string): string {
  const q = rawUrl.indexOf('?');
  return q === -1 ? rawUrl : rawUrl.slice(0, q);
}

export function isPublicRoute(method: string, rawUrl: string): boolean {
  const path = pathOf(rawUrl);
  if (SUSPICIOUS.test(path)) return false;
  return PUBLIC_ROUTES.some(
    (route) => route.methods.includes(method.toUpperCase()) && route.pattern.test(path),
  );
}
