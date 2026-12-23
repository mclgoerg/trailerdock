import { z } from 'zod';
import { parseDailyCaps } from '../net/upstreams.js';
import { MIN_PASSWORD_LENGTH, hashPassword, parsePasswordHash, type ParsedHash } from '../auth/password.js';
import { parseTag } from '../selection/language.js';
import { parseTrustedPeers, type TrustedPeers } from '../auth/proxy.js';

const bool = z
  .enum(['true', 'false', '1', '0', ''])
  .default('false')
  .transform((v) => v === 'true' || v === '1');

const boolOn = z
  .enum(['true', 'false', '1', '0', ''])
  .default('true')
  .transform((v) => v === 'true' || v === '1' || v === '');

const schema = z.object({
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(7000),
  HOST: z.string().default('0.0.0.0'),
  DATA_DIR: z.string().default('./data'),
  PUBLIC_URL: z.string().url().default('http://localhost:7000'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  AUTH_DISABLED: bool,
  /** Peers whose `X-Forwarded-For` is believed: a CIDR/address list (preferred), a hop count (default 1), or `false`. */
  TRUST_PROXY: z.string().default('1'),
  /**
   * Legacy alias: the language of the profile created on the first start (and of profiles created in the UI without
   * one). `PROFILE_LANGUAGE` wins. Unset means `en-US`.
   */
  DEFAULT_LANGUAGE: z.string().default(''),
  // The default profile, managed by env (see `settings/managed.ts`): any PROFILE_* variable makes it env-managed, and the
  // values are written to the database at every start. Empty means unset.
  /** Id of the managed profile (16-64 of `A-Za-z0-9_-`); unset: the oldest profile keeps its id. */
  PROFILE_ID: z.string().default(''),
  PROFILE_NAME: z.string().default(''),
  PROFILE_LANGUAGE: z.string().default(''),
  PROFILE_FALLBACK: z.string().default(''),
  PROFILE_FALLBACK_LANGUAGES: z.string().default(''),
  PROFILE_QUALITY: z.string().default(''),
  PROFILE_MAX_TRAILERS: z.string().default(''),
  PROFILE_MAX_TRAILERS_SERIES: z.string().default(''),
  /** `default`, a list (`apple-tv,plex`) or a change to the language's defaults (`-plex,+itunes`). */
  PROFILE_PROVIDERS: z.string().default(''),
  /** `plex=optional,mubi=core`: deviations from the language's core providers. */
  PROFILE_CORE: z.string().default(''),
  PROFILE_SEASON_FILL: z.string().default(''),
  PROFILE_LATEST_SEASON_FIRST: z.string().default(''),
  PROFILE_UNKNOWN_LAST_RESORT: z.string().default(''),
  PROFILE_ADDON_URLS: z.string().default(''),
  PROFILE_OUTPUT_LINKS: z.string().default(''),
  PROFILE_OUTPUT_STREAM: z.string().default(''),
  /** A JSON file with several managed profiles and Apple id overrides; excludes the PROFILE_* variables. */
  CONFIG_FILE: z.string().default(''),
  TMDB_API_KEY: z.string().default(''),
  // OIDC (any provider, e.g. Pocket ID, Authelia, Keycloak). The issuer is OIDC_ISSUER or, as a legacy shorthand,
  // https://POCKET_ID_HOSTNAME. A missing OIDC_CLIENT_SECRET means a
  // public PKCE client.
  OIDC_ISSUER: z.string().default(''),
  POCKET_ID_HOSTNAME: z.string().default(''),
  OIDC_CLIENT_ID: z.string().default(''),
  OIDC_CLIENT_SECRET: z.string().default(''),
  OIDC_ALLOWED_GROUPS: z.string().default('admin'),
  /** At least 32 characters. Unset: one is generated on the first start and kept in the database. */
  SESSION_SECRET: z.string().default(''),
  /** `auto`: OIDC when `OIDC_ISSUER` is set, else the password when one is set, else the UI stays locked. */
  AUTH_MODE: z
    .enum(['auto', 'oidc', 'password', 'proxy', ''])
    .default('auto')
    .transform((v) => v || 'auto'),
  /** Password login without an identity provider: a hash from `node dist/cli.js hash-password` (preferred) ... */
  ADMIN_PASSWORD_HASH: z.string().default(''),
  /** ... or the password itself (12+ characters), hashed in memory at start. */
  ADMIN_PASSWORD: z.string().default(''),
  /** Proxy mode: the request header that carries the signed-in user (set by Authelia, oauth2-proxy, ...). */
  AUTH_PROXY_HEADER: z.string().default('Remote-User'),
  /** Optional header with the user's groups (comma or `|` separated); then `AUTH_PROXY_ALLOWED_GROUPS` applies. */
  AUTH_PROXY_GROUPS_HEADER: z.string().default(''),
  /** Allowed groups in proxy mode; default `OIDC_ALLOWED_GROUPS`. Used only with `AUTH_PROXY_GROUPS_HEADER`. */
  AUTH_PROXY_ALLOWED_GROUPS: z.string().default(''),
  /** Proxy mode: addresses/CIDR ranges of the proxy. The header is believed only from a direct connection from one. */
  AUTH_PROXY_TRUSTED: z.string().default(''),
  /** Proxy mode: where "Sign out" goes (the proxy's logout page). */
  AUTH_PROXY_LOGOUT_URL: z.string().default(''),
  /** `false`: no web UI, no API and no sign-in; only the addon routes (`/p`, `/hls`, `/play`) and `/health`. */
  UI_ENABLED: boolOn,
  /** Logs one line per outgoing request (host, path, status, ms) to stderr, for measuring bursts. */
  TRACE_HTTP: z
    .enum(['true', 'false', ''])
    .default('false')
    .transform((v) => v === 'true'),
  /**
   * Upstream requests the indexer may make per UTC day for seeds, catalogue traffic, refreshes and backfill (priority 2
   * and below). Titles a person asked for (priority 0 and 1) still run, and every host also has its own daily cap.
   */
  INDEX_DAILY_BUDGET: z.coerce.number().int().min(0).max(10000000).default(3000),
  /**
   * Daily request caps per upstream host family, replacing the built-in table (`plex=25000,mubi=5000`; `0` or `off` removes a
   * cap). A host at its cap is skipped for the rest of the UTC day: its providers wait for the reset.
   */
  UPSTREAM_DAILY_CAPS: z
    .string()
    .default('')
    .superRefine((value, ctx) => {
      try {
        parseDailyCaps(value);
      } catch (error) {
        ctx.addIssue({ code: 'custom', message: (error as Error).message });
      }
    }),
  /** Upstream requests per second the indexer makes in total, all hosts together. */
  INDEX_REQUESTS_PER_SEC: z.coerce.number().min(0.1).max(100).default(4),
  /** Titles the indexer works on at the same time. */
  INDEX_CONCURRENCY: z.coerce.number().int().min(1).max(16).default(3),
  /** Seed the index daily with what is popular, upcoming or trending in each profile's region (TMDB key) or Cinemeta's top lists. */
  INDEX_SEED: boolOn,
  /** Runs the indexer inside the server thread (tests); production uses a worker thread. */
  INDEX_INLINE: bool,
  // Alerts. Telegram is optional and off unless both are set; nothing else sends anything.
  TELEGRAM_BOT_TOKEN: z.string().default(''),
  TELEGRAM_CHAT_ID: z.string().default(''),
  /**
   * Private hosts a notification address set up in the UI may point to (`ntfy,192.168.1.10`, `*.home.arpa`). Everything
   * else must be a public https address.
   */
  OUTBOUND_ALLOWED_PRIVATE_HOSTS: z
    .string()
    .default('')
    .transform((v) =>
      v
        .split(',')
        .map((h) => h.trim().toLowerCase())
        .filter(Boolean),
    ),
  /** A provider failing without a success for this many minutes raises an alert. */
  ALERT_PROVIDER_MINUTES: z.coerce.number().int().min(1).max(1440).default(15),
  /** The same alert is not sent again within this many hours. */
  ALERT_QUIET_HOURS: z.coerce.number().min(0).max(168).default(6),
  HISTORY_LIMIT: z.coerce.number().int().min(100).max(100000).default(3000),
  // Id sources.
  JUSTWATCH_APPLE_FALLBACK: boolOn,
  FILMSTARTS_AUTOCOMPLETE: boolOn,
  /** Check the central id map daily and load a new build. */
  ID_MAP_REFRESH: boolOn,
  /** Where the id map comes from (`manifest.json` is its sibling). */
  IDMAP_URL: z
    .string()
    .url()
    .default('https://github.com/mclgoerg/trailerdock-data/releases/latest/download/idmap.tsv.gz'),
  /** Build the id map here (about 5 minutes of polite Wikidata queries a day) instead of downloading it. */
  IDMAP_SELF_BUILD: bool,
  /** Directory with the id map snapshot shipped in the image; a fresh install loads it before the first download. */
  IDMAP_BUNDLE_DIR: z.string().default(''),
  /** Per-host rate limits for the upstreams. Off only in tests. */
  UPSTREAM_RATE_LIMITS: boolOn,
  // Test overrides: replace a provider's base URL (e.g. `https://127.0.0.1:9` to simulate an outage).
  PROVIDER_BASE_OVERRIDE_APPLE: z
    .string()
    .url()
    .optional()
    .or(z.literal('').transform(() => undefined)),
  PROVIDER_BASE_OVERRIDE_WEBEDIA: z
    .string()
    .url()
    .optional()
    .or(z.literal('').transform(() => undefined)),
  PROVIDER_BASE_OVERRIDE_MUBI: z
    .string()
    .url()
    .optional()
    .or(z.literal('').transform(() => undefined)),
  PROVIDER_BASE_OVERRIDE_TMDB: z
    .string()
    .url()
    .optional()
    .or(z.literal('').transform(() => undefined)),
});

export type Env = z.infer<typeof schema>;

/**
 * Parses and validates process configuration. The only place environment values are read. An explicit but incomplete
 * auth setup is an error here, with the variable's name, so a typo does not leave the UI quietly locked.
 */
export function loadEnv(source: NodeJS.ProcessEnv = process.env): Env {
  const env = schema.parse(source);
  authConfig(env);
  if (env.DEFAULT_LANGUAGE.trim() && !parseTag(env.DEFAULT_LANGUAGE.trim()))
    throw new Error('DEFAULT_LANGUAGE must be a BCP-47 language tag such as de-DE or pt-BR');
  if (env.NODE_ENV === 'production' && !env.UPSTREAM_RATE_LIMITS) {
    throw new Error(
      'UPSTREAM_RATE_LIMITS=false is refused when NODE_ENV=production: the per-host rates and daily budgets keep TrailerDock polite to the sites it reads from',
    );
  }
  const profileVars = Object.keys(env).filter((k) => k.startsWith('PROFILE_') && env[k as keyof Env]);
  if (env.CONFIG_FILE && profileVars.length) {
    throw new Error(
      `CONFIG_FILE and ${profileVars.join(', ')} cannot be used together: describe all profiles in the file, or use the PROFILE_* variables`,
    );
  }
  return env;
}

export type ProviderBaseKey = 'APPLE' | 'WEBEDIA' | 'MUBI' | 'TMDB';

/** Base URL of a provider: the test override when set, else the default. No trailing slash. */
export function providerBase(env: Env, key: ProviderBaseKey, fallback: string): string {
  const override = env[`PROVIDER_BASE_OVERRIDE_${key}` as const];
  return (override || fallback).replace(/\/+$/, '');
}

export interface OidcConfig {
  issuer: string;
  clientId: string;
  /** Empty for a public PKCE client. */
  clientSecret: string;
  allowedGroups: string[];
  /** Empty when `SESSION_SECRET` is unset: the server then uses the secret it generated and stored. */
  sessionSecret: string;
}

const MIN_SECRET_LENGTH = 32;
const list = (value: string) =>
  value
    .split(',')
    .map((g) => g.trim())
    .filter(Boolean);

/**
 * OIDC settings when complete, else null (the UI then fails closed). Needs an issuer and a client id; a
 * `SESSION_SECRET` that is set must have at least 32 characters (unset is fine: see `SESSION_SECRET`).
 */
export function oidcConfig(env: Env): OidcConfig | null {
  const issuer = (
    env.OIDC_ISSUER || (env.POCKET_ID_HOSTNAME ? `https://${env.POCKET_ID_HOSTNAME}` : '')
  ).replace(/\/+$/, '');
  if (!issuer || !env.OIDC_CLIENT_ID) return null;
  if (env.SESSION_SECRET && env.SESSION_SECRET.length < MIN_SECRET_LENGTH) return null;
  return {
    issuer,
    clientId: env.OIDC_CLIENT_ID,
    clientSecret: env.OIDC_CLIENT_SECRET,
    allowedGroups: list(env.OIDC_ALLOWED_GROUPS),
    sessionSecret: env.SESSION_SECRET,
  };
}

export interface ProxyConfig {
  header: string;
  groupsHeader: string;
  /** Empty without a groups header: the proxy alone decides who comes in. */
  allowedGroups: string[];
  trusted: TrustedPeers;
  logoutUrl: string;
}

export type AuthConfig =
  | { mode: 'oidc'; oidc: OidcConfig }
  | { mode: 'password'; password: ParsedHash }
  | { mode: 'proxy'; proxy: ProxyConfig }
  /** Nothing usable is configured (or the UI is off): `reason` is logged, the UI answers 503 or does not exist. */
  | { mode: 'none'; reason: string };

/** The configured password as a parsed hash: `ADMIN_PASSWORD_HASH`, else `ADMIN_PASSWORD` hashed now. Null when unset. */
function passwordConfig(env: Env): ParsedHash | null {
  if (env.ADMIN_PASSWORD_HASH) {
    const parsed = parsePasswordHash(env.ADMIN_PASSWORD_HASH);
    if (!parsed) {
      throw new Error(
        'ADMIN_PASSWORD_HASH is not a valid hash: create one with `node dist/cli.js hash-password` (format scrypt$N$r$p$salt$hash)',
      );
    }
    return parsed;
  }
  if (env.ADMIN_PASSWORD) {
    if (env.ADMIN_PASSWORD.length < MIN_PASSWORD_LENGTH) {
      throw new Error(`ADMIN_PASSWORD must have at least ${MIN_PASSWORD_LENGTH} characters`);
    }
    return parsePasswordHash(hashPassword(env.ADMIN_PASSWORD))!;
  }
  return null;
}

function proxyConfig(env: Env): ProxyConfig {
  if (!env.AUTH_PROXY_TRUSTED.trim()) {
    throw new Error(
      'AUTH_PROXY_TRUSTED is required in proxy mode: the addresses or CIDR ranges of your reverse proxy, as narrow as possible (a single address such as 172.30.0.10: every address in the range can sign in as anyone)',
    );
  }
  let trusted: TrustedPeers;
  try {
    trusted = parseTrustedPeers(env.AUTH_PROXY_TRUSTED);
  } catch (error) {
    throw new Error(`AUTH_PROXY_TRUSTED: ${(error as Error).message}`, { cause: error });
  }
  const header = env.AUTH_PROXY_HEADER.trim() || 'Remote-User';
  if (!/^[A-Za-z0-9-]{1,60}$/.test(header)) throw new Error('AUTH_PROXY_HEADER is not a valid header name');
  const groupsHeader = env.AUTH_PROXY_GROUPS_HEADER.trim();
  if (groupsHeader && !/^[A-Za-z0-9-]{1,60}$/.test(groupsHeader))
    throw new Error('AUTH_PROXY_GROUPS_HEADER is not a valid header name');
  const logoutUrl = env.AUTH_PROXY_LOGOUT_URL.trim();
  if (logoutUrl && !/^https?:\/\//.test(logoutUrl))
    throw new Error('AUTH_PROXY_LOGOUT_URL must be an http(s) URL');
  return {
    header,
    groupsHeader,
    allowedGroups: groupsHeader ? list(env.AUTH_PROXY_ALLOWED_GROUPS || env.OIDC_ALLOWED_GROUPS) : [],
    trusted,
    logoutUrl,
  };
}

/**
 * Which sign-in the UI uses. `auto` takes OIDC when `OIDC_ISSUER` is set and complete, else the password when one is set,
 * else nothing (the UI stays locked, as before). An explicit mode whose variables are missing throws with the variable's name.
 * `UI_ENABLED=false` skips all of it: there is nothing to sign in to.
 */
export function authConfig(env: Env): AuthConfig {
  if (!env.UI_ENABLED) return { mode: 'none', reason: 'UI_ENABLED=false' };
  const mode = env.AUTH_MODE;
  if (
    env.SESSION_SECRET &&
    env.SESSION_SECRET.length < MIN_SECRET_LENGTH &&
    mode !== 'proxy' &&
    mode !== 'auto'
  ) {
    throw new Error(`SESSION_SECRET must have at least ${MIN_SECRET_LENGTH} characters`);
  }
  if (mode === 'proxy') return { mode, proxy: proxyConfig(env) };
  // A password that is set is validated in every mode that could use it, so a too-short one never goes unnoticed.
  const password = mode === 'oidc' ? null : passwordConfig(env);
  if (mode === 'password') {
    if (!password) throw new Error('AUTH_MODE=password needs ADMIN_PASSWORD_HASH or ADMIN_PASSWORD');
    return { mode, password };
  }
  const oidc = oidcConfig(env);
  if (mode === 'oidc') {
    if (!oidc) {
      throw new Error(
        'AUTH_MODE=oidc needs OIDC_ISSUER (or POCKET_ID_HOSTNAME) and OIDC_CLIENT_ID, and a SESSION_SECRET of 32+ characters if one is set',
      );
    }
    return { mode, oidc };
  }
  // auto
  if (env.SESSION_SECRET && env.SESSION_SECRET.length < MIN_SECRET_LENGTH) {
    return { mode: 'none', reason: `SESSION_SECRET has fewer than ${MIN_SECRET_LENGTH} characters` };
  }
  if (oidc) return { mode: 'oidc', oidc };
  if (password) return { mode: 'password', password };
  const partial = env.OIDC_ISSUER || env.POCKET_ID_HOSTNAME || env.OIDC_CLIENT_ID;
  return {
    mode: 'none',
    reason: partial
      ? 'OIDC is incomplete (needs OIDC_ISSUER and OIDC_CLIENT_ID, and SESSION_SECRET of 32+ characters if set)'
      : 'no sign-in is configured',
  };
}
