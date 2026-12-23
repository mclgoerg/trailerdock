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

  it('keeps the newest request per profile, title and type and counts the asks of the asked profile', () => {
    const rows = [
      { imdbId: 'tt1', type: 'movie', profileName: 'a', id: 'new' },
      { imdbId: 'tt2', type: 'movie', profileName: 'a', id: 'b' },
      { imdbId: 'tt1', type: 'movie', profileName: 'a', id: 'old' },
      { imdbId: 'tt1', type: 'movie', profileName: 'other', id: 'o' },
      { imdbId: 'tt1', type: 'series', profileName: 'a', id: 's' },
    ];
    const asked = [{ imdbId: 'tt1', type: 'movie', n: 5 }];
    expect(groupByTitle(rows, asked, 'a').map((r) => [r.id, r.asked])).toEqual([
      ['new', 5],
      ['b', 1],
      ['o', 1],
      ['s', 1],
    ]);
  });

  it('fills the hourly sparkline slots from the server, zeros included', () => {
    expect(sparkHeights([0, 3, 0, 6])).toEqual([4, 50, 4, 100]);
  });
});

describe('History helpers', () => {
  it('labels the local day', () => {
    expect(dayLabel(NOON, NOON)).toBe('Today');
    expect(dayLabel(NOON - 24 * HOUR, NOON)).toBe('Yesterday');
    // Calendar days, not 24-hour steps: early on a day after a 25-hour day, 24 h back is still the day before.
    const early = new Date(2026, 9, 26, 0, 30).getTime();
    expect(dayLabel(new Date(2026, 9, 25, 12).getTime(), early)).toBe('Yesterday');
    expect(dayLabel(new Date(2026, 9, 24, 23, 30).getTime(), early)).not.toBe('Yesterday');
    expect(dayLabel(NOON - 72 * HOUR, NOON)).toBe('Saturday, Dec 19');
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
      'language-unknown': 0,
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
    expect(home.asked).toEqual([]);
  });

  it('counts the asks per title and profile, leaves out preferred results, and fills 24 hourly slots', async () => {
    const world = await t.open();
    const { db } = world.services;
    const insert = db.prepare(
      "INSERT INTO requests (id, ts, profile_id, imdb_id, type, result, settings, providers, output, log, queued) VALUES (?, ?, ?, ?, ?, ?, '{}', '[]', '{}', '', 0)",
    );
    const now = Date.now();
    insert.run('r1', now - 1000, world.profileId, 'tt0000001', 'movie', 'none');
    insert.run('r2', now - 2000, world.profileId, 'tt0000001', 'movie', 'none');
    insert.run('r3', now - 3000, world.profileId, 'tt0000001', 'movie', 'fallback');
    insert.run('r4', now - 4000, world.profileId, 'tt0000001', 'movie', 'preferred');
    insert.run('r5', now - 5000, world.profileId, 'tt0000002', 'series', 'none');
    insert.run('r6', now - 6000, 'other-profile', 'tt0000001', 'movie', 'none');
    insert.run('r7', now - 40 * 3600_000, world.profileId, 'tt0000002', 'series', 'none');
    const { body: home } = await t.api('GET', '/api/home');
    expect(home.asked).toEqual([
      { imdbId: 'tt0000001', type: 'movie', n: 3 },
      { imdbId: 'tt0000002', type: 'series', n: 1 },
    ]);
    expect(home.aiometadata.hours).toHaveLength(24);
    expect(home.aiometadata.hours.every((h: { answers: number }) => h.answers === 0)).toBe(true);
    expect((await t.api('GET', '/api/home?profile=nope')).res.statusCode).toBe(404);
  });

  it('tells the player the container of a stream: HLS from the URL, others from the stored candidate', async () => {
    const world = await t.open();
    const { db, trailerEvents } = world.services;
    const answer = db.prepare(
      "INSERT INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, reason, trailers, built_at, fresh_until) VALUES (?, ?, 'movie', 'f', ?, 'preferred', '', 1, 1, 2)",
    );
    const items = (url: string) => JSON.stringify({ name: 'x', items: [{ title: 't', url }] });
    answer.run(world.profileId, 'tt0000001', items('https://td.example/hls/abcdefabcdefabcdefabcd.m3u8'));
    answer.run(world.profileId, 'tt0000002', items('https://td.example/play/playtoken0123456789ab'));
    db.prepare(
      "INSERT INTO tokens (id, kind, payload, created_at, last_used) VALUES (?, 'play', ?, 1, 1)",
    ).run('playtoken0123456789ab', JSON.stringify({ providerId: 'plex', candidateId: 'c1' }));
    db.prepare(
      "INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES ('tt0000002', 'movie', 'plex', 'de', ?, 1)",
    ).run(JSON.stringify({ status: 'ok', candidates: [{ id: 'c1', container: 'hls' }] }));
    for (const id of ['tt0000001', 'tt0000002'])
      trailerEvents.record({ imdbId: id, type: 'movie', kind: 'new_candidate', detail: 'd' });
    const { body: home } = await t.api('GET', '/api/home');
    const byId = Object.fromEntries(
      home.newTrailers.map((n: { imdbId: string; stream: { container?: string } }) => [
        n.imdbId,
        n.stream.container,
      ]),
    );
    expect(byId).toEqual({ tt0000001: 'hls', tt0000002: 'hls' });
  });
});
