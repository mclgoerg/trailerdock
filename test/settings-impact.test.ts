import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { affectsTrailers, createImpactRunner, unknownEffect, type ChangeResult } from '../src/impact.js';
import { startIndexClient } from '../src/indexer/client.js';
import { candidateKey } from '../src/selection/curation.js';
import { buildRegistry } from '../src/providers/index.js';
import { loadEnv } from '../src/config/env.js';
import { settingsSchema, type Settings } from '../src/settings/schema.js';
import type { Candidate } from '../src/providers/types.js';
import {
  bounds,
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

function seed(world: World, imdbId: string, rows: [string, string, Candidate[]][], type = 'movie') {
  const db = world.services.db;
  for (const [provider, languages, candidates] of rows)
    db.prepare(
      'INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run(
      imdbId,
      type,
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
  ).run(imdbId, type, `Title ${imdbId}`, NOW, NOW);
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
      // Title 3 is only known to Apple TV, with a trailer the last resort is off for: nothing to lose.
      'apple-tv': { without: 0, toFallback: 1, unchecked: 0, asked: true },
      webedia: { without: 0, toFallback: 0, unchecked: 0, asked: true },
    });
    expect((await t.api('GET', '/api/source-impact?profile=nope')).res.statusCode).toBe(404);
  });
});

describe('titles a source has not answered for', () => {
  it('counts what is lost, and leaves a title with an unasked source out', async () => {
    const { world, settings } = await german();
    seed(world, 'tt0000004', [
      ['webedia', 'de-DE', []],
      ['apple-tv', 'de-DE,en', [mp4('apple-tv', 'de')]],
    ]);
    // Apple TV never asked: turning it off says nothing about this title.
    seed(world, 'tt0000005', [['webedia', 'de-DE', [mp4('webedia', 'de')]]]);
    const url = `/api/source-impact?profile=${world.profileId}`;
    await t.api('GET', url);
    const { result } = await finished(url);
    expect(result.sources['apple-tv']).toMatchObject({ without: 1, unchecked: 1 });
    // Webedia holds its only trailer, and Apple TV may have one too: not known either.
    expect(result.sources.webedia).toMatchObject({ without: 0, unchecked: 1 });

    const off = await check(world, { ...settings, enabledProviders: ['webedia'] });
    expect(off.result).toMatchObject({ total: 5, unchecked: 1 });
    expect(off.result.kinds).toMatchObject({ lose: 1, drop: 1 });
  });

  it('gives no number when no source was asked yet', async () => {
    const world = await t.open();
    const saved = (await t.api('GET', `/api/profiles/${world.profileId}`)).body.settings;
    const settings = { ...saved, enabledProviders: ['apple-tv', 'webedia'], coreOverrides: {} };
    await t.api('PUT', `/api/profiles/${world.profileId}`, { settings });
    seed(world, 'tt0000001', []);
    const url = `/api/source-impact?profile=${world.profileId}`;
    await t.api('GET', url);
    const sources = (await finished(url)).result.sources;
    expect(sources['apple-tv']).toMatchObject({ unchecked: 1, asked: false });
    const off = await check(world, { ...settings, enabledProviders: ['webedia'] });
    expect(off.result).toMatchObject({ total: 1, unchecked: 1, changed: 0 });
  });
});

describe('the fast path', () => {
  const SERIES = 'series';

  /** Titles of every shape the shortcuts can skip: films and series, several trailers, unknown language, pins and allows. */
  async function world() {
    const { world: w, settings } = await german();
    const many = (provider: string, lang: string, n: number, season = false): Candidate[] =>
      Array.from({ length: n }, (_, i) => ({
        ...mp4(provider, lang),
        id: `${provider}-${lang}-${i}`,
        url: `https://cdn.example/${provider}/${lang}-${i}.mp4`,
        title: season ? `Season ${i + 1} Trailer` : `Trailer ${i + 1}`,
        durationSec: 60 + i * 20,
      }));
    for (let i = 0; i < 24; i += 1) {
      const series = i % 3 === 0;
      const lang = ['de', 'en', 'und'][i % 4 === 0 ? 2 : i % 2]!;
      seed(
        w,
        `tt00002${String(i).padStart(2, '0')}`,
        [
          ['webedia', 'de-DE', i % 5 === 0 ? [] : many('webedia', lang, i % 7, series)],
          ['apple-tv', 'de-DE,en', i % 4 === 1 ? [] : many('apple-tv', lang, (i % 3) + 1, series)],
        ],
        series ? SERIES : 'movie',
      );
    }
    const pin = candidateKey(mp4('apple-tv', 'und'));
    w.services.db
      .prepare(
        "INSERT INTO title_overrides (profile_id, imdb_id, type, candidate_key, action, created_at) VALUES (?, 'tt0000003', 'movie', ?, 'pin', ?)",
      )
      .run(w.profileId, pin, NOW);
    return { w, settings };
  }

  it('selects the same, title by title, as a full pass', async () => {
    const { w, settings } = await world();
    const saved = settingsSchema.parse(settings);
    const run = (full: boolean, draft: Settings) =>
      new Promise<ChangeResult>((resolve) => {
        const runner = createImpactRunner({
          db: w.services.db,
          registry: w.services.registry,
          revision: () => 0,
          full,
          send: (s) => s.status === 'done' && resolve(s.result as ChangeResult),
        });
        runner.run({ kind: 'change', key: 'k', profileId: w.profileId, saved, draft });
      });
    const variants: Partial<Settings>[] = [
      { unknownLanguageLastResort: true },
      { enabledProviders: ['webedia'] },
      { enabledProviders: ['apple-tv'] },
      { maxTrailers: 2 },
      { maxTrailersSeries: 2 },
      { maxTrailers: 2, enabledProviders: ['webedia'], unknownLanguageLastResort: true },
      { latestSeasonFirst: true },
      // With season fill on, as it is here.
      { fallbackEnabled: false },
    ];
    for (const change of variants) {
      const draft = { ...saved, ...change };
      const fast = await run(false, draft);
      expect(fast, JSON.stringify(change)).toEqual(await run(true, draft));
      expect(fast.titles.length, JSON.stringify(change)).toBeGreaterThan(0);
    }
  });

  it('takes a change of the index into a baseline it already has', async () => {
    const { w, settings } = await world();
    const saved = settingsSchema.parse(settings);
    let revision = 0;
    let done: (r: ChangeResult) => void;
    const runner = createImpactRunner({
      db: w.services.db,
      registry: w.services.registry,
      revision: () => revision,
      send: (s) => s.status === 'done' && done(s.result as ChangeResult),
    });
    const run = (key: string) =>
      new Promise<ChangeResult>((resolve) => {
        done = resolve;
        const draft = { ...saved, enabledProviders: ['webedia'] };
        runner.run({ kind: 'change', key, profileId: w.profileId, saved, draft });
      });
    const before = await run('a');
    // A new title, and an old one that lost its Apple TV trailer.
    seed(w, 'tt0000009', [
      ['webedia', 'de-DE', []],
      ['apple-tv', 'de-DE,en', [mp4('apple-tv', 'de')]],
    ]);
    w.services.db.prepare("DELETE FROM idx_candidates WHERE imdb_id = 'tt0000001'").run();
    runner.touch('tt0000009', 'movie');
    runner.touch('tt0000001', 'movie');
    revision += 1;
    const after = await run('b');
    expect(after.total).toBe(before.total + 1);
    expect(after.unchecked).toBe(before.unchecked + 1);
    expect(after.titles.map((x) => x.imdbId)).toContain('tt0000009');
  });

  it('stops a pass that is cancelled', async () => {
    const { w, settings } = await world();
    const saved = settingsSchema.parse(settings);
    for (let i = 0; i < 600; i += 1) seed(w, `tt0001${i}`, [['webedia', 'de-DE', [mp4('webedia', 'de')]]]);
    const status = await new Promise<string>((resolve) => {
      const runner = createImpactRunner({
        db: w.services.db,
        registry: w.services.registry,
        revision: () => 0,
        send: (s) => s.status !== 'running' && resolve(s.status),
      });
      const draft = { ...saved, latestSeasonFirst: true };
      runner.run({ kind: 'change', key: 'k', profileId: w.profileId, saved, draft });
      runner.cancel('k');
    });
    expect(status).toBe('superseded');
    expect((await t.api('DELETE', '/api/settings-impact/0000000000000000')).res.statusCode).toBe(204);
  });
});

describe('an indexer thread that restarts', () => {
  it('gets the unfinished check again, and the one asked for while it was away', async () => {
    const world = await t.open();
    const dir = mkdtempSync(join(tmpdir(), 'td-impact-'));
    const file = join(dir, 'worker.mjs');
    // Ends on its first job, once; the next life answers.
    writeFileSync(
      file,
      `import { existsSync, writeFileSync } from 'node:fs';
       import { parentPort, workerData } from 'node:worker_threads';
       parentPort.on('message', (msg) => {
         if (msg.t === 'stop') process.exit(0);
         if (msg.t !== 'impact') return;
         if (!existsSync(workerData.env.MARK)) { writeFileSync(workerData.env.MARK, ''); process.exit(1); }
         const { key, kind } = msg.job;
         parentPort.postMessage({ t: 'impact', state: { key, kind, status: 'done', done: 1, total: 1 } });
       });
       parentPort.postMessage({ t: 'ready' });`,
    );
    const lines: string[] = [];
    const client = startIndexClient(
      { ...world.services, env: { ...world.services.env, INDEX_INLINE: false } },
      { log: (l) => lines.push(l), warmRun: () => false, worker: { file, env: { MARK: join(dir, 'x') } } },
    );
    const settings = settingsSchema.parse({});
    const job = (key: string) =>
      ({ kind: 'sources', key, profileId: world.profileId, saved: settings }) as const;
    try {
      client.impact.start(job('first'));
      await vi.waitFor(() => expect(lines.join('\n')).toContain('indexer thread exited'), {
        timeout: 10_000,
        interval: 20,
      });
      expect(client.impact.start(job('second')).status).toBe('running');
      await vi.waitFor(
        () => {
          expect(client.impact.get('first')?.status).toBe('done');
          expect(client.impact.get('second')?.status).toBe('done');
        },
        { timeout: 15_000, interval: 50 },
      );
    } finally {
      await client.stop();
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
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
    const effect = { without: 0, toFallback: 0, unchecked: 0, asked: true };
    expect(sourceCell({ ...effect, without: 1 }, 10)).toEqual(['1 title without', '', '']);
    expect(sourceCell({ ...effect, toFallback: 369, unchecked: 2 }, 1000)).toEqual([
      'no title without',
      '369 to a fallback',
      '2 not checked yet',
    ]);
    expect(sourceCell({ ...effect, unchecked: 6 }, 10)[0]).toBe('not known yet');
    expect(sourceCell({ ...effect, asked: false }, 10)[0]).toBe('not known yet');
    const settings = { enabledProviders: ['a', 'b'], fillMissingSeasons: false };
    expect(bounds(settings, { ...settings, enabledProviders: ['a'] })[0]).toContain('at most');
    expect(bounds(settings, { ...settings, fillMissingSeasons: true })[0]).toContain('at least');
    expect(bounds(settings, settings)).toEqual([]);
    expect(withTrailer({ preferred: 5190, fallback: 3579, unknown: 0, none: 4051 }, 12820)).toBe(68);
    expect(changeCount({ a: 1, b: [1] }, { a: 2, b: [1] }, true)).toBe(2);
    expect(saveSummary({ status: 'unknown', why: 'language' })[0]!.text).toBe('effect not known yet');
    expect(saveSummary({ status: 'unaffected' })).toEqual([]);
  });
});

describe('per-trailer marks', () => {
  for (const mark of ['wrong-title', 'wrong-language'] as const) {
    it(`predicts what saving then publishes for a title marked ${mark}, also after the baseline was built`, async () => {
      const { world, settings } = await german();
      const url = `/api/answers/movie/tt0000001?profile=${world.profileId}`;
      const draft = { ...settings, enabledProviders: ['webedia'] };
      const before = await check(world, draft);
      expect(before.result.after.preferred).toBe(1);

      // Title 1 has the German trailer in both sources: the Webedia one is reported.
      const put = await t.api('PUT', `/api/title-marks/${world.profileId}/movie/tt0000001`, {
        key: candidateKey(mp4('webedia', 'de')),
        mark,
      });
      expect(put.res.statusCode).toBe(204);

      // Another draft, so the answer is not the kept one: Apple TV off with a limit of four.
      const next = { ...draft, maxTrailers: 4 };
      const predicted = await check(world, next);
      const item = (await t.api('GET', `/api/settings-impact/${predicted.key}/titles`)).body.items.find(
        (x: { imdbId: string }) => x.imdbId === 'tt0000001',
      );
      const preview = (
        await t.api('POST', '/api/preview', {
          imdbId: 'tt0000001',
          type: 'movie',
          profileId: world.profileId,
          settings: next,
        })
      ).body.items as string[];
      expect(preview).toHaveLength(0);
      expect(item).toMatchObject({ kind: 'lose', toTrailers: 0 });

      await t.api('PUT', `/api/profiles/${world.profileId}`, { settings: next });
      await vi.waitFor(async () => {
        const { body } = await t.api('GET', url);
        expect(body.current).toBe(true);
        expect(body.items.map((i: { title: string }) => i.title)).toEqual(preview);
      });
    });
  }
});
