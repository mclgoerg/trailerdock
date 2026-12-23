import { afterEach, describe, expect, it } from 'vitest';
import { createApiHarness } from './helpers/config-api.js';
import { buildApp } from '../src/app.js';
import { loadEnv } from '../src/config/env.js';
import { buildWorld, type World, worldRoutes } from './helpers/world.js';
import { openDb } from '../src/db/index.js';
import { createUniqueWins } from '../src/insights.js';
import { type Candidate } from '../src/providers/types.js';
import { DEFAULT_SETTINGS } from '../src/settings/schema.js';

const t = createApiHarness();
afterEach(t.close);

describe('profile API', () => {
  it('lists the default profile with its stable manifest URL and default settings', async () => {
    const world = await t.open();
    const { body } = await t.api('GET', '/api/profiles');
    expect(body.profiles).toHaveLength(1);
    expect(body.profiles[0]).toMatchObject({
      name: 'default',
      manifestUrl: `https://td.example/p/${world.profileId}/manifest.json`,
      settings: {
        preferredLanguage: 'de-DE',
        fallbackLanguages: ['en'],
        fallbackEnabled: false,
        preferredQuality: 1080,
        enabledProviders: ['apple-tv', 'webedia', 'mubi'],
        maxTrailers: 5,
        addonUrls: [],
        output: { links: false, streamResource: false },
      },
    });
  });

  it('saves valid settings; the manifest URL does not change and selection follows immediately', async () => {
    const world = await t.open();
    const before = (await t.api('GET', `/api/profiles/${world.profileId}`)).body.manifestUrl;
    const { res, body } = await t.api('PUT', `/api/profiles/${world.profileId}`, {
      settings: {
        preferredLanguage: 'fr-FR',
        fallbackLanguages: ['en', 'de'],
        fallbackEnabled: true,
        preferredQuality: 'best-compatible',
        maxTrailers: 2,
      },
    });
    expect(res.statusCode).toBe(200);
    expect(body.manifestUrl).toBe(before);
    expect(body.settings).toMatchObject({
      preferredLanguage: 'fr-FR',
      fallbackLanguages: ['en', 'de'],
      preferredQuality: 'best-compatible',
      maxTrailers: 2,
    });
    const manifest = (await world.app.inject(`${world.base}/manifest.json`)).json();
    expect(manifest.name).toBe('TrailerDock (FR)');
  });

  it('rejects invalid settings with 400 and the offending path, and stores nothing', async () => {
    const world = await t.open();
    const cases: [Record<string, unknown>, string][] = [
      [{ preferredLanguage: 'not a tag' }, 'preferredLanguage'],
      [{ preferredLanguage: '' }, 'preferredLanguage'],
      [{ fallbackLanguages: ['de', 'zz zz'] }, 'fallbackLanguages.1'],
      [{ preferredQuality: 480 }, 'preferredQuality'],
      [{ maxTrailers: 0 }, 'maxTrailers'],
      [{ maxTrailers: 11 }, 'maxTrailers'],
      [{ maxTrailers: 2.5 }, 'maxTrailers'],
      [{ enabledProviders: ['nope'] }, 'enabledProviders'],
      [{ addonUrls: ['http://insecure.example/'] }, 'addonUrls.0'],
      [{ addonUrls: ['https://u:p@a.example/'] }, 'addonUrls.0'],
      [{ addonUrls: ['not a url'] }, 'addonUrls.0'],
      [{ output: { links: 'yes' } }, 'output.links'],
      // Settings are strict: a misspelt key is an error, not silently dropped.
      [{ typo: 1 }, ''],
      [{ output: { links: true, nope: 1 } }, ''],
    ];
    for (const [settings, path] of cases) {
      const { res, body } = await t.api('PUT', `/api/profiles/${world.profileId}`, { settings });
      expect(res.statusCode, JSON.stringify(settings)).toBe(400);
      expect(body.error).toBe('validation');
      expect(body.issues.length).toBeGreaterThan(0);
      if (path) expect(body.issues.map((i: { path: string }) => i.path)).toContain(path);
    }
    expect((await t.api('GET', `/api/profiles/${world.profileId}`)).body.settings.preferredLanguage).toBe(
      'de-DE',
    );
    // A valid change right after the rejected ones still goes through.
    expect(
      (await t.api('PUT', `/api/profiles/${world.profileId}`, { settings: { maxTrailers: 3 } })).res
        .statusCode,
    ).toBe(200);
  });

  it('creates and deletes profiles; the last one is protected; unknown ids 404', async () => {
    const world = await t.open();
    const created = await t.api('POST', '/api/profiles', {
      name: 'Kids',
      settings: { preferredLanguage: 'en-GB' },
    });
    expect(created.res.statusCode).toBe(201);
    expect(created.body.id).toMatch(/^[A-Za-z0-9_-]{16}$/);
    expect(created.body.manifestUrl).toContain(`/p/${created.body.id}/manifest.json`);
    expect((await world.app.inject(`/p/${created.body.id}/manifest.json`)).json().name).toBe(
      'TrailerDock (EN)',
    );
    expect((await t.api('DELETE', `/api/profiles/${created.body.id}`)).res.statusCode).toBe(204);
    expect((await t.api('GET', `/api/profiles/${created.body.id}`)).res.statusCode).toBe(404);
    expect((await t.api('DELETE', `/api/profiles/${world.profileId}`)).res.statusCode).toBe(409);
    expect((await t.api('PUT', '/api/profiles/doesnotexist1', { settings: {} })).res.statusCode).toBe(404);
    expect((await t.api('POST', '/api/profiles', { settings: { maxTrailers: 99 } })).res.statusCode).toBe(
      400,
    );
  });
});

// Every body is validated: bad input is a 400 with an error, never a 500.
describe('API body validation', () => {
  it('profile update answers 400 for malformed bodies', async () => {
    const world = await t.open();
    const bad: unknown[] = [
      { name: 123 },
      { name: '' },
      { name: '   ' },
      { name: 'x'.repeat(61) },
      { name: ['a'] },
      { name: null },
      { settings: 'nope' },
      { settings: [] },
      { settings: 5 },
      { unknown: true },
      [],
      'text',
      42,
    ];
    for (const payload of bad) {
      const { res, body } = await t.api('PUT', `/api/profiles/${world.profileId}`, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(body.error).toBeTruthy();
    }
  });

  it('profile create answers 400 for malformed bodies', async () => {
    await t.open();
    for (const payload of [{ name: 123 }, { name: '' }, { settings: 'x' }, 'text'])
      expect((await t.api('POST', '/api/profiles', payload)).res.statusCode, JSON.stringify(payload)).toBe(
        400,
      );
  });

  it('Apple override bodies and ids are validated', async () => {
    await t.open();
    const bad: [string, unknown][] = [
      ['tt1234567', { appleId: 1, kind: 'movie' }],
      ['tt1234567', { appleId: 'umc.cmc.x', kind: 5 }],
      ['tt1234567', { appleId: 'umc.cmc.x' }],
      ['tt1234567', { kind: 'movie' }],
      ['tt1234567', {}],
      ['tt1234567', []],
      ['tt1234567', 'text'],
      ['tt1234567', { appleId: 'x'.repeat(200), kind: 'movie' }],
      ['tt1234567', { appleId: 'not-an-apple-id', kind: 'movie' }],
      ['tt1234567', { appleId: 'umc.cmc.abc/../x', kind: 'movie' }],
      ['tt1234567', { appleId: 'umc.cmc.abc', kind: 'film' }],
      ['nope', { appleId: 'umc.cmc.abc', kind: 'movie' }],
    ];
    for (const [imdbId, payload] of bad) {
      const { res } = await t.api('PUT', `/api/overrides/${imdbId}`, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
    }
  });

  it('on-demand resolve bodies are validated', async () => {
    await t.open();
    const bad: unknown[] = [
      { imdbId: 5 },
      { imdbId: 'nope' },
      { imdbId: 'tt1234567', type: 'tv' },
      { imdbId: 'tt1234567', profileId: 5 },
      { imdbId: 'tt1234567', profileId: '../x' },
      {},
      [],
    ];
    for (const payload of bad)
      expect((await t.api('POST', '/api/resolve', payload)).res.statusCode, JSON.stringify(payload)).toBe(
        400,
      );
  });

  it('trims names, and accepts valid bodies and an empty body', async () => {
    const world = await t.open();
    const res = await t.api('PUT', `/api/profiles/${world.profileId}`, { name: '  Living room  ' });
    expect(res.res.statusCode).toBe(200);
    expect(res.body.name).toBe('Living room');
    expect(
      (await world.app.inject({ method: 'PUT', url: `/api/profiles/${world.profileId}`, headers: t.H }))
        .statusCode,
    ).toBe(200);
  });

  it('malformed JSON is a 400 and unexpected errors are a plain 500 without internals', async () => {
    const world = await t.open();
    const res = await world.app.inject({
      method: 'PUT',
      url: `/api/profiles/${world.profileId}`,
      headers: { ...t.H, 'content-type': 'application/json' },
      payload: '{"name":',
    });
    expect(res.statusCode).toBe(400);
    world.services.history.listSliced = async () => {
      throw new Error('secret internals /home/x');
    };
    const boom = await world.app.inject('/api/requests');
    expect(boom.statusCode).toBe(500);
    expect(boom.body).not.toContain('internals');
  });
});

describe('health', () => {
  it('answers ok', async () => {
    const { app } = buildApp(loadEnv({ LOG_LEVEL: 'silent', DATA_DIR: ':memory:' }));
    const res = await app.inject('/health');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ status: 'ok' });
  });
});

describe('providers endpoint', () => {
  it('lists providers with key requirement, availability and the last status/error', async () => {
    await t.open({}, worldRoutes([[/api\.mubi\.com/, () => new Response('down', { status: 500 })]]));
    await t.meta('tt15398776');
    const { body } = await t.api('GET', '/api/providers');
    const by = Object.fromEntries(body.providers.map((p: { id: string }) => [p.id, p]));
    // Discovery providers (YouTube ids only: KinoCheck, TMDB) are not listed for the UI.
    expect(by['tmdb']).toBeUndefined();
    expect(by['kinocheck']).toBeUndefined();
    expect(body.providers.every((p: { kind: string }) => p.kind === 'direct')).toBe(true);
    expect(by['apple-tv']).toMatchObject({ available: true, requiresEnv: [] });
    expect(by['apple-tv'].last).toMatchObject({ status: 'ok' });
    expect(by['mubi'].last).toMatchObject({ status: 'failed', error: expect.stringContaining('500') });
    expect(by['stremio-addon'].last).toBeNull();
  });
});

describe('Apple id overrides API', () => {
  it('lists, adds and deletes; an override makes Die Odyssee resolve through Apple', async () => {
    const world = await t.open();
    const apple = (m: Awaited<ReturnType<typeof t.meta>>) =>
      m.meta.trailerStreams.some((s) => s.url.includes('play-edge.itunes.apple.com'));
    expect((await t.api('GET', '/api/overrides')).body).toEqual({ overrides: [] });
    expect(apple(await t.meta('tt33764258'))).toBe(false);

    const put = await t.api('PUT', '/api/overrides/tt33764258', {
      appleId: 'umc.cmc.6eajl34lcx7px4ru72dciw40r',
      kind: 'movie',
    });
    expect(put.res.statusCode).toBe(200);
    expect(put.body).toEqual({
      imdbId: 'tt33764258',
      appleId: 'umc.cmc.6eajl34lcx7px4ru72dciw40r',
      kind: 'movie',
    });
    expect((await t.api('GET', '/api/overrides')).body.overrides).toHaveLength(1);
    // The title is fetched again by the indexer; the next lookup is served from the new answer.
    await world.services.index!.deliver();
    await world.services.scheduler.drain();

    const after = await t.meta('tt33764258');
    expect(after.meta.trailerStreams[0]!.url).toContain('play-edge.itunes.apple.com');
    expect(after.meta.trailerStreams[0]!.title).toMatch(/Apple TV/);

    expect((await t.api('DELETE', '/api/overrides/tt33764258')).res.statusCode).toBe(204);
    expect((await t.api('GET', '/api/overrides')).body.overrides).toEqual([]);
    await world.services.index!.deliver();
    await world.services.scheduler.drain();
    expect(apple(await t.meta('tt33764258'))).toBe(false);
  });
});

describe('no secrets in API output', () => {
  it('history snapshots mask addon URLs and redact secret query parameters', async () => {
    const world = await t.open(
      {},
      worldRoutes([
        [/addon\.example\/personalTOKEN123\/manifest\.json/, { resources: ['meta'] }],
        [
          /addon\.example\/personalTOKEN123\/meta\/movie\/tt15398776\.json/,
          {
            meta: {
              trailerStreams: [
                { title: 'Trailer · DE', url: 'https://media.example/c.mp4?api_key=SUPERSECRETKEY&x=1' },
              ],
            },
          },
        ],
      ]),
    );
    await t.api('PUT', `/api/profiles/${world.profileId}`, {
      settings: {
        enabledProviders: ['stremio-addon'],
        addonUrls: ['https://addon.example/personalTOKEN123/manifest.json'],
      },
    });
    await t.meta('tt15398776');
    const list = JSON.stringify((await t.api('GET', '/api/requests')).body);
    const id = (await t.api('GET', '/api/requests')).body.items[0].id;
    const detail = JSON.stringify((await t.api('GET', `/api/requests/${id}`)).body);
    const log = (await world.app.inject(`/api/requests/${id}/log.txt`)).body;
    for (const text of [list, detail, log]) {
      expect(text).not.toContain('SUPERSECRETKEY');
      expect(text).not.toContain('personalTOKEN123');
    }
    expect(detail).toContain('https://addon.example/…');
    expect(detail).toContain('api_key=REDACTED');
  });

  it('the session, provider and profile endpoints expose no secrets', async () => {
    await t.open({
      TMDB_API_KEY: 'tmdbSECRET0123456789', // gitleaks:allow (a made-up value for a redaction test)
      SESSION_SECRET: 'x'.repeat(40),
      OIDC_CLIENT_SECRET: 'oidcSECRETvalue123',
    });
    const text = JSON.stringify([
      (await t.api('GET', '/api/session')).body,
      (await t.api('GET', '/api/providers')).body,
      (await t.api('GET', '/api/profiles')).body,
    ]);
    for (const secret of ['tmdbSECRET0123456789', 'xxxxxxxxxxxxxxxx', 'oidcSECRETvalue123'])
      expect(text).not.toContain(secret);
  });
});

describe('static web UI', () => {
  it('is protected like the API, falls back to the SPA shell, and never shadows API or addon 404s', async () => {
    const { mkdtempSync, writeFileSync, mkdirSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const root = mkdtempSync(join(tmpdir(), 'td-web-'));
    writeFileSync(join(root, 'index.html'), '<!doctype html><title>TrailerDock UI</title>');
    mkdirSync(join(root, 'assets'));
    writeFileSync(join(root, 'assets', 'app.js'), 'console.log(1)');
    writeFileSync(join(root, 'favicon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    let world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true' }, { webRoot: root });
    expect((await world.app.inject('/')).body).toContain('TrailerDock UI');
    expect((await world.app.inject('/assets/app.js')).statusCode).toBe(200);
    expect((await world.app.inject('/history/abcd1234')).body).toContain('TrailerDock UI');
    expect((await world.app.inject('/settings')).body).toContain('TrailerDock UI');
    const api404 = await world.app.inject('/api/nope');
    expect(api404.statusCode).toBe(404);
    expect(api404.headers['content-type']).toContain('json');
    expect((await world.app.inject('/hls/nope/x')).statusCode).toBe(404);
    await world.app.close();

    // With OIDC configured and no session, the shell and the assets stay behind the login redirect.
    world = await buildWorld(
      worldRoutes(),
      { OIDC_CLIENT_ID: 'c', POCKET_ID_HOSTNAME: 'id.example', SESSION_SECRET: 's'.repeat(40) },
      { webRoot: root },
    );
    try {
      for (const url of ['/', '/assets/app.js', '/settings']) {
        const res = await world.app.inject(url);
        expect(res.statusCode, url).toBe(302);
        expect(res.headers.location).toContain('/auth/login');
      }
      expect((await world.app.inject('/favicon.svg')).statusCode).toBe(200);
    } finally {
      await world.app.close();
    }
  });
});

function patchLanguage(language: string) {
  const { services, profileId } = t.world();
  const profile = services.profiles.get(profileId)!;
  services.profiles.update(profileId, { ...profile.settings, preferredLanguage: language });
}

describe('request history API', () => {
  it('lists requests newest first with filters, and serves detail and the text log', async () => {
    const world = await t.open();
    await t.meta('tt15398776');
    await t.meta('tt16311594');
    patchLanguage('ja-JP');
    await t.meta('tt15398776');

    const all = (await t.api('GET', '/api/requests')).body;
    expect(all.total).toBe(3);
    expect(all.items[0]).toMatchObject({ imdbId: 'tt15398776', result: 'none' });
    expect(all.items[2]).toMatchObject({
      imdbId: 'tt15398776',
      result: 'preferred',
      title: 'Oppenheimer',
      year: '2023',
      type: 'movie',
    });
    expect(all.items[2].poster).toMatch(/^https:\/\//);
    expect(all.items[2].chosen).toMatchObject({
      providerId: 'apple-tv',
      language: 'de-DE',
      evidence: 'track',
      height: 1080,
      fallback: false,
    });
    expect(all.items[2]).not.toHaveProperty('log');
    expect(all.items[2]).not.toHaveProperty('candidates');

    expect((await t.api('GET', '/api/requests?result=none')).body.total).toBe(1);
    expect((await t.api('GET', '/api/requests?result=preferred')).body.total).toBe(2);
    expect((await t.api('GET', '/api/requests?provider=mubi')).body.total).toBe(3);
    expect((await t.api('GET', '/api/requests?provider=tmdb')).body.total).toBe(0);
    expect((await t.api('GET', '/api/requests?limit=1&offset=1')).body.items).toHaveLength(1);
    expect((await t.api('GET', "/api/requests?result=x'%20OR%201=1--")).body.total).toBe(3);

    const detail = (await t.api('GET', `/api/requests/${all.items[2].id}`)).body;
    expect(detail.providers.map((p: { providerId: string }) => p.providerId)).toEqual([
      'apple-tv',
      'webedia',
      'mubi',
    ]);
    expect(detail.candidates.length).toBeGreaterThan(2);
    expect(detail.output.trailerStreams[0].url).toContain('play-edge.itunes.apple.com');

    const log = await world.app.inject(`/api/requests/${all.items[2].id}/log.txt`);
    expect(log.statusCode).toBe(200);
    expect(log.headers['content-type']).toContain('text/plain');
    expect(log.headers['content-disposition']).toContain('attachment');
    expect(log.body).toContain(`req=${all.items[2].id} tt15398776 movie "Oppenheimer"`);

    expect((await t.api('GET', '/api/requests/zzzzzzzz')).res.statusCode).toBe(404);
    expect((await t.api('GET', '/api/requests/../etc/passwd')).res.statusCode).toBe(404);
  });

  it('re-run uses the current settings and the cache (no new provider traffic) and links to the original', async () => {
    const world = await t.open();
    await t.meta('tt15398776');
    const original = (await t.api('GET', '/api/requests')).body.items[0];
    expect(original.result).toBe('preferred');
    const profile = world.services.profiles.get(world.profileId)!;
    world.services.profiles.update(world.profileId, { ...profile.settings, maxTrailers: 1 });
    const calls = world.fake.calls.length;
    const { res, body } = await t.api('POST', `/api/requests/${original.id}/rerun`);
    expect(res.statusCode).toBe(200);
    expect(body.result).toBe('preferred');
    expect(body.output.trailerCount).toBe(1);
    expect(body.settings.maxTrailers).toBe(1);
    expect(body.rerunOf).toBe(original.id);
    expect(body.id).not.toBe(original.id);
    expect(world.fake.calls.length).toBe(calls);
    expect((await t.api('GET', '/api/requests')).body.total).toBe(2);
  });

  it('re-run of a request whose profile was deleted answers 409', async () => {
    const world = await t.open();
    const second = (await t.api('POST', '/api/profiles', { name: 'tmp' })).body.id;
    await world.app.inject(`/p/${second}/meta/movie/tt15398776.json`);
    const request = (await t.api('GET', '/api/requests')).body.items[0];
    await t.api('DELETE', `/api/profiles/${second}`);
    expect((await t.api('POST', `/api/requests/${request.id}/rerun`)).res.statusCode).toBe(409);
  });

  it('on-demand resolve records a request', async () => {
    await t.open();
    const { res, body } = await t.api('POST', '/api/resolve', { imdbId: 'tt16311594', type: 'movie' });
    expect(res.statusCode).toBe(200);
    expect(body.output.trailerCount).toBeGreaterThan(0);
  });
});

const INDEX = { AUTH_DISABLED: 'true' };
const NOW = Date.parse('2026-12-21T12:00:00Z');

let world: World | undefined;
afterEach(async () => {
  await world?.app.close();
  world = undefined;
});

const mp4 = (providerId: string, lang: string, evidence: 'label' | 'track' = 'label'): Candidate => ({
  id: `${providerId}-${lang}`,
  providerId,
  kind: 'trailer',
  url: `https://cdn.example/${providerId}/${lang}.mp4`,
  container: 'mp4',
  height: 1080,
  audio: [{ lang, evidence }],
});

describe('unique preferred wins', () => {
  function seed() {
    const db = openDb(':memory:');
    const answer = db.prepare(
      "INSERT INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, reason, trailers, built_at, fresh_until) VALUES (?, ?, 'movie', 'f', '{}', ?, '', 1, ?, ?)",
    );
    const candidate = db.prepare(
      "INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES (?, 'movie', ?, ?, ?, ?)",
    );
    const outcome = (candidates: Candidate[]) =>
      JSON.stringify({
        status: candidates.length ? 'ok' : 'empty',
        candidates,
        durationMs: 1,
        notes: [],
        at: NOW,
      });
    // tt1: only Filmstarts has German -> a unique win for webedia (Apple has English only)
    answer.run('de', 'tt0000001', 'preferred', NOW - 86400_000, NOW + 1);
    candidate.run('tt0000001', 'webedia', 'de', outcome([mp4('webedia', 'de')]), NOW);
    candidate.run('tt0000001', 'apple-tv', 'de', outcome([mp4('apple-tv', 'en', 'track')]), NOW);
    // tt2: Apple and MUBI both have German -> no unique win
    answer.run('de', 'tt0000002', 'preferred', NOW - 86400_000, NOW + 1);
    candidate.run('tt0000002', 'apple-tv', 'de', outcome([mp4('apple-tv', 'de', 'track')]), NOW);
    candidate.run('tt0000002', 'mubi', 'de', outcome([mp4('mubi', 'de-DE')]), NOW);
    // tt3: two profiles; Plex is the only French source, Apple the only German one (per-language rows)
    answer.run('de', 'tt0000003', 'preferred', NOW - 3600_000, NOW + 1);
    answer.run('fr', 'tt0000003', 'preferred', NOW - 3600_000, NOW + 1);
    candidate.run('tt0000003', 'apple-tv', 'de', outcome([mp4('apple-tv', 'de', 'track')]), NOW);
    candidate.run('tt0000003', 'plex', 'fr', outcome([mp4('plex', 'fr')]), NOW);
    // tt4: built 20 days ago -> outside the 14 days
    answer.run('de', 'tt0000004', 'preferred', NOW - 20 * 86400_000, NOW + 1);
    candidate.run('tt0000004', 'webedia', 'de', outcome([mp4('webedia', 'de')]), NOW);
    // tt5: a fallback answer is not a preferred win
    answer.run('de', 'tt0000005', 'fallback', NOW - 3600_000, NOW + 1);
    candidate.run('tt0000005', 'webedia', 'de', outcome([mp4('webedia', 'en')]), NOW);
    return db;
  }
  const settings = {
    de: { ...DEFAULT_SETTINGS, preferredLanguage: 'de-DE', fallbackEnabled: true, fallbackLanguages: ['en'] },
    fr: { ...DEFAULT_SETTINGS, preferredLanguage: 'fr-FR' },
  } as Record<string, typeof DEFAULT_SETTINGS>;

  it('counts a title/profile once for the only source with eligible preferred audio (fallback ignored)', async () => {
    const db = seed();
    const wins = createUniqueWins({ db, settingsOf: (id) => settings[id], now: () => NOW });
    expect(wins.get()).toBeNull(); // the first call starts the work off the request path
    const snapshot = await wins.refresh();
    expect(snapshot).toMatchObject({ days: 14, at: NOW, preferred: 4 });
    expect(snapshot.byProvider).toEqual({ webedia: 1, 'apple-tv': 1, plex: 1 });
    expect(wins.get()).toBe(snapshot);
  });

  it('skips answers of deleted profiles and survives damaged rows', async () => {
    const db = seed();
    db.prepare(
      "INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES ('tt0000002', 'movie', 'kinode', 'de', '{not json', 0)",
    ).run();
    const wins = createUniqueWins({ db, settingsOf: (id) => (id === 'de' ? settings['de'] : undefined) });
    const snapshot = await wins.refresh();
    expect(snapshot.preferred).toBe(3);
    expect(snapshot.byProvider).toEqual({ webedia: 1, 'apple-tv': 1 });
  });
});

describe('insights and stats API', () => {
  it('GET /api/insights: index readiness, backlog, budget and sources without discovery providers', async () => {
    world = await buildWorld(worldRoutes(), INDEX, {}, { settle: false });
    await world.services.ids('tt15398776', 'movie');
    await world.app.inject(`${world.base}/meta/movie/tt15398776.json`); // a miss
    await world.services.index!.deliver();
    await world.services.scheduler.drain();
    await world.services.index!.deliver();
    await world.app.inject(`${world.base}/meta/movie/tt15398776.json`); // now a hit
    const page = (await world.app.inject('/api/insights?range=24h')).json();
    expect(page.profileCount).toBe(1);
    expect(page.index).toMatchObject({ answers: expect.any(Number) });
    // one miss, then one hit: half of the lookups were answered from the local index
    expect(page.index.ready).toBe(0.5);
    expect(page.queue.byPriority).toHaveLength(5);
    expect(page.budget).toMatchObject({ requestsToday: expect.any(Number), requestsCap: expect.any(Number) });
    expect(page.budget.families.find((f: { name: string }) => f.name === 'webedia')).toMatchObject({
      cap: 800,
    });
    // the click on a title the index did not know was indexed: how long it took is reported
    expect(page.queue.timeToIndex.p0.n).toBe(1);
    expect(page.queue.timeToIndex.p0.medianMs).toEqual(expect.any(Number));
    expect(Array.isArray(page.budget.hosts)).toBe(true);
    expect('uniqueWins' in page.providers).toBe(true);
    const ids = page.providers.health.map((h: { id: string }) => h.id);
    expect(ids).not.toContain('kinocheck');
    expect(ids).not.toContain('tmdb');
  });

  it('GET /api/stats: the status line data of Home in index mode', async () => {
    world = await buildWorld(worldRoutes(), INDEX, {}, { settle: false });
    await world.app.inject(`${world.base}/meta/movie/tt15398776.json`);
    const stats = (await world.app.inject('/api/stats')).json();
    expect(stats.index).toMatchObject({ pauses: [] });
    expect(stats.index.ready === null || typeof stats.index.ready === 'number').toBe(true);
    expect(stats.profileCount).toBe(1);
  });
});
