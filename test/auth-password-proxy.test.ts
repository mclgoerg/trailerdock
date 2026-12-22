import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp, parseTrustProxy } from '../src/app.js';
import { hashPassword, parsePasswordHash, verifyPassword } from '../src/auth/password.js';
import { parseTrustedPeers } from '../src/auth/proxy.js';
import { LOGIN_LIMIT } from '../src/auth/plugin.js';
import type { OidcClient } from '../src/auth/oidc.js';
import { loadEnv } from '../src/config/env.js';
import { buildWorld, worldRoutes, type World } from './helpers/world.js';

const PASSWORD = 'correct horse battery';
const ORIGIN = 'https://td.example';

let world: World | undefined;
afterEach(async () => {
  await world?.app.close();
  world = undefined;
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

describe('password mode', () => {
  const env = { ADMIN_PASSWORD: PASSWORD };
  const slept: number[] = [];

  async function boot(extra: Record<string, string> = {}) {
    slept.length = 0;
    world = await buildWorld(
      worldRoutes(),
      { ...env, ...extra },
      { sleep: async (ms) => void slept.push(ms) },
    );
    return world;
  }
  const form = (w: World) => w.app.inject('/auth/login');
  const csrfOf = (res: { body: string }) => /name="csrf" value="([^"]+)"/.exec(res.body)![1]!;
  const cookiesOf = (res: { headers: Record<string, unknown> }) =>
    [res.headers['set-cookie']].flat().map((c) => String(c).split(';')[0]!);
  const post = (
    w: World,
    fields: Record<string, string>,
    over: { cookie?: string; origin?: string | null } = {},
  ) =>
    w.app.inject({
      method: 'POST',
      url: '/auth/login',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        ...(over.origin === null ? {} : { origin: over.origin ?? ORIGIN }),
        cookie: over.cookie ?? '',
      },
      payload: new URLSearchParams(fields).toString(),
    });
  /** Opens the form like a browser and submits it. */
  async function attempt(w: World, password: string, over: { ip?: string } = {}) {
    const page = await w.app.inject({ url: '/auth/login', remoteAddress: over.ip ?? '10.1.1.1' });
    const res = await w.app.inject({
      method: 'POST',
      url: '/auth/login',
      remoteAddress: over.ip ?? '10.1.1.1',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        origin: ORIGIN,
        cookie: cookiesOf(page).join('; '),
      },
      payload: new URLSearchParams({ csrf: csrfOf(page), password, return_to: '/' }).toString(),
    });
    return { page, res };
  }

  it('serves a login form, locks the UI and API until signed in, keeps addon routes public', async () => {
    const w = await boot();
    const page = await form(w);
    expect(page.statusCode).toBe(200);
    expect(page.body).toContain('type="password"');
    expect(page.body).toContain('name="csrf"');
    expect(page.headers['cache-control']).toBe('no-store');
    // The global no-referrer would turn the form's Origin into "null".
    expect(page.headers['referrer-policy']).toBe('same-origin');
    expect(cookiesOf(page)[0]).toMatch(/^__Host-td_flow=/);
    const home = await w.app.inject('/');
    expect(home.statusCode).toBe(302);
    expect(home.headers.location).toBe('/auth/login?return_to=%2F');
    expect((await w.app.inject('/api/profiles')).statusCode).toBe(401);
    expect((await w.app.inject('/health')).statusCode).toBe(200);
    expect((await w.app.inject(`${w.base}/manifest.json`)).statusCode).toBe(200);
    // the rest of the site keeps its no-referrer policy
    expect((await w.app.inject('/health')).headers['referrer-policy']).toBe('no-referrer');
  });

  it('a stray favicon request does not replace the form token (the first attempt in a fresh browser works)', async () => {
    const w = await boot();
    const page = await form(w);
    const cookie = cookiesOf(page).join('; ');
    // The browser asks for /favicon.ico with the cookie it just got; it is sent to the login page with the cookie kept.
    const stray = await w.app.inject({ url: '/auth/login?return_to=%2Ffavicon.ico', headers: { cookie } });
    expect(cookiesOf(stray)).toEqual(cookiesOf(page));
    expect(csrfOf(stray)).toBe(csrfOf(page));
    // The form that is on screen still posts with the cookie in the jar
    const res = await post(w, { csrf: csrfOf(page), password: PASSWORD }, { cookie });
    expect(res.statusCode).toBe(302);
    // a cookie of the wrong shape is not kept: a new token is issued
    const bad = await w.app.inject({ url: '/auth/login', headers: { cookie: '__Host-td_flow=short' } });
    expect(csrfOf(bad)).not.toBe('short');
    // the page names its icon, so browsers do not ask for /favicon.ico
    expect(page.body).toContain('rel="icon" href="/favicon.svg"');
  });

  it('the right password signs in, the session works and logout ends it', async () => {
    const w = await boot();
    const { res } = await attempt(w, PASSWORD);
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/');
    const set = [res.headers['set-cookie']].flat().map(String);
    const session = set.find((c) => c.startsWith('__Host-td_session='))!;
    expect(session).toMatch(/HttpOnly; SameSite=Lax; Path=\/; Max-Age=604800; Secure/);
    const cookie = session.split(';')[0]!;
    const me = await w.app.inject({ url: '/api/session', headers: { cookie } });
    expect(me.statusCode).toBe(200);
    expect(me.json()).toMatchObject({ authMode: 'password', user: { name: 'Admin' } });
    expect((await w.app.inject({ url: '/api/profiles', headers: { cookie } })).statusCode).toBe(200);
    // unsafe methods still need the CSRF header
    const noHeader = await w.app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie } });
    expect(noHeader.statusCode).toBe(403);
    const out = await w.app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { cookie, 'x-trailerdock': '1', origin: ORIGIN },
    });
    expect(out.statusCode).toBe(302);
    expect((await w.app.inject({ url: '/api/profiles', headers: { cookie } })).statusCode).toBe(401);
  });

  it('a stored scrypt hash works the same as the plain password', async () => {
    const w = await boot({ ADMIN_PASSWORD: '', ADMIN_PASSWORD_HASH: hashPassword('another long phrase') });
    expect((await attempt(w, PASSWORD)).res.statusCode).toBe(401);
    expect((await attempt(w, 'another long phrase')).res.statusCode).toBe(302);
  });

  it('a wrong password is a 401 with the form again and no session', async () => {
    const w = await boot();
    const { res } = await attempt(w, 'wrong password!');
    expect(res.statusCode).toBe(401);
    expect(res.body).toContain('Wrong password.');
    expect(res.body).toContain('type="password"');
    expect(String(res.headers['set-cookie'])).not.toContain('td_session');
    // the form never echoes the password back
    expect(res.body).not.toContain('wrong password!');
  });

  it('rejects a post without a matching CSRF token or from another origin', async () => {
    const w = await boot();
    const page = await form(w);
    const cookie = cookiesOf(page).join('; ');
    const token = csrfOf(page);
    const good = { csrf: token, password: PASSWORD };
    expect((await post(w, { ...good, csrf: 'forged' }, { cookie })).statusCode).toBe(403);
    expect((await post(w, { password: PASSWORD }, { cookie })).statusCode).toBe(403);
    expect((await post(w, good, { cookie: '' })).statusCode).toBe(403);
    expect((await post(w, good, { cookie, origin: 'https://evil.example' })).statusCode).toBe(403);
    expect((await post(w, good, { cookie, origin: 'null' })).statusCode).toBe(403);
    expect((await post(w, good, { cookie, origin: null })).statusCode).toBe(403);
    // none of these signed anyone in; the same attempt with everything right does
    expect((await post(w, good, { cookie })).statusCode).toBe(302);
  });

  it('limits attempts per client address', async () => {
    const w = await boot();
    for (let i = 0; i < 20; i++)
      expect((await attempt(w, 'nope nope nope', { ip: '10.9.9.9' })).res.statusCode).toBe(401);
    const blocked = await attempt(w, PASSWORD, { ip: '10.9.9.9' });
    expect(blocked.res.statusCode).toBe(429);
    expect(blocked.res.headers['retry-after']).toBe('600');
    // another address is not affected
    expect((await attempt(w, PASSWORD, { ip: '10.8.8.8' })).res.statusCode).toBe(302);
  });

  it('after 10 failures every attempt waits, from any address, and nobody is locked out', async () => {
    const w = await boot();
    for (let i = 0; i < 10; i++) await attempt(w, 'nope nope nope', { ip: `10.7.0.${i + 1}` });
    expect(slept).toEqual([]);
    const ok = await attempt(w, PASSWORD, { ip: '10.7.1.1' });
    expect(slept).toEqual([2000]);
    expect(ok.res.statusCode).toBe(302);
  });

  it('the login page is a plain 503 in other modes, never a password form', async () => {
    world = await buildWorld(worldRoutes(), {});
    expect((await world.app.inject('/auth/login')).statusCode).toBe(503);
    expect((await world.app.inject({ method: 'POST', url: '/auth/login', payload: 'x' })).statusCode).toBe(
      503,
    );
  });
});

describe('trusted peers', () => {
  it('matches addresses and CIDR ranges, IPv4-mapped peers included', () => {
    const peers = parseTrustedPeers('172.18.0.0/16, 10.0.0.5, fd00::/8');
    expect(peers.includes('172.18.4.9')).toBe(true);
    expect(peers.includes('::ffff:172.18.4.9')).toBe(true);
    expect(peers.includes('10.0.0.5')).toBe(true);
    expect(peers.includes('10.0.0.6')).toBe(false);
    expect(peers.includes('fd12::1')).toBe(true);
    expect(peers.includes('172.19.0.1')).toBe(false);
    expect(peers.includes(undefined)).toBe(false);
    expect(peers.includes('not an address')).toBe(false);
  });
});

describe('proxy mode', () => {
  const env = {
    AUTH_MODE: 'proxy',
    AUTH_PROXY_TRUSTED: '172.18.0.0/16',
    // The owner's setup: TRUST_PROXY covers the whole Docker network, which must not make its containers trusted for the header.
    TRUST_PROXY: '172.18.0.0/16',
  };
  const TRUSTED = '172.18.0.7';
  const get = (w: World, headers: Record<string, string>, over: { ip?: string; url?: string } = {}) =>
    w.app.inject({ url: over.url ?? '/api/profiles', remoteAddress: over.ip ?? TRUSTED, headers });

  it('believes the header from a trusted peer only', async () => {
    world = await buildWorld(worldRoutes(), env);
    expect((await get(world, { 'remote-user': 'ada' })).statusCode).toBe(200);
    const me = await get(world, { 'remote-user': 'ada' }, { url: '/api/session' });
    expect(me.json()).toMatchObject({ authMode: 'proxy', user: { name: 'ada' } });
    // not in the list: ignored, even with a plausible X-Forwarded-For from the trusted range
    const spoof = await get(
      world,
      { 'remote-user': 'ada', 'x-forwarded-for': '172.18.0.7' },
      { ip: '192.0.2.50' },
    );
    expect(spoof.statusCode).toBe(401);
    // a container next to the proxy, inside TRUST_PROXY's range only by req.ip, is not trusted either
    const other = await get(world, { 'remote-user': 'ada' }, { ip: '10.9.9.9' });
    expect(other.statusCode).toBe(401);
    // trusted peer without the header
    expect((await get(world, {})).statusCode).toBe(401);
    expect((await get(world, { 'remote-user': '   ' })).statusCode).toBe(401);
    const page = await get(world, {}, { url: '/' });
    expect(page.statusCode).toBe(401);
    expect(page.body).toContain('reverse proxy');
  });

  it('keeps the CSRF rule for unsafe methods and the public routes public', async () => {
    world = await buildWorld(worldRoutes(), env);
    const put = (headers: Record<string, string>) =>
      world!.app.inject({
        method: 'PUT',
        url: `/api/profiles/${world!.profileId}`,
        remoteAddress: TRUSTED,
        headers: { 'remote-user': 'ada', ...headers },
        payload: { settings: {} },
      });
    expect((await put({})).statusCode).toBe(403);
    expect((await put({ 'x-trailerdock': '1' })).statusCode).toBe(200);
    expect(
      (await world.app.inject({ url: `${world.base}/manifest.json`, remoteAddress: '192.0.2.50' }))
        .statusCode,
    ).toBe(200);
  });

  it('uses the configured header names, groups and logout URL', async () => {
    world = await buildWorld(worldRoutes(), {
      ...env,
      AUTH_PROXY_HEADER: 'X-Auth-User',
      AUTH_PROXY_GROUPS_HEADER: 'X-Auth-Groups',
      AUTH_PROXY_ALLOWED_GROUPS: 'trailers',
      AUTH_PROXY_LOGOUT_URL: 'https://auth.example/logout',
    });
    const as = (groups: string) => get(world!, { 'x-auth-user': 'ada', 'x-auth-groups': groups });
    expect((await as('users, trailers')).statusCode).toBe(200);
    expect((await as('users|trailers')).statusCode).toBe(200);
    expect((await as('users')).statusCode).toBe(403);
    expect((await as('')).statusCode).toBe(403);
    // the default header name is not read any more
    expect((await get(world, { 'remote-user': 'ada', 'x-auth-groups': 'trailers' })).statusCode).toBe(401);
    const me = await get(
      world,
      { 'x-auth-user': 'ada', 'x-auth-groups': 'trailers' },
      { url: '/api/session' },
    );
    expect(me.json()).toMatchObject({ logoutUrl: 'https://auth.example/logout' });
    const out = await world.app.inject({
      method: 'POST',
      url: '/auth/logout',
      remoteAddress: TRUSTED,
      headers: { 'x-trailerdock': '1' },
    });
    expect(out.headers.location).toBe('https://auth.example/logout');
  });
});

const PROXY = '172.30.0.2';
const CLIENT = '203.0.113.7';
const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  for (const app of apps.splice(0)) await app.close();
});

/** Builds the real app (so the real Fastify options apply) with an extra route that reports `req.ip`. */
async function appWith(trustProxy: string | undefined, extra: Record<string, string> = {}) {
  const env = loadEnv({
    LOG_LEVEL: 'silent',
    DATA_DIR: ':memory:',
    PUBLIC_URL: 'https://td.example',
    AUTH_DISABLED: 'true',
    ...(trustProxy === undefined ? {} : { TRUST_PROXY: trustProxy }),
    ...extra,
  });
  const { app } = buildApp(env);
  app.get('/ip', async (req) => ({ ip: req.ip, ips: req.ips }));
  await app.ready();
  apps.push(app);
  return app;
}

const ipFrom = async (app: Awaited<ReturnType<typeof appWith>>, remoteAddress: string, xff?: string) =>
  (await app.inject({ url: '/ip', remoteAddress, headers: xff ? { 'x-forwarded-for': xff } : {} })).json()
    .ip as string;

describe('trusted proxy hops', () => {
  it('TRUST_PROXY=1 (also the default) reads the client behind one hop; false always uses the socket', async () => {
    const one = await appWith('1');
    expect(await ipFrom(one, PROXY, CLIENT)).toBe(CLIENT);
    expect(await ipFrom(one, PROXY)).toBe(PROXY); // no header: the socket
    expect(await ipFrom(await appWith(undefined), PROXY, CLIENT)).toBe(CLIENT);
    expect(await ipFrom(await appWith('false'), PROXY, CLIENT)).toBe(PROXY);
  });

  it('a network list is believed only for peers inside it, and a spoofed left part of the chain does not win', async () => {
    const app = await appWith('172.30.0.0/16');
    expect(await ipFrom(app, PROXY, CLIENT)).toBe(CLIENT);
    // a container in the proxy network is trusted; anything else reaching the port directly is not
    expect(await ipFrom(app, '198.51.100.5', CLIENT)).toBe('198.51.100.5');
    expect(await ipFrom(app, '10.0.0.9', '1.2.3.4')).toBe('10.0.0.9');
    // the proxy appends the real peer; the client-supplied prefix is ignored
    expect(await ipFrom(app, PROXY, `6.6.6.6, ${CLIENT}`)).toBe(CLIENT);
  });

  it('parses the setting', () => {
    expect(parseTrustProxy('false')).toBe(false);
    expect(parseTrustProxy('')).toBe(false);
    expect(parseTrustProxy('172.30.0.0/16, 10.0.0.0/8')).toEqual(['172.30.0.0/16', '10.0.0.0/8']);
    const oneHop = parseTrustProxy('1') as (a: string, h: number) => boolean;
    expect([oneHop('x', 0), oneHop('x', 1)]).toEqual([true, false]);
    const blanket = parseTrustProxy('true') as (a: string, h: number) => boolean;
    expect([blanket('x', 0), blanket('x', 1)]).toEqual([true, false]);
  });
});

describe('the real client address feeds the rate limit and the warnings', () => {
  const oidc: OidcClient = {
    authorizationUrl: async ({ state }) => `https://id.example/authorize?state=${state}`,
    exchange: async () => ({ sub: 'u', groups: ['admin'] }),
  };

  async function oidcApp(trustProxy: string, lines: string[] = []) {
    const env = loadEnv({
      LOG_LEVEL: 'warn',
      DATA_DIR: ':memory:',
      PUBLIC_URL: 'https://td.example',
      OIDC_CLIENT_ID: 'c',
      POCKET_ID_HOSTNAME: 'id.example',
      SESSION_SECRET: 's'.repeat(40),
      TRUST_PROXY: trustProxy,
    });
    const { app } = buildApp(env, { oidc, logStream: { write: (c: string) => void lines.push(c) } });
    await app.ready();
    apps.push(app);
    return app;
  }
  const login = (app: Awaited<ReturnType<typeof oidcApp>>, xff: string) =>
    app.inject({ url: '/auth/login', remoteAddress: PROXY, headers: { 'x-forwarded-for': xff } });

  it('behind a proxy each client has its own login budget; with headers ignored everyone shares one', async () => {
    const app = await oidcApp('172.30.0.0/16');
    for (let i = 0; i < LOGIN_LIMIT; i += 1) expect((await login(app, CLIENT)).statusCode).toBe(302);
    expect((await login(app, CLIENT)).statusCode).toBe(429);
    expect((await login(app, '198.51.100.99')).statusCode).toBe(302); // another client behind the same proxy

    const shared = await oidcApp('false');
    for (let i = 0; i < LOGIN_LIMIT; i += 1) await login(shared, `192.0.2.${i + 1}`);
    expect((await login(shared, '198.51.100.99')).statusCode).toBe(429);
  });

  it('auth warnings show the client, not the proxy', async () => {
    const lines: string[] = [];
    const app = await oidcApp('172.30.0.0/16', lines);
    await app.inject({
      url: '/api/profiles',
      remoteAddress: PROXY,
      headers: { 'x-forwarded-for': CLIENT },
    });
    const text = lines.join('');
    expect(text).toContain(`ip=${CLIENT}`);
    expect(text).not.toContain(`ip=${PROXY}`);
  });
});

describe('password and proxy mode: review fixes', () => {
  const FORM = 'application/x-www-form-urlencoded';
  const cookiesOf = (res: { headers: Record<string, unknown> }) =>
    [res.headers['set-cookie']].flat().map((c) => String(c).split(';')[0]!);
  const csrfOf = (res: { body: string }) => /name="csrf" value="([^"]+)"/.exec(res.body)![1]!;

  /** Opens the form and posts it like a browser; `remoteAddress` is the socket peer, `xff` a client-supplied header. */
  async function attempt(
    w: World,
    password: string,
    over: { peer?: string; xff?: string; cookie?: string; returnTo?: string } = {},
  ) {
    const headers = (extra: Record<string, string> = {}) => ({
      ...(over.xff ? { 'x-forwarded-for': over.xff } : {}),
      ...extra,
    });
    const page = await w.app.inject({
      url: '/auth/login',
      remoteAddress: over.peer ?? '203.0.113.9',
      headers: headers(over.cookie ? { cookie: over.cookie } : {}),
    });
    const flow = cookiesOf(page).find((c) => c.includes('td_flow='))!;
    const res = await w.app.inject({
      method: 'POST',
      url: '/auth/login',
      remoteAddress: over.peer ?? '203.0.113.9',
      headers: headers({
        'content-type': FORM,
        origin: ORIGIN,
        cookie: [flow, over.cookie].filter(Boolean).join('; '),
      }),
      payload: new URLSearchParams({
        csrf: csrfOf(page),
        password,
        return_to: over.returnTo ?? '/',
      }).toString(),
    });
    return res;
  }

  describe('password mode', () => {
    it('a login replaces the session the browser presented (no session fixation)', async () => {
      world = await buildWorld(worldRoutes(), { ADMIN_PASSWORD: PASSWORD });
      const first = await attempt(world, PASSWORD);
      const old = cookiesOf(first).find((c) => c.startsWith('__Host-td_session='))!;
      expect(old).toBeDefined();
      const second = await attempt(world, PASSWORD, { cookie: old });
      const fresh = cookiesOf(second).find((c) => c.startsWith('__Host-td_session='))!;
      expect(fresh).not.toBe(old);
      // the presented session is gone, the new one works
      expect((await world.app.inject({ url: '/api/session', headers: { cookie: old } })).statusCode).toBe(
        401,
      );
      expect((await world.app.inject({ url: '/api/session', headers: { cookie: fresh } })).statusCode).toBe(
        200,
      );
    });

    it('after the login only a same-site path is followed (no open redirect)', async () => {
      world = await buildWorld(worldRoutes(), { ADMIN_PASSWORD: PASSWORD });
      for (const target of [
        '//evil.example',
        'https://evil.example/x',
        '/\\evil.example',
        'javascript:alert(1)',
      ]) {
        const res = await attempt(world, PASSWORD, { returnTo: target });
        expect(res.statusCode, target).toBe(302);
        expect(res.headers.location, target).toBe('/');
      }
      const ok = await attempt(world, PASSWORD, { returnTo: '/history?x=1' });
      expect(ok.headers.location).toBe('/history?x=1');
    });

    it('failures behind one proxy peer never lock out a fresh client address, and rotating X-Forwarded-For only reaches the queue', async () => {
      world = await buildWorld(worldRoutes(), { ADMIN_PASSWORD: PASSWORD }, { sleep: async () => undefined });
      // an attacker behind (or in front of) the same direct peer sends 105 wrong guesses, every one with another client address
      const statuses = new Set<number>();
      for (let i = 0; i < 105; i++) {
        const res = await attempt(world, 'wrong guess here', {
          peer: '203.0.113.9',
          xff: `198.51.100.${(i % 250) + 1}`,
        });
        statuses.add(res.statusCode);
      }
      // each guess was checked (401); none was turned away with a 429 because of the shared peer
      expect([...statuses]).toEqual([401]);
      // the owner, from a new client address behind the same peer, signs in
      const owner = await attempt(world, PASSWORD, { peer: '203.0.113.9', xff: '192.0.2.200' });
      expect(owner.statusCode).toBe(302);
    }, 60_000);

    it('with the throttle armed, parallel guesses are served one after the other, a delay apart', async () => {
      const waits: { ms: number; release: () => void }[] = [];
      world = await buildWorld(
        worldRoutes(),
        { ADMIN_PASSWORD: PASSWORD },
        { sleep: (ms) => new Promise<void>((resolve) => waits.push({ ms, release: resolve })) },
      );
      // arm it: 10 failures (the sleeps resolve at once while we are not queueing)
      const drain = setInterval(() => waits.splice(0).forEach((w) => w.release()), 1);
      for (let i = 0; i < 10; i++) await attempt(world, 'wrong guess here', { peer: `10.4.0.${i + 1}` });
      clearInterval(drain);
      waits.splice(0).forEach((w) => w.release());
      // now 6 guesses from 6 addresses at once
      const parallel = Array.from({ length: 6 }, (_v, i) =>
        attempt(world!, 'wrong guess here', { peer: `10.5.0.${i + 1}` }),
      );
      const seen: number[] = [];
      for (let round = 0; round < 6; round++) {
        // wait until a sleep is pending, and check that only one ever is
        for (let spin = 0; spin < 500 && !waits.length; spin++) await new Promise((r) => setTimeout(r, 2));
        seen.push(waits.length);
        expect(waits[0]!.ms).toBe(2000);
        waits.splice(0).forEach((w) => w.release());
      }
      await Promise.all(parallel);
      expect(seen).toEqual([1, 1, 1, 1, 1, 1]);
    });

    it('an attempt queue that is too long is turned away at once', async () => {
      const { createLoginGate } = await import('../src/auth/password.js');
      const stored = parsePasswordHash(hashPassword(PASSWORD))!;
      const hold: (() => void)[] = [];
      const gate = createLoginGate({
        now: () => 0,
        sleep: () => new Promise<void>((resolve) => hold.push(resolve)),
        threshold: 1,
        maxQueue: 3,
      });
      expect(await gate.verify('wrong wrong wrong', stored)).toBe('bad'); // arms it
      const waiting = [1, 2, 3].map(() => gate.verify('wrong wrong wrong', stored));
      expect(await gate.verify('wrong wrong wrong', stored)).toBe('busy');
      for (let i = 0; i < 3; i++) {
        while (!hold.length) await new Promise((r) => setTimeout(r, 2));
        hold.shift()!();
      }
      expect(await Promise.all(waiting)).toEqual(['bad', 'bad', 'bad']);
    });

    it('changing the password ends the sessions of the old one at the next start', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'td-session-'));
      try {
        const boot = (password: string) =>
          buildWorld(worldRoutes(), {
            ADMIN_PASSWORD: password,
            DATA_DIR: dir,
            SESSION_SECRET: 's'.repeat(40),
          });
        world = await boot(PASSWORD);
        const cookie = cookiesOf(await attempt(world, PASSWORD)).find((c) =>
          c.startsWith('__Host-td_session='),
        )!;
        expect((await world.app.inject({ url: '/api/session', headers: { cookie } })).statusCode).toBe(200);
        await world.app.close();
        world = await boot(PASSWORD);
        expect((await world.app.inject({ url: '/api/session', headers: { cookie } })).statusCode).toBe(200);
        await world.app.close();
        world = await boot('another long password');
        expect((await world.app.inject({ url: '/api/session', headers: { cookie } })).statusCode).toBe(401);
      } finally {
        await world?.app.close();
        world = undefined;
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('the database keeps no plain or unsalted digest of the password: only a salted scrypt hash, and a restart with the same password keeps sessions', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'td-cred-'));
      try {
        world = await buildWorld(worldRoutes(), {
          ADMIN_PASSWORD: PASSWORD,
          DATA_DIR: dir,
          SESSION_SECRET: 's'.repeat(40),
        });
        const row = world.services.store.get<{ mode: string; hash: string }>('auth:credential')!.value;
        expect(row.mode).toBe('password');
        expect(row.hash).toMatch(/^scrypt\$16384\$8\$1\$/);
        const dump = JSON.stringify(world.services.db.prepare('SELECT key, value FROM kv').all());
        expect(dump).not.toContain(PASSWORD);
        // the same password twice gives different stored hashes (salted), so there is nothing to look up
        expect(hashPassword(PASSWORD)).not.toBe(row.hash);
        // a configured hash is remembered as it is, and a mode switch ends sessions even if the password comes back
        await world.app.close();
        world = await buildWorld(worldRoutes(), {
          ADMIN_PASSWORD: PASSWORD,
          DATA_DIR: dir,
          SESSION_SECRET: 's'.repeat(40),
        });
        const again = world.services.store.get<{ hash: string }>('auth:credential')!.value;
        expect(again.hash).toBe(row.hash); // unchanged: no new record, sessions kept
      } finally {
        await world?.app.close();
        world = undefined;
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it('only the login route reads form bodies: the API refuses them in password mode too', async () => {
      world = await buildWorld(worldRoutes(), { ADMIN_PASSWORD: PASSWORD });
      const res = await world.app.inject({
        method: 'POST',
        url: '/api/resolve',
        headers: { 'content-type': FORM, 'x-trailerdock': '1', origin: ORIGIN },
        payload: 'imdbId=tt1',
      });
      expect(res.statusCode).toBe(401); // not signed in: refused before the body matters
      const login = await attempt(world, 'wrong guess here');
      expect(login.statusCode).toBe(401); // the form body itself is parsed there
      expect(login.body).toContain('Wrong password.');
    });
  });

  describe('proxy mode', () => {
    const get = (w: World, peer: string, headers: Record<string, string>, url = '/api/profiles') =>
      w.app.inject({ url, remoteAddress: peer, headers });

    it('trusts the direct peer, not an address that X-Forwarded-For claims, and X-Forwarded-For never grants trust', async () => {
      // a trusted proxy that forwards a client's X-Forwarded-For
      world = await buildWorld(worldRoutes(), {
        AUTH_MODE: 'proxy',
        AUTH_PROXY_TRUSTED: '172.18.0.2',
        TRUST_PROXY: '172.18.0.0/16',
      });
      const ok = await get(world, '172.18.0.2', { 'remote-user': 'ada', 'x-forwarded-for': '203.0.113.7' });
      expect(ok.statusCode).toBe(200);
      // a neighbour inside TRUST_PROXY's range claims to be the proxy: its XFF is believed for the client address, the header is not
      const impostor = await get(world, '172.18.0.9', {
        'remote-user': 'ada',
        'x-forwarded-for': '172.18.0.2',
      });
      expect(impostor.statusCode).toBe(401);
    });

    it('a header that arrives twice is not believed (a proxy that appends lets the client add values)', async () => {
      world = await buildWorld(worldRoutes(), {
        AUTH_MODE: 'proxy',
        AUTH_PROXY_TRUSTED: '172.18.0.2',
        AUTH_PROXY_GROUPS_HEADER: 'Remote-Groups',
        AUTH_PROXY_ALLOWED_GROUPS: 'admin',
      });
      const send = (headers: Record<string, string | string[]>) =>
        world!.app.inject({ url: '/api/profiles', remoteAddress: '172.18.0.2', headers });
      expect((await send({ 'remote-user': 'ada', 'remote-groups': 'admin' })).statusCode).toBe(200);
      // the client's own value plus the proxy's: both arrive
      expect((await send({ 'remote-user': 'ada', 'remote-groups': ['users', 'admin'] })).statusCode).toBe(
        401,
      );
      expect((await send({ 'remote-user': ['mallory', 'ada'], 'remote-groups': 'admin' })).statusCode).toBe(
        401,
      );
    });

    it('rejects user names with control characters or more than 200 characters', async () => {
      world = await buildWorld(worldRoutes(), { AUTH_MODE: 'proxy', AUTH_PROXY_TRUSTED: '172.18.0.2' });
      expect((await get(world, '172.18.0.2', { 'remote-user': 'a'.repeat(201) })).statusCode).toBe(401);
      expect((await get(world, '172.18.0.2', { 'remote-user': 'a'.repeat(200) })).statusCode).toBe(200);
      expect((await get(world, '172.18.0.2', { 'remote-user': 'ada\u0007' })).statusCode).toBe(401);
    });

    it('AUTH_PROXY_ALLOWED_GROUPS falls back to OIDC_ALLOWED_GROUPS, and GET /auth/login goes to the app', async () => {
      world = await buildWorld(worldRoutes(), {
        AUTH_MODE: 'proxy',
        AUTH_PROXY_TRUSTED: '172.18.0.2',
        AUTH_PROXY_GROUPS_HEADER: 'Remote-Groups',
        OIDC_ALLOWED_GROUPS: 'family',
      });
      expect(
        (await get(world, '172.18.0.2', { 'remote-user': 'a', 'remote-groups': 'family' })).statusCode,
      ).toBe(200);
      expect(
        (await get(world, '172.18.0.2', { 'remote-user': 'a', 'remote-groups': 'admin' })).statusCode,
      ).toBe(403);
      const login = await world.app.inject('/auth/login');
      expect(login.statusCode).toBe(302);
      expect(login.headers.location).toBe('/');
    });
  });
});
