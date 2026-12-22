import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign as rsaSign,
  type KeyObject,
} from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface TokenOptions {
  iss?: string;
  aud?: string | string[];
  sub?: string;
  nonce?: string | null;
  /** Seconds relative to now. */
  expiresIn?: number;
  groups?: unknown;
  name?: string;
  email?: string;
  /** Sign with a key that is not in the JWKS. */
  wrongKey?: boolean;
}

export interface Seen {
  tokenRequests: { params: URLSearchParams; authorization?: string }[];
  userinfoRequests: number;
}

const b64u = (input: Buffer | string) => Buffer.from(input).toString('base64url');

/** A minimal OpenID provider on 127.0.0.1: discovery, JWKS, token (RS256 ID tokens), userinfo. */
export class TestIdp {
  readonly seen: Seen = { tokenRequests: [], userinfoRequests: 0 };
  issuer = '';
  clientId = 'client-1';
  clientSecret = 'the-client-secret';
  /** Public clients authenticate with PKCE only. */
  confidential = true;
  /** What the next token response contains. */
  token: TokenOptions = {};
  /** What userinfo answers. */
  userinfo: { sub?: string; groups?: unknown; name?: string; email?: string } = { groups: ['admin'] };

  private server?: Server;
  private key: KeyObject;
  private otherKey: KeyObject;
  private readonly codes = new Map<string, { nonce: string; challenge: string }>();

  constructor() {
    this.key = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    this.otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  }

  async start(): Promise<void> {
    this.server = createServer((req, res) => void this.handle(req, res));
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', resolve));
    this.issuer = `http://127.0.0.1:${(this.server!.address() as AddressInfo).port}`;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => (this.server ? this.server.close(() => resolve()) : resolve()));
  }

  /** Registers the authorization code the browser would bring back, with the challenge the client sent. */
  issueCode(code: string, authorizationUrl: string): { state: string; nonce: string } {
    const url = new URL(authorizationUrl);
    const nonce = url.searchParams.get('nonce')!;
    this.codes.set(code, { nonce, challenge: url.searchParams.get('code_challenge')! });
    return { state: url.searchParams.get('state')!, nonce };
  }

  private jwt(options: TokenOptions, defaults: { nonce: string }): string {
    const now = Math.floor(Date.now() / 1000);
    const payload: Record<string, unknown> = {
      iss: options.iss ?? this.issuer,
      aud: options.aud ?? this.clientId,
      sub: options.sub ?? 'user-1',
      iat: now,
      exp: now + (options.expiresIn ?? 300),
      ...(options.nonce === null ? {} : { nonce: options.nonce ?? defaults.nonce }),
      ...(options.groups !== undefined ? { groups: options.groups } : {}),
      ...(options.name ? { name: options.name } : {}),
      ...(options.email ? { email: options.email } : {}),
    };
    const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'k1' }));
    const body = b64u(JSON.stringify(payload));
    const signature = rsaSign(
      'RSA-SHA256',
      Buffer.from(`${head}.${body}`),
      options.wrongKey ? this.otherKey : this.key,
    );
    return `${head}.${body}.${b64u(signature)}`;
  }

  private async handle(req: IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', this.issuer);
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === '/.well-known/openid-configuration') {
      return send(200, {
        issuer: this.issuer,
        authorization_endpoint: `${this.issuer}/authorize`,
        token_endpoint: `${this.issuer}/token`,
        userinfo_endpoint: `${this.issuer}/userinfo`,
        jwks_uri: `${this.issuer}/jwks`,
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none'],
        code_challenge_methods_supported: ['S256'],
        scopes_supported: ['openid', 'profile', 'email', 'groups'],
      });
    }
    if (url.pathname === '/jwks') {
      const jwk = createPublicKey(this.key).export({ format: 'jwk' });
      return send(200, { keys: [{ ...jwk, kid: 'k1', alg: 'RS256', use: 'sig' }] });
    }
    if (url.pathname === '/token' && req.method === 'POST') {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const params = new URLSearchParams(Buffer.concat(chunks).toString());
      const authorization = req.headers.authorization;
      this.seen.tokenRequests.push({ params, authorization });
      const grant = this.codes.get(params.get('code') ?? '');
      if (params.get('grant_type') !== 'authorization_code' || !grant)
        return send(400, { error: 'invalid_grant' });
      this.codes.delete(params.get('code')!);
      if (this.confidential) {
        const basic = authorization?.startsWith('Basic ')
          ? Buffer.from(authorization.slice(6), 'base64').toString().split(':').map(decodeURIComponent)[1]
          : undefined;
        if ((params.get('client_secret') ?? basic) !== this.clientSecret)
          return send(401, { error: 'invalid_client' });
      } else if (params.has('client_secret') || authorization) {
        return send(400, {
          error: 'invalid_request',
          error_description: 'public client must not send a secret',
        });
      }
      const verifier = params.get('code_verifier') ?? '';
      const challenge = createHash('sha256').update(verifier).digest('base64url');
      if (challenge !== grant.challenge)
        return send(400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
      return send(200, {
        access_token: 'access-token-1',
        token_type: 'Bearer',
        expires_in: 300,
        id_token: this.jwt(this.token, { nonce: grant.nonce }),
      });
    }
    if (url.pathname === '/userinfo') {
      this.seen.userinfoRequests += 1;
      if (req.headers.authorization !== 'Bearer access-token-1') return send(401, { error: 'invalid_token' });
      return send(200, { sub: this.token.sub ?? 'user-1', ...this.userinfo });
    }
    send(404, { error: 'not found' });
  }
}
