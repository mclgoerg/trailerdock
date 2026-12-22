import { afterEach, describe, expect, it, vi } from 'vitest';
import { attribute, parseAttributes } from '../src/probe/hls.js';
import { type Settings } from '../src/settings/schema.js';
import { fixture } from './helpers/fake-fetch.js';
import { buildWorld, MEDIA, type MetaAnswer, type World, worldRoutes } from './helpers/world.js';
import { buildOutputItems } from '../src/addon/output.js';
import { RateLimitWaitError } from '../src/net/limiter.js';
import { parseExpiry } from '../src/providers/expiry.js';
import { type Candidate, type TrailerProvider } from '../src/providers/types.js';

describe('addon answers end to end', () => {
  let world: World;
  afterEach(async () => {
    await world?.app.close();
  });

  const meta = async (w: World, type: string, id: string) => {
    const res = await w.app.inject(`${w.base}/meta/${type}/${id}.json`);
    return { res, body: res.json() as MetaAnswer };
  };

  function patch(w: World, change: Partial<Settings>) {
    const profile = w.services.profiles.get(w.profileId)!;
    w.services.profiles.update(w.profileId, { ...profile.settings, ...change });
  }

  describe('manifest', () => {
    it('is public, has the documented shape and adds the stream resource only when enabled', async () => {
      world = await buildWorld();
      const res = await world.app.inject(`${world.base}/manifest.json`);
      expect(res.statusCode).toBe(200);
      expect(res.headers['access-control-allow-origin']).toBe('*');
      expect(res.json()).toEqual({
        id: 'dev.trailerdock',
        version: expect.stringMatching(/^\d+\.\d+\.\d+/),
        name: 'TrailerDock (DE)',
        description: 'Direct-play trailers by audio language',
        resources: [{ name: 'meta', types: ['movie', 'series'], idPrefixes: ['tt'] }],
        types: ['movie', 'series'],
        idPrefixes: ['tt'],
        catalogs: [],
        behaviorHints: { configurable: true, configurationRequired: false, trailerProvider: true },
      });
      patch(world, { output: { links: false, streamResource: true } });
      const manifest = (await world.app.inject(`${world.base}/manifest.json`)).json();
      expect(manifest.resources.map((r: { name: string }) => r.name)).toEqual(['meta', 'stream']);
    });

    it('404s for unknown profiles and malformed ids, and fails closed on routes that are not allowlisted', async () => {
      world = await buildWorld();
      expect((await world.app.inject('/p/doesnotexist1/manifest.json')).statusCode).toBe(404);
      expect((await world.app.inject(`${world.base}/meta/movie/nope.json`)).statusCode).toBe(404);
      // Not an allowlisted route: protected, so (without OIDC) fail closed instead of reaching a handler.
      expect((await world.app.inject(`${world.base}/meta/anime/tt1234567.json`)).statusCode).toBe(503);
      expect((await world.app.inject(`${world.base}/stream/movie/tt1234567.json`)).statusCode).toBe(404);
    });
  });

  describe('meta answers for the test titles', () => {
    it("Die Odyssee: direct German Filmstarts MP4s; MUBI's market-code file gives way to them", async () => {
      world = await buildWorld();
      const { res, body } = await meta(world, 'movie', 'tt33764258');
      expect(res.statusCode).toBe(200);
      const urls = body.meta.trailerStreams.map((s) => s.url);
      expect(urls.length).toBeGreaterThanOrEqual(3);
      expect(urls.every((u) => u.startsWith('https://') && /\.mp4(\?|$)/.test(u))).toBe(true);
      expect(urls.some((u) => u.includes('.acsta.net/'))).toBe(true);
      // MUBI's `de_de` file is only a market code: Filmstarts has the German language with label evidence, so it is dropped.
      expect(urls.some((u) => u.includes('trailers.mubicdn.net/'))).toBe(false);
      expect(body.meta.trailerStreams[0]!.title).toMatch(/^Trailer 3 · DE · Filmstarts$/);
      expect(body.meta.trailerStreams[0]!.description).toMatch(/German audio \(label\)/);
      expect(JSON.stringify(body)).not.toMatch(/ytId|youtube/i);
      expect(res.headers['cache-control']).toBe('public, max-age=3600');

      const [request] = world.services.history.list().items;
      expect(request).toMatchObject({ result: 'preferred', imdbId: 'tt33764258', title: 'The Odyssey' });
      const full = world.services.history.get(request!.id)!;
      expect(full.log).toContain('provider apple-tv empty');
      expect(full.log).toMatch(
        /mubi .*dropped: de-DE has a trailer with better language evidence than a market code/,
      );
    });

    it('F1: first item is our trimmed /hls master with only default German audio, no AD', async () => {
      world = await buildWorld();
      const { body } = await meta(world, 'movie', 'tt16311594');
      const first = body.meta.trailerStreams[0]!;
      expect(first.url).toMatch(/^https:\/\/td\.example\/hls\/[A-Za-z0-9_-]{22}\.m3u8$/);
      const served = await world.app.inject(new URL(first.url).pathname);
      expect(served.statusCode).toBe(200);
      expect(served.headers['content-type']).toBe('application/vnd.apple.mpegurl');
      expect(served.headers['access-control-allow-origin']).toBe('*');
      const media = served.body
        .split('\n')
        .filter((l) => l.startsWith('#EXT-X-MEDIA:'))
        .map(parseAttributes);
      expect(media.length).toBeGreaterThan(0);
      for (const m of media) {
        expect(attribute(m, 'LANGUAGE')).toBe('de');
        expect(attribute(m, 'DEFAULT')).toBe('YES');
        expect(attribute(m, 'CHARACTERISTICS') ?? '').not.toContain('describes-video');
      }
      expect(served.body).not.toMatch(/LANGUAGE="en/);
      // MUBI's `de_de` file is a market code, not audio: Apple's track evidence leaves it out.
      expect(body.meta.trailerStreams).toHaveLength(1);
    });

    it('Severance (series, with episode id): first item is /hls', async () => {
      world = await buildWorld();
      const res = await world.app.inject(`${world.base}/meta/series/tt11280740%3A1%3A2.json`);
      const body = res.json() as MetaAnswer;
      expect(body.meta.id).toBe('tt11280740');
      expect(body.meta.trailerStreams[0]!.url).toMatch(/\/hls\/[A-Za-z0-9_-]{22}\.m3u8$/);
      const served = await world.app.inject(new URL(body.meta.trailerStreams[0]!.url).pathname);
      expect(served.statusCode).toBe(200);
      expect(served.body).toContain('LANGUAGE="de"');
    });

    it('answers from the index on the second request (no new provider traffic)', async () => {
      world = await buildWorld();
      await meta(world, 'movie', 'tt15398776');
      const calls = world.fake.calls.length;
      await meta(world, 'movie', 'tt15398776');
      expect(world.fake.calls.length).toBe(calls);
      // Only the fetch the indexer made for a person's lookup is in the history; the second request is served from the index.
      expect(world.services.history.count()).toBe(1);
    });

    it('adds links only when output.links is on', async () => {
      world = await buildWorld();
      expect((await meta(world, 'movie', 'tt15398776')).body.meta.links).toBeUndefined();
      patch(world, { output: { links: true, streamResource: true } });
      const body = (await meta(world, 'movie', 'tt15398776')).body;
      expect(body.meta.links).toEqual(
        body.meta.trailerStreams.map((s) => ({ trailers: s.url, provider: s.title })),
      );
      const stream = (await world.app.inject(`${world.base}/stream/movie/tt15398776.json`)).json();
      expect(stream.streams[0]).toMatchObject({ url: body.meta.trailerStreams[0]!.url });
    });
  });

  describe('settings change the selection', () => {
    it('ja-JP with fallback off: empty answer, result none, max-age=900', async () => {
      world = await buildWorld();
      patch(world, { preferredLanguage: 'ja-JP' });
      const { res, body } = await meta(world, 'movie', 'tt15398776');
      expect(body.meta.trailerStreams).toEqual([]);
      expect(res.headers['cache-control']).toBe('public, max-age=900');
      expect(world.services.history.list().items[0]!.result).toBe('none');
    });

    it('ko-KR with fallback on (en): English hit, result fallback', async () => {
      world = await buildWorld(
        worldRoutes([[/tv\.apple\.com\/us\/movie\/umc\.cmc\.3t6d/, () => fixture('apple/page-f1.html')]]),
      );
      patch(world, { preferredLanguage: 'ko-KR', fallbackEnabled: true, fallbackLanguages: ['en'] });
      const { body } = await meta(world, 'movie', 'tt16311594');
      expect(body.meta.trailerStreams.length).toBeGreaterThan(0);
      expect(body.meta.trailerStreams[0]!.description).toContain('fallback language');
      expect(world.services.history.list().items[0]!.result).toBe('fallback');
    });

    it('fr-FR serves a different trimmed master than de-DE; token URLs ignore unrelated settings', async () => {
      world = await buildWorld();
      const de = (await meta(world, 'movie', 'tt16311594')).body.meta.trailerStreams[0]!.url;
      patch(world, { maxTrailers: 3 });
      expect((await meta(world, 'movie', 'tt16311594')).body.meta.trailerStreams[0]!.url).toBe(de);
      patch(world, { preferredLanguage: 'fr-FR' });
      const fr = (await meta(world, 'movie', 'tt16311594')).body.meta.trailerStreams[0]!.url;
      expect(fr).not.toBe(de);
      const served = await world.app.inject(new URL(fr).pathname);
      expect(served.body).toContain('LANGUAGE="fr-FR"');
      expect(served.body).not.toContain('LANGUAGE="de"');
      expect(
        world.services.history.get(world.services.history.list().items[0]!.id)!.settings.preferredLanguage,
      ).toBe('fr-FR');
    });
  });

  describe('timing and cache marker in the request log', () => {
    it('a look-up logs ids time, per-provider first-byte timing, total time and cache=miss, then cache=hit', async () => {
      world = await buildWorld();
      const look = async () =>
        (
          await world.services.resolver.resolve({
            profileId: world.profileId,
            imdbId: 'tt16311594',
            type: 'movie',
          })
        ).record.log;
      const first = await look();
      expect(first).toMatch(/^ids resolved in \d+ms$/m);
      expect(first).toMatch(/^provider apple-tv ok \d+ms candidates=\d+ ttfb=\d+ms max=\d+ms reqs=[1-9]/m);
      expect(first).toMatch(/^result preferred \(\d+ trailers?\) total=\d+ms cache=miss$/m);
      const second = await look();
      expect(second).toMatch(/total=\d+ms cache=hit$/m);
      // A cached answer has no network timing of its own.
      expect(second).not.toMatch(/ttfb=/);
    });

    it('cacheMarker: hit only when everything is cached and fresh, stale when any entry is stale', async () => {
      const { cacheMarker } = await import('../src/resolve.js');
      const run = (cached: boolean, stale = false) => ({ outcome: {}, cached, stale });
      expect(cacheMarker([run(true), run(true)])).toBe('hit');
      expect(cacheMarker([run(true), run(false)])).toBe('miss');
      expect(cacheMarker([run(true), run(true, true)])).toBe('stale');
      expect(cacheMarker([{ cached: true }])).toBe('miss');
      expect(cacheMarker([{ skipped: 'x' }])).toBe('miss');
    });
  });

  describe('provider outage', () => {
    it('F1 still answers from MUBI when Apple is down; history shows provider_failed', async () => {
      world = await buildWorld(
        worldRoutes([[/tv\.apple\.com/, () => new Response('down', { status: 503 })]]),
      );
      const { body } = await meta(world, 'movie', 'tt16311594');
      // Apple failed, so the answer is provisional: MUBI's URL goes through /play and carries expire=.
      expect(body.meta.trailerStreams[0]!.url).toMatch(
        /^https:\/\/td\.example\/play\/[A-Za-z0-9_-]{22}\?expire=\d+$/,
      );
      const redirect = await world.app.inject(new URL(body.meta.trailerStreams[0]!.url).pathname);
      expect(redirect.headers.location).toContain('trailers.mubicdn.net');
      const record = world.services.history.get(world.services.history.list().items[0]!.id)!;
      expect(record.providers.find((p) => p.providerId === 'apple-tv')).toMatchObject({ status: 'failed' });
      expect(record.log).toMatch(/provider apple-tv provider_failed .* reason: HTTP 503/);
      expect(record.result).toBe('preferred');
    });

    it('serves a direct URL that carries a credential through /play and never stores it', async () => {
      const SECRET = 'tok-s3cret-value';
      world = await buildWorld(
        worldRoutes([
          [/tv\.apple\.com/, () => new Response('down', { status: 503 })],
          [
            /filmstarts\.de\/.*\/trailer\/\d+\.html/,
            (url) => {
              const page = fixture(`webedia/filmstarts-video-${/trailer\/(\d+)\.html/.exec(url)![1]}.html`);
              return page.replace(/\?source=www/g, `?token=${SECRET}`);
            },
          ],
        ]),
      );
      const { body } = await meta(world, 'movie', 'tt15398776');
      const url = body.meta.trailerStreams[0]!.url;
      expect(url).toMatch(/^https:\/\/td\.example\/play\//);
      expect(url).not.toContain(SECRET);
      const stored = JSON.stringify(world.services.history.get(world.services.history.list().items[0]!.id));
      expect(stored).not.toContain(SECRET);
      const redirect = await world.app.inject(new URL(url).pathname);
      expect(redirect.headers.location).toContain(`token=${SECRET}`);
    });

    it('result provider-error when nothing is found and a direct provider failed: a 200, never a 503', async () => {
      world = await buildWorld(
        worldRoutes([
          [/api\.mubi\.com|tv\.apple\.com|filmstarts/, () => new Response('down', { status: 500 })],
        ]),
      );
      patch(world, { preferredLanguage: 'de-DE' });
      const { res, body } = await meta(world, 'movie', 'tt15398776');
      expect(res.statusCode).toBe(200);
      expect(body.meta.trailerStreams).toEqual([]);
      expect(world.services.history.list().items[0]!.result).toBe('provider-error');
    });

    it('a slow provider holds up the indexer, never the request: an empty 200 at once, the trailers once it answered', async () => {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      world = await buildWorld(
        worldRoutes([
          [/api\.mubi\.com\/v3\/films\/391551/, async () => (await gate, fixture('mubi/f1.json'))],
        ]),
        {},
        {},
        { settle: false },
      );
      await world.services.ids('tt16311594', 'movie');
      const started = Date.now();
      const first = await meta(world, 'movie', 'tt16311594');
      expect(Date.now() - started).toBeLessThan(500);
      expect(first.res.statusCode).toBe(200);
      expect(first.body.meta.trailerStreams).toEqual([]);
      await world.services.index!.deliver();
      const run = world.services.scheduler.drain();
      await new Promise((r) => setTimeout(r, 200));
      expect((await meta(world, 'movie', 'tt16311594')).body.meta.trailerStreams).toEqual([]); // still being fetched
      release();
      await run;
      const later = (await meta(world, 'movie', 'tt16311594')).body;
      expect(later.meta.trailerStreams.length).toBeGreaterThan(0);
    });
  });

  describe('request history and log', () => {
    it('stores every candidate with exactly one decision and a text log in the documented shape', async () => {
      world = await buildWorld();
      await meta(world, 'movie', 'tt16311594');
      const record = world.services.history.get(world.services.history.list().items[0]!.id)!;
      expect(record.candidates.every((c) => c.result.decision === 'selected' || c.result.reason)).toBe(true);
      const lines = record.log.split('\n');
      expect(lines[0]).toMatch(
        /^\d{4}-\d\d-\d\dT.* req=[0-9a-f]{8} tt16311594 movie "F1: The Movie" profile=default lang=de-DE fallback=off quality=1080$/,
      );
      expect(lines.some((l) => /^provider apple-tv ok \d+ms candidates=1/.test(l))).toBe(true);
      expect(
        lines.some((l) =>
          /^cand \S+ apple-tv hls 2160p .*audio=\[en\*,.*evidence=track multi-audio default=en trimmable to de -> selected #1 hls-trim de-DE$/.test(
            l,
          ),
        ),
      ).toBe(true);
      expect(lines.some((l) => l.startsWith('select #1 '))).toBe(true);
      expect(lines.at(-1)).toMatch(/^result preferred \(1 trailer\) cache=hit$/);
    });

    it('URLs in the stored log are redacted', async () => {
      world = await buildWorld();
      await meta(world, 'movie', 'tt15398776');
      const text = world.services.history.get(world.services.history.list().items[0]!.id)!.log;
      expect(text).not.toMatch(/Signature=(?!REDACTED)|api_key=(?!REDACTED)/);
    });

    it('keeps only the newest N requests', async () => {
      world = await buildWorld();
      const { createHistory } = await import('../src/history/store.js');
      const h = createHistory(world.services.db, 3);
      const record = (
        await world.services.resolver.resolve({
          profileId: world.profileId,
          imdbId: 'tt15398776',
          type: 'movie',
        })
      ).record;
      for (let i = 0; i < 6; i += 1) h.record({ ...record, id: `x${i}`, ts: record.ts + i + 1 });
      expect(h.count()).toBe(3);
      expect(h.get('x5')).toBeTruthy();
      expect(h.get('x0')).toBeUndefined();
      expect(
        world.services.db
          .prepare('SELECT COUNT(*) AS n FROM request_candidates WHERE request_id = ?')
          .get('x0'),
      ).toEqual({ n: 0 });
    });
  });
});

describe('/hls and /play routes', () => {
  let world: World | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    await world?.app.close();
    world = undefined;
  });

  const meta = async (w: World, id: string) =>
    (await w.app.inject(`${w.base}/meta/movie/${id}.json`)).json() as MetaAnswer;
  const urlsOf = async (w: World, id: string) => (await meta(w, id)).meta.trailerStreams.map((s) => s.url);
  const patch = (w: World, change: object) => {
    const profile = w.services.profiles.get(w.profileId)!;
    w.services.profiles.update(w.profileId, { ...profile.settings, ...change });
  };
  const tokenOf = (url: string) => /hls\/([^.?]+)\.m3u8/.exec(url)![1]!;

  describe('/hls and /play routes', () => {
    it('404s for unknown tokens, bad shapes and tokens of the wrong kind', async () => {
      world = await buildWorld();
      expect((await world.app.inject('/hls/AAAAAAAAAAAAAAAAAAAAAA.m3u8')).statusCode).toBe(404);
      expect((await world.app.inject('/hls/short.m3u8')).statusCode).toBe(404);
      expect((await world.app.inject('/hls/AAAAAAAAAAAAAAAAAAAAAA')).statusCode).toBe(503);
      expect((await world.app.inject('/play/AAAAAAAAAAAAAAAAAAAAAA')).statusCode).toBe(404);
      const [hlsUrl] = await urlsOf(world, 'tt16311594');
      expect((await world.app.inject(`/play/${tokenOf(hlsUrl!)}`)).statusCode).toBe(404);
    });

    it('answers 404 not trimmable when the source master turns out to be DRM-protected later', async () => {
      let master = fixture('apple/f1.master.m3u8');
      world = await buildWorld(worldRoutes([[/play-edge\.itunes\.apple\.com.*id=1550331425/, () => master]]));
      const [url] = await urlsOf(world, 'tt16311594');
      await new Promise((r) => setTimeout(r, 50)); // the resolve step warms the trimmed master in the background
      master = master.replace(
        '#EXT-X-VERSION:7',
        '#EXT-X-VERSION:7\n#EXT-X-SESSION-KEY:METHOD=SAMPLE-AES,URI="skd://x"',
      );
      // A cached trimmed master keeps playing (24 h); once it is gone the DRM source is refused.
      expect((await world.app.inject(new URL(url!).pathname)).statusCode).toBe(200);
      world.services.store.delete(`hls:trim:${tokenOf(url!)}`);
      const served = await world.app.inject(new URL(url!).pathname);
      expect(served.statusCode).toBe(404);
      expect(served.body).toBe('not trimmable: drm');
    });

    it('warms the trimmed master at resolve time: the first play makes no Apple request', async () => {
      world = await buildWorld();
      const [url] = await urlsOf(world, 'tt16311594');
      await new Promise((r) => setTimeout(r, 100));
      const before = world.fake.calls.length;
      const served = await world.app.inject(new URL(url!).pathname);
      expect(served.statusCode).toBe(200);
      expect(served.body).toContain('#EXTM3U');
      expect(world.fake.calls.length).toBe(before);
    });

    it('a stale trimmed master is served at once and rebuilt in the background; a failing rebuild keeps it', async () => {
      let down = false;
      world = await buildWorld(
        worldRoutes([
          [
            /play-edge\.itunes\.apple\.com.*id=1550331425/,
            () => (down ? new Response('x', { status: 503 }) : fixture('apple/f1.master.m3u8')),
          ],
        ]),
      );
      const [url] = await urlsOf(world, 'tt16311594');
      await new Promise((r) => setTimeout(r, 100));
      const first = (await world.app.inject(new URL(url!).pathname)).body;
      // Make the entry stale (fresh_until in the past, still kept).
      world.services.db
        .prepare('UPDATE kv SET fresh_until = 0 WHERE key = ?')
        .run(`hls:trim:${tokenOf(url!)}`);
      down = true;
      const stale = await world.app.inject(new URL(url!).pathname);
      expect(stale.statusCode).toBe(200);
      expect(stale.body).toBe(first);
      await new Promise((r) => setTimeout(r, 100));
      expect((await world.app.inject(new URL(url!).pathname)).body).toBe(first);
    });

    it('the pre-build of an /hls URL makes no id-source request (no JustWatch, Filmstarts autocomplete, Wikidata)', async () => {
      world = await buildWorld(undefined, {
        FILMSTARTS_AUTOCOMPLETE: 'true',
        JUSTWATCH_APPLE_FALLBACK: 'true',
      });
      await world.services.ids('tt16311594', 'movie'); // ids cached by a first resolution
      const before = world.fake.calls.length;
      const urls = await urlsOf(world, 'tt16311594');
      await new Promise((r) => setTimeout(r, 150));
      const ours = world.fake.calls.slice(before);
      expect(ours.filter((u) => /justwatch|autocomplete|wikidata|toolforge|qlever/.test(u))).toEqual([]);
      expect(urls.length).toBeGreaterThan(0);
    });

    it('relative URIs of a master that was redirected resolve against the final URL', async () => {
      const master = [
        '#EXTM3U',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="English",LANGUAGE="en",DEFAULT=YES,URI="audio/en.m3u8"',
        '#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",NAME="Deutsch",LANGUAGE="de",DEFAULT=NO,URI="audio/de.m3u8"',
        '#EXT-X-STREAM-INF:BANDWIDTH=2000000,CODECS="avc1.640028,mp4a.40.2",AUDIO="a",RESOLUTION=1920x1080',
        'video/1080.m3u8',
      ].join('\n');
      // A single Apple page whose preview URL redirects to a deeper path.
      world = await buildWorld(
        worldRoutes([
          [
            /play-edge\.itunes\.apple\.com\/WebObjects\/MZPlayLocal\.woa\/hls\/subscription\/playlist\.m3u8/,
            () =>
              new Response(null, {
                status: 302,
                headers: { location: 'https://play-edge.itunes.apple.com/deep/master.m3u8' },
              }),
          ],
          [/play-edge\.itunes\.apple\.com\/deep\/master\.m3u8/, master],
          [/play-edge\.itunes\.apple\.com\/deep\/(audio|video)\//, MEDIA],
        ]),
      );
      const [url] = await urlsOf(world, 'tt16311594');
      expect(url).toContain('/hls/');
      const served = await world.app.inject(new URL(url!).pathname);
      expect(served.statusCode).toBe(200);
      expect(served.body).toContain('https://play-edge.itunes.apple.com/deep/video/1080.m3u8');
      expect(served.body).toContain('URI="https://play-edge.itunes.apple.com/deep/audio/de.m3u8"');
    });

    it('/hls finds its candidate through the same cache entry even when a provider supports fewer languages, with no new provider run', async () => {
      world = await buildWorld(worldRoutes([[/tv\.apple\.com\/us\//, null]]));
      patch(world, { fallbackEnabled: true, fallbackLanguages: ['en'] });
      const [url] = await urlsOf(world, 'tt16311594');
      const calls = world.fake.calls.length;
      const served = await world.app.inject(new URL(url!).pathname);
      expect(served.statusCode).toBe(200);
      // Only the source master is fetched; no provider ran again.
      expect(
        world.fake.calls.slice(calls).every((c) => c.includes('play-edge') || c.includes('/playlist')),
      ).toBe(true);
    });
  });

  describe('/play with expiring links', () => {
    const addonWorld = async (): Promise<{ versions: () => number }> => {
      let version = 0;
      const expiry = () => Math.floor(Date.now() / 1000) + 3 * 3600;
      world = await buildWorld(
        worldRoutes([
          [/addon\.example\/manifest\.json/, { resources: ['meta'] }],
          [
            /addon\.example\/meta\/movie\/tt15398776\.json/,
            () => ({
              meta: {
                trailerStreams: [
                  {
                    title: 'Trailer · DE',
                    url: `https://media.example/clip.mp4?Expires=${expiry()}&Signature=v${++version}`,
                  },
                ],
              },
            }),
          ],
        ]),
      );
      patch(world, { enabledProviders: ['stremio-addon'], addonUrls: ['https://addon.example/'] });
      return { versions: () => version };
    };

    it('redirects to the signed URL without storing the signature, and re-resolves when under a minute is left', async () => {
      const { versions } = await addonWorld();
      const [url] = await urlsOf(world!, 'tt15398776');
      expect(url).toMatch(/^https:\/\/td\.example\/play\/[A-Za-z0-9_-]{22}$/);
      expect(versions()).toBe(1);
      const first = await world!.app.inject(new URL(url!).pathname);
      expect(first.statusCode).toBe(302);
      expect(first.headers.location).toContain('https://media.example/clip.mp4?Expires=');
      expect(first.headers['cache-control']).toBe('no-store');
      expect(versions()).toBe(1); // served from the cached candidate
      const record = world!.services.history.get(world!.services.history.list().items[0]!.id)!;
      expect(JSON.stringify(record)).not.toMatch(/Signature=v\d/);

      // Age the cached candidate: its link now expires in 30 s while the entry itself is still "fresh".
      const row = world!.services.db
        .prepare("SELECT key, value FROM kv WHERE key LIKE 'prov:stremio-addon:%'")
        .get() as { key: string; value: string };
      const stored = JSON.parse(row.value) as { candidates: { expiresAt: number }[] };
      stored.candidates[0]!.expiresAt = Math.floor(Date.now() / 1000) + 30;
      world!.services.db
        .prepare('UPDATE kv SET value = ? WHERE key = ?')
        .run(JSON.stringify(stored), row.key);

      const res = await world!.app.inject(new URL(url!).pathname);
      expect(res.statusCode).toBe(302);
      expect(versions()).toBe(2);
      expect(res.headers.location).toContain('Signature=v2');
      // A second call is served from the refreshed cache entry.
      await world!.app.inject(new URL(url!).pathname);
      expect(versions()).toBe(2);
    });

    describe('when the host refuses the fresh look-up', () => {
      const candidate = (id: string, lang: string): Candidate => ({
        id,
        providerId: 'mubi',
        kind: 'trailer',
        url: `https://cdn.example/${id}.mp4`,
        container: 'mp4',
        height: 1080,
        audio: [{ lang, evidence: 'track', isDefault: true }],
      });
      /** A provider that asks two languages one request each; `fail` decides which request the limiter refuses. */
      function stubProvider(fail: { de?: boolean; en?: boolean }): TrailerProvider {
        return {
          id: 'mubi',
          label: 'Stub',
          kind: 'direct',
          standalone: true,
          supports: () => true,
          async fetch(ctx) {
            const out: Candidate[] = [];
            let failed = 0;
            for (const lang of ['de', 'en'] as const) {
              try {
                await ctx.http.getText(`https://stub.example/${lang}`, {
                  limiter: async (run) => {
                    if (fail[lang]) throw new RateLimitWaitError('refused', 'queue');
                    return run();
                  },
                });
                out.push(candidate(`${lang}-1`, lang));
              } catch {
                failed += 1;
              }
            }
            if (failed) ctx.partial(`stub: ${failed} of 2 language requests failed`);
            return out;
          },
        };
      }

      it('plays the cached, then the stored candidate, and answers 503 when there is none', async () => {
        const provider = stubProvider({});
        const base = provider.fetch.bind(provider);
        // links that live for an hour (a cached answer is capped by it)
        provider.fetch = async (ctx) =>
          (await base(ctx)).map((c) => ({ ...c, expiresAt: Math.floor(Date.now() / 1000) + 3600 }));
        world = await buildWorld(
          [[/stub\.example/, () => 'ok'], ...worldRoutes()],
          {},
          { registry: { providers: [provider], info: [] } },
          { settle: false },
        );
        const w = world;
        patch(w, { enabledProviders: ['mubi'], fallbackEnabled: true, fallbackLanguages: ['en-US'] });
        await w.services.index!.indexer!.index({
          profileId: w.profileId,
          imdbId: 'tt15398776',
          type: 'movie',
        });
        const row = w.services.index!.indexer!.reader.candidates('tt15398776', 'movie')[0]!;
        const token = w.services.tokens.issue('play', {
          providerId: 'mubi',
          candidateId: 'de-1',
          imdbId: 'tt15398776',
          type: 'movie',
          languages: row.languages.split(','),
        });
        // from now on every request of the stub is refused by its limiter
        w.services.registry.providers[0] = stubProvider({ de: true, en: true });

        // the link is about to expire (the cache is stale by now): the fresh look-up is refused, the cached candidate plays
        vi.useFakeTimers({ toFake: ['Date'] });
        vi.setSystemTime(Date.now() + 3560_000);
        const cached = await w.app.inject(`/play/${token}`);
        expect(cached.statusCode).toBe(302);
        expect(cached.headers.location).toBe('https://cdn.example/de-1.mp4');
        vi.useRealTimers();

        // nothing cached: the index's own copy of the candidate plays
        w.services.db.prepare("DELETE FROM kv WHERE key LIKE 'prov:mubi:%'").run();
        const stored = await w.app.inject(`/play/${token}`);
        expect(stored.statusCode).toBe(302);
        expect(stored.headers.location).toBe('https://cdn.example/de-1.mp4');

        // nothing anywhere: 503 and a hint to retry, not a 500 and not a 404
        w.services.db.prepare('DELETE FROM idx_candidates').run();
        const lost = await w.app.inject(`/play/${token}`);
        expect(lost.statusCode).toBe(503);
        expect(lost.headers['retry-after']).toBe('30');
      });
    });
  });

  describe('tokens', () => {
    it('carry the provider-filtered language list, not the full wanted list', () => {
      const issued: unknown[] = [];
      const tokens = {
        issue: (_k: string, payload: unknown) => (issued.push(payload), 'T'.repeat(22)),
      } as never;
      const candidate: Candidate = {
        id: 'c',
        providerId: 'apple-tv',
        kind: 'trailer',
        url: 'https://x/y.m3u8',
        audio: [],
      };
      buildOutputItems(
        [
          {
            candidate,
            n: 1,
            mode: 'hls-trim',
            language: 'de-DE',
            languageIndex: 0,
            evidence: 'track',
            fallback: false,
            label: {},
          },
        ],
        {
          publicUrl: 'https://td.example',
          tokens,
          imdbId: 'tt1234567',
          type: 'movie',
          settings: { preferredQuality: 1080, addonUrls: [] },
          languagesFor: (id) => (id === 'apple-tv' ? ['de-DE'] : ['de-DE', 'en']),
        },
      );
      expect(issued[0]).toMatchObject({ languages: ['de-DE'] });
    });
  });

  describe('provisional answers expire early in AIOMetadata', () => {
    const mubiDown = () => worldRoutes([[/api\.mubi\.com/, () => new Response('down', { status: 503 })]]);

    it('when a provider failed: hls and play URLs carry a lowercase expire= ~15 min ahead; direct URLs go through /play', async () => {
      world = await buildWorld(mubiDown());
      const { meta: m } = await meta(world, 'tt15398776');
      expect(m.trailerStreams.length).toBeGreaterThan(1);
      const now = Date.now() / 1000;
      for (const item of m.trailerStreams) {
        expect(item.url, item.url).toMatch(
          /^https:\/\/td\.example\/(hls|play)\/[A-Za-z0-9_-]{22}(\.m3u8)?\?expire=\d{10}$/,
        );
        const expire = Number(/expire=(\d+)$/.exec(item.url)![1]);
        expect(expire).toBeGreaterThan(now + 14 * 60);
        expect(expire).toBeLessThan(now + 16 * 60);
        expect(parseExpiry(item.url)).toBe(expire); // what AIOMetadata's lifetimeOf reads
      }
      // The URLs still work with the extra parameter.
      const play = await world.app.inject(new URL(m.trailerStreams[0]!.url).pathname + '?expire=1');
      expect([200, 302]).toContain(play.statusCode);
      const record = world.services.history.get(world.services.history.list().items[0]!.id)!;
      expect(
        record.candidates
          .filter((c) => c.result.decision === 'selected')
          .every((c) => (c.result as { mode: string }).mode === 'play'),
      ).toBe(true);
    });

    it('a trimmed /hls URL with expire= still serves the master', async () => {
      world = await buildWorld(mubiDown());
      const [url] = await urlsOf(world, 'tt16311594');
      expect(url).toMatch(/\/hls\/[A-Za-z0-9_-]{22}\.m3u8\?expire=\d+$/);
      const served = await world.app.inject(url!.replace('https://td.example', ''));
      expect(served.statusCode).toBe(200);
      expect(served.body.startsWith('#EXTM3U')).toBe(true);
    });

    it('a complete answer carries no expire= and keeps foreign URLs unchanged', async () => {
      world = await buildWorld();
      const urls = await urlsOf(world, 'tt15398776');
      expect(urls[0]).toMatch(/^https:\/\/play-edge\.itunes\.apple\.com\//);
      expect(urls.some((u) => u.includes('expire='))).toBe(false);
    });
  });
});
