import { describe, expect, it } from 'vitest';
import { createHttp, HttpError, isPublicAddress, publicLookup } from '../src/net/http.js';
import { fakeFetch } from './helpers/fake-fetch.js';

describe('publicOnly / SSRF guard', () => {
  it('judges IPv4-mapped, NAT64, 6to4 and compatible forms by the embedded IPv4', () => {
    for (const blocked of [
      '127.0.0.1',
      '10.1.2.3',
      '172.31.0.1',
      '192.168.1.1',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '224.0.0.1',
      '240.0.0.1',
      '198.18.0.1',
      '192.0.2.1',
      '::1',
      '::',
      'fe80::1',
      'fd00::1',
      'fc00::1',
      'ff02::1',
      '2001:db8::1',
      '::ffff:127.0.0.1',
      '::ffff:7f00:1',
      '::ffff:10.0.0.1',
      '::ffff:a00:1',
      '::ffff:169.254.169.254',
      '64:ff9b::a00:1',
      '64:ff9b::127.0.0.1',
      '2002:7f00:1::1',
      '2002:0a00:0001::1',
      '::10.0.0.1',
      '[::1]',
    ]) {
      expect(isPublicAddress(blocked), blocked).toBe(false);
    }
    for (const ok of [
      '93.184.216.34',
      '8.8.8.8',
      '1.1.1.1',
      '2606:4700::1111',
      '::ffff:8.8.8.8',
      '64:ff9b::808:808',
      '2002:0808:0808::1',
    ]) {
      expect(isPublicAddress(ok), ok).toBe(true);
    }
    expect(isPublicAddress('not an ip')).toBe(false);
  });

  it('rejects IP literals in every form before connecting', async () => {
    const fake = fakeFetch([]);
    const http = createHttp(fake.fetch);
    for (const host of [
      '127.0.0.1',
      '[::ffff:7f00:1]',
      '[::ffff:10.0.0.1]',
      '[64:ff9b::a00:1]',
      '[::1]',
      'localhost',
      'x.localhost',
      'nas.local',
      'router.lan',
    ]) {
      await expect(http.get(`https://${host}/x`, { publicOnly: true })).rejects.toMatchObject({
        kind: 'blocked',
      });
    }
    expect(fake.calls).toEqual([]);
  });

  it('pins the connection: the pinned lookup refuses non-public answers and is only used with publicOnly', async () => {
    const dispatchers: unknown[] = [];
    const fake = fakeFetch([
      [
        /./,
        (_u, init) => {
          dispatchers.push((init as { dispatcher?: unknown }).dispatcher);
          return 'ok';
        },
      ],
    ]);
    const http = createHttp(fake.fetch);
    await http.get('https://a.example/', {});
    await http.get('https://b.example/', { publicOnly: true });
    expect(dispatchers[0]).toBeUndefined();
    expect(dispatchers[1]).toBeDefined();
    // localhost resolves to a loopback address: the lookup callback fails with a blocked error.
    const error = await new Promise<Error | null>((resolve) =>
      publicLookup('localhost', {}, (err) => resolve(err)),
    );
    expect(error).toBeInstanceOf(HttpError);
    expect((error as HttpError).kind).toBe('blocked');
  });

  it('headersOnly returns the headers without reading the body', async () => {
    const fake = fakeFetch([
      [/./, new Response('body', { status: 200, headers: { 'content-type': 'video/mp4' } })],
    ]);
    const res = await createHttp(fake.fetch).get('https://a.example/x', { headersOnly: true });
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect(res.body.length).toBe(0);
  });

  it('rethrows the pinned lookup refusal unchanged when the fetch wraps it', async () => {
    const blocked = new HttpError('blocked host x', 'blocked');
    const fake = fakeFetch([
      [
        /./,
        () => {
          throw Object.assign(new TypeError('fetch failed'), { cause: blocked });
        },
      ],
    ]);
    await expect(createHttp(fake.fetch).get('https://a.example/', { publicOnly: true })).rejects.toBe(
      blocked,
    );
    const other = fakeFetch([
      [
        /./,
        () => {
          throw Object.assign(new TypeError('fetch failed'), { cause: new Error('ECONNRESET') });
        },
      ],
    ]);
    await expect(createHttp(other.fetch).get('https://a.example/')).rejects.toMatchObject({
      kind: 'network',
    });
  });

  it('blocks IPv4-translated and site-local IPv6', () => {
    for (const blocked of ['::ffff:0:7f00:1', '::ffff:0:a00:1', '::ffff:0:0:0', 'fec0::1', 'feff::1'])
      expect(isPublicAddress(blocked), blocked).toBe(false);
    expect(isPublicAddress('::ffff:0:808:808')).toBe(true);
  });
});
