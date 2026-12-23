import Fastify, { LogController, type FastifyInstance } from 'fastify';
import { stdSerializers } from 'pino';
import { redactText } from './log/redact.js';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import fastifyStatic from '@fastify/static';
import { registerApi } from './api/routes.js';
import { registerAddonRoutes } from './addon/routes.js';
import { registerAuth } from './auth/plugin.js';
import type { OidcClient } from './auth/oidc.js';
import type { Env } from './config/env.js';
import { startIndexClient } from './indexer/client.js';
import { createIndexAnswers } from './indexer/serve.js';
import { createTitleOverrides } from './title-overrides.js';
import { createIndexReader } from './indexer/store.js';
import { createServices, type ServiceOptions, type Services } from './services.js';

/**
 * Which peers may set `X-Forwarded-For`. A comma-separated list of addresses/CIDRs is preferred: only a peer inside it
 * is believed, so a client that reaches the container directly cannot spoof its address. A number trusts that many
 * proxy hops counted from the socket (the plain numeric option of Fastify does not do this reliably, hence the
 * function). `false` trusts nobody. A blanket `true` is mapped to one hop.
 */
export function parseTrustProxy(
  value: string,
): boolean | string[] | ((address: string, hop: number) => boolean) {
  const v = value.trim();
  if (/^\d+$/.test(v)) {
    const hops = Number(v);
    return (_address, hop) => hop < hops;
  }
  if (v === 'false' || v === '') return false;
  if (v === 'true') return (_address, hop) => hop < 1;
  return v
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);
}

/** The built SPA loads only its own script and style files; posters and the inline player reach any https host. No framing. */
export const UI_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data:",
  // hls.js fetches playlists and segments from the trailer hosts; the player (blob: for MSE) plays them.
  "connect-src 'self' https:",
  "media-src 'self' https: blob:",
  "font-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join('; ');

export interface App {
  app: FastifyInstance;
  services: Services;
}

export function buildApp(
  env: Env,
  options: Omit<ServiceOptions, 'logLine'> & {
    logStream?: { write(chunk: string): void };
    /** Test hook: replaces the openid-client wrapper. */
    oidc?: OidcClient;
    /** Test hook: the wait of the global login throttle. */
    sleep?: (ms: number) => Promise<void>;
    /** Directory of the built web UI; defaults to `web/dist` next to `src`/`dist`. */
    webRoot?: string;
    /** Fills the slow UI caches (provider health, index counts) right after start, so the first visit does not pay for cold pages. */
    warmCaches?: boolean;
  } = {},
): App {
  const app = Fastify({
    logger: {
      level: env.LOG_LEVEL,
      ...(options.logStream ? { stream: options.logStream } : {}),
      // Nothing secret reaches stdout: free text, error messages and stacks pass through the redaction.
      hooks: {
        logMethod(args, method) {
          method.apply(
            this,
            args.map((a) => {
              if (typeof a === 'string') return redactText(a);
              if (a instanceof Error) {
                // pino derives `msg` from the error itself, so hand it a redacted copy.
                const copy = new Error(redactText(a.message));
                copy.name = a.name;
                copy.stack = redactText(a.stack ?? '');
                return copy;
              }
              return a;
            }) as never,
          );
        },
      },
      serializers: {
        err: (error: Error) => {
          const e = stdSerializers.err(error);
          return { ...e, message: redactText(e.message), stack: redactText(e.stack ?? '') };
        },
      },
    },
    trustProxy: parseTrustProxy(env.TRUST_PROXY),
    // The decision log is the useful output; per-request lines (and the 30 s health check) would drown it, and the
    // request URL of /auth/callback carries a one-time code that must not reach the log.
    logController: new LogController({ disableRequestLogging: true }),
  });
  // The decision log goes to stdout at info level, so Dozzle shows it.
  const services = createServices(env, { ...options, logLine: (line) => app.log.info(line) });
  // The request path reads the local index only; the indexer (worker thread) fetches, publishes and writes.
  const client = startIndexClient(services, {
    log: (line) => app.log.info(line),
    warmRun: () => services.metrics.warmRun(),
  });
  services.index = client;
  services.useMetricsSink(client.sendMetrics);
  // Env/file-managed profiles were written at start: the indexer re-checks those whose values changed.
  for (const warning of services.managed.warnings) app.log.warn(warning);
  for (const id of services.managed.changed) client.profileChanged(id);
  for (const o of services.managed.changedOverrides)
    client.refetch(o.imdbId, o.kind === 'show' ? 'series' : 'movie');
  services.indexAnswers = createIndexAnswers({
    reader: createIndexReader(services.readDb),
    registry: services.registry,
    tokens: services.tokens,
    publicUrl: env.PUBLIC_URL,
    notes: client.notes,
    overrides: createTitleOverrides(services.readDb).get,
    warmRun: () => services.metrics.warmRun(),
  });
  const https = env.PUBLIC_URL.startsWith('https://');
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    if (!reply.hasHeader('Referrer-Policy')) reply.header('Referrer-Policy', 'no-referrer');
    if (https) reply.header('Strict-Transport-Security', 'max-age=31536000');
    // Addon routes are fetched by other apps (CORS `*`) and serve playlists/JSON; the rest is the UI and its API.
    if (!/^\/(p|hls|play)\//.test(req.url)) {
      reply.header('Content-Security-Policy', UI_CSP);
      reply.header('X-Frame-Options', 'DENY');
    }
    return payload;
  });
  app.get('/health', async () => ({ status: 'ok' }));
  // The auth hook is registered before every route that it must guard. Without a UI there is nothing to sign in to.
  const auth = env.UI_ENABLED
    ? registerAuth(app, { env, db: services.db, oidc: options.oidc, sleep: options.sleep })
    : undefined;
  registerAddonRoutes(app, services);
  if (auth) registerApi(app, services, auth, { warmCaches: options.warmCaches });
  else app.log.info('UI disabled: only addon routes are served');

  const webRoot = options.webRoot ?? fileURLToPath(new URL('../web/dist/', import.meta.url));
  if (!auth) {
    // Headless: the addon routes, /health and nothing else (no API, no SPA, no /auth).
    app.setNotFoundHandler(async (_req, reply) => reply.code(404).send({ error: 'not found' }));
  } else if (existsSync(webRoot)) {
    void app.register(fastifyStatic, { root: webRoot, wildcard: false, index: ['index.html'] });
    // Single-page app: unknown GET paths (outside the API and the addon routes) get the shell.
    app.setNotFoundHandler(async (req, reply) => {
      const path = req.raw.url?.split('?')[0] ?? '/';
      if (
        req.method === 'GET' &&
        !path.startsWith('/api/') &&
        !path.startsWith('/hls/') &&
        !path.startsWith('/p/')
      ) {
        return reply.type('text/html').sendFile('index.html');
      }
      return reply.code(404).send({ error: 'not found' });
    });
  }
  // What a stall was doing: routes by their time (the metrics name the slowest ones in a stall line), timers by name.
  app.addHook('onResponse', async (req, reply) => {
    services.metrics.note(`${req.method} ${req.routeOptions.url ?? 'unmatched'}`, reply.elapsedTime);
  });
  const sweep = setInterval(
    services.metrics.timed('sessions purge', () => {
      try {
        auth?.sessions.purgeExpired();
      } catch {
        // a locked database: the next hour
      }
    }),
    3600_000,
  );
  sweep.unref();
  // `/hls` and `/play` only remember which tokens were used; the indexer thread writes `last_used` in batches.
  const touches = setInterval(
    services.metrics.timed('token touches', () => {
      const ids = services.tokens.takeTouched();
      if (ids.length) client.touchTokens(ids);
    }),
    30_000,
  );
  touches.unref();
  app.addHook('onClose', async () => {
    clearInterval(touches);
    await services.index?.stop();
    if (services.readDb !== services.db) services.readDb.close();
    services.db.close();
  });
  return { app, services };
}
