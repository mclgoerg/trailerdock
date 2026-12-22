import type { OidcClient, OidcIdentity } from '../../src/auth/oidc.js';

export const SESSION_SECRET = 's'.repeat(40);

/** Environment of an OIDC-configured app (public client, one allowed group by default). */
export const OIDC_ENV = {
  OIDC_CLIENT_ID: 'client-1',
  POCKET_ID_HOSTNAME: 'id.example',
  SESSION_SECRET,
};

/** Fake identity provider: the callback succeeds for the identity returned by `identity`. */
export function fakeOidc(
  identity: () => OidcIdentity | Error = () => ({ sub: 'u1', name: 'Ada', groups: ['admin'] }),
) {
  const calls: { exchanged: { state: string; nonce: string; verifier: string }[]; urls: string[] } = {
    exchanged: [],
    urls: [],
  };
  const client: OidcClient = {
    async authorizationUrl({ redirectUri, state, nonce }) {
      const url = `https://id.example/authorize?client_id=client-1&redirect_uri=${encodeURIComponent(redirectUri)}&state=${state}&nonce=${nonce}`;
      calls.urls.push(url);
      return url;
    },
    async exchange({ state, nonce, verifier }) {
      calls.exchanged.push({ state, nonce, verifier });
      const result = identity();
      if (result instanceof Error) throw result;
      return result;
    },
  };
  return { client, calls };
}

export const stateOf = (location: string) => new URL(location).searchParams.get('state')!;

type Res = { headers: Record<string, unknown> };

/** All Set-Cookie header values of a response. */
export const cookiesOf = (res: Res) => [res.headers['set-cookie']].flat().filter(Boolean).map(String);

/** `name=value` of the first cookie a response sets. */
export const firstCookieOf = (res: Res) => cookiesOf(res)[0]!.split(';')[0]!;

/** The `td_flow` cookie that ties a sign-in attempt to the browser that started it. */
export const flowCookieOf = (res: Res) =>
  cookiesOf(res)
    .find((c) => c.includes('td_flow=') && !c.includes('Max-Age=0'))!
    .split(';')[0]!;
