/**
 * Apple TV id from JustWatch's unofficial public GraphQL API (no key): one title search returns the IMDb id and the
 * Apple TV Store deep link with the `umc.cmc.*` id. Only an exact IMDb match counts. The API is unofficial, so the
 * caller keeps it behind a feature flag and a long cache; a failure is never "not found".
 */
import { BROWSER_USER_AGENT, type Http } from '../net/http.js';
import type { LimitFn } from '../net/limiter.js';
import type { ExternalIds, MediaType } from '../providers/types.js';

const QUERY = `query Q($country: Country!, $language: Language!, $filter: TitleFilter) {
  popularTitles(country: $country, first: 5, filter: $filter) {
    edges { node { objectType
      ... on Movie { content(country: $country, language: $language) { title originalReleaseYear externalIds { imdbId } } offers(country: $country, platform: WEB) { package { shortName } standardWebURL } }
      ... on Show { content(country: $country, language: $language) { title originalReleaseYear externalIds { imdbId } } offers(country: $country, platform: WEB) { package { shortName } standardWebURL } }
    } }
  }
}`;

interface Node {
  objectType?: string;
  content?: { title?: string; originalReleaseYear?: number; externalIds?: { imdbId?: string } };
  offers?: { package?: { shortName?: string }; standardWebURL?: string }[];
}

const APPLE_PACKAGES = new Set(['itu', 'atp']);
/** Shape errors in a row before the source is left alone for a while. */
const BREAKER_STRIKES = 5;
const BREAKER_HOURS = 6;

const APPLE_URL =
  /^https:\/\/tv\.apple\.com\/[a-z]{2}\/(movie|show)\/[^/]+\/(umc\.cmc\.[a-z0-9]+)(?:[/?#]|$)/i;

/** The Apple id of the node whose IMDb id equals `imdbId`, or undefined (also for no Apple offer). */
export function appleFromNodes(
  nodes: Node[],
  imdbId: string,
  type: MediaType,
): ExternalIds['apple'] | undefined {
  const node = nodes.find((n) => n.content?.externalIds?.imdbId === imdbId);
  if (!node) return undefined;
  const wanted = type === 'series' ? 'show' : 'movie';
  for (const offer of node.offers ?? []) {
    // `itu` = Apple TV Store (rent/buy), `atp` = Apple TV+ (the originals, which have no store offer).
    if (!APPLE_PACKAGES.has(offer.package?.shortName ?? '')) continue;
    const m = APPLE_URL.exec(offer.standardWebURL ?? '');
    if (m && m[1]!.toLowerCase() === wanted) return { id: m[2]!, kind: wanted, source: 'search' };
  }
  return undefined;
}

/** The circuit breaker is open: not an error of this title, the source is simply skipped. */
export class JustWatchPausedError extends Error {
  constructor() {
    super('JustWatch paused after repeated unexpected answers');
    this.name = 'JustWatchPausedError';
  }
}

export function createJustWatch({
  http,
  limiter,
  endpoint = 'https://apis.justwatch.com/graphql',
  now = () => Date.now(),
}: {
  http: Http;
  limiter?: LimitFn;
  endpoint?: string;
  now?: () => number;
}) {
  // An unofficial API: when its answers stop looking like the schema we know, stop asking for some hours.
  let shapeErrors = 0;
  let disabledUntil = 0;
  // Countries JustWatch has no catalogue for (BAD_REQUEST on the locale): remembered, the search goes to the US instead.
  const unsupported = new Set<string>();
  const localeRefused = (data: { errors?: unknown[] } | null | undefined): boolean =>
    // By code first: the text of the message is JustWatch's to reword, a rejected country must not count as a changed schema.
    !!data?.errors?.some(
      (e) =>
        (e as { extensions?: { code?: unknown } })?.extensions?.code === 'BAD_REQUEST' ||
        /locale by the country code/i.test(String((e as { message?: unknown })?.message)),
    );
  return {
    /** True while the circuit breaker is open. */
    disabled: (): boolean => now() < disabledUntil,
    /**
     * `undefined` = no exact match or no Apple offer (a real answer, cacheable). Throws when JustWatch fails.
     * Searches the given titles in order (at most two) until the IMDb id shows up. The Apple id is the same everywhere, only the
     * catalogue differs, so the search runs in the country of the requesting profile (`country`, ISO 3166; default `US`), and
     * in the US when JustWatch has no such country.
     */
    async findApple(
      input: { imdbId: string; type: MediaType; titles: string[]; country?: string },
      signal?: AbortSignal,
    ): Promise<ExternalIds['apple'] | undefined> {
      if (now() < disabledUntil) throw new JustWatchPausedError();
      let answered = 0;
      let lastError: Error | undefined;
      type Answer = {
        data?: { popularTitles?: { edges?: { node?: Node }[] } };
        errors?: unknown[];
      };
      const ask = (title: string, country: string) =>
        http.getJson<Answer>(endpoint, {
          method: 'POST',
          body: JSON.stringify({
            query: QUERY,
            variables: {
              country,
              language: country === 'DE' ? 'de' : 'en',
              filter: { searchQuery: title },
            },
          }),
          headers: { 'Content-Type': 'application/json', 'User-Agent': BROWSER_USER_AGENT },
          allowHosts: [new URL(endpoint).hostname],
          limiter,
          signal,
          timeoutMs: 4000,
        });
      const wanted = /^[A-Z]{2}$/.test(input.country ?? '') ? input.country! : 'US';
      for (const title of [...new Set(input.titles.filter(Boolean))].slice(0, 2)) {
        try {
          let country = unsupported.has(wanted) ? 'US' : wanted;
          let data = await ask(title, country);
          if (localeRefused(data) && country !== 'US') {
            // Not an unexpected shape: this country has no catalogue. Remember it and search the US.
            unsupported.add(country);
            country = 'US';
            data = await ask(title, country);
          }
          if (!data || data.errors?.length || !Array.isArray(data.data?.popularTitles?.edges)) {
            shapeErrors += 1;
            if (shapeErrors >= BREAKER_STRIKES) disabledUntil = now() + BREAKER_HOURS * 3600_000;
            throw new Error('JustWatch answer has an unexpected shape');
          }
          shapeErrors = 0;
          answered += 1;
          const nodes = (data.data.popularTitles.edges ?? []).map((e) => e.node ?? {});
          const found = appleFromNodes(nodes, input.imdbId, input.type);
          if (found) return found;
        } catch (error) {
          lastError = error as Error;
        }
      }
      if (!answered && lastError) throw lastError;
      return undefined;
    },
  };
}

export type JustWatch = ReturnType<typeof createJustWatch>;
