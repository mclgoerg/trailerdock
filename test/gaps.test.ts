import { afterEach, describe, expect, it } from 'vitest';
import { createApiHarness } from './helpers/config-api.js';
import { openDb } from '../src/db/index.js';
import { createGaps, gapKind, summarizeCandidates } from '../src/gaps.js';
import { createInsights } from '../src/insights.js';
import type { Candidate } from '../src/providers/types.js';
import { gapDetail, plural, titleInitials } from '../web/src/lib/gaps.js';
import { preferredShare, resultSummary } from '../web/src/lib/format.js';

const cand = (over: Partial<Candidate> = {}): Candidate => ({
  id: 'c1',
  providerId: 'trailerio',
  sourceLabel: 'IMDb',
  kind: 'trailer',
  url: 'https://cdn.example/t.mp4',
  height: 1080,
  audio: [{ lang: 'und', evidence: 'unknown' }],
  ...over,
});

describe('gap kinds and candidate summaries', () => {
  it('a trailer whose audio no source states is "language unknown", with languages known it is another language', () => {
    const unknown = summarizeCandidates([cand()]);
    expect(unknown).toEqual({
      total: 1,
      top: [{ providerId: 'trailerio', label: 'IMDb', height: 1080, languages: [] }],
      youtube: 0,
      youtubeLanguages: [],
    });
    expect(gapKind('only_other_languages', unknown, true)).toBe('language_unknown');
    const french = summarizeCandidates([cand({ audio: [{ lang: 'fr', evidence: 'track' }] })]);
    expect(french.top[0]!.languages).toEqual(['fr']);
    expect(gapKind('only_other_languages', french, false)).toBe('other_languages');
  });

  it('ids, nothing found and a failed source stay apart; clips and empty candidates are not trailers', () => {
    const none = summarizeCandidates([cand({ kind: 'clip' }), cand({ url: undefined, ytId: undefined })]);
    expect(none.total).toBe(0);
    expect(gapKind('no_ids', none, true)).toBe('no_ids');
    // a source found the title since it was asked for
    expect(gapKind('no_ids', summarizeCandidates([cand()]), true)).toBe('language_unknown');
    expect(gapKind('no_source', none, true)).toBe('nothing_found');
    expect(gapKind('provider_failed', none, true)).toBe('provider_failed');
    expect(
      gapKind('only_youtube', summarizeCandidates([cand({ url: undefined, ytId: 'abcdefghijk' })]), false),
    ).toBe('only_youtube');
  });

  it('the same file from several rows or sources counts once', () => {
    const s = summarizeCandidates([
      cand(),
      cand({ id: 'c2', providerId: 'plex' }),
      cand({ id: 'c3', url: 'https://cdn.example/other.mp4' }),
    ]);
    expect(s.total).toBe(2);
  });

  it('YouTube-only trailers are counted apart and never make a title "other languages" or "language unknown"', () => {
    const tube = cand({
      id: 'y',
      url: undefined,
      ytId: 'abcdefghijk',
      audio: [{ lang: 'de', evidence: 'label' }],
    });
    const only = summarizeCandidates([tube, { ...tube, id: 'y2' }]);
    expect(only).toMatchObject({ total: 0, youtube: 1, youtubeLanguages: ['de'] });
    expect(gapKind('only_other_languages', only, true)).toBe('only_youtube');
    // a file with an unstated language next to a stated YouTube one: the file decides
    const mixed = summarizeCandidates([cand(), tube]);
    expect(mixed).toMatchObject({ total: 1, youtube: 1 });
    expect(gapKind('only_other_languages', mixed, true)).toBe('language_unknown');
    // a no_ids title that only has a YouTube trailer now
    expect(gapKind('no_ids', only, true)).toBe('only_youtube');
    expect(gapDetail('only_youtube', only)).toBe('A YouTube trailer in de, no file to serve');
    expect(gapDetail('language_unknown', mixed)).toBe(
      '1 trailer from trailerio (IMDb, 1080p), audio language not stated; also a YouTube trailer in de',
    );
  });

  it('keeps the best three, highest resolution first', () => {
    const s = summarizeCandidates(
      [720, 2160, 1080, 480].map((height) => cand({ height, url: `https://cdn.example/${height}.mp4` })),
    );
    expect(s.total).toBe(4);
    expect(s.top.map((c) => c.height)).toEqual([2160, 1080, 720]);
  });
});

describe('gap list and mute (database)', () => {
  const setup = () => {
    const db = openDb(':memory:');
    const t = Date.parse('2026-12-21T10:00:00Z');
    const insights = createInsights({ db, now: () => t });
    const gaps = createGaps({ db, now: () => t });
    const none = (imdbId: string, reason: 'no_ids' | 'no_source', times = 1, profileId = 'p1') => {
      for (let i = 0; i < times; i += 1)
        insights.answer({
          ts: t,
          profileId,
          language: 'de-DE',
          type: 'series',
          imdbId,
          title: imdbId,
          result: 'none',
          miss: false,
          cache: 'miss',
          hasIds: reason !== 'no_ids',
          reason,
          providers: [],
          candidates: [],
        });
    };
    const store = (imdbId: string, candidates: Candidate[]) =>
      db
        .prepare(
          "INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES (?, 'series', 'trailerio', 'de', ?, ?)",
        )
        .run(imdbId, JSON.stringify({ status: 'ok', candidates }), t);
    return { db, insights, gaps, none, store };
  };

  it('lists the most asked first with the stored candidates, counts per kind and the index totals', async () => {
    const { db, gaps, none, store } = setup();
    none('tt0000001', 'no_source', 3);
    none('tt0000002', 'no_ids', 5);
    none('tt0000003', 'no_source', 1, 'p2');
    store('tt0000001', [cand()]);
    db.prepare(
      "INSERT INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, trailers, built_at, fresh_until) VALUES ('p1', 'tt0000001', 'series', 'f', '{}', 'none', 0, 0, 0), ('p1', 'tt0000009', 'series', 'f', '{}', 'preferred', 2, 0, 0)",
    ).run();
    const report = await gaps.report('p1', 7);
    expect(report.items.map((i) => [i.imdbId, i.kind, i.asked])).toEqual([
      ['tt0000002', 'no_ids', 5],
      ['tt0000001', 'language_unknown', 3],
    ]);
    expect(report.counts).toEqual({ no_ids: 1, language_unknown: 1 });
    expect(report.index).toEqual({ titles: 2, withoutTrailer: 1 });
    expect(report.muted).toEqual([]);
  });

  it('muted titles do not use up the limit and can be listed and unmuted whatever the range', async () => {
    const { db, gaps, none } = setup();
    for (let i = 0; i < 60; i += 1) none(`tt${String(1000 + i).padStart(7, '0')}`, 'no_source', 70 - i);
    for (let i = 0; i < 5; i += 1) gaps.mute('p1', `tt${String(1000 + i).padStart(7, '0')}`, 'series');
    // a muted title that was never recorded, or whose row has left the range
    gaps.mute('p1', 'tt9999999', 'series');
    db.prepare('UPDATE none_titles SET last_ts = 1 WHERE imdb_id = ?').run('tt0001005');
    gaps.mute('p1', 'tt0001005', 'series');
    const report = await gaps.report('p1', 7);
    expect(report.items).toHaveLength(50);
    expect(report.items[0]!.imdbId).toBe('tt0001006');
    expect(report.muted.map((m) => m.imdbId).sort()).toEqual(
      ['tt0001000', 'tt0001001', 'tt0001002', 'tt0001003', 'tt0001004', 'tt0001005', 'tt9999999'].sort(),
    );
    expect(report.muted.find((m) => m.imdbId === 'tt9999999')).toMatchObject({
      asked: 0,
      lastTs: 0,
      kind: 'nothing_found',
    });
    gaps.unmute('p1', 'tt9999999', 'series');
    expect((await gaps.report('p1', 7)).muted).toHaveLength(6);
  });

  it('a muted title leaves the gap list and "most asked" until it is unmuted; mutes are per profile', async () => {
    const { gaps, insights, none } = setup();
    none('tt0000001', 'no_source', 2);
    none('tt0000001', 'no_source', 1, 'p2');
    gaps.mute('p1', 'tt0000001', 'series');
    gaps.mute('p1', 'tt0000001', 'series');
    expect((await gaps.report('p1', 7)).items).toEqual([]);
    expect((await gaps.report('p1', 7)).muted.map((i) => i.imdbId)).toEqual(['tt0000001']);
    expect((await gaps.report('p2', 7)).items).toHaveLength(1);
    expect(insights.topNone(10).map((t) => t.profileId)).toEqual(['p2']);
    gaps.unmute('p1', 'tt0000001', 'series');
    expect((await gaps.report('p1', 7)).items).toHaveLength(1);
    expect((await gaps.report('p1', 7)).muted).toEqual([]);
    expect(insights.topNone(10)).toHaveLength(2);
  });
});

describe('gaps API', () => {
  const t = createApiHarness();
  afterEach(t.close);

  it('with a limit answers those titles only, without the muted list and the index counts', async () => {
    const world = await t.open();
    const insert = world.services.db.prepare(
      "INSERT INTO none_titles (profile_id, imdb_id, type, language, reason, n, first_ts, last_ts) VALUES (?, ?, 'movie', 'de-DE', 'no_source', ?, 0, ?)",
    );
    for (let i = 1; i <= 3; i += 1) insert.run(world.profileId, `tt000000${i}`, i, Date.now());
    const { body } = await t.api('GET', '/api/gaps?range=7d&limit=2');
    expect(body.items.map((i: { imdbId: string }) => i.imdbId)).toEqual(['tt0000003', 'tt0000002']);
    expect(body.lastResort).toBe(false);
    expect(body.muted).toBeUndefined();
    expect(body.index).toBeUndefined();
    expect((await t.api('GET', '/api/gaps?limit=0')).res.statusCode).toBe(400);
  });

  it('mutes and unmutes a title, validates ids and profiles, and lists the muted ones', async () => {
    const world = await t.open();
    const p = world.profileId;
    expect((await t.api('PUT', `/api/muted/${p}/series/tt0000001`)).res.statusCode).toBe(204);
    expect((await t.api('PUT', `/api/muted/${p}/series/nope`)).res.statusCode).toBe(400);
    expect((await t.api('PUT', `/api/muted/${p}/music/tt0000001`)).res.statusCode).toBe(400);
    expect((await t.api('PUT', `/api/muted/zzzzzzzz/series/tt0000001`)).res.statusCode).toBe(404);
    const report = (await t.api('GET', '/api/gaps?range=7d')).body;
    expect(report).toMatchObject({ profileId: p, range: '7d', items: [], counts: {} });
    expect((await t.api('GET', '/api/gaps?range=1y')).res.statusCode).toBe(400);
    expect((await t.api('GET', '/api/gaps?profile=zzzzzzzz')).res.statusCode).toBe(404);
    expect((await t.api('DELETE', `/api/muted/${p}/series/tt0000001`)).res.statusCode).toBe(204);
  });
});

describe('retry from the Gaps list', () => {
  const t = createApiHarness();
  afterEach(t.close);

  it('a quiet re-run of a title that is still without a trailer is not another ask; a normal one is', async () => {
    const world = await t.open();
    const asks = () => world.services.insights.coverage(1).total;
    const first = await t.api('POST', '/api/resolve', { imdbId: 'tt0000001', type: 'movie' });
    expect(first.body.result).toBe('none');
    const before = asks();
    await t.api('POST', '/api/resolve', { imdbId: 'tt0000001', type: 'movie', quiet: true });
    expect(asks()).toBe(before);
    await t.api('POST', '/api/resolve', { imdbId: 'tt0000001', type: 'movie' });
    expect(asks()).toBe(before + 1);
    expect((await t.api('POST', '/api/resolve', { imdbId: 'tt0000001', quiet: 'yes' })).res.statusCode).toBe(
      400,
    );
  });
});

describe('gaps text helpers', () => {
  it('describes what the index holds, per kind', () => {
    const one = {
      youtube: 0,
      youtubeLanguages: [],
      total: 1,
      top: [{ providerId: 'trailerio', label: 'IMDb', height: 1080, languages: [] }],
    };
    expect(gapDetail('language_unknown', one)).toBe(
      '1 trailer from trailerio (IMDb, 1080p), audio language not stated',
    );
    expect(gapDetail('nothing_found', { total: 0, top: [], youtube: 0, youtubeLanguages: [] })).toBe(
      'Every source answered, none has a trailer',
    );
    expect(gapDetail('no_ids', { total: 0, top: [], youtube: 0, youtubeLanguages: [] })).toBe(
      'No source knows this title yet',
    );
    expect(
      gapDetail('other_languages', {
        youtube: 0,
        youtubeLanguages: [],
        total: 5,
        top: [{ ...one.top[0]!, languages: ['fr'] }],
      }),
    ).toBe('5 trailers from trailerio (IMDb, 1080p) (+4 more), in fr');
  });

  it('plurals, thousands separators and initials without punctuation', () => {
    expect(plural(1, 'title')).toBe('1 title');
    expect(plural(0, 'title')).toBe('0 titles');
    expect(plural(12345, 'title')).toBe('12,345 titles');
    expect(resultSummary({ preferred: 35331, none: 26443 })).toBe('35,331 preferred · 26,443 none');
    expect(titleInitials('The Remarried Empress')).toBe('TR');
    expect(titleInitials('100 Days of Lies')).toBe('1D');
    expect(titleInitials('Dr. Rick & Dr. Nick')).toBe('DR');
    expect(titleInitials('Amphibia')).toBe('AM');
    expect(titleInitials('(  )')).toBe('?');
    expect(titleInitials(null)).toBe('?');
  });

  it('the preferred share counts the preferred language only, not the fallback', () => {
    expect(preferredShare({ preferred: 4, fallback: 3, none: 3 })).toBeCloseTo(0.4);
    expect(preferredShare({})).toBeNull();
  });
});
