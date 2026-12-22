import { readFileSync } from 'node:fs';
import type { FetchLike } from '../../src/net/http.js';

export const fixture = (path: string): string =>
  readFileSync(new URL(`../fixtures/${path}`, import.meta.url), 'utf8');
export const fixtureBytes = (path: string): Uint8Array =>
  readFileSync(new URL(`../fixtures/${path}`, import.meta.url));

export type Reply = string | Uint8Array | object | Response | null;
export type Route = [
  match: string | RegExp,
  reply: Reply | ((url: string, init: RequestInit) => Reply | Promise<Reply>),
];

export interface Fake {
  fetch: FetchLike;
  calls: string[];
}

/**
 * Serves routes in order; the first match wins. `null` → 404. Unmatched requests throw, so a test never hits the
 * network by accident.
 */
export function fakeFetch(routes: Route[]): Fake {
  const calls: string[] = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push(url);
    for (const [match, reply] of routes) {
      if (typeof match === 'string' ? !url.includes(match) : !match.test(url)) continue;
      const value = typeof reply === 'function' ? await reply(url, init) : reply;
      if (value === null) return new Response('not found', { status: 404 });
      if (value instanceof Response) return value;
      if (typeof value === 'string' || value instanceof Uint8Array)
        return new Response(value as ConstructorParameters<typeof Response>[0], {
          status: init.headers && (init.headers as Record<string, string>)['Range'] ? 206 : 200,
        });
      return new Response(JSON.stringify(value), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error(`unexpected request: ${url}`);
  };
  return { fetch: fetchImpl, calls };
}
