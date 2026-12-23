import { afterEach, describe, expect, it } from 'vitest';
import { createApiHarness } from './helpers/config-api.js';
import { describeItem } from '../src/addon/output.js';
import { fingerprint } from '../src/answer.js';
import { runsFor } from '../src/indexer/runs.js';
import { unsupportedNote } from '../src/resolve.js';
import { DEFAULT_SETTINGS } from '../src/settings/schema.js';
import { clientName, seasonsText, seasonStrip, whySentence } from '../web/src/lib/format.js';

const t = createApiHarness();
afterEach(t.close);

const filmsOnly = { supports: (_l: string, type: string) => type === 'movie' };

describe('skip note', () => {
  it('says "films only" for a series when the source supports the language for films', () => {
    expect(unsupportedNote(filmsOnly, ['de-DE', 'en'], 'series')).toBe('films only: not asked for series');
    expect(unsupportedNote({ supports: (_l, type) => type === 'series' }, ['de'], 'movie')).toBe(
      'series only: not asked for films',
    );
  });

  it('keeps the language note when the source does not know the language at all', () => {
    expect(unsupportedNote({ supports: () => false }, ['xx'], 'series')).toBe(
      'no wanted language supported (xx)',
    );
  });

  it('is what the index run of a series shows for a films-only provider', () => {
    const registry = {
      providers: [{ id: 'itunes', label: 'iTunes', kind: 'direct', supports: filmsOnly.supports }],
    };
    const { runs } = runsFor(
      { ...DEFAULT_SETTINGS, enabledProviders: ['itunes'] },
      'series',
      [],
      registry as never,
    );
    expect(runs[0]?.skipped).toBe('films only: not asked for series');
  });
});

describe('stream names read back', () => {
  it('season, language, source and quality of a series stream', () => {
    expect(
      describeItem({
        title: 'S5 · Trailer 2 · EN · Filmstarts',
        description: 'Game Of Thrones - staffel 5 Trailer (2) OV · Filmstarts · English audio (label) · 720p',
      }),
    ).toEqual({ season: 5, language: 'EN', source: 'Filmstarts', height: 720, fallback: false });
  });

  it('a movie stream with quality in the name, a repeat suffix and the fallback flag', () => {
    expect(
      describeItem({
        title: 'Final Trailer · DE · Apple TV · 1080p #2',
        description: 'X · Apple TV · German audio (track) · 1080p · fallback language',
      }),
    ).toEqual({ language: 'DE', source: 'Apple TV', height: 1080, fallback: true });
  });
});

describe('GET /api/answers/:type/:imdbId', () => {
  const items = [
    {
      title: 'S1 · Trailer · EN · Filmstarts',
      url: 'https://td.example/hls/abc.m3u8',
      description: 'Staffel 1 - folge 10 Trailer OV · Filmstarts · English audio (label) · 720p',
    },
    {
      title: 'S6 · Trailer · DE · Filmstarts',
      url: 'https://td.example/play/def',
      description: 'Staffel 6 Trailer · Filmstarts · German audio (label) · 720p',
    },
  ];

  it('returns the published answer with per-item season, language and source', async () => {
    const world = await t.open();
    const profile = world.services.profiles.get(world.profileId)!;
    world.services.db
      .prepare(
        `INSERT INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, reason, trailers, built_at, fresh_until, provisional)
         VALUES (?, 'tt0944947', 'series', ?, ?, 'preferred', '', 2, 1000, 2000, 0)`,
      )
      .run(
        world.profileId,
        fingerprint(profile.settings, world.services.env.PUBLIC_URL),
        JSON.stringify({ name: 'Game of Thrones', items }),
      );
    const { res, body } = await t.api('GET', `/api/answers/series/tt0944947?profile=${world.profileId}`);
    expect(res.statusCode).toBe(200);
    expect(body).toMatchObject({
      title: 'Game of Thrones',
      result: 'preferred',
      trailers: 2,
      current: true,
      items: [
        { n: 1, season: 1, language: 'EN', source: 'Filmstarts', height: 720 },
        { n: 2, season: 6, language: 'DE', source: 'Filmstarts', height: 720 },
      ],
    });
    // without a profile the default one is used
    expect((await t.api('GET', '/api/answers/series/tt0944947')).res.statusCode).toBe(200);
  });

  it('takes the container from the candidate of the same source, not just the same title', async () => {
    const world = await t.open();
    const candidate = (providerId: string, sourceLabel: string, container: string) => ({
      id: providerId,
      providerId,
      sourceLabel,
      title: 'Annie Hall · Trailer',
      container,
      audio: [],
    });
    const db = world.services.db;
    db.prepare(
      `INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES ('tt0075686', 'movie', ?, 'de-DE', ?, 1)`,
    ).run(
      'itunes',
      JSON.stringify({ status: 'ok', candidates: [candidate('itunes', 'iTunes', 'mp4')], notes: [] }),
    );
    db.prepare(
      `INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES ('tt0075686', 'movie', ?, 'de-DE', ?, 1)`,
    ).run(
      'apple-tv',
      JSON.stringify({ status: 'ok', candidates: [candidate('apple-tv', 'Apple TV', 'hls')], notes: [] }),
    );
    db.prepare(
      `INSERT INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, reason, trailers, built_at, fresh_until, provisional)
       VALUES (?, 'tt0075686', 'movie', 'x', ?, 'preferred', '', 2, 1, 2, 1)`,
    ).run(
      world.profileId,
      JSON.stringify({
        name: 'Annie Hall',
        items: [
          {
            title: 'Trailer · DE · Apple TV',
            url: 'u1',
            description: 'Annie Hall · Trailer · Apple TV · German audio (track) · 1080p',
          },
          {
            title: 'Trailer · DE · iTunes',
            url: 'u2',
            description: 'Annie Hall · Trailer · iTunes · German audio (track) · 720p',
          },
        ],
      }),
    );
    const { body } = await t.api('GET', '/api/answers/movie/tt0075686');
    expect(body.items.map((i: { container: string }) => i.container)).toEqual(['hls', 'mp4']);
    expect(body.provisional).toBe(true);
    expect(body.settings).toMatchObject({ preferredLanguage: 'de-DE', fillMissingSeasons: true });
  });

  it('marks an answer built with other settings as not current', async () => {
    const world = await t.open();
    world.services.db
      .prepare(
        `INSERT INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, reason, trailers, built_at, fresh_until, provisional)
         VALUES (?, 'tt0944947', 'series', 'old', ?, 'none', 'no_source', 0, 1000, 2000, 0)`,
      )
      .run(world.profileId, JSON.stringify({ name: 'tt0944947', items: [] }));
    const { body } = await t.api('GET', '/api/answers/series/tt0944947');
    expect(body).toMatchObject({ current: false, reason: 'no_source', items: [] });
    expect(body.title).toBeUndefined();
  });

  it('is a 404 without a published answer or for an unknown profile, a 400 for a bad id or type', async () => {
    const world = await t.open();
    expect((await t.api('GET', '/api/answers/movie/tt0000001')).res.statusCode).toBe(404);
    expect((await t.api('GET', '/api/answers/movie/tt0000001?profile=nope0000')).res.statusCode).toBe(404);
    expect((await t.api('GET', '/api/answers/movie/nonsense')).res.statusCode).toBe(400);
    expect((await t.api('GET', '/api/answers/show/tt0000001')).res.statusCode).toBe(400);
    expect(world.profileId).toBeTruthy();
  });
});

describe('the Detail summary', () => {
  const gotItems = [1, 2, 3, 4, 5].map((season) => ({
    language: 'English',
    preferred: false,
    season,
    provider: 'Filmstarts',
  }));
  const german = [6, 7, 8].map((season) => ({
    language: 'German',
    preferred: true,
    season,
    provider: 'Filmstarts',
  }));

  it('describes the preferred and the fill trailers apart, not trailer #1 alone', () => {
    expect(
      whySentence({
        result: 'preferred',
        wanted: 'German',
        chosen: { language: 'English', provider: 'Filmstarts', evidence: 'provider-default' },
        items: [...gotItems, ...german],
        fallbackEnabled: false,
      }),
    ).toBe(
      'German trailers for seasons 6 to 8 (Filmstarts). Seasons 1 to 5 have none in German, so they get English (fill missing seasons). Spoiler-safe order puts S1 first.',
    );
  });

  it('says "latest season first" when that is the order and names a single fill season', () => {
    expect(
      whySentence({
        result: 'preferred',
        wanted: 'German',
        items: [german[0]!, { ...gotItems[0]!, season: 1 }],
        latestSeasonFirst: true,
        fallbackEnabled: false,
      }),
    ).toBe(
      'German trailers for season 6 (Filmstarts). Season 1 has none in German, so it gets English (fill missing seasons). Latest season first puts S6 first.',
    );
  });

  it('keeps trailers without a season out of the season sentence and calls them fallback', () => {
    expect(
      whySentence({
        result: 'preferred',
        wanted: 'German',
        items: [
          { language: 'German', preferred: true, season: 6, provider: 'Filmstarts' },
          { language: 'German', preferred: true, provider: 'MUBI' },
          { language: 'English', preferred: false, season: 1, provider: 'Filmstarts' },
          { language: 'English', preferred: false, provider: 'Apple TV' },
        ],
        fallbackEnabled: true,
      }),
    ).toBe(
      'German trailers for season 6 (Filmstarts). +1 German trailer (MUBI). Season 1 has none in German, so it gets English (fill missing seasons). 1 more in English (fallback). Spoiler-safe order puts S6 first.',
    );
  });

  it('counts the extra fallback trailers of a film', () => {
    expect(
      whySentence({
        result: 'preferred',
        wanted: 'French',
        items: [
          { language: 'French', preferred: true, provider: 'Apple TV' },
          { language: 'English', preferred: false, provider: 'Apple TV' },
        ],
        fallbackEnabled: true,
      }),
    ).toBe('1 French trailer (Apple TV). 1 more in English (fallback).');
  });

  it('keeps the single-trailer sentences when nothing is mixed', () => {
    expect(
      whySentence({
        result: 'fallback',
        wanted: 'German',
        chosen: { language: 'English', provider: 'MUBI', evidence: 'market-code' },
        items: gotItems,
        fallbackEnabled: true,
      }),
    ).toContain('No German trailer found');
  });

  it('writes season lists', () => {
    expect(seasonsText([3])).toBe('season 3');
    expect(seasonsText([1, 2, 3, 4, 5])).toBe('seasons 1 to 5');
    expect(seasonsText([1, 4, 5])).toBe('seasons 1, 4 and 5');
    expect(seasonsText([1, 2, 5, 6, 7])).toBe('seasons 1, 2 and 5 to 7');
  });

  it('cuts names like a client and marks seasons without a trailer', () => {
    expect(clientName('S1 · Trailer · EN · Filmstarts')).toBe('S1 · Trailer · EN · Filmsta…');
    expect(clientName('Teaser · DE · Apple TV')).toBe('Teaser · DE · Apple TV');
    expect(
      seasonStrip([
        { season: 1, language: 'EN' },
        { season: 3, language: 'DE' },
      ]),
    ).toEqual([
      { season: 1, language: 'EN' },
      { season: 2, language: undefined },
      { season: 3, language: 'DE' },
    ]);
    expect(seasonStrip([{ language: 'DE' }])).toEqual([]);
  });
});
