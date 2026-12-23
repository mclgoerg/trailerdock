/**
 * Routes of notifications, the watch switch and the Activity tab. Channel tokens and addresses are write-only: no answer
 * of this module carries one, and validation errors never repeat what was sent.
 */
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import { catalogRuns, hourStart } from '../catalog-runs.js';
import { retryBusy } from '../db/index.js';
import { createIndexReader } from '../indexer/store.js';
import { runsFor } from '../indexer/runs.js';
import { redactDeep } from '../log/redact.js';
import {
  addressProblem,
  CHANNEL_IDS,
  channelSchemas,
  createNotifications,
  EVENT_NAMES,
  type ChannelId,
} from '../notify/channels.js';
import { createWatchedTitles } from '../notify/watched.js';
import { coreProviders } from '../providers/tier.js';
import { parseImdbId } from '../resolve.js';
import { candidateKey } from '../selection/curation.js';
import { selectTrailers } from '../selection/select.js';
import { PROFILE_ID } from '../settings/store.js';
import type { Services } from '../services.js';
import { createTitleOverrides } from '../title-overrides.js';

/** Alerts and trailer events are kept at least this long; the Activity tab shows that window. */
const ACTIVITY_DAYS = 30;
const MAX_TRAILERS = 60;

const eventsBody = z.object(Object.fromEntries(EVENT_NAMES.map((n) => [n, z.boolean().optional()]))).strict();

const invalid = (reply: FastifyReply, path: string, message: string) =>
  reply.code(400).send({ error: 'validation', issues: [{ path, message }] });

export function registerNotifyRoutes(app: FastifyInstance, services: Services): void {
  const { profiles, registry, env, db, readDb } = services;
  const notifications = services.notifications;
  // Reads of the serving thread go through its read-only connection.
  const reads = createNotifications({ db: readDb, http: services.http, env });
  const indexReader = createIndexReader(readDb);
  const overridesRead = createTitleOverrides(readDb);
  const watchedRead = createWatchedTitles(readDb);
  const watchedWrite = createWatchedTitles(db);

  app.get('/api/notify', async () => reads.view());

  app.put<{ Params: { channel: string } }>('/api/notify/channels/:channel', async (req, reply) => {
    const id = req.params.channel as ChannelId;
    if (!CHANNEL_IDS.includes(id)) return reply.code(404).send({ error: 'not found' });
    if (id === 'telegram' && notifications.fromEnv)
      return reply.code(409).send({ error: 'managed by environment' });
    const body = channelSchemas[id].safeParse(req.body ?? {});
    if (!body.success) {
      const field = String(body.error.issues[0]?.path[0] ?? (id === 'telegram' ? 'token' : 'url'));
      const what: Record<string, string> = {
        token: 'not a bot token (digits, a colon, then the key)',
        chatId: 'a numeric chat ID or @channelname',
        url: 'an address is required',
      };
      return invalid(reply, field in what ? field : 'body', what[field] ?? 'unexpected field');
    }
    if ('url' in body.data) {
      const problem = addressProblem(body.data.url, env.OUTBOUND_ALLOWED_PRIVATE_HOSTS);
      if (problem) return invalid(reply, 'url', problem);
    }
    await retryBusy(() => notifications.save(id, body.data));
    return reply.code(204).send();
  });

  app.delete<{ Params: { channel: string } }>('/api/notify/channels/:channel', async (req, reply) => {
    const id = req.params.channel as ChannelId;
    if (!CHANNEL_IDS.includes(id)) return reply.code(404).send({ error: 'not found' });
    if (id === 'telegram' && notifications.fromEnv)
      return reply.code(409).send({ error: 'managed by environment' });
    await retryBusy(() => notifications.remove(id));
    return reply.code(204).send();
  });

  app.put('/api/notify/events', async (req, reply) => {
    const body = eventsBody.safeParse(req.body ?? {});
    if (!body.success) return invalid(reply, 'body', `expected ${EVENT_NAMES.join(', ')} as true or false`);
    await retryBusy(() => notifications.setEvents(body.data));
    return reply.code(204).send();
  });

  // ---- "Tell me about new trailers" ----
  app.route<{ Params: { type: string; imdbId: string }; Querystring: { profile?: string } }>({
    method: ['GET', 'PUT', 'DELETE'],
    url: '/api/watch/:type/:imdbId',
    handler: async (req, reply) => {
      const { type } = req.params;
      if (type !== 'movie' && type !== 'series') return invalid(reply, 'type', 'movie or series');
      const imdbId = parseImdbId(req.params.imdbId);
      if (!imdbId) return invalid(reply, 'imdbId', 'not an IMDb id');
      const profileId = req.query.profile ?? profiles.list()[0]!.id;
      const profile = PROFILE_ID.test(profileId) ? profiles.get(profileId) : undefined;
      if (!profile) return reply.code(404).send({ error: 'not found' });
      if (req.method === 'GET' || req.method === 'HEAD')
        return { watching: watchedRead.seen(profileId, imdbId, type) !== undefined };
      if (req.method === 'DELETE') {
        await retryBusy(() => watchedWrite.unwatch(profileId, imdbId, type));
        return reply.code(204).send();
      }
      // What is served today is not news: the same selection over the stored candidates, no upstream request.
      const { runs } = runsFor(profile.settings, type, indexReader.candidates(imdbId, type), registry);
      const served = selectTrailers(
        runs.flatMap((r) => r.outcome?.candidates ?? []),
        profile.settings,
        type,
        overridesRead.get(profileId, imdbId, type),
      ).selected.map((s) => candidateKey(s.candidate));
      await retryBusy(() => watchedWrite.watch(profileId, imdbId, type, served));
      return reply.code(204).send();
    },
  });

  // ---- Insights: Activity ----
  // `warm_run` rows are from a retired version; catalog runs have a row of their own.
  const alertRows = readDb.prepare(
    `SELECT id, ts, kind, key, title, body, state, last_error AS lastError FROM alerts
     WHERE ts >= ? AND kind NOT IN ('first_trailer', 'watched_trailer', 'catalog_run', 'warm_run', 'test')
     ORDER BY ts DESC, id DESC LIMIT 200`,
  );
  const events = readDb.prepare(
    'SELECT ts, imdb_id AS imdbId, type, title, kind, provider, source, detail FROM trailer_events WHERE ts >= ? ORDER BY ts DESC LIMIT 200',
  );
  const titleOf = readDb.prepare('SELECT title, year, poster FROM idx_titles WHERE imdb_id = ? AND type = ?');

  app.get('/api/activity', async () => {
    const since = Date.now() - ACTIVITY_DAYS * 86400_000;
    const alerts = (alertRows.all(since) as Record<string, unknown>[]).map((a) => ({
      ...a,
      lastError: a['lastError'] ?? undefined,
    }));
    // One row per title: the newest change.
    const seen = new Set<string>();
    const changes = (
      events.all(since) as {
        ts: number;
        imdbId: string;
        type: string;
        title: string | null;
        kind: string;
        provider: string | null;
        source: string | null;
        detail: string;
      }[]
    ).filter((e) => !seen.has(`${e.type}/${e.imdbId}`) && seen.add(`${e.type}/${e.imdbId}`));
    const trailers = changes.slice(0, MAX_TRAILERS).map((e) => {
      const t = titleOf.get(e.imdbId, e.type) as
        { title: string | null; year: string | null; poster: string | null } | undefined;
      return { ...e, title: t?.title ?? e.title, poster: t?.poster ?? null };
    });
    const runs = catalogRuns(readDb, ACTIVITY_DAYS);
    const last = runs.at(-1);
    const profile = profiles.list()[0]!;
    return redactDeep({
      profileId: profile.id,
      /** Sources whose failure holds an answer back; the others are optional. */
      core: [...coreProviders(profile.settings)],
      alerts,
      trailers,
      trailerTotal: changes.length,
      runs: {
        count: runs.length,
        last: last ? { at: hourStart(last.end), lookups: last.lookups, misses: last.misses } : null,
      },
    });
  });
}
