import { allowInsecureRequests } from 'openid-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createOpenIdClient, newFlow, type OidcClient } from '../src/auth/oidc.js';
import { flowCookieOf, firstCookieOf, SESSION_SECRET } from './helpers/auth.js';
import { TestIdp } from './helpers/idp.js';
import { buildWorld, worldRoutes, type World } from './helpers/world.js';

const idp = new TestIdp();
beforeAll(() => idp.start());
afterAll(() => idp.stop());

function clientFor(confidential: boolean, secret = idp.clientSecret): OidcClient {
  return createOpenIdClient(
    {
      issuer: idp.issuer,
      clientId: idp.clientId,
      clientSecret: confidential ? secret : '',
      allowedGroups: ['admin'],
      sessionSecret: SESSION_SECRET,
    },
    { execute: [allowInsecureRequests] },
  );
}

/** Uses the library's own verifier/challenge pair, so PKCE is checked for real. */
async function exchangeWith(
  client: OidcClient,
  options: { state?: string; nonce?: string; verifier?: string; code?: string; callbackState?: string } = {},
) {
  const flow = newFlow();
  const redirectUri = 'https://td.example/auth/callback';
  const url = await client.authorizationUrl({ redirectUri, ...flow });
  const code = options.code ?? 'code-1';
  idp.issueCode(code, url);
  const callbackUrl = new URL(`${redirectUri}?code=${code}&state=${options.callbackState ?? flow.state}`);
  return client.exchange({
    callbackUrl,
    state: options.state ?? flow.state,
    nonce: options.nonce ?? flow.nonce,
    verifier: options.verifier ?? flow.verifier,
  });
}

beforeEach(() => {
  idp.confidential = true;
  idp.token = { groups: ['admin', 'users'], name: 'Ada', email: 'ada@example.com' };
  idp.userinfo = { groups: ['admin'] };
  idp.seen.tokenRequests.length = 0;
  idp.seen.userinfoRequests = 0;
});

describe('real openid-client against a local identity provider', () => {
  it('confidential client: discovery, code exchange with the client secret, signed ID token → identity', async () => {
    const identity = await exchangeWith(clientFor(true));
    expect(identity).toEqual({
      sub: 'user-1',
      name: 'Ada',
      email: 'ada@example.com',
      groups: ['admin', 'users'],
    });
    const request = idp.seen.tokenRequests[0]!;
    // The secret travels to the token endpoint (post or basic), PKCE verifier included.
    expect(request.params.get('client_secret') ?? request.authorization).toBeTruthy();
    expect(request.params.get('code_verifier')).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(idp.seen.userinfoRequests).toBe(0);
  });

  it('public PKCE client: no secret is sent, the verifier proves possession', async () => {
    idp.confidential = false;
    const identity = await exchangeWith(clientFor(false));
    expect(identity.sub).toBe('user-1');
    const request = idp.seen.tokenRequests[0]!;
    expect(request.params.has('client_secret')).toBe(false);
    expect(request.authorization).toBeUndefined();
    expect(request.params.get('client_id')).toBe('client-1');
    expect(request.params.get('code_verifier')).toBeTruthy();
  });

  it('the authorization URL carries S256 PKCE, state, nonce, the scopes with groups and the redirect URI', async () => {
    const flow = newFlow();
    const url = new URL(
      await clientFor(true).authorizationUrl({ redirectUri: 'https://td.example/auth/callback', ...flow }),
    );
    expect(url.origin + url.pathname).toBe(`${idp.issuer}/authorize`);
    const p = url.searchParams;
    expect(p.get('response_type')).toBe('code');
    expect(p.get('client_id')).toBe('client-1');
    expect(p.get('redirect_uri')).toBe('https://td.example/auth/callback');
    expect(p.get('scope')).toBe('openid profile email groups');
    expect(p.get('code_challenge_method')).toBe('S256');
    expect(p.get('code_challenge')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(p.get('state')).toBe(flow.state);
    expect(p.get('nonce')).toBe(flow.nonce);
  });

  it('rejects a wrong secret, PKCE verifier, state, issuer, audience, nonce, expiry and userinfo subject', async () => {
    const rejected: [string, () => Promise<unknown>][] = [
      ['wrong client secret', () => exchangeWith(clientFor(true, 'wrong'))],
      ['wrong PKCE verifier', () => exchangeWith(clientFor(true), { verifier: 'w'.repeat(64) })],
      ['state mismatch', () => exchangeWith(clientFor(true), { callbackState: 'another-state' })],
      ['stored nonce differs from the flow', () => exchangeWith(clientFor(true), { nonce: 'not-the-nonce' })],
    ];
    const withToken = (name: string, token: object, extra?: () => void): [string, () => Promise<unknown>] => [
      name,
      () => {
        idp.token = { ...idp.token, ...token };
        extra?.();
        return exchangeWith(clientFor(true));
      },
    ];
    rejected.push(
      withToken('wrong iss', { iss: 'https://evil.example' }),
      withToken('wrong aud', { aud: 'someone-else' }),
      withToken('aud list without our client', { aud: ['a', 'b'] }),
      withToken('wrong nonce in the token', { nonce: 'someone-elses-nonce' }),
      withToken('missing nonce', { nonce: null }),
      withToken('expired ID token', { expiresIn: -3600 }),
      withToken('userinfo sub differs (token substitution)', { groups: undefined }, () => {
        idp.userinfo = { sub: 'someone-else', groups: ['admin'] };
      }),
    );
    for (const [name, run] of rejected) {
      await expect(run(), name).rejects.toThrow();
      idp.token = { groups: ['admin', 'users'], name: 'Ada', email: 'ada@example.com' };
      idp.userinfo = { groups: ['admin'] };
    }
  });

  it('groups come from userinfo when the ID token has none, and a comma/space separated claim is normalised', async () => {
    idp.token = { name: 'Ada' };
    idp.userinfo = { groups: ['admin', 'ops'], email: 'ada@example.com' };
    expect(await exchangeWith(clientFor(true))).toMatchObject({
      sub: 'user-1',
      groups: ['admin', 'ops'],
      name: 'Ada',
      email: 'ada@example.com',
    });
    expect(idp.seen.userinfoRequests).toBe(1);

    idp.token = { groups: 'admin, users' };
    expect((await exchangeWith(clientFor(true))).groups).toEqual(['admin', 'users']);
  });
});

describe('the login routes on top of the real client', () => {
  let world: World | undefined;
  async function app(confidential: boolean) {
    idp.confidential = confidential;
    world = await buildWorld(
      worldRoutes(),
      {
        OIDC_ISSUER: idp.issuer,
        OIDC_CLIENT_ID: idp.clientId,
        OIDC_CLIENT_SECRET: confidential ? idp.clientSecret : '',
        SESSION_SECRET,
      },
      { oidc: clientFor(confidential) },
    );
    return world;
  }

  async function signIn(w: World, code: string) {
    const start = await w.app.inject('/auth/login');
    expect(start.statusCode).toBe(302);
    const location = start.headers.location as string;
    expect(location.startsWith(`${idp.issuer}/authorize`)).toBe(true);
    const { state } = idp.issueCode(code, location);
    return w.app.inject({
      url: `/auth/callback?code=${code}&state=${state}`,
      headers: { cookie: flowCookieOf(start) },
    });
  }

  it('a member of the allowed group gets a session and reaches the API (confidential and public client)', async () => {
    for (const confidential of [true, false]) {
      const w = await app(confidential);
      const cb = await signIn(w, 'c-ok');
      expect(cb.statusCode, `confidential=${confidential}`).toBe(302);
      const cookie = firstCookieOf(cb);
      expect(cookie.startsWith('__Host-td_session=')).toBe(true);
      expect((await w.app.inject({ url: '/api/profiles', headers: { cookie } })).statusCode).toBe(200);
      await w.app.close();
    }
  });

  it('userinfo supplies the groups when the ID token has none; a missing group there is a 403 with no session', async () => {
    idp.token = {};
    idp.userinfo = { groups: ['users'] };
    const w = await app(true);
    const denied = await signIn(w, 'c-ui-denied');
    expect(denied.statusCode).toBe(403);
    expect(denied.body).toContain('Access denied');
    expect(String(denied.headers['set-cookie'] ?? '')).not.toContain('td_session');
    idp.userinfo = { groups: ['admin'] };
    expect((await signIn(w, 'c-ui-ok')).statusCode).toBe(302);
    await w.app.close();
  });

  it('a tampered ID token (wrong iss/aud/nonce/expired) never creates a session', async () => {
    const w = await app(true);
    for (const token of [
      { iss: 'https://evil.example' },
      { aud: 'other' },
      { nonce: 'x' },
      { expiresIn: -60 },
    ]) {
      idp.token = { groups: ['admin'], ...token };
      const cb = await signIn(w, `c-${Math.random()}`);
      expect(cb.statusCode).toBe(400);
      expect(String(cb.headers['set-cookie'] ?? '')).not.toContain('td_session');
    }
    expect(w.services.db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
    await w.app.close();
  });
});
