/**
 * Fetch wrapper: timeouts, user agent, host allowlists (checked on every redirect hop), response size cap, one
 * retry on 429 and an optional per-host limiter. Ported in spirit from trailers-ng `src/http.js` (MIT,
 * Copyright (c) 2026 skoruppa; see THIRD_PARTY_NOTICES.md).
 */
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import { Agent, fetch as undiciFetch } from 'undici';
import type { LimitFn } from './limiter.js';

export const BROWSER_USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const APP_USER_AGENT = 'TrailerDock/0.1 (self-hosted trailer addon)';

const DEFAULT_TIMEOUT_MS = 6000;
const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const MAX_RETRY_WAIT_MS = 3000;

export class HttpError extends Error {
  constructor(
    message: string,
    readonly kind: 'status' | 'network' | 'timeout' | 'blocked' | 'too-large' | 'invalid',
    readonly status?: number,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export interface RequestOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxBytes?: number;
  /** `bytes=0-65535` style range. */
  range?: string;
  /**
   * Hosts the request (and every redirect hop) may reach. Entries are exact hosts or `*.suffix`. Without it any
   * public https host is allowed.
   */
  allowHosts?: readonly string[];
  /**
   * For URLs from third parties: IP literals and local names are rejected, and the connection goes through a pinned
   * lookup that refuses (and never re-resolves) loopback, private, link-local, ULA, CGNAT, multicast and reserved ranges.
   */
  publicOnly?: boolean;
  /** Hosts an operator listed as private targets: a hop to one of them may use http and a non-public address. */
  privateHosts?: readonly string[];
  /** `false`: a redirect answer is returned as it is (a POST with secrets is never sent on elsewhere). */
  redirects?: false;
  /** `POST` with a string body (JSON APIs such as JustWatch's GraphQL). Redirects are followed as GET. */
  /** Retry once after a 429 (default). Off for callers that treat 429 as "stop asking". */
  retry429?: boolean;
  method?: 'GET' | 'POST';
  body?: string;
  /** Return after the response headers; the body is not read. */
  headersOnly?: boolean;
  limiter?: LimitFn & {
    /** Jobs that go in front of the waiting normal ones: the later hops of a redirect chain use it. */
    priority?: LimitFn;
    backoff?: (ms: number) => void;
    strike?: (baseMs: number, maxMs: number) => number;
    pause?: (ms: number) => void;
    settle?: () => void;
  };
  /** Called once per request with the time to first byte (response headers) of its first hop. */
  onTiming?: (timing: { host: string; ttfbMs: number; queueMs: number; status: number }) => void;
}

interface HttpResponse {
  status: number;
  url: string;
  headers: Headers;
  body: Uint8Array;
  text(): string;
}

export interface Http {
  /** Resolves for any final status; rejects on network, timeout, size or host problems. */
  get(url: string, options?: RequestOptions): Promise<HttpResponse>;
  /** Body text of a 2xx answer; null for 404/410; throws `HttpError` otherwise. */
  getText(url: string, options?: RequestOptions): Promise<string | null>;
  getJson<T = unknown>(url: string, options?: RequestOptions): Promise<T | null>;
}

export function hostAllowed(host: string, allow: readonly string[]): boolean {
  const h = host.toLowerCase();
  return allow.some((entry) => {
    const e = entry.toLowerCase();
    return e.startsWith('*.') ? h.endsWith(e.slice(1)) && h.length > e.length - 1 : h === e;
  });
}

/** Every range that must never be reached through a third-party URL. */
const BLOCKED = (() => {
  const list = new BlockList();
  const v4: [string, number][] = [
    ['0.0.0.0', 8],
    ['10.0.0.0', 8],
    ['100.64.0.0', 10],
    ['127.0.0.0', 8],
    ['169.254.0.0', 16],
    ['172.16.0.0', 12],
    ['192.0.0.0', 24],
    ['192.0.2.0', 24],
    ['192.88.99.0', 24],
    ['192.168.0.0', 16],
    ['198.18.0.0', 15],
    ['198.51.100.0', 24],
    ['203.0.113.0', 24],
    ['224.0.0.0', 4],
    ['240.0.0.0', 4],
  ];
  for (const [net, prefix] of v4) list.addSubnet(net, prefix, 'ipv4');
  const v6: [string, number][] = [
    ['::', 128],
    ['::1', 128],
    ['64:ff9b:1::', 48],
    ['100::', 64],
    ['2001::', 23],
    ['2001:db8::', 32],
    ['fc00::', 7],
    ['fe80::', 10],
    ['fec0::', 10],
    ['ff00::', 8],
    ['::ffff:0:0:0', 96],
  ];
  for (const [net, prefix] of v6) list.addSubnet(net, prefix, 'ipv6');
  return list;
})();

/** IPv6 text → 16 bytes (handles `::` and a dotted-quad tail). Null when it is not valid IPv6. */
function ipv6Bytes(address: string): number[] | null {
  let text = address.toLowerCase().replace(/%.*$/, '');
  const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (tail) {
    const q = tail.slice(1).map(Number);
    if (q.some((n) => n > 255)) return null;
    text =
      text.slice(0, tail.index) +
      ((q[0]! << 8) | q[1]!).toString(16) +
      ':' +
      ((q[2]! << 8) | q[3]!).toString(16);
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves[1] !== undefined ? (halves[1] ? halves[1].split(':') : []) : null;
  const groups = rest === null ? head : [...head, ...Array(8 - head.length - rest.length).fill('0'), ...rest];
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const g of groups) {
    const n = parseInt(g, 16);
    if (!/^[0-9a-f]{1,4}$/.test(g) || Number.isNaN(n)) return null;
    bytes.push(n >> 8, n & 255);
  }
  return bytes;
}

/**
 * True when the address may be reached through a third-party URL. IPv4-mapped (`::ffff:a.b.c.d`), IPv4-compatible,
 * NAT64 (`64:ff9b::/96`) and 6to4 (`2002::/16`) forms are unwrapped and judged by the embedded IPv4 address.
 */
export function isPublicAddress(address: string): boolean {
  const bare = address.replace(/^\[|\]$/g, '');
  const family = isIP(bare);
  if (family === 4) return !BLOCKED.check(bare, 'ipv4');
  if (family !== 6) return false;
  const b = ipv6Bytes(bare);
  if (!b) return false;
  const embedded = (o: number) => `${b[o]}.${b[o + 1]}.${b[o + 2]}.${b[o + 3]}`;
  const zeros = (n: number) => b.slice(0, n).every((x) => x === 0);
  if (zeros(10) && b[10] === 0xff && b[11] === 0xff) return isPublicAddress(embedded(12)); // ::ffff:a.b.c.d
  if (zeros(8) && b[8] === 0xff && b[9] === 0xff && b[10] === 0 && b[11] === 0)
    return isPublicAddress(embedded(12)); // ::ffff:0:a.b.c.d (IPv4-translated)
  if (zeros(12) && b.slice(12).some((x) => x !== 0)) return isPublicAddress(embedded(12)); // ::a.b.c.d
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every((x) => x === 0)) {
    return isPublicAddress(embedded(12)); // 64:ff9b::/96
  }
  if (b[0] === 0x20 && b[1] === 0x02) return isPublicAddress(embedded(2)); // 6to4
  return !BLOCKED.check(bare, 'ipv6');
}

const BLOCKED_NAME = /(^|\.)(localhost|internal|local|localdomain|lan|home\.arpa)$/;

/** A URL hostname without the brackets of an IPv6 literal. */
export const bareHost = (host: string): string => host.replace(/^\[|\]$/g, '').toLowerCase();

/** True when a literal host is refused outright: a non-public IP literal or a local-looking name. */
export function isBlockedLiteral(host: string): boolean {
  const bare = bareHost(host);
  return isIP(bare) ? !isPublicAddress(bare) : BLOCKED_NAME.test(bare);
}

/** Literal hosts that are rejected before any connection: IP literals in blocked ranges and local-looking names. */
function assertPublicLiteral(host: string): void {
  if (isBlockedLiteral(host)) throw new HttpError(`blocked host ${host}`, 'blocked');
}

type LookupCallback = (
  err: Error | null,
  address: string | { address: string; family: number }[],
  family?: number,
) => void;

/**
 * `dns.lookup` replacement for the pinned agent: resolves, rejects when any answer is non-public, and hands the
 * checked address to the connection, so the IP that was validated is the IP that is used (no DNS rebinding window).
 */
export function publicLookup(
  hostname: string,
  options: { all?: boolean; family?: number },
  callback: LookupCallback,
): void {
  lookup(hostname, { all: true, family: options.family ?? 0 }).then(
    (answers) => {
      if (!answers.length || answers.some((a) => !isPublicAddress(a.address))) {
        callback(new HttpError(`blocked host ${hostname}`, 'blocked'), '', 0);
        return;
      }
      if (options.all) callback(null, answers);
      else callback(null, answers[0]!.address, answers[0]!.family);
    },
    (error: Error) => callback(error, '', 0),
  );
}

let pinnedAgent: Agent | undefined;
function publicAgent(): Agent {
  pinnedAgent ??= new Agent({ connect: { lookup: publicLookup as never } });
  return pinnedAgent;
}

export type FetchLike = (url: string, init: RequestInit & { dispatcher?: unknown }) => Promise<Response>;

async function readBody(response: Response, maxBytes: number): Promise<Uint8Array> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new HttpError(`response larger than ${maxBytes} bytes`, 'too-large');
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new HttpError(`response larger than ${maxBytes} bytes`, 'too-large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function retryDelay(headers: Headers, max = MAX_RETRY_WAIT_MS, fallback = MAX_RETRY_WAIT_MS): number {
  const header = headers.get('Retry-After');
  const seconds = header === null ? NaN : Number(header);
  return Number.isFinite(seconds) && seconds >= 0 ? Math.min(seconds * 1000, max) : fallback;
}

export const defaultFetch: FetchLike = (url, init) =>
  // The pinned agent must be used with undici's own fetch so versions match.
  init.dispatcher ? (undiciFetch(url, init as never) as unknown as Promise<Response>) : fetch(url, init);

/** One request that left for an upstream host (every redirect hop counts); `status` is absent when it failed to connect. */
export type RequestObserver = (event: { host: string; status?: number }) => void;

export function createHttp(fetchImpl: FetchLike = defaultFetch, observe?: RequestObserver): Http {
  type Hop = { redirect: string } | { response: HttpResponse };

  /** One request to one URL: a redirect is returned to the caller (which sends the next hop through the limiter again). */
  async function single(url: string, hop: number, options: RequestOptions, queuedAt: number): Promise<Hop> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new HttpError(`invalid URL`, 'invalid');
    }
    const listed = !!options.privateHosts && hostAllowed(bareHost(parsed.hostname), options.privateHosts);
    const publicOnly = options.publicOnly && !listed;
    if (
      !(parsed.protocol === 'https:' || (listed && parsed.protocol === 'http:')) ||
      parsed.username ||
      parsed.password
    ) {
      throw new HttpError(`blocked URL scheme or credentials`, 'blocked');
    }
    if (options.allowHosts && !hostAllowed(parsed.hostname, options.allowHosts)) {
      throw new HttpError(`host not allowed: ${parsed.hostname}`, 'blocked');
    }
    if (publicOnly) assertPublicLiteral(parsed.hostname);

    const headers: Record<string, string> = { 'User-Agent': APP_USER_AGENT, ...options.headers };
    if (options.range) headers['Range'] = options.range;
    const timeout = AbortSignal.timeout(options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
    const signal = options.signal ? AbortSignal.any([timeout, options.signal]) : timeout;
    let response: Response;
    const fetchStart = Date.now();
    try {
      response = await fetchImpl(url, {
        headers,
        signal,
        redirect: 'manual',
        ...(options.method === 'POST' && hop === 0 ? { method: 'POST', body: options.body } : {}),
        ...(publicOnly ? { dispatcher: publicAgent() } : {}),
      });
    } catch (error) {
      // The pinned lookup refuses non-public addresses; undici wraps that, the caller must see `blocked`.
      const cause = (error as { cause?: unknown })?.cause;
      if (error instanceof HttpError) throw error;
      if (cause instanceof HttpError && cause.kind === 'blocked') throw cause;
      const timedOut = timeout.aborted;
      observe?.({ host: parsed.hostname });
      throw new HttpError(
        timedOut ? 'timeout' : `request failed: ${(error as Error)?.message ?? error}`,
        timedOut ? 'timeout' : 'network',
      );
    }
    observe?.({ host: parsed.hostname, status: response.status });
    if (hop === 0) {
      options.onTiming?.({
        host: parsed.hostname,
        ttfbMs: Date.now() - fetchStart,
        queueMs: fetchStart - queuedAt,
        status: response.status,
      });
    }
    const isRedirect = response.status >= 300 && response.status < 400 && response.headers.get('location');
    if (isRedirect && options.redirects !== false) {
      await response.body?.cancel().catch(() => {});
      return { redirect: new URL(response.headers.get('location')!, url).href };
    }
    try {
      if (options.headersOnly) await response.body?.cancel().catch(() => {});
      const body = options.headersOnly
        ? new Uint8Array()
        : await readBody(response, options.maxBytes ?? DEFAULT_MAX_BYTES);
      return {
        response: {
          status: response.status,
          url,
          headers: response.headers,
          body,
          text: () => new TextDecoder().decode(body),
        },
      };
    } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(
        timeout.aborted ? 'timeout' : `body read failed: ${(error as Error)?.message}`,
        timeout.aborted ? 'timeout' : 'network',
      );
    }
  }

  /** Follows the redirects; every hop is a request of its own and passes the limiter (and the request ledger) on its own. */
  async function followed(
    startUrl: string,
    options: RequestOptions,
    queuedAt: number,
  ): Promise<HttpResponse> {
    let url = startUrl;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const at = url;
      const run = () => single(at, hop, options, queuedAt);
      // A hop after the first goes before the waiting new work: the request is already under way (and counted).
      const limit = hop > 0 ? (options.limiter?.priority ?? options.limiter) : options.limiter;
      const result = await (limit ? limit(run) : run());
      if ('response' in result) return result.response;
      url = result.redirect;
    }
    throw new HttpError('too many redirects', 'invalid');
  }

  const get = async (url: string, options: RequestOptions = {}): Promise<HttpResponse> => {
    const queuedAt = Date.now();
    const once = () => followed(url, options, queuedAt);
    const first = await once();
    // Cloudflare answers a bot-looking client with a challenge page (429/403/503 + `cf-mitigated`): that is not a
    // blip to retry but a reason to stay away for a long time, doubling on every further strike.
    const cloudflareHtml =
      [403, 429, 503].includes(first.status) &&
      /cloudflare/i.test(first.headers.get('server') ?? '') &&
      /text\/html/i.test(first.headers.get('content-type') ?? '');
    if ((first.headers.get('cf-mitigated') || cloudflareHtml) && options.limiter?.strike) {
      const pause = options.limiter.strike(10 * 60_000, 2 * 3600_000);
      throw new HttpError(
        `blocked by a Cloudflare challenge (HTTP ${first.status}); paused for ${Math.round(pause / 60_000)} min`,
        'blocked',
        first.status,
      );
    }
    if (first.status >= 200 && first.status < 300) options.limiter?.settle?.();
    if (first.status === 429 && options.limiter?.pause) {
      // A long Retry-After (a ban, not a blip): the whole host stays quiet for that long and new jobs fail at once.
      const seconds = Number(first.headers.get('Retry-After'));
      if (Number.isFinite(seconds) && seconds > 60) {
        const pause = Math.min(seconds, 3600) * 1000;
        options.limiter.pause(pause);
        throw new HttpError(
          `rate limited (HTTP 429, Retry-After ${seconds} s); paused for ${Math.round(pause / 60_000)} min`,
          'blocked',
          429,
        );
      }
    }
    if (first.status !== 429 || options.retry429 === false) return first;
    const pausable = !!options.limiter && 'backoff' in options.limiter;
    // A limited host pauses as a whole (up to 30 s, 10 s without a Retry-After); a single request just waits.
    const delay = pausable ? retryDelay(first.headers, 30_000, 10_000) : retryDelay(first.headers);
    if (pausable) {
      // The whole host pauses (every queued job), then this request goes through the queue again.
      (options.limiter as { backoff: (ms: number) => void }).backoff(delay);
    } else {
      await wait(delay);
    }
    return once();
  };

  const getText = async (url: string, options?: RequestOptions) => {
    const res = await get(url, options);
    if (res.status === 404 || res.status === 410) return null;
    if (res.status < 200 || res.status >= 300)
      throw new HttpError(`HTTP ${res.status}`, 'status', res.status);
    return res.text();
  };

  return {
    get,
    getText,
    async getJson<T>(url: string, options: RequestOptions = {}) {
      const text = await getText(url, {
        ...options,
        headers: { Accept: 'application/json', ...options.headers },
      });
      if (text === null) return null;
      try {
        return JSON.parse(text) as T;
      } catch {
        throw new HttpError('invalid JSON', 'invalid');
      }
    },
  };
}

export function decodeHtml(value: string): string {
  const entities: Record<string, string> = {
    amp: '&',
    quot: '"',
    apos: "'",
    lt: '<',
    gt: '>',
    nbsp: ' ',
    '#39': "'",
    '#38': '&',
  };
  return value.replace(
    /&(amp|quot|apos|lt|gt|nbsp|#39|#38);/g,
    (_, entity: string) => entities[entity] ?? '',
  );
}

export function httpsUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** The same `Http`, reporting the first-byte timing of every request to `report`. */
export function withTiming(http: Http, report: NonNullable<RequestOptions['onTiming']>): Http {
  const add = (options: RequestOptions = {}): RequestOptions => ({ ...options, onTiming: report });
  return {
    get: (url, options) => http.get(url, add(options)),
    getText: (url, options) => http.getText(url, add(options)),
    getJson: (url, options) => http.getJson(url, add(options)),
  };
}
