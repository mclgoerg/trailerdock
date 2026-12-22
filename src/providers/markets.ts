import { parseTag } from '../selection/language.js';

/**
 * One table for what a language means in each country-keyed service: the Apple TV storefront, the MUBI market
 * (`Client-Country`) and the region the daily seeding looks at. `country` is the ISO 3166 code of the language's main country.
 * Checked live on 2026-12-22 (one request each): the nine tags that had no entry (bg, et, hr, lt, lv, sk, sl, vi and sr) now
 * have one. tv.apple.com serves a movie page for BG, EE, HR, LT, LV, SK, SI and VN; Serbia's storefront answers 404 for
 * movie pages, so `sr` has no Apple entry. The MUBI API accepts every one of these markets (`Client-Country`).
 */
export interface Market {
  country: string;
  /** The language has an Apple TV storefront when only the language is known. */
  apple: boolean;
  /** MUBI answers for this market when only the language is known. */
  mubi: boolean;
}

const market = (country: string, mubi = false, apple = true): Market => ({ country, apple, mubi });

export const LANGUAGE_MARKETS: Readonly<Record<string, Market>> = {
  en: market('US', true),
  de: market('DE', true),
  fr: market('FR', true),
  es: market('ES', true),
  it: market('IT', true),
  pt: market('PT', true),
  pl: market('PL', true),
  tr: market('TR', true),
  ja: market('JP', true),
  cs: market('CZ', true),
  hu: market('HU', true),
  nl: market('NL', true),
  sv: market('SE', true),
  da: market('DK', true),
  nb: market('NO', true),
  no: market('NO'),
  fi: market('FI', true),
  ko: market('KR', true),
  ru: market('RU', true),
  el: market('GR', true),
  ro: market('RO'),
  uk: market('UA'),
  he: market('IL'),
  ar: market('AE'),
  th: market('TH'),
  id: market('ID'),
  hi: market('IN'),
  zh: market('CN'),
  bg: market('BG', true),
  et: market('EE', true),
  hr: market('HR', true),
  lt: market('LT', true),
  lv: market('LV', true),
  sk: market('SK', true),
  sl: market('SI', true),
  vi: market('VN', true),
  sr: market('RS', true, false),
};

export type MarketService = 'apple' | 'mubi' | 'seed';

/** `es-419` (Latin America) stands for Mexico, the largest storefront of the region. */
const REGION_ALIAS: Record<string, string> = { '419': 'MX' };

/**
 * The country a language tag points to for a service: its region subtag when it has one (`de-AT` → `AT`, `es-419` → `MX`),
 * else the script of a Chinese tag (`zh-Hant` → `TW`, `zh-Hans` → `CN`; not for MUBI, which has no such market), else the
 * language's main country from the table. Null when the service has no entry. Seeding always has an answer (`US`).
 */
export function marketCountry(language: string, service: MarketService): string | null {
  const tag = parseTag(language);
  if (!tag) return service === 'seed' ? 'US' : null;
  const region = tag.region ? (REGION_ALIAS[tag.region] ?? tag.region) : undefined;
  if (region && /^[A-Z]{2}$/.test(region)) return region;
  if (tag.language === 'zh' && service !== 'mubi') {
    if (tag.script === 'Hant') return 'TW';
    if (tag.script === 'Hans') return 'CN';
  }
  const entry = LANGUAGE_MARKETS[tag.language];
  if (entry && (service === 'seed' || entry[service])) return entry.country;
  return service === 'seed' ? 'US' : null;
}

/** The countries a service has a language-level entry for (shown in Settings as the provider's markets). */
export function marketCountries(service: 'apple' | 'mubi'): string[] {
  return [
    ...new Set(
      Object.values(LANGUAGE_MARKETS)
        .filter((m) => m[service])
        .map((m) => m.country),
    ),
  ];
}
