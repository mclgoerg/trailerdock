import { afterEach, describe, expect, it } from 'vitest';
import { describeItem } from '../src/addon/output.js';
import { buildAnswer, fingerprint } from '../src/answer.js';
import { openDb } from '../src/db/index.js';
import { createGaps } from '../src/gaps.js';
import type { AudioInfo, Candidate } from '../src/providers/types.js';
import { candidateKey } from '../src/selection/curation.js';
import { selectTrailers, type SelectionSettings } from '../src/selection/select.js';
import { DEFAULT_SETTINGS } from '../src/settings/schema.js';
import {
  createTitleOverrides,
  MAX_HIDDEN,
  NO_OVERRIDES,
  overridesHash,
  type TitleOverrides,
} from '../src/title-overrides.js';
import { causeLabel, whySentence } from '../web/src/lib/format.js';
import { handleMessage } from '../src/indexer/client.js';
import { PRIORITY } from '../src/indexer/scheduler.js';
import { stored } from '../src/settings/store.js';
import { coverageShare, preferredShare } from '../web/src/lib/format.js';
import { createApiHarness } from './helpers/config-api.js';

const base: SelectionSettings = {
  preferredLanguage: 'de-DE',
  fallbackLanguages: ['en'],
  fallbackEnabled: false,
  preferredQuality: 1080,
  maxTrailers: 5,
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
const unknownAudio: AudioInfo[] = [{ lang: 'und', evidence: 'unknown' }];
const unknown = (partial: Partial<Candidate> = {}) =>
  cand({ providerId: 'trailerio', sourceLabel: 'IMDb', audio: unknownAudio, ...partial });

const over = (o: Partial<TitleOverrides>): TitleOverrides => ({ ...NO_OVERRIDES, ...o });
const ids = (r: ReturnType<typeof selectTrailers>) => r.selected.map((s) => s.candidate.id);
const decisionOf = (r: ReturnType<typeof selectTrailers>, c: Candidate) =>
  r.decisions.find((d) => d.candidateId === c.id)!.result;

describe('candidate keys', () => {
  it('stay the same when a signed URL is signed again, and when Apple lists the same asset for another storefront', () => {
    const signed = (expires: number, sig: string) =>
      cand({
        providerId: 'trailerio',
        url: `https://imdb-video.media-imdb.com/vi1/clip.mp4?Expires=${expires}&Signature=${sig}&Key-Pair-Id=APKA123`,
      });
    expect(candidateKey(signed(1800000000, 'aaa'))).toBe(candidateKey(signed(1900000000, 'bbb')));
    const apple = (cc: string, l: string) =>
      cand({
        url: `https://play-edge.itunes.apple.com/WebObjects/MZPlay.woa/hls/playlist.m3u8?a=12&id=34&cc=${cc}&l=${l}`,
      });
    expect(candidateKey(apple('DE', 'de'))).toBe(candidateKey(apple('US', 'en')));
  });

  it('differ between files, are the same for the same file from two sources, and are short and plain', () => {
    const a = cand({ url: 'https://cdn.example/a.mp4' });
    const b = cand({ url: 'https://cdn.example/b.mp4' });
    expect(candidateKey(a)).not.toBe(candidateKey(b));
    expect(candidateKey(a)).toBe(candidateKey({ ...a, id: 'other', providerId: 'plex' }));
    expect(candidateKey(cand({ url: 'https://cdn.example/x.mp4?api_key=secret' }))).toMatch(
      /^k1:[0-9a-f]{20}$/,
    );
  });
});

describe('hide and pin', () => {
  it('a hidden trailer never takes part and says why', () => {
    const [a, b, c] = [cand(), cand(), cand()];
    const r = selectTrailers([a, b, c], base, 'movie', over({ hidden: [candidateKey(b)] }));
    expect(ids(r)).toEqual([a.id, c.id]);
    expect(decisionOf(r, b)).toEqual({ decision: 'dropped', reason: 'hidden by you' });
  });

  it('a hidden trailer does not make way for a fallback language either', () => {
    const de = cand();
    const en = cand({ audio: [{ lang: 'en', evidence: 'label' }] });
    const r = selectTrailers(
      [de, en],
      { ...base, fallbackEnabled: true },
      'movie',
      over({ hidden: [candidateKey(de)] }),
    );
    expect(ids(r)).toEqual([en.id]);
    expect(r.resultClass).toBe('fallback');
  });

  it('the pinned trailer goes first', () => {
    const [a, b, c] = [cand(), cand(), cand()];
    const r = selectTrailers([a, b, c], base, 'movie', over({ pin: candidateKey(c) }));
    expect(ids(r)).toEqual([c.id, a.id, b.id]);
    expect(r.selected.map((s) => s.n)).toEqual([1, 2, 3]);
    expect(decisionOf(r, c)).toMatchObject({ decision: 'selected', n: 1, note: 'pinned by you' });
    expect(r.resultClass).toBe('preferred');
  });

  it('a pin brings back a trailer the rules dropped (another language, over the limit) and takes a slot', () => {
    const [a, b] = [cand(), cand()];
    const en = cand({ audio: [{ lang: 'en', evidence: 'label' }] });
    const r = selectTrailers(
      [a, b, en],
      { ...base, maxTrailers: 2 },
      'movie',
      over({ pin: candidateKey(en) }),
    );
    expect(ids(r)).toEqual([en.id, a.id]);
    expect(r.selected[0]).toMatchObject({ fallback: true, language: 'en' });
    expect(decisionOf(r, b)).toMatchObject({
      decision: 'dropped',
      reason: expect.stringMatching(/over limit/),
    });
    // what plays first decides the class, not the rest of the list
    expect(r.resultClass).toBe('fallback');
  });

  it('a pin of a trailer that is only a duplicate by identity selects the one that was kept', () => {
    const a = cand({ url: 'https://cdn.example/same.mp4' });
    const twin = cand({ providerId: 'plex', url: 'https://cdn.example/same.mp4' });
    const b = cand();
    const r = selectTrailers([b, a, twin], base, 'movie', over({ pin: candidateKey(twin) }));
    expect(ids(r)).toEqual([a.id, b.id]);
  });

  it('a pin that is also hidden is hidden; a pin that is not stored or has no file is ignored', () => {
    const [a, b] = [cand(), cand()];
    const tube = cand({ url: undefined, ytId: 'abcdefghijk' });
    expect(
      ids(selectTrailers([a, b], base, 'movie', over({ pin: candidateKey(b), hidden: [candidateKey(b)] }))),
    ).toEqual([a.id]);
    expect(ids(selectTrailers([a, b], base, 'movie', over({ pin: 'k1:00000000000000000000' })))).toEqual([
      a.id,
      b.id,
    ]);
    expect(ids(selectTrailers([a, tube], base, 'movie', over({ pin: candidateKey(tube) })))).toEqual([a.id]);
  });

  it('a series: the pin goes first whatever its season; a full list gives up its last trailer', () => {
    const season = (n: number, lang = 'de') =>
      cand({ title: `Serie - Staffel ${n} Trailer`, audio: [{ lang, evidence: 'label' }] });
    const s1 = season(1);
    const s2 = season(2);
    const s3 = season(3);
    const r = selectTrailers(
      [s1, s2, s3],
      { ...base, maxTrailersSeries: 3 },
      'series',
      over({ pin: candidateKey(s3) }),
    );
    expect(ids(r)).toEqual([s3.id, s1.id, s2.id]);
    const e4 = season(4, 'en');
    const full = selectTrailers(
      [s1, s2, s3, e4],
      { ...base, maxTrailersSeries: 3 },
      'series',
      over({ pin: candidateKey(e4) }),
    );
    expect(ids(full)).toEqual([e4.id, s1.id, s2.id]);
    expect(decisionOf(full, s3)).toMatchObject({
      decision: 'dropped',
      reason: expect.stringMatching(/pinned/),
    });
  });
});

describe('copies of a trailer', () => {
  it('a pinned trailer is never listed twice: its twin by length and language gives way', () => {
    const a = cand({ durationSec: 120, url: 'https://cdn.example/a.mp4' });
    const b = cand({ durationSec: 120, providerId: 'plex', url: 'https://cdn.example/b.mp4' });
    const c = cand({ durationSec: 90 });
    // `b` is a duplicate of `a` and was dropped by the rules; pinning it must not bring `a` back next to it
    const r = selectTrailers([a, b, c], base, 'movie', over({ pin: candidateKey(b) }));
    expect(ids(r)).toEqual([b.id, c.id]);
    expect(decisionOf(r, a)).toMatchObject({
      decision: 'dropped',
      reason: 'duplicate of the pinned trailer',
    });
  });

  it('hiding a file hides its copy from another source (same language and length), not other trailers', () => {
    const a = cand({ durationSec: 120, url: 'https://cdn.example/a.mp4' });
    const b = cand({ durationSec: 120, providerId: 'plex', url: 'https://cdn.example/b.mp4' });
    const other = cand({ durationSec: 95 });
    const english = cand({ durationSec: 120, audio: [{ lang: 'en', evidence: 'label' }] });
    const r = selectTrailers(
      [a, b, other, english],
      { ...base, fallbackEnabled: true },
      'movie',
      over({ hidden: [candidateKey(a)] }),
    );
    expect(ids(r)).toEqual([other.id]);
    expect(decisionOf(r, b)).toEqual({ decision: 'dropped', reason: 'hidden by you' });
  });

  it('a series: another season trailer of the same length is not a copy', () => {
    const s1 = cand({ title: 'Serie - Staffel 1 Trailer', durationSec: 100 });
    const s2 = cand({ title: 'Serie - Staffel 2 Trailer', durationSec: 100 });
    const r = selectTrailers([s1, s2], base, 'series', over({ hidden: [candidateKey(s1)] }));
    expect(ids(r)).toEqual([s2.id]);
  });
});

describe('the unknown-language last resort', () => {
  const on = { ...base, unknownLanguageLastResort: true };

  it('is off by default: nothing to serve stays nothing', () => {
    const r = selectTrailers([unknown()], base, 'movie');
    expect(r.selected).toEqual([]);
    expect(r.resultClass).toBe('none');
  });

  it('offers one trailer whose language no source states, the best by kind, quality and source', () => {
    const low = unknown({ height: 480 });
    const high = unknown({ height: 1080 });
    const teaser = unknown({ kind: 'teaser', height: 1080 });
    const noAudio = unknown({ audio: [], height: 720 });
    const clip = unknown({ kind: 'clip', height: 2160 });
    const r = selectTrailers([low, teaser, noAudio, clip, high], on, 'movie');
    expect(ids(r)).toEqual([high.id]);
    expect(r.resultClass).toBe('language-unknown');
    expect(r.selected[0]).toMatchObject({ evidence: 'unknown', language: '??', fallback: true });
    expect(decisionOf(r, high)).toMatchObject({
      decision: 'selected',
      note: expect.stringMatching(/last resort/),
    });
    // the others keep the reason they always had
    expect(decisionOf(r, low)).toMatchObject({
      decision: 'dropped',
      reason: 'language unknown (no evidence)',
    });
    expect(decisionOf(r, noAudio)).toMatchObject({ decision: 'dropped', reason: 'no language information' });
  });

  it('ranks by source when quality is alike', () => {
    const imdb = unknown({ height: 1080 });
    const apple = unknown({ providerId: 'apple-tv', height: 1080 });
    expect(ids(selectTrailers([imdb, apple], on, 'movie'))).toEqual([apple.id]);
  });

  it('applies only when there is no preferred and no fallback hit', () => {
    const de = cand();
    expect(ids(selectTrailers([unknown(), de], on, 'movie'))).toEqual([de.id]);
    const en = cand({ audio: [{ lang: 'en', evidence: 'label' }] });
    const fallback = selectTrailers([unknown(), en], { ...on, fallbackEnabled: true }, 'movie');
    expect(ids(fallback)).toEqual([en.id]);
    expect(fallback.resultClass).toBe('fallback');
    // a trailer in a language nobody wants, with fallback off: still nothing in a wanted language, so the last resort offers its own
    const u = unknown();
    expect(ids(selectTrailers([en, u], on, 'movie'))).toEqual([u.id]);
  });

  it('never offers a YouTube id, a hidden trailer or a trailer with a stated language', () => {
    const tube = unknown({ url: undefined, ytId: 'abcdefghijk' });
    const french = cand({ audio: [{ lang: 'fr', evidence: 'track' }] });
    const hidden = unknown();
    const r = selectTrailers([tube, french, hidden], on, 'movie', over({ hidden: [candidateKey(hidden)] }));
    expect(r.selected).toEqual([]);
    expect(r.resultClass).toBe('none');
  });

  it('can be allowed for one title when the profile switch is off', () => {
    const u = unknown();
    expect(ids(selectTrailers([u], base, 'movie', over({ allowUnknown: true })))).toEqual([u.id]);
    expect(selectTrailers([u], base, 'movie', over({ allowUnknown: false })).selected).toEqual([]);
  });

  it('a series gets one trailer for the title, never one per season, listed without a season', () => {
    const s1 = unknown({ title: 'Serie - Staffel 1 Trailer', height: 1080 });
    const s2 = unknown({ title: 'Serie - Staffel 2 Trailer', height: 1080 });
    const level = unknown({ title: 'Serie - Trailer', height: 720 });
    const r = selectTrailers([s1, s2, level], on, 'series');
    expect(ids(r)).toEqual([level.id]);
    expect(r.selected[0]!.label.season).toBeUndefined();
    const onlySeasons = selectTrailers([s1, s2], on, 'series');
    expect(onlySeasons.selected).toHaveLength(1);
    expect(onlySeasons.selected[0]!.label.season).toBeUndefined();
    // a series that has a preferred trailer in one season is not filled with unknown ones
    const de = cand({ title: 'Serie - Staffel 1 Trailer' });
    expect(ids(selectTrailers([de, s2], { ...on, fillMissingSeasons: true }, 'series'))).toEqual([de.id]);
  });

  it('a pinned trailer of unknown language is listed as such, and counts as language unknown', () => {
    const u = unknown();
    const de = cand();
    const r = selectTrailers([de, u], base, 'movie', over({ pin: candidateKey(u) }));
    expect(ids(r)).toEqual([u.id, de.id]);
    expect(r.selected[0]).toMatchObject({ language: '??', evidence: 'unknown' });
    expect(r.resultClass).toBe('language-unknown');
    expect(selectTrailers([u], base, 'movie', over({ pin: candidateKey(u) })).resultClass).toBe(
      'language-unknown',
    );
  });
});

describe('the answer', () => {
  const settingsOn = { ...DEFAULT_SETTINGS, preferredLanguage: 'de-DE', unknownLanguageLastResort: true };
  const build = (settings: typeof DEFAULT_SETTINGS, candidates: Candidate[], overrides?: TitleOverrides) =>
    buildAnswer({
      profile: { id: 'p1', name: 'P', settings },
      imdbId: 'tt0000001',
      type: 'movie',
      runs: [
        {
          provider: { id: 'trailerio', label: 'Trailerio', kind: 'direct' },
          languages: ['de-DE'],
          outcome: { status: 'ok', candidates, notes: [], durationMs: 1, at: 1000 } as never,
        },
      ],
      overrides,
      publicUrl: 'https://td.example',
      tokens: { compute: () => 'tok' },
      now: 2000,
    });

  it('names the last-resort trailer with ?? and says "language unknown" as result and reason', () => {
    const built = build(settingsOn, [unknown({ height: 1080 })]);
    expect(built.items.map((i) => i.title)).toEqual(['Trailer · ?? · IMDb']);
    expect(built.items[0]!.description).toContain('language unknown');
    expect(built.result).toBe('language-unknown');
    expect(built.reason).toBe('language_unknown');
    expect(built.record!.log).toMatch(
      /selected #1 direct \?\? \(last resort: no source states the language\)/,
    );
    expect(describeItem(built.items[0]!)).toMatchObject({
      language: '??',
      languageUnknown: true,
      source: 'IMDb',
    });
  });

  it('with the switch off and no title override the answer stays empty, with the reason it always had', () => {
    const built = build({ ...settingsOn, unknownLanguageLastResort: false }, [unknown()]);
    expect(built.items).toEqual([]);
    expect(built.result).toBe('none');
    expect(built.reason).toBe('only_other_languages');
  });

  it('the setting and the title overrides change what is published, so a profile change republishes', () => {
    const [a, b] = [
      fingerprint(DEFAULT_SETTINGS, 'https://td.example'),
      fingerprint(settingsOn, 'https://td.example'),
    ];
    expect(a).not.toBe(
      fingerprint({ ...DEFAULT_SETTINGS, unknownLanguageLastResort: true }, 'https://td.example'),
    );
    expect(a).not.toBe(b);
    expect(overridesHash(NO_OVERRIDES)).toBe('');
    expect(overridesHash(over({ pin: 'k1:a' }))).not.toBe(overridesHash(over({ pin: 'k1:b' })));
    expect(overridesHash(over({ hidden: ['k1:a', 'k1:b'] }))).toBe(
      overridesHash(over({ hidden: ['k1:b', 'k1:a'] })),
    );
  });
});

describe('what the UI says', () => {
  it('a language-unknown answer is explained and counted as its own cause', () => {
    expect(
      whySentence({
        result: 'language-unknown',
        wanted: 'German',
        chosen: { language: 'Language unknown', provider: 'IMDb' },
        fallbackEnabled: false,
      }),
    ).toBe(
      'No source has a German trailer. The IMDb trailer is served as a last resort: no source states its audio language.',
    );
    expect(causeLabel('language-unknown', 1)).toBe('1 language unknown');
    // a language-unknown answer has a trailer to play, but never counts as "preferred"
    expect(coverageShare({ preferred: 2, 'language-unknown': 1, none: 1 })).toBeCloseTo(0.75);
    expect(preferredShare({ preferred: 2, 'language-unknown': 1, none: 1 })).toBeCloseTo(0.5);
    expect(causeLabel('language-unknown', 1200)).toBe('1,200 language unknown');
  });
});

describe('the override store', () => {
  const db = () => createTitleOverrides(openDb(':memory:'));

  it('keeps one pin per title and profile; a pin and a hide of one trailer replace each other', () => {
    const s = db();
    s.set('p', 'tt1', 'movie', 'pin', 'k1:a');
    s.set('p', 'tt1', 'movie', 'pin', 'k1:b');
    s.set('p', 'tt1', 'movie', 'hide', 'k1:b');
    s.set('p', 'tt1', 'movie', 'hide', 'k1:c');
    expect(s.get('p', 'tt1', 'movie')).toEqual({ hidden: ['k1:b', 'k1:c'], allowUnknown: false });
    s.set('p', 'tt1', 'movie', 'pin', 'k1:c');
    expect(s.get('p', 'tt1', 'movie')).toEqual({ pin: 'k1:c', hidden: ['k1:b'], allowUnknown: false });
    // another profile, another title: separate
    expect(s.get('q', 'tt1', 'movie')).toEqual(NO_OVERRIDES);
    expect(s.get('p', 'tt1', 'series')).toEqual(NO_OVERRIDES);
  });

  it('allow-unknown has no key, can be set twice and removed', () => {
    const s = db();
    s.set('p', 'tt1', 'movie', 'allow-unknown', 'ignored');
    s.set('p', 'tt1', 'movie', 'allow-unknown', '');
    expect(s.get('p', 'tt1', 'movie').allowUnknown).toBe(true);
    expect([...s.allowedUnknown('p')]).toEqual(['movie:tt1']);
    s.remove('p', 'tt1', 'movie', 'allow-unknown', 'whatever');
    expect(s.get('p', 'tt1', 'movie')).toEqual(NO_OVERRIDES);
  });

  it('refuses a hide over the limit and drops everything of a deleted profile', () => {
    const s = db();
    for (let i = 0; i < MAX_HIDDEN; i += 1) expect(s.set('p', 'tt1', 'movie', 'hide', `k1:${i}`)).toBe(true);
    expect(s.set('p', 'tt1', 'movie', 'hide', 'k1:more')).toBe(false);
    s.dropProfile('p');
    expect(s.get('p', 'tt1', 'movie')).toEqual(NO_OVERRIDES);
  });
});

describe('the Gaps list', () => {
  it('shows which titles allow the last resort and the profile switch', async () => {
    const d = openDb(':memory:');
    d.prepare(
      "INSERT INTO none_titles (profile_id, imdb_id, type, language, title, reason, n, first_ts, last_ts) VALUES ('p', 'tt1', 'movie', 'de-DE', 'A', 'language_unknown', 3, 1, 5000), ('p', 'tt2', 'movie', 'de-DE', 'B', 'language_unknown', 2, 1, 5000)",
    ).run();
    createTitleOverrides(d).set('p', 'tt2', 'movie', 'allow-unknown', '');
    const report = await createGaps({ db: d, now: () => 6000 }).report('p', 7, true);
    expect(report.lastResort).toBe(true);
    expect(report.items.map((i) => [i.imdbId, i.allowUnknown])).toEqual([
      ['tt1', false],
      ['tt2', true],
    ]);
  });
});

const t = createApiHarness();
afterEach(t.close);

describe('overrides reach the published answer without a request upstream', () => {
  const ID = 'tt33764258';
  type Served = {
    current: boolean;
    items: { n: number; title: string; key?: string }[];
    overrides: { pin?: { key: string }; hidden: { key: string }[]; allowUnknown: boolean };
  };
  const meta = async () => (await t.meta(ID)).meta.trailerStreams.map((s) => s.title);

  async function open() {
    const world = await t.open();
    await world.services.ids(ID, 'movie');
    await t.meta(ID);
    return world;
  }
  const served = async (w: { profileId: string }) =>
    (await t.api('GET', `/api/answers/movie/${ID}?profile=${w.profileId}`)).body as Served;
  const url = (w: { profileId: string }) => `/api/title-overrides/${w.profileId}/movie/${ID}`;

  it('a hide and a pin rebuild that one answer from the stored candidates and nothing is fetched', async () => {
    const world = await open();
    const before = await served(world);
    expect(before.items.length).toBeGreaterThanOrEqual(3);
    expect(before.current).toBe(true);
    const names = await meta();
    expect(names).toEqual(before.items.map((i) => i.title));
    const calls = world.fake.calls.length;
    const [first, , third] = before.items;
    expect(third!.key).toMatch(/^k1:[0-9a-f]{20}$/);

    // pin the third trailer
    const put = await t.api('PUT', url(world), { action: 'pin', key: third!.key });
    expect(put.res.statusCode).toBe(200);
    expect(put.body).toMatchObject({ pin: { key: third!.key }, hidden: [], allowUnknown: false });
    // the indexer rebuilds the answer (inline here, a message to its thread in production)
    await world.services.index!.deliver();
    const pinned = await served(world);
    expect(pinned.current).toBe(true);
    expect(pinned.items[0]!.key).toBe(third!.key);
    expect(pinned.overrides.pin?.key).toBe(third!.key);
    expect(await meta()).toEqual(pinned.items.map((i) => i.title));

    // hide the one that was first: it is gone and listed as hidden
    const hide = await t.api('PUT', url(world), { action: 'hide', key: first!.key });
    expect(hide.res.statusCode).toBe(200);
    await world.services.index!.deliver();
    const hidden = await served(world);
    expect(hidden.items.map((i) => i.key)).not.toContain(first!.key);
    expect(hidden.overrides.hidden.map((h) => h.key)).toEqual([first!.key]);
    expect(hidden.items[0]!.key).toBe(third!.key);

    // undo both: the original answer is back
    expect((await t.api('DELETE', `${url(world)}?action=hide&key=${first!.key}`)).res.statusCode).toBe(204);
    expect((await t.api('DELETE', `${url(world)}?action=pin&key=${third!.key}`)).res.statusCode).toBe(204);
    await world.services.index!.deliver();
    expect((await served(world)).items.map((i) => i.title)).toEqual(names);
    // every change was a local selection: no request upstream, nothing queued
    expect(world.fake.calls.length).toBe(calls);
    expect(world.services.db.prepare('SELECT COUNT(*) AS n FROM bg_queue').get()).toEqual({ n: 0 });
  });

  it('an answer built before an override changed says it is not current until it is rebuilt', async () => {
    const world = await open();
    const before = await served(world);
    createTitleOverrides(world.services.db).set(world.profileId, ID, 'movie', 'hide', before.items[0]!.key!);
    expect((await served(world)).current).toBe(false);
    world.services.index!.indexer!.republishTitle(world.profileId, ID, 'movie');
    const after = await served(world);
    expect(after.current).toBe(true);
    expect(after.items.map((i) => i.key)).not.toContain(before.items[0]!.key);
  });

  it('an override survives a refresh of the title (the key is the same after the sources answered again)', async () => {
    const world = await open();
    const before = await served(world);
    const hideKey = before.items[1]!.key!;
    await t.api('PUT', url(world), { action: 'hide', key: hideKey });
    await world.services.index!.deliver();
    // a refresh: the indexer fetches the title again and publishes
    world.services.db.prepare('UPDATE idx_candidates SET at = 0').run();
    world.services.db.prepare('UPDATE idx_answers SET fresh_until = 0').run();
    await t.meta(ID);
    await world.services.index!.deliver();
    await world.services.scheduler.drain();
    const after = await served(world);
    expect(after.items.map((i) => i.key)).not.toContain(hideKey);
    expect(after.overrides.hidden.map((h) => h.key)).toEqual([hideKey]);
  });

  it('refuses what is not a trailer of the title, a bad shape, an unknown profile and a call without the CSRF header', async () => {
    const world = await open();
    const bad = await t.api('PUT', url(world), { action: 'pin', key: 'k1:00000000000000000000' });
    expect(bad.res.statusCode).toBe(400);
    expect((await t.api('PUT', url(world), { action: 'hide' })).res.statusCode).toBe(400);
    expect(
      (await t.api('PUT', url(world), { action: 'allow-unknown', key: 'k1:00000000000000000000' })).res
        .statusCode,
    ).toBe(400);
    expect((await t.api('PUT', url(world), { action: 'explode' })).res.statusCode).toBe(400);
    expect(
      (await t.api('PUT', `/api/title-overrides/${'a'.repeat(20)}/movie/${ID}`, { action: 'allow-unknown' }))
        .res.statusCode,
    ).toBe(404);
    expect(
      (await t.api('PUT', `/api/title-overrides/${world.profileId}/movie/nope`, { action: 'allow-unknown' }))
        .res.statusCode,
    ).toBe(400);
    const noCsrf = await world.app.inject({
      method: 'PUT',
      url: url(world),
      payload: { action: 'allow-unknown' },
    });
    expect(noCsrf.statusCode).toBeGreaterThanOrEqual(400);
    expect(await world.services.db.prepare('SELECT COUNT(*) AS n FROM title_overrides').get()).toEqual({
      n: 0,
    });
  });

  it('allow-unknown is set and removed per title and reaches the answer; the dry run respects it', async () => {
    const world = await open();
    const get = async () => (await t.api('GET', url(world))).body as Served['overrides'];
    expect((await t.api('PUT', url(world), { action: 'allow-unknown' })).res.statusCode).toBe(200);
    expect((await get()).allowUnknown).toBe(true);
    await world.services.index!.deliver();
    expect((await served(world)).overrides.allowUnknown).toBe(true);
    expect((await served(world)).current).toBe(true);
    const preview = (
      await t.api('POST', '/api/preview', { imdbId: ID, type: 'movie', profileId: world.profileId })
    ).body as {
      items: string[];
    };
    expect(preview.items).toEqual((await served(world)).items.map((i) => i.title));
    expect((await t.api('DELETE', `${url(world)}?action=allow-unknown`)).res.statusCode).toBe(204);
    expect((await get()).allowUnknown).toBe(false);
  });
});

describe('the profile setting', () => {
  it('is off for a profile saved before it existed and can be saved on', async () => {
    const world = await t.open();
    const profile = world.services.profiles.get(world.profileId)!;
    expect(profile.settings.unknownLanguageLastResort).toBe(false);
    world.services.db
      .prepare('UPDATE profiles SET settings = ? WHERE id = ?')
      .run(JSON.stringify({ preferredLanguage: 'de-DE' }), world.profileId);
    expect(world.services.profiles.get(world.profileId)!.settings.unknownLanguageLastResort).toBe(false);
    const { res, body } = await t.api('PUT', `/api/profiles/${world.profileId}`, {
      settings: { ...profile.settings, unknownLanguageLastResort: true },
    });
    expect(res.statusCode).toBe(200);
    expect(
      (body as { settings: { unknownLanguageLastResort: boolean } }).settings.unknownLanguageLastResort,
    ).toBe(true);
  });
});

describe('repairing and queueing without a request upstream', () => {
  const ID = 'tt33764258';
  const UNKNOWN_ID = 'tt9999991';
  const PARTIAL_ID = 'tt9999992';

  async function open() {
    const world = await t.open();
    await world.services.ids(ID, 'movie');
    await t.meta(ID);
    return world;
  }
  const served = async (w: { profileId: string }, id = ID) =>
    (await t.api('GET', `/api/answers/movie/${id}?profile=${w.profileId}`)).body as {
      current: boolean;
      result: string;
      reason: string;
      items: { title: string; key?: string }[];
    };
  /** Stored provider rows for a made-up title: one row copied from a real one, with the given candidates. */
  function store(
    world: Awaited<ReturnType<typeof open>>,
    id: string,
    candidates: Candidate[],
    onlyFirst = false,
  ) {
    const db = world.services.db;
    const rows = db
      .prepare('SELECT provider_id, languages FROM idx_candidates WHERE imdb_id = ? AND type = ?')
      .all(ID, 'movie') as {
      provider_id: string;
      languages: string;
    }[];
    for (const r of onlyFirst ? rows.slice(0, 1) : rows)
      db.prepare(
        "INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES (?, 'movie', ?, ?, ?, ?)",
      ).run(
        id,
        r.provider_id,
        r.languages,
        JSON.stringify({
          status: 'ok',
          candidates: r === rows[0] ? candidates : [],
          notes: [],
          durationMs: 1,
          at: Date.now(),
        }),
        Date.now(),
      );
    return rows.length;
  }

  it('the real {t:"title"} message rebuilds the answer', async () => {
    const world = await open();
    const before = await served(world);
    createTitleOverrides(world.services.db).set(world.profileId, ID, 'movie', 'hide', before.items[0]!.key!);
    handleMessage(
      world.services.index!.indexer!,
      world.services,
      { t: 'title', profileId: world.profileId, imdbId: ID, type: 'movie' },
      () => {},
    );
    const after = await served(world);
    expect(after.current).toBe(true);
    expect(after.items.map((i) => i.key)).not.toContain(before.items[0]!.key);
  });

  it('start-up repairs a change whose message was lost, and a removal', async () => {
    const world = await open();
    const indexer = world.services.index!.indexer!;
    const store_ = createTitleOverrides(world.services.db);
    const before = await served(world);
    store_.set(world.profileId, ID, 'movie', 'hide', before.items[0]!.key!);
    expect((await served(world)).current).toBe(false);
    expect(indexer.reconcileOverrides()).toBe(1);
    expect((await served(world)).current).toBe(true);
    expect(indexer.reconcileOverrides()).toBe(0);
    // the override is removed behind the indexer's back: the answer built with it is rebuilt without
    world.services.db.prepare('DELETE FROM title_overrides').run();
    expect(indexer.reconcileOverrides()).toBe(1);
    expect((await served(world)).items.map((i) => i.title)).toEqual(before.items.map((i) => i.title));
  });

  it('an override on a title whose sources were never fetched publishes what is stored and queues the fetch at the lowest priority', async () => {
    const world = await open();
    const trailer = cand({ audio: [{ lang: 'de', evidence: 'label' }], durationSec: 100 });
    const rows = store(world, PARTIAL_ID, [trailer], true);
    expect(rows).toBeGreaterThan(1);
    const calls = world.fake.calls.length;
    createTitleOverrides(world.services.db).set(
      world.profileId,
      PARTIAL_ID,
      'movie',
      'hide',
      candidateKey(trailer),
    );
    world.services.index!.titleChanged(world.profileId, PARTIAL_ID, 'movie');
    const answer = await served(world, PARTIAL_ID);
    expect(answer.items).toEqual([]);
    expect(answer.current).toBe(true);
    const queue = world.services.db.prepare('SELECT imdb_id, priority FROM bg_queue').all();
    expect(queue).toEqual([{ imdb_id: PARTIAL_ID, priority: PRIORITY.backfill }]);
    expect(world.fake.calls.length).toBe(calls);
  });

  it('allow-unknown serves a title that is empty without it, and undoing it empties the answer again', async () => {
    const world = await open();
    const unknownFile = cand({
      providerId: 'trailerio',
      sourceLabel: 'IMDb',
      audio: unknownAudio,
      height: 1080,
    });
    store(world, UNKNOWN_ID, [unknownFile]);
    const publish = () =>
      world.services.index!.indexer!.publish(world.profileId, UNKNOWN_ID, 'movie', {
        fetched: true,
        record: 'none',
      });
    publish();
    const url = `/api/title-overrides/${world.profileId}/movie/${UNKNOWN_ID}`;
    expect((await served(world, UNKNOWN_ID)).items).toEqual([]);
    await t.api('PUT', url, { action: 'allow-unknown' });
    const on = await served(world, UNKNOWN_ID);
    expect(on).toMatchObject({ result: 'language-unknown', reason: 'language_unknown', current: true });
    expect(on.items.map((i) => i.title)).toEqual(['Trailer · ?? · IMDb']);
    await t.api('DELETE', `${url}?action=allow-unknown`);
    const off = await served(world, UNKNOWN_ID);
    expect(off.items).toEqual([]);
    expect(off.result).toBe('none');
  });
});

describe('stored profiles stay readable by the previous image', () => {
  it('leaves the new setting out of the stored JSON while it is off, and keeps it once it is on', async () => {
    const world = await t.open();
    const read = () =>
      JSON.parse(
        (
          world.services.db.prepare('SELECT settings FROM profiles WHERE id = ?').get(world.profileId) as {
            settings: string;
          }
        ).settings,
      ) as Record<string, unknown>;
    const profile = world.services.profiles.get(world.profileId)!;
    world.services.profiles.update(world.profileId, { ...profile.settings, maxTrailers: 4 });
    expect(read()).not.toHaveProperty('unknownLanguageLastResort');
    expect(read()).toMatchObject({ maxTrailers: 4 });
    expect(world.services.profiles.get(world.profileId)!.settings.unknownLanguageLastResort).toBe(false);
    world.services.profiles.update(world.profileId, { ...profile.settings, unknownLanguageLastResort: true });
    expect(read().unknownLanguageLastResort).toBe(true);
    expect(JSON.parse(stored({ ...profile.settings, unknownLanguageLastResort: false }))).not.toHaveProperty(
      'unknownLanguageLastResort',
    );
  });

  it('the default profile created at start has no such key', async () => {
    const world = await t.open();
    const row = world.services.db.prepare('SELECT settings FROM profiles').get() as { settings: string };
    expect(JSON.parse(row.settings)).not.toHaveProperty('unknownLanguageLastResort');
  });
});

describe('Gaps: Allow for any title with an unknown-language file', () => {
  it('flags a title whose answer is "other languages" but that holds a file with no stated language', async () => {
    const d = openDb(':memory:');
    d.prepare(
      "INSERT INTO none_titles (profile_id, imdb_id, type, language, title, reason, n, first_ts, last_ts) VALUES ('p', 'tt1', 'movie', 'de-DE', 'A', 'only_other_languages', 3, 1, 5000)",
    ).run();
    d.prepare(
      "INSERT INTO idx_candidates (imdb_id, type, provider_id, languages, outcome, at) VALUES ('tt1', 'movie', 'x', 'de-DE', ?, 1)",
    ).run(
      JSON.stringify({
        candidates: [cand({ audio: [{ lang: 'fr', evidence: 'track' }] }), unknown({ id: 'u' })],
      }),
    );
    const [item] = (await createGaps({ db: d, now: () => 6000 }).report('p', 7)).items;
    expect(item).toMatchObject({ kind: 'other_languages', unknownFile: true });
  });
});
