import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { TrimError } from '../hls/masters.js';
import { PROFILE_ID } from '../settings/store.js';
import { DeferredError, parseImdbId } from '../resolve.js';
import type { Services } from '../services.js';
import { buildManifest } from './manifest.js';

const TOKEN = /^[A-Za-z0-9_-]{22}$/;
const HLS_SOURCE_TTL_SEC = 300;
const PLAY_EARLY_REFRESH_SEC = 60;

function cors(reply: FastifyReply): FastifyReply {
  return reply
    .header('Access-Control-Allow-Origin', '*')
    .header('Access-Control-Allow-Headers', '*')
    .header('Access-Control-Allow-Methods', 'GET, HEAD, OPTIONS');
}

/** Public addon routes: manifest, meta, stream, `/hls/:token.m3u8` and `/play/:token`. */
export function registerAddonRoutes(app: FastifyInstance, services: Services): void {
  const { profiles, resolver, tokens, hlsMasters, metrics } = services;
  // Whether an answer was a miss, for the performance baseline (read in the onResponse hook below).
  const missed = new WeakSet<object>();
  app.addHook('onResponse', async (req, reply) => {
    const route = req.routeOptions.url ?? '';
    if (route !== '/p/:profile/meta/:type/:file' && route !== '/p/:profile/stream/:type/:file') return;
    metrics.meta({ ms: reply.elapsedTime, status: reply.statusCode, miss: missed.has(req) });
  });

  app.options('/p/*', async (_req, reply) => cors(reply).code(204).send());
  app.options('/hls/*', async (_req, reply) => cors(reply).code(204).send());

  app.get<{ Params: { profile: string } }>('/p/:profile/manifest.json', async (req, reply) => {
    const profile = PROFILE_ID.test(req.params.profile) ? profiles.get(req.params.profile) : undefined;
    if (!profile) return cors(reply).code(404).send({ error: 'unknown profile' });
    return cors(reply).header('Cache-Control', 'public, max-age=3600').send(buildManifest(profile.settings));
  });

  async function answer(
    req: FastifyRequest<{ Params: { profile: string; type: string; file: string } }>,
    reply: FastifyReply,
    resource: 'meta' | 'stream',
  ) {
    const { profile: profileId, type, file } = req.params;
    const imdbId = file.endsWith('.json') ? parseImdbId(decodeURIComponent(file.slice(0, -5))) : null;
    if (!PROFILE_ID.test(profileId) || (type !== 'movie' && type !== 'series') || !imdbId) {
      return cors(reply).code(404).send({ error: 'not found' });
    }
    const profile = profiles.get(profileId);
    if (!profile) return cors(reply).code(404).send({ error: 'unknown profile' });
    if (resource === 'stream' && !profile.settings.output.streamResource) {
      return cors(reply).code(404).send({ error: 'stream resource is not enabled for this profile' });
    }
    // The local index only. Always a 200; a miss is an empty list and a note for the indexer.
    const served = services.indexAnswers!.serve(profile, imdbId, type);
    if (served.miss) missed.add(req);
    cors(reply).header('Cache-Control', served.cacheControl).header('X-Index', served.from);
    const entries = served.items.map(({ title, url, thumbnail, description }) => ({
      title,
      url,
      ...(thumbnail ? { thumbnail } : {}),
      ...(description ? { description } : {}),
    }));
    if (resource === 'stream') return reply.send({ streams: entries });
    return reply.send({
      meta: {
        id: imdbId,
        type,
        name: served.name,
        // Never a ytId: AIOMetadata would turn it into a YouTube link that opens the YouTube app.
        trailerStreams: entries,
        ...(profile.settings.output.links
          ? { links: entries.map((i) => ({ trailers: i.url, provider: i.title })) }
          : {}),
      },
    });
  }

  app.get<{ Params: { profile: string; type: string; file: string } }>(
    '/p/:profile/meta/:type/:file',
    (req, reply) => answer(req, reply, 'meta'),
  );
  app.get<{ Params: { profile: string; type: string; file: string } }>(
    '/p/:profile/stream/:type/:file',
    (req, reply) => answer(req, reply, 'stream'),
  );

  app.get<{ Params: { file: string } }>('/hls/:file', async (req, reply) => {
    const token = req.params.file.replace(/\.m3u8$/, '');
    if (!req.params.file.endsWith('.m3u8') || !TOKEN.test(token))
      return cors(reply).code(404).send('not found');
    const payload = tokens.resolve('hls', token);
    if (!payload) return cors(reply).code(404).send('not found');
    let playlist: string;
    try {
      playlist = (await hlsMasters.get(token, payload)).value;
    } catch (error) {
      if (error instanceof TrimError) {
        if (error.status === 404) app.log.info(`hls ${token} ${payload.imdbId} ${error.message}`);
        return cors(reply).code(error.status).send(error.message);
      }
      return cors(reply).code(502).send('source master unavailable');
    }
    return cors(reply)
      .header('Content-Type', 'application/vnd.apple.mpegurl')
      .header('Cache-Control', `public, max-age=${HLS_SOURCE_TTL_SEC}`)
      .send(playlist);
  });

  app.get<{ Params: { token: string } }>('/play/:token', async (req, reply) => {
    if (!TOKEN.test(req.params.token)) return reply.code(404).send('not found');
    const payload = tokens.resolve('play', req.params.token);
    if (!payload) return reply.code(404).send('not found');
    let candidate;
    try {
      candidate = await resolver.findCandidate(payload);
      // Re-resolve past the cache when the cached link is about to expire.
      if (candidate?.expiresAt && candidate.expiresAt - Date.now() / 1000 < PLAY_EARLY_REFRESH_SEC) {
        candidate = (await resolver.findCandidate(payload, { fresh: true })) ?? candidate;
      }
    } catch (error) {
      // The source's host is paused or busy and nothing is cached: not a missing trailer, try again shortly.
      if (!(error instanceof DeferredError)) throw error;
      return reply.code(503).header('Retry-After', '30').send('source temporarily unavailable');
    }
    if (!candidate?.url) return reply.code(404).send('not found');
    app.log.info(`play ${req.params.token} ${payload.imdbId} -> ${candidate.providerId}`);
    return reply.header('Cache-Control', 'no-store').redirect(candidate.url, 302);
  });
}
