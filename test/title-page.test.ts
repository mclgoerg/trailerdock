import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { openDb } from '../src/db/index.js';
import type { AudioInfo, Candidate } from '../src/providers/types.js';
import { candidateKey, NO_PLACE_REASON } from '../src/selection/curation.js';
import { selectTrailers, type SelectionSettings } from '../src/selection/select.js';
import { createTitleMarks, MAX_MARKS } from '../src/title-marks.js';
import {
  createTitleOverrides,
  NO_OVERRIDES,
  overridesHash,
  type TitleOverrides,
} from '../src/title-overrides.js';
import { createTitlePage, foundTrailers, NOT_ASKED_REASON } from '../src/title-page.js';
import { DEFAULT_SETTINGS } from '../src/settings/schema.js';
import {
  ALL_HIDDEN,
  dateSpan,
  nextCheck,
  nothingFound,
  plainReason,
  shortDate,
} from '../web/src/lib/title.js';
import { createApiHarness } from './helpers/config-api.js';

const base: SelectionSettings = {
  preferredLanguage: 'de-DE',
  fallbackLanguages: ['en'],
  fallbackEnabled: true,
  preferredQuality: 1080,
  maxTrailers: 3,
};

let seq = 0;
function cand(partial: Partial<Candidate> = {}): Candidate {
  seq += 1;
  return {
    id: `c${seq}`,
    providerId: 'webedia',
    sourceLabel: 'Filmstarts',
    kind: 'trailer',
    url: `https://cdn.example/${seq}.mp4`,
    container: 'mp4',
    audio: [{ lang: 'de', evidence: 'label' }],
    ...partial,
  };
}
const audio = (lang: string, evidence: AudioInfo['evidence'] = 'label'): AudioInfo[] => [{ lang, evidence }];
const use = (...c: Candidate[]): TitleOverrides => ({ ...NO_OVERRIDES, use: c.map(candidateKey) });
const ids = (r: ReturnType<typeof selectTrailers>) => r.selected.map((s) => s.candidate.id);

describe('use it anyway: selection', () => {
  it('brings back a dropped trailer behind the regular ones, with its own language', () => {
    const [de, en, fr] = [cand(), cand({ audio: audio('en') }), cand({ audio: audio('fr') })];
    const r = selectTrailers([en, de, fr], base, 'movie', use(fr, en));
    expect(ids(r)).toEqual([de.id, fr.id, en.id]);
    expect(r.selected.map((s) => s.language)).toEqual(['de-DE', 'fr', 'en']);
    expect(r.selected[1]).toMatchObject({ n: 2, note: 'used anyway', fallback: true });
    // what the rules chose decides the class, not what was added behind it
    expect(r.resultClass).toBe('preferred');
    expect(r.decisions[2]!.result).toMatchObject({ decision: 'selected', n: 2 });
  });

  it('takes the last place of a full list, and the newest marks win over the cap', () => {
    const own = [cand(), cand(), cand()];
    const [a, b, c, d] = ['fr', 'es', 'it', 'nl'].map((l) => cand({ audio: audio(l) }));
    const all = [...own, a!, b!, c!, d!];
    const one = selectTrailers(all, base, 'movie', use(a!));
    expect(ids(one)).toEqual([own[0]!.id, own[1]!.id, a!.id]);
    expect(one.decisions[2]!.result).toMatchObject({
      decision: 'dropped',
      reason: expect.stringMatching(/you added/),
    });
    expect(ids(selectTrailers(all, base, 'movie', use(a!, b!, c!, d!)))).toEqual([own[0]!.id, c!.id, d!.id]);
  });

  it('a pinned trailer goes first, also a used one, and keeps its place in a full list', () => {
    const own = [cand(), cand(), cand()];
    const [fr, es] = [cand({ audio: audio('fr') }), cand({ audio: audio('es') })];
    const all = [...own, fr, es];
    const pinned = selectTrailers(all, base, 'movie', { ...use(fr), pin: candidateKey(fr) });
    expect(ids(pinned)).toEqual([fr.id, own[0]!.id, own[1]!.id]);
    const other = selectTrailers(all, { ...base, maxTrailers: 2 }, 'movie', {
      ...use(fr, es),
      pin: candidateKey(own[2]!),
    });
    expect(ids(other)).toEqual([own[2]!.id, es.id]);
    expect(other.decisions[3]!.result).toEqual({ decision: 'dropped', reason: NO_PLACE_REASON });
  });

  it('never displaces the first regular trailer: a mark without a place says so', () => {
    const de = cand();
    const fr = cand({ audio: audio('fr') });
    const one = { ...base, maxTrailers: 1 };
    const r = selectTrailers([de, fr], one, 'movie', use(fr));
    expect(ids(r)).toEqual([de.id]);
    expect(r.decisions[1]!.result).toEqual({ decision: 'dropped', reason: NO_PLACE_REASON });
    // with no regular trailer the marks may fill the whole list
    expect(ids(selectTrailers([fr], { ...one, fallbackEnabled: false }, 'movie', use(fr)))).toEqual([fr.id]);
    // the oldest of more marks than places
    const marks = ['fr', 'es', 'it'].map((l) => cand({ audio: audio(l) }));
    const full = selectTrailers([de, ...marks], base, 'movie', use(...marks));
    expect(ids(full)).toEqual([de.id, marks[1]!.id, marks[2]!.id]);
    expect(full.decisions[1]!.result).toEqual({ decision: 'dropped', reason: NO_PLACE_REASON });
    const found = foundTrailers(
      [de, fr, { ...fr, id: 'copy' }],
      { ...DEFAULT_SETTINGS, preferredLanguage: 'de-DE', maxTrailers: 1 },
      'movie',
      use(fr),
    );
    expect(found).toMatchObject([{ used: true, reason: NO_PLACE_REASON }]);
    expect(plainReason(NO_PLACE_REASON, 'fr')).toMatch(/list is full\. Hide one/);
  });

  it('takes the copy of a file whose label counts, like a pin', () => {
    const vague = cand({ providerId: 'trailerio', audio: audio('und', 'unknown') });
    const stated = { ...vague, id: 'stated', providerId: 'webedia', audio: audio('en') };
    const r = selectTrailers([cand(), vague, stated], base, 'movie', use(vague));
    expect(r.selected.at(-1)).toMatchObject({ language: 'en', candidate: { id: 'stated' } });
  });

  it('hide wins over use, and a trailer without a direct URL stays out', () => {
    const de = cand();
    const fr = cand({ audio: audio('fr') });
    const youtube = cand({ url: undefined, ytId: 'abc' });
    expect(ids(selectTrailers([de, fr], base, 'movie', { ...use(fr), hidden: [candidateKey(fr)] }))).toEqual([
      de.id,
    ]);
    expect(ids(selectTrailers([de, youtube], base, 'movie', use(youtube)))).toEqual([de.id]);
  });

  it('a trailer of unknown language alone answers as language unknown, one in another language as fallback', () => {
    const unknown = cand({ audio: audio('und', 'unknown') });
    const r = selectTrailers([unknown], base, 'movie', use(unknown));
    expect(r.resultClass).toBe('language-unknown');
    expect(r.selected[0]).toMatchObject({ language: '??', evidence: 'unknown' });
    const fr = cand({ audio: audio('fr') });
    expect(selectTrailers([fr], base, 'movie', use(fr)).resultClass).toBe('fallback');
  });

  it('keeps the season of an added series trailer', () => {
    const s1 = cand({ title: 'Show Staffel 1 Trailer' });
    const s2 = cand({ title: 'Show Staffel 2 Trailer', audio: audio('und', 'unknown') });
    const r = selectTrailers([s1, s2], { ...base, maxTrailersSeries: 8 }, 'series', use(s2));
    expect(r.selected.map((s) => s.label.season)).toEqual([1, 2]);
  });

  it('without a mark the hash is what it was, so nothing is rebuilt on deploy', () => {
    expect(overridesHash(NO_OVERRIDES)).toBe('');
    const before = createHash('sha1')
      .update(JSON.stringify(['k1:a', ['k1:b'], false]))
      .digest('hex')
      .slice(0, 8);
    expect(overridesHash({ pin: 'k1:a', hidden: ['k1:b'], allowUnknown: false })).toBe(before);
    expect(overridesHash({ ...NO_OVERRIDES, use: ['k1:a'] })).not.toBe('');
    expect(overridesHash({ ...NO_OVERRIDES, use: ['k1:b', 'k1:a'] })).toBe(
      overridesHash({ ...NO_OVERRIDES, use: ['k1:a', 'k1:b'] }),
    );
  });
});

describe('the marks store', () => {
  it('stores all three marks and hands each to the overrides', () => {
    const db = openDb(':memory:');
    const marks = createTitleMarks(db);
    const overrides = createTitleOverrides(db);
    marks.set('p', 'tt1', 'movie', 'k1:a', 'wrong-language', 1);
    marks.set('p', 'tt1', 'movie', 'k1:b', 'wrong-title', 2);
    expect(overrides.get('p', 'tt1', 'movie')).toEqual({
      ...NO_OVERRIDES,
      wrongLanguage: ['k1:a'],
      wrongTitle: ['k1:b'],
    });
    marks.set('p', 'tt1', 'movie', 'k1:a', 'use', 3);
    marks.set('p', 'tt1', 'movie', 'k1:a', 'use', 4);
    expect(marks.list('p', 'tt1', 'movie').map((m) => m.mark)).toEqual([
      'wrong-language',
      'wrong-title',
      'use',
    ]);
    expect(overrides.get('p', 'tt1', 'movie').use).toEqual(['k1:a']);
    marks.remove('p', 'tt1', 'movie', 'k1:a', 'use');
    marks.remove('p', 'tt1', 'movie', 'k1:a', 'wrong-language');
    marks.remove('p', 'tt1', 'movie', 'k1:b', 'wrong-title');
    expect(overrides.get('p', 'tt1', 'movie')).toBe(NO_OVERRIDES);
    overrides.dropProfile('p');
    expect(marks.list('p', 'tt1', 'movie')).toEqual([]);
  });

  it('refuses a mark over the limit', () => {
    const marks = createTitleMarks(openDb(':memory:'));
    for (let i = 0; i < MAX_MARKS; i += 1)
      expect(marks.set('p', 'tt1', 'movie', `k1:${i}`, 'use')).toBe(true);
    expect(marks.set('p', 'tt1', 'movie', 'k1:more', 'use')).toBe(false);
    expect(marks.set('p', 'tt1', 'movie', 'k1:0', 'use')).toBe(true);
  });
});

describe('found, not used', () => {
  const settings = { ...DEFAULT_SETTINGS, preferredLanguage: 'de-DE', fallbackEnabled: false };

  it('lists each unserved file once with its reason, marked ones too, but not the hidden', () => {
    const de = cand();
    const en = cand({ audio: audio('en') });
    const copy = { ...en, id: 'copy', providerId: 'plex' };
    const youtube = cand({ url: undefined, ytId: 'abc' });
    const hidden = cand({ audio: audio('fr') });
    const found = foundTrailers([de, en, copy, youtube, hidden], settings, 'movie', {
      ...NO_OVERRIDES,
      hidden: [candidateKey(hidden)],
    });
    expect(found.map((f) => [f.key, f.language, f.playable, f.used])).toEqual([
      [candidateKey(en), 'en', true, false],
      [candidateKey(youtube), 'de', false, false],
    ]);
    expect(found[0]!.reason).toMatch(/fallback language|not wanted/);
    const after = foundTrailers([de, en, copy, youtube], settings, 'movie', use(en));
    expect(after[0]).toMatchObject({ key: candidateKey(en), used: true, reason: null });
  });

  it('keeps a mark whose trailer is gone, so it can be taken back', () => {
    const found = foundTrailers([], settings, 'movie', { ...NO_OVERRIDES, use: ['k1:gone'] });
    expect(found).toMatchObject([{ key: 'k1:gone', used: true, gone: true }]);
  });

  it('names a marked trailer whose source is not asked now instead of calling it gone', () => {
    const off = cand({ title: 'Apple trailer', sourceLabel: 'Apple TV' });
    const found = foundTrailers([], settings, 'movie', use(off), [off]);
    expect(found).toMatchObject([
      {
        key: candidateKey(off),
        title: 'Apple trailer',
        source: 'Apple TV',
        used: true,
        reason: NOT_ASKED_REASON,
      },
    ]);
    expect(found[0]!.gone).toBeUndefined();
    expect(plainReason(NOT_ASKED_REASON, 'de')).toMatch(/source is off or was asked for other languages/);
  });
});

type TitleInfo = ReturnType<ReturnType<typeof createTitlePage>['get']>;

const t = createApiHarness();
afterEach(t.close);

describe('the title page API', { timeout: 20_000 }, () => {
  const ID = 'tt33764258';
  async function open() {
    const world = await t.open();
    await world.services.ids(ID, 'movie');
    await t.meta(ID);
    await t.api('PUT', `/api/profiles/${world.profileId}`, {
      settings: { ...world.services.profiles.get(world.profileId)!.settings, maxTrailers: 2 },
    });
    await world.services.index!.deliver();
    await world.services.scheduler.drain();
    await t.meta(ID);
    await world.services.index!.deliver();
    return world;
  }
  const page = async () => (await t.api('GET', `/api/title/movie/${ID}`)).body as TitleInfo;
  const names = async () => (await t.meta(ID)).meta.trailerStreams.map((s) => s.title);

  it('shows the facts and the unused trailers, and a mark rebuilds that answer and can be undone', async () => {
    const world = await open();
    const info = await page();
    expect(info).toMatchObject({ imdbId: ID, indexed: true, profileId: world.profileId });
    expect(info.facts.requests).toBeGreaterThan(0);
    expect(info.facts.indexedSince).toBeGreaterThan(0);
    expect(info.requests.length).toBeGreaterThan(0);
    const spare = info.found.find((f) => f.playable)!;
    expect(spare.reason).toBeTruthy();

    const before = await names();
    const calls = world.fake.calls.length;
    const marks = `/api/title-marks/${world.profileId}/movie/${ID}`;
    expect((await t.api('PUT', marks, { key: spare.key, mark: 'use' })).res.statusCode).toBe(204);
    await world.services.index!.deliver();
    const after = await names();
    expect(after).toHaveLength(2);
    expect(after[0]).toBe(before[0]);
    expect((await page()).found.find((f) => f.key === spare.key)).toMatchObject({ used: true, reason: null });
    const served = (await t.api('GET', `/api/answers/movie/${ID}`)).body as {
      current: boolean;
      items: { key?: string }[];
    };
    expect(served.current).toBe(true);
    expect(served.items.at(-1)!.key).toBe(spare.key);
    const preview = (await t.api('POST', '/api/preview', { imdbId: ID, type: 'movie' })).body as {
      items: string[];
    };
    expect(preview.items).toEqual(after);

    expect((await t.api('DELETE', `${marks}?key=${spare.key}&mark=use`)).res.statusCode).toBe(204);
    await world.services.index!.deliver();
    expect(await names()).toEqual(before);
    expect(world.fake.calls.length).toBe(calls);
  });

  it('a mark whose message was lost is applied by the reconcile at start', async () => {
    const world = await open();
    const spare = (await page()).found.find((f) => f.playable)!;
    createTitleMarks(world.services.db).set(world.profileId, ID, 'movie', spare.key, 'use');
    expect(world.services.index!.indexer!.reconcileOverrides()).toBe(1);
    expect(world.services.index!.indexer!.reconcileOverrides()).toBe(0);
  });

  it('refuses what is not a playable trailer and needs the CSRF header', async () => {
    const world = await open();
    const marks = `/api/title-marks/${world.profileId}/movie/${ID}`;
    const unknownKey = 'k1:00000000000000000000';
    const playable = (await page()).found.find((f) => f.playable)!.key;
    expect((await t.api('PUT', marks, { key: unknownKey, mark: 'use' })).res.statusCode).toBe(400);
    expect((await t.api('PUT', marks, { key: unknownKey, mark: 'love' })).res.statusCode).toBe(400);
    const noCsrf = await world.app.inject({
      method: 'PUT',
      url: marks,
      payload: { key: playable, mark: 'use' },
    });
    expect(noCsrf.statusCode).toBe(403);
    expect((await t.api('GET', `/api/title/movie/${ID}?profile=nope`)).res.statusCode).toBe(404);
  });

  it('says when a title is not indexed, and Refresh now asks the sources for this profile', async () => {
    const world = await t.open();
    const info = await page();
    expect(info).toMatchObject({ indexed: false, found: [], requests: [] });
    const res = await t.api('POST', `/api/title/movie/${ID}/refresh`, { profileId: world.profileId });
    expect(res.res.statusCode).toBe(202);
    expect((await page()).facts.queued).toBe(true);
    await world.services.scheduler.drain();
    expect((await page()).indexed).toBe(true);
  });
});

describe('title page helpers', () => {
  it('does not claim there is nothing when the person hid it', () => {
    expect(ALL_HIDDEN).toBe('You hid every trailer that could be served.');
    expect(nothingFound(true, 0, 2)).toBe('The only trailers that could be listed here are the 2 you hid.');
    expect(nothingFound(true, 1, 1)).toMatch(/or among the one you hid/);
    expect(nothingFound(true, 0, 0)).toBe('The sources have no trailer for this title.');
    expect(nothingFound(false, 0, 0)).toBe('Nothing has been looked up yet.');
  });

  it('puts the selection reasons in plain words', () => {
    expect(plainReason('language unknown (no evidence)', '??')).toBe('No source states the language');
    expect(plainReason('language fr not wanted (wanted: de-DE, en)', 'fr')).toBe(
      'French is not one of your languages',
    );
    expect(plainReason('season 2 has a trailer in de-DE', 'en')).toBe('Season 2 has a trailer in German');
    expect(plainReason('over limit (maxTrailersSeries=8)', 'de')).toBe('The list is full (8 trailers)');
    expect(plainReason('discovery only (YouTube, not directly playable)', '??')).toMatch(/YouTube/);
    expect(plainReason('something new', 'de')).toBe('something new');
  });

  it('formats the dates and says when the next check is', () => {
    const now = Date.parse('2026-12-23T12:00:00Z');
    expect(shortDate('2011-04-17', now)).toBe('17 Apr 2011');
    expect(dateSpan(Date.parse('2026-12-21T01:00:00Z'), Date.parse('2026-12-22T01:00:00Z'), now)).toBe(
      '21 Dec to 22 Dec',
    );
    const facts = { queued: false, nextRefresh: null, freshUntil: null };
    expect(nextCheck(facts, now)).toBe('At the next request');
    expect(nextCheck({ ...facts, queued: true }, now)).toBe('Waiting in line');
    expect(nextCheck({ ...facts, freshUntil: Date.parse('2027-01-04T00:00:00Z') }, now)).toBe(
      'When asked after 4 Jan 2027',
    );
  });
});
