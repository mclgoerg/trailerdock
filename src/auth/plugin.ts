import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { redactText } from '../log/redact.js';
import { authConfig, type AuthConfig, type Env } from '../config/env.js';
import { createStore } from '../cache/store.js';
import { retryBusy, type Db } from '../db/index.js';
import { registerSecrets } from '../log/redact.js';
import { isPublicRoute, pathOf } from './allowlist.js';
import { createOpenIdClient, isAllowed, newFlow, type OidcClient } from './oidc.js';
import {
  errorPage,
  forbiddenPage,
  loginPage,
  misconfiguredPage,
  notConfiguredPage,
  proxyDeniedPage,
} from './pages.js';
import {
  createLoginGate,
  hashPassword,
  MAX_PASSWORD_LENGTH,
  parsePasswordHash,
  verifyPasswordSync,
} from './password.js';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import {
  createSessions,
  readCookie,
  sessionCookieName,
  SESSION_TTL_MS,
  type SessionUser,
} from './sessions.js';

declare module 'fastify' {
  interface FastifyRequest {
    user?: SessionUser;
  }
}

const CSRF_HEADER = 'x-trailerdock';
const FLOW_TTL_MS = 10 * 60_000;
/** Open sign-in attempts kept at once; the oldest are evicted, so /auth/login cannot fill the database. */
export const MAX_OPEN_FLOWS = 200;
/** Sign-in starts allowed per client address and window. */
export const LOGIN_LIMIT = 20;
const LOGIN_WINDOW_MS = 10 * 60_000;
/** Client addresses remembered for the sign-in limit; beyond this the oldest is forgotten (one at a time, O(1)). */
const MAX_TRACKED_ADDRESSES = 10_000;
const FLOW_COOKIE = 'td_flow';
/** Same address-warning rate: at most one line per key and minute, with a count of what was suppressed. */
const WARN_EVERY_MS = 60_000;
const UNSAFE = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const DEV_USER: SessionUser = { sub: 'dev', name: 'Dev (auth disabled)', groups: [] };
/** The one account of password mode. */
const ADMIN_USER: SessionUser = { sub: 'admin', name: 'Admin', groups: ['admin'] };
const SESSION_SECRET_KEY = 'auth:session-secret';
const FOREVER_S = 3650 * 86400;

/** `__Host-` needs `Secure` and `Path=/`; the flow cookie is short-lived and now also lives at the root path. */
const flowCookieName = (secure: boolean): string => (secure ? `__Host-${FLOW_COOKIE}` : FLOW_COOKIE);

/** Query parameters of the auth routes: strings only. A repeated parameter (`state=a&state=b`) is a 400. */
const callbackQuery = z
  .object({
    state: z.string().max(256).optional(),
    error: z.string().max(200).optional(),
    code: z.string().max(4096).optional(),
  })
  .catchall(z.string().max(4096));
const loginQuery = z.object({ return_to: z.string().max(512).optional() }).catchall(z.string().max(512));

/** Fields of an OAuth error worth logging: never the message, tokens or the response body. */
export function oauthErrorInfo(error: unknown): {
  code?: string;
  error?: string;
  status?: number;
  error_description?: string;
} {
  const e = error as {
    code?: unknown;
    error?: unknown;
    status?: unknown;
    error_description?: unknown;
  } | null;
  const str = (v: unknown, max: number) => (typeof v === 'string' ? v.slice(0, max) : undefined);
  return {
    code: str(e?.code, 80),
    error: str(e?.error, 80),
    status: typeof e?.status === 'number' ? e.status : undefined,
    error_description:
      str(e?.error_description, 300) === undefined ? undefined : redactText(str(e?.error_description, 300)!),
  };
}

/**
 * A same-site relative path made of URL-safe characters, or `/`. Anything else (control characters, U+2028,
 * non-ASCII, `//host`, `/\host`) falls back to `/`, so the redirect can never leave the site.
 */
export function safeReturnTo(value: unknown): string {
  if (typeof value !== 'string' || value.length > 512) return '/';
  if (!/^\/[A-Za-z0-9\-._~/?=&%]*$/.test(value) || value.startsWith('//')) return '/';
  return value;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export interface AuthOptions {
  env: Env;
  db: Db;
  /** Test hook; defaults to the real openid-client wrapper. */
  oidc?: OidcClient;
  now?: () => number;
  /** Test hook: the wait the global login throttle imposes; defaults to a timer. */
  sleep?: (ms: number) => Promise<void>;
}

/** The session secret: `SESSION_SECRET` when set, else one generated on first use and kept in the database. */
function resolveSessionSecret(env: Env, db: Db, log: FastifyInstance['log']): string {
  if (env.SESSION_SECRET) return env.SESSION_SECRET;
  const store = createStore(db);
  const stored = store.get<string>(SESSION_SECRET_KEY)?.value;
  if (stored) {
    registerSecrets([stored]);
    return stored;
  }
  const generated = randomBytes(32).toString('base64url');
  store.set(SESSION_SECRET_KEY, generated, { fresh: FOREVER_S, keep: FOREVER_S });
  registerSecrets([generated]);
  log.info(
    'SESSION_SECRET is not set: generated one and stored it in the database (sessions survive restarts)',
  );
  return generated;
}

/** What a request from a proxy resolves to: a user, or why it has none. */
type ProxyOutcome =
  | { user: SessionUser; denied?: undefined }
  | { denied: 'untrusted' | 'missing' | 'groups'; user?: SessionUser };

const wantsJson = (req: FastifyRequest) => pathOf(req.raw.url ?? '').startsWith('/api/');

export function registerAuth(
  app: FastifyInstance,
  {
    env,
    db,
    oidc,
    now = () => Date.now(),
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  }: AuthOptions,
) {
  const auth: AuthConfig = authConfig(env);
  const cfg = auth.mode === 'oidc' ? auth.oidc : null;
  const usesSessions = auth.mode === 'oidc' || auth.mode === 'password';
  const sessionSecret = usesSessions ? resolveSessionSecret(env, db, app.log) : 'unused-without-sessions';
  const sessions = createSessions(db, sessionSecret, now);
  {
    // Sessions do not outlive the credential: a changed password (or a switch of the sign-in mode) ends them at the next start.
    // What is remembered is the mode and, in password mode, a salted scrypt hash (never a plain or unsalted digest of the
    // password: the database is in backups). The configured password is checked against it, so a plain ADMIN_PASSWORD, which
    // gets a fresh salt at every start, still compares equal to itself.
    const kv = createStore(db);
    const configured = env.ADMIN_PASSWORD_HASH || env.ADMIN_PASSWORD;
    const before = kv.get<{ mode?: string; hash?: string } | string>('auth:credential')?.value;
    const record = typeof before === 'object' && before !== null ? before : undefined;
    const stored = record?.hash ? parsePasswordHash(record.hash) : null;
    const same =
      !!record &&
      record.mode === auth.mode &&
      (auth.mode !== 'password' ||
        (env.ADMIN_PASSWORD_HASH
          ? record.hash === env.ADMIN_PASSWORD_HASH
          : !!stored && verifyPasswordSync(configured, stored)));
    if (!same) {
      if (before !== undefined) {
        db.prepare('DELETE FROM sessions').run();
        app.log.info('the sign-in credential changed: existing sessions were ended');
      }
      kv.set(
        'auth:credential',
        {
          mode: auth.mode,
          ...(auth.mode === 'password'
            ? { hash: env.ADMIN_PASSWORD_HASH || hashPassword(env.ADMIN_PASSWORD) }
            : {}),
        },
        { fresh: FOREVER_S, keep: FOREVER_S },
      );
    }
  }
  const client = cfg ? (oidc ?? createOpenIdClient(cfg)) : undefined;
  const publicOrigin = new URL(env.PUBLIC_URL).origin;
  const secure = env.PUBLIC_URL.startsWith('https://');
  const sessionCookie = sessionCookieName(secure);
  const flowCookie = flowCookieName(secure);
  const secureAttr = secure ? '; Secure' : '';

  if (env.AUTH_DISABLED) {
    if (env.NODE_ENV === 'production') throw new Error('AUTH_DISABLED must never be set in production');
    app.log.warn('AUTH_DISABLED=true: the web UI and API are OPEN. Development and tests only.');
  } else if (auth.mode === 'none') {
    app.log.warn(
      `${auth.reason}: the web UI is locked (fail closed). Set ADMIN_PASSWORD_HASH, OIDC_ISSUER or AUTH_MODE=proxy, or UI_ENABLED=false. Addon endpoints stay public.`,
    );
  } else if (auth.mode === 'oidc') {
    // The mode only, never a value: a public client sends no secret, a confidential one does.
    app.log.info(
      `oidc mode=${auth.oidc.clientSecret ? 'confidential' : 'public'} issuer=${auth.oidc.issuer} groups=${auth.oidc.allowedGroups.join(',')}`,
    );
  } else if (auth.mode === 'password') {
    app.log.info('auth mode=password: sign in with the admin password at /auth/login');
  } else {
    app.log.info(
      `auth mode=proxy: user from the ${auth.proxy.header} header, believed only from ${env.AUTH_PROXY_TRUSTED}${auth.proxy.groupsHeader ? `; groups from ${auth.proxy.groupsHeader}: ${auth.proxy.allowedGroups.join(',')}` : ''}`,
    );
  }
  if (env.NODE_ENV === 'production' && !secure) {
    app.log.warn(
      `PUBLIC_URL (${env.PUBLIC_URL}) is not https: cookies are not marked Secure and links will not work behind TLS.`,
    );
  }

  /** Warn lines for auth failures: no query strings, at most one per key and minute. */
  const lastWarn = new Map<string, { at: number; suppressed: number }>();
  const warn = (req: FastifyRequest, key: string, message: string) => {
    const t = now();
    const entry = lastWarn.get(key);
    if (entry && t - entry.at < WARN_EVERY_MS) {
      entry.suppressed += 1;
      return;
    }
    if (lastWarn.size > 500) lastWarn.clear();
    const suppressed = entry?.suppressed ?? 0;
    lastWarn.set(key, { at: t, suppressed: 0 });
    req.log.warn(
      `auth: ${message} (${req.method} ${pathOf(req.raw.url ?? '')} ip=${req.ip})${suppressed ? ` [+${suppressed} similar in the last minute]` : ''}`,
    );
  };

  const sessionCookieHeader = (value: string, maxAgeSec: number) =>
    `${sessionCookie}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${secureAttr}`;
  /** Binds a sign-in attempt to the browser that started it (also stops login CSRF). */
  const flowCookieHeader = (value: string, maxAgeSec: number) =>
    `${flowCookie}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}${secureAttr}`;

  const csrfOk = (req: FastifyRequest): boolean => {
    if (req.headers[CSRF_HEADER] !== '1') return false;
    const origin = req.headers.origin;
    return origin === undefined || origin === publicOrigin;
  };
  const csrfDenied = (req: FastifyRequest, reply: FastifyReply) => {
    warn(
      req,
      'csrf',
      `request without a valid CSRF header/origin rejected (origin ${req.headers.origin ?? 'none'})`,
    );
    return reply.code(403).send({ error: 'csrf' });
  };

  /**
   * The user a trusted proxy vouches for. The header counts only when the direct peer of the connection is in
   * `AUTH_PROXY_TRUSTED`; `req.ip` is never used (it follows `X-Forwarded-For` and `TRUST_PROXY`, which may cover a whole
   * Docker network where any container could set the header).
   */
  const proxyUser = (req: FastifyRequest): ProxyOutcome => {
    if (auth.mode !== 'proxy') return { denied: 'untrusted' };
    const { proxy } = auth;
    const peer = req.socket.remoteAddress;
    if (!proxy.trusted.includes(peer)) {
      warn(
        req,
        'proxy-untrusted',
        `request from ${peer ?? 'an unknown peer'}, which is not in AUTH_PROXY_TRUSTED, rejected`,
      );
      return { denied: 'untrusted' };
    }
    // A header that arrives twice (a proxy that appends instead of overwriting) is not believed: the client could have added one.
    const repeated = (header: string) => {
      const name = header.toLowerCase();
      let seen = 0;
      for (let i = 0; i < req.raw.rawHeaders.length; i += 2)
        if (req.raw.rawHeaders[i]!.toLowerCase() === name) seen += 1;
      return seen > 1;
    };
    if (repeated(proxy.header) || (proxy.groupsHeader && repeated(proxy.groupsHeader))) {
      warn(req, 'proxy-duplicate', 'a proxy header was sent twice: the proxy must overwrite it, not append');
      return { denied: 'missing' };
    }
    const value = req.headers[proxy.header.toLowerCase()];
    const name = typeof value === 'string' ? value.trim() : '';
    if (!name || name.length > 200 || [...name].some((c) => c < ' ' || c === '\x7f'))
      return { denied: 'missing' };
    const groupsValue = proxy.groupsHeader ? req.headers[proxy.groupsHeader.toLowerCase()] : undefined;
    const groups =
      typeof groupsValue === 'string'
        ? groupsValue
            .split(/[,|]/)
            .map((g) => g.trim())
            .filter(Boolean)
        : [];
    const user: SessionUser = { sub: name, name, groups };
    if (proxy.groupsHeader && !isAllowed(groups, proxy.allowedGroups)) return { denied: 'groups', user };
    return { user };
  };

  app.addHook('onRequest', async (req, reply) => {
    const method = req.method.toUpperCase();
    const url = req.raw.url ?? '/';
    if (isPublicRoute(method, url)) return;

    if (method === 'POST' && pathOf(url) === '/auth/logout') {
      if (!csrfOk(req)) return csrfDenied(req, reply);
      return;
    }
    // The login form is not an API call: it carries a CSRF token and is checked by its own handler.
    if (method === 'POST' && pathOf(url) === '/auth/login' && auth.mode === 'password') return;

    if (env.AUTH_DISABLED) {
      req.user = DEV_USER;
    } else if (auth.mode === 'none') {
      return wantsJson(req)
        ? reply.code(503).send({ error: 'auth_not_configured' })
        : reply.code(503).type('text/html').send(notConfiguredPage());
    } else if (auth.mode === 'proxy') {
      const outcome = proxyUser(req);
      if (outcome.denied) {
        const denied = outcome.denied;
        if (denied === 'groups') {
          warn(req, 'group-denied', `proxy user ${outcome.user?.sub} denied: not in an allowed group`);
          return wantsJson(req)
            ? reply.code(403).send({ error: 'forbidden' })
            : reply.code(403).type('text/html').send(forbiddenPage(outcome.user?.name));
        }
        if (denied === 'missing')
          warn(req, 'proxy-header', `no ${auth.proxy.header} header from the trusted proxy`);
        return wantsJson(req)
          ? reply.code(401).send({ error: 'unauthenticated' })
          : reply
              .code(401)
              .type('text/html')
              .send(
                proxyDeniedPage(
                  'This page is only available through the reverse proxy that signs you in. Open it by its public address.',
                ),
              );
      }
      req.user = outcome.user;
    } else {
      const user = sessions.verify(readCookie(req.headers.cookie, sessionCookie));
      if (!user) {
        if (wantsJson(req) || method !== 'GET') {
          warn(req, 'unauthenticated-api', 'unauthenticated request rejected with 401');
          return reply.code(401).send({ error: 'unauthenticated' });
        }
        return reply.redirect(`/auth/login?return_to=${encodeURIComponent(safeReturnTo(url))}`, 302);
      }
      req.user = user;
    }
    if (UNSAFE.has(method) && !csrfOk(req)) return csrfDenied(req, reply);
  });

  /** Sign-in starts per client address, so one address cannot churn through the flow table. */
  const loginStarts = new Map<string, number[]>();
  const loginAllowed = (ip: string): boolean => {
    const t = now();
    const known = loginStarts.get(ip);
    const recent = (known ?? []).filter((at) => t - at < LOGIN_WINDOW_MS);
    if (recent.length >= LOGIN_LIMIT) {
      loginStarts.set(ip, recent);
      return false;
    }
    recent.push(t);
    // A hard bound instead of a scan: when a new address would exceed it, the address seen first is forgotten (Map keeps
    // insertion order). Rotating addresses can then neither grow the map nor make a request cost O(n).
    if (!known && loginStarts.size >= MAX_TRACKED_ADDRESSES)
      loginStarts.delete(loginStarts.keys().next().value!);
    loginStarts.set(ip, recent);
    return true;
  };

  // ---- password mode: a form with a double-submit CSRF token (cookie and hidden field) and an Origin check ----
  const tokenDigest = (value: string) => createHash('sha256').update(value).digest();
  const gate = createLoginGate({ now, sleep });
  const loginForm = (
    req: FastifyRequest,
    reply: FastifyReply,
    returnTo: string,
    status = 200,
    error?: string,
  ) => {
    // The token of an earlier visit is kept: a browser's stray request for /favicon.ico is redirected here and must not
    // replace the cookie that the form already on screen was made with.
    const existing = readCookie(req.headers.cookie, flowCookie);
    const csrf =
      existing && /^[A-Za-z0-9_-]{20,64}$/.test(existing) ? existing : randomBytes(24).toString('base64url');
    return (
      reply
        .code(status)
        .header('Set-Cookie', flowCookieHeader(csrf, FLOW_TTL_MS / 1000))
        .header('Cache-Control', 'no-store')
        // The global `no-referrer` would make the browser send `Origin: null` with this form; same-origin keeps the real origin.
        .header('Referrer-Policy', 'same-origin')
        .type('text/html')
        .send(loginPage({ csrf, returnTo, error }))
    );
  };
  if (auth.mode === 'password') {
    const password = auth.password;
    // `application/x-www-form-urlencoded` is not parsed by default; only this form needs it, so the parser lives in a plugin
    // scope of its own that holds just this route (the API keeps refusing form bodies).
    void app.register(async (scope) => {
      scope.addContentTypeParser(
        'application/x-www-form-urlencoded',
        { parseAs: 'string', bodyLimit: 8192 },
        (_req, body, done) => {
          const fields: Record<string, string> = {};
          for (const [key, value] of new URLSearchParams(body as string)) fields[key] ??= value;
          done(null, fields);
        },
      );
      const formBody = z
        .object({
          csrf: z.string().max(100),
          password: z.string().max(MAX_PASSWORD_LENGTH),
          return_to: z.string().max(512).optional(),
        })
        .partial();

      scope.post('/auth/login', async (req, reply) => {
        if (req.headers.origin !== publicOrigin) {
          warn(req, 'csrf', `login without a valid Origin rejected (origin ${req.headers.origin ?? 'none'})`);
          return reply
            .code(403)
            .type('text/html')
            .send(
              errorPage(
                'Invalid request',
                'The sign-in request came from another site. Reload the page and try again.',
              ),
            );
        }
        const body = formBody.safeParse(req.body);
        const fields = body.success ? body.data : {};
        const returnTo = safeReturnTo(fields.return_to);
        const cookieToken = readCookie(req.headers.cookie, flowCookie);
        const tokenOk =
          !!cookieToken &&
          !!fields.csrf &&
          timingSafeEqual(tokenDigest(cookieToken), tokenDigest(fields.csrf));
        if (!tokenOk) {
          warn(req, 'csrf', 'login without a matching CSRF token rejected');
          return loginForm(req, reply, returnTo, 403, 'The form expired. Please try again.');
        }
        // Per client address. A client that rotates `X-Forwarded-For` escapes this count, which is fine: the gate below holds every
        // guess, from any number of addresses, to one per delay once failures pile up. (A limit per direct peer would lock
        // everybody out behind a proxy, so there is none.)
        if (!loginAllowed(req.ip)) {
          warn(req, 'login-rate', 'password attempts rate-limited');
          return reply
            .code(429)
            .header('Retry-After', String(LOGIN_WINDOW_MS / 1000))
            .type('text/html')
            .send(errorPage('Too many sign-in attempts', 'Please wait a few minutes and try again.'));
        }
        const outcome = await gate.verify(fields.password ?? '', password);
        if (outcome === 'busy') {
          warn(req, 'login-busy', 'password attempts queued up: rejecting more');
          return reply
            .code(429)
            .header('Retry-After', '60')
            .type('text/html')
            .send(errorPage('Too many sign-in attempts', 'Please wait a minute and try again.'));
        }
        if (outcome === 'bad') {
          warn(req, 'login-failed', 'password login failed');
          return loginForm(req, reply, returnTo, 401, 'Wrong password.');
        }
        const stale = readCookie(req.headers.cookie, sessionCookie);
        await retryBusy(() => sessions.destroy(stale));
        const cookie = await retryBusy(() => sessions.create(ADMIN_USER));
        return reply
          .header('Set-Cookie', [sessionCookieHeader(cookie, SESSION_TTL_MS / 1000), flowCookieHeader('', 0)])
          .redirect(returnTo, 302);
      });
    });
  }

  app.get('/auth/login', async (req, reply) => {
    if (auth.mode === 'password') {
      const query = loginQuery.safeParse(req.query);
      return loginForm(req, reply, query.success ? safeReturnTo(query.data.return_to) : '/');
    }
    if (auth.mode === 'proxy') return reply.redirect('/', 302);
    if (!client || !cfg) return reply.code(503).type('text/html').send(notConfiguredPage());
    const query = loginQuery.safeParse(req.query);
    if (!query.success) {
      return reply
        .code(400)
        .type('text/html')
        .send(errorPage('Invalid request', 'The sign-in request is malformed.'));
    }
    if (!loginAllowed(req.ip)) {
      warn(req, 'login-rate', 'sign-in starts rate-limited');
      return reply
        .code(429)
        .header('Retry-After', String(LOGIN_WINDOW_MS / 1000))
        .type('text/html')
        .send(errorPage('Too many sign-in attempts', 'Please wait a few minutes and try again.'));
    }
    const flow = newFlow();
    const browser = randomBytes(24).toString('base64url');
    await retryBusy(() => {
      db.prepare('DELETE FROM oidc_flows WHERE created_at < ?').run(now() - FLOW_TTL_MS);
      // Bounded: beyond the cap the oldest attempts are dropped.
      db.prepare(
        'DELETE FROM oidc_flows WHERE state IN (SELECT state FROM oidc_flows ORDER BY created_at DESC LIMIT -1 OFFSET ?)',
      ).run(MAX_OPEN_FLOWS - 1);
      db.prepare(
        'INSERT INTO oidc_flows (state, verifier, nonce, return_to, created_at, browser_hash) VALUES (?, ?, ?, ?, ?, ?)',
      ).run(
        flow.state,
        flow.verifier,
        flow.nonce,
        safeReturnTo(query.data.return_to),
        now(),
        sha256(browser),
      );
    });
    try {
      const location = await client.authorizationUrl({
        redirectUri: `${publicOrigin}/auth/callback`,
        ...flow,
      });
      return reply
        .header('Set-Cookie', flowCookieHeader(browser, FLOW_TTL_MS / 1000))
        .redirect(location, 302);
    } catch (error) {
      req.log.error(error, 'OIDC discovery or authorization URL failed');
      return reply
        .code(502)
        .type('text/html')
        .send(errorPage('Sign-in unavailable', 'The identity provider could not be reached.'));
    }
  });

  app.get(
    '/auth/callback',
    {
      // Whatever the outcome, the browser drops its flow cookie.
      onSend: async (_req, reply) => {
        const existing = [reply.getHeader('set-cookie')]
          .flat()
          .filter((c): c is string => typeof c === 'string');
        if (!existing.some((c) => c.startsWith(`${flowCookie}=`))) existing.push(flowCookieHeader('', 0));
        reply.header('Set-Cookie', existing);
      },
    },
    async (req, reply) => {
      if (!client || !cfg) return reply.code(503).type('text/html').send(notConfiguredPage());
      const parsed = callbackQuery.safeParse(req.query);
      if (!parsed.success) {
        warn(req, 'callback-malformed', 'callback with malformed query parameters rejected');
        return reply
          .code(400)
          .type('text/html')
          .send(errorPage('Invalid request', 'The sign-in response is malformed.'));
      }
      const query = parsed.data;
      const state = query.state;
      const flow = state
        ? (db
            .prepare(
              'SELECT verifier, nonce, return_to, created_at, browser_hash FROM oidc_flows WHERE state = ?',
            )
            .get(state) as
            | { verifier: string; nonce: string; return_to: string; created_at: number; browser_hash: string }
            | undefined)
        : undefined;
      // The flow row is single-use whatever happens next.
      if (state) await retryBusy(() => db.prepare('DELETE FROM oidc_flows WHERE state = ?').run(state));
      const invalid = (why: string) => {
        warn(req, `callback-${why}`, `callback rejected: ${why}`);
        return reply
          .code(400)
          .type('text/html')
          .send(
            errorPage(
              'Invalid sign-in state',
              'The sign-in link is unknown, expired or was not started in this browser.',
            ),
          );
      };
      if (!flow || now() - flow.created_at > FLOW_TTL_MS)
        return invalid(state ? 'unknown or expired state' : 'missing state');
      // The attempt must come back in the browser that started it.
      const browser = readCookie(req.headers.cookie, flowCookie);
      const given = Buffer.from(sha256(browser ?? ''));
      const expected = Buffer.from(flow.browser_hash);
      if (!browser || given.length !== expected.length || !timingSafeEqual(given, expected)) {
        return invalid('flow cookie missing or not matching');
      }
      if (query.error) {
        const code = /^[a-z_]{1,40}$/.test(query.error) ? query.error : 'unrecognised';
        warn(req, 'callback-idp-error', `identity provider returned error=${code}`);
        return reply
          .code(400)
          .type('text/html')
          .send(errorPage('Sign-in failed', 'The identity provider refused the sign-in.'));
      }
      let identity;
      try {
        identity = await client.exchange({
          callbackUrl: new URL(req.raw.url ?? '/', publicOrigin),
          state: state!,
          nonce: flow.nonce,
          verifier: flow.verifier,
        });
      } catch (error) {
        const info = oauthErrorInfo(error);
        req.log.warn(info, 'auth: OIDC code exchange failed');
        if (info.error === 'invalid_client' && !cfg.clientSecret) {
          req.log.warn(
            'auth: OIDC client is confidential but OIDC_CLIENT_SECRET is empty (the identity provider rejected a public client). ' +
              'Set OIDC_CLIENT_SECRET, or switch the OIDC client to public.',
          );
          return reply.code(503).type('text/html').send(misconfiguredPage());
        }
        return reply
          .code(400)
          .type('text/html')
          .send(errorPage('Sign-in failed', 'The sign-in could not be verified.'));
      }
      if (!isAllowed(identity.groups, cfg.allowedGroups)) {
        warn(req, 'group-denied', `login denied for ${identity.sub}: not in an allowed group`);
        return reply
          .code(403)
          .type('text/html')
          .send(forbiddenPage(identity.name ?? identity.email));
      }
      // A fresh login replaces any session this browser still holds.
      const stale = readCookie(req.headers.cookie, sessionCookie);
      await retryBusy(() => sessions.destroy(stale));
      const cookie = await retryBusy(() => sessions.create(identity));
      return reply
        .header('Set-Cookie', [sessionCookieHeader(cookie, SESSION_TTL_MS / 1000), flowCookieHeader('', 0)])
        .redirect(safeReturnTo(flow.return_to), 302);
    },
  );

  app.post('/auth/logout', async (req, reply) => {
    const cookie = readCookie(req.headers.cookie, sessionCookie);
    await retryBusy(() => sessions.destroy(cookie));
    // Behind a proxy the proxy owns the session: sign-out means going to its logout page.
    const next = auth.mode === 'proxy' && auth.proxy.logoutUrl ? auth.proxy.logoutUrl : '/';
    return reply.header('Set-Cookie', sessionCookieHeader('', 0)).redirect(next, 302);
  });

  return { sessions, mode: auth.mode, logoutUrl: auth.mode === 'proxy' ? auth.proxy.logoutUrl : '' };
}
