import { afterEach, describe, expect, it, vi } from 'vitest';

// Names under `private.example` resolve to a private address, as a rebinding attacker or a home DNS would answer.
vi.mock('node:dns/promises', () => ({
  lookup: async (host: string) => [
    { address: host.endsWith('private.example') ? '10.0.0.5' : '93.184.216.34', family: 4 },
  ],
}));

import { createAlerts, type AlertTransport } from '../src/alerts.js';
import { catalogRuns } from '../src/catalog-runs.js';
import { loadEnv } from '../src/config/env.js';
import { openDb, type Db } from '../src/db/index.js';
import { clearSecrets } from '../src/log/redact.js';
import { createHttp, publicLookup } from '../src/net/http.js';
import { addressProblem, createNotifications, headerText, wants } from '../src/notify/channels.js';
import {
  answeredSources,
  createTrailerNotices,
  MAX_PER_HOUR,
  type Published,
} from '../src/notify/trailers.js';
import { createWatchedTitles } from '../src/notify/watched.js';
import type { Candidate, TrailerProvider } from '../src/providers/types.js';
import { compareCandidates } from '../src/trailer-events.js';
import { createWatcher } from '../src/watch.js';
import { changeLabel } from '../web/src/lib/activity.js';
import { buildWorld, type World, worldRoutes } from './helpers/world.js';
import { createApiHarness } from './helpers/config-api.js';
import { fakeFetch, type Route } from './helpers/fake-fetch.js';

const TOKEN = '123456:SECRET-bot-token-value';
const NTFY = 'https://ntfy.example/secret-topic-name';
const HOOK = 'https://hooks.example/services/SECRETPATHVALUE';
const SECRETS = [TOKEN, 'SECRET', 'secret-topic-name', 'SECRETPATHVALUE'];

const leaks = (value: unknown) => SECRETS.filter((s) => JSON.stringify(value).includes(s));

afterEach(clearSecrets);

function setup(routes: Route[], env: Record<string, string> = {}, db: Db = openDb(':memory:')) {
  const fake = fakeFetch(routes);
  const parsed = loadEnv({ DATA_DIR: ':memory:', ...env });
  const notifications = createNotifications({ db, http: createHttp(fake.fetch), env: parsed });
  const lines: string[] = [];
  let t = 1_700_000_000_000;
  const alerts = createAlerts(db, () => notifications.transports(), {
    now: () => t,
    maxAttempts: 3,
    log: (l) => lines.push(l),
  });
  return { db, fake, notifications, alerts, lines, tick: (ms: number) => (t += ms) };
}

const ok = () => new Response('', { status: 200 });

describe('channels: what is sent where', () => {
  it('nothing is sent until a channel is set up', async () => {
    const { alerts, fake } = setup([]);
    alerts.raise({ kind: 'provider_down', key: 'a', title: 't', body: 'b' });
    await alerts.flush();
    expect(alerts.last()[0]!.state).toBe('local');
    expect(fake.calls).toEqual([]);
  });

  it('a new channel gets failures and first trailers, the environment bot what it got before', () => {
    expect(
      ['provider_down', 'first_trailer', 'cloudflare', 'catalog_run'].map((k) => wants(k, {}, false)),
    ).toEqual([true, true, false, false]);
    expect(
      ['provider_down', 'first_trailer', 'cloudflare', 'catalog_run'].map((k) => wants(k, {}, true)),
    ).toEqual([true, false, true, false]);
    // A switch a person touched counts for every channel; a watched title has none.
    expect(wants('first_trailer', { first: true }, true)).toBe(true);
    expect(wants('cloudflare', { sources: false }, true)).toBe(true);
    expect(wants('watched_trailer', { sources: false, first: false }, false)).toBe(true);
  });

  it('sends Telegram, ntfy and webhook in their formats', async () => {
    const bodies: [string, RequestInit][] = [];
    const { notifications, alerts } = setup([[/./, (url, init) => (bodies.push([url, init]), ok())]]);
    notifications.save('telegram', { token: TOKEN, chatId: '42' });
    notifications.save('ntfy', { url: NTFY });
    notifications.save('webhook', { url: HOOK });
    alerts.raise({
      kind: 'first_trailer',
      key: 'first:movie:tt1',
      title: 'First trailer: Überfall',
      body: 'x',
    });
    await alerts.flush();
    expect(alerts.last()[0]!.state).toBe('sent');
    const by = (part: string) => bodies.find(([url]) => url.includes(part))![1];
    expect(JSON.parse(by('api.telegram.org').body as string)).toMatchObject({ chat_id: '42' });
    expect(by('ntfy.example').body).toBe('x');
    expect((by('ntfy.example').headers as Record<string, string>)['Title']).toBe(
      headerText('First trailer: Überfall'),
    );
    expect(JSON.parse(by('hooks.example').body as string)).toMatchObject({
      event: 'first_trailer',
      key: 'first:movie:tt1',
      message: 'x',
    });
  });

  it('a failing channel does not stop the others, and a retry goes only to the one that failed', async () => {
    let down = true;
    const { notifications, alerts, fake, tick } = setup([
      [/ntfy\.example/, () => new Response('', { status: down ? 500 : 200 })],
      [/hooks\.example/, ok],
    ]);
    notifications.save('ntfy', { url: NTFY });
    notifications.save('webhook', { url: HOOK });
    alerts.raise({ kind: 'provider_down', key: 'a', title: 't', body: 'b' });
    await alerts.flush();
    expect(alerts.last()[0]).toMatchObject({ state: 'pending', lastError: 'ntfy: HTTP 500' });
    down = false;
    tick(60_000);
    await alerts.flush();
    expect(alerts.last()[0]!.state).toBe('sent');
    expect(fake.calls.filter((u) => u === HOOK)).toHaveLength(1);
    expect(fake.calls.filter((u) => u === NTFY)).toHaveLength(2);
  });

  it('records a channel that worked before a slower one is done', async () => {
    let release = () => {};
    const slow = new Promise<void>((resolve) => (release = resolve));
    const { notifications, alerts, db } = setup([
      [/ntfy\.example/, ok],
      [/hooks\.example/, async () => (await slow, ok())],
    ]);
    notifications.save('ntfy', { url: NTFY });
    notifications.save('webhook', { url: HOOK });
    alerts.raise({ kind: 'provider_down', key: 'a', title: 't', body: 'b' });
    const flushing = alerts.flush();
    await new Promise((resolve) => setTimeout(resolve, 20));
    const row = db.prepare('SELECT delivery FROM alerts').get() as { delivery: string };
    expect(JSON.parse(row.delivery).done).toEqual(['ntfy']);
    release();
    await flushing;
    expect(alerts.last()[0]!.state).toBe('sent');
  });

  it('says that the environment bot gets no first trailers while the switch shows on', () => {
    const { notifications } = setup([], { TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: '42' });
    expect(notifications.view().envWithoutFirst).toBe(false);
    notifications.save('ntfy', { url: NTFY });
    expect(notifications.view().envWithoutFirst).toBe(true);
    notifications.setEvents({ first: true });
    expect(notifications.view().envWithoutFirst).toBe(false);
  });

  it('no secret reaches the view, the alert row, the log or an error text', async () => {
    const thrower = () => {
      throw new TypeError(`fetch failed for ${NTFY} ${HOOK} bot${TOKEN}`);
    };
    const { notifications, alerts, lines, db } = setup([[/./, thrower]]);
    notifications.save('telegram', { token: TOKEN, chatId: '42' });
    notifications.save('ntfy', { url: NTFY });
    notifications.save('webhook', { url: HOOK });
    const test = await alerts.sendTest();
    expect(test.results.map((r) => [r.ok, r.error])).toEqual([
      [false, 'connection failed'],
      [false, 'connection failed'],
      [false, 'connection failed'],
    ]);
    expect(test.state).toBe('failed');
    expect(leaks([test, lines, alerts.last(), notifications.view()])).toEqual([]);
    expect(leaks(db.prepare('SELECT * FROM alerts').all())).toEqual([]);
    expect(notifications.view().channels).toEqual([
      { id: 'telegram', set: true, source: 'ui' },
      { id: 'ntfy', set: true, source: 'ui', host: 'ntfy.example' },
      { id: 'webhook', set: true, source: 'ui', host: 'hooks.example' },
    ]);
  });

  it('the environment bot is shown as set by the environment and keeps its short pauses', async () => {
    const { notifications, alerts, fake } = setup([[/api\.telegram\.org/, ok]], {
      TELEGRAM_BOT_TOKEN: TOKEN,
      TELEGRAM_CHAT_ID: '42',
    });
    expect(notifications.view()).toMatchObject({
      channels: [{ id: 'telegram', set: true, source: 'env' }, { set: false }, { set: false }],
      events: { sources: true, first: false, pauses: true },
    });
    alerts.raise({ kind: 'cloudflare', key: 'a', title: 't', body: 'b' });
    alerts.raise({ kind: 'first_trailer', key: 'b', title: 't', body: 'b' });
    await alerts.flush();
    expect(fake.calls).toHaveLength(1);
  });
});

describe('channels: outbound checks', () => {
  it('refuses private and plain-http addresses unless the host is listed', () => {
    for (const url of [
      'http://ntfy.example/t',
      'https://127.0.0.1/t',
      'https://[::1]/t',
      'https://169.254.169.254/latest',
      'https://nas.local/t',
      'https://user:pw@ntfy.example/t',
      'file:///etc/passwd',
      'nonsense',
    ])
      expect(addressProblem(url, []), url).toBeDefined();
    expect(addressProblem('https://ntfy.example/t', [])).toBeUndefined();
    expect(addressProblem('http://192.168.1.10:8080/t', ['192.168.1.10'])).toBeUndefined();
    expect(addressProblem('http://ntfy/t', ['ntfy'])).toBeUndefined();
  });

  it('pins the lookup for every unlisted host, and a name that resolves privately is refused', async () => {
    const dispatchers: unknown[] = [];
    const { notifications, alerts } = setup(
      [[/./, (_u, init) => (dispatchers.push((init as { dispatcher?: unknown }).dispatcher), ok())]],
      { OUTBOUND_ALLOWED_PRIVATE_HOSTS: 'ntfy.private.example' },
    );
    notifications.save('webhook', { url: HOOK });
    notifications.save('ntfy', { url: 'http://ntfy.private.example/t' });
    await alerts.sendTest();
    expect(dispatchers.filter(Boolean)).toHaveLength(1);
    const error = await new Promise<Error | null>((resolve) =>
      publicLookup('hooks.private.example', {}, (err) => resolve(err)),
    );
    expect(error).toMatchObject({ kind: 'blocked' });
  });

  it('does not follow a redirect (to a private address or anywhere else)', async () => {
    const { notifications, alerts, fake } = setup([
      [/hooks\.example/, new Response('', { status: 307, headers: { location: 'https://10.0.0.5/x' } })],
    ]);
    notifications.save('webhook', { url: HOOK });
    const test = await alerts.sendTest();
    expect(test.results).toEqual([{ channel: 'webhook', ok: false, error: 'HTTP 307' }]);
    expect(fake.calls).toEqual([HOOK]);
  });

  it('a private literal stored from elsewhere is still refused when sending', async () => {
    const { notifications, alerts, fake } = setup([]);
    notifications.save('webhook', { url: 'https://10.0.0.5/x' });
    const test = await alerts.sendTest();
    expect(test.results[0]!.error).toBe('address refused');
    expect(fake.calls).toEqual([]);
  });
});

describe('trailer notices', () => {
  const published = (over: Partial<Published> = {}): Published => ({
    profileId: 'p',
    imdbId: 'tt1',
    type: 'movie',
    before: { fingerprint: 'f', trailers: 0, overrides: '' },
    fingerprint: 'f',
    overrides: '',
    keys: ['k1'],
    names: ['Trailer · DE · Apple TV'],
    title: 'A title',
    year: '2026',
    known: [true, true, true],
    ...over,
  });

  function notices(asked = 1) {
    const db = openDb(':memory:');
    const insert = db.prepare(
      "INSERT INTO idx_titles (imdb_id, type, first_seen, requests) VALUES (?, 'movie', 0, ?)",
    );
    for (let i = 1; i <= 40; i += 1) insert.run(`tt${i}`, asked);
    const alerts = createAlerts(db, [{ name: 'x', send: async () => {} } satisfies AlertTransport]);
    const n = createTrailerNotices(db, alerts, 'https://td.example/');
    const raised = () => alerts.last(100).filter((a) => a.kind.endsWith('_trailer'));
    return { db, alerts, n, raised };
  }

  it('tells the first trailer of an asked title once', () => {
    const { n, raised } = notices();
    n.published(published());
    n.published(published());
    expect(raised()).toHaveLength(1);
    expect(raised()[0]).toMatchObject({ kind: 'first_trailer', title: 'First trailer: A title (2026)' });
    expect(raised()[0]!.body).toContain('https://td.example/title/movie/tt1');
  });

  it('stays silent for settings, format and override changes, rebuilds and titles nobody asked for', () => {
    const { n, raised } = notices();
    n.published(published({ before: { fingerprint: 'old', trailers: 0, overrides: '' } }));
    n.published(published({ overrides: 'o1' }));
    n.published(published({ before: { fingerprint: 'f', trailers: 0, overrides: 'o1' } }));
    n.published(published({ known: [false] }));
    n.published(published({ before: undefined }));
    n.published(published({ before: { fingerprint: 'f', trailers: 1, overrides: '' } }));
    n.published(published({ keys: [], names: [] }));
    expect(raised()).toEqual([]);
    const seeded = notices(0);
    seeded.n.published(published());
    expect(seeded.raised()).toEqual([]);
  });

  it('a watched title tells every new trailer, under the same exclusions', () => {
    const { db, n, raised } = notices(0);
    const watched = createWatchedTitles(db);
    watched.watch('p', 'tt1', 'movie', ['k1']);
    const next = (keys: string[], over: Partial<Published> = {}) =>
      n.published(
        published({
          before: { fingerprint: 'f', trailers: 1, overrides: '' },
          keys,
          names: keys,
          ...over,
        }),
      );
    next(['k1']);
    // A settings change brings k2: it is remembered, not told, also not at the next fetch.
    next(['k1', 'k2'], { fingerprint: 'g' });
    next(['k1', 'k2']);
    expect(raised()).toEqual([]);
    next(['k1', 'k2', 'k3']);
    expect(raised()).toHaveLength(1);
    expect(raised()[0]).toMatchObject({ kind: 'watched_trailer' });
    expect(raised()[0]!.body).toMatch(/^k3\n/);
    expect(watched.seen('p', 'tt1', 'movie')).toEqual(['k1', 'k2', 'k3']);
  });

  it(`sends at most ${MAX_PER_HOUR} an hour, one summary, and keeps the rest on the page`, () => {
    const { n, raised } = notices();
    for (let i = 1; i <= 30; i += 1) n.published(published({ imdbId: `tt${i}` }));
    const sent = raised().filter((a) => a.state === 'pending');
    expect(sent).toHaveLength(MAX_PER_HOUR + 1);
    expect(sent.filter((a) => a.key === 'trailers_held')).toHaveLength(1);
    expect(raised().filter((a) => a.state === 'local')).toHaveLength(20);
  });
});

describe('notification, watch and activity API', () => {
  const t = createApiHarness();
  afterEach(t.close);

  it('stores channels write-only and validates without echoing what was sent', async () => {
    await t.open();
    expect(
      (await t.api('PUT', '/api/notify/channels/telegram', { token: TOKEN, chatId: '-100123' })).res
        .statusCode,
    ).toBe(204);
    expect((await t.api('PUT', '/api/notify/channels/ntfy', { url: NTFY })).res.statusCode).toBe(204);
    for (const [channel, body] of [
      ['webhook', { url: 'https://10.0.0.1/SECRETPATHVALUE' }],
      ['webhook', { url: 'http://hooks.example/SECRETPATHVALUE' }],
      ['webhook', { url: HOOK, SECRET: 1 }],
      ['telegram', { token: `${TOKEN}/../x`, chatId: '1' }],
    ] as const) {
      const { res, body: answer } = await t.api('PUT', `/api/notify/channels/${channel}`, body);
      expect(res.statusCode).toBe(400);
      expect(leaks(answer)).toEqual([]);
    }
    expect((await t.api('PUT', '/api/notify/events', { pauses: true })).res.statusCode).toBe(204);
    const view = (await t.api('GET', '/api/notify')).body;
    expect(view.events).toEqual({ sources: true, first: true, pauses: true });
    const pages = [
      view,
      (await t.api('GET', '/api/insights?range=7d')).body,
      (await t.api('GET', '/api/activity')).body,
    ];
    expect(leaks(pages)).toEqual([]);
    expect((await t.api('DELETE', '/api/notify/channels/ntfy')).res.statusCode).toBe(204);
    expect((await t.api('GET', '/api/notify')).body.channels[1]).toEqual({
      id: 'ntfy',
      set: false,
      source: null,
    });
    expect((await t.api('PUT', '/api/notify/channels/smtp', {})).res.statusCode).toBe(404);
  });

  it('the environment bot cannot be changed in the UI', async () => {
    await t.open({ TELEGRAM_BOT_TOKEN: TOKEN, TELEGRAM_CHAT_ID: '42' });
    expect(
      (await t.api('PUT', '/api/notify/channels/telegram', { token: TOKEN, chatId: '1' })).res.statusCode,
    ).toBe(409);
    expect((await t.api('DELETE', '/api/notify/channels/telegram')).res.statusCode).toBe(409);
  });

  it('writes need the CSRF header', async () => {
    const world = await t.open();
    const res = await world.app.inject({ method: 'PUT', url: '/api/watch/movie/tt15398776' });
    expect(res.statusCode).toBe(403);
  });

  it('switches watching a title on and off', async () => {
    const world = await t.open();
    const url = `/api/watch/movie/tt15398776?profile=${world.profileId}`;
    expect((await t.api('GET', url)).body).toEqual({ watching: false });
    expect((await t.api('PUT', url)).res.statusCode).toBe(204);
    expect((await t.api('GET', url)).body).toEqual({ watching: true });
    expect((await t.api('DELETE', url)).res.statusCode).toBe(204);
    expect((await t.api('GET', url)).body).toEqual({ watching: false });
    expect((await t.api('GET', '/api/watch/movie/tt15398776?profile=nope')).res.statusCode).toBe(404);
    expect((await t.api('GET', '/api/watch/film/tt15398776')).res.statusCode).toBe(400);
  });

  it('lists alerts and new trailers for Activity', async () => {
    const world = await t.open();
    const { services } = world;
    services.alerts.raise({ kind: 'provider_down', key: 'provider_down:mubi', title: 'down', body: 'b' });
    services.alerts.raise({ kind: 'first_trailer', key: 'first:movie:tt1', title: 'f', body: 'b' });
    services.trailerEvents.record({
      imdbId: 'tt1',
      type: 'movie',
      title: 'A',
      kind: 'new_candidate',
      provider: 'mubi',
      detail: '1 trailer(s) in a wanted language: x',
    });
    const { body } = await t.api('GET', '/api/activity');
    expect(body.alerts.map((a: { key: string }) => a.key)).toEqual(['provider_down:mubi']);
    expect(body.trailers).toMatchObject([{ imdbId: 'tt1', title: 'A', provider: 'mubi' }]);
    expect(body.trailerTotal).toBe(1);
    expect(body.core.length).toBeGreaterThan(0);
  });
});

describe('trailer notices through index()', () => {
  let world: World | undefined;
  afterEach(async () => {
    await world?.app.close();
    world = undefined;
  });

  const ID = 'tt15398776';
  const trailer = (provider: string, n: number): Candidate => ({
    id: `${provider}-${n}`,
    providerId: provider,
    sourceLabel: provider,
    kind: 'trailer',
    url: `https://cdn.example/${provider}-${n}.mp4`,
    container: 'mp4',
    audio: [{ lang: 'de', evidence: 'label' }],
  });

  /** What each stub source has right now; `down`: it fails. */
  async function open(sources: { id: string; fragile?: boolean }[]) {
    const has: Record<string, Candidate[] | 'down'> = {};
    const providers: TrailerProvider[] = sources.map(({ id, fragile }) => ({
      id,
      label: id,
      kind: 'direct',
      fragile,
      standalone: true,
      supports: () => true,
      async fetch() {
        const answer = has[id] ?? [];
        if (answer === 'down') throw new Error('down');
        return answer;
      },
    }));
    world = await buildWorld(
      worldRoutes(),
      { AUTH_DISABLED: 'true' },
      { registry: { providers, info: [] } },
      { settle: false },
    );
    const { services, profileId } = world;
    const enable = (ids: string[]) => {
      const profile = services.profiles.get(profileId)!;
      services.profiles.update(profileId, { ...profile.settings, enabledProviders: ids });
    };
    enable(sources.map((s) => s.id));
    const indexer = services.index!.indexer!;
    /** A fetch as the scheduler runs it: 0 is a person's click, 2 catalogue traffic. */
    const index = async (priority: number) => {
      services.db.exec("DELETE FROM kv WHERE key LIKE 'prov:%'");
      await indexer.index({ profileId, imdbId: ID, type: 'movie', priority });
      indexer.writer.touchTitle(ID, 'movie', Date.now(), 1);
    };
    const told = () => services.alerts.last(50).filter((a) => a.kind.endsWith('_trailer'));
    const watch = () => createWatchedTitles(services.db).watch(profileId, ID, 'movie', []);
    return { has, index, told, watch, enable, indexer, services, profileId };
  }

  for (const watched of [false, true]) {
    const who = watched ? 'a watched title' : 'an asked title';

    it(`${who}: a source that had answered and now has a trailer is news`, async () => {
      const w = await open([{ id: 'mubi' }]);
      await w.index(0);
      if (watched) w.watch();
      w.has['mubi'] = [trailer('mubi', 1)];
      await w.index(0);
      expect(w.told().map((a) => a.kind)).toEqual([watched ? 'watched_trailer' : 'first_trailer']);
    });

    it(`${who}: a source the catalogue fetch skipped tells nothing on its first run`, async () => {
      const w = await open([{ id: 'webedia', fragile: true }, { id: 'mubi' }]);
      await w.index(2);
      if (watched) w.watch();
      w.has['webedia'] = [trailer('webedia', 1)];
      await w.index(0);
      expect(w.told()).toEqual([]);
    });

    it(`${who}: a newly enabled source tells nothing on its first run`, async () => {
      const w = await open([{ id: 'webedia', fragile: true }, { id: 'mubi' }]);
      w.enable(['mubi']);
      await w.index(0);
      if (watched) w.watch();
      w.enable(['mubi', 'webedia']);
      await w.indexer.republishProfile(w.profileId);
      w.has['webedia'] = [trailer('webedia', 1)];
      await w.index(0);
      expect(w.told()).toEqual([]);
    });

    it(`${who}: a source that recovers from an outage tells nothing`, async () => {
      const w = await open([{ id: 'mubi' }]);
      w.has['mubi'] = 'down';
      await w.index(0);
      if (watched) w.watch();
      w.has['mubi'] = [trailer('mubi', 1)];
      await w.index(0);
      expect(w.told()).toEqual([]);
    });
  }

  it('a watched title without an answer takes the first one as its baseline', async () => {
    const w = await open([{ id: 'mubi' }]);
    w.watch();
    w.has['mubi'] = [trailer('mubi', 1)];
    await w.index(0);
    expect(w.told()).toEqual([]);
    w.has['mubi'] = [trailer('mubi', 1), trailer('mubi', 2)];
    await w.index(0);
    expect(w.told()).toHaveLength(1);
  });

  it('a settings change that republishes stays silent', async () => {
    const w = await open([{ id: 'mubi' }]);
    await w.index(0);
    w.has['mubi'] = [trailer('mubi', 1)];
    const profile = w.services.profiles.get(w.profileId)!;
    w.services.profiles.update(w.profileId, { ...profile.settings, maxTrailers: 2 });
    await w.index(0);
    expect(w.told()).toEqual([]);
  });

  it('tells each profile for itself, names it, keeps its id out of the key and forgets it when deleted', async () => {
    const w = await open([{ id: 'mubi' }]);
    const other = w.services.profiles.create('kids', w.services.profiles.get(w.profileId)!.settings);
    await w.index(0);
    w.has['mubi'] = [trailer('mubi', 1)];
    await w.index(0);
    expect(w.told()).toHaveLength(2);
    expect(w.told().some((a) => a.body.startsWith('Profile: kids\n'))).toBe(true);
    expect(w.told().every((a) => !a.key.includes(other.id) && !a.key.includes(w.profileId))).toBe(true);

    createWatchedTitles(w.services.db).watch(other.id, ID, 'movie', []);
    const res = await world!.app.inject({
      method: 'DELETE',
      url: `/api/profiles/${other.id}`,
      headers: { 'x-trailerdock': '1' },
    });
    expect(res.statusCode).toBe(204);
    for (const table of ['watched_titles', 'notified_titles'])
      expect(
        w.services.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE profile_id = ?`).get(other.id),
      ).toEqual({ n: 0 });
  });
});

describe('generic addons', () => {
  it('count as answered per host, so an added addon is not old news', () => {
    const run = (host: string, status: 'ok' | 'failed') => ({
      host,
      status,
      durationMs: 1,
      direct: 0,
      youtube: 0,
    });
    const answered = answeredSources([
      {
        providerId: 'stremio-addon',
        languages: 'de-DE',
        at: 0,
        outcome: {
          status: 'ok',
          partial: true,
          candidates: [],
          durationMs: 1,
          notes: [],
          at: 0,
          addons: [run('a.example', 'ok'), run('b.example', 'failed')],
        },
      },
    ]);
    expect([...answered]).toEqual(['stremio-addon|de-DE|a.example']);
  });

  it('are named in alerts when only one is configured, and in trailer changes', () => {
    const db = openDb(':memory:');
    const alerts = createAlerts(db, []);
    createWatcher({
      alerts,
      insights: { failingFor: () => [{ id: 'stremio-addon', since: 0 }] } as never,
      upstreams: {} as never,
      providerMinutes: 15,
      addonHost: () => 'trailers.example',
    }).tick();
    expect(alerts.last()[0]!.title).toMatch(/^Provider stremio-addon \(trailers\.example\) has been failing/);
    const [change] = compareCandidates(
      [],
      [
        {
          id: '1',
          providerId: 'stremio-addon',
          sourceLabel: 'trailers.example',
          kind: 'trailer',
          url: 'https://cdn.example/1.mp4',
          audio: [{ lang: 'de', evidence: 'label' }],
        },
      ],
      ['de'],
    );
    expect(change).toMatchObject({ source: 'trailers.example' });
    expect(changeLabel({ ...change!, provider: 'stremio-addon' })).toBe('First one from trailers.example');
  });
});

describe('Insights overview counts', () => {
  const t = createApiHarness();
  afterEach(t.close);

  it('splits the published answers into movies and series', async () => {
    const { services, profileId } = await t.open();
    const insert = services.db.prepare(
      "INSERT INTO idx_answers (profile_id, imdb_id, type, fingerprint, body, result, built_at, fresh_until) VALUES (?, ?, ?, 'f', '{}', ?, 0, 0)",
    );
    insert.run(profileId, 'tt1', 'movie', 'preferred');
    insert.run(profileId, 'tt2', 'movie', 'none');
    insert.run(profileId, 'tt3', 'series', 'fallback');
    const { body } = await t.api('GET', '/api/insights?range=7d');
    expect(body.index.byType).toEqual({ movie: { preferred: 1, none: 1 }, series: { fallback: 1 } });
  });
});

describe('catalog runs', () => {
  it('joins hours that follow each other', () => {
    const db = openDb(':memory:');
    const insert = db.prepare('INSERT INTO perf_hour (hour, req_warm, miss_warm) VALUES (?, ?, ?)');
    insert.run('2026-12-20T10', 100, 1);
    insert.run('2026-12-20T11', 50, 0);
    insert.run('2026-12-20T12', 0, 0);
    insert.run('2026-12-21T10', 7, 0);
    expect(catalogRuns(db, 7, Date.parse('2026-12-22T00:00:00Z'))).toEqual([
      { start: '2026-12-20T10', end: '2026-12-20T11', lookups: 150, misses: 1 },
      { start: '2026-12-21T10', end: '2026-12-21T10', lookups: 7, misses: 0 },
    ]);
  });
});
