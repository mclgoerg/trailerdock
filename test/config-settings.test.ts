import { afterEach, describe, expect, it } from 'vitest';
import { loadEnv } from '../src/config/env.js';
import { openDb } from '../src/db/index.js';
import { createOverrides } from '../src/ids/overrides.js';
import { buildRegistry, defaultProvidersFor, PROVIDER_IDS } from '../src/providers/index.js';
import { applyManaged, managedIds, readManaged, resolveProviders } from '../src/settings/managed.js';
import { createProfiles } from '../src/settings/store.js';
import { buildWorld, type World, worldRoutes } from './helpers/world.js';
import { settingsSchema } from '../src/settings/schema.js';
import { createServices } from '../src/services.js';
import { legacyDefaultProviders } from '../src/settings/legacy-defaults.js';

describe('env loading', () => {
  it('rejects an invalid port, and AUTH_DISABLED defaults to false', () => {
    expect(() => loadEnv({ PORT: 'abc' })).toThrow();
    expect(loadEnv({}).AUTH_DISABLED).toBe(false);
  });
});

const ID = 'k3J9x_Abc-1234567890';
const env = (vars: Record<string, string>) => loadEnv(vars);
const read = (vars: Record<string, string>, files: Record<string, string> = {}) =>
  readManaged(env(vars), (path) => {
    if (path in files) return files[path]!;
    throw new Error(`ENOENT ${path}`);
  });

let world: World | undefined;
afterEach(async () => {
  await world?.app.close();
  world = undefined;
});

describe('review fixes', () => {
  it('DEFAULT_LANGUAGE must be a language tag, and the start says so', () => {
    expect(() => loadEnv({ DEFAULT_LANGUAGE: 'german' })).toThrow(/DEFAULT_LANGUAGE/);
    expect(() => loadEnv({ DEFAULT_LANGUAGE: 'de_DE' })).not.toThrow();
    expect(() => loadEnv({ DEFAULT_LANGUAGE: '' })).not.toThrow();
  });

  it('PROFILE_ADDON_URLS splits on whitespace or a comma before the next URL; a comma inside a URL stays', () => {
    const config = read({
      PROFILE_ID: ID,
      PROFILE_ADDON_URLS: [
        'https://addon.example/providers=a,b|quality=1080/manifest.json, https://other.example/x',
        'https://third.example/y',
      ].join('\n'),
    })!;
    expect(config.profiles[0]!.settings.addonUrls).toEqual([
      'https://addon.example/providers=a,b|quality=1080/manifest.json',
      'https://other.example/x',
      'https://third.example/y',
    ]);
  });

  it('writes down what a profile had before the environment took it over', () => {
    const db = openDb(':memory:');
    const profiles = createProfiles(db);
    const mine = profiles.create('Mine', { preferredLanguage: 'fr-FR', maxTrailers: 9 });
    const result = applyManaged(read({ PROFILE_MAX_TRAILERS: '3' }), profiles, createOverrides(db));
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain(mine.id);
    expect(result.warnings[0]).toContain('"maxTrailers":9');
    // the same config on the next start changes nothing, so nothing is written down again
    expect(applyManaged(read({ PROFILE_MAX_TRAILERS: '3' }), profiles, createOverrides(db)).warnings).toEqual(
      [],
    );
  });
});

describe('PROFILE_* variables', () => {
  it('no variable means nothing is managed', () => {
    expect(read({})).toBeNull();
    expect(read({ PROFILE_LANGUAGE: '', PROFILE_NAME: '  ' })).toBeNull();
    // DEFAULT_LANGUAGE alone only seeds the first profile
    expect(read({ DEFAULT_LANGUAGE: 'fr-FR' })).toBeNull();
  });

  it('maps every variable to its setting; unset ones take the schema defaults', () => {
    const config = read({
      PROFILE_ID: ID,
      PROFILE_NAME: 'Family',
      PROFILE_LANGUAGE: 'pt_br',
      PROFILE_FALLBACK: 'true',
      PROFILE_FALLBACK_LANGUAGES: 'en, es',
      PROFILE_QUALITY: '2160',
      PROFILE_MAX_TRAILERS: '3',
      PROFILE_MAX_TRAILERS_SERIES: '12',
      PROFILE_PROVIDERS: 'apple-tv,plex',
      PROFILE_CORE: 'plex=core, apple-tv=optional',
      PROFILE_SEASON_FILL: 'false',
      PROFILE_LATEST_SEASON_FIRST: '1',
      PROFILE_UNKNOWN_LAST_RESORT: 'true',
      PROFILE_ADDON_URLS: 'https://addon.example/a, https://addon.example/b',
      PROFILE_OUTPUT_LINKS: 'true',
      PROFILE_OUTPUT_STREAM: 'false',
    })!;
    expect(config.source).toBe('env');
    expect(config.profiles).toHaveLength(1);
    expect(config.profiles[0]).toMatchObject({ id: ID, name: 'Family' });
    const db = openDb(':memory:');
    const profiles = createProfiles(db);
    applyManaged(config, profiles, createOverrides(db));
    expect(profiles.get(ID)!.settings).toEqual({
      preferredLanguage: 'pt-BR',
      fallbackLanguages: ['en', 'es'],
      fallbackEnabled: true,
      preferredQuality: 2160,
      enabledProviders: ['apple-tv', 'plex'],
      coreOverrides: { plex: true, 'apple-tv': false },
      maxTrailers: 3,
      maxTrailersSeries: 12,
      fillMissingSeasons: false,
      latestSeasonFirst: true,
      unknownLanguageLastResort: true,
      addonUrls: ['https://addon.example/a', 'https://addon.example/b'],
      output: { links: true, streamResource: false },
    });
  });

  it('without PROFILE_ID the oldest profile is managed with defaults for the rest; with one, it is created and others are left alone', () => {
    const db = openDb(':memory:');
    const profiles = createProfiles(db);
    const overrides = createOverrides(db);
    const old = profiles.create('Old', { preferredLanguage: 'de-DE', maxTrailers: 9, fallbackEnabled: true });
    // no PROFILE_ID: the oldest profile is managed and keeps its id; the rest are defaults, not what the database holds
    const result = applyManaged(read({ PROFILE_QUALITY: '720' }), profiles, overrides);
    expect([...result.ids]).toEqual([[old.id, 'env']]);
    expect(result.changed).toEqual([old.id]);
    const after = profiles.get(old.id)!;
    expect(after.name).toBe('Old');
    expect(after.settings).toMatchObject({
      preferredQuality: 720,
      preferredLanguage: 'en-US',
      maxTrailers: 5,
      fallbackEnabled: false,
    });
    // the same config again changes nothing
    expect(applyManaged(read({ PROFILE_QUALITY: '720' }), profiles, overrides).changed).toEqual([]);

    // a PROFILE_ID that does not exist is created; other profiles stay untouched
    const other = profiles.create('Mine', { preferredLanguage: 'fr-FR' });
    const created = applyManaged(read({ PROFILE_ID: ID, PROFILE_LANGUAGE: 'it-IT' }), profiles, overrides);
    expect(created.changed).toEqual([ID]);
    expect(profiles.get(ID)).toMatchObject({ name: 'default', settings: { preferredLanguage: 'it-IT' } });
    expect(profiles.get(other.id)!.settings.preferredLanguage).toBe('fr-FR');
    expect(managedIds(read({ PROFILE_ID: ID }), profiles.list()).has(other.id)).toBe(false);
    // without an id and without any profile, a fresh random id is created
    const empty = createProfiles(openDb(':memory:'));
    const fresh = applyManaged(
      read({ PROFILE_LANGUAGE: 'es-ES' }),
      empty,
      createOverrides(openDb(':memory:')),
    );
    expect(fresh.changed).toHaveLength(1);
    expect(empty.list()[0]).toMatchObject({ id: fresh.changed[0] });
  });

  it('PROFILE_LANGUAGE wins over DEFAULT_LANGUAGE, with a warning; DEFAULT_LANGUAGE alone still applies', () => {
    const both = read({ PROFILE_ID: ID, PROFILE_LANGUAGE: 'fr-FR', DEFAULT_LANGUAGE: 'de-DE' })!;
    expect(both.profiles[0]!.settings.preferredLanguage).toBe('fr-FR');
    expect(both.warnings[0]).toMatch(/PROFILE_LANGUAGE.*DEFAULT_LANGUAGE/);
    const alias = read({ PROFILE_ID: ID, PROFILE_MAX_TRAILERS: '2', DEFAULT_LANGUAGE: 'de-DE' })!;
    expect(alias.profiles[0]!.settings.preferredLanguage).toBe('de-DE');
    expect(alias.warnings).toEqual([]);
  });

  it('a wrong value stops the start and names the variable', () => {
    const bad: [Record<string, string>, RegExp][] = [
      [{ PROFILE_ID: 'short' }, /PROFILE_ID/],
      [{ PROFILE_NAME: 'x'.repeat(61) }, /PROFILE_NAME/],
      [{ PROFILE_LANGUAGE: 'not a language' }, /PROFILE_LANGUAGE/],
      [{ PROFILE_FALLBACK: 'maybe' }, /PROFILE_FALLBACK must be true or false/],
      [{ PROFILE_FALLBACK_LANGUAGES: 'en,fr,de,es,it,pt' }, /PROFILE_FALLBACK_LANGUAGES/],
      [{ PROFILE_QUALITY: '4k' }, /PROFILE_QUALITY/],
      [{ PROFILE_MAX_TRAILERS: '0' }, /PROFILE_MAX_TRAILERS/],
      [{ PROFILE_MAX_TRAILERS: 'many' }, /PROFILE_MAX_TRAILERS must be a whole number/],
      [{ PROFILE_MAX_TRAILERS_SERIES: '99' }, /PROFILE_MAX_TRAILERS_SERIES/],
      [{ PROFILE_PROVIDERS: 'apple-tv,nope' }, /PROFILE_PROVIDERS: unknown provider nope/],
      [{ PROFILE_PROVIDERS: 'apple-tv,-plex' }, /PROFILE_PROVIDERS mixes/],
      [{ PROFILE_CORE: 'plex' }, /PROFILE_CORE/],
      [{ PROFILE_CORE: 'plex=maybe' }, /PROFILE_CORE/],
      [{ PROFILE_CORE: 'nope=core' }, /PROFILE_CORE: unknown provider/],
      [{ PROFILE_SEASON_FILL: 'x' }, /PROFILE_SEASON_FILL/],
      [{ PROFILE_ADDON_URLS: 'http://insecure.example/' }, /PROFILE_ADDON_URLS/],
      [{ PROFILE_OUTPUT_LINKS: 'x' }, /PROFILE_OUTPUT_LINKS/],
    ];
    for (const [vars, message] of bad) expect(() => read({ ...vars }), JSON.stringify(vars)).toThrow(message);
  });

  it('PROFILE_PROVIDERS: default, a full list, or changes against the language defaults', () => {
    expect(resolveProviders('default', 'de-DE')).toBeUndefined();
    expect(resolveProviders('', 'de-DE')).toBeUndefined();
    expect(resolveProviders('apple-tv, mubi', 'de-DE')).toEqual(['apple-tv', 'mubi']);
    const de = resolveProviders('+stremio-addon', 'de-DE')!;
    expect(de).toContain('mediathek');
    expect(de.at(-1)).toBe('stremio-addon');
    const minusPlex = resolveProviders('-plex,-itunes', 'fr-FR')!;
    expect(minusPlex).toContain('apple-tv');
    expect(minusPlex).not.toContain('plex');
    expect(minusPlex).not.toContain('itunes');
    // the delta is relative to the profile language
    const config = read({ PROFILE_ID: ID, PROFILE_LANGUAGE: 'pl-PL', PROFILE_PROVIDERS: '-plex' })!;
    expect(config.profiles[0]!.settings.enabledProviders).toContain('filmweb');
    expect(config.profiles[0]!.settings.enabledProviders).not.toContain('plex');
  });

  it('knows every provider of the registry', () => {
    expect([...PROVIDER_IDS].sort()).toEqual(
      buildRegistry(env({ TMDB_API_KEY: 'x' }))
        .info.map((p) => p.id)
        .sort(),
    );
  });
});

describe('CONFIG_FILE', () => {
  const file = JSON.stringify({
    profiles: [
      { id: ID, name: 'Deutsch', settings: { preferredLanguage: 'de-DE', maxTrailers: 4 } },
      { id: 'second_profile_id_0001', settings: { preferredLanguage: 'fr-FR' } },
    ],
    appleOverrides: {
      tt1234567: 'umc.cmc.abc123',
      tt7654321: { appleId: 'umc.cmc.def456', kind: 'show' },
    },
  });

  it('manages several profiles and the Apple overrides, and a second run changes nothing', () => {
    const db = openDb(':memory:');
    const profiles = createProfiles(db);
    const overrides = createOverrides(db);
    const config = read({ CONFIG_FILE: '/config/td.json' }, { '/config/td.json': file })!;
    expect(config.source).toBe('file');
    const first = applyManaged(config, profiles, overrides);
    expect([...first.ids.entries()]).toEqual([
      [ID, 'file'],
      ['second_profile_id_0001', 'file'],
    ]);
    expect(first.changed).toEqual([ID, 'second_profile_id_0001']);
    expect(profiles.get(ID)).toMatchObject({ name: 'Deutsch', settings: { maxTrailers: 4 } });
    expect(profiles.get('second_profile_id_0001')!.name).toBe('profile');
    expect(overrides.get('tt1234567')).toMatchObject({ appleId: 'umc.cmc.abc123', kind: 'movie' });
    expect(overrides.get('tt7654321')).toMatchObject({ kind: 'show' });
    expect(first.changedOverrides).toHaveLength(2);
    const second = applyManaged(config, profiles, overrides);
    expect(second.changed).toEqual([]);
    expect(second.changedOverrides).toEqual([]);
  });

  it('excludes the PROFILE_* variables', () => {
    expect(() => loadEnv({ CONFIG_FILE: '/x.json', PROFILE_LANGUAGE: 'de-DE' })).toThrow(
      /CONFIG_FILE and PROFILE_LANGUAGE cannot be used together/,
    );
    expect(() => loadEnv({ CONFIG_FILE: '/x.json', PROFILE_ID: ID, PROFILE_NAME: 'a' })).toThrow(
      /PROFILE_ID, PROFILE_NAME/,
    );
    expect(() => loadEnv({ CONFIG_FILE: '/x.json', DEFAULT_LANGUAGE: 'de-DE' })).not.toThrow();
  });

  it('reports a bad file with the path of the problem', () => {
    const at = (content: unknown) =>
      read(
        { CONFIG_FILE: '/c.json' },
        { '/c.json': typeof content === 'string' ? content : JSON.stringify(content) },
      );
    expect(() => at('{ nope')).toThrow(/CONFIG_FILE \(\/c.json\) cannot be read as JSON/);
    expect(() => read({ CONFIG_FILE: '/missing.json' })).toThrow(/CONFIG_FILE/);
    expect(() => at({})).toThrow(/CONFIG_FILE profiles/);
    expect(() => at({ profiles: [] })).toThrow(/CONFIG_FILE profiles/);
    expect(() => at({ profiles: [{ id: 'short' }] })).toThrow(/CONFIG_FILE profiles.0.id/);
    expect(() => at({ profiles: [{ id: ID }, { id: ID }] })).toThrow(/appears twice/);
    expect(() => at({ profiles: [{ id: ID, settings: { maxTrailers: 99 } }] })).toThrow(
      /CONFIG_FILE profiles.0.settings.maxTrailers/,
    );
    expect(() => at({ profiles: [{ id: ID, settings: { typo: 1 } }] })).toThrow(/profiles.0.settings/);
    expect(() => at({ profiles: [{ id: ID, settings: { enabledProviders: ['nope'] } }] })).toThrow(
      /unknown provider nope/,
    );
    expect(() => at({ profiles: [{ id: ID }], appleOverrides: { notanid: 'umc.cmc.a' } })).toThrow(
      /appleOverrides/,
    );
    expect(() => at({ profiles: [{ id: ID }], appleOverrides: { tt1234567: 'bogus' } })).toThrow(/Apple id/);
    expect(() => at({ profiles: [{ id: ID }], extra: 1 })).toThrow(/CONFIG_FILE/);
  });
});

describe('a managed profile in the running app', () => {
  it('is listed as managed and read-only in the API; other profiles stay editable', async () => {
    world = await buildWorld(worldRoutes(), {
      AUTH_DISABLED: 'true',
      PROFILE_ID: ID,
      PROFILE_LANGUAGE: 'de-DE',
      PROFILE_NAME: 'Home',
    });
    const w = world;
    expect(w.profileId).toBe(ID);
    expect(w.services.managed.changed).toEqual([ID]);
    const headers = { 'x-trailerdock': '1' };
    const list = (await w.app.inject({ url: '/api/profiles' })).json();
    expect(list.profiles).toHaveLength(1);
    expect(list.profiles[0]).toMatchObject({ id: ID, name: 'Home', managed: 'env' });

    const put = await w.app.inject({
      method: 'PUT',
      url: `/api/profiles/${ID}`,
      headers,
      payload: { name: 'Renamed', settings: { maxTrailers: 2 } },
    });
    expect(put.statusCode).toBe(409);
    expect(put.json()).toEqual({ error: 'managed by env' });
    expect(w.services.profiles.get(ID)!.name).toBe('Home');

    const created = (
      await w.app.inject({ method: 'POST', url: '/api/profiles', headers, payload: { name: 'Mine' } })
    ).json();
    expect(created).toMatchObject({ name: 'Mine', managed: null });
    // the new profile starts in the installation's language
    expect(created.settings.preferredLanguage).toBe('de-DE');
    const del = await w.app.inject({ method: 'DELETE', url: `/api/profiles/${ID}`, headers });
    expect(del.statusCode).toBe(409);
    expect(del.json()).toEqual({ error: 'managed by env' });
    const edit = await w.app.inject({
      method: 'PUT',
      url: `/api/profiles/${created.id}`,
      headers,
      payload: { settings: { maxTrailers: 2 } },
    });
    expect(edit.statusCode).toBe(200);
    expect(
      (await w.app.inject({ method: 'DELETE', url: `/api/profiles/${created.id}`, headers })).statusCode,
    ).toBe(204);
    expect(w.services.profiles.get(ID)).toBeDefined();
  });

  it('an instance without PROFILE_* manages nothing: every profile stays UI-managed', async () => {
    world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true' });
    expect(world.services.managed.ids.size).toBe(0);
    const list = (await world.app.inject({ url: '/api/profiles' })).json();
    expect(list.profiles[0].managed).toBeNull();
    const put = await world.app.inject({
      method: 'PUT',
      url: `/api/profiles/${world.profileId}`,
      headers: { 'x-trailerdock': '1' },
      payload: { settings: { maxTrailers: 2 } },
    });
    expect(put.statusCode).toBe(200);
  });
});

describe('settings schema', () => {
  it('stores language tags canonically and fills defaults for missing fields', () => {
    const parsed = settingsSchema.parse({
      preferredLanguage: ' DE_de ',
      fallbackLanguages: ['EN', 'zh-hans', 'ger', 'pt_br'],
    });
    expect(parsed.preferredLanguage).toBe('de-DE');
    expect(parsed.fallbackLanguages).toEqual(['en', 'zh-Hans', 'de', 'pt-BR']);
    expect(parsed.maxTrailers).toBe(5);
  });

  it('is strict: unknown keys are rejected at the top and inside output', () => {
    expect(() => settingsSchema.parse({ preferedLanguage: 'de-DE' })).toThrow();
    expect(() => settingsSchema.parse({ output: { links: true, streamResouce: true } })).toThrow();
  });
});

describe('DEFAULT_LANGUAGE', () => {
  it('is unset by default, and a fresh instance starts in en-US', () => {
    expect(loadEnv({}).DEFAULT_LANGUAGE).toBe('');
    expect(createProfiles(openDb(':memory:')).ensureDefault().settings.preferredLanguage).toBe('en-US');
  });

  it('sets the language of the first profile only; it is stored in canonical form', () => {
    const profiles = createProfiles(openDb(':memory:'));
    const first = profiles.ensureDefault({ preferredLanguage: 'pt_br' });
    expect(first.settings.preferredLanguage).toBe('pt-BR');
    // A second start does not touch the existing profile.
    expect(profiles.ensureDefault({ preferredLanguage: 'fr-FR' }).settings.preferredLanguage).toBe('pt-BR');
  });

  it('a language that is not a BCP-47 tag fails the first start with a clear message', () => {
    const profiles = createProfiles(openDb(':memory:'));
    expect(() => profiles.ensureDefault({ preferredLanguage: 'not a language' })).toThrow(/BCP-47/);
  });
});

/** A profile row as an older version stored it: explicit provider list, deviations only. */
function store(db: ReturnType<typeof openDb>, name: string, settings: Record<string, unknown>): string {
  const id = `${name}-profile-id`;
  db.prepare('INSERT INTO profiles (id, name, settings, created_at) VALUES (?, ?, ?, ?)').run(
    id,
    name,
    JSON.stringify(settings),
    Date.now(),
  );
  return id;
}

describe('profile migrations at startup', () => {
  it('moves profiles that still have the old default provider list, and leaves edited lists and the German default alone', () => {
    const db = openDb(':memory:');
    createProfiles(db).create('first', { preferredLanguage: 'de-DE' });
    const pl = store(db, 'pl', {
      preferredLanguage: 'pl-PL',
      enabledProviders: legacyDefaultProviders('pl-PL'),
    });
    const ja = store(db, 'ja', {
      preferredLanguage: 'ja-JP',
      enabledProviders: [...legacyDefaultProviders('ja-JP')].reverse(),
    });
    const frEdited = store(db, 'fr', {
      preferredLanguage: 'fr-FR',
      enabledProviders: [...legacyDefaultProviders('fr-FR'), 'stremio-addon'],
    });
    const de = store(db, 'de', {
      preferredLanguage: 'de-DE',
      enabledProviders: legacyDefaultProviders('de-DE'),
      coreOverrides: { webedia: false },
    });
    const before = createProfiles(db).get(de)!.settings;
    const services = createServices(loadEnv({ DATA_DIR: ':memory:', LOG_LEVEL: 'silent' }), { db });
    expect(services.profiles.get(pl)!.settings.enabledProviders).toEqual(defaultProvidersFor('pl-PL'));
    expect(services.profiles.get(pl)!.settings.enabledProviders).not.toContain('plex');
    expect(services.profiles.get(ja)!.settings.enabledProviders).toEqual(defaultProvidersFor('ja-JP'));
    expect(services.profiles.get(ja)!.settings.enabledProviders).not.toContain('webedia');
    expect(services.profiles.get(frEdited)!.settings.enabledProviders).toContain('stremio-addon');
    // The German profile keeps everything (its defaults did not change) and its core override
    expect(services.profiles.get(de)!.settings).toEqual(before);
    expect(defaultProvidersFor('de-DE')).toEqual(legacyDefaultProviders('de-DE'));
    services.db.close();
  });

  describe('retired providers', () => {
    let world: World | undefined;
    afterEach(async () => {
      await world?.app.close();
      world = undefined;
    });

    it('profiles lose KinoCheck and TMDB; a new profile never has them', async () => {
      world = await buildWorld(worldRoutes(), {}, {}, { settle: false });
      const { profiles } = world.services;
      const enabled = profiles.get(world.profileId)!.settings.enabledProviders;
      expect(enabled).not.toContain('kinocheck');
      expect(enabled).not.toContain('tmdb');
    });
  });
});
