import { describe, expect, it, afterEach } from 'vitest';
import { regionOf } from '../src/indexer/seeding.js';
import { createJustWatch } from '../src/ids/justwatch.js';
import { createHttp } from '../src/net/http.js';
import { storefrontFor } from '../src/providers/apple-tv.js';
import {
  buildRegistry,
  defaultProvidersFor,
  CLASSIC_PROVIDER_LANGUAGES,
  DEFAULT_ENABLED_PROVIDERS,
  ROUND_PROVIDER_LANGUAGES,
} from '../src/providers/index.js';
import { LANGUAGE_MARKETS, marketCountry } from '../src/providers/markets.js';
import { mubiCountry } from '../src/providers/mubi.js';
import { namedLanguage } from '../src/providers/language-names.js';
import { languageFromTitle } from '../src/providers/stremio-addon.js';
import { loadEnv } from '../src/config/env.js';
import { languageCoverage } from '../src/languages.js';
import { buildWorld, worldRoutes, type World } from './helpers/world.js';
import { settingsSchema } from '../src/settings/schema.js';

describe('markets and names', () => {
  describe('shared market table', () => {
    it('the nine tags that had no provider now have one (verified live on 2026-12-22)', () => {
      const withApple = { bg: 'bg', et: 'ee', hr: 'hr', lt: 'lt', lv: 'lv', sk: 'sk', sl: 'si', vi: 'vn' };
      for (const [tag, storefront] of Object.entries(withApple)) {
        expect(storefrontFor(tag), tag).toBe(storefront);
        expect(mubiCountry(tag), tag).toBe(storefront.toUpperCase());
        expect(regionOf(tag), tag).toBe(storefront.toUpperCase());
      }
      // Serbia: the Apple storefront has no movie pages, the MUBI market answers
      expect(storefrontFor('sr')).toBeNull();
      expect(mubiCountry('sr')).toBe('RS');
      expect(LANGUAGE_MARKETS['sr']).toMatchObject({ apple: false, mubi: true });
    });

    it('es-419 is Mexico, Hant is Taiwan, Hans is mainland China', () => {
      expect(storefrontFor('es-419')).toBe('mx');
      expect(mubiCountry('es-419')).toBe('MX');
      expect(regionOf('es-419')).toBe('MX');
      expect(storefrontFor('zh-Hant')).toBe('tw');
      expect(storefrontFor('zh-Hans')).toBe('cn');
      expect(storefrontFor('zh')).toBe('cn');
      expect(storefrontFor('zh-HK')).toBe('hk');
      expect(storefrontFor('zh-Hant-TW')).toBe('tw');
      // MUBI has no script-level market
      expect(mubiCountry('zh-Hant')).toBeNull();
      expect(mubiCountry('zh-TW')).toBe('TW');
    });

    it('keeps the earlier per-language mappings, and seeding derives its region from the same table (Greek is GR, not US; unknown languages stay US)', () => {
      const was: [string, string, string | null][] = [
        ['de-DE', 'de', 'DE'],
        ['de-AT', 'at', 'AT'],
        ['en', 'us', 'US'],
        ['pt', 'pt', 'PT'],
        ['pt-BR', 'br', 'BR'],
        ['ja', 'jp', 'JP'],
        ['nb', 'no', 'NO'],
        ['el', 'gr', 'GR'],
        ['cs', 'cz', 'CZ'],
      ];
      for (const [tag, storefront, mubi] of was) {
        expect(storefrontFor(tag), tag).toBe(storefront);
        expect(mubiCountry(tag), tag).toBe(mubi);
      }
      // Apple only, as before
      for (const tag of ['ro', 'uk', 'he', 'ar', 'th', 'id', 'hi', 'zh']) {
        expect(storefrontFor(tag), tag).not.toBeNull();
        expect(mubiCountry(tag), tag).toBeNull();
      }
      expect(storefrontFor('xx')).toBeNull();
      expect(storefrontFor('not a tag')).toBeNull();
      expect(regionOf('el')).toBe('GR');
      expect(regionOf('ru')).toBe('RU');
      expect(regionOf('cs-CZ')).toBe('CZ');
      expect(regionOf('de')).toBe('DE');
      expect(regionOf('pt-BR')).toBe('BR');
      expect(regionOf('sw')).toBe('US');
      expect(marketCountry('nonsense', 'seed')).toBe('US');
    });

    it('every tag the picker offers reaches at least one provider, or it is not offered', () => {
      const registry = buildRegistry(loadEnv({}));
      const none = ['bg', 'et', 'hr', 'lt', 'lv', 'sk', 'sl', 'vi', 'sr'].filter(
        (tag) => !registry.providers.some((p) => p.kind === 'direct' && p.supports(tag, 'movie')),
      );
      expect(none).toEqual([]);
    });
  });

  describe('language names', () => {
    it('one table names languages for Plex and the generic addons; dublado is Brazilian', () => {
      expect(namedLanguage('Trailer (Deutsch)')).toBe('de');
      expect(namedLanguage('Trailer Nederlands')).toBe('nl');
      expect(namedLanguage('Trailer dublado')).toBe('pt-BR');
      expect(languageFromTitle('Official Dutch Trailer')).toBe('nl');
      expect(languageFromTitle('Russian trailer')).toBe('ru');
      expect(languageFromTitle('한국어 예고편 Korean')).toBe('ko');
      expect(languageFromTitle('Trailer dublado')).toBe('pt-BR');
      expect(languageFromTitle('Trailer · DE')).toBe('de');
      expect(languageFromTitle('Trailer VF')).toBe('fr');
      expect(languageFromTitle('Rotten Tomatoes 1080p')).toBeNull();
      expect(languageFromTitle(undefined)).toBeNull();
    });
  });

  describe('JustWatch country', () => {
    const answer = (edges: unknown[] = []) =>
      new Response(JSON.stringify({ data: { popularTitles: { edges } } }), {
        headers: { 'content-type': 'application/json' },
      });
    const refused = () =>
      new Response(
        JSON.stringify({
          errors: [
            {
              message:
                'locale by the country code: couldn\'t get locale with country code "VN" from locale map',
            },
          ],
          data: null,
        }),
        { headers: { 'content-type': 'application/json' } },
      );

    function client(handler: (body: { variables: { country: string; language: string } }) => Response) {
      const calls: { country: string; language: string }[] = [];
      const http = createHttp(async (_url, init) => {
        const body = JSON.parse(String((init as RequestInit).body));
        calls.push(body.variables);
        return handler(body);
      });
      return { calls, jw: createJustWatch({ http }) };
    }
    const input = { imdbId: 'tt1', type: 'movie' as const, titles: ['A title'] };

    it('searches the profile country; Germany keeps the German catalogue, the default is the US', async () => {
      const { calls, jw } = client(() => answer());
      await jw.findApple({ ...input, country: 'DE' });
      await jw.findApple({ ...input, country: 'BR' });
      await jw.findApple(input);
      await jw.findApple({ ...input, country: 'xx' });
      expect(calls.map((c) => [c.country, c.language])).toEqual([
        ['DE', 'de'],
        ['BR', 'en'],
        ['US', 'en'],
        ['US', 'en'],
      ]);
    });

    it('a country JustWatch does not know falls back to the US once, is remembered, and never opens the breaker', async () => {
      const { calls, jw } = client((body) => (body.variables.country === 'VN' ? refused() : answer()));
      for (let i = 0; i < 8; i++) expect(await jw.findApple({ ...input, country: 'VN' })).toBeUndefined();
      expect(calls.map((c) => c.country)).toEqual(['VN', 'US', ...Array(7).fill('US')]);
      expect(jw.disabled()).toBe(false);
    });
  });
});

describe('language coverage', () => {
  let world: World | undefined;
  afterEach(async () => {
    await world?.app.close();
    world = undefined;
  });

  describe('language coverage', () => {
    const registry = buildRegistry(loadEnv({}));
    const level = (tag: string) => languageCoverage(registry, tag)!.level;

    it('groups the measured languages as well supported and the rest by their sources', () => {
      for (const tag of ['de', 'de-DE', 'de-AT', 'en-US', 'en-GB', 'fr-FR', 'es', 'es-ES', 'it-IT', 'pt-BR'])
        expect(level(tag), tag).toBe('well');
      for (const tag of ['pl', 'ja']) expect(level(tag), tag).toBe('partial');
      // judged by their sources: Apple plus Plex, or Apple plus Beyazperde
      for (const tag of ['nl', 'es-MX', 'es-419', 'fr-CA', 'tr']) expect(level(tag), tag).toBe('partial');
      // Apple only, or the market-code guess alone
      for (const tag of ['cs', 'ko', 'ru', 'zh-CN', 'zh-TW', 'vi', 'bg', 'pt-PT'])
        expect(level(tag), tag).toBe('limited');
      expect(level('sr')).toBe('limited');
      expect(level('pt')).not.toBe('well');
      expect(languageCoverage(registry, 'not a tag')).toBeNull();
    });

    it('lists the sources with how they know the language, and the defaults; Spanish sources follow the dialect', () => {
      const fr = languageCoverage(registry, 'fr-FR')!;
      expect(fr.sources.map((s) => s.id)).toEqual(
        expect.arrayContaining(['apple-tv', 'plex', 'webedia', 'mubi']),
      );
      expect(fr.sources.find((s) => s.id === 'apple-tv')).toMatchObject({ evidence: 'track', core: true });
      expect(fr.sources.find((s) => s.id === 'webedia')).toMatchObject({ evidence: 'label', core: true });
      expect(fr.sources.find((s) => s.id === 'mubi')).toMatchObject({ evidence: 'market-code', core: false });
      // verified sources first, the guess last
      expect(fr.sources.at(-1)!.id).toBe('mubi');
      expect(fr.hint).toContain('Apple TV (audio tracks)');
      expect(fr.hint).toContain('market file, audio not verified');
      expect(fr.defaultProviders).toEqual(defaultProvidersFor('fr-FR'));
      expect(languageCoverage(registry, 'ko')!.hint).toMatch(/fallback to the original language/);
      // the generic addon is the user's own source, never listed
      expect(fr.sources.some((s) => s.id === 'stremio-addon')).toBe(false);
      // the Spanish sources follow the dialect: no SensaCine or eCartelera for Latin America
      const mx = languageCoverage(registry, 'es-MX')!.sources.map((s) => s.id);
      expect(mx).not.toContain('webedia');
      expect(mx).not.toContain('ecartelera');
      const es = languageCoverage(registry, 'es-ES')!.sources.map((s) => s.id);
      expect(es).toEqual(expect.arrayContaining(['webedia', 'ecartelera']));
    });

    it('the endpoint answers for several tags and rejects bad ones', async () => {
      world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true' });
      const ok = await world.app.inject('/api/language-coverage?tags=de-DE,pt-BR,pt_br,bg');
      expect(ok.statusCode).toBe(200);
      const { languages } = ok.json() as { languages: { asked: string; tag: string; level: string }[] };
      // one answer per asked tag, in the order asked, with the canonical tag next to what was written
      expect(languages.map((l) => [l.asked, l.tag])).toEqual([
        ['de-DE', 'de-DE'],
        ['pt-BR', 'pt-BR'],
        ['pt_br', 'pt-BR'],
        ['bg', 'bg'],
      ]);
      // a repeated parameter is a 400, not a crash
      expect((await world.app.inject('/api/language-coverage?tags=de&tags=fr')).statusCode).toBe(400);
      expect((await world.app.inject('/api/language-coverage')).statusCode).toBe(400);
      expect((await world.app.inject('/api/language-coverage?tags=de,not%20a%20tag')).statusCode).toBe(400);
      expect((await world.app.inject(`/api/language-coverage?tags=${'de,'.repeat(101)}`)).statusCode).toBe(
        400,
      );
    });
  });
});

describe('provider defaults and profile language', () => {
  let world: World | undefined;
  afterEach(async () => {
    await world?.app.close();
    world = undefined;
  });

  describe('provider defaults per profile language', () => {
    it('enables only the newer providers that cover the language', () => {
      const de = defaultProvidersFor('de-DE');
      expect(de).toEqual(
        expect.arrayContaining([
          ...DEFAULT_ENABLED_PROVIDERS,
          'plex',
          'itunes',
          'moviejones',
          'kinode',
          'mediathek',
          'ard',
        ]),
      );
      expect(de).not.toContain('comingsoon');
      expect(defaultProvidersFor('it-IT')).toEqual(expect.arrayContaining(['plex', 'comingsoon']));
      expect(defaultProvidersFor('it-IT')).not.toContain('moviejones');
      expect(defaultProvidersFor('pl')).toContain('filmweb');
      expect(defaultProvidersFor('es-ES')).toContain('ecartelera');
      // Webedia has no Japanese site and IVA no Japanese localization
      expect(defaultProvidersFor('ja-JP')).toEqual(['apple-tv', 'mubi', 'itunes']);
      expect(defaultProvidersFor('pt-BR')).toEqual(['apple-tv', 'webedia', 'mubi', 'itunes']);
      expect(defaultProvidersFor('pl-PL')).toEqual(['apple-tv', 'mubi', 'itunes', 'filmweb']);
      expect(defaultProvidersFor('en-US')).toEqual(['apple-tv', 'mubi', 'plex', 'itunes']);
      expect(defaultProvidersFor('fr-FR')).toEqual(['apple-tv', 'webedia', 'mubi', 'plex', 'itunes']);
      expect(defaultProvidersFor('nl')).toEqual(['apple-tv', 'mubi', 'plex', 'itunes']);
    });

    it('moviejones and kino.de leave the English defaults but still support English', () => {
      expect(defaultProvidersFor('en-US')).not.toContain('moviejones');
      expect(defaultProvidersFor('en-GB')).not.toContain('kinode');
      const registry = buildRegistry(loadEnv({}));
      for (const id of ['moviejones', 'kinode'])
        expect(registry.providers.find((p) => p.id === id)!.supports('en-US', 'movie')).toBe(true);
    });

    it('applies to settings without an explicit provider list only', () => {
      expect(settingsSchema.parse({ preferredLanguage: 'pl-PL' }).enabledProviders).toContain('filmweb');
      expect(
        settingsSchema.parse({ preferredLanguage: 'pl-PL', enabledProviders: ['mubi'] }).enabledProviders,
      ).toEqual(['mubi']);
    });

    it('the language table equals what each registered provider declares', () => {
      const { info } = buildRegistry(loadEnv({}));
      for (const [id, languages] of Object.entries({
        ...CLASSIC_PROVIDER_LANGUAGES,
        ...ROUND_PROVIDER_LANGUAGES,
      })) {
        const entry = info.find((p) => p.id === id);
        expect(entry, id).toBeDefined();
        expect(entry!.languages, id).toEqual(languages);
      }
      // every provider says which languages it covers
      expect(info.filter((p) => !p.languages).map((p) => p.id)).toEqual([]);
    });
  });

  describe('a new profile and a language change', () => {
    const headers = { 'x-trailerdock': '1' };

    it('a new profile starts in the installation language, or the one it brings', async () => {
      world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true', DEFAULT_LANGUAGE: 'fr-FR' });
      const w = world;
      expect((await w.app.inject('/api/session')).json()).toMatchObject({ defaultLanguage: 'fr-FR' });
      const fr = (
        await w.app.inject({ method: 'POST', url: '/api/profiles', headers, payload: { name: 'A' } })
      ).json();
      expect(fr.settings.preferredLanguage).toBe('fr-FR');
      expect(fr.settings.enabledProviders).toEqual(defaultProvidersFor('fr-FR'));
      const pl = (
        await w.app.inject({
          method: 'POST',
          url: '/api/profiles',
          headers,
          payload: { name: 'B', settings: { preferredLanguage: 'pl-PL' } },
        })
      ).json();
      expect(pl.settings.preferredLanguage).toBe('pl-PL');
      expect(pl.settings.enabledProviders).toContain('filmweb');
    });

    it('without any setting the schema default is en-US, not German', async () => {
      world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true', DEFAULT_LANGUAGE: '' });
      expect((await world.app.inject('/api/session')).json()).toMatchObject({ defaultLanguage: 'en-US' });
      const created = (
        await world.app.inject({ method: 'POST', url: '/api/profiles', headers, payload: { name: 'A' } })
      ).json();
      expect(created.settings.preferredLanguage).toBe('en-US');
    });

    it('an English list saved while the German portals were still on by default counts as untouched', async () => {
      world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true' });
      const w = world;
      const old = ['apple-tv', 'mubi', 'plex', 'itunes', 'moviejones', 'kinode'];
      const created = (
        await w.app.inject({
          method: 'POST',
          url: '/api/profiles',
          headers,
          payload: { name: 'old', settings: { preferredLanguage: 'en-US', enabledProviders: old } },
        })
      ).json();
      const changed = (
        await w.app.inject({
          method: 'PUT',
          url: `/api/profiles/${created.id}`,
          headers,
          payload: { settings: { ...created.settings, preferredLanguage: 'fr-FR' } },
        })
      ).json();
      expect(changed.settings.enabledProviders).toEqual(defaultProvidersFor('fr-FR'));
      expect(changed.settings.enabledProviders).toContain('webedia');
      // the coverage answer names the opt-in providers, so the Settings page applies the same rule
      const cov = (await w.app.inject('/api/language-coverage?tags=en-US')).json().languages[0];
      expect(cov.optIn).toEqual(['moviejones', 'kinode']);
    });

    it('a language change re-derives a provider list that was never edited, and keeps an edited one', async () => {
      world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true' });
      const w = world;
      const make = async (providers?: string[]) =>
        (
          await w.app.inject({
            method: 'POST',
            url: '/api/profiles',
            headers,
            payload: {
              name: 'x',
              settings: { preferredLanguage: 'de-DE', ...(providers ? { enabledProviders: providers } : {}) },
            },
          })
        ).json();
      const change = async (
        profile: { id: string; settings: Record<string, unknown> },
        preferredLanguage: string,
      ) =>
        (
          await w.app.inject({
            method: 'PUT',
            url: `/api/profiles/${profile.id}`,
            headers,
            payload: { settings: { ...profile.settings, preferredLanguage } },
          })
        ).json();
      const untouched = await make();
      expect(untouched.settings.enabledProviders).toContain('mediathek');
      const pl = await change(untouched, 'pl-PL');
      expect(pl.settings.enabledProviders).toEqual(defaultProvidersFor('pl-PL'));
      expect(pl.settings.enabledProviders).toContain('filmweb');
      expect(pl.settings.enabledProviders).not.toContain('mediathek');

      const edited = await make(['apple-tv', 'plex']);
      const kept = await change(edited, 'fr-FR');
      expect(kept.settings.enabledProviders).toEqual(['apple-tv', 'plex']);
      // the same language saved again changes nothing
      expect((await change(pl, 'pl-PL')).settings.enabledProviders).toEqual(defaultProvidersFor('pl-PL'));
    });
  });
});
