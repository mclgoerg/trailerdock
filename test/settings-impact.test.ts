import { afterEach, describe, expect, it, vi } from 'vitest';
import { unknownEffect, affectsTrailers } from '../src/impact.js';
import { buildRegistry } from '../src/providers/index.js';
import { loadEnv } from '../src/config/env.js';
import { settingsSchema, type Settings } from '../src/settings/schema.js';
import type { Candidate } from '../src/providers/types.js';
import {
  changeCount,
  detail,
  exampleLabel,
  headline,
  saveSummary,
  sourceCell,
  withTrailer,
  type ImpactTitle,
} from '../web/src/lib/impact.js';
import { createApiHarness } from './helpers/config-api.js';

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
  audio: [{ lang, evidence: lang === 'und' ? 'unknown' : 'label' }],
});

type World = Awaited<ReturnType<typeof t.open>>;

function seed(world: World, imdbId: string, rows: [string, string, Candidate[]][]) {
  const db = world.services.db;
  for (const [provider, languages, candidates] of rows)
    db.prepare(
      'INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      imdbId,
      'movie',
      provider,
      languages,
      JSON.stringify({
        status: candidates.length ? 'ok' : 'empty',
        candidates,
        durationMs: 1,
        notes: [],
        at: NOW,
      }),
      NOW,
    );
  db.prepare(
    'INSERT INTO idx_titles (imdb_id, type, title, first_seen, indexed_at) VALUES (?, ?, ?, ?, ?)',
  ).run(imdbId, 'movie', `Title ${imdbId}`, NOW, NOW);
}

/** German profile with fallback: a title with a German trailer, one German only from Apple, one of unknown language. */
async function german() {
  const world = await t.open();
  const saved = (await t.api('GET', `/api/profiles/${world.profileId}`)).body.settings;
  const settings = {
    ...saved,
    preferredLanguage: 'de-DE',
    fallbackLanguages: ['en'],
    fallbackEnabled: true,
    enabledProviders: ['apple-tv', 'webedia'],
    coreOverrides: {},
  };
  await t.api('PUT', `/api/profiles/${world.profileId}`, { settings });
  seed(world, 'tt0000001', [
    ['webedia', 'de-DE', [mp4('webedia', 'de')]],
    ['apple-tv', 'de-DE,en', [mp4('apple-tv', 'de')]],
  ]);
  seed(world, 'tt0000002', [
    ['webedia', 'de-DE', [mp4('webedia', 'en')]],
    ['apple-tv', 'de-DE,en', [mp4('apple-tv', 'de')]],
  ]);
  seed(world, 'tt0000003', [
    ['webedia', 'de-DE', []],
    ['apple-tv', 'de-DE,en', [mp4('apple-tv', 'und')]],
  ]);
  return { world, settings };
}

const finished = (url: string) =>
  vi.waitFor(
    async () => {
      const { body } = await t.api('GET', url);
      expect(body.status).toBe('done');
      return body;
    },
    { timeout: 10_000, interval: 20 },
  );

async function check(world: World, settings: unknown) {
  const { res, body } = await t.api('POST', '/api/settings-impact', {
    profileId: world.profileId,
    settings,
  });
  expect(res.statusCode).toBe(200);
  return body.status === 'running' ? finished(`/api/settings-impact/${body.key}`) : body;
}

describe('POST /api/settings-impact', () => {
  it('counts gains, lists the titles and writes nothing', async () => {
    const { world, settings } = await german();
    const answers = () =>
      Number((world.services.db.prepare('SELECT COUNT(*) AS n FROM idx_answers').get() as { n: number }).n);
    const before = answers();
    const calls = world.fake.calls.length;

    const gain = await check(world, { ...settings, unknownLanguageLastResort: true });
    expect(gain.result.total).toBe(3);
    expect(gain.result.before).toEqual({ preferred: 2, fallback: 0, unknown: 0, none: 1 });
    expect(gain.result.after).toEqual({ preferred: 2, fallback: 0, unknown: 1, none: 0 });
    expect(gain.result.kinds).toMatchObject({ gain: 1, lose: 0, drop: 0, other: 0 });
    expect(gain.result.changed).toBe(1);
    expect(gain.result.examples[0]).toMatchObject({ imdbId: 'tt0000003', from: 'none', to: '??' });
    expect(gain.at).toBeGreaterThan(0);
    const list = await t.api('GET', `/api/settings-impact/${gain.key}/titles`);
    expect(list.body).toMatchObject({ total: 1, items: [{ imdbId: 'tt0000003' }] });

    const off = await check(world, { ...settings, enabledProviders: ['webedia'] });
    // Apple off: title 2 drops to English, title 1 keeps German from the other source.
    expect(off.result.kinds).toMatchObject({ drop: 1, lose: 0 });
    expect(off.result.after).toMatchObject({ preferred: 1, fallback: 1 });

    expect(answers()).toBe(before);
    expect(world.fake.calls.length).toBe(calls);
  });

  it('respects the overrides a person set for a title', async () => {
    const { world, settings } = await german();
    world.services.db
      .prepare(
        "INSERT INTO title_overrides (profile_id, imdb_id, type, candidate_key, action, created_at) VALUES (?, 'tt0000003', 'movie', '', 'allow-unknown', ?)",
      )
      .run(world.profileId, NOW);
    const res = await check(world, { ...settings, unknownLanguageLastResort: true });
    expect(res.result.changed).toBe(0);
    expect(res.result.before.unknown).toBe(1);
  });

  it('gives no number when stored candidates cannot answer, and no pass for what cannot matter', async () => {
    const { world, settings } = await german();
    const post = async (change: object) =>
      (
        await t.api('POST', '/api/settings-impact', {
          profileId: world.profileId,
          settings: { ...settings, ...change },
        })
      ).body;
    expect(await post({ preferredLanguage: 'fr-FR' })).toEqual({ status: 'unknown', why: 'language' });
    expect(await post({ fallbackLanguages: ['en', 'fr'] })).toEqual({ status: 'unknown', why: 'fallback' });
    expect(await post({ fallbackEnabled: false })).toEqual({ status: 'unknown', why: 'fallback' });
    expect(await post({ enabledProviders: ['apple-tv', 'webedia', 'mubi'] })).toEqual({
      status: 'unknown',
      why: 'source',
    });
    expect(await post({ output: { links: true, streamResource: false } })).toEqual({ status: 'unaffected' });
    expect((await t.api('GET', '/api/settings-impact/0000000000000000')).res.statusCode).toBe(404);
    expect(
      (await t.api('POST', '/api/settings-impact', { profileId: world.profileId, settings: { x: 1 } })).res
        .statusCode,
    ).toBe(400);
  });

  it('drops a pass that a newer edit replaces', async () => {
    const { world, settings } = await german();
    for (let i = 10; i < 400; i += 1)
      seed(world, `tt00001${i}`, [['webedia', 'de-DE', [mp4('webedia', 'de')]]]);
    const post = async (maxTrailers: number) =>
      (
        await t.api('POST', '/api/settings-impact', {
          profileId: world.profileId,
          settings: { ...settings, maxTrailers },
        })
      ).body;
    const first = await post(1);
    const second = await post(2);
    await finished(`/api/settings-impact/${second.key}`);
    const old = await t.api('GET', `/api/settings-impact/${first.key}`);
    // Either it was stopped, or it was so quick that it had finished before the second edit arrived.
    expect(['superseded', 'done']).toContain(old.body.status);
  });
});

describe('GET /api/source-impact', () => {
  it('counts per source what turning it off costs, with both numbers', async () => {
    const { world } = await german();
    const url = `/api/source-impact?profile=${world.profileId}`;
    await t.api('GET', url);
    const body = await finished(url);
    expect(body.at).toBeGreaterThan(0);
    expect(body.result.sources).toEqual({
      'apple-tv': { without: 0, toFallback: 1 },
      webedia: { without: 0, toFallback: 0 },
    });
    expect((await t.api('GET', '/api/source-impact?profile=nope')).res.statusCode).toBe(404);
  });
});

describe('what can be answered from stored candidates', () => {
  const registry = buildRegistry(loadEnv({ DATA_DIR: ':memory:' }));
  const s = (o: Partial<Settings>) =>
    settingsSchema.parse({ preferredLanguage: 'de-DE', enabledProviders: ['apple-tv', 'webedia'], ...o });

  it('keeps quality, limits, order, switched-off sources and a reordered fallback list', () => {
    const saved = s({ fallbackEnabled: true, fallbackLanguages: ['en', 'fr'] });
    for (const change of [
      { preferredQuality: 720 as const },
      { maxTrailers: 2 },
      { latestSeasonFirst: true },
      { enabledProviders: ['webedia'] },
      { fallbackLanguages: ['fr', 'en'] },
    ]) {
      const draft = s({ ...saved, ...change });
      expect(unknownEffect(saved, draft, registry)).toBeUndefined();
      expect(affectsTrailers(saved, draft)).toBe(true);
    }
  });

  it('says so when a generic addon is added', () => {
    const saved = s({ enabledProviders: ['apple-tv', 'stremio-addon'] });
    const draft = s({ ...saved, addonUrls: ['https://addon.example/'] });
    expect(unknownEffect(saved, draft, registry)).toBe('addon');
  });
});

describe('panel wording', () => {
  const kinds = { gain: 0, lose: 0, drop: 0, rise: 0, other: 0 };
  const after = { preferred: 0, fallback: 0, unknown: 0, none: 1561 };

  it('leads with gains and losses', () => {
    expect(headline({ kinds: { ...kinds, gain: 2490 }, changed: 2490 })[0]!.text).toBe(
      '+2,490 titles get a trailer',
    );
    expect(headline({ kinds: { ...kinds, gain: 1, lose: 1 }, changed: 2 }).map((h) => h.text)).toEqual([
      '+1 title gets a trailer',
      '1 title loses its trailer',
    ]);
    expect(headline({ kinds, changed: 0 })[0]!.text).toBe('No title changes');
    expect(headline({ kinds: { ...kinds, other: 3 }, changed: 3 })[0]!.text).toBe(
      '3 titles change their trailers',
    );
    expect(detail({ kinds: { ...kinds, gain: 2490 }, changed: 2490, after }, 'German')).toBe(
      '1,561 have none after this change. No other title changes.',
    );
    expect(detail({ kinds: { ...kinds, drop: 369, lose: 2 }, changed: 371, after }, 'German')).toContain(
      '369 drop from German to another language.',
    );
  });

  it('labels examples, sources, shares and the save bar', () => {
    const item = { from: 'DE', to: 'DE', fromTrailers: 5, toTrailers: 3, firstChanged: false } as ImpactTitle;
    expect(exampleLabel(item)).toBe('5 → 3 trailers');
    expect(exampleLabel({ ...item, from: 'none', to: '??' })).toBe('none → ??');
    expect(sourceCell({ without: 1, toFallback: 0 })).toEqual(['1 title without', '']);
    expect(sourceCell({ without: 0, toFallback: 369 })).toEqual(['no title without', '369 to a fallback']);
    expect(withTrailer({ preferred: 5190, fallback: 3579, unknown: 0, none: 4051 }, 12820)).toBe(68);
    expect(changeCount({ a: 1, b: [1] }, { a: 2, b: [1] }, true)).toBe(2);
    expect(saveSummary({ status: 'unknown', why: 'language' })[0]!.text).toBe('effect not known yet');
    expect(saveSummary({ status: 'unaffected' })).toEqual([]);
  });
});
