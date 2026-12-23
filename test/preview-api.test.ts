import { afterEach, describe, expect, it } from 'vitest';
import { createApiHarness } from './helpers/config-api.js';
import type { Candidate } from '../src/providers/types.js';

const t = createApiHarness();
afterEach(t.close);

const NOW = Date.now();
const mp4 = (providerId: string, lang: string): Candidate => ({
  id: `${providerId}-${lang}`,
  providerId,
  kind: 'trailer',
  url: `https://cdn.example/${providerId}/${lang}.mp4`,
  container: 'mp4',
  height: 1080,
  audio: [{ lang, evidence: 'label' }],
});

function seed(world: Awaited<ReturnType<typeof t.open>>, imdbId: string, type = 'movie') {
  const outcome = (candidates: Candidate[]) =>
    JSON.stringify({
      status: candidates.length ? 'ok' : 'empty',
      candidates,
      durationMs: 1,
      notes: [],
      at: NOW,
    });
  const db = world.services.db;
  db.prepare(
    'INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(imdbId, type, 'webedia', 'de-DE', outcome([mp4('webedia', 'de')]), NOW);
  db.prepare(
    'INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(imdbId, type, 'apple-tv', 'de-DE,en', outcome([mp4('apple-tv', 'en')]), NOW);
  db.prepare(
    'INSERT INTO idx_titles (imdb_id, type, title, first_seen, indexed_at) VALUES (?, ?, ?, ?, ?)',
  ).run(imdbId, type, 'Seeded Title', NOW, NOW);
}

describe('POST /api/preview (dry run)', () => {
  it('selects from the stored candidates with unsaved settings, and writes nothing', async () => {
    const world = await t.open();
    seed(world, 'tt0000101');
    const count = () =>
      Number((world.services.db.prepare('SELECT COUNT(*) AS n FROM idx_answers').get() as { n: number }).n);
    const before = count();
    const calls = world.fake.calls.length;
    const saved = (await t.api('GET', `/api/profiles/${world.profileId}`)).body.settings;

    // Saved settings: Filmstarts has the German trailer.
    const plain = await t.api('POST', '/api/preview', { imdbId: 'tt0000101', type: 'movie' });
    expect(plain.res.statusCode).toBe(200);
    expect(plain.body).toMatchObject({
      indexed: true,
      type: 'movie',
      title: 'Seeded Title',
      result: 'preferred',
    });
    expect(plain.body.items).toHaveLength(1);
    expect(plain.body.items[0]).toMatch(/webedia|Filmstarts/i);

    // Unsaved: Filmstarts switched off, fallback on: only the English Apple trailer is left.
    const trial = await t.api('POST', '/api/preview', {
      imdbId: 'tt0000101',
      settings: { ...saved, enabledProviders: ['apple-tv'], fallbackEnabled: true },
    });
    expect(trial.body.result).toBe('fallback');
    expect(trial.body.items).toHaveLength(1);

    expect(count()).toBe(before);
    // No provider, id or image request: the selection runs over what the index stores.
    expect(world.fake.calls.length).toBe(calls);
    expect((await t.api('GET', `/api/profiles/${world.profileId}`)).body.settings).toEqual(saved);
  });

  it('finds the type by itself, says when a title is not indexed, and validates', async () => {
    const world = await t.open();
    seed(world, 'tt0000102', 'series');
    expect((await t.api('POST', '/api/preview', { imdbId: 'tt0000102' })).body).toMatchObject({
      indexed: true,
      type: 'series',
    });
    const none = await t.api('POST', '/api/preview', { imdbId: 'tt0000999' });
    expect(none.body).toMatchObject({ indexed: false, items: [] });
    expect((await t.api('POST', '/api/preview', { imdbId: 'nope' })).res.statusCode).toBe(400);
    expect(
      (await t.api('POST', '/api/preview', { imdbId: 'tt0000102', settings: { enabledProviders: ['x'] } }))
        .res.statusCode,
    ).toBe(400);
  });

  it('works for a profile the environment manages (it saves nothing)', async () => {
    const world = await t.open({ PROFILE_LANGUAGE: 'de-DE' });
    seed(world, 'tt0000103');
    const res = await t.api('POST', '/api/preview', { imdbId: 'tt0000103', type: 'movie' });
    expect(res.res.statusCode).toBe(200);
    expect(res.body.indexed).toBe(true);
  });
});

describe('lookup from the dry run', () => {
  it('POST /api/resolve looks the title up for the given profile, not the first one', async () => {
    const world = await t.open();
    const second = (await t.api('POST', '/api/profiles', { name: 'second' })).body.id as string;
    expect(second).not.toBe(world.profileId);
    const { body } = await t.api('POST', '/api/resolve', {
      imdbId: 'tt16311594',
      type: 'movie',
      profileId: second,
    });
    expect(body.profileId).toBe(second);
    expect(
      (await t.api('POST', '/api/resolve', { imdbId: 'tt16311594', type: 'movie' })).body.profileId,
    ).toBe(world.profileId);
  });
});

describe('Settings and Connect numbers', () => {
  it('GET /api/provider-stats lists what each source supports for a language', async () => {
    await t.open();
    const { res, body } = await t.api('GET', '/api/provider-stats?language=de-DE');
    expect(res.statusCode).toBe(200);
    const by = Object.fromEntries(body.providers.map((p: { id: string }) => [p.id, p]));
    expect(by['itunes'].types).toEqual(['movie']);
    expect(by['apple-tv'].types).toEqual(['movie', 'series']);
    expect((await t.api('GET', '/api/provider-stats?language=%00')).res.statusCode).toBe(400);
  });

  it('GET /api/connect: no request yet is null, then the last request of the index', async () => {
    const world = await t.open();
    expect((await t.api('GET', '/api/connect')).body).toMatchObject({ lastRequestAt: null, answers24h: 0 });
    seed(world, 'tt0000104');
    world.services.db.prepare('UPDATE idx_titles SET last_requested = ?').run(NOW);
    expect((await t.api('GET', '/api/connect')).body.lastRequestAt).toBe(NOW);
    // The newest request time is read through an index, not a scan of the whole table on the serving thread.
    const plan = world.services.db
      .prepare('EXPLAIN QUERY PLAN SELECT MAX(last_requested) FROM idx_titles')
      .all() as { detail: string }[];
    expect(plan.map((r) => r.detail).join(' ')).toContain('idx_titles_last_requested');
  });
});
