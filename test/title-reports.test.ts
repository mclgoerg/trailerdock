import { createHash } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyNone } from '../src/insights.js';
import type { AudioInfo, Candidate } from '../src/providers/types.js';
import {
  candidateKey,
  HIDDEN_REASON,
  NOT_THIS_TITLE_COPY_REASON,
  NOT_THIS_TITLE_REASON,
  WRONG_LANGUAGE_COPY_REASON,
  WRONG_LANGUAGE_REASON,
} from '../src/selection/curation.js';
import { selectTrailers, type SelectionSettings } from '../src/selection/select.js';
import { DEFAULT_SETTINGS } from '../src/settings/schema.js';
import { createTitleMarks, MAX_MARKS } from '../src/title-marks.js';
import {
  createTitleOverrides,
  NO_OVERRIDES,
  overridesHash,
  type TitleOverrides,
} from '../src/title-overrides.js';
import { foundTrailers } from '../src/title-page.js';
import {
  afterRemoval,
  arrowStep,
  findItem,
  infoLine,
  itemLabels,
  languageMarked,
} from '../web/src/lib/player-list.js';
import {
  ALL_HIDDEN,
  blockedCopy,
  hiddenSentence,
  markedSentence,
  markText,
  plainReason,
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
    id: `r${seq}`,
    providerId: 'webedia',
    sourceLabel: 'Filmstarts',
    kind: 'trailer',
    url: `https://cdn.example/r${seq}.mp4`,
    container: 'mp4',
    audio: [{ lang: 'de', evidence: 'label' }],
    ...partial,
  };
}
const audio = (lang: string, evidence: AudioInfo['evidence'] = 'label'): AudioInfo[] => [{ lang, evidence }];
const marks = (m: Partial<Record<'use' | 'wrongLanguage' | 'wrongTitle' | 'hidden', Candidate[]>> = {}) => ({
  ...NO_OVERRIDES,
  hidden: (m.hidden ?? []).map(candidateKey),
  ...(m.use ? { use: m.use.map(candidateKey) } : {}),
  ...(m.wrongLanguage ? { wrongLanguage: m.wrongLanguage.map(candidateKey) } : {}),
  ...(m.wrongTitle ? { wrongTitle: m.wrongTitle.map(candidateKey) } : {}),
});
const pinned = (c: Candidate, o: TitleOverrides): TitleOverrides => ({ ...o, pin: candidateKey(c) });
const ids = (r: ReturnType<typeof selectTrailers>) => r.selected.map((s) => s.candidate.id);
const reasonOf = (r: ReturnType<typeof selectTrailers>, i: number) => {
  const d = r.decisions[i]!.result;
  return d.decision === 'dropped' ? d.reason : undefined;
};

describe('not this title', () => {
  it('leaves the trailer out, whatever else was decided about it', () => {
    const [a, b] = [cand(), cand()];
    const o = pinned(a, marks({ use: [a], wrongTitle: [a] }));
    const r = selectTrailers([a, b], base, 'movie', o);
    expect(ids(r)).toEqual([b.id]);
    expect(reasonOf(r, 0)).toBe(NOT_THIS_TITLE_REASON);
  });

  it('holds for the same file from another source and for its copy under another URL', () => {
    const a = cand({ durationSec: 120 });
    const sameFile = { ...a, id: 'same', providerId: 'plex' };
    const twin = cand({ durationSec: 120.5, providerId: 'plex' });
    const r = selectTrailers([a, sameFile, twin], base, 'movie', marks({ wrongTitle: [a], use: [twin] }));
    expect(ids(r)).toEqual([]);
    expect(reasonOf(r, 1)).toBe(NOT_THIS_TITLE_REASON);
    expect(reasonOf(r, 2)).toBe(NOT_THIS_TITLE_COPY_REASON);
    expect(r.resultClass).toBe('none');
  });

  it('is not brought back by the last resort', () => {
    const a = cand({ audio: audio('de', 'unknown') });
    const settings = { ...base, unknownLanguageLastResort: true };
    expect(ids(selectTrailers([a], settings, 'movie'))).toEqual([a.id]);
    expect(ids(selectTrailers([a], settings, 'movie', marks({ wrongTitle: [a] })))).toEqual([]);
  });
});

describe('other language', () => {
  it('satisfies neither the preferred nor a fallback language', () => {
    const [de, en] = [cand(), cand({ audio: audio('en') })];
    const r = selectTrailers([de, en], base, 'movie', marks({ wrongLanguage: [de] }));
    expect(ids(r)).toEqual([en.id]);
    expect(r.resultClass).toBe('fallback');
    expect(reasonOf(r, 0)).toBe(WRONG_LANGUAGE_REASON);
    expect(ids(selectTrailers([de, en], base, 'movie', marks({ wrongLanguage: [de, en] })))).toEqual([]);
  });

  it('holds for a copy of the file, which would otherwise play instead', () => {
    const a = cand({ durationSec: 90 });
    const twin = cand({ durationSec: 90, providerId: 'plex' });
    const r = selectTrailers([a, twin], base, 'movie', marks({ wrongLanguage: [a] }));
    expect(ids(r)).toEqual([]);
    expect(reasonOf(r, 1)).toBe(WRONG_LANGUAGE_COPY_REASON);
  });

  it('comes in through the last resort, a pin or use, named as unknown', () => {
    const [a, en] = [cand(), cand({ audio: audio('en') })];
    const wrong = marks({ wrongLanguage: [a] });

    const last = selectTrailers([a], { ...base, unknownLanguageLastResort: true }, 'movie', wrong);
    expect(last.selected.map((s) => s.language)).toEqual(['??']);
    expect(last.resultClass).toBe('language-unknown');

    const pin = selectTrailers([en, a], base, 'movie', pinned(a, wrong));
    expect(ids(pin)).toEqual([a.id, en.id]);
    expect(pin.selected[0]!.language).toBe('??');
    expect(pin.resultClass).toBe('language-unknown');

    const used = selectTrailers([a, en], base, 'movie', { ...wrong, use: [candidateKey(a)] });
    expect(ids(used)).toEqual([en.id, a.id]);
    expect(used.selected[1]).toMatchObject({ language: '??', n: 2 });
  });

  it('keeps the season of a marked trailer that is still listed', () => {
    const a = cand({ title: 'Staffel 2 Trailer' });
    const r = selectTrailers([a], base, 'series', pinned(a, marks({ wrongLanguage: [a] })));
    expect(r.selected[0]!.label.season).toBe(2);
  });

  it('a hidden trailer stays out even when marked', () => {
    const a = cand();
    const o = pinned(a, marks({ hidden: [a], wrongLanguage: [a], use: [a] }));
    const r = selectTrailers([a], { ...base, unknownLanguageLastResort: true }, 'movie', o);
    expect(ids(r)).toEqual([]);
    expect(reasonOf(r, 0)).toBe(HIDDEN_REASON);
  });
});

describe('marks in the hash, the reason and the title page', () => {
  it('hashes marks only when there are any, and tells the two apart from use', () => {
    const plain = { pin: 'k1:a', hidden: [], allowUnknown: false, use: ['k1:b'] };
    const before = createHash('sha1')
      .update(JSON.stringify(['k1:a', [], false, ['k1:b']]))
      .digest('hex')
      .slice(0, 8);
    expect(overridesHash(plain)).toBe(before);
    const all = [
      { ...NO_OVERRIDES, use: ['k1:a'] },
      { ...NO_OVERRIDES, wrongLanguage: ['k1:a'] },
      { ...NO_OVERRIDES, wrongTitle: ['k1:a'] },
    ].map(overridesHash);
    expect(new Set([...all, '']).size).toBe(4);
  });

  it('says a person removed everything only when a mark did', () => {
    const [a, b, fr] = [cand(), cand(), cand({ audio: audio('fr') })];
    const none = (candidates: Candidate[], o: TitleOverrides) => {
      const r = selectTrailers(candidates, base, 'movie', o);
      return classifyNone({
        result: 'none',
        hasIds: true,
        providers: [],
        candidates: candidates.map((candidate, i) => ({ candidate, result: r.decisions[i]!.result })),
      });
    };
    expect(none([a, b], marks({ hidden: [a], wrongTitle: [b] }))).toBe('removed_by_you');
    expect(none([a, b], marks({ hidden: [a, b] }))).toBe('only_other_languages');
    expect(none([a, fr], marks({ wrongTitle: [a] }))).toBe('only_other_languages');
  });

  it('lists every marked file with its mark, served, hidden or gone', () => {
    const [a, b, c, gone] = [cand(), cand(), cand(), cand()];
    const o = pinned(a, marks({ wrongLanguage: [a, gone], wrongTitle: [b], hidden: [b] }));
    const found = foundTrailers([a, b, c], { ...DEFAULT_SETTINGS, preferredLanguage: 'de-DE' }, 'movie', o);
    expect(found).toMatchObject([
      { key: candidateKey(a), marks: ['wrong-language'], served: true, language: '??', reason: null },
      { key: candidateKey(b), marks: ['wrong-title'] },
      { key: candidateKey(gone), marks: ['wrong-language'], gone: true },
    ]);
    expect(plainReason(NOT_THIS_TITLE_REASON, 'de')).toBe('You marked it: not this title');
    expect(plainReason(WRONG_LANGUAGE_COPY_REASON, '??')).toBe(
      'Same trailer as one you marked: other language',
    );
  });
});

const t = createApiHarness();
afterEach(t.close);

describe('report marks reach the published answer', { timeout: 30_000 }, () => {
  const ID = 'tt33764258';
  type Served = {
    current: boolean;
    reason: string;
    items: { key?: string; title: string }[];
    overrides: { wrongLanguage?: string[] };
  };

  it('rebuilds the answer without a request upstream, can be undone, and reconciles', async () => {
    const world = await t.open();
    await world.services.ids(ID, 'movie');
    await t.meta(ID);
    const served = async () => (await t.api('GET', `/api/answers/movie/${ID}`)).body as Served;
    const names = async () => (await t.meta(ID)).meta.trailerStreams.map((s) => s.title);
    const before = await names();
    const first = (await served()).items[0]!.key!;
    const url = `/api/title-marks/${world.profileId}/movie/${ID}`;
    const calls = world.fake.calls.length;

    for (const mark of ['wrong-title', 'wrong-language']) {
      expect((await t.api('PUT', url, { key: first, mark })).res.statusCode).toBe(204);
      await world.services.index!.deliver();
      const after = await served();
      expect(after.current).toBe(true);
      expect(after.items.map((i) => i.key)).not.toContain(first);
      expect(after.overrides.wrongLanguage).toEqual(mark === 'wrong-language' ? [first] : undefined);
      expect((await t.api('DELETE', `${url}?key=${first}&mark=${mark}`)).res.statusCode).toBe(204);
      await world.services.index!.deliver();
      expect(await names()).toEqual(before);
    }
    expect(world.fake.calls.length).toBe(calls);

    world.services.db
      .prepare(
        "INSERT INTO title_marks (profile_id, imdb_id, type, candidate_key, mark, created_at) VALUES (?, ?, 'movie', ?, 'wrong-title', 1)",
      )
      .run(world.profileId, ID, first);
    expect(world.services.index!.indexer!.reconcileOverrides()).toBe(1);
    expect(world.services.index!.indexer!.reconcileOverrides()).toBe(0);
  });
});

type PlayerItem = Parameters<typeof infoLine>[0];

describe('player list helpers', () => {
  const item = (title: string, more: Partial<PlayerItem> = {}): PlayerItem => ({
    title,
    url: `https://cdn.example/${title}`,
    language: 'EN',
    source: 'Filmstarts',
    height: 720,
    ...more,
  });

  it('labels the thumbnails and writes the info line', () => {
    const preview = item('S1 · Preview · EN · Filmstarts', { season: 1 });
    expect(infoLine(preview)).toBe('Season 1 preview · English · Filmstarts · 720p');
    expect(itemLabels([preview, item('S2 · Trailer · EN · Filmstarts', { season: 2 })])).toEqual([
      'Season 1',
      'Season 2',
    ]);
    expect(itemLabels([item('S1 · Trailer · EN · X', { season: 1 }), preview])).toEqual([
      'Season 1 · Trailer',
      'Season 1 · Preview',
    ]);
    expect(itemLabels([item('Trailer 2 · DE · X'), item('DE · X'), item('Teaser · ?? · X')])).toEqual([
      'Trailer 2',
      'Trailer',
      'Teaser',
    ]);
    expect(infoLine(item('Trailer · ?? · X', { language: '??', height: undefined, source: 'X' }))).toBe(
      'Trailer · Language unknown · X',
    );
  });

  it('finds the opened trailer by URL, key or URL without expire', () => {
    const list = [item('a', { key: 'k1' }), item('b', { url: 'https://td.example/play/t?expire=2' })];
    expect(findItem(list, { url: list[0]!.url })).toBe(0);
    expect(findItem(list, { url: 'https://other', key: 'k1' })).toBe(0);
    expect(findItem(list, { url: 'https://td.example/play/t?expire=1' })).toBe(1);
    expect(findItem(list, { url: 'https://other' })).toBe(-1);
  });

  it('goes on with the next trailer after one left the list, else the one before', () => {
    const [a, b, c] = ['a', 'b', 'c'].map((k) => item(k, { key: k }));
    expect(afterRemoval([a!, b!, c!], 1, [a!, c!])).toBe(1);
    expect(afterRemoval([a!, b!, c!], 2, [a!, b!])).toBe(1);
    expect(afterRemoval([a!, b!], 0, [])).toBe(-1);
    expect(afterRemoval([a!], 0, [c!])).toBe(0);
  });

  it('leaves the arrows to the video and to inputs', () => {
    const key = (tagName: string, type?: string) =>
      arrowStep({ key: 'ArrowRight', target: { tagName, type } });
    expect(key('BUTTON')).toBe(1);
    expect(key('INPUT', 'checkbox')).toBe(1);
    expect(key('VIDEO')).toBe(0);
    expect(key('INPUT', 'range')).toBe(0);
    expect(arrowStep({ key: 'ArrowLeft', altKey: true, target: null })).toBe(0);
    expect(arrowStep({ key: 'Escape', target: null })).toBe(0);
  });

  it('keeps the words true for marked trailers', () => {
    expect(languageMarked(true, true)).toMatch(/still plays first/i);
    expect(languageMarked(false, false)).toMatch(/left out/);
    expect(markText({ marks: ['wrong-title'], used: false, reason: 'hidden by you' })).toBe(
      'You marked it: not this title, and you hid it',
    );
    expect(markText({ marks: ['wrong-language'], used: false, served: true, reason: null })).toMatch(
      /Still served, as language unknown/,
    );
    expect(blockedCopy(NOT_THIS_TITLE_COPY_REASON)).toBe(true);
    expect(blockedCopy(WRONG_LANGUAGE_COPY_REASON)).toBe(false);
    expect(markedSentence({ key: 'k1', source: 'Plex' }, ['k1'])).toMatch(
      /You marked the language of the Plex/,
    );
    expect(markedSentence({ key: 'k2', source: 'Plex' }, ['k1'])).toBeUndefined();
  });
});

describe('a hidden trailer and its copies', () => {
  const pair = (partial: Partial<Candidate> = {}) => {
    const a = cand({ durationSec: 100, ...partial });
    return [a, cand({ durationSec: 100, providerId: 'plex', ...partial })] as const;
  };

  it('are not brought back by the last resort', () => {
    const [a, copy] = pair();
    const settings = { ...base, unknownLanguageLastResort: true };
    const o = marks({ hidden: [a], wrongLanguage: [a] });
    expect(ids(selectTrailers([a, copy], settings, 'movie', o))).toEqual([]);
  });

  it('are not brought back by "use it anyway" or a pin', () => {
    const [a, copy] = pair({ audio: audio('fr') });
    expect(ids(selectTrailers([a, copy], base, 'movie', marks({ hidden: [a], use: [copy] })))).toEqual([]);
    const o = pinned(copy, marks({ hidden: [a] }));
    expect(ids(selectTrailers([a, copy], base, 'movie', o))).toEqual([]);
    const found = foundTrailers([a, copy], { ...DEFAULT_SETTINGS }, 'movie', marks({ hidden: [a] }));
    expect(found).toHaveLength(1);
    expect(blockedCopy(found[0]!.reason)).toBe(true);
  });

  it('what the page says when hides left nothing', () => {
    const row = { playable: true, language: 'de', reason: 'language de not wanted' };
    expect(hiddenSentence([row])).toBe(ALL_HIDDEN);
    expect(hiddenSentence([{ ...row, language: '??' }])).toMatch(/unknown language is listed below/);
    expect(hiddenSentence([{ ...row, language: '??', reason: 'hidden by you' }])).toBe(ALL_HIDDEN);
    expect(hiddenSentence([{ ...row, marks: ['wrong-title'] }])).toMatch(/hid or marked/);
  });
});

describe('the routes keep hide, pin and "not this title" consistent', { timeout: 30_000 }, () => {
  const ID = 'tt33764258';

  async function open() {
    const world = await t.open();
    await world.services.ids(ID, 'movie');
    await t.meta(ID);
    const served = (await t.api('GET', `/api/answers/movie/${ID}`)).body as { items: { key: string }[] };
    const key = served.items[0]!.key;
    const base = `${world.profileId}/movie/${ID}`;
    const rows = () => ({
      marks: createTitleMarks(world.services.db).list(world.profileId, ID, 'movie'),
      hidden: createTitleOverrides(world.services.db).get(world.profileId, ID, 'movie').hidden,
    });
    return { world, key, marks: `/api/title-marks/${base}`, overrides: `/api/title-overrides/${base}`, rows };
  }

  it('a pin takes "not this title" away', async () => {
    const w = await open();
    await t.api('PUT', w.marks, { key: w.key, mark: 'wrong-title' });
    expect((await t.api('PUT', w.overrides, { action: 'pin', key: w.key })).res.statusCode).toBe(200);
    expect(w.rows().marks).toEqual([]);
  });

  it('a refused "use" leaves the hide in place', async () => {
    const w = await open();
    await t.api('PUT', w.overrides, { action: 'hide', key: w.key });
    const store = createTitleMarks(w.world.services.db);
    for (let i = 0; i < MAX_MARKS; i += 1) store.set(w.world.profileId, ID, 'movie', `k1:${i}`, 'use');
    expect((await t.api('PUT', w.marks, { key: w.key, mark: 'use' })).res.statusCode).toBe(409);
    expect(w.rows().hidden).toEqual([w.key]);
  });
});
