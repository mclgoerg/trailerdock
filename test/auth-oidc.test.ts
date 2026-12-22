import { allowInsecureRequests } from 'openid-client';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { createOpenIdClient, type OidcClient, type OidcIdentity } from '../src/auth/oidc.js';
import { LOGIN_LIMIT, MAX_OPEN_FLOWS, oauthErrorInfo, safeReturnTo } from '../src/auth/plugin.js';
import { createSessions } from '../src/auth/sessions.js';
import {
  cookiesOf,
  fakeOidc,
  firstCookieOf,
  flowCookieOf,
  OIDC_ENV,
  SESSION_SECRET,
  stateOf,
} from './helpers/auth.js';
import { TestIdp } from './helpers/idp.js';
import { buildWorld, worldRoutes, type World } from './helpers/world.js';

let world: World | undefined;
afterEach(async () => {
  await world?.app.close();
  world = undefined;
});

const FLOW_ENV = { ...OIDC_ENV, OIDC_ALLOWED_GROUPS: 'admin, trailers' };

async function login(w: World) {
  const start = await w.app.inject('/auth/login');
  expect(start.statusCode).toBe(302);
  const cb = await w.app.inject({
    url: `/auth/callback?code=abc&state=${stateOf(start.headers.location as string)}`,
    headers: { cookie: flowCookieOf(start) },
  });
  return { start, cb, cookie: cb.statusCode === 302 ? firstCookieOf(cb) : '' };
}

describe('sign-in is closed unless configured', () => {
  it('UI routes answer 503 with the "Sign-in not configured" page, /api answers 503 JSON, public routes work', async () => {
    world = await buildWorld();
    const ui = await world.app.inject('/');
    expect(ui.statusCode).toBe(503);
    expect(ui.body).toContain('Sign-in not configured');
    expect(ui.body).toContain('UI_ENABLED=false');
    const api = await world.app.inject('/api/profiles');
    expect(api.statusCode).toBe(503);
    expect(api.json()).toEqual({ error: 'auth_not_configured' });
    expect((await world.app.inject('/health')).statusCode).toBe(200);
    expect((await world.app.inject(`${world.base}/manifest.json`)).statusCode).toBe(200);
    expect((await world.app.inject('/auth/login')).statusCode).toBe(503);
    expect((await world.app.inject('/auth/callback?state=x')).statusCode).toBe(503);
    await world.app.close();

    // a session secret that is too short also fails closed
    world = await buildWorld(worldRoutes(), { ...FLOW_ENV, SESSION_SECRET: 'too-short' });
    expect((await world.app.inject('/api/profiles')).statusCode).toBe(503);
  });

  it('AUTH_DISABLED opens the UI and API, but is refused in production', async () => {
    world = await buildWorld(worldRoutes(), { AUTH_DISABLED: 'true' });
    expect((await world.app.inject('/api/profiles')).statusCode).toBe(200);
    expect((await world.app.inject('/api/session')).json()).toMatchObject({ authDisabled: true });
    await expect(
      buildWorld(worldRoutes(), {
        AUTH_DISABLED: 'true',
        NODE_ENV: 'production',
        UPSTREAM_RATE_LIMITS: 'true',
      }),
    ).rejects.toThrow(/never be set in production/);
  });
});

describe('OIDC login flow', () => {
  async function configured(
    identity: () => OidcIdentity | Error = () => ({
      sub: 'u1',
      name: 'Ada',
      email: 'ada@example.com',
      groups: ['admin'],
    }),
  ) {
    const fake = fakeOidc(identity);
    world = await buildWorld(worldRoutes(), FLOW_ENV, { oidc: fake.client });
    return { w: world, ...fake };
  }

  it('unauthenticated: UI redirects to /auth/login, /api answers 401, public routes work', async () => {
    const { w } = await configured();
    const ui = await w.app.inject('/');
    expect(ui.statusCode).toBe(302);
    expect(ui.headers.location).toBe('/auth/login?return_to=%2F');
    const deep = await w.app.inject('/history/abcd1234');
    expect(deep.headers.location).toBe('/auth/login?return_to=%2Fhistory%2Fabcd1234');
    expect((await w.app.inject('/api/profiles')).statusCode).toBe(401);
    expect(
      (await w.app.inject({ method: 'PUT', url: '/api/profiles/x', headers: { 'x-trailerdock': '1' } }))
        .statusCode,
    ).toBe(401);
    expect((await w.app.inject(`${w.base}/manifest.json`)).statusCode).toBe(200);
    expect((await w.app.inject('/health')).statusCode).toBe(200);
  });

  it('login redirects to the provider with state, nonce and the callback URL; the PKCE verifier never leaves the server', async () => {
    const { w, calls } = await configured();
    const res = await w.app.inject('/auth/login');
    expect(res.statusCode).toBe(302);
    const url = new URL(res.headers.location as string);
    expect(url.origin + url.pathname).toBe('https://id.example/authorize');
    expect(url.searchParams.get('redirect_uri')).toBe('https://td.example/auth/callback');
    expect(url.searchParams.get('state')).toBeTruthy();
    expect(url.searchParams.get('nonce')).toBeTruthy();
    expect(res.headers.location).not.toContain('verifier');
    expect(calls.urls).toHaveLength(1);
    expect(String(res.headers['set-cookie'] ?? '')).not.toContain('td_session');
  });

  it('callback with a bad, missing or replayed state → 400 and no session', async () => {
    const { w, calls } = await configured();
    for (const url of ['/auth/callback?code=x&state=nope', '/auth/callback?code=x', '/auth/callback']) {
      const res = await w.app.inject(url);
      expect(res.statusCode).toBe(400);
      expect(String(res.headers['set-cookie'] ?? '')).not.toContain('td_session');
    }
    const start = await w.app.inject('/auth/login');
    const state = stateOf(start.headers.location as string);
    const headers = { cookie: flowCookieOf(start) };
    expect((await w.app.inject({ url: `/auth/callback?code=x&state=${state}`, headers })).statusCode).toBe(
      302,
    );
    const replay = await w.app.inject({ url: `/auth/callback?code=x&state=${state}`, headers });
    expect(replay.statusCode).toBe(400);
    expect(calls.exchanged).toHaveLength(1);
  });

  it('an expired flow is rejected', async () => {
    const { w } = await configured();
    const start = await w.app.inject('/auth/login');
    w.services.db.prepare('UPDATE oidc_flows SET created_at = created_at - 3600000').run();
    expect(
      (await w.app.inject(`/auth/callback?code=x&state=${stateOf(start.headers.location as string)}`))
        .statusCode,
    ).toBe(400);
  });

  it('a failed code exchange (bad nonce/PKCE/signature) or a provider error → 400 and no session', async () => {
    const { w } = await configured(() => new Error('nonce mismatch'));
    const { cb } = await login(w);
    expect(cb.statusCode).toBe(400);
    expect(String(cb.headers['set-cookie'] ?? '')).not.toContain('td_session');
    expect(cb.body).not.toContain('nonce mismatch');

    const start = await w.app.inject('/auth/login');
    const refused = await w.app.inject(
      `/auth/callback?error=access_denied&state=${stateOf(start.headers.location as string)}`,
    );
    expect(refused.statusCode).toBe(400);
  });

  it('member of an allowed group → session cookie (HttpOnly, Secure, SameSite=Lax, 7 days) and access', async () => {
    const { w, calls } = await configured();
    const { start, cb, cookie } = await login(w);
    expect(cb.statusCode).toBe(302);
    expect(cb.headers.location).toBe('/');
    const header = String(cb.headers['set-cookie']);
    expect(header).toMatch(/^__Host-td_session=[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+;/);
    expect(header).toContain('HttpOnly');
    expect(header).toContain('Secure');
    expect(header).toContain('SameSite=Lax');
    expect(header).toContain('Path=/');
    expect(header).toContain(`Max-Age=${7 * 86400}`);
    const profiles = await w.app.inject({ url: '/api/profiles', headers: { cookie } });
    expect(profiles.statusCode).toBe(200);
    const session = (await w.app.inject({ url: '/api/session', headers: { cookie } })).json();
    expect(session.user).toEqual({ name: 'Ada', email: 'ada@example.com' });
    // The cookie holds a random id; only its hash is stored.
    const id = cookie.split('=')[1]!.split('.')[0]!;
    const rows = JSON.stringify(w.services.db.prepare('SELECT * FROM sessions').all());
    expect(rows).not.toContain(id);
    // The exchange got the nonce and the PKCE verifier stored for that flow.
    const url = new URL(start.headers.location as string);
    expect(calls.exchanged[0]!.nonce).toBe(url.searchParams.get('nonce'));
    expect(calls.exchanged[0]!.verifier.length).toBeGreaterThanOrEqual(43);
  });

  it('a user without an allowed group gets 403 with a friendly page and no session', async () => {
    const { w } = await configured(() => ({ sub: 'u2', name: 'Bob', groups: ['users'] }));
    const { cb } = await login(w);
    expect(cb.statusCode).toBe(403);
    expect(cb.body).toContain('Access denied');
    expect(cb.body).toContain('Bob');
    expect(String(cb.headers['set-cookie'] ?? '')).not.toContain('td_session');
    expect(w.services.db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
  });

  it('return_to is kept for same-site paths only', () => {
    const cases: [unknown, string][] = [
      ['/%09/evil.example', '/%09/evil.example'], // percent-encoded text is inert: it stays a path
      ['/\tevil', '/'],
      ['/\t/evil.example', '/'],
      ['/\f/evil.example', '/'],
      ['/\n/evil.example', '/'],
      ['/\r\nSet-Cookie: x=1', '/'],
      ['/a\u2028b', '/'],
      ['/a\u2029b', '/'],
      ['/é', '/'],
      ['/日本', '/'],
      ['//evil.example', '/'],
      ['///evil.example', '/'],
      ['/\\evil.example', '/'],
      ['/\\/evil.example', '/'],
      ['https://evil.example', '/'],
      ['javascript:alert(1)', '/'],
      ['evil.example', '/'],
      ['', '/'],
      ['/x ', '/'],
      ['/' + 'a'.repeat(600), '/'],
      [undefined, '/'],
      [['/a'], '/'],
      [42, '/'],
      ['/ok', '/ok'],
      ['/history/abcd1234?x=1&y=2', '/history/abcd1234?x=1&y=2'],
      ['/a-b_c.d~e/f', '/a-b_c.d~e/f'],
    ];
    for (const [input, expected] of cases) expect(safeReturnTo(input), JSON.stringify(input)).toBe(expected);
  });

  it('return_to survives the round trip for a local path; control characters never redirect off site, give a 500 or reuse a flow', async () => {
    const { w } = await configured();
    const roundTrip = async (raw: string) => {
      const start = await w.app.inject(`/auth/login?return_to=${raw}`);
      expect(start.statusCode).toBe(302);
      return w.app.inject({
        url: `/auth/callback?code=x&state=${stateOf(start.headers.location as string)}`,
        headers: { cookie: flowCookieOf(start) },
      });
    };
    expect((await roundTrip('%2Fhistory%2Fabcd1234')).headers.location).toBe('/history/abcd1234');
    for (const raw of [
      '%2F%09%2Fevil.example',
      '%2F%0C%2Fevil.example',
      '%2F%0A%2Fevil.example',
      '%2Fa%E2%80%A8b',
      '%2F%C3%A9',
      '%2F%2Fx',
      '%2F%5Cx',
    ]) {
      const cb = await roundTrip(raw);
      expect(cb.statusCode).toBe(302);
      expect(cb.headers.location).toBe('/');
    }
  });

  it('the callback needs the td_flow cookie of the browser that started the sign-in', async () => {
    const { w, calls } = await configured();
    const start = await w.app.inject('/auth/login');
    const flowHeader = cookiesOf(start).find((c) => c.includes('td_flow='))!;
    expect(flowHeader).toContain('HttpOnly');
    expect(flowHeader).toContain('Secure');
    expect(flowHeader).toContain('SameSite=Lax');
    expect(flowHeader).toContain('Path=/;');
    expect(flowHeader.startsWith('__Host-td_flow=')).toBe(true);
    expect(flowHeader).toContain('Max-Age=600');
    // only a hash of the cookie is stored
    const value = flowCookieOf(start).split('=')[1]!;
    expect(JSON.stringify(w.services.db.prepare('SELECT * FROM oidc_flows').all())).not.toContain(value);
    const state = stateOf(start.headers.location as string);

    // an attacker lures a victim into completing the attacker's flow: no cookie
    const noCookie = await w.app.inject(`/auth/callback?code=x&state=${state}`);
    expect(noCookie.statusCode).toBe(400);
    expect(String(noCookie.headers['set-cookie'] ?? '')).not.toContain('td_session');
    // the flow row is spent, so even the right browser cannot reuse it afterwards
    expect(
      (
        await w.app.inject({
          url: `/auth/callback?code=x&state=${state}`,
          headers: { cookie: flowCookieOf(start) },
        })
      ).statusCode,
    ).toBe(400);

    // a wrong cookie
    const second = await w.app.inject('/auth/login');
    const wrong = await w.app.inject({
      url: `/auth/callback?code=x&state=${stateOf(second.headers.location as string)}`,
      headers: { cookie: '__Host-td_flow=not-the-right-value' },
    });
    expect(wrong.statusCode).toBe(400);
    // another browser's cookie
    const third = await w.app.inject('/auth/login');
    const fourth = await w.app.inject('/auth/login');
    const crossed = await w.app.inject({
      url: `/auth/callback?code=x&state=${stateOf(third.headers.location as string)}`,
      headers: { cookie: flowCookieOf(fourth) },
    });
    expect(crossed.statusCode).toBe(400);
    expect(calls.exchanged).toHaveLength(0); // nothing was ever exchanged
    // the right pair works
    const ok = await w.app.inject({
      url: `/auth/callback?code=x&state=${stateOf(fourth.headers.location as string)}`,
      headers: { cookie: flowCookieOf(fourth) },
    });
    expect(ok.statusCode).toBe(302);
    expect(calls.exchanged).toHaveLength(1);
    expect(cookiesOf(ok).some((c) => c.startsWith('__Host-td_flow=;') && c.includes('Max-Age=0'))).toBe(true);
  });

  it('open sign-in attempts are capped; the oldest are evicted', async () => {
    const { w } = await configured();
    for (let i = 0; i < MAX_OPEN_FLOWS + 25; i += 1) await w.app.inject('/auth/login');
    const count = w.services.db.prepare('SELECT COUNT(*) AS n FROM oidc_flows').get() as { n: number };
    expect(count.n).toBeLessThanOrEqual(MAX_OPEN_FLOWS);
  });

  it('a new login replaces the session this browser still holds', async () => {
    const { w } = await configured();
    const first = await login(w);
    const start = await w.app.inject({ url: '/auth/login', headers: { cookie: first.cookie } });
    const cb = await w.app.inject({
      url: `/auth/callback?code=x&state=${stateOf(start.headers.location as string)}`,
      headers: { cookie: `${first.cookie}; ${flowCookieOf(start)}` },
    });
    expect(cb.statusCode).toBe(302);
    expect((await w.app.inject({ url: '/api/profiles', headers: { cookie: first.cookie } })).statusCode).toBe(
      401,
    );
    expect(
      (await w.app.inject({ url: '/api/profiles', headers: { cookie: firstCookieOf(cb) } })).statusCode,
    ).toBe(200);
    expect(w.services.db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 });
  });

  it('logout needs the CSRF header, ends the session, clears the cookie and redirects to /', async () => {
    const { w } = await configured();
    const { cookie } = await login(w);
    const bad = await w.app.inject({ method: 'POST', url: '/auth/logout', headers: { cookie } });
    expect(bad.statusCode).toBe(403);
    const res = await w.app.inject({
      method: 'POST',
      url: '/auth/logout',
      headers: { cookie, 'x-trailerdock': '1' },
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('/');
    expect(String(res.headers['set-cookie'])).toContain('Max-Age=0');
    expect((await w.app.inject({ url: '/api/profiles', headers: { cookie } })).statusCode).toBe(401);
  });

  it('forged, truncated and foreign-secret cookies are rejected', async () => {
    const { w } = await configured();
    const { cookie } = await login(w);
    const value = cookie.split('=')[1]!;
    const [id, sig] = value.split('.') as [string, string];
    for (const forged of [
      `__Host-td_session=${id}.AAAA`,
      `__Host-td_session=${id}`,
      `__Host-td_session=${id}.${sig}.extra`,
      `__Host-td_session=other.${sig}`,
      '__Host-td_session=',
      '__Host-td_session=..',
    ]) {
      expect((await w.app.inject({ url: '/api/profiles', headers: { cookie: forged } })).statusCode).toBe(
        401,
      );
    }
    const other = createSessions(w.services.db, 'a-completely-different-secret-value-xyz').create({
      sub: 'x',
      groups: ['admin'],
    });
    expect(
      (await w.app.inject({ url: '/api/profiles', headers: { cookie: `__Host-td_session=${other}` } }))
        .statusCode,
    ).toBe(401);
  });

  it('CSRF: state-changing API calls need the X-TrailerDock header and a matching Origin', async () => {
    const { w } = await configured();
    const { cookie } = await login(w);
    const profile = w.services.profiles.list()[0]!;
    const put = (headers: Record<string, string>) =>
      w.app.inject({
        method: 'PUT',
        url: `/api/profiles/${profile.id}`,
        headers: { cookie, ...headers },
        payload: { settings: {} },
      });
    expect((await put({})).statusCode).toBe(403);
    expect((await put({ 'x-trailerdock': '0' })).statusCode).toBe(403);
    expect((await put({ 'x-trailerdock': '1', origin: 'https://evil.example' })).statusCode).toBe(403);
    expect((await put({ 'x-trailerdock': '1' })).statusCode).toBe(200);
    expect((await put({ 'x-trailerdock': '1', origin: 'https://td.example' })).statusCode).toBe(200);
    expect(
      (await w.app.inject({ method: 'DELETE', url: `/api/overrides/tt1234567`, headers: { cookie } }))
        .statusCode,
    ).toBe(403);
  });
});

describe('identity provider outages', () => {
  it('caches discovery and backs off while the identity provider is down', async () => {
    let n = 0;
    let now = 1_000_000;
    const discover = (async () => {
      n += 1;
      throw new Error('down');
    }) as never;
    const client = createOpenIdClient(
      {
        issuer: 'https://id.example',
        clientId: 'c',
        clientSecret: '',
        allowedGroups: [],
        sessionSecret: SESSION_SECRET,
      },
      { discover, now: () => now },
    );
    const params = { redirectUri: 'https://td.example/auth/callback', state: 's', nonce: 'n', verifier: 'v' };
    await expect(client.authorizationUrl(params)).rejects.toThrow('down');
    await expect(client.authorizationUrl(params)).rejects.toThrow('down');
    await expect(client.authorizationUrl(params)).rejects.toThrow('down');
    expect(n).toBe(1); // backed off
    now += 31_000;
    await client.authorizationUrl(params).catch(() => {});
    expect(n).toBe(2);
  });

  it('an unreachable provider shows a friendly 502, not a crash', async () => {
    const failing: OidcClient = {
      authorizationUrl: async () => {
        throw new Error('ECONNREFUSED');
      },
      exchange: async () => {
        throw new Error('x');
      },
    };
    world = await buildWorld(worldRoutes(), FLOW_ENV, { oidc: failing });
    const res = await world.app.inject('/auth/login');
    expect(res.statusCode).toBe(502);
    expect(res.body).toContain('Sign-in unavailable');
  });
});

/** A world with a captured log stream. */
async function logged(env: Record<string, string>, oidc?: OidcClient) {
  const lines: string[] = [];
  world = await buildWorld(
    worldRoutes(),
    { LOG_LEVEL: 'info', ...env },
    { oidc, logStream: { write: (c: string) => void lines.push(c) } },
  );
  const messages = () =>
    lines.flatMap((l) => l.split('\n').filter(Boolean)).map((l) => JSON.parse(l) as Record<string, unknown>);
  return { w: world, lines, messages };
}

describe('OIDC misconfiguration diagnostics', () => {
  it('logs the client mode at startup, never a secret value', async () => {
    const pub = await logged(OIDC_ENV, fakeOidc().client);
    expect(pub.lines.join('')).toContain('oidc mode=public');
    await world!.app.close();
    const conf = await logged(
      { ...OIDC_ENV, OIDC_CLIENT_SECRET: 'the-confidential-secret-value' },
      fakeOidc().client,
    );
    expect(conf.lines.join('')).toContain('oidc mode=confidential');
    expect(conf.lines.join('')).not.toContain('the-confidential-secret-value');
  });

  it('keeps code, error, status and a redacted error_description; never the message or body', () => {
    const info = oauthErrorInfo(
      Object.assign(new Error('raw message with access_token=LEAK'), {
        code: 'OAUTH_RESPONSE_BODY_ERROR',
        error: 'invalid_client',
        status: 401,
        error_description: 'client failed, token=abc123secret and more',
        cause: { body: 'whole response body' },
      }),
    );
    expect(info).toEqual({
      code: 'OAUTH_RESPONSE_BODY_ERROR',
      error: 'invalid_client',
      status: 401,
      error_description: 'client failed, token=REDACTED and more',
    });
    expect(JSON.stringify(info)).not.toMatch(/LEAK|abc123secret|whole response/);
    const empty = { code: undefined, error: undefined, status: undefined, error_description: undefined };
    expect(oauthErrorInfo(new Error('plain'))).toEqual(empty);
    expect(oauthErrorInfo(null)).toEqual(empty);
  });

  describe('with a real identity provider whose client is confidential', () => {
    const idp = new TestIdp();
    beforeAll(() => idp.start());
    afterAll(() => idp.stop());

    const clientWith = (clientSecret: string) =>
      createOpenIdClient(
        {
          issuer: idp.issuer,
          clientId: idp.clientId,
          clientSecret,
          allowedGroups: ['admin'],
          sessionSecret: SESSION_SECRET,
        },
        { execute: [allowInsecureRequests] },
      );

    it('an empty OIDC_CLIENT_SECRET gives the "Sign-in misconfigured" page and a clear log hint', async () => {
      idp.confidential = true;
      idp.token = { groups: ['admin'] };
      const { w, messages } = await logged(
        { OIDC_ISSUER: idp.issuer, OIDC_CLIENT_ID: idp.clientId, SESSION_SECRET },
        clientWith(''),
      );
      const start = await w.app.inject('/auth/login');
      const location = start.headers.location as string;
      const { state } = idp.issueCode('c-miscfg', location);
      const cb = await w.app.inject({
        url: `/auth/callback?code=c-miscfg&state=${state}`,
        headers: { cookie: flowCookieOf(start) },
      });
      expect(cb.statusCode).toBe(503);
      expect(cb.body).toContain('Sign-in misconfigured');
      expect(cb.body).toContain('OIDC_CLIENT_SECRET');
      expect(String(cb.headers['set-cookie'] ?? '')).not.toContain('td_session');
      const log = messages();
      const failure = log.find((m) => m['msg'] === 'auth: OIDC code exchange failed')!;
      expect(failure).toMatchObject({ error: 'invalid_client', status: 401 });
      expect(failure['code']).toBeTruthy();
      expect(
        log.some((m) =>
          String(m['msg']).includes('OIDC client is confidential but OIDC_CLIENT_SECRET is empty'),
        ),
      ).toBe(true);
      expect(JSON.stringify(log)).not.toContain('c-miscfg');
    });

    it('a wrong secret is the generic 400, not the misconfiguration page', async () => {
      idp.confidential = true;
      const { w } = await logged(
        {
          OIDC_ISSUER: idp.issuer,
          OIDC_CLIENT_ID: idp.clientId,
          OIDC_CLIENT_SECRET: 'wrong-secret',
          SESSION_SECRET,
        },
        clientWith('wrong-secret'),
      );
      const start = await w.app.inject('/auth/login');
      const { state } = idp.issueCode('c-wrong', start.headers.location as string);
      const cb = await w.app.inject({
        url: `/auth/callback?code=c-wrong&state=${state}`,
        headers: { cookie: flowCookieOf(start) },
      });
      expect(cb.statusCode).toBe(400);
      expect(cb.body).not.toContain('misconfigured');
    });
  });
});

describe('auth warnings in the log', () => {
  it('writes warn lines, without query strings, for each failure kind', async () => {
    const { w, messages } = await logged(
      OIDC_ENV,
      fakeOidc(() => ({ sub: 'denied-user', groups: ['users'] })).client,
    );
    const warns = () =>
      messages()
        .filter((m) => m['level'] === 40)
        .map((m) => String(m['msg']));

    // bad state
    await w.app.inject('/auth/callback?code=SECRETCODE1&state=nope');
    // wrong flow cookie
    const second = await w.app.inject('/auth/login');
    await w.app.inject({
      url: `/auth/callback?code=SECRETCODE2&state=${stateOf(second.headers.location as string)}`,
      headers: { cookie: '__Host-td_flow=wrong' },
    });
    // IdP error
    const third = await w.app.inject('/auth/login');
    await w.app.inject({
      url: `/auth/callback?error=access_denied&state=${stateOf(third.headers.location as string)}`,
      headers: { cookie: flowCookieOf(third) },
    });
    // group denied
    const fourth = await w.app.inject('/auth/login');
    await w.app.inject({
      url: `/auth/callback?code=SECRETCODE4&state=${stateOf(fourth.headers.location as string)}`,
      headers: { cookie: flowCookieOf(fourth) },
    });
    // CSRF
    await w.app.inject({ method: 'POST', url: '/auth/logout' });
    // 401 on the API
    await w.app.inject('/api/profiles');

    const lines = warns();
    const has = (needle: string) => lines.some((l) => l.includes(needle));
    expect(has('callback rejected: unknown or expired state')).toBe(true);
    expect(has('callback rejected: flow cookie missing or not matching')).toBe(true);
    expect(has('identity provider returned error=access_denied')).toBe(true);
    expect(has('login denied for denied-user: not in an allowed group')).toBe(true);
    expect(has('CSRF')).toBe(true);
    expect(has('unauthenticated request rejected with 401')).toBe(true);
    for (const line of lines.filter((l) => l.startsWith('auth:'))) {
      expect(line).not.toMatch(/SECRETCODE|state=|code=|\?/);
      expect(line).toMatch(/\(\w+ \/[^ ?]* ip=/);
    }
  });

  it('does not flood: many 401s on /api are logged once per minute', async () => {
    const { w, messages } = await logged(OIDC_ENV, fakeOidc().client);
    for (let i = 0; i < 40; i += 1) await w.app.inject('/api/profiles');
    const count = messages().filter((m) =>
      String(m['msg']).includes('unauthenticated request rejected'),
    ).length;
    expect(count).toBe(1);
  });

  it('request logging stays off: a callback code never appears in any log line', async () => {
    const { w, lines } = await logged(OIDC_ENV, fakeOidc().client);
    await w.app.inject('/auth/callback?code=VERYSECRETCODE&state=x&iss=y');
    await w.app.inject('/api/profiles?token=VERYSECRETCODE');
    expect(lines.join('')).not.toContain('VERYSECRETCODE');
    expect(lines.join('')).not.toContain('incoming request');
  });

  it('warns when production PUBLIC_URL is not https', async () => {
    const { lines } = await logged({
      NODE_ENV: 'production',
      UPSTREAM_RATE_LIMITS: 'true',
      PUBLIC_URL: 'http://td.example',
      LOG_LEVEL: 'warn',
      ...OIDC_ENV,
      OIDC_ALLOWED_GROUPS: 'admin',
    });
    expect(lines.join('')).toContain('is not https');
  });
});

describe('auth query parameters', () => {
  it('repeated, oversized or array-style values are a 400, never a 500; a plain value still works', async () => {
    const { w } = await logged(OIDC_ENV, fakeOidc().client);
    for (const url of [
      '/auth/callback?state=a&state=b',
      '/auth/callback?state=a&code=1&code=2',
      '/auth/callback?error=a&error=b&state=x',
      '/auth/callback?iss=a&iss=b',
      `/auth/callback?state=${'x'.repeat(300)}`,
      '/auth/login?return_to=/a&return_to=/b',
      '/auth/login?return_to=/a&foo=1&foo=2',
      '/auth/callback?state[]=a', // bracket syntax is just another key: the state is missing
    ]) {
      const res = await w.app.inject(url);
      expect(res.statusCode, url).toBe(400);
      if (!url.includes('[')) expect(res.body, url).toContain('<h1>Invalid request</h1>');
    }
    expect((await w.app.inject('/auth/login?return_to=/x&utm=1')).statusCode).toBe(302);
  });
});

describe('per-address limit on /auth/login', () => {
  it(`allows ${LOGIN_LIMIT} starts per address and window, then answers 429 with Retry-After and creates no flow rows`, async () => {
    const { w } = await logged(OIDC_ENV, fakeOidc().client);
    const from = (ip: string) => w.app.inject({ url: '/auth/login', remoteAddress: ip });
    for (let i = 0; i < LOGIN_LIMIT; i += 1) expect((await from('203.0.113.7')).statusCode).toBe(302);
    const limited = await from('203.0.113.7');
    expect(limited.statusCode).toBe(429);
    expect(limited.headers['retry-after']).toBe('600');
    expect(limited.body).toContain('Too many sign-in attempts');
    for (let i = 0; i < 10; i += 1) await from('203.0.113.7');
    expect(w.services.db.prepare('SELECT COUNT(*) AS n FROM oidc_flows').get()).toEqual({ n: LOGIN_LIMIT });
    // another address is unaffected; the flow cap still applies on top
    expect((await from('198.51.100.9')).statusCode).toBe(302);
  });
});

describe('the per-address sign-in map is bounded', () => {
  it('forgets the address seen first once 10,000 others have come, so rotating addresses cannot grow it', async () => {
    const { w } = await logged(OIDC_ENV, fakeOidc().client);
    const from = (ip: string) => w.app.inject({ url: '/auth/login', remoteAddress: ip });
    for (let i = 0; i < LOGIN_LIMIT; i += 1) await from('203.0.113.7');
    expect((await from('203.0.113.7')).statusCode).toBe(429);
    for (let i = 0; i < 10_000; i += 1) await from(`10.${i >> 8}.${i & 255}.9`);
    // the oldest entry was dropped to make room: the address is counted afresh
    expect((await from('203.0.113.7')).statusCode).toBe(302);
  }, 120_000);
});

describe('the td_flow cookie', () => {
  const clearing = (res: { headers: Record<string, unknown> }) =>
    cookiesOf(res).some(
      (c) => /^__Host-td_flow=;/.test(c) && c.includes('Max-Age=0') && c.includes('Path=/;'),
    );

  it('is cleared on every callback exit', async () => {
    const { w } = await logged(OIDC_ENV, fakeOidc().client);
    const flowCallback = async (query: (state: string) => string, cookie?: (res: object) => string) => {
      const s = await w.app.inject('/auth/login');
      return w.app.inject({
        url: `/auth/callback?${query(stateOf(s.headers.location as string))}`,
        headers: { cookie: cookie ? cookie(s) : flowCookieOf(s) },
      });
    };
    const exits: Record<string, () => Promise<{ headers: Record<string, unknown> }>> = {
      'missing state': () => w.app.inject('/auth/callback'),
      'unknown state': () => w.app.inject('/auth/callback?state=nope'),
      'malformed query': () => w.app.inject('/auth/callback?state=a&state=b'),
      'wrong flow cookie': () =>
        flowCallback(
          (s) => `code=1&state=${s}`,
          () => '__Host-td_flow=zzz',
        ),
      'idp error': () => flowCallback((s) => `error=access_denied&state=${s}`),
      success: () => flowCallback((s) => `code=1&state=${s}`),
    };
    for (const [name, run] of Object.entries(exits)) expect(clearing(await run()), name).toBe(true);
  });

  it('is cleared by exchange failures and group denials as well', async () => {
    for (const identity of [() => new Error('bad nonce'), () => ({ sub: 'u', groups: ['users'] })]) {
      const { w } = await logged(OIDC_ENV, fakeOidc(identity).client);
      const s = await w.app.inject('/auth/login');
      const res = await w.app.inject({
        url: `/auth/callback?code=1&state=${stateOf(s.headers.location as string)}`,
        headers: { cookie: flowCookieOf(s) },
      });
      expect([400, 403]).toContain(res.statusCode);
      expect(clearing(res)).toBe(true);
      await w.app.close();
    }
  });

  it('is set as __Host- with Path=/ over https and as a plain cookie over http', async () => {
    const { w } = await logged(OIDC_ENV, fakeOidc().client);
    const header = cookiesOf(await w.app.inject('/auth/login')).find((c) => c.includes('td_flow'))!;
    expect(header.startsWith('__Host-td_flow=')).toBe(true);
    expect(header).toMatch(/Path=\/;/);
    expect(header).toContain('Secure');
    await w.app.close();
    const plain = await logged({ ...OIDC_ENV, PUBLIC_URL: 'http://localhost:7000' }, fakeOidc().client);
    const h2 = cookiesOf(await plain.w.app.inject('/auth/login')).find((c) => c.includes('td_flow'))!;
    expect(h2.startsWith('td_flow=')).toBe(true);
    expect(h2).not.toContain('Secure');
  });
});
