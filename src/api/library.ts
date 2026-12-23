import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { Db } from '../db/index.js';
import { createLibrary, decodeCursor, LIBRARY_SORTS } from '../library.js';
import type { Profile, Profiles } from '../settings/store.js';

const pageQuery = z.object({
  profile: z.string().max(40).optional(),
  state: z.enum(['preferred', 'fallback', 'unknown', 'none']).optional(),
  type: z.enum(['movie', 'series']).optional(),
  sort: z.enum(LIBRARY_SORTS).default('asked'),
  q: z.string().trim().max(100).optional(),
  cursor: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(240).default(48),
});

/** `/api/library`: the indexed titles of a profile as pages, releases and new trailers (session only, read only). */
export function registerLibraryApi(
  app: FastifyInstance,
  { db, profiles, publicUrl }: { db: Db; profiles: Profiles; publicUrl: string },
  options: { warmCaches?: boolean } = {},
) {
  const library = createLibrary(db, { publicUrl });
  if (options.warmCaches)
    setImmediate(() => {
      const first = profiles.list()[0];
      if (first) library.warm(first).catch(() => undefined);
    });

  function profileOf(wanted: string | undefined, reply: FastifyReply): Profile | undefined {
    const all = profiles.list();
    // An id that is gone (an old link, a deleted profile) shows the default profile.
    const profile = all.find((p) => p.id === wanted) ?? all[0];
    if (!profile) void reply.code(404).send({ error: 'no profile' });
    return profile;
  }
  const about = (p: Profile) => ({
    profile: { id: p.id, name: p.name, language: p.settings.preferredLanguage },
    profiles: profiles.list().map((x) => ({ id: x.id, name: x.name })),
  });

  app.get('/api/library', async (req, reply) => {
    const { profile: wanted, cursor, ...query } = pageQuery.parse(req.query);
    const profile = profileOf(wanted, reply);
    if (!profile) return reply;
    const position = cursor ? decodeCursor(cursor, query.sort) : undefined;
    if (cursor && !position)
      return reply
        .code(400)
        .send({ error: 'validation', issues: [{ path: 'cursor', message: 'is not a cursor of this sort' }] });
    return {
      ...about(profile),
      ...(await library.page(profile, { ...query, ...(position ? { cursor: position } : {}) })),
    };
  });

  app.get<{ Querystring: { profile?: string } }>('/api/library/releases', async (req, reply) => {
    const profile = profileOf(req.query.profile, reply);
    if (!profile) return reply;
    return { ...about(profile), ...(await library.releases(profile)) };
  });

  app.get<{ Querystring: { profile?: string } }>('/api/library/new-trailers', async (req, reply) => {
    const profile = profileOf(req.query.profile, reply);
    if (!profile) return reply;
    return { ...about(profile), ...(await library.newTrailers(profile)) };
  });
  return library;
}
