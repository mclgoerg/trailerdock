/**
 * Language names as they appear in trailer titles ("German Trailer", "Trailer (Deutsch)", "Bande-annonce française"), shared by
 * Plex/IVA and the generic Stremio addons: English names and the language's own, a few in the other big languages.
 */

/** Names per base language. The earliest match in a title wins, then the longest. */
export const LANGUAGE_NAMES: Record<string, string[]> = {
  en: ['English', 'Englisch', 'Anglais', 'Inglés', 'Ingles', 'Inglese'],
  de: ['German', 'Deutsch', 'Allemand', 'Alemán', 'Tedesco'],
  fr: ['French', 'Français', 'Francais', 'Französisch', 'Francés', 'Francese', 'Frans'],
  es: ['Spanish', 'Español', 'Espanol', 'Castellano', 'Castilian', 'Spanisch', 'Espagnol', 'Spagnolo'],
  it: ['Italian', 'Italiano', 'Italienisch', 'Italien'],
  pt: ['Portuguese', 'Português', 'Portugues', 'Portugiesisch', 'Portugais'],
  nl: ['Dutch', 'Nederlands', 'Niederländisch', 'Néerlandais'],
  pl: ['Polish', 'Polski', 'Polnisch', 'Polonais'],
  ja: ['Japanese', '日本語', 'Japanisch', 'Japonais'],
  ko: ['Korean', '한국어', 'Koreanisch', 'Coréen'],
  zh: ['Chinese', 'Mandarin', '中文', '普通话', '國語', '国语', 'Chinesisch', 'Chinois'],
  yue: ['Cantonese', '粵語', '粤语'],
  ru: ['Russian', 'Русский', 'Russisch', 'Russe'],
  tr: ['Turkish', 'Türkçe', 'Turkce', 'Türkisch', 'Turc'],
  sv: ['Swedish', 'Svenska', 'Schwedisch', 'Suédois'],
  da: ['Danish', 'Dansk', 'Dänisch', 'Danois'],
  no: ['Norwegian', 'Norsk', 'Norwegisch', 'Norvégien'],
  fi: ['Finnish', 'Suomi', 'Suomeksi', 'Finnisch', 'Finnois'],
  cs: ['Czech', 'Čeština', 'Cestina', 'Česky', 'Tschechisch', 'Tchèque'],
  hu: ['Hungarian', 'Magyar', 'Ungarisch', 'Hongrois'],
  el: ['Greek', 'Ελληνικά', 'Griechisch', 'Grec'],
  ar: ['Arabic', 'العربية', 'Arabisch', 'Arabe'],
  he: ['Hebrew', 'עברית', 'Hebräisch', 'Hébreu'],
  hi: ['Hindi', 'हिन्दी', 'हिंदी'],
  th: ['Thai', 'ภาษาไทย', 'ไทย'],
  uk: ['Ukrainian', 'Українська', 'Ukrainisch'],
  ro: ['Romanian', 'Română', 'Romana', 'Rumänisch'],
  id: ['Indonesian', 'Bahasa Indonesia', 'Indonesisch'],
  vi: ['Vietnamese', 'Tiếng Việt', 'Vietnamesisch'],
  bg: ['Bulgarian', 'Български', 'Bulgarisch'],
  hr: ['Croatian', 'Hrvatski', 'Kroatisch'],
  sk: ['Slovak', 'Slovenčina', 'Slovensky', 'Slowakisch'],
  sl: ['Slovenian', 'Slovene', 'Slovenščina', 'Slowenisch'],
  sr: ['Serbian', 'Srpski', 'Српски', 'Serbisch'],
  ca: ['Catalan', 'Català', 'Katalanisch'],
  is: ['Icelandic', 'Íslenska', 'Isländisch'],
  et: ['Estonian', 'Eesti', 'Estnisch'],
  lv: ['Latvian', 'Latviešu', 'Lettisch'],
  lt: ['Lithuanian', 'Lietuvių', 'Litauisch'],
};

/** Dialects that carry their own tag (they match their base language only weakly, see `language.ts`). */
export const VARIANT_NAMES: [string, string][] = [
  ['Brazilian Portuguese', 'pt-BR'],
  ['Brazilian', 'pt-BR'],
  ['Português do Brasil', 'pt-BR'],
  ['Latin American Spanish', 'es-419'],
  ['Latin America', 'es-419'],
  ['Latino', 'es-419'],
  ['Mexican Spanish', 'es-MX'],
  ['Canadian French', 'fr-CA'],
  ['Flemish', 'nl-BE'],
  // "dublado" and "dublada" are the Brazilian word for a dub.
  ['Dublado', 'pt-BR'],
  ['Dublada', 'pt-BR'],
];

const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const NAME_PATTERNS: { code: string; pattern: RegExp }[] = [
  ...VARIANT_NAMES.map(([name, code]) => ({ code, name })),
  ...Object.entries(LANGUAGE_NAMES).flatMap(([code, names]) => names.map((name) => ({ code, name }))),
].map(({ code, name }) => ({
  code,
  pattern: new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(name)}(?![\\p{L}\\p{N}])`, 'iu'),
}));

/** The language a text names (`German Trailer 2`, `Trailer (Deutsch)`), or null. A dialect name beats its base language. */
export function namedLanguage(text: string): string | null {
  let best: { code: string; index: number; length: number } | null = null;
  for (const { code, pattern } of NAME_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    if (!best || match.index < best.index || (match.index === best.index && match[0].length > best.length)) {
      best = { code, index: match.index, length: match[0].length };
    }
  }
  return best?.code ?? null;
}
