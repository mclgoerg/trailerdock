import * as client from 'openid-client';
import type { OidcConfig } from '../config/env.js';

export interface OidcIdentity {
  sub: string;
  name?: string;
  email?: string;
  groups: string[];
}

/** The two operations the login flow needs; tests replace it with a fake. */
export interface OidcClient {
  authorizationUrl(params: {
    redirectUri: string;
    state: string;
    nonce: string;
    verifier: string;
  }): Promise<string>;
  /**
   * Exchanges the callback URL for an identity. Throws when state, nonce, PKCE, `iss`, `aud`, `exp` or the
   * userinfo `sub` do not check out. (openid-client does not verify the signature of an ID token that comes straight
   * from the token endpoint: the TLS connection to the issuer authenticates it, as OIDC Core 3.1.3.7 allows.)
   */
  exchange(params: {
    callbackUrl: URL;
    state: string;
    nonce: string;
    verifier: string;
  }): Promise<OidcIdentity>;
}

const SCOPES = 'openid profile email groups';

export function newFlow(): { state: string; nonce: string; verifier: string } {
  return {
    state: client.randomState(),
    nonce: client.randomNonce(),
    verifier: client.randomPKCECodeVerifier(),
  };
}

/** `groups` as array or comma/space separated text. */
export function normalizeGroups(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  if (typeof value === 'string') return value.split(/[,\s]+/).filter(Boolean);
  return [];
}

export function isAllowed(groups: string[], allowed: string[]): boolean {
  return allowed.length > 0 && groups.some((g) => allowed.includes(g));
}

/**
 * openid-client v6: Authorization Code + PKCE (S256), `state` and `nonce`. With a client secret the client is
 * confidential; without one it is a public PKCE client (`token_endpoint_auth_method: none`). Discovery runs on first
 * use and is cached.
 */
/** After a failed discovery the identity provider is left alone for this long. */
const DISCOVERY_BACKOFF_MS = 30_000;

export interface OpenIdClientOptions {
  discover?: typeof client.discovery;
  /** Passed to every library call; tests use `client.allowInsecureRequests` for a local http issuer. */
  execute?: Array<(config: client.Configuration) => void>;
  now?: () => number;
}

export function createOpenIdClient(
  cfg: OidcConfig,
  { discover = client.discovery, execute, now = () => Date.now() }: OpenIdClientOptions = {},
): OidcClient {
  let configuration: Promise<client.Configuration> | undefined;
  let failure: { at: number; error: Error } | undefined;
  // Discovery is cached for the process; a failure is remembered for a while so a down IdP is not hammered.
  const config = (): Promise<client.Configuration> => {
    if (configuration) return configuration;
    if (failure && now() - failure.at < DISCOVERY_BACKOFF_MS) return Promise.reject(failure.error);
    const options = execute ? { execute } : undefined;
    const attempt = cfg.clientSecret
      ? discover(new URL(cfg.issuer), cfg.clientId, cfg.clientSecret, undefined, options)
      : discover(
          new URL(cfg.issuer),
          cfg.clientId,
          { token_endpoint_auth_method: 'none' },
          client.None(),
          options,
        );
    configuration = attempt.catch((error: Error) => {
      configuration = undefined;
      failure = { at: now(), error };
      throw error;
    });
    return configuration;
  };

  return {
    async authorizationUrl({ redirectUri, state, nonce, verifier }) {
      const url = client.buildAuthorizationUrl(await config(), {
        redirect_uri: redirectUri,
        scope: SCOPES,
        state,
        nonce,
        code_challenge: await client.calculatePKCECodeChallenge(verifier),
        code_challenge_method: 'S256',
      });
      return url.href;
    },
    async exchange({ callbackUrl, state, nonce, verifier }) {
      const configured = await config();
      const tokens = await client.authorizationCodeGrant(configured, callbackUrl, {
        pkceCodeVerifier: verifier,
        expectedState: state,
        expectedNonce: nonce,
        idTokenExpected: true,
      });
      const claims = tokens.claims();
      if (!claims) throw new Error('no ID token claims');
      let groups = normalizeGroups(claims['groups']);
      let name = typeof claims['name'] === 'string' ? claims['name'] : undefined;
      let email = typeof claims['email'] === 'string' ? claims['email'] : undefined;
      if (!groups.length) {
        // Some providers keep claims out of the ID token; the userinfo endpoint is the second source.
        const info = await client.fetchUserInfo(configured, tokens.access_token, claims.sub);
        groups = normalizeGroups(info['groups']);
        name ??= typeof info['name'] === 'string' ? info['name'] : undefined;
        email ??= typeof info['email'] === 'string' ? info['email'] : undefined;
      }
      return { sub: claims.sub, name, email, groups };
    },
  };
}
