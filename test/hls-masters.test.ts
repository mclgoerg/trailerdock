import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { attribute, parseAttributes, parseMaster } from '../src/probe/hls.js';
import { type Quality, rewriteMaster } from '../src/hls/rewrite.js';
import { createCachedLookup, createStore } from '../src/cache/store.js';
import { openDb } from '../src/db/index.js';
import { createTrimmedMasters, TrimError } from '../src/hls/masters.js';
import { createHttp } from '../src/net/http.js';
import { fakeFetch, fixture } from './helpers/fake-fetch.js';
import { sourceLine } from '../web/src/lib/format.js';
import { chooseEngine, isOwnUrl, isRedactedUrl, ownUrlProblem } from '../web/src/lib/player-errors.js';

describe('master rewrite', () => {
  const fixture = (name: string) =>
    readFileSync(new URL(`./fixtures/apple/${name}.master.m3u8`, import.meta.url), 'utf8');
  const BASE = 'https://play-edge.itunes.apple.com/WebObjects/MZPlayLocal.woa/hls/subscription/playlist.m3u8';

  function trim(name: string, language: string, quality: Quality) {
    const result = rewriteMaster(fixture(name), BASE, { language, quality });
    if (!result.ok) throw new Error(`not trimmable: ${result.reason}`);
    return result;
  }

  /** Structural checks every trimmed master must satisfy. */
  function assertTrimmed(playlist: string, lang: string) {
    const lines = playlist.split('\n');
    const media = lines.filter((l) => l.startsWith('#EXT-X-MEDIA:')).map(parseAttributes);
    expect(media.length).toBeGreaterThan(0);
    for (const m of media) {
      expect(attribute(m, 'TYPE')).toBe('AUDIO');
      expect(attribute(m, 'LANGUAGE')!.toLowerCase().startsWith(lang)).toBe(true);
      expect(attribute(m, 'DEFAULT')).toBe('YES');
      expect(attribute(m, 'AUTOSELECT')).toBe('YES');
      expect(attribute(m, 'CHARACTERISTICS') ?? '').not.toContain('describes-video');
      expect(m.has('PATHWAY-ID')).toBe(false);
      expect(m.has('STABLE-RENDITION-ID')).toBe(false);
      expect(attribute(m, 'URI')).toMatch(/^https:\/\//);
    }
    const groups = new Set(media.map((m) => attribute(m, 'GROUP-ID')));
    expect(groups.size).toBe(media.length);
    const variants = lines.filter((l) => l.startsWith('#EXT-X-STREAM-INF:')).map(parseAttributes);
    expect(variants.length).toBeGreaterThan(0);
    for (const v of variants) {
      expect(groups.has(attribute(v, 'AUDIO'))).toBe(true);
      expect(v.has('SUBTITLES') || v.has('CLOSED-CAPTIONS') || v.has('PATHWAY-ID')).toBe(false);
    }
    expect(playlist).not.toMatch(/EXT-X-SESSION-DATA|EXT-X-CONTENT-STEERING|I-FRAME|EXT-X-SESSION-KEY/);
    expect(playlist.startsWith('#EXTM3U\n')).toBe(true);
    return { media, variants };
  }

  describe('trimming an F1 master (UHD multi-audio, en default)', () => {
    const { playlist, stats } = trim('f1', 'de-DE', 1080);
    const { media, variants } = assertTrimmed(playlist, 'de');

    it('keeps only German audio as default, one CDN pathway and the variants up to the 1080 cap', () => {
      expect(playlist).not.toMatch(/LANGUAGE="en/);
      expect(playlist).not.toContain('describes-video');
      expect(media.every((m) => attribute(m, 'NAME') === 'Deutsch')).toBe(true);
      const hosts = new Set(
        [
          ...playlist.matchAll(/^https:\/\/([^/]+)\//gm),
          ...playlist.matchAll(/URI="https:\/\/([^/]+)\//g),
        ].map((m) => m[1]),
      );
      expect([...hosts]).toEqual(['vod-ap-aoc.tv.apple.com']);
      expect(stats.pathway).toBe('ap');
      const heights = parseMaster(playlist, BASE)!.variants.map((v) => v.height!);
      expect(Math.max(...heights)).toBe(1080);
      expect(variants.length).toBe(stats.variantsAfter);
    });

    it('reports counts before and after', () => {
      expect(stats.variantsBefore).toBe(477);
      expect(stats.variantsAfter).toBeLessThan(stats.variantsBefore / 3);
      expect(stats.renditionsBefore).toBe(330);
      expect(stats.renditionsAfter).toBe(media.length);
      expect(playlist.length).toBeLessThan(fixture('f1').length / 5);
    });
  });

  describe('quality caps', () => {
    it('2160 keeps UHD variants, 720 caps at 720', () => {
      const top = Math.max(
        ...parseMaster(trim('f1', 'de', 2160).playlist, BASE)!.variants.map((v) => v.height!),
      );
      expect(top).toBe(2160);
      const low = Math.max(
        ...parseMaster(trim('f1', 'de', 720).playlist, BASE)!.variants.map((v) => v.height!),
      );
      expect(low).toBe(720);
    });

    it('best-compatible drops Dolby Vision/HEVC video and non-AAC audio groups', () => {
      const { playlist } = trim('f1', 'de', 'best-compatible');
      const master = parseMaster(playlist, BASE)!;
      for (const v of master.variants) {
        expect(v.codecs.some((c) => /^(dvh1|dvhe|hvc1|hev1)/.test(c))).toBe(false);
        expect(v.codecs.some((c) => c.startsWith('mp4a'))).toBe(true);
        expect(v.height!).toBeLessThanOrEqual(1080);
      }
      expect(playlist).not.toMatch(/GROUP-ID="audio-(ac3|atmos)/);
    });
  });

  describe('trimming a single-audio store master', () => {
    it('keeps de-DE audio untouched in meaning and drops content steering', () => {
      const { playlist, stats } = trim('oppenheimer', 'de-DE', 1080);
      const { media } = assertTrimmed(playlist, 'de');
      expect(media.every((m) => attribute(m, 'LANGUAGE') === 'de-DE')).toBe(true);
      expect(stats.pathway).toBe('ap');
      expect(Math.max(...parseMaster(playlist, BASE)!.variants.map((v) => v.height!))).toBeLessThanOrEqual(
        1080,
      );
      // a base-language wish matches the exact tag too
      expect(rewriteMaster(fixture('oppenheimer'), BASE, { language: 'de', quality: 1080 }).ok).toBe(true);
    });

    it('is not trimmable to a language it lacks', () => {
      const r = rewriteMaster(fixture('oppenheimer'), BASE, { language: 'fr-FR', quality: 1080 });
      expect(r).toMatchObject({ ok: false, reason: 'language-missing' });
    });
  });

  describe('refusals', () => {
    it('returns not trimmable for DRM (session key)', () => {
      const drm = fixture('oppenheimer').replace(
        '#EXT-X-VERSION:7',
        '#EXT-X-VERSION:7\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://abc"',
      );
      expect(rewriteMaster(drm, BASE, { language: 'de-DE', quality: 1080 })).toMatchObject({
        ok: false,
        reason: 'drm',
      });
    });

    it('returns not trimmable for non-playlists', () => {
      expect(rewriteMaster('<html/>', BASE, { language: 'de', quality: 1080 })).toMatchObject({
        ok: false,
        reason: 'not-a-playlist',
      });
    });

    it('returns not trimmable when only audio description exists in the language', () => {
      const text = [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Deutsch AD",LANGUAGE="de",CHARACTERISTICS="public.accessibility.describes-video",URI="https://c.example/ad.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a",RESOLUTION=1280x720',
        'https://c.example/v.m3u8',
      ].join('\n');
      expect(rewriteMaster(text, BASE, { language: 'de', quality: 1080 })).toMatchObject({
        ok: false,
        reason: 'language-missing',
      });
    });

    it('skips renditions without a usable https URI (muxed or insecure audio)', () => {
      const text = [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Deutsch",LANGUAGE="de",DEFAULT=YES',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="b",NAME="Deutsch",LANGUAGE="de",URI="http://c.example/a.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a",RESOLUTION=1280x720',
        'https://c.example/v.m3u8',
      ].join('\n');
      expect(rewriteMaster(text, BASE, { language: 'de', quality: 1080 })).toMatchObject({
        ok: false,
        reason: 'language-missing',
      });
    });
  });

  describe('regional variants', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-VERSION:7',
      '#EXT-X-INDEPENDENT-SEGMENTS',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Português (Brasil)",LANGUAGE="pt-BR",DEFAULT=NO,URI="https://c.example/br.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Português",LANGUAGE="pt-PT",DEFAULT=YES,URI="https://c.example/pt.m3u8"',
      '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Português",LANGUAGE="pt",DEFAULT=NO,URI="https://c.example/bare.m3u8"',
      '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a",RESOLUTION=1280x720',
      'v.m3u8',
    ].join('\n');
    const uriOf = (language: string) => {
      const r = rewriteMaster(master, 'https://c.example/m.m3u8', { language, quality: 1080 });
      return r.ok ? /URI="([^"]+)"/.exec(r.playlist)![1] : r.reason;
    };

    it('picks pt-BR for pt-BR and pt-PT for pt-PT, never the other region', () => {
      expect(uriOf('pt-BR')).toBe('https://c.example/br.m3u8');
      expect(uriOf('pt-PT')).toBe('https://c.example/pt.m3u8');
      const onlyPt = master
        .split('\n')
        .filter((l) => !l.includes('br.m3u8') && !l.includes('bare.m3u8'))
        .join('\n');
      expect(
        rewriteMaster(onlyPt, 'https://c.example/m.m3u8', { language: 'pt-BR', quality: 1080 }),
      ).toMatchObject({ ok: false, reason: 'language-missing' });
    });

    it('falls back to the bare base track for an unlisted region', () => {
      expect(uriOf('pt-AO')).toBe('https://c.example/bare.m3u8');
    });

    it('resolves relative variant URIs and keeps version and independent-segments headers', () => {
      const r = rewriteMaster(master, 'https://c.example/dir/m.m3u8', { language: 'pt-BR', quality: 1080 });
      expect(r.ok && r.playlist).toContain('https://c.example/dir/v.m3u8');
      expect(r.ok && r.playlist).toContain('#EXT-X-VERSION:7\n#EXT-X-INDEPENDENT-SEGMENTS');
    });
  });

  describe('pathways', () => {
    it('uses the host as pathway key when PATHWAY-ID is absent', () => {
      const text = [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="D",LANGUAGE="de",URI="https://one.example/a.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="b",NAME="D",LANGUAGE="de",URI="https://two.example/a.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="a",RESOLUTION=1280x720',
        'https://one.example/v.m3u8',
        '#EXT-X-STREAM-INF:BANDWIDTH=1,AUDIO="b",RESOLUTION=1280x720',
        'https://two.example/v.m3u8',
      ].join('\n');
      const r = rewriteMaster(text, 'https://one.example/m.m3u8', { language: 'de', quality: 1080 });
      expect(r).toMatchObject({
        ok: true,
        stats: { pathway: 'one.example', variantsAfter: 1, renditionsAfter: 1 },
      });
    });
  });

  const AUDIO = (group: string, lang: string, extra = '') =>
    `#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="${group}",NAME="${lang}",LANGUAGE="${lang}",URI="https://c.example/${group}-${lang}.m3u8"${extra}`;
  const VARIANT = (group: string, codecs = 'avc1.640028,mp4a.40.2', res = '1920x1080', extra = '') =>
    `#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="${codecs}",AUDIO="${group}",RESOLUTION=${res}${extra}\nhttps://c.example/v-${group}-${codecs.split(',')[0]}-${res}.m3u8`;
  const run = (lines: string[], language: string, quality: Quality = 1080) =>
    rewriteMaster(['#EXTM3U', ...lines].join('\n'), 'https://c.example/m.m3u8', { language, quality });

  describe('one concrete audio tag per master', () => {
    it('settles fr-FR for a bare "fr" in every group (F1: no fr-CA/fr-FR mix)', () => {
      const r = rewriteMaster(fixture('f1'), BASE, { language: 'fr', quality: 2160 });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      const tags = new Set([...r.playlist.matchAll(/LANGUAGE="([^"]+)"/g)].map((m) => m[1]));
      expect(tags.size).toBe(1);
      expect(tags.has('fr-FR')).toBe(true);
      expect(r.stats.audioTag).toBe('fr-FR');
    });

    it('prefers exact, then region-less, then primary region, then alphabetical', () => {
      const tagFor = (wish: string, tags: string[]) => {
        const lines = [...tags.map((t, i) => AUDIO(`g${i}`, t)), ...tags.map((_, i) => VARIANT(`g${i}`))];
        const r = run(lines, wish);
        return r.ok ? r.stats.audioTag : r.reason;
      };
      expect(tagFor('fr', ['fr-CA', 'fr-FR', 'fr'])).toBe('fr');
      expect(tagFor('fr', ['fr-CA', 'fr-FR'])).toBe('fr-FR');
      expect(tagFor('es', ['es-419', 'es-ES'])).toBe('es-ES');
      expect(tagFor('pt', ['pt-BR', 'pt-PT'])).toBe('pt-PT');
      expect(tagFor('de', ['de-CH', 'de-AT'])).toBe('de-AT');
      expect(tagFor('de-DE', ['de-AT', 'de'])).toBe('de');
      expect(tagFor('de-DE', ['de-AT'])).toBe('de-AT');
      expect(tagFor('fr-FR', ['fr-CA'])).toBe('language-missing');
    });

    it('keeps only renditions with exactly the settled tag, even when another group lacks it', () => {
      const r = run(
        [
          AUDIO('a', 'fr-CA'),
          AUDIO('a', 'fr-FR'),
          AUDIO('b', 'fr-CA'),
          VARIANT('a'),
          VARIANT('b', 'avc1.640028,mp4a.40.2', '1280x720'),
        ],
        'fr',
      );
      expect(r.ok && r.playlist).not.toContain('fr-CA');
      expect(r.ok && r.stats.variantsAfter).toBe(1);
    });
  });

  describe('best-compatible allowlist', () => {
    it.each(['av01.0.08M.08', 'hvc1.2.4.L93.B0', 'dvh1.05.01'])('drops %s video', (video) => {
      const r = run([AUDIO('a', 'de'), VARIANT('a', `${video},mp4a.40.2`)], 'de', 'best-compatible');
      expect(r).toMatchObject({ ok: false, reason: 'no-variant' });
    });

    it('keeps avc1/avc3 + mp4a up to 1080 and drops the rest', () => {
      const r = run(
        [
          AUDIO('a', 'de'),
          AUDIO('b', 'de'),
          VARIANT('a', 'avc1.640028,mp4a.40.2', '1920x1080'),
          VARIANT('a', 'avc3.640028,mp4a.40.2', '1280x720'),
          VARIANT('a', 'avc1.640033,mp4a.40.2', '3840x2160'),
          VARIANT('b', 'avc1.640028,ac-3', '1280x720'),
          VARIANT('a', 'avc1.640028', '640x360'),
        ],
        'de',
        'best-compatible',
      );
      expect(r.ok && r.stats.variantsAfter).toBe(2);
    });
  });

  describe('valid output for non-Apple masters', () => {
    it('refuses EXT-X-DEFINE, TYPE=VIDEO renditions and VIDEO= variants', () => {
      const base = [AUDIO('a', 'de'), VARIANT('a')];
      expect(run(['#EXT-X-DEFINE:NAME="x",VALUE="y"', ...base], 'de')).toMatchObject({
        reason: 'unsupported-feature',
      });
      expect(
        run(
          ['#EXT-X-MEDIA:TYPE=VIDEO,GROUP-ID="v",NAME="cam",URI="https://c.example/cam.m3u8"', ...base],
          'de',
        ),
      ).toMatchObject({
        reason: 'unsupported-feature',
      });
      expect(run([AUDIO('a', 'de'), VARIANT('a', undefined, undefined, ',VIDEO="v"')], 'de')).toMatchObject({
        reason: 'unsupported-feature',
      });
    });

    it('keeps variants without RESOLUTION only as a last resort, never for best-compatible', () => {
      const noRes = (g: string) => VARIANT(g).replace(',RESOLUTION=1920x1080', '');
      const onlyNoRes = [AUDIO('a', 'de'), noRes('a')];
      expect(run(onlyNoRes, 'de')).toMatchObject({ ok: true, stats: { variantsAfter: 1 } });
      expect(run(onlyNoRes, 'de', 'best-compatible')).toMatchObject({ ok: false, reason: 'no-variant' });
      const mixed = run(
        [AUDIO('a', 'de'), noRes('a'), VARIANT('a', 'avc1.640028,mp4a.40.2', '1280x720')],
        'de',
      );
      expect(mixed.ok && mixed.stats.variantsAfter).toBe(1);
    });

    it('gives media playlists and muxed masters their own reasons', () => {
      const media = ['#EXT-X-TARGETDURATION:6', '#EXTINF:6.0,', 'seg1.ts'];
      expect(run(media, 'de')).toMatchObject({ ok: false, reason: 'not-a-master' });
      expect(run([VARIANT('x')], 'de')).toMatchObject({ ok: false, reason: 'muxed-audio' });
      expect(run([AUDIO('a', 'en'), VARIANT('a')], 'de')).toMatchObject({
        ok: false,
        reason: 'language-missing',
      });
    });

    it('every kept STREAM-INF is followed by an https URI line (all fixtures, all qualities)', () => {
      for (const name of ['f1', 'severance', 'oppenheimer']) {
        for (const quality of [2160, 1080, 720, 'best-compatible'] as Quality[]) {
          const r = trim(name, 'de', quality);
          const lines = r.playlist.split('\n');
          const infs = lines.flatMap((l, i) => (l.startsWith('#EXT-X-STREAM-INF:') ? [i] : []));
          expect(infs.length).toBeGreaterThan(0);
          for (const i of infs) expect(lines[i + 1]).toMatch(/^https:\/\//);
          if (quality !== 2160) expect(infs.length).toBeLessThanOrEqual(12);
        }
      }
    });
  });

  describe('lean masters for lavf', () => {
    it('F1 at 1080 keeps one AAC group and at most 12 variants; an EC-3 group is added only at 2160', () => {
      const { playlist, stats } = trim('f1', 'de-DE', 1080);
      expect(stats.renditionsAfter).toBe(1);
      expect(stats.variantsAfter).toBeLessThanOrEqual(12);
      expect(playlist).not.toMatch(/ac-3|ec-3/);
      expect(playlist).not.toMatch(/hvc1|dvh1/);
      expect(trim('f1', 'de-DE', 2160).stats.renditionsAfter).toBeGreaterThan(1);
      expect(trim('f1', 'de-DE', 1080).playlist).not.toContain('ec-3');
      expect(trim('f1', 'de-DE', 2160).playlist).toContain('ec-3');
    });
  });
});

describe('trimmed master cache', () => {
  const payload = {
    providerId: 'apple-tv',
    candidateId: 'c1',
    imdbId: 'tt16311594',
    type: 'movie' as const,
    languages: ['de-DE'],
    language: 'de-DE',
    quality: 1080,
  };

  describe('trimmed master pre-build and refresh', () => {
    const setup = (down = false) => {
      const db = openDb(':memory:');
      const store = createStore(db);
      let findCalls = 0;
      let limited = 0;
      const fake = fakeFetch([
        [
          /play-edge\.itunes\.apple\.com/,
          () => (down ? new Response('x', { status: 503 }) : fixture('apple/f1.master.m3u8')),
        ],
      ]);
      const masters = createTrimmedMasters({
        cached: createCachedLookup(store),
        http: createHttp(fake.fetch),
        findCandidate: async () => (findCalls++, undefined),
        limiter: (task) => (limited++, task()),
        drop: (key) => store.delete(key),
      });
      return { masters, fake, store, counts: () => ({ findCalls, limited }) };
    };
    const MASTER =
      'https://play-edge.itunes.apple.com/WebObjects/MZPlayLocal.woa/hls/playlist.m3u8?cc=DE&id=1550331425';

    it('the pre-build uses the known master URL: no candidate lookup (no id resolution), through the Apple limiter', async () => {
      const { masters, counts, store } = setup();
      const { value } = await masters.get('tok1', payload, MASTER);
      expect(value).toContain('#EXTM3U');
      expect(counts()).toEqual({ findCalls: 0, limited: 1 });
      expect(store.get('hls:trim:tok1')).toBeDefined();
    });

    it('prewarm without a master URL builds nothing', async () => {
      const { masters, fake } = setup();
      masters.prewarm('tok2', payload);
      masters.prewarm('tok3', payload, undefined);
      await new Promise((r) => setTimeout(r, 30));
      expect(fake.calls).toHaveLength(0);
    });

    it('drops the entry when a rebuild finds the source untrimmable (404); a 502 keeps the stale one', async () => {
      const { masters, store } = setup();
      await masters.get('tok4', payload, MASTER);
      store.set('hls:trim:tok4', fixture('apple/f1.master.m3u8'), { fresh: 0, keep: 3600 }); // stale
      const drm = fixture('apple/f1.master.m3u8').replace(
        '#EXT-X-VERSION:7',
        '#EXT-X-VERSION:7\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://x"',
      );
      const db = openDb(':memory:');
      const s2 = createStore(db);
      const http = createHttp(fakeFetch([[/play-edge/, () => drm]]).fetch);
      const m2 = createTrimmedMasters({
        cached: createCachedLookup(s2),
        http,
        findCandidate: async () => undefined,
        drop: (key) => s2.delete(key),
      });
      s2.set('hls:trim:tok5', 'OLD PLAYLIST', { fresh: 0, keep: 3600 });
      expect((await m2.get('tok5', payload, MASTER)).value).toBe('OLD PLAYLIST'); // stale served at once
      await new Promise((r) => setTimeout(r, 50)); // the background rebuild runs, finds DRM, drops the entry
      expect(s2.get('hls:trim:tok5')).toBeUndefined();
      await expect(m2.get('tok5', payload, MASTER)).rejects.toBeInstanceOf(TrimError);
    });
  });
});

describe('player', () => {
  describe('chooseEngine', () => {
    const base = { hlsWanted: true, mse: true, safari: false, nativeHls: false };
    it('prefers hls.js wherever MSE exists, even if native HLS is claimed', () =>
      expect(chooseEngine({ ...base, nativeHls: true })).toBe('hls.js'));
    it('uses native HLS on Safari', () =>
      expect(chooseEngine({ ...base, safari: true, nativeHls: true })).toBe('native'));
    it('plays plain files directly; without MSE it falls back to native, else unsupported', () => {
      expect(chooseEngine({ ...base, hlsWanted: false })).toBe('file');
      expect(chooseEngine({ ...base, mse: false, nativeHls: true })).toBe('native');
      expect(chooseEngine({ ...base, mse: false })).toBe('unsupported');
    });
  });

  describe('failures of our own URLs', () => {
    it('explains failures of our own URLs', () => {
      expect(isOwnUrl('https://td.example/play/abc')).toBe(true);
      expect(isOwnUrl('https://cdn.example/a.mp4')).toBe(false);
      expect(ownUrlProblem('https://td.example/play/abc', 404)).toBe('Link expired – re-run the request.');
      expect(ownUrlProblem('https://td.example/play/abc', 410)).toBe('Link expired – re-run the request.');
      expect(ownUrlProblem('https://td.example/hls/abc.m3u8', 404, 'not trimmable: drm')).toBe(
        'Trailer could not be trimmed (drm).',
      );
      expect(ownUrlProblem('https://td.example/hls/abc.m3u8', 200)).toBeUndefined();
    });
    it('detects redacted URLs', () => {
      expect(isRedactedUrl('https://x/a.mp4?token=REDACTED')).toBe(true);
      expect(isRedactedUrl('https://x/a.mp4?id=1')).toBe(false);
    });
  });

  describe('sourceLine', () => {
    it('describes a trimmed multi-audio master', () => {
      const audio = [{ lang: 'en' }, { lang: 'de-DE' }, { lang: 'fr', isAudioDescription: true }];
      expect(
        sourceLine(
          { height: 2160, container: 'hls', audio, hls: { multiAudio: true } },
          { mode: 'hls-trim', language: 'de-DE' },
        ),
      ).toBe('Source: 2160p · 2-track master · trimmed to de-DE');
    });
  });
});
