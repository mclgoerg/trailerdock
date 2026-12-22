import { describe, expect, it } from 'vitest';
import type { AudioInfo, Candidate, TrailerProvider } from '../src/providers/types.js';
import { compatibilityPenalty } from '../src/selection/score.js';
import { selectTrailers, type SelectionSettings } from '../src/selection/select.js';
import { buildWorld, type World } from './helpers/world.js';

const T = (tags: string[], bestCompatible = tags) => ({
  '2160': tags,
  '1080': tags,
  '720': tags,
  'best-compatible': bestCompatible,
});

const base: SelectionSettings = {
  preferredLanguage: 'de-DE',
  fallbackLanguages: ['en'],
  fallbackEnabled: false,
  preferredQuality: 1080,
  maxTrailers: 5,
};

let seq = 0;
function cand(partial: Partial<Candidate> & { audio?: AudioInfo[] }): Candidate {
  seq += 1;
  return {
    id: `c${seq}`,
    providerId: 'webedia',
    kind: 'trailer',
    url: `https://cdn.example/${seq}.mp4`,
    container: 'mp4',
    audio: [{ lang: 'de', evidence: 'label' }],
    ...partial,
  };
}
const de = (evidence: AudioInfo['evidence'] = 'label', extra: Partial<AudioInfo> = {}): AudioInfo[] => [
  { lang: 'de', evidence, ...extra },
];
const reasonOf = (r: ReturnType<typeof selectTrailers>, c: Candidate) => {
  const d = r.decisions.find((x) => x.candidateId === c.id)!.result;
  return d.decision === 'dropped' ? d.reason : `selected #${d.n}`;
};

describe('language match and evidence', () => {
  it('matches de-DE against de, de-DE and (weakly) de-AT; never against other languages', () => {
    const a = cand({ audio: [{ lang: 'de', evidence: 'label' }] });
    const b = cand({ audio: [{ lang: 'de-DE', evidence: 'label' }] });
    const c = cand({ audio: [{ lang: 'de-AT', evidence: 'label' }] });
    const d = cand({ audio: [{ lang: 'fr', evidence: 'label' }] });
    const r = selectTrailers([a, b, c, d], base);
    // `de` and `de-DE` are the same dialect (exact, in input order), `de-AT` is another region
    expect(r.selected.map((s) => s.candidate.id)).toEqual([a.id, b.id, c.id]);
    expect(reasonOf(r, d)).toMatch(/language fr not wanted/);
  });

  it('ranks evidence track > label > url-code > provider-default and never counts unknown', () => {
    const items = (['provider-default', 'url-code', 'label', 'track'] as const).map((e) =>
      cand({ audio: de(e), url: `https://cdn.example/${e}.mp4` }),
    );
    const unknown = cand({ audio: de('unknown') });
    const none = cand({ audio: [] });
    const r = selectTrailers([...items, unknown, none], base);
    expect(r.selected.map((s) => s.evidence)).toEqual(['track', 'label', 'url-code', 'provider-default']);
    expect(reasonOf(r, unknown)).toMatch(/language unknown/);
    expect(reasonOf(r, none)).toBe('no language information');
  });

  it('ignores audio-description tracks', () => {
    const ad = cand({ audio: de('track', { isAudioDescription: true }) });
    expect(selectTrailers([ad], base).selected).toEqual([]);
  });
});

describe('a trailer must start in the preferred language', () => {
  const hls = (over: Partial<Candidate['hls']> & object = {}, audio?: AudioInfo[]) =>
    cand({
      providerId: 'apple-tv',
      container: 'hls',
      height: 2160,
      url: 'https://play-edge.itunes.apple.com/x/playlist.m3u8',
      audio: audio ?? [
        { lang: 'en', evidence: 'track', isDefault: true },
        { lang: 'de', evidence: 'track' },
        { lang: 'de', evidence: 'track', isAudioDescription: true },
      ],
      hls: {
        multiAudio: true,
        defaultLang: 'en',
        trimmable: T(['de']),
        avc: true,
        masterUrl: 'https://play-edge.itunes.apple.com/x',
        ...over,
      },
    });

  it('a single-audio trailer in the language qualifies', () => {
    const c = cand({ audio: de() });
    expect(selectTrailers([c], base).selected[0]).toMatchObject({ mode: 'direct', language: 'de-DE' });
  });

  it('a trimmable multi-audio HLS qualifies and is emitted as trimmed master, capped at the preferred quality', () => {
    const r = selectTrailers([hls()], base);
    expect(r.selected[0]).toMatchObject({ mode: 'hls-trim', evidence: 'track', height: 1080 });
  });

  it('an untrimmable multi-audio HLS whose default differs is dropped with the reason', () => {
    const c = hls({ trimmable: T([]) });
    expect(reasonOf(selectTrailers([c], base), c)).toBe('multi-audio, default en, not trimmable');
  });

  it('an untrimmable multi-audio HLS whose default is the language qualifies as direct URL', () => {
    const c = hls({ trimmable: T([]), defaultLang: 'de' }, [
      { lang: 'de', evidence: 'track', isDefault: true },
      { lang: 'en', evidence: 'track' },
    ]);
    expect(selectTrailers([c], base).selected[0]).toMatchObject({ mode: 'direct' });
  });

  it('best-compatible without AVC variants cannot be trimmed', () => {
    const c = hls({ avc: false, trimmable: T(['de'], []) });
    expect(reasonOf(selectTrailers([c], { ...base, preferredQuality: 'best-compatible' }), c)).toMatch(
      /not trimmable/,
    );
  });

  it('a master without the language at all is dropped as unavailable', () => {
    const c = hls({ trimmable: T([]) }, [
      { lang: 'en', evidence: 'track', isDefault: true },
      { lang: 'es', evidence: 'track' },
    ]);
    expect(reasonOf(selectTrailers([c], base), c)).toMatch(/language not available/);
  });

  it('single-audio Apple store master is direct (Oppenheimer)', () => {
    const c = cand({
      providerId: 'apple-tv',
      container: 'hls',
      height: 1080,
      audio: [{ lang: 'de-DE', evidence: 'track', isDefault: true }],
      hls: { multiAudio: false, defaultLang: 'de-DE', trimmable: T(['de-DE']), avc: true, masterUrl: 'x' },
    });
    expect(selectTrailers([c], base).selected[0]).toMatchObject({ mode: 'direct', evidence: 'track' });
  });

  it('expiring URLs go through /play', () => {
    const c = cand({ expiresAt: Math.floor(Date.now() / 1000) + 3600 });
    expect(selectTrailers([c], base).selected[0]!.mode).toBe('play');
  });
});

describe('discovery candidates are never returned', () => {
  it('YouTube hits are dropped with a diagnostic and give result class youtube-only', () => {
    const yt = cand({
      providerId: 'kinocheck',
      url: undefined,
      container: undefined,
      ytId: 'abcDEF12345',
      audio: [{ lang: 'de', evidence: 'label' }],
    });
    const r = selectTrailers([yt], base);
    expect(r.selected).toEqual([]);
    expect(reasonOf(r, yt)).toBe('de YouTube trailer found – not directly playable');
    expect(r.resultClass).toBe('youtube-only');
    // a direct hit beats a YouTube hit
    const direct = cand({ audio: de() });
    expect(selectTrailers([yt, direct], base).resultClass).toBe('preferred');
  });
  it('a YouTube hit in another language is generic discovery noise', () => {
    const yt = cand({
      providerId: 'tmdb',
      url: undefined,
      ytId: 'abcDEF12345',
      audio: [{ lang: 'ja', evidence: 'label' }],
    });
    const r = selectTrailers([yt], base);
    expect(reasonOf(r, yt)).toBe('discovery only (YouTube, not directly playable)');
    expect(r.resultClass).toBe('none');
  });
});

describe('dedupe', () => {
  it('drops the same normalized URL (signature and expiry ignored) and merges the thumbnail', () => {
    const a = cand({
      url: 'https://i.example/v.mp4?Expires=1&Signature=a',
      audio: de('label'),
      thumbnail: undefined,
      expiresAt: 4_000_000_000,
    });
    const b = cand({
      url: 'https://I.example/v.mp4?Expires=2&Signature=b',
      audio: de('url-code'),
      thumbnail: 'https://t/x.jpg',
    });
    const r = selectTrailers([a, b], base);
    expect(r.selected).toHaveLength(1);
    expect(r.selected[0]!.candidate.id).toBe(a.id);
    expect(r.selected[0]!.candidate.thumbnail).toBe('https://t/x.jpg');
    expect(reasonOf(r, b)).toBe(`duplicate of ${a.id}`);
  });
  it('same language and both durations within ±1 s are duplicates; 3 s apart are not', () => {
    const a = cand({ durationSec: 120 });
    const b = cand({ durationSec: 121 });
    const c = cand({ durationSec: 124 });
    const unknown = cand({});
    const r = selectTrailers([a, b, c, unknown], base);
    expect(r.selected.map((s) => s.candidate.id)).toEqual([a.id, c.id, unknown.id]);
    expect(reasonOf(r, b)).toMatch(/^duplicate of/);
  });
  it('different languages with equal durations are not duplicates', () => {
    const a = cand({ durationSec: 120 });
    const b = cand({ durationSec: 120, audio: [{ lang: 'en', evidence: 'label' }] });
    expect(selectTrailers([a, b], { ...base, fallbackEnabled: true }).selected).toHaveLength(1); // en not needed
  });
});

describe('order', () => {
  it('language position, then evidence, then quality distance, kind, provider priority, original order', () => {
    const apple = cand({ providerId: 'apple-tv', audio: de('label'), height: 1080 });
    const webedia = cand({ providerId: 'webedia', audio: de('label'), height: 1080 });
    const mubi = cand({ providerId: 'mubi', audio: de('label'), height: 1080 });
    const addon = cand({ providerId: 'stremio-addon', audio: de('label'), height: 1080 });
    expect(
      selectTrailers([addon, mubi, webedia, apple], base).selected.map((s) => s.candidate.providerId),
    ).toEqual(['apple-tv', 'webedia', 'mubi', 'stremio-addon']);
    // the original order is the last tie-breaker
    const first = cand({ order: 1 });
    const second = cand({ order: 2 });
    expect(selectTrailers([second, first], base).selected.map((s) => s.candidate.id)).toEqual([
      first.id,
      second.id,
    ]);
  });
  it('prefers the heights closest to the preferred quality', () => {
    const h = (height: number) => cand({ height, url: `https://cdn.example/h${height}.mp4` });
    const r = selectTrailers([h(360), h(2160), h(1080), h(720)], base);
    expect(r.selected.map((s) => s.height)).toEqual([1080, 720, 360, 2160]);
    const r720 = selectTrailers([h(360), h(2160), h(1080), h(720)], { ...base, preferredQuality: 720 });
    expect(r720.selected[0]!.height).toBe(720);
    // best-compatible puts AVC-capable files before UHD files
    const best = selectTrailers([h(2160), h(1080)], { ...base, preferredQuality: 'best-compatible' });
    expect(best.selected.map((s) => s.height)).toEqual([1080, 2160]);
  });
  it('trailers before teasers before clips at equal quality', () => {
    const kinds = (['clip', 'teaser', 'trailer'] as const).map((kind) => cand({ kind, height: 1080 }));
    expect(selectTrailers(kinds, base).selected.map((s) => s.candidate.kind)).toEqual([
      'trailer',
      'teaser',
      'clip',
    ]);
  });
  it('evidence outranks quality', () => {
    const lowTrack = cand({ audio: de('track'), height: 360 });
    const highLabel = cand({ audio: de('label'), height: 1080 });
    expect(selectTrailers([highLabel, lowTrack], base).selected[0]!.candidate.id).toBe(lowTrack.id);
  });
});

describe('no match and fallback', () => {
  it('returns nothing and class none when the language is missing and fallback is off (ja-JP)', () => {
    const en = cand({ audio: [{ lang: 'en', evidence: 'label' }] });
    const r = selectTrailers([en], { ...base, preferredLanguage: 'ja-JP' });
    expect(r.selected).toEqual([]);
    expect(r.resultClass).toBe('none');
    expect(reasonOf(r, en)).toBe('fallback language en disabled');
    // enabled: the fallback hit is marked as such
    const on = selectTrailers([en], { ...base, preferredLanguage: 'ja-JP', fallbackEnabled: true });
    expect(on.selected[0]).toMatchObject({ fallback: true, language: 'en', languageIndex: 1 });
    expect(on.resultClass).toBe('fallback');
  });
  it('does not mix: fallback hits are dropped when the preferred language has hits', () => {
    const german = cand({});
    const en = cand({ audio: [{ lang: 'en', evidence: 'track' }] });
    const r = selectTrailers([en, german], { ...base, fallbackEnabled: true });
    expect(r.selected.map((s) => s.candidate.id)).toEqual([german.id]);
    expect(reasonOf(r, en)).toBe('language en not needed (de-DE available)');
    expect(r.resultClass).toBe('preferred');
  });
  it('walks the fallback list in order', () => {
    const fr = cand({ audio: [{ lang: 'fr', evidence: 'label' }] });
    const en = cand({ audio: [{ lang: 'en', evidence: 'label' }] });
    const r = selectTrailers([en, fr], {
      ...base,
      preferredLanguage: 'ja-JP',
      fallbackLanguages: ['fr', 'en'],
      fallbackEnabled: true,
    });
    expect(r.selected.map((s) => s.language)).toEqual(['fr']);
  });
  it('a trimmable HLS satisfies a fallback language too', () => {
    const c = cand({
      providerId: 'apple-tv',
      container: 'hls',
      height: 2160,
      audio: [
        { lang: 'en', evidence: 'track', isDefault: true },
        { lang: 'de', evidence: 'track' },
      ],
      hls: { multiAudio: true, defaultLang: 'en', trimmable: T(['de']), avc: true, masterUrl: 'x' },
    });
    const r = selectTrailers([c], { ...base, preferredLanguage: 'ja-JP', fallbackEnabled: true });
    expect(r.selected[0]).toMatchObject({ language: 'en', mode: 'direct', fallback: true });
  });
});

describe('limit and decisions', () => {
  it('applies maxTrailers and explains the rest', () => {
    const items = Array.from({ length: 4 }, () => cand({}));
    const r = selectTrailers(items, { ...base, maxTrailers: 2 });
    expect(r.selected).toHaveLength(2);
    expect(reasonOf(r, items[3]!)).toBe('over limit (maxTrailers=2)');
  });
  it('gives every candidate exactly one decision, in input order, with numbered selections', () => {
    const items = [cand({}), cand({ audio: [] }), cand({ url: undefined, ytId: 'abcDEF12345' }), cand({})];
    const r = selectTrailers(items, base);
    expect(r.decisions.map((d) => d.candidateId)).toEqual(items.map((i) => i.id));
    expect(
      r.decisions
        .filter((d) => d.result.decision === 'selected')
        .map((d) => (d.result as { n: number }).n)
        .sort(),
    ).toEqual([1, 2]);
  });
  it('returns an empty answer for no candidates', () => {
    expect(selectTrailers([], base)).toEqual({ selected: [], decisions: [], resultClass: 'none' });
  });
});

describe('dialects in selection', () => {
  const settings = (preferredLanguage: string): SelectionSettings => ({
    ...base,
    preferredLanguage,
    fallbackLanguages: [],
  });
  const track = (id: string, providerId: string, lang: string, evidence: 'track' | 'label') =>
    cand({ id, providerId, audio: [{ lang, evidence }], url: `https://cdn.example/${id}.mp4` });

  it('es-MX: a Castilian SensaCine file is no longer accepted, and an Apple es-419 track leads', () => {
    const sensacine = track('sensa', 'webedia', 'es-ES', 'label');
    const apple = track('apple', 'apple-tv', 'es-419', 'track');
    const plex = track('plex', 'plex', 'es', 'label');
    const r = selectTrailers([sensacine, plex, apple], settings('es-MX'));
    expect(r.selected.map((s) => s.candidate.id)).toEqual(['apple', 'plex']);
    expect(r.decisions.find((d) => d.candidateId === 'sensa')!.result.decision).toBe('dropped');
    // a Spanish (Spain) profile still takes SensaCine
    expect(selectTrailers([sensacine, apple], settings('es-ES')).selected.map((s) => s.candidate.id)).toEqual(
      ['sensa'],
    );
  });
});

describe('best-compatible ranks VP9/HEVC files last', () => {
  const c = (extra: Partial<Candidate>): Candidate => ({
    id: 'x',
    providerId: 'filmweb',
    kind: 'trailer',
    audio: [{ lang: 'pl', evidence: 'label' }],
    ...extra,
  });

  it('penalises a codec only under best-compatible, and prefers the AVC candidate even when VP9 is listed first', () => {
    expect(compatibilityPenalty(c({ codec: 'vp9' }), 'best-compatible')).toBe(1);
    expect(compatibilityPenalty(c({ codec: 'vp9' }), 1080)).toBe(0);
    expect(compatibilityPenalty(c({}), 'best-compatible')).toBe(0);
    const out = selectTrailers(
      [
        c({ id: 'a', url: 'https://x/a.webm', container: 'webm', codec: 'vp9', height: 1080, order: 0 }),
        c({ id: 'b', url: 'https://x/b.mp4', container: 'mp4', height: 1080, order: 1 }),
      ],
      { ...base, preferredLanguage: 'pl', fallbackLanguages: [], preferredQuality: 'best-compatible' },
    );
    expect(out.selected[0]?.candidate.id).toBe('b');
  });
});

describe('fallback providers run only when the others found no preferred trailer', () => {
  let world: World;
  const fake = (id: string, lang: string, calls: string[], fallback: boolean): TrailerProvider => ({
    id,
    label: id,
    kind: 'direct',
    fallback,
    languages: [lang],
    standalone: true,
    supports: () => true,
    cacheKeyIds: () => [],
    async fetch() {
      calls.push(id);
      return [
        {
          id: `${id}-1`,
          providerId: id,
          kind: 'trailer',
          url: `https://cdn.example/${id}.mp4`,
          container: 'mp4',
          height: 1080,
          audio: [{ lang, evidence: 'label' }],
        },
      ];
    },
  });

  it('skips the fallback when the primary has a preferred trailer, runs it otherwise', async () => {
    const calls: string[] = [];
    world = await buildWorld();
    const providers = world.services.registry.providers;
    providers.splice(
      0,
      providers.length,
      fake('main', 'de', calls, false),
      fake('safety', 'de', calls, true),
    );
    const profile = world.services.profiles.get(world.profileId)!;
    world.services.profiles.update(world.profileId, {
      ...profile.settings,
      enabledProviders: ['main', 'safety'],
    });
    await world.app.inject(`${world.base}/meta/movie/tt1111111.json`);
    expect(calls).toEqual(['main']);

    calls.length = 0;
    providers.splice(
      0,
      providers.length,
      fake('main', 'en', calls, false),
      fake('safety', 'de', calls, true),
    );
    await world.app.inject(`${world.base}/meta/movie/tt2222222.json`);
    expect(calls.sort()).toEqual(['main', 'safety']);
    await world.app.close();
  });
});

describe('order across spellings of one dialect, and low-resolution previews (review fixes)', () => {
  const settingsFor = (preferredLanguage: string): SelectionSettings => ({ ...base, preferredLanguage });
  const apple = (lang: string, height = 1080) =>
    cand({
      providerId: 'apple-tv',
      container: 'hls',
      height,
      audio: [{ lang, evidence: 'track' }],
      hls: undefined,
    });
  const preview = (lang: string) =>
    cand({ providerId: 'itunes', height: 360, lowFi: true, audio: [{ lang, evidence: 'track' }] });
  const order = (r: ReturnType<typeof selectTrailers>) => r.selected.map((s) => s.candidate.providerId);

  it('an iTunes preview tagged with its storefront never outranks the Apple TV track, whatever the tags say', () => {
    // de-DE wish: iTunes says de-DE (the storefront), Apple's track says `de`
    const a = apple('de');
    const i = preview('de-DE');
    expect(order(selectTrailers([i, a], settingsFor('de-DE')))).toEqual(['apple-tv', 'itunes']);
    // es-MX wish: the storefront tag is an exact match, Apple's es-419 only a region match: still Apple first
    expect(order(selectTrailers([preview('es-MX'), apple('es-419')], settingsFor('es-MX')))).toEqual([
      'apple-tv',
      'itunes',
    ]);
    // and a real label beats the preview too (Plex 1080p label before an SD file)
    const plex = cand({ providerId: 'plex', height: 1080, audio: [{ lang: 'de', evidence: 'label' }] });
    expect(order(selectTrailers([i, plex], settingsFor('de-DE')))).toEqual(['plex', 'itunes']);
  });

  it('a preview is still used when it is the only trailer in the language, and counts as the preferred trailer', () => {
    const only = selectTrailers([preview('de-DE')], settingsFor('de-DE'));
    expect(order(only)).toEqual(['itunes']);
    const en = apple('en');
    const withFallback = selectTrailers([en, preview('de-DE')], {
      ...settingsFor('de-DE'),
      fallbackEnabled: true,
    });
    // the preview is the preferred-language trailer, so the English one is not needed
    expect(order(withFallback)).toEqual(['itunes']);
  });

  it('bare fr and es profiles: the Apple track first (stronger evidence at the same level), then the site label, then Plex', () => {
    for (const [wish, siteTag, appleTag, plexTag] of [
      ['fr', 'fr-FR', 'fr-FR', 'fr'],
      ['es', 'es-ES', 'es-ES', 'es'],
    ] as const) {
      const site = cand({
        providerId: 'webedia',
        height: 1080,
        audio: [{ lang: siteTag, evidence: 'label' }],
      });
      const a = apple(appleTag);
      const plex = cand({ providerId: 'plex', height: 1080, audio: [{ lang: plexTag, evidence: 'label' }] });
      // the Apple track has the stronger evidence; the site and Plex labels rank by provider as they did before the dialect tags
      expect(order(selectTrailers([plex, site, a], settingsFor(wish))), wish).toEqual([
        'apple-tv',
        'webedia',
        'plex',
      ]);
    }
  });

  it('the preview demotion stays inside one dialect: a preview in the wished dialect beats a real trailer in another', () => {
    for (const [wish, previewTag, otherTag] of [
      ['es-MX', 'es-MX', 'es'],
      ['pt-BR', 'pt-BR', 'pt'],
      ['fr-CA', 'fr-CA', 'fr'],
    ] as const) {
      const r = selectTrailers([apple(otherTag), preview(previewTag)], settingsFor(wish));
      expect(order(r), wish).toEqual(['itunes', 'apple-tv']);
    }
    // within one dialect the real trailer still comes first
    expect(order(selectTrailers([preview('es-MX'), apple('es-MX')], settingsFor('es-MX')))).toEqual([
      'apple-tv',
      'itunes',
    ]);
  });

  it('a series ranks a preview behind real trailers of its season too', () => {
    const real = cand({
      providerId: 'plex',
      height: 1080,
      title: 'Season 1 Trailer',
      audio: [{ lang: 'de', evidence: 'label' }],
    });
    const sd = cand({
      providerId: 'itunes',
      height: 360,
      lowFi: true,
      title: 'Season 1 Trailer',
      audio: [{ lang: 'de-DE', evidence: 'track' }],
    });
    const r = selectTrailers([sd, real], { ...settingsFor('de-DE'), maxTrailersSeries: 1 }, 'series');
    expect(order(r)).toEqual(['plex']);
  });
});
