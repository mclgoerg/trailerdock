export interface LanguageOption {
  tag: string;
  /** Display name, e.g. "German (Germany)". */
  name: string;
}

/**
 * Tags offered in the pickers; any other valid BCP-47 tag can be typed in. The bare `pt`, `zh`, `zh-Hans` and `zh-Hant` are
 * not offered (they mix dialects: use pt-BR, pt-PT, zh-CN, zh-TW or zh-HK); profiles that have one keep working.
 */
export const COMMON_TAGS = [
  'ar',
  'bg',
  'cs',
  'da',
  'de',
  'de-DE',
  'de-AT',
  'de-CH',
  'el',
  'en',
  'en-US',
  'en-GB',
  'en-AU',
  'en-CA',
  'es',
  'es-ES',
  'es-419',
  'es-MX',
  'es-AR',
  'et',
  'fi',
  'fr',
  'fr-FR',
  'fr-CA',
  'fr-BE',
  'fr-CH',
  'he',
  'hi',
  'hr',
  'hu',
  'id',
  'it',
  'it-IT',
  'ja',
  'ko',
  'lt',
  'lv',
  'nb',
  'nl',
  'nl-BE',
  'nl-NL',
  'pl',
  'pt-BR',
  'pt-PT',
  'ro',
  'ru',
  'sk',
  'sl',
  'sr',
  'sv',
  'th',
  'tr',
  'uk',
  'vi',
  'zh-CN',
  'zh-TW',
  'zh-HK',
];

const TAG = /^[A-Za-z]{2,3}(-[A-Za-z]{4})?(-([A-Za-z]{2}|\d{3}))?$/;

export function isValidTag(tag: string): boolean {
  return TAG.test(tag.trim().replace(/_/g, '-'));
}

export function languageName(tag: string, locale = 'en'): string {
  try {
    return new Intl.DisplayNames([locale], { type: 'language', languageDisplay: 'dialect' }).of(tag) ?? tag;
  } catch {
    return tag;
  }
}

export function languageOptions(locale = 'en'): LanguageOption[] {
  return COMMON_TAGS.map((tag) => ({ tag, name: languageName(tag, locale) })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}

/** Case-insensitive match on name or tag; an exact tag match sorts first. */
export function filterLanguages(options: LanguageOption[], query: string): LanguageOption[] {
  const q = query.trim().toLowerCase();
  if (!q) return options;
  return options
    .filter((o) => o.name.toLowerCase().includes(q) || o.tag.toLowerCase().includes(q))
    .sort((a, b) => Number(b.tag.toLowerCase() === q) - Number(a.tag.toLowerCase() === q));
}
