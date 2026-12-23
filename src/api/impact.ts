import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import {
  affectsTrailers,
  impactKey,
  unknownEffect,
  type ChangeResult,
  type ImpactState,
  type SourcesResult,
} from '../impact.js';
import type { Services } from '../services.js';
import { settingsSchema } from '../settings/schema.js';
import { PROFILE_ID } from '../settings/store.js';

const impactBody = z.object({ profileId: z.string().regex(PROFILE_ID), settings: z.unknown() }).strict();
const page = z.object({ offset: z.coerce.number().int().min(0).default(0) });
const PAGE = 60;
const EXAMPLES = 4;

/** A change pass lists every affected title: only counts and a few examples go with the state. */
function view(state: ImpactState) {
  const { result, ...rest } = state;
  if (!result) return rest;
  if (state.kind === 'sources') return { ...rest, result: result as SourcesResult };
  const { titles, ...counts } = result as ChangeResult;
  const withPoster = titles.filter((t) => t.poster);
  return {
    ...rest,
    result: {
      ...counts,
      changed: titles.length,
      examples: (withPoster.length >= EXAMPLES ? withPoster : titles).slice(0, EXAMPLES),
    },
  };
}

/** "What this change does" and "If turned off": the indexer thread computes, these routes start it and read its state. */
export function registerImpactApi(
  app: FastifyInstance,
  services: Services,
  assertProviders: (ids: string[]) => void,
): void {
  const { profiles, registry } = services;
  const notFound = (reply: FastifyReply) => reply.code(404).send({ error: 'not found' });

  app.post('/api/settings-impact', async (req, reply) => {
    const body = impactBody.parse(req.body ?? {});
    const profile = profiles.get(body.profileId);
    if (!profile) return notFound(reply);
    const draft = settingsSchema.parse(body.settings);
    assertProviders(draft.enabledProviders);
    const saved = profile.settings;
    if (!affectsTrailers(saved, draft)) return { status: 'unaffected' };
    const why = unknownEffect(saved, draft, registry);
    if (why) return { status: 'unknown', why };
    if (!services.index) return reply.code(503).send({ error: 'the indexer is not running' });
    const key = impactKey('change', profile.id, saved, draft);
    return view(services.index.impact.start({ kind: 'change', key, profileId: profile.id, saved, draft }));
  });

  app.get<{ Params: { key: string } }>('/api/settings-impact/:key', async (req, reply) => {
    const state = services.index?.impact.get(req.params.key);
    return state ? view(state) : notFound(reply);
  });

  app.delete<{ Params: { key: string } }>('/api/settings-impact/:key', async (req, reply) => {
    services.index?.impact.cancel(req.params.key);
    return reply.code(204).send();
  });

  app.get<{ Params: { key: string } }>('/api/settings-impact/:key/titles', async (req, reply) => {
    const state = services.index?.impact.get(req.params.key);
    if (state?.kind !== 'change' || !state.result) return notFound(reply);
    const { offset } = page.parse(req.query);
    const { titles } = state.result as ChangeResult;
    return { total: titles.length, items: titles.slice(offset, offset + PAGE) };
  });

  app.get<{ Querystring: { profile?: string } }>('/api/source-impact', async (req, reply) => {
    const id = req.query.profile;
    const profile = id && PROFILE_ID.test(id) ? profiles.get(id) : undefined;
    if (!profile) return notFound(reply);
    if (!services.index) return reply.code(503).send({ error: 'the indexer is not running' });
    const saved = profile.settings;
    const key = impactKey('sources', profile.id, saved);
    return view(services.index.impact.start({ kind: 'sources', key, profileId: profile.id, saved }));
  });
}
