import { describe, expect, it } from 'vitest';
import { itemTitle } from '../src/addon/output.js';
import { isEpisodeTitle, parseLabel } from '../src/selection/label.js';
import { selectTrailers, type SelectionSettings } from '../src/selection/select.js';
import { type Candidate } from '../src/providers/types.js';

const settings: SelectionSettings = {
  preferredLanguage: 'de-DE',
  fallbackLanguages: ['en'],
  fallbackEnabled: false,
  preferredQuality: 1080,
  maxTrailers: 5,
};

let seq = 0;
const cand = (title: string, lang = 'de', partial: Partial<Candidate> = {}): Candidate => {
  seq += 1;
  return {
    id: `e${seq}`,
    providerId: 'webedia',
    sourceLabel: 'Filmstarts',
    kind: 'trailer',
    title,
    url: `https://cdn.example/e${seq}.mp4`,
    container: 'mp4',
    audio: [{ lang, evidence: 'label' }],
    ...partial,
  };
};

const names = (candidates: Candidate[], extra: Partial<SelectionSettings> = {}): string[] =>
  selectTrailers(candidates, { ...settings, ...extra }, 'series').selected.map((s) => itemTitle(s));

describe('episode pages', () => {
  it.each([
    ['Staffel 1 - Folge 10 Trailer', true],
    ['Season 1 Episode 3 Trailer', true],
    ['Saison 2 Épisode 4 Bande-annonce', true],
    ['Temporada 3 Capítulo 5 Tráiler', true],
    ['Stagione 2 Episodio 6 Trailer', true],
    ['Seizoen 2 Aflevering 6 Trailer', true],
    ['Sezon 2 Odcinek 6 Zwiastun', true],
    ['Sezon 2 Bölüm 6 Fragman', true],
    ['Staffel 1 Trailer (2)', false],
    ['Staffel 2 Trailer (Folge 1-8)', false],
    ['Staffel 2 Trailer (Folgen 1-8)', false],
    ['Staffel 2 Trailer (Folge 1 – 8)', false],
    ['Season 2 Trailer (Episoden 1-4)', false],
    ['Season 2 Trailer (Episodes 1-4)', false],
    ['Staffel 1 - Folge n°10 Trailer', true],
    ['Staffel 7 Offizieller Trailer', false],
    [undefined, false],
  ])('%s -> %s', (title, expected) => {
    expect(isEpisodeTitle(title)).toBe(expected);
    expect(parseLabel(title).episode === true).toBe(expected);
  });

  it('a season trailer beats an episode page of the same season, whatever the source order', () => {
    const out = names(
      [
        cand('Game of Thrones - Staffel 1 - Folge 10 Trailer', 'de', { providerId: 'a' }),
        cand('Game of Thrones - Staffel 1 Trailer', 'de', { sourceLabel: 'Apple TV', providerId: 'b' }),
      ],
      { maxTrailersSeries: 1 },
    );
    expect(out).toEqual(['S1 · Trailer · DE · Apple TV']);
  });

  it('beats it even when the episode page has the better quality', () => {
    const out = names(
      [
        cand('Staffel 1 - Folge 10 Trailer', 'de', { height: 1080 }),
        cand('Staffel 1 Teaser', 'de', { kind: 'teaser', height: 480 }),
      ],
      { maxTrailersSeries: 1 },
    );
    expect(out).toEqual(['S1 · Teaser · DE · Filmstarts']);
  });

  it('a season with only an episode page keeps it, named Preview', () => {
    const out = names(
      [cand('Staffel 1 - Folge 10 Trailer'), cand('Staffel 2 Trailer'), cand('Staffel 2 - Folge 3 Trailer')],
      { maxTrailersSeries: 2 },
    );
    expect(out).toEqual(['S1 · Preview · DE · Filmstarts', 'S2 · Trailer · DE · Filmstarts']);
  });

  it('the language tier still comes first: an episode page in the preferred language wins over an original-language season trailer', () => {
    const out = names([cand('Staffel 1 - Folge 9 Trailer', 'de'), cand('Season 1 Trailer', 'en')], {
      fillMissingSeasons: true,
      maxTrailersSeries: 1,
    });
    expect(out).toEqual(['S1 · Preview · DE · Filmstarts']);
  });

  it('an episode page is never a second trailer of a season that has a real one', () => {
    const out = names(
      [
        cand('Staffel 1 Trailer'),
        cand('Staffel 1 - Folge 2 Trailer'),
        cand('Staffel 2 Trailer'),
        cand('Staffel 2 Trailer (2)'),
      ],
      { maxTrailersSeries: 3 },
    );
    expect(out).toEqual([
      'S1 · Trailer · DE · Filmstarts',
      'S2 · Trailer · DE · Filmstarts',
      'S2 · Trailer 2 · DE · Filmstarts',
    ]);
  });

  it('an episode without a season is not an episode page', () => {
    const out = names([cand('Folge 3 Trailer')]);
    expect(out).toEqual(['Trailer · DE · Filmstarts']);
  });

  it('movies are not touched', () => {
    const r = selectTrailers([cand('Episode 3 Trailer')], settings, 'movie');
    expect(itemTitle(r.selected[0]!)).toBe('Trailer · DE · Filmstarts');
  });
});
