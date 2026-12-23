/**
 * What a source title says about a trailer, read without a language list per site: the season, the kind (trailer,
 * teaser, final trailer, clip) and the running number ("Trailer (2)", "Bande-annonce 3"). The dub/original tags of a
 * title (DF, VF, OmU, …) are not part of this; the language comes from the audio evidence.
 */

export type LabelKind = 'trailer' | 'teaser' | 'final' | 'clip';

export interface SourceLabel {
  kind?: LabelKind;
  /** Running number of the trailer within its title ("Trailer 3"). */
  number?: number;
  /** Season the trailer is for; absent for series-level and movie trailers. */
  season?: number;
  /** The title names an episode ("Folge 10"): an episode page, not a trailer made for the season. */
  episode?: true;
}

const fold = (text: string): string =>
  text.normalize('NFD').replace(/[̀-ͯ]/g, '').normalize('NFC').toLowerCase();

/** Number words 1 to 12 in the languages the providers cover (accent-folded); cardinal and ordinal forms. */
const WORDS: Record<string, number> = {};
const addWords = (n: number, words: string): void => {
  for (const word of words.split(' ')) WORDS[word] = n;
};
addWords(
  1,
  'one first erste ersten erster erstes premiere premier premiere primera primer primero prima primo primeiro primeira eerste pierwszy pierwsza',
);
addWords(2, 'two second zweite zweiten zweiter deuxieme segunda segundo seconda secondo tweede drugi druga');
addWords(
  3,
  'three third dritte dritten dritter troisieme tercera tercer terza terzo terceira terceiro derde trzeci trzecia',
);
addWords(
  4,
  'four fourth vierte vierten vierter quatrieme cuarta cuarto quarta quarto quarta vierde czwarty czwarta',
);
addWords(5, 'five fifth funfte funften fuenfte fuenften cinquieme quinta quinto vijfde piaty piata');
addWords(6, 'six sixth sechste sechsten sixieme sexta sexto sesta sesto zesde szosty');
addWords(
  7,
  'seven seventh siebte siebten septieme septima septimo settima settimo setima setimo zevende siodmy',
);
addWords(8, 'eight eighth achte achten huitieme octava octavo ottava ottavo oitava oitavo achtste osmy');
addWords(9, 'nine ninth neunte neunten neuvieme novena noveno nona nono nona nono negende dziewiaty');
addWords(10, 'ten tenth zehnte zehnten dixieme decima decimo decima decimo tiende dziesiaty');
addWords(11, 'eleven eleventh elfte elften onzieme');
addWords(12, 'twelve twelfth zwolfte zwoelfte douzieme');

const SEASON_WORD =
  '(?:staffel|season|saison|temporada|temp|stagione|sezon|sezona|seizoen|saeson|sæson|sasong|kausi|szezon|sezonul)';
const NUMBER = '(\\d{1,2}|[a-z]{3,12})';

/** `(pattern, group)`: the season number is in capture group `group`. Run on accent-folded text. */
const SEASON_PATTERNS: RegExp[] = [
  // "Staffel 7", "Season 2", "Saison 3", "Temporada 4", "Stagione 1", "Sezon 2", "Seizoen 2" (also "Season Two")
  new RegExp(`\\b${SEASON_WORD}\\.?\\s*[:#n°º]*\\s*${NUMBER}\\b`),
  // "7. Staffel", "2nd season", "3ª temporada", "2eme saison", "zweite Staffel", "deuxieme saison"
  new RegExp(`\\b${NUMBER}(?:\\.|st|nd|rd|th|a|ª|º|°|e|eme|er|ere|ste|te|ta|o)?\\s+${SEASON_WORD}\\b`),
  // "S2", "S02" (not an episode code such as S02E05)
  /\bs(\d{1,2})(?!\s*e\d)\b/,
  // Japanese and Chinese: シーズン2, 第2期, 第2シーズン, 第2季
  /シーズン\s*(\d{1,2})/,
  /第\s*(\d{1,2})\s*(?:期|シーズン|季)/,
];

/** The season a source title is for, with the matched text so the rest of the title can be read without it. */
export function parseSeason(title: string): { season: number; matched: string } | undefined {
  const text = fold(title);
  for (const pattern of SEASON_PATTERNS) {
    const found = pattern.exec(text);
    if (!found) continue;
    const raw = found[1]!;
    const season = /^\d+$/.test(raw) ? Number(raw) : WORDS[raw];
    // `Series 2` can be a season, "Série noire" is not: only a resolved number counts.
    if (season && season > 0 && season <= 60) return { season, matched: found[0] };
  }
  return undefined;
}

const TRAILER_WORD =
  '(?:trailer|teaser|bande[- ]annonce|traler|trailero|fragman|anteprima|spot|promo|vorschau|avance|adelanto)';

const FINAL =
  /\b(?:final|finale|finaler|finaux|ultimate|derniere|dernier|ultimo|ultima|letzter|laatste|ostateczny)\b/;
const TEASER = /\bteaser|\btease\b/;
const CLIP =
  /\b(?:clip|extrait|featurette|making[- ]of|behind the scenes|hinter den kulissen|interview|bonus|szene|scene|escena|cena)\b/;

/** `Trailer (2)`, `Trailer 2`, `Trailer #2`, `Bande-annonce n°3`; or an ordinal in front: `2nd Trailer`, `deuxieme bande-annonce`. */
function trailerNumber(text: string): number | undefined {
  const after = new RegExp(`\\b${TRAILER_WORD}\\s*[(#n°º.:-]*\\s*(\\d{1,2})\\b`).exec(text);
  if (after) return Number(after[1]);
  const before = new RegExp(
    `\\b${NUMBER}(?:\\.|st|nd|rd|th|a|ª|º|°|e|eme|er|ere|ste|te|ta|o)?\\s+${TRAILER_WORD}\\b`,
  ).exec(text);
  if (before) {
    const n = /^\d+$/.test(before[1]!) ? Number(before[1]) : WORDS[before[1]!];
    if (n && n > 0 && n <= 20) return n;
  }
  return undefined;
}

/** "Folge 10", "Episode 3", "Capítulo 4": an episode reference, not the number of a trailer. */
const EPISODE_REF =
  /\b(?:folge|episode|episodio|capitulo|aflevering|odcinek|bolum|ep)\.?\s*[:#n°º]*\s*\d{1,3}\b/g;

/**
 * An episode page ("Staffel 1 - Folge 10 Trailer"): a source title with an episode reference. Stricter than `EPISODE_REF`:
 * a plural or a range ("Folgen 1-8", "Episode 1-4") covers several episodes and is not an episode page.
 */
const EPISODE_PAGE =
  /\b(?:folge|episode|episodio|capitulo|aflevering|odcinek|bolum|ep)\.?\s*(?:n°|nº|#|:)?\s*\d{1,3}\b(?!\s*[-–]\s*\d)/;
export const isEpisodeTitle = (title: string | undefined): boolean =>
  !!title && EPISODE_PAGE.test(fold(title));

/** Reads kind, number and season from a source title; every part is optional. */
export function parseLabel(title: string | undefined): SourceLabel {
  if (!title) return {};
  const season = parseSeason(title);
  // `matched` is a piece of the folded text, so the season is cut from the folded text.
  const rest = (season ? fold(title).replace(season.matched, ' ') : fold(title)).replace(EPISODE_REF, ' ');
  const result: SourceLabel = {};
  if (season) result.season = season.season;
  if (TEASER.test(rest)) result.kind = 'teaser';
  else if (CLIP.test(rest) && !new RegExp(TRAILER_WORD).test(rest)) result.kind = 'clip';
  else if (FINAL.test(rest) && new RegExp(`\\b${TRAILER_WORD}`).test(rest)) result.kind = 'final';
  else if (new RegExp(`\\b${TRAILER_WORD}`).test(rest)) result.kind = 'trailer';
  const number = trailerNumber(rest);
  if (number) result.number = number;
  if (isEpisodeTitle(title)) result.episode = true;
  return result;
}
