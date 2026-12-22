/**
 * Cinemeta's `country` ("Poland", or a list "Poland, United Kingdom, France") to the main language of the first country. This is
 * the last-resort guess for an original language when neither TMDB nor the id map has one, so only countries with one clear main
 * language are listed (not Canada, Belgium, Switzerland, India, ...): a co-production can still be in another language.
 */
const COUNTRY_LANGUAGE: Record<string, string> = {
  poland: 'pl',
  france: 'fr',
  spain: 'es',
  italy: 'it',
  germany: 'de',
  austria: 'de',
  japan: 'ja',
  brazil: 'pt',
  portugal: 'pt',
  turkey: 'tr',
  'south korea': 'ko',
  korea: 'ko',
  'republic of korea': 'ko',
  china: 'zh',
  'hong kong': 'zh',
  taiwan: 'zh',
  russia: 'ru',
  'soviet union': 'ru',
  ukraine: 'uk',
  netherlands: 'nl',
  sweden: 'sv',
  denmark: 'da',
  norway: 'no',
  finland: 'fi',
  greece: 'el',
  hungary: 'hu',
  'czech republic': 'cs',
  czechia: 'cs',
  romania: 'ro',
  mexico: 'es',
  argentina: 'es',
  colombia: 'es',
  chile: 'es',
  thailand: 'th',
  indonesia: 'id',
  vietnam: 'vi',
  iran: 'fa',
  israel: 'he',
  'united states': 'en',
  usa: 'en',
  'united states of america': 'en',
  'united kingdom': 'en',
  uk: 'en',
  ireland: 'en',
  australia: 'en',
  'new zealand': 'en',
};

/** ISO 639-1 code for the first country of a Cinemeta `country` value, or undefined when it is not a clear case. */
export function countryLanguage(country: string | undefined): string | undefined {
  const first = country?.split(',')[0]?.trim().toLowerCase();
  return first ? COUNTRY_LANGUAGE[first] : undefined;
}
