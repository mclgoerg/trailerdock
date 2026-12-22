/**
 * BCP-47 matching used by selection and the HLS rewrite. Only language, extlang, script and region subtags count.
 *
 * Match levels, best first:
 * - `exact`: same normalized tag.
 * - `base`: one side is less specific (`de-DE` wish, `de` track, or the reverse).
 * - `region`: same language, both sides name a region, regions differ (`de-DE` wish, `de-AT` track).
 * - `loose`: the wish names a region and the track none, but the language's regionless tag stands for another dialect
 *   (`es-MX` wish, `es` track: bare Spanish is Castilian; `fr-CA` wish, bare `fr`; `pt-BR` wish, bare `pt`). Still a match,
 *   ranked below a `region` match of the same dialect (an `es-419` track beats a bare `es` one for `es-MX`). Weakest match.
 *
 * Distinct dialects never match, even though the base language is the same: pt-PT/pt-BR, es-ES/Latin American
 * `es-XX` (es-419, es-MX, ...), fr-FR/fr-CA, and any two different zh scripts or regions. Two Latin American
 * regions (es-MX vs es-AR) or two European French regions (fr-FR vs fr-BE) do match each other weakly.
 */

export interface LangTag {
  /** ISO 639-1 where one exists, else the 639-2/3 code. An extlang replaces the language (`zh-yue` → `yue`). */
  language: string;
  script?: string;
  region?: string;
}

export type LangMatch = 'exact' | 'base' | 'region' | 'loose';

/** ISO 639-2/B and 639-2/T codes → 639-1. */
const ISO_639_2: Record<string, string> = {
  alb: 'sq',
  sqi: 'sq',
  ara: 'ar',
  arm: 'hy',
  hye: 'hy',
  baq: 'eu',
  eus: 'eu',
  bul: 'bg',
  bur: 'my',
  mya: 'my',
  cat: 'ca',
  chi: 'zh',
  zho: 'zh',
  cmn: 'zh',
  cze: 'cs',
  ces: 'cs',
  dan: 'da',
  dut: 'nl',
  nld: 'nl',
  eng: 'en',
  est: 'et',
  fin: 'fi',
  fre: 'fr',
  fra: 'fr',
  geo: 'ka',
  kat: 'ka',
  ger: 'de',
  deu: 'de',
  gre: 'el',
  ell: 'el',
  heb: 'he',
  hin: 'hi',
  hrv: 'hr',
  hun: 'hu',
  ice: 'is',
  isl: 'is',
  ind: 'id',
  ita: 'it',
  jpn: 'ja',
  kor: 'ko',
  lav: 'lv',
  lit: 'lt',
  mac: 'mk',
  mkd: 'mk',
  may: 'ms',
  msa: 'ms',
  nor: 'no',
  per: 'fa',
  fas: 'fa',
  pol: 'pl',
  por: 'pt',
  rum: 'ro',
  ron: 'ro',
  rus: 'ru',
  slo: 'sk',
  slk: 'sk',
  slv: 'sl',
  spa: 'es',
  srp: 'sr',
  swe: 'sv',
  tha: 'th',
  tur: 'tr',
  ukr: 'uk',
  urd: 'ur',
  vie: 'vi',
  wel: 'cy',
  cym: 'cy',
  tam: 'ta',
  tel: 'te',
  ben: 'bn',
};

/** Region that stands for "the" variant of a language when a bare wish has to pick a regional track. */
const PRIMARY_REGION: Record<string, string> = {
  en: 'US',
  zh: 'CN',
  pt: 'PT',
  ja: 'JP',
  ko: 'KR',
  sv: 'SE',
  da: 'DK',
  cs: 'CZ',
  el: 'GR',
  uk: 'UA',
  nb: 'NO',
  hi: 'IN',
  he: 'IL',
  vi: 'VN',
  et: 'EE',
  sl: 'SI',
};

export function parseTag(tag: string | undefined | null): LangTag | null {
  if (typeof tag !== 'string') return null;
  const parts = tag.trim().replace(/_/g, '-').split('-');
  const first = parts[0]?.toLowerCase();
  if (!first || !/^[a-z]{2,3}$/.test(first)) return null;
  const result: LangTag = { language: ISO_639_2[first] ?? first };
  let rest = parts.slice(1);
  // An extlang is a 3-letter subtag after a 2-letter language: `zh-yue` is Cantonese, `zh-cmn` is Mandarin (zh).
  if (first.length === 2 && rest[0] && /^[A-Za-z]{3}$/.test(rest[0])) {
    const ext = rest[0].toLowerCase();
    result.language = ISO_639_2[ext] ?? ext;
    rest = rest.slice(1);
  }
  for (const part of rest) {
    if (/^[A-Za-z]{4}$/.test(part) && !result.script && !result.region) {
      result.script = part[0]!.toUpperCase() + part.slice(1).toLowerCase();
    } else if (/^([A-Za-z]{2}|\d{3})$/.test(part) && !result.region) {
      result.region = part.toUpperCase();
    }
  }
  return result;
}

export function formatTag(tag: LangTag): string {
  return [tag.language, tag.script, tag.region].filter(Boolean).join('-');
}

export function baseLanguage(tag: string | undefined | null): string {
  return parseTag(tag)?.language ?? '';
}

/** Chinese script by region, for tags that name only the region (`zh-TW` is Traditional). The stored tag is not changed. */
const ZH_SCRIPT: Record<string, string> = { CN: 'Hans', SG: 'Hans', TW: 'Hant', HK: 'Hant', MO: 'Hant' };
const scriptOf = (t: LangTag): string | undefined =>
  t.script ?? (t.language === 'zh' && t.region ? ZH_SCRIPT[t.region] : undefined);

/** The region a regionless tag of a language stands for (`es` is Spain's, `pt` Portugal's, `zh` mainland China's). */
const primaryRegion = (language: string): string => PRIMARY_REGION[language] ?? language.toUpperCase();

/** Dialect group inside a language; two different groups never match. */
function dialect(t: LangTag): string {
  const region = t.region ?? '';
  switch (t.language) {
    case 'pt':
      return region === 'BR' ? 'BR' : 'PT';
    case 'es':
      return region === 'ES' ? 'ES' : 'LA';
    case 'fr':
      return region === 'CA' ? 'CA' : 'FR';
    case 'zh':
      return `${scriptOf(t) ?? ''}-${region}`;
    default:
      return '';
  }
}

/**
 * Compares a wanted tag with a tag found on a track. Different explicit scripts, or regions of different
 * dialects, never match.
 */
export function matchLanguage(wanted: string, have: string | undefined | null): LangMatch | null {
  const w = parseTag(wanted);
  const h = parseTag(have);
  if (!w || !h || w.language !== h.language) return null;
  const [wantedScript, haveScript] = [scriptOf(w), scriptOf(h)];
  if (wantedScript && haveScript && wantedScript !== haveScript) return null;
  if (w.region && h.region && w.region !== h.region) {
    return dialect(w) === dialect(h) ? 'region' : null;
  }
  if (w.script === h.script && w.region === h.region) return 'exact';
  // A regionless tag stands for its language's primary region: `fr` is `fr-FR`, `es` is `es-ES`, `de` is `de-DE`, `en` is
  // `en-US`. Either side may be the regionless one; the two spellings of the same dialect are an exact match.
  if (!w.script && !h.script && w.language === h.language) {
    const primary = primaryRegion(w.language);
    if ((!w.region && h.region === primary) || (!h.region && w.region === primary)) return 'exact';
  }
  if (
    w.region &&
    !h.region &&
    // A track that names a script (`zh-Hant`) is compared by script alone; that was settled above.
    !h.script &&
    dialect(w) !== dialect({ language: h.language, script: h.script, region: primaryRegion(h.language) })
  ) {
    return 'loose';
  }
  return 'base';
}

const LEVEL: Record<LangMatch, number> = { exact: 0, base: 1, region: 2, loose: 3 };

export function matchRank(match: LangMatch | null): number {
  return match ? LEVEL[match] : Infinity;
}

/**
 * Settles one concrete track tag for a wish: the best match level wins; among tags of that level a region-less
 * tag, then the language's primary region (`fr-FR`, `es-ES`, `pt-PT`, `de-DE`, `en-US`), then alphabetical order.
 * Returns the normalized tag, or null when nothing matches.
 */
export function pickTag(wanted: string, have: Iterable<string | undefined | null>): string | null {
  let best = Infinity;
  const tags = new Map<string, LangTag>();
  for (const raw of have) {
    const parsed = parseTag(raw);
    const rank = matchRank(matchLanguage(wanted, raw));
    if (!parsed || rank === Infinity || rank > best) continue;
    if (rank < best) tags.clear();
    best = rank;
    tags.set(formatTag(parsed), parsed);
  }
  const wantedTag = formatTag(parseTag(wanted)!);
  // The tag that was asked for comes first, then a regionless one, then the language's primary region.
  const order = (t: LangTag) =>
    formatTag(t) === wantedTag
      ? -1
      : !t.region
        ? 0
        : t.region === (PRIMARY_REGION[t.language] ?? t.language.toUpperCase())
          ? 1
          : 2;
  const sorted = [...tags].sort(([a, ta], [b, tb]) => order(ta) - order(tb) || a.localeCompare(b));
  return sorted[0]?.[0] ?? null;
}
