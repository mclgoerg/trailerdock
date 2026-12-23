import { afterEach, describe, expect, it } from 'vitest';
import {
  clearSecrets,
  looksLikeToken,
  redactDeep,
  redactText,
  redactUrl,
  registerSecrets,
  syncAddonUrlSecrets,
} from '../src/log/redact.js';
import { UI_CSP } from '../src/app.js';
import { buildWorld, worldRoutes, type World } from './helpers/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.app.close();
  world = undefined;
  syncAddonUrlSecrets([]);
  clearSecrets();
});

describe('redaction of URLs and text', () => {
  it('keeps trailing punctuation outside the URL and stays linear on long punctuation runs', () => {
    expect(redactText('see https://api.example/x!?.')).toBe('see https://api.example/x!?.');
    const hostile = `https://a.example/${'!'.repeat(50_000)}x`;
    const started = performance.now();
    redactText(hostile);
    expect(performance.now() - started).toBeLessThan(500);
  });

  it('strips credential-like query parameters and credentials in the authority, and leaves clean URLs alone', () => {
    const url =
      'https://x.example/a.mp4?Expires=1&Signature=sigVAL1&Key-Pair-Id=kpVAL2&Policy=polVAL3&api_key=akVAL4&token=tokVAL5&X-Plex-Token=ptVAL6&access_token=atVAL7&client_secret=csVAL8&keep=1';
    const out = redactUrl(url);
    for (const secret of ['sigVAL1', 'kpVAL2', 'polVAL3', 'akVAL4', 'tokVAL5', 'ptVAL6', 'atVAL7', 'csVAL8'])
      expect(out).not.toContain(secret);
    for (const name of [
      'Signature',
      'Key-Pair-Id',
      'Policy',
      'api_key',
      'token',
      'X-Plex-Token',
      'access_token',
      'client_secret',
    ]) {
      expect(new URL(out).searchParams.get(name)).toBe('REDACTED');
    }
    expect(new URL(out).searchParams.get('Expires')).toBe('1');
    expect(new URL(out).searchParams.get('keep')).toBe('1');
    expect(redactUrl('https://x.example/a?b=1')).toBe('https://x.example/a?b=1');
    expect(redactUrl('https://user:pw@x.example/a')).not.toContain('pw');
  });

  it('redacts URLs, pairs and bearer tokens inside free text', () => {
    const text =
      'GET https://api.example/x?api_key=SECRET123, then token=abc123 and Authorization: Bearer eyJhbGciOi.payload.sig failed';
    const out = redactText(text);
    expect(out).not.toMatch(/SECRET123|abc123|eyJhbGciOi/);
    expect(out).toContain('https://api.example/x?api_key=REDACTED');
  });

  it('redacts nested JSON', () => {
    const out = redactDeep({ a: ['https://x/y?signature=zzz'], b: { c: 'client_secret=hush' }, n: 1 });
    expect(JSON.stringify(out)).not.toMatch(/zzz|hush/);
    expect(out.n).toBe(1);
  });
});

describe('secrets never leave the process', () => {
  it('redactText removes registered secret values in any form', () => {
    registerSecrets(['sEcReT-value-123456', 'short']);
    const text =
      'failed: key sEcReT-value-123456 in https://x.example/a?b=sEcReT-value-123456&c=1 and "short"';
    const out = redactText(text);
    expect(out).not.toContain('sEcReT-value-123456');
    expect(out).toContain('"short"'); // values under 6 characters are not registered
  });

  it('a failing TMDB id lookup leaks the key nowhere: history, log text, API-visible JSON, stdout', async () => {
    const KEY = 'tmdbSECRETkey0123456789abcdef'; // gitleaks:allow (a made-up value for a redaction test)
    const lines: string[] = [];
    world = await buildWorld(
      worldRoutes([
        [
          /api\.themoviedb\.org/,
          () => {
            throw new Error(
              `connect ECONNREFUSED https://api.themoviedb.org/3/find/tt15398776?api_key=${KEY} (key ${KEY})`,
            );
          },
        ],
      ]),
      { TMDB_API_KEY: KEY, LOG_LEVEL: 'info' },
      { logStream: { write: (chunk: string) => void lines.push(chunk) } },
    );
    const { record } = await world.services.resolver.resolve({
      profileId: world.profileId,
      imdbId: 'tt15398776',
      type: 'movie',
    });
    expect(record.log).toMatch(/TMDB/); // the failure is reported ...
    const dump = JSON.stringify([
      world.services.db.prepare('SELECT * FROM requests').all(),
      world.services.db.prepare('SELECT * FROM request_candidates').all(),
      record,
      world.services.history.list(),
    ]);
    expect(dump).not.toContain(KEY); // ... without the key
    expect(record.log).not.toContain(KEY);
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('')).not.toContain(KEY);
  });

  it('the app logger redacts secrets in messages and error objects', async () => {
    const lines: string[] = [];
    world = await buildWorld(
      worldRoutes(),
      { TMDB_API_KEY: 'loggerSECRET987654321', LOG_LEVEL: 'info' },
      { logStream: { write: (c: string) => void lines.push(c) } },
    );
    world.app.log.info('token loggerSECRET987654321 in a message');
    world.app.log.error(new Error('boom loggerSECRET987654321'));
    expect(lines.join('')).toContain('REDACTED');
    expect(lines.join('')).not.toContain('loggerSECRET987654321');
  });
});

describe('addon URL secrets', () => {
  it('registers token-looking segments and the whole path; plain words stay readable', () => {
    syncAddonUrlSecrets(['https://addon.example/stremio/de/meta/manifest.json']);
    const plain =
      'provider stremio-addon at https://addon.example/stremio/de/meta/manifest.json: ok, "addon" "meta" "de"';
    expect(redactText(plain)).toBe(plain);

    const token = 'a8F3kQz91LmXv02PqR7sTu'; // gitleaks:allow (a made-up value for a redaction test)
    syncAddonUrlSecrets([`https://addon.example/${token}/configure/manifest.json`]);
    const out = redactText(
      `GET https://addon.example/${token}/manifest.json failed: ${token}; stremio-addon`,
    );
    expect(out).not.toContain(token);
    expect(out).toContain('stremio-addon');
  });

  it('recognises uuids, long hex, and mixed high-entropy text only', () => {
    expect(looksLikeToken('3f2504e0-4f89-11d3-9a0c-0305e82c3301')).toBe(true);
    expect(looksLikeToken('0123456789abcdef0123456789abcdef')).toBe(true);
    expect(looksLikeToken('eyJhbGciOiJIUzI1NiJ9AbC123xyz')).toBe(true);
    for (const word of [
      'stremio-addon',
      'configure',
      'trailerio',
      'meta',
      'de',
      'manifest.json',
      'aaaaaaaaaaaaaaaaaaaaz1',
      'averyveryverylongplainword',
      'trailers-ng.skoruppa',
    ]) {
      expect(looksLikeToken(word), word).toBe(false);
    }
  });

  it('removing an addon URL stops its redaction, while env secrets survive an addon sync', () => {
    const token = 'Zx81QkLm20PvRt93WsYu'; // gitleaks:allow (a made-up value for a redaction test)
    syncAddonUrlSecrets([`https://a.example/${token}/manifest.json`]);
    expect(redactText(token)).toBe('REDACTED');
    syncAddonUrlSecrets([]);
    expect(redactText(token)).toBe(token);

    registerSecrets(['envSECRETvalue12345']);
    syncAddonUrlSecrets([`https://a.example/${token}/manifest.json`]);
    syncAddonUrlSecrets([]);
    expect(redactText('envSECRETvalue12345')).toBe('REDACTED');
  });

  it('profile changes keep the registry current; a removed addon URL is readable again; words are never hidden', async () => {
    world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true' });
    const token = 'Qw93LkZx20PmRt81VsYu'; // gitleaks:allow (a made-up value for a redaction test)
    const put = (addonUrls: string[]) =>
      world!.app.inject({
        method: 'PUT',
        url: `/api/profiles/${world!.profileId}`,
        headers: { 'x-trailerdock': '1' },
        payload: { settings: { enabledProviders: ['stremio-addon'], addonUrls } },
      });
    expect((await put([`https://addon.example/${token}/trailers/manifest.json`])).statusCode).toBe(200);
    expect(redactText(`x ${token} y stremio-addon trailers`)).toBe('x REDACTED y stremio-addon trailers');
    expect((await put(['https://addon.example/de/manifest.json'])).statusCode).toBe(200);
    expect(redactText(`${token} stremio-addon`)).toBe(`${token} stremio-addon`);
  });
});

describe('security headers', () => {
  it('addon routes: nosniff, referrer policy, CORS *, no CSP (other apps fetch them)', async () => {
    world = await buildWorld();
    const manifest = await world.app.inject(`${world.base}/manifest.json`);
    expect(manifest.headers['x-content-type-options']).toBe('nosniff');
    expect(manifest.headers['referrer-policy']).toBe('no-referrer');
    expect(manifest.headers['access-control-allow-origin']).toBe('*');
    expect(manifest.headers['content-security-policy']).toBeUndefined();
    expect(manifest.headers['x-frame-options']).toBeUndefined();
    const hls404 = await world.app.inject('/hls/AAAAAAAAAAAAAAAAAAAAAA.m3u8');
    expect(hls404.headers['x-content-type-options']).toBe('nosniff');
    expect(hls404.headers['access-control-allow-origin']).toBe('*');
  });

  it('UI, API and auth pages get a CSP that forbids framing; HSTS only over https', async () => {
    world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true' });
    for (const url of ['/', '/api/profiles', '/health', '/auth/login']) {
      const res = await world.app.inject(url);
      expect(res.headers['content-security-policy'], url).toBe(UI_CSP);
      expect(res.headers['x-frame-options'], url).toBe('DENY');
      expect(res.headers['x-content-type-options'], url).toBe('nosniff');
      expect(res.headers['referrer-policy'], url).toBe('no-referrer');
      expect(res.headers['strict-transport-security'], url).toBe('max-age=31536000'); // PUBLIC_URL is https
    }
    await world.app.close();
    world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true', PUBLIC_URL: 'http://localhost:7000' });
    expect((await world.app.inject('/api/profiles')).headers['strict-transport-security']).toBeUndefined();
  });

  it('the CSP fits the built SPA: own scripts and styles, https images, same-origin fetches, no framing, no inline scripts', () => {
    expect(UI_CSP).toContain("frame-ancestors 'none'");
    expect(UI_CSP).toContain("script-src 'self'");
    expect(UI_CSP).not.toMatch(/script-src[^;]*unsafe/);
    expect(UI_CSP).toContain("img-src 'self' https: data:");
    expect(UI_CSP).toContain("connect-src 'self' https:");
    expect(UI_CSP).toContain("media-src 'self' https: blob:");
    // hls.js runs without a worker: nothing may create a blob: worker (script-src 'self' keeps that blocked).
    expect(UI_CSP).not.toContain('worker-src');
    expect(UI_CSP).not.toMatch(/unsafe-eval/);
    expect(UI_CSP).toContain("object-src 'none'");
  });
});
