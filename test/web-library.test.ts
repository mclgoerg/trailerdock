import { describe, expect, it } from 'vitest';
import {
  appendItems,
  cardLine,
  mergeReload,
  newTrailerNote,
  parseView,
  releaseDate,
  releaseDetail,
  releaseSummary,
  rowLine,
  splitUpcoming,
  viewUrl,
  type LibraryPageData,
  type ReleaseItem,
} from '../web/src/lib/library.js';

const item = (id: string, trailers: number, asked = 0): ReleaseItem => ({
  imdbId: id,
  type: 'movie',
  title: id,
  year: '2026',
  state: trailers ? 'preferred' : 'none',
  trailers,
  ...(trailers ? { source: 'Plex', language: 'DE' } : {}),
  asked,
});

describe('library view in the URL', () => {
  it('round-trips and leaves defaults out', () => {
    expect(viewUrl(parseView(''))).toBe('/library');
    const url = '/library?tab=releases&state=none&type=series&sort=title&q=am%C3%A9lie&profile=abc';
    expect(viewUrl(parseView(url.slice('/library'.length)))).toBe(url);
  });

  it('ignores unknown values', () => {
    expect(parseView('?tab=x&state=y&sort=z&type=q')).toEqual({ tab: 'all', sort: 'asked', q: '' });
  });
});

describe('library lines', () => {
  it('says what a title has', () => {
    expect(cardLine(item('a', 3))).toBe('2026 · 3 trailers · Plex');
    expect(cardLine(item('a', 0))).toBe('2026 · Movie');
    expect(rowLine(item('a', 1))).toBe('Movie · 1 trailer · Plex');
    expect(rowLine({ ...item('a', 0), type: 'series' })).toBe('Series');
  });

  it('formats release dates relative to the current year', () => {
    expect(releaseDate('2026-12-24', '2026-12-23')).toBe('24 Dec');
    expect(releaseDate('2027-03-11', '2026-12-23')).toBe('11 Mar 2027');
    expect(releaseDetail('2026-12-24', '2026-12-23')).toBe('Thu');
    expect(releaseDetail('2027-03-11', '2026-12-23')).toBe('2027');
  });

  it('summarizes releases', () => {
    expect(releaseSummary([item('a', 1), item('b', 0)], 'German', true)).toBe(
      '2 titles · 1 in German, 0 fallback, 1 without a trailer yet',
    );
  });

  it('words trailer events', () => {
    expect(newTrailerNote('new_candidate', 'MUBI')).toBe('New trailer from MUBI');
    expect(newTrailerNote('better_language', undefined)).toBe('Better language');
  });
});

describe('coming up', () => {
  it('shows four with a trailer, the rest as rows and folds most without one', () => {
    const list = [
      item('n1', 0, 1),
      item('t1', 1),
      item('t2', 1),
      item('t3', 1),
      item('n2', 0, 9),
      item('t4', 1),
      item('t5', 1),
      item('n3', 0, 5),
    ];
    const split = splitUpcoming(list);
    expect(split.featured.map((i) => i.imdbId)).toEqual(['t1', 't2', 't3', 't4']);
    expect(split.rows.map((i) => i.imdbId)).toEqual(['n2', 't5', 'n3']);
    expect(split.folded.map((i) => i.imdbId)).toEqual(['n1']);
  });

  it('fills the cards with titles without a trailer when there are too few', () => {
    expect(splitUpcoming([item('n1', 0), item('t1', 1)]).featured.map((i) => i.imdbId)).toEqual(['n1', 't1']);
  });
});

describe('pages', () => {
  const page = (ids: string[], next: string | null, trailers = 1): LibraryPageData => ({
    profile: { id: 'p', name: 'P', language: 'de' },
    profiles: [],
    tabs: { titles: ids.length, comingUp: 0, newTrailers: 0 },
    counts: { all: ids.length, preferred: ids.length, fallback: 0, unknown: 0, none: 0 },
    total: ids.length,
    items: ids.map((id) => item(id, trailers)),
    next,
  });

  it('does not append a title twice', () => {
    const series = { ...item('a', 1), type: 'series' as const };
    expect(appendItems([item('a', 1)], [item('a', 1), series, item('b', 1)])).toHaveLength(3);
  });

  it('takes the reload after Back, with the new state', () => {
    const fresh = page(['a', 'b'], 'n2', 0);
    expect(mergeReload(page(['a', 'b'], 'n1'), fresh)).toBe(fresh);
  });

  it('keeps the tail and cursor of a list longer than one request', () => {
    const ids = Array.from({ length: 300 }, (_, i) => `t${i}`);
    const merged = mergeReload(page(ids, 'old'), page(ids.slice(0, 240), 'new', 0));
    expect(merged.items).toHaveLength(300);
    expect(merged.items[0]!.state).toBe('none');
    expect(merged.items[299]!.state).toBe('preferred');
    expect(merged.next).toBe('old');
  });
});
