import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { retryBusy } from '../db/index.js';
import { createIndexReader } from '../indexer/store.js';
import { redactDeep } from '../log/redact.js';
import { parseImdbId } from '../resolve.js';
import { candidateKey } from '../selection/curation.js';
import type { Services } from '../services.js';
import { PROFILE_ID } from '../settings/store.js';
import { createTitleMarks, TITLE_MARKS } from '../title-marks.js';
import { CANDIDATE_KEY, createTitleOverrides } from '../title-overrides.js';
import { createTitlePage } from '../title-page.js';

const titleType = z.enum(['movie', 'series']);
const markBody = z.object({ key: z.string().regex(CANDIDATE_KEY), mark: z.enum(TITLE_MARKS) }).strict();
const refreshBody = z.object({ profileId: z.string().regex(PROFILE_ID) }).strict();

const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' });

/** The title page's routes: what it shows, "Refresh now" and the per-trailer marks. */
export function registerTitleRoutes(
  app: FastifyInstance,
  services: Services,
  /** A mark changes a title's answer: cached lists of the profile are read again. */
  changed: (profileId: string) => void,
): void {
  const { profiles } = services;
  const page = createTitlePage(services.readDb, services.registry);
  const reader = createIndexReader(services.readDb);
  const overrides = createTitleOverrides(services.readDb);
  const marks = createTitleMarks(services.db);
  const overridesWrite = createTitleOverrides(services.db);

  app.get<{ Params: { type: string; imdbId: string }; Querystring: { profile?: string } }>(
    '/api/title/:type/:imdbId',
    async (req, reply) => {
      const type = titleType.parse(req.params.type);
      const imdbId = parseImdbId(req.params.imdbId);
      const wanted = req.query.profile;
      const list = profiles.list();
      const profile = wanted ? list.find((p) => p.id === wanted) : list[0];
      if (!imdbId || !profile) return notFound(reply);
      return redactDeep({
        ...page.get(profile, imdbId, type, overrides.get(profile.id, imdbId, type)),
        profiles: list.map((p) => ({ id: p.id, name: p.name })),
      });
    },
  );

  /** Asks the sources again as a click would (answers that are still fresh in the provider cache are not asked twice). */
  app.post<{ Params: { type: string; imdbId: string } }>(
    '/api/title/:type/:imdbId/refresh',
    async (req, reply) => {
      const type = titleType.parse(req.params.type);
      const imdbId = parseImdbId(req.params.imdbId);
      const { profileId } = refreshBody.parse(req.body ?? {});
      if (!imdbId || !profiles.get(profileId)) return notFound(reply);
      services.index?.refetch(imdbId, type, profileId);
      return reply.code(202).send({ queued: true });
    },
  );

  for (const method of ['PUT', 'DELETE'] as const) {
    app.route<{ Params: { profileId: string; type: string; imdbId: string } }>({
      method,
      url: '/api/title-marks/:profileId/:type/:imdbId',
      handler: async (req, reply) => {
        const type = titleType.parse(req.params.type);
        const imdbId = parseImdbId(req.params.imdbId);
        const { profileId } = req.params;
        const body = markBody.parse(method === 'PUT' ? (req.body ?? {}) : req.query);
        if (!imdbId || !profiles.get(profileId)) return notFound(reply);
        if (method === 'DELETE') {
          await retryBusy(() => marks.remove(profileId, imdbId, type, body.key, body.mark));
        } else {
          const playable = reader
            .candidates(imdbId, type)
            .some((r) => r.outcome.candidates.some((c) => c.url && candidateKey(c) === body.key));
          if (!playable)
            return reply.code(400).send({
              error: 'validation',
              issues: [{ path: 'key', message: 'not a playable trailer of this title' }],
            });
          const ok = await retryBusy(() => {
            if (!marks.set(profileId, imdbId, type, body.key, body.mark)) return false;
            // Using a trailer takes its hide and "not this title" away, so they never disagree; a refused one keeps them.
            if (body.mark === 'use') {
              overridesWrite.remove(profileId, imdbId, type, 'hide', body.key);
              marks.remove(profileId, imdbId, type, body.key, 'wrong-title');
            }
            return true;
          });
          if (!ok) return reply.code(409).send({ error: 'too many marked trailers' });
        }
        services.index?.titleChanged(profileId, imdbId, type);
        changed(profileId);
        return reply.code(204).send();
      },
    });
  }
}
