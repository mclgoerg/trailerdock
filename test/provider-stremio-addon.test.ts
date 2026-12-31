import { describe, expect, it } from 'vitest';
import {
  addonBase,
  createStremioAddonProvider,
  languageFromTitle,
  languageFromUrl,
  parseAddonEntries,
  urlEvidence,
  youtubeIdFromUrl,
} from '../src/providers/stremio-addon.js';
import { createFileHosts } from '../src/providers/file-hosts.js';
import { createLimiter } from '../src/net/limiter.js';
import { parseSeason } from '../src/selection/label.js';
import type { AddonRun } from '../src/providers/types.js';
import { fakeFetch, fixture } from './helpers/fake-fetch.js';
import { makeCtx } from './helpers/ctx.js';
import { MEDIA } from './helpers/world.js';

describe('generic stremio addon', () => {
  // the recorded signed links expired in 2026: move them to tomorrow so the test does not age out
  const trailerio = () =>
    fixture('addons/trailerio-f1.json').replace(
      /Expires=\d+/g,
      `Expires=${Math.floor(Date.now() / 1000) + 86400}`,
    );

  it('parses trailerStreams, links, trailers and streams', () => {
    expect(
      parseAddonEntries(JSON.parse(fixture('addons/trailers-ng-f1.json'))).map((e) => e.url?.slice(0, 20)),
    ).toEqual(['https://trailers-ng.', 'https://trailers.mub']);
    const links = parseAddonEntries(JSON.parse(trailerio()));
    expect(links.length).toBeGreaterThan(4);
    expect(links[0]!.title).toBe('⭐ Apple TV 4K DV Atmos');
    expect(parseAddonEntries({ streams: [{ title: 'a', url: 'https://x/y.mp4' }] })).toEqual([
      { title: 'a', description: undefined, url: 'https://x/y.mp4', ytId: undefined, thumbnail: undefined },
    ]);
    expect(parseAddonEntries({ meta: { trailers: [{ source: 'abc', name: 'yt' }] } })).toEqual([
      { title: 'yt', ytId: 'abc' },
    ]);
    expect(parseAddonEntries(null)).toEqual([]);
  });
  it('detects languages from titles and URLs; a MUBI file name is market-code evidence, Apple l= stays url-code; base URLs must be https', () => {
    {
      expect(languageFromTitle('Trailer · DE')).toBe('de');
      // two-letter codes count only in capitals after the separator, at the end: film titles are not languages
      for (const title of [
        'Trailer · No Time to Die',
        'Trailer · Hi-Res',
        'Apple TV · UK Trailer',
        'Trailer · it',
      ]) {
        expect(languageFromTitle(title), title).toBeNull();
      }
      expect(languageFromTitle('Trailer · NL')).toBe('nl');
      expect(languageFromTitle('Official German Trailer')).toBe('de');
      expect(languageFromTitle('Rotten Tomatoes 1080p')).toBeNull();
      expect(
        languageFromUrl('https://play-edge.itunes.apple.com/x/playlist.m3u8?cc=DE&l=de-DE&aec=UHD'),
      ).toBe('de-DE');
      expect(
        languageFromUrl(
          'https://trailers.mubicdn.net/1/optimised/1080p-t-a_en_us_2645.891_1920_1080_1741944526.mp4',
        ),
      ).toBe('en');
    }
    {
      expect(
        urlEvidence(
          'https://trailers.mubicdn.net/1/optimised/1080p-t-a_fr_fr_2645.891_1920_1080_1741944526.mp4',
        ),
      ).toBe('market-code');
      expect(urlEvidence('https://play-edge.itunes.apple.com/x/playlist.m3u8?cc=DE&l=de-DE&aec=UHD')).toBe(
        'url-code',
      );
      expect(urlEvidence('not a url')).toBe('url-code');
    }
    {
      expect(addonBase('https://trailerio.cc/de/manifest.json')).toBe('https://trailerio.cc/de/');
      expect(addonBase('https://trailerio.cc/de')).toBe('https://trailerio.cc/de/');
      expect(addonBase('http://insecure.example/')).toBeNull();
    }
  });
  function trailerioFake() {
    return fakeFetch([
      [/trailerio\.cc\/de\/manifest\.json/, () => fixture('addons/trailerio-manifest.json')],
      [/trailerio\.cc\/de\/meta\/movie\/tt16311594\.json/, () => trailerio()],
      [/play-edge\.itunes\.apple\.com/, () => fixture('apple/f1.master.m3u8')],
      [/vod-.*apple\.com/, () => '#EXTM3U\n#EXTINF:6,\ns.mp4\n'],
    ]);
  }
  it('Trailerio F1: Apple HLS gets track evidence and a trim probe; MP4s get label/url-code evidence', async () => {
    const fake = trailerioFake();
    const ctx = makeCtx(fake, {
      imdbId: 'tt16311594',
      languages: ['de-DE'],
      addonUrls: ['https://trailerio.cc/de/manifest.json'],
    });
    // The fixture has mixed hosts; non-Apple direct URLs are not fetched, only the Apple master is probed.
    const out = await createStremioAddonProvider().fetch(ctx);
    const apple = out.find((c) => c.container === 'hls')!;
    expect(apple.audio.every((a) => a.evidence === 'track')).toBe(true);
    expect(apple.hls?.trimmable).toEqual({
      '2160': ['de'],
      '1080': ['de'],
      '720': ['de'],
      'best-compatible': ['de'],
    });
    const mubi = out.find((c) => c.url?.includes('mubicdn'))!;
    // a MUBI file name's market code is no proof of the audio, whichever addon lists the file
    expect(mubi.audio).toEqual([{ lang: 'en', evidence: 'market-code' }]);
    expect(mubi.height).toBe(1080);
    expect(out.every((c) => c.providerId === 'stremio-addon')).toBe(true);
  });
  it('marks signed IMDb links with their expiry and a stable id', async () => {
    const body = JSON.parse(trailerio());
    const imdb = body.meta.links.find((l: { trailers: string }) => l.trailers.includes('media-imdb.com'));
    expect(imdb).toBeTruthy();
    const ctx = makeCtx(trailerioFake(), { imdbId: 'tt16311594', addonUrls: ['https://trailerio.cc/de/'] });
    const out = await createStremioAddonProvider().fetch(ctx);
    const signed = out.find((c) => c.url?.includes('media-imdb.com'));
    expect(signed?.expiresAt).toBeGreaterThan(0);
  });
  it('uses the stream endpoint when the manifest has a stream resource', async () => {
    const fake = fakeFetch([
      [/manifest\.json/, { resources: [{ name: 'stream', types: ['movie'] }] }],
      [
        /stream\/movie\/tt1\.json/,
        { streams: [{ title: 'Trailer 1080p', url: 'https://cdn.example/t.mp4' }] },
      ],
    ]);
    const out = await createStremioAddonProvider().fetch(
      makeCtx(fake, { imdbId: 'tt1', addonUrls: ['https://addon.example/'] }),
    );
    expect(out[0]).toMatchObject({
      url: 'https://cdn.example/t.mp4',
      container: 'mp4',
      height: 1080,
      audio: [],
    });
  });
  it('a slow addon never costs the results of the others, and every run is reported', async () => {
    const fake = fakeFetch([
      [
        /slow\.example/,
        (_url, init) =>
          new Promise((_resolve, reject) =>
            init.signal?.addEventListener('abort', () => reject(new Error('aborted'))),
          ),
      ],
      [/yt\.example\/manifest\.json/, { resources: ['meta'] }],
      [/yt\.example\/meta/, { meta: { trailerStreams: [{ ytId: 'abcDEF12345', title: 'Trailer' }] } }],
      [/fast\.example\/manifest\.json/, { resources: ['meta'] }],
      [
        /fast\.example\/meta/,
        { meta: { trailerStreams: [{ title: 'Trailer 1080p', url: 'https://cdn.example/t.mp4' }] } },
      ],
    ]);
    const runs: AddonRun[] = [];
    const ctx = makeCtx(fake, {
      imdbId: 'tt1',
      addonUrls: ['https://slow.example/', 'https://yt.example/', 'https://fast.example/'],
    });
    ctx.addonRun = (run) => runs.push(run);
    const started = Date.now();
    const out = await createStremioAddonProvider().fetch(ctx);
    expect(Date.now() - started).toBeLessThan(4500);
    expect(out.map((c) => c.url ?? c.ytId).sort()).toEqual(['abcDEF12345', 'https://cdn.example/t.mp4']);
    expect(ctx.partials.join()).toMatch(/1 addon/);
    const by = Object.fromEntries(runs.map((r) => [r.host, r]));
    expect(by['slow.example']).toMatchObject({ status: 'timeout', direct: 0, youtube: 0 });
    expect(by['yt.example']).toMatchObject({ status: 'ok', direct: 0, youtube: 1 });
    expect(by['fast.example']).toMatchObject({ status: 'ok', direct: 1, youtube: 0 });
  });
  it('remembers which resource an addon serves (one request per title afterwards)', async () => {
    const fake = fakeFetch([
      [/manifest\.json/, { resources: ['meta'] }],
      [/meta\/movie/, { meta: { trailerStreams: [] } }],
    ]);
    const provider = createStremioAddonProvider();
    const addonUrls = ['https://cache.example/'];
    await provider.fetch(makeCtx(fake, { imdbId: 'tt1', addonUrls }));
    await provider.fetch(makeCtx(fake, { imdbId: 'tt2', addonUrls }));
    expect(fake.calls.filter((u) => u.includes('manifest.json'))).toHaveLength(1);
  });
  it('refuses private hosts for third-party HLS URLs', async () => {
    const fake = fakeFetch([
      [/manifest\.json/, { resources: ['meta'] }],
      [
        /meta\/movie/,
        {
          meta: {
            trailerStreams: [
              { url: 'https://127.0.0.1/evil.m3u8', title: 'x' },
              { url: 'https://localhost/evil.m3u8', title: 'y' },
            ],
          },
        },
      ],
    ]);
    const ctx = makeCtx(fake, { imdbId: 'tt1', addonUrls: ['https://addon.example/'] });
    expect(await createStremioAddonProvider().fetch(ctx)).toEqual([]);
    expect(fake.calls.some((u) => u.includes('127.0.0.1') || u.includes('localhost'))).toBe(false);
  });
  it('extracts ids from every YouTube host form, googlevideo.com included; other hosts are not YouTube', () => {
    {
      for (const url of [
        'https://www.youtube.com/watch?v=abcDEF12345',
        'https://youtu.be/abcDEF12345',
        'https://m.youtube.com/watch?v=abcDEF12345&t=3',
        'https://www.youtube-nocookie.com/embed/abcDEF12345',
        'https://www.youtube.com/shorts/abcDEF12345',
      ]) {
        expect(youtubeIdFromUrl(url)).toEqual({ isYoutube: true, id: 'abcDEF12345' });
      }
      expect(youtubeIdFromUrl('https://www.youtube.com/')).toEqual({ isYoutube: true, id: null });
      expect(youtubeIdFromUrl('https://media.example/a.mp4')).toEqual({ isYoutube: false, id: null });
    }
    {
      expect(youtubeIdFromUrl('https://rr3---sn-abc.googlevideo.com/videoplayback?id=1')).toEqual({
        isYoutube: true,
        id: null,
      });
      expect(youtubeIdFromUrl('https://googlevideo.com/x').isYoutube).toBe(true);
      expect(youtubeIdFromUrl('https://notgooglevideo.com/x').isYoutube).toBe(false);
    }
  });
  function addon(entries: object[], routes: [RegExp, unknown][] = []) {
    return fakeFetch([
      [/manifest\.json/, { resources: ['meta'] }],
      [/meta\/movie/, { meta: { trailerStreams: entries } }],
      ...(routes as never),
    ]);
  }
  it('YouTube URLs become discovery candidates, never direct ones', async () => {
    const fake = addon([
      { title: 'Deutscher Trailer · DE', url: 'https://www.youtube.com/watch?v=abcDEF12345' },
      { url: 'https://youtu.be/' },
    ]);
    const ctx = makeCtx(fake, { imdbId: 'tt1', addonUrls: ['https://addon.example/'] });
    const out = await createStremioAddonProvider().fetch(ctx);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ ytId: 'abcDEF12345', audio: [{ lang: 'de', evidence: 'label' }] });
    expect(out[0]!.url).toBeUndefined();
    expect(ctx.events.some((e) => e.message.includes('without a video id'))).toBe(true);
    expect(fake.calls.some((c) => c.includes('youtube'))).toBe(false);
  });
  it('accepts .mp4/.m3u8/.webm by extension and others only with a video content type', async () => {
    const fake = addon(
      [
        { title: 'a', url: 'https://cdn.example/a.webm' },
        { title: 'b', url: 'https://cdn.example/stream.php?id=1' },
        { title: 'c', url: 'https://cdn.example/page.html' },
        { title: 'd', url: 'https://cdn.example/watch/2' },
      ],
      [
        [/stream\.php/, new Response(null, { status: 200, headers: { 'content-type': 'video/mp4' } })],
        [/page\.html/, new Response('<html>', { status: 200, headers: { 'content-type': 'text/html' } })],
        [
          /watch\/2/,
          new Response(null, { status: 200, headers: { 'content-type': 'application/vnd.apple.mpegurl' } }),
        ],
      ],
    );
    const ctx = makeCtx(fake, { imdbId: 'tt1', addonUrls: ['https://addon.example/'] });
    const out = await createStremioAddonProvider().fetch(ctx);
    expect(out.map((c) => c.url)).toEqual([
      'https://cdn.example/a.webm',
      'https://cdn.example/stream.php?id=1',
      'https://cdn.example/watch/2',
    ]);
    expect(
      ctx.events.some((e) => e.message.includes('not a direct video') && e.message.includes('text/html')),
    ).toBe(true);
  });
  it('keeps title evidence when an HLS master lists no usable audio tracks', async () => {
    const muxed =
      '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720\nhttps://cdn.example/v.m3u8\n';
    const fake = addon(
      [{ title: 'Trailer · DE', url: 'https://cdn.example/master.m3u8' }],
      [
        [/master\.m3u8/, muxed],
        [/v\.m3u8/, MEDIA],
      ],
    );
    const out = await createStremioAddonProvider().fetch(
      makeCtx(fake, { imdbId: 'tt1', addonUrls: ['https://addon.example/'] }),
    );
    expect(out[0]!.audio).toEqual([{ lang: 'de', evidence: 'label' }]);
    expect(out[0]!.hls).toMatchObject({ multiAudio: false });
  });
  it('reports failed sub-requests: partial when some worked, thrown when nothing did', async () => {
    const entries = [
      { title: 'Trailer · DE', url: 'https://cdn.example/a.mp4' },
      { title: 'Trailer 2', url: 'https://cdn.example/master.m3u8' },
    ];
    const some = addon(entries, [[/master\.m3u8/, () => new Response('x', { status: 503 })]]);
    const ctx = makeCtx(some, { imdbId: 'tt1', addonUrls: ['https://addon.example/'] });
    const out = await createStremioAddonProvider().fetch(ctx);
    expect(out).toHaveLength(1);
    expect(ctx.partials[0]).toMatch(/1 sub-request/);

    const none = addon([entries[1]!], [[/master\.m3u8/, () => new Response('x', { status: 503 })]]);
    await expect(
      createStremioAddonProvider().fetch(
        makeCtx(none, { imdbId: 'tt1', addonUrls: ['https://addon.example/'] }),
      ),
    ).rejects.toThrow();
  });
  it('chooses one entry per season before cutting the list', async () => {
    const trailerStreams = [
      ...[8, 7, 6, 5, 4, 3, 2, 1].flatMap((n) => [
        { title: `Season ${n} Trailer 2 · DE`, url: `https://cdn.example/s${n}b.mp4` },
        { title: `Season ${n} Trailer · DE`, url: `https://cdn.example/s${n}a.mp4` },
      ]),
      { title: 'Official Trailer · DE', url: 'https://cdn.example/level.mp4' },
    ];
    const fake = fakeFetch([
      [/manifest\.json/, { resources: ['meta'] }],
      [/meta\/series/, { meta: { trailerStreams } }],
    ]);
    const out = await createStremioAddonProvider().fetch(
      makeCtx(fake, { imdbId: 'tt1', type: 'series', addonUrls: ['https://addon.example/'] }),
    );
    expect(out).toHaveLength(9);
    expect(out.map((c) => parseSeason(c.title ?? '')?.season ?? 0).sort((a, b) => a - b)).toEqual([
      0, 1, 2, 3, 4, 5, 6, 7, 8,
    ]);
    // a movie keeps the first eight entries
    const movie = await createStremioAddonProvider().fetch(
      makeCtx(
        fakeFetch([
          [/manifest\.json/, { resources: ['meta'] }],
          [/meta\/movie/, { meta: { trailerStreams } }],
        ]),
        { imdbId: 'tt1', addonUrls: ['https://addon.example/'] },
      ),
    );
    expect(movie).toHaveLength(8);
  });

  it('does nothing without addon URLs, and throws if every addon fails', async () => {
    const none = makeCtx(fakeFetch([]), { imdbId: 'tt1' });
    expect(await createStremioAddonProvider().fetch(none)).toEqual([]);
    const down = fakeFetch([[/./, () => new Response('x', { status: 500 })]]);
    await expect(
      createStremioAddonProvider().fetch(makeCtx(down, { imdbId: 'tt1', addonUrls: ['https://a.example/'] })),
    ).rejects.toThrow();
  });

  describe('a file host that pushes back', () => {
    const challenge = () =>
      new Response('<html></html>', { status: 403, headers: { 'cf-mitigated': 'challenge' } });
    const limited = (retryAfter?: string) => () =>
      new Response('', { status: 429, headers: retryAfter ? { 'retry-after': retryAfter } : {} });
    const answer = {
      meta: {
        trailerStreams: [
          { title: 'HLS', url: 'https://files.example/a.m3u8' },
          { title: 'no extension', url: 'https://files.example/play?id=1' },
          { title: 'Good 1080p', url: 'https://cdn.example/t.mp4' },
        ],
      },
    };
    const world = (file: () => Response) => {
      const fake = fakeFetch([
        [/addon\.example\/manifest\.json/, { resources: ['meta'] }],
        [/addon\.example\/meta/, answer],
        [/files\.example/, file],
      ]);
      let started = 0;
      const limiter = createLimiter({
        concurrency: 2,
        intervalMs: 0,
        onStart: () => (started += 1),
      });
      const provider = createStremioAddonProvider({ limiter });
      const fetch = async () => {
        const ctx = makeCtx(fake, { imdbId: 'tt1', addonUrls: ['https://addon.example/'] });
        const out = await provider.fetch(ctx);
        return { urls: out.map((c) => c.url), partials: ctx.partials };
      };
      const fileCalls = () => fake.calls.filter((u) => u.includes('files.example')).length;
      return { fake, limiter, fetch, fileCalls, started: () => started };
    };

    it.each([
      ['a Cloudflare challenge', challenge],
      ['a 429', limited()],
      ['a 429 with a long Retry-After', limited('900')],
    ])('%s: only that host is left alone, the other entries stay', async (_, reply) => {
      const w = world(reply);
      expect(await w.fetch()).toEqual({ urls: ['https://cdn.example/t.mp4'], partials: [] });
      expect(w.limiter.pausedFor()).toBe(0);
      // one request reached the host; the second entry was skipped without asking
      expect(w.fileCalls()).toBe(1);
      // manifest, meta and that one file request went through the addon's limiter (rate, gate, ledger)
      expect(w.started()).toBe(3);

      expect(await w.fetch()).toEqual({ urls: ['https://cdn.example/t.mp4'], partials: [] });
      expect(w.fileCalls()).toBe(1);
      expect(w.started()).toBe(4);
    });

    it('a challenge from the addon itself still pauses the addon family', async () => {
      const fake = fakeFetch([[/addon\.example/, challenge]]);
      const limiter = createLimiter({ intervalMs: 0 });
      const ctx = makeCtx(fake, { imdbId: 'tt1', addonUrls: ['https://addon.example/'] });
      await expect(createStremioAddonProvider({ limiter }).fetch(ctx)).rejects.toThrow(/challenge/);
      expect(limiter.pausedFor()).toBeGreaterThan(0);
    });

    it('a link on the addon host itself counts as the addon', async () => {
      const fake = fakeFetch([
        [/manifest\.json/, { resources: ['meta'] }],
        [/\/meta\//, { meta: { trailerStreams: [{ url: 'https://addon.example/a.m3u8' }] } }],
        [/a\.m3u8/, challenge],
      ]);
      const limiter = createLimiter({ intervalMs: 0 });
      const ctx = makeCtx(fake, { imdbId: 'tt1', addonUrls: ['https://addon.example/'] });
      await createStremioAddonProvider({ limiter }).fetch(ctx);
      expect(limiter.pausedFor()).toBeGreaterThan(0);
    });

    it('the pause doubles until a success, and ends', async () => {
      let t = 0;
      const hosts = createFileHosts(createLimiter({ intervalMs: 0 }), () => t);
      const host = hosts('files.example');
      expect(host.strike!(10, 1000)).toBe(10);
      await expect(host(async () => 1)).rejects.toThrow(/paused/);
      await expect(hosts('other.example')(async () => 1)).resolves.toBe(1);
      t = 11;
      await expect(host(async () => 1)).resolves.toBe(1);
      expect(host.strike!(10, 1000)).toBe(20);
      t = 100;
      host.settle!();
      expect(host.strike!(10, 1000)).toBe(10);
    });
  });
});
