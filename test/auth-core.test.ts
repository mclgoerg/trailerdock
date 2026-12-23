import { afterEach, describe, expect, it } from 'vitest';
import { isPublicRoute } from '../src/auth/allowlist.js';
import { isAllowed, normalizeGroups } from '../src/auth/oidc.js';
import { hashPassword, parsePasswordHash, verifyPassword } from '../src/auth/password.js';
import { createSessions } from '../src/auth/sessions.js';
import { authConfig, loadEnv, oidcConfig } from '../src/config/env.js';
import { openDb } from '../src/db/index.js';
import { OIDC_ENV, SESSION_SECRET } from './helpers/auth.js';
import { buildWorld, worldRoutes, type World } from './helpers/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.app.close();
  world = undefined;
});

describe('public route allowlist', () => {
  it('lets addon, playback, health and sign-in routes through', () => {
    const publicRoutes = [
      ['GET', '/p/abc123/manifest.json'],
      ['GET', '/p/abc-123_X/meta/movie/tt1234567.json'],
      ['GET', '/p/abc123/meta/series/tt1234567%3A1%3A2.json'],
      ['GET', '/p/abc123/stream/movie/tt1234567.json'],
      ['OPTIONS', '/p/abc123/manifest.json'],
      ['GET', '/hls/AAAAAAAAAAAAAAAAAAAAAA.m3u8'],
      ['GET', '/play/AAAAAAAAAAAAAAAAAAAAAA'],
      ['GET', '/health'],
      ['GET', '/auth/login'],
      ['GET', '/auth/callback?code=1&state=2'],
      ['GET', '/favicon.svg'],
    ];
    for (const [method, url] of publicRoutes)
      expect(isPublicRoute(method!, url!), `${method} ${url}`).toBe(true);
  });

  it('keeps the UI, the API, unsafe methods and every traversal or smuggling variant protected', () => {
    const protectedRoutes = [
      ['GET', '/'],
      ['GET', '/api/settings'],
      ['GET', '/api/profiles'],
      ['GET', '/api/answers/movie/tt0000001'],
      ['GET', '/assets/index.js'],
      ['POST', '/auth/logout'],
      ['GET', '/auth/logout'],
      ['POST', '/auth/login'],
      ['POST', '/p/abc123/manifest.json'],
      ['DELETE', '/hls/AAAAAAAAAAAAAAAAAAAAAA.m3u8'],
      ['GET', '/p/abc/manifest.json/../../api/profiles'],
      ['GET', '/p/abc/meta/movie/../../../api/profiles.json'],
      ['GET', '/p/abc/meta/movie/%2e%2e%2f%2e%2e%2fapi%2fprofiles.json'],
      ['GET', '/p/abc/meta/movie/..%2fapi%2fprofiles.json'],
      ['GET', '/p/abc/meta/movie/%2E%2E/x.json'],
      ['GET', '/hls/../api/profiles'],
      ['GET', '/hls/%2e%2e/api/profiles.m3u8'],
      ['GET', '/play/..%2fapi%2fprofiles'],
      ['GET', '//api/profiles'],
      ['GET', '/p//abc/manifest.json'],
      ['GET', '/health/../api/profiles'],
      ['GET', '/health%2f..%2fapi'],
      ['GET', '/auth/login/../../api/profiles'],
      ['GET', '/p/abc\\..\\api/manifest.json'],
      ['GET', '/p/abc/manifest.json%00'],
      ['GET', '/p/abc/manifest.json%0a/api'],
      ['GET', '/p/abc/meta/movie/tt1.json/extra'],
      ['GET', '/p/abc/meta/anime/tt1.json'],
      ['GET', '/hls/a/b.m3u8'],
      ['GET', '/API/profiles'],
    ];
    for (const [method, url] of protectedRoutes)
      expect(isPublicRoute(method!, url!), `${method} ${url}`).toBe(false);
  });

  it('ignores the query string when matching', () => {
    expect(isPublicRoute('GET', '/health?x=/api/profiles')).toBe(true);
    expect(isPublicRoute('GET', '/api/profiles?x=/health')).toBe(false);
  });
});

describe('group check', () => {
  it('accepts arrays and comma/space separated claims', () => {
    expect(normalizeGroups(['admin', 'x'])).toEqual(['admin', 'x']);
    expect(normalizeGroups('admin, users')).toEqual(['admin', 'users']);
    expect(normalizeGroups(undefined)).toEqual([]);
    expect(normalizeGroups([1, 'a'])).toEqual(['a']);
  });

  it('needs one allowed group, matches case-sensitively and admits nobody on an empty allow-list', () => {
    expect(isAllowed(['users', 'admin'], ['admin'])).toBe(true);
    expect(isAllowed(['users'], ['admin'])).toBe(false);
    expect(isAllowed([], ['admin'])).toBe(false);
    expect(isAllowed(['admin'], [])).toBe(false);
    expect(isAllowed(['Admin'], ['admin'])).toBe(false);
  });
});

describe('OIDC configuration', () => {
  it('needs issuer and client id, a 32+ character session secret when one is set, and defaults to the admin group', () => {
    const env = (over: Record<string, string>) =>
      loadEnv({ ...OIDC_ENV, OIDC_ALLOWED_GROUPS: 'admin, trailers', ...over });
    expect(oidcConfig(env({}))).toMatchObject({
      issuer: 'https://id.example',
      clientId: 'client-1',
      clientSecret: '',
      allowedGroups: ['admin', 'trailers'],
    });
    expect(oidcConfig(env({ OIDC_ISSUER: 'https://sso.example/' }))?.issuer).toBe('https://sso.example');
    expect(oidcConfig(env({ OIDC_CLIENT_ID: '' }))).toBeNull();
    expect(oidcConfig(env({ SESSION_SECRET: 'short' }))).toBeNull();
    // Unset is fine since the server generates and stores one; a value that is set must be long enough.
    expect(oidcConfig(env({ SESSION_SECRET: '' }))).toMatchObject({ sessionSecret: '' });
    expect(oidcConfig(env({ POCKET_ID_HOSTNAME: '' }))).toBeNull();
    expect(oidcConfig(loadEnv({}))).toBeNull();
    expect(oidcConfig(env({ OIDC_ALLOWED_GROUPS: '' }))?.allowedGroups).toEqual([]);
    expect(
      oidcConfig(loadEnv({ OIDC_CLIENT_ID: 'c', POCKET_ID_HOSTNAME: 'h', SESSION_SECRET }))?.allowedGroups,
    ).toEqual(['admin']);
  });
});

const PASSWORD = 'correct horse battery';
const OIDC = { OIDC_ISSUER: 'https://id.example', OIDC_CLIENT_ID: 'c' };

const modeOf = (env: Record<string, string>) => authConfig(loadEnv(env)).mode;

describe('auth mode selection', () => {
  it('auto: OIDC when its variables are complete, else the password, else locked', () => {
    expect(modeOf({ ...OIDC })).toBe('oidc');
    expect(modeOf({ ...OIDC, ADMIN_PASSWORD: PASSWORD })).toBe('oidc');
    expect(modeOf({ ADMIN_PASSWORD: PASSWORD })).toBe('password');
    expect(modeOf({ ADMIN_PASSWORD_HASH: hashPassword(PASSWORD) })).toBe('password');
    expect(modeOf({})).toBe('none');
    // OIDC half set up and no password: locked, and the reason says what is missing
    const half = authConfig(loadEnv({ OIDC_ISSUER: 'https://id.example' }));
    expect(half).toMatchObject({ mode: 'none' });
    expect(half.mode === 'none' && half.reason).toContain('OIDC_CLIENT_ID');
    // a session secret that is set but short makes OIDC and the password unusable
    expect(modeOf({ ...OIDC, SESSION_SECRET: 'short' })).toBe('none');
  });

  it('an explicit mode wins, and one with missing variables stops the start naming them', () => {
    expect(modeOf({ AUTH_MODE: 'password', ADMIN_PASSWORD: PASSWORD, ...OIDC })).toBe('password');
    expect(modeOf({ AUTH_MODE: 'oidc', ...OIDC, ADMIN_PASSWORD: PASSWORD })).toBe('oidc');
    expect(() => loadEnv({ AUTH_MODE: 'password' })).toThrow(/ADMIN_PASSWORD_HASH or ADMIN_PASSWORD/);
    expect(() => loadEnv({ AUTH_MODE: 'oidc', OIDC_ISSUER: 'https://id.example' })).toThrow(/OIDC_CLIENT_ID/);
    expect(() => loadEnv({ AUTH_MODE: 'proxy' })).toThrow(/AUTH_PROXY_TRUSTED is required/);
    expect(() => loadEnv({ AUTH_MODE: 'proxy', AUTH_PROXY_TRUSTED: 'not-an-ip' })).toThrow(
      /AUTH_PROXY_TRUSTED/,
    );
    expect(() => loadEnv({ AUTH_MODE: 'password', ADMIN_PASSWORD: PASSWORD, SESSION_SECRET: 'x' })).toThrow(
      /SESSION_SECRET/,
    );
  });

  it('ADMIN_PASSWORD needs 12 characters in every mode, and ADMIN_PASSWORD_HASH must be a hash', () => {
    expect(() => loadEnv({ ADMIN_PASSWORD: 'short-pw' })).toThrow(/ADMIN_PASSWORD must have at least 12/);
    expect(() => loadEnv({ AUTH_MODE: 'password', ADMIN_PASSWORD: '12345678901' })).toThrow(/ADMIN_PASSWORD/);
    expect(() => loadEnv({ ADMIN_PASSWORD_HASH: 'plain text' })).toThrow(/ADMIN_PASSWORD_HASH/);
  });

  it('UI_ENABLED=false needs no sign-in at all', () => {
    expect(modeOf({ UI_ENABLED: 'false' })).toBe('none');
    expect(() => loadEnv({ UI_ENABLED: 'false', AUTH_MODE: 'proxy' })).not.toThrow();
  });
});

describe('UPSTREAM_RATE_LIMITS in production', () => {
  const base = { LOG_LEVEL: 'silent', AUTH_MODE: 'proxy', UI_ENABLED: 'false' };

  it('is refused when switched off, stays on by default, and may be off outside production', () => {
    expect(() => loadEnv({ ...base, NODE_ENV: 'production', UPSTREAM_RATE_LIMITS: 'false' })).toThrow(
      /UPSTREAM_RATE_LIMITS=false is refused/,
    );
    expect(loadEnv({ ...base, NODE_ENV: 'production' }).UPSTREAM_RATE_LIMITS).toBe(true);
    expect(loadEnv({ ...base, NODE_ENV: 'test', UPSTREAM_RATE_LIMITS: 'false' }).UPSTREAM_RATE_LIMITS).toBe(
      false,
    );
  });
});

describe('session secret', () => {
  it('is generated once and stored when SESSION_SECRET is unset, and an env value wins', async () => {
    world = await buildWorld(worldRoutes(), { ADMIN_PASSWORD: PASSWORD });
    const stored = world.services.store.get<string>('auth:session-secret')?.value;
    expect(stored).toMatch(/^[A-Za-z0-9_-]{43}$/);
    await world.app.close();
    world = await buildWorld(worldRoutes(), { ADMIN_PASSWORD: PASSWORD, SESSION_SECRET });
    expect(world.services.store.get('auth:session-secret')).toBeUndefined();
  });
});

describe('UI_ENABLED=false', () => {
  it('serves only the addon routes and /health; everything else is a plain 404', async () => {
    world = await buildWorld(worldRoutes(), { UI_ENABLED: 'false', ADMIN_PASSWORD: PASSWORD });
    const w = world;
    expect((await w.app.inject('/health')).statusCode).toBe(200);
    expect((await w.app.inject(`${w.base}/manifest.json`)).statusCode).toBe(200);
    expect((await w.app.inject(`${w.base}/meta/movie/tt15398776.json`)).statusCode).toBe(200);
    for (const [method, url] of [
      ['GET', '/'],
      ['GET', '/index.html'],
      ['GET', '/assets/app.js'],
      ['GET', '/favicon.svg'],
      ['GET', '/settings'],
      ['GET', '/api/session'],
      ['GET', '/api/profiles'],
      ['POST', '/api/resolve'],
      ['GET', '/auth/login'],
      ['POST', '/auth/login'],
      ['GET', '/auth/callback?state=x'],
      ['POST', '/auth/logout'],
      ['GET', '/nothing/here'],
    ] as const) {
      const res = await w.app.inject({ method, url });
      expect([method, url, res.statusCode]).toEqual([method, url, 404]);
      expect(res.json()).toEqual({ error: 'not found' });
    }
    // the addon routes still do their own 404s
    expect((await w.app.inject('/play/unknowntoken')).statusCode).toBe(404);
  });
});

describe('password hashing', () => {
  it('verifies the right password and only that', async () => {
    const stored = parsePasswordHash(hashPassword(PASSWORD))!;
    expect(stored).not.toBeNull();
    expect(await verifyPassword(PASSWORD, stored)).toBe(true);
    expect(await verifyPassword(`${PASSWORD} `, stored)).toBe(false);
    expect(await verifyPassword('', stored)).toBe(false);
    expect(await verifyPassword('x'.repeat(5000), stored)).toBe(false);
  });

  it('salts every hash and rejects malformed ones', () => {
    expect(hashPassword(PASSWORD)).not.toBe(hashPassword(PASSWORD));
    expect(hashPassword(PASSWORD)).toMatch(/^scrypt\$16384\$8\$1\$/);
    for (const bad of [
      '',
      'scrypt$1$2',
      'bcrypt$1$1$1$a$b',
      'scrypt$3$8$1$AAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAA',
    ])
      expect(parsePasswordHash(bad)).toBeNull();
    // 2^30 would ask for gigabytes
    expect(
      parsePasswordHash('scrypt$1073741824$8$1$AAAAAAAAAAAAAAAA$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'),
    ).toBeNull();
  });
});

describe('sessions', () => {
  it('never live longer than 24 h, however active they are', () => {
    let now = 1_000_000_000_000;
    const sessions = createSessions(openDb(':memory:'), SESSION_SECRET, () => now);
    const cookie = sessions.create({ sub: 'u', groups: ['admin'] });
    for (let h = 1; h <= 23; h += 1) {
      now += 3600_000;
      expect(sessions.verify(cookie), `after ${h} h`).toBeTruthy();
    }
    now += 3600_000 + 1000;
    expect(sessions.verify(cookie)).toBeUndefined();
  });

  it('purges idle sessions and those past the 24 h limit although their sliding expiry is still ahead', () => {
    let now = 1_000_000_000_000;
    const db = openDb(':memory:');
    const sessions = createSessions(db, SESSION_SECRET, () => now);
    sessions.create({ sub: 'idle', groups: [] });
    const cookie = sessions.create({ sub: 'u', groups: [] });
    now += 20 * 3600_000;
    expect(sessions.verify(cookie)).toBeTruthy(); // slides the expiry 7 days ahead
    now += 6 * 3600_000; // 26 h after creation
    expect(sessions.verify(cookie)).toBeUndefined();
    expect(sessions.purgeExpired()).toBe(2);
    expect(db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
  });
});
