/**
 * Ported and extended from trailers-ng `src/providers/mubi.js` (MIT, Copyright (c) 2026 skoruppa; see
 * THIRD_PARTY_NOTICES.md). Changes: TypeScript, region-aware `Client-Country`, `market-code` evidence (the weakest class).
 */
import { BROWSER_USER_AGENT, httpsUrl } from '../net/http.js';
import { createLimiter, type Limiter } from '../net/limiter.js';
import { baseLanguage } from '../selection/language.js';
import { marketCountries, marketCountry } from './markets.js';
import type { Candidate, LookupContext, TrailerProvider } from './types.js';
import { candidateId } from './util.js';

/** `Client-Country` for a language: its country (`de-AT` → `AT`), else the language's main country, where MUBI has a market. */
export function mubiCountry(language: string): string | null {
  return marketCountry(language, 'mubi');
}

/**
 * `_de_de_` in the file name: the first group is the market's language, the second its country, and a further two-letter group
 * may follow (`_en_us_jp_1003.389_1920_1080_<ts>.mp4`). It names the market, not necessarily the audio: see `trailerAudio`.
 */
export function trailerLanguage(url: string): string | null {
  return /_([a-z]{2})_[a-z]{2}(?:_[a-z]{2})*_\d[\d._]*\.mp4$/.exec(url)?.[1] ?? null;
}

/**
 * The audio language MUBI's file probably has, from its market code and the title's original language. It is a guess and always
 * `market-code` evidence (measured 2026-12-22 with a language ID on the audio): `fr_fr` for F1 and `pt_br` for Dune are English,
 * `en_us` for Spirited Away is an English dub, `mdhd` repeats the market or the encoder default. Hollywood films do have real
 * `it_it`, `de_de` dubs, and a file of a foreign-language original in another market is mostly the original audio with
 * subtitles, so those are the guesses: the market's language for an English original or an original in that language, else
 * the original language. Selection uses such a file only where no source with a track or a label has the language.
 */
export function trailerAudio(code: string, original?: string): Candidate['audio'][number] {
  const origin = original ? baseLanguage(original) : '';
  const market = baseLanguage(code);
  if (!origin || origin === market || origin === 'en') return { lang: code, evidence: 'market-code' };
  return { lang: origin, evidence: 'market-code' };
}

interface MubiFilm {
  optimised_trailers?: { url?: string; profile?: string }[];
  trailer_url?: string;
  stills?: { retina?: string; standard?: string };
}

interface Option {
  url: string;
  height: number;
  profile: string;
}

export function trailerOptions(film: MubiFilm | null): Option[] {
  const options = (Array.isArray(film?.optimised_trailers) ? film.optimised_trailers : [])
    .map((item) => ({
      url: httpsUrl(item?.url),
      height: Number(/^(\d+)p$/.exec(item?.profile ?? '')?.[1]) || 0,
      profile: item?.profile ?? '',
    }))
    .filter((item): item is Option => !!item.url)
    .sort((a, b) => b.height - a.height);
  if (options.length) return options;
  const url = httpsUrl(film?.trailer_url);
  return url ? [{ url, height: Number(/\/(\d+)p-/.exec(url)?.[1]) || 0, profile: '' }] : [];
}

export interface MubiOptions {
  base?: string;
  limiter?: Limiter;
}

export function createMubiProvider({
  base = 'https://api.mubi.com',
  limiter = createLimiter({ concurrency: 2, intervalMs: 200, maxWaitMs: 4000 }),
}: MubiOptions = {}): TrailerProvider {
  const apiHost = new URL(base).hostname;
  async function forLanguage(ctx: LookupContext, language: string, order: number): Promise<Candidate | null> {
    const country = mubiCountry(language);
    if (!country || !ctx.ids.mubi) return null;
    const film = await ctx.http.getJson<MubiFilm>(`${base}/v3/films/${ctx.ids.mubi}`, {
      headers: { 'User-Agent': BROWSER_USER_AGENT, Client: 'web', 'Client-Country': country },
      allowHosts: [apiHost],
      signal: ctx.signal,
      limiter,
      timeoutMs: 3500,
    });
    const [best] = trailerOptions(film);
    if (!best || new URL(best.url).hostname !== 'trailers.mubicdn.net') return null;
    const code = trailerLanguage(best.url);
    if (!code) {
      ctx.log({
        level: 'info',
        providerId: 'mubi',
        message: `${country}: no language code in ${new URL(best.url).pathname.split('/').pop()}`,
      });
      return null;
    }

    // `mdhd` is no evidence either: it repeats the market code (Parasite's `fr_fr` file says `fra` and is Korean) or the encoder
    // default `eng`, so the file is not probed.
    const audio = trailerAudio(code, ctx.ids.originalLanguage);
    const guessed = baseLanguage(audio.lang) !== baseLanguage(code);

    return {
      id: candidateId('mubi', new URL(best.url).pathname),
      providerId: 'mubi',
      sourceLabel: 'MUBI',
      title: 'Trailer',
      description: `MUBI · ${guessed ? `market ${code}, ${audio.lang} assumed (original language)` : `market ${code}`} · audio not verified`,
      kind: 'trailer',
      url: best.url,
      container: 'mp4',
      height: best.height || undefined,
      thumbnail: httpsUrl(film?.stills?.retina) ?? httpsUrl(film?.stills?.standard) ?? undefined,
      audio: [audio],
      order,
    };
  }

  return {
    id: 'mubi',
    languages: 'all',
    countries: marketCountries('mubi'),
    label: 'MUBI',
    kind: 'direct',
    // Outlasts the host queue (`maxWaitMs` 20 s) when the indexer works on many titles at once.
    timeoutMs: 30_000,
    // The audio language of a file depends on the title's original language.
    cacheKeyIds: (ids) => [ids.mubi, ids.originalLanguage],
    hasIds: (ids) => !!ids.mubi,
    supports: (lang) => mubiCountry(lang) !== null,
    async fetch(ctx) {
      if (!ctx.ids.mubi) {
        ctx.log({ level: 'info', providerId: 'mubi', message: 'no MUBI id' });
        return [];
      }
      // One `Client-Country` per wanted language; identical trailers collapse in the dedupe step.
      const countries = new Map<string, string>();
      for (const language of ctx.languages) {
        const country = mubiCountry(language);
        if (country && !countries.has(country)) countries.set(country, language);
      }
      const results = await Promise.all(
        [...countries.values()].map((language, index) => forLanguage(ctx, language, index)),
      );
      const unique = new Map<string, Candidate>();
      for (const c of results) if (c && !unique.has(c.id)) unique.set(c.id, c);
      return [...unique.values()];
    },
  };
}
