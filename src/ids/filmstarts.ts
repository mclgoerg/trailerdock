/**
 * AlloCiné/Filmstarts id for a title the id map does not know: `GET /_/autocomplete/{query}` (JSON, no key). A promoted
 * (sponsored) row is prepended to every answer and ignored. Only an exact normalized title (label or original label),
 * the right facet and a year within one year count; ambiguous answers are no match.
 */
import { BROWSER_USER_AGENT, type Http } from '../net/http.js';
import type { LimitFn } from '../net/limiter.js';
import { normalizeTitle } from '../providers/util.js';
import type { MediaType } from '../providers/types.js';

interface Row {
  facet?: string;
  entity_id?: string;
  label?: string;
  original_label?: string;
  sponsored?: boolean;
  data?: { year?: string };
}

/** Like `normalizeTitle`, but an apostrophe does not split a word ("Germany's" = "Germanys"). */
const normalize = (value: string): string => normalizeTitle(value.replace(/['’`´]/g, ''));

export function matchAutocomplete(
  rows: Row[],
  input: { titles: string[]; year?: number; type: MediaType },
): string | undefined {
  const wanted = new Set(input.titles.map(normalize).filter(Boolean));
  const facet = input.type === 'series' ? 'series' : 'movie';
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.sponsored || row.facet !== facet || !row.entity_id || !/^\d+$/.test(row.entity_id)) continue;
    const names = [row.label, row.original_label].filter((n): n is string => !!n).map(normalize);
    if (!names.some((n) => wanted.has(n))) continue;
    // A title and a year must both match; without a year on either side the match is too weak.
    const year = Number(row.data?.year);
    if (!input.year || !Number.isFinite(year) || Math.abs(year - input.year) > 1) continue;
    ids.add(row.entity_id);
  }
  return ids.size === 1 ? [...ids][0] : undefined;
}

export function createFilmstartsSearch({
  http,
  limiter,
  base = 'https://www.filmstarts.de',
}: {
  http: Http;
  limiter?: LimitFn;
  base?: string;
}) {
  return {
    /** The Filmstarts id (= `allocine` for movies, `allocineSeries` for series), or undefined. Throws when it fails. */
    async findId(
      input: { titles: string[]; year?: number; type: MediaType },
      signal?: AbortSignal,
    ): Promise<string | undefined> {
      let answered = 0;
      let lastError: Error | undefined;
      for (const title of [...new Set(input.titles.filter(Boolean))].slice(0, 2)) {
        try {
          const data = await http.getJson<{ results?: Row[] }>(
            `${base}/_/autocomplete/${encodeURIComponent(title)}`,
            {
              headers: { 'User-Agent': BROWSER_USER_AGENT },
              allowHosts: [new URL(base).hostname],
              limiter,
              signal,
              timeoutMs: 3000,
            },
          );
          answered += 1;
          const found = matchAutocomplete(data?.results ?? [], { ...input, titles: input.titles });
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

export type FilmstartsSearch = ReturnType<typeof createFilmstartsSearch>;
