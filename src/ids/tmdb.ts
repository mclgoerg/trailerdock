/**
 * TMDB as an id and title source (needs `TMDB_API_KEY`): the TMDB id (from the offline map or `/find`), localized titles
 * (translations) for title matching, the release year and the original language. One request per title when the id is
 * known. The key travels as `api_key` (v3) or a Bearer header (v4); both are redacted everywhere.
 */
import type { Http } from '../net/http.js';
import type { LimitFn } from '../net/limiter.js';
import type { MediaType } from '../providers/types.js';

/** Bearer header for v4 read tokens (long), `api_key` parameter for v3 keys. */
export function tmdbAuth(apiKey: string): { headers: Record<string, string>; param?: string } {
  return apiKey.length > 40
    ? { headers: { Authorization: `Bearer ${apiKey}` } }
    : { headers: {}, param: apiKey };
}

export interface TmdbInfo {
  tmdbId: string;
  /** Base language → title (`de` → `Die Odyssee`), English first. */
  titles: Record<string, string>;
  year?: number;
  /** `YYYY-MM-DD` (release or first air date). */
  released?: string;
  originalLanguage?: string;
  originalTitle?: string;
}

interface Details {
  id?: number;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  original_language?: string;
  release_date?: string;
  first_air_date?: string;
  translations?: { translations?: { iso_639_1?: string; data?: { title?: string; name?: string } }[] };
}

export function createTmdbIds({
  http,
  apiKey,
  base = 'https://api.themoviedb.org/3',
  limiter,
}: {
  http: Http;
  apiKey: string;
  base?: string;
  limiter?: LimitFn;
}) {
  const auth = tmdbAuth(apiKey);
  const get = <T>(path: string, params: Record<string, string> = {}, signal?: AbortSignal) => {
    const url = new URL(`${base}${path}`);
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    if (auth.param) url.searchParams.set('api_key', auth.param);
    return http.getJson<T>(url.href, {
      headers: auth.headers,
      allowHosts: [new URL(base).hostname],
      limiter,
      signal,
      timeoutMs: 3500,
    });
  };

  return {
    enabled: !!apiKey,
    /**
     * TMDB ids of the title lists a region cares about (popular, upcoming or on the air, trending), most prominent first, for
     * the daily seeding. `pages` pages of 20 per list. A failing list is skipped; the others still count.
     */
    async lists(kind: 'movie' | 'tv', region: string, pages = 3, signal?: AbortSignal): Promise<string[]> {
      const paths =
        kind === 'movie'
          ? [`/trending/movie/week`, `/movie/popular`, `/movie/upcoming`]
          : [`/trending/tv/week`, `/tv/popular`, `/tv/on_the_air`];
      const out = new Set<string>();
      for (let page = 1; page <= pages; page += 1) {
        for (const path of paths) {
          const answer = await get<{ results?: { id?: number }[] }>(
            path,
            { page: String(page), ...(path.startsWith('/trending') ? {} : { region }) },
            signal,
          ).catch(() => null);
          for (const r of answer?.results ?? []) if (r.id !== undefined) out.add(String(r.id));
        }
      }
      return [...out];
    },
    /** Null when TMDB does not know the title. Throws `HttpError` when TMDB fails. */
    async lookup(
      imdbId: string,
      type: MediaType,
      knownId?: string,
      signal?: AbortSignal,
    ): Promise<TmdbInfo | null> {
      const kind = type === 'series' ? 'tv' : 'movie';
      let id = knownId;
      if (!id) {
        const found = await get<{ movie_results?: { id: number }[]; tv_results?: { id: number }[] }>(
          `/find/${encodeURIComponent(imdbId)}`,
          { external_source: 'imdb_id' },
          signal,
        );
        const results = kind === 'tv' ? found?.tv_results : found?.movie_results;
        id = results?.[0]?.id !== undefined ? String(results[0].id) : undefined;
      }
      if (!id) return null;
      const data = await get<Details>(
        `/${kind}/${id}`,
        { append_to_response: 'translations', language: 'en-US' },
        signal,
      );
      if (!data) return null;
      const titles: Record<string, string> = {};
      const english = data.title ?? data.name;
      if (english) titles['en'] = english;
      for (const t of data.translations?.translations ?? []) {
        const lang = t.iso_639_1;
        const title = t.data?.title || t.data?.name;
        if (lang && title && !titles[lang]) titles[lang] = title;
      }
      const year = Number((data.release_date ?? data.first_air_date ?? '').slice(0, 4));
      return {
        tmdbId: id,
        titles,
        year: Number.isFinite(year) && year > 1800 ? year : undefined,
        released: /^\d{4}-\d{2}-\d{2}$/.test(data.release_date ?? data.first_air_date ?? '')
          ? (data.release_date ?? data.first_air_date)
          : undefined,
        originalLanguage: data.original_language,
        originalTitle: data.original_title ?? data.original_name,
      };
    },
  };
}

export type TmdbIds = ReturnType<typeof createTmdbIds>;
