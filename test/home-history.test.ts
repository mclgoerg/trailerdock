import { afterEach, describe, expect, it } from 'vitest';
import { createApiHarness } from './helpers/config-api.js';
import {
  countOf,
  dayLabel,
  groupByTitle,
  groupRepeats,
  percentOf,
  resultCounts,
  sparkHeights,
} from '../web/src/lib/home.js';

const t = createApiHarness();
afterEach(t.close);

const NOON = new Date(2026, 11, 22, 12, 0, 0).getTime();
const HOUR = 3600_000;
const req = (id: string, ts: number, imdbId: string, result = 'none', profileId = 'p') => ({
  id,
  ts,
  imdbId,
  result,
  profileId,
  type: 'movie',
});

describe('Home helpers', () => {
  it('computes percentages, plurals and sparkline heights', () => {
    expect(percentOf(8704, 12691)).toBe(69);
    expect(percentOf(0, 0)).toBeNull();
    expect(countOf(1, 'title')).toBe('1 title');
    expect(countOf(12691, 'title')).toBe('12,691 titles');
    expect(sparkHeights([0, 5, 10])).toEqual([4, 50, 100]);
    expect(sparkHeights([0, 0])).toEqual([4, 4]);
    expect(sparkHeights([])).toEqual([]);
  });

  it('keeps the newest request per title and counts how often it was asked', () => {
    const rows = [
      { imdbId: 'tt1', id: 'new' },
      { imdbId: 'tt2', id: 'b' },
      { imdbId: 'tt1', id: 'old' },
    ];
    expect(groupByTitle(rows, { tt1: 5 })).toEqual([
      { imdbId: 'tt1', id: 'new', asked: 5 },
      { imdbId: 'tt2', id: 'b', asked: 1 },
    ]);
  });
});

describe('History helpers', () => {
  it('labels the local day', () => {
    expect(dayLabel(NOON, NOON)).toBe('Today');
    expect(dayLabel(NOON - 24 * HOUR, NOON)).toBe('Yesterday');
    expect(dayLabel(NOON - 72 * HOUR, NOON, 'en-US')).toBe('Saturday, Dec 19');
  });

  it('groups the same day, title, profile and result; keeps the newest row and the first time', () => {
    const items = [
      req('a', NOON - HOUR, 'tt1'),
      req('b', NOON - 2 * HOUR, 'tt2'),
      req('c', NOON - 3 * HOUR, 'tt1'),
      req('d', NOON - 4 * HOUR, 'tt1', 'fallback'),
      req('e', NOON - 5 * HOUR, 'tt1', 'none', 'other'),
      req('f', NOON - 30 * HOUR, 'tt1'),
    ];
    const grouped = groupRepeats(items, true, NOON);
    expect(grouped.map((g) => [g.r.id, g.n, g.day])).toEqual([
      ['a', 2, 'Today'],
      ['b', 1, 'Today'],
      ['d', 1, 'Today'],
      ['e', 1, 'Today'],
      ['f', 1, 'Yesterday'],
    ]);
    expect(grouped[0]!.first).toBe(NOON - 3 * HOUR);
    expect(groupRepeats(items, false, NOON)).toHaveLength(6);
  });

  it('maps the stats counts to the result filters', () => {
    expect(
      resultCounts({
        total: 10,
        preferred: 5,
        fallbacks: 2,
        misses: 1,
        youtubeOnly: 1,
        providerErrors: 1,
        partial: 0,
      }),
    ).toEqual({
      '': 10,
      preferred: 5,
      fallback: 2,
      none: 1,
      'provider-error': 1,
      'youtube-only': 1,
      partial: 0,
    });
  });
});

describe('GET /api/home', () => {
  it('reads the index for the default profile: counts, new trailers with a stream, grouped asks', async () => {
    const world = await t.open();
    const { db, trailerEvents } = world.services;
    const answer = db.prepare(
      "INSERT INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, reason, trailers, built_at, fresh_until) VALUES (?, ?, 'movie', 'f', ?, ?, '', ?, 1, 2)",
    );
    const body = JSON.stringify({
      name: 'x',
      items: [{ title: 'Trailer · DE · 1080p', url: 'https://td.example/play/abc' }],
    });
    answer.run(world.profileId, 'tt0000001', body, 'preferred', 1);
    answer.run(world.profileId, 'tt0000002', JSON.stringify({ name: 'x', items: [] }), 'none', 0);
    answer.run('someone-else', 'tt0000003', body, 'preferred', 1);
    trailerEvents.record({
      imdbId: 'tt0000002',
      type: 'movie',
      title: 'No stream',
      kind: 'new_candidate',
      detail: 'd',
    });
    trailerEvents.record({
      imdbId: 'tt0000001',
      type: 'movie',
      title: 'Has stream',
      kind: 'new_candidate',
      provider: 'apple-tv',
      detail: 'd',
    });

    const { res, body: home } = await t.api('GET', '/api/home');
    expect(res.statusCode).toBe(200);
    expect(home.profile).toMatchObject({ id: world.profileId, language: 'de-DE' });
    expect(home.index).toMatchObject({ answers: 2, withTrailers: 1, preferred: 1 });
    expect(home.newTrailers.map((n: { imdbId: string }) => n.imdbId)).toEqual(['tt0000001', 'tt0000002']);
    expect(home.newTrailers[0].stream).toEqual({
      title: 'Trailer · DE · 1080p',
      url: 'https://td.example/play/abc',
    });
    expect(home.newTrailers[1]).not.toHaveProperty('stream');
    expect(home.aiometadata).toMatchObject({ answers: 0, hours: expect.any(Array) });
    expect(home.meta).toMatchObject({ non200: 0 });
    expect(home.asked).toEqual({});
  });

  it('counts the asks without the preferred result and rejects an unknown profile', async () => {
    const world = await t.open();
    await world.app.inject(`${world.base}/meta/movie/tt16311594.json`);
    const { body: home } = await t.api('GET', '/api/home');
    expect(home.asked).toEqual({});
    expect((await t.api('GET', '/api/home?profile=nope')).res.statusCode).toBe(404);
  });
});
