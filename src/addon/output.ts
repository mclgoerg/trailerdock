import type { OutputItem } from '../history/types.js';
import type { SelectedItem } from '../selection/types.js';
import type { TokenPayload, Tokens } from './tokens.js';
import type { MediaType } from '../providers/types.js';
import type { Settings } from '../settings/schema.js';
import { UNKNOWN_LANGUAGE } from '../selection/curation.js';
import { baseLanguage } from '../selection/language.js';

const names = new Intl.DisplayNames(['en'], { type: 'language' });

/** Languages whose regional variants differ enough that the region belongs in the name. */
const DIALECT_LANGUAGES = new Set(['pt', 'es', 'fr', 'zh']);

const dialectNames = new Intl.DisplayNames(['en'], { type: 'language', languageDisplay: 'dialect' });

/** `de-DE` → `German`; `pt-BR` → `Brazilian Portuguese`. */
export function languageName(tag: string): string {
  try {
    const base = baseLanguage(tag);
    return (DIALECT_LANGUAGES.has(base) && /-/.test(tag) ? dialectNames.of(tag) : names.of(base)) ?? tag;
  } catch {
    return tag;
  }
}

const sourceLabel = (item: SelectedItem): string => item.candidate.sourceLabel ?? item.candidate.providerId;

const KIND_NAMES = { trailer: 'Trailer', teaser: 'Teaser', final: 'Final Trailer', clip: 'Clip' } as const;

/** `Trailer 3`, `Teaser`, `Final Trailer`: what the source title says, else the candidate's own kind. */
function kindName(item: SelectedItem): string {
  const own = item.candidate.kind;
  // An episode page is not a trailer made for the season: say so.
  if (item.label.episode && (item.label.kind ?? 'trailer') === 'trailer') return 'Preview';
  const name = KIND_NAMES[item.label.kind ?? (own === 'teaser' || own === 'clip' ? own : 'trailer')];
  return item.label.number ? `${name} ${item.label.number}` : name;
}

/**
 * Short and leading with what differs, because clients truncate at about 25 to 30 characters and show nothing but
 * the name: `S1 · Trailer 3 · DE · Filmstarts`, `Teaser · DE · Apple TV`. The quality is added by `itemTitles` only
 * where names would otherwise be alike.
 */
export function itemTitle(item: SelectedItem, withQuality = false): string {
  return [
    item.label.season ? `S${item.label.season}` : undefined,
    kindName(item),
    item.evidence === 'unknown' ? UNKNOWN_LANGUAGE : baseLanguage(item.language).toUpperCase(),
    sourceLabel(item),
    withQuality && item.height ? `${item.height}p` : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** Distinct names for a whole answer: quality is added where names collide and the heights differ, `#n` otherwise. */
export function itemTitles(selected: SelectedItem[]): string[] {
  const names = selected.map((item) => itemTitle(item));
  const groups = new Map<string, number[]>();
  for (const [i, name] of names.entries()) groups.set(name, [...(groups.get(name) ?? []), i]);
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const heights = new Set(group.map((i) => selected[i]!.height));
    if (heights.size > 1) for (const i of group) names[i] = itemTitle(selected[i]!, true);
  }
  const seen = new Map<string, number>();
  return names.map((name) => {
    const count = (seen.get(name) ?? 0) + 1;
    seen.set(name, count);
    return count === 1 ? name : `${name} #${count}`;
  });
}

/** `Staffel 7 Trailer (2) DF · Filmstarts · German audio (label) · 720p`: the long form, with the source title. */
export function itemDescription(item: SelectedItem): string {
  return [
    item.candidate.title,
    sourceLabel(item),
    item.evidence === 'unknown'
      ? 'language unknown (no source states it)'
      : item.evidence === 'market-code'
        ? `${languageName(item.language)} market file (audio not verified)`
        : `${languageName(item.language)} audio (${item.evidence})`,
    item.height ? `${item.height}p` : undefined,
    item.fallback && item.evidence !== 'unknown' ? 'fallback language' : undefined,
  ]
    .filter(Boolean)
    .join(' · ');
}

/** What a stream name and description say, read back (the index stores only the output items). */
export interface ItemFacts {
  season?: number;
  /** Base language code, upper case as in the name (`DE`). */
  language?: string;
  source?: string;
  height?: number;
  fallback: boolean;
  /** The name says `??`: no source states the audio language. */
  languageUnknown?: boolean;
}

/** The inverse of `itemTitle` / `itemDescription`: season, language, source and quality of a published stream. */
export function describeItem(item: { title: string; description?: string }): ItemFacts {
  const parts = item.title.replace(/ #\d+$/, '').split(' · ');
  const season = /^S(\d+)$/.exec(parts[0] ?? '')?.[1];
  // The kind name (`Trailer 3`, `Final Trailer`) sits between the season and the language code.
  const at = parts.findIndex((p, i) => i > 0 && /^([A-Z]{2,3}|\?\?)$/.test(p));
  const rest = at < 0 ? [] : parts.slice(at + 1);
  const quality = rest.findLast((p) => /^\d{3,4}p$/.test(p));
  const height = quality ?? /(?:^| · )(\d{3,4})p(?: · |$)/.exec(item.description ?? '')?.[1];
  return {
    ...(season ? { season: Number(season) } : {}),
    ...(at >= 0 ? { language: parts[at]! } : {}),
    ...(rest.filter((p) => p !== quality).length
      ? { source: rest.filter((p) => p !== quality).join(' · ') }
      : {}),
    ...(height ? { height: parseInt(height, 10) } : {}),
    fallback: /(?:^| · )fallback language$/.test(item.description ?? ''),
    ...(parts[at] === UNKNOWN_LANGUAGE ? { languageUnknown: true } : {}),
  };
}

export interface OutputContext {
  publicUrl: string;
  tokens: Tokens;
  imdbId: string;
  type: MediaType;
  settings: Pick<Settings, 'preferredQuality' | 'addonUrls'>;
  /**
   * Set for provisional answers: our own `/hls` and `/play` URLs get a lowercase `expire=<epoch>` parameter, which
   * AIOMetadata's cache honours, so it stops caching the answer after minutes instead of 24 hours.
   */
  expireAt?: number;
  /** The languages each provider was asked for; a token carries its provider's list. */
  languagesFor: (providerId: string) => string[];
  /** Called for every `/hls` URL handed out: the trimmed master can be built ahead of the first play. */
  onHls?: (token: string, payload: TokenPayload, masterUrl?: string) => void;
}

/** URL a client gets for a selected item: own trimmed master, stable play redirect, or the source URL. */
function itemUrl(item: SelectedItem, ctx: OutputContext): string {
  const base = ctx.publicUrl.replace(/\/+$/, '');
  const expiry = ctx.expireAt ? `?expire=${ctx.expireAt}` : '';
  const common = {
    providerId: item.candidate.providerId,
    candidateId: item.candidate.id,
    imdbId: ctx.imdbId,
    type: ctx.type,
    languages: ctx.languagesFor(item.candidate.providerId),
    ...(item.candidate.providerId === 'stremio-addon' ? { addonUrls: ctx.settings.addonUrls } : {}),
  };
  if (item.mode === 'hls-trim') {
    const payload: TokenPayload = {
      ...common,
      language: item.language,
      quality: ctx.settings.preferredQuality,
    };
    const token = ctx.tokens.issue('hls', payload);
    ctx.onHls?.(token, payload, item.candidate.hls?.masterUrl);
    return `${base}/hls/${token}.m3u8${expiry}`;
  }
  if (item.mode === 'play') return `${base}/play/${ctx.tokens.issue('play', common)}${expiry}`;
  return item.candidate.url!;
}

export function buildOutputItems(selected: SelectedItem[], ctx: OutputContext): OutputItem[] {
  const titles = itemTitles(selected);
  return selected.map((item, i) => ({
    title: titles[i]!,
    url: itemUrl(item, ctx),
    thumbnail: item.candidate.thumbnail,
    description: itemDescription(item),
  }));
}
