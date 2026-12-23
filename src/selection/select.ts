import type { Quality } from '../hls/rewrite.js';
import type { AudioInfo, Candidate, MediaType } from '../providers/types.js';
import {
  candidateKey,
  distrusted,
  HIDDEN_REASON,
  hiddenTwin,
  listable,
  marked,
  pickLastResort,
  NO_PLACE_REASON,
  NOT_THIS_TITLE_COPY_REASON,
  NOT_THIS_TITLE_REASON,
  WRONG_LANGUAGE_COPY_REASON,
  WRONG_LANGUAGE_REASON,
  USED_NOTE,
  type Curation,
} from './curation.js';
import { mergeInto, sameTrailer } from './dedupe.js';
import { parseLabel, type SourceLabel } from './label.js';
import { matchLanguage, matchRank, type LangMatch } from './language.js';
import { kindOrder, pickPerSeason } from './seasons.js';
import {
  bestAudioMatch,
  compareTuples,
  compatibilityPenalty,
  EVIDENCE_RANK,
  kindRank,
  providerRank,
  qualityDistance,
} from './score.js';
import type { DecisionEntry, DeliveryMode, ResultClass, SelectedItem, SelectionResult } from './types.js';

export interface SelectionSettings {
  preferredLanguage: string;
  fallbackLanguages: string[];
  fallbackEnabled: boolean;
  preferredQuality: Quality;
  maxTrailers: number;
  /** Series: the limit for a series (one trailer per season first); 8 when absent. */
  maxTrailersSeries?: number;
  /** Series: latest season first instead of the spoiler-safe order (series-level and season 1 first, then ascending). */
  latestSeasonFirst?: boolean;
  /**
   * Series: a season without a trailer in the preferred language is filled from the original language, then the fallback
   * languages (independent of `fallbackEnabled`, which still decides a series with no preferred trailer at all).
   */
  fillMissingSeasons?: boolean;
  /** A title that would have no trailer gets one whose audio language no source states (named `??`, result `language-unknown`). */
  unknownLanguageLastResort?: boolean;
}

export interface Qualified {
  index: number;
  candidate: Candidate;
  languageIndex: number;
  match: LangMatch;
  evidence: SelectedItem['evidence'];
  mode: DeliveryMode;
  height?: number;
  /** The language to list it under when it is none of the wanted ones (a pin, the last resort). */
  language?: string;
  /** Why it is listed although the normal rules would not (shown in the decision log). */
  note?: string;
}

type Verdict = { qualified: Qualified } | { reason: string };

const langs = (audio: AudioInfo[]): string =>
  [...new Set(audio.filter((a) => !a.isAudioDescription).map((a) => a.lang))].join(', ') || 'none';

const heightCap = (quality: Quality): number => (quality === 'best-compatible' ? 1080 : quality);

/** Audio description tracks are never what plays; the log keeps them visible. */
export function describeAudio(audio: AudioInfo[]): string {
  const items = audio.map((a) => `${a.lang}${a.isAudioDescription ? '(AD)' : ''}${a.isDefault ? '*' : ''}`);
  return items.length > 8 ? `[${items.slice(0, 7).join(',')},…]` : `[${items.join(',')}]`;
}

/**
 * Which wanted language can this multi-audio HLS start in? Our trimmed master starts in any trimmable language;
 * an untrimmed master starts in its default track only.
 */
function hlsStart(
  candidate: Candidate,
  wanted: string[],
  quality: Quality,
): { languageIndex: number; match: LangMatch; mode: DeliveryMode } | null {
  const hls = candidate.hls!;
  // Trimmability is probed per quality: a cap can leave no variant, and best-compatible needs AVC + AAC.
  const trimmable = hls.trimmable?.[String(quality)] ?? [];
  let best: { languageIndex: number; match: LangMatch; mode: DeliveryMode } | null = null;
  for (const [languageIndex, language] of wanted.entries()) {
    const sources: [string | undefined, DeliveryMode][] = [
      ...trimmable.map((tag): [string, DeliveryMode] => [tag, 'hls-trim']),
      [hls.defaultLang, 'direct'],
    ];
    for (const [tag, mode] of sources) {
      const match = matchLanguage(language, tag);
      if (!match) continue;
      const found = { languageIndex, match, mode };
      const better =
        !best ||
        compareTuples(
          [found.languageIndex, matchRank(found.match)],
          [best.languageIndex, matchRank(best.match)],
        ) < 0 ||
        (found.languageIndex === best.languageIndex &&
          found.match === best.match &&
          mode === 'hls-trim' &&
          best.mode === 'direct');
      if (better) best = found;
    }
    if (best) return best; // wanted languages are tried in order
  }
  return best;
}

function classify(
  index: number,
  candidate: Candidate,
  wanted: string[],
  settings: SelectionSettings,
): Verdict {
  const { preferredQuality: quality } = settings;
  if (!candidate.url) {
    const match = bestAudioMatch(candidate.audio, wanted);
    return {
      reason: match
        ? `${candidate.audio.find((a) => matchLanguage(wanted[match.languageIndex]!, a.lang))?.lang ?? wanted[match.languageIndex]} YouTube trailer found – not directly playable`
        : 'discovery only (YouTube, not directly playable)',
    };
  }
  if (!candidate.audio.length) return { reason: 'no language information' };
  if (candidate.audio.every((a) => a.evidence === 'unknown'))
    return { reason: 'language unknown (no evidence)' };

  let languageIndex: number;
  let match: LangMatch;
  let evidence: Qualified['evidence'];
  let mode: DeliveryMode = 'direct';

  if (candidate.hls?.multiAudio) {
    const start = hlsStart(candidate, settings.fallbackEnabled ? wanted : wanted.slice(0, 1), quality);
    if (!start) {
      const present = bestAudioMatch(candidate.audio, settings.fallbackEnabled ? wanted : wanted.slice(0, 1));
      const defaultLang = candidate.hls.defaultLang ?? '?';
      return {
        reason: present
          ? `multi-audio, default ${defaultLang}, not trimmable`
          : `language not available (audio: ${langs(candidate.audio)}; wanted: ${wanted.join(', ')})`,
      };
    }
    ({ languageIndex, match, mode } = start);
    evidence = 'track';
  } else {
    // Single-audio HLS and plain files: when several tracks exist, only the default one starts.
    const defaults = candidate.audio.filter((a) => a.isDefault);
    const tracks = candidate.audio.length > 1 && defaults.length ? defaults : candidate.audio;
    const best = bestAudioMatch(tracks, wanted);
    if (!best) {
      return { reason: `language ${langs(candidate.audio)} not wanted (wanted: ${wanted.join(', ')})` };
    }
    ({ languageIndex, match } = best);
    evidence = best.track.evidence as Qualified['evidence'];
  }

  if (languageIndex > 0 && !settings.fallbackEnabled) {
    return { reason: `fallback language ${wanted[languageIndex]} disabled` };
  }
  if (mode === 'direct' && (candidate.expiresAt || candidate.viaPlay)) mode = 'play';
  const height =
    mode === 'hls-trim' && candidate.height
      ? Math.min(candidate.height, heightCap(quality))
      : candidate.height;
  return { qualified: { index, candidate, languageIndex, match, evidence, mode, height } };
}

/**
 * Series order by season. Spoiler-safe (default): the series-level trailer first, then season 1 and ascending.
 * `latestSeasonFirst`: newest season first, series-level last. Movies have no season.
 */
function seasonRank(season: number | undefined, latestSeasonFirst: boolean): number {
  if (latestSeasonFirst) return season === undefined ? 1000 : -season;
  return season ?? 0;
}

/** The season only means something for series: a movie trailer "Season …" is not one. */
const itemLabel = (label: SourceLabel, season: number | undefined): SourceLabel => {
  const { kind, number, episode } = label;
  return {
    ...(kind ? { kind } : {}),
    ...(number ? { number } : {}),
    ...(season ? { season } : {}),
    ...(episode ? { episode } : {}),
  };
};

/** The default limit for a series: AIOMetadata's Jellyfin layer shows up to 8 trailers. */
const DEFAULT_MAX_TRAILERS_SERIES = 8;

const rankKey = (
  q: Qualified,
  quality: Quality,
  season: (q: Qualified) => number,
  kind: (q: Qualified) => number,
): number[] => [
  // A season's language is settled before ranking (one language per season), so the season leads for a series.
  season(q),
  q.languageIndex,
  // A language guessed from a market code is ranked below every other source.
  q.evidence === 'market-code' ? 1 : 0,
  kind(q),
  // A regionless tag of another dialect (`es` for an es-MX wish) comes after every tag of the right dialect; among those, a
  // low-resolution safety-net preview comes after every real trailer, before the match level counts.
  q.match === 'loose' ? 1 : 0,
  q.candidate.lowFi ? 1 : 0,
  matchRank(q.match),
  EVIDENCE_RANK[q.evidence],
  compatibilityPenalty(q.candidate, quality),
  qualityDistance(q.height, quality),
  kindRank(q.candidate.kind),
  providerRank(q.candidate.providerId),
  q.candidate.order ?? 0,
  q.index,
];

/** Movies: the best `maxTrailers` in rank order. */
function limit(kept: Qualified[], settings: SelectionSettings, reasons: Map<number, string>): Qualified[] {
  for (const q of kept.slice(settings.maxTrailers))
    reasons.set(q.index, `over limit (maxTrailers=${settings.maxTrailers})`);
  return kept.slice(0, settings.maxTrailers);
}

/**
 * Series: one trailer per season first (series-level counts as a season), so that every season is represented before a
 * season gets a second trailer. Within a season: trailer, final trailer, teaser, clip, then the best language
 * evidence and quality.
 *
 * **Slots** are given out in this order, **display order** is a separate matter (`kept` is already in season order, so the
 * chosen ones keep it whatever their language):
 *   1. the preferred-language trailer of each season, the series-level one first (over the cap: the profile's seasons first),
 *   2. with `filling` (a series that fills seasons and has preferred trailers): one fill trailer (original or fallback
 *      language) for each season that has none, in the profile's season order; never more than one, and they only take
 *      slots the preferred trailers left free,
 *   3. what the limit still leaves free, the next best preferred trailers in rank order.
 */
function perSeason(
  kept: Qualified[],
  labels: Map<number, SourceLabel>,
  settings: SelectionSettings,
  reasons: Map<number, string>,
  filling: boolean,
): Qualified[] {
  const cap = settings.maxTrailersSeries ?? DEFAULT_MAX_TRAILERS_SERIES;
  const quality = settings.preferredQuality;
  // Rank inside a season; ties go to the one that comes first in `kept` (already in output order).
  const pick = pickPerSeason(kept, {
    title: (q) => q.candidate.title,
    rank: (q) =>
      // An episode page only serves a season that has no other trailer in its language.
      (labels.get(q.index)?.episode ? 1e9 : 0) +
      (q.evidence === 'market-code' ? 1e7 : 0) +
      kindOrder(labels.get(q.index)?.kind ?? q.candidate.kind) * 2e6 +
      (q.match === 'loose' ? 8e5 : 0) +
      (q.candidate.lowFi ? 4e5 : 0) +
      matchRank(q.match) * 1e5 +
      EVIDENCE_RANK[q.evidence] * 1e4 +
      compatibilityPenalty(q.candidate, quality) * 1e3 +
      Math.min(qualityDistance(q.height, quality), 999),
    limit: Infinity,
  });
  // With `filling`, every kept trailer in another language than the preferred one is a fill trailer (a season that has a
  // preferred trailer keeps only that language).
  const isFill = (q: Qualified): boolean => filling && q.languageIndex > 0;
  const isLevel = (q: Qualified): boolean => labels.get(q.index)?.season === undefined;
  // More seasons than slots: the series-level trailer stays, then the seasons in the profile's order (the oldest ones
  // for the spoiler-safe order, the newest ones for latest-first).
  const take = (group: Qualified[], slots: number): Qualified[] => {
    const level = group.find(isLevel);
    const numbered = group.filter((q) => q !== level);
    return [...(level ? [level] : []), ...numbered.slice(0, Math.max(0, slots - (level ? 1 : 0)))];
  };
  const chosen = new Set(
    take(
      pick.primary.filter((q) => !isFill(q)),
      cap,
    ),
  );
  for (const q of take(
    pick.primary.filter((q) => isFill(q) && !isLevel(q)),
    cap - chosen.size,
  ))
    chosen.add(q);
  // An episode page is only the season's trailer when the season has no other: never a second one.
  const seasonOf = (q: Qualified): number => labels.get(q.index)?.season ?? 0;
  const isEpisode = (q: Qualified): boolean => labels.get(q.index)?.episode === true;
  const real = new Set(pick.primary.filter((q) => !isEpisode(q)).map(seasonOf));
  for (const q of pick.spare) {
    if (chosen.size >= cap) break;
    if (isEpisode(q) && real.has(seasonOf(q))) continue;
    if (!isFill(q)) chosen.add(q);
  }
  for (const q of kept) {
    if (chosen.has(q)) continue;
    const season = labels.get(q.index)?.season;
    reasons.set(
      q.index,
      isFill(q) && !pick.primary.includes(q)
        ? `season ${season} already has a fill trailer`
        : pick.primary.includes(q)
          ? `over limit (maxTrailersSeries=${cap})`
          : `${season ? `season ${season}` : 'series'} already has a trailer, no free slot (maxTrailersSeries=${cap})`,
    );
  }
  return kept.filter((q) => chosen.has(q));
}

/**
 * Selection rules of brief 4.4: language match with evidence, "starts in the preferred language", dedupe, order,
 * limit, result class. Every candidate ends with exactly one decision entry.
 */
export function selectTrailers(
  stored: Candidate[],
  settings: SelectionSettings,
  type?: MediaType,
  curation?: Curation,
): SelectionResult {
  // What a person marked: another title's trailer never takes part, a wrong language is no language.
  const otherTitle = marked(stored, curation?.wrongTitle);
  const wrongLanguage = marked(stored, curation?.wrongLanguage);
  const candidates = wrongLanguage.size
    ? stored.map((c, i) => (wrongLanguage.has(i) ? distrusted(c) : c))
    : stored;
  const fill = type === 'series' && settings.fillMissingSeasons === true;
  const original = fill ? candidates.find((c) => c.originalLanguage)?.originalLanguage : undefined;
  const wanted = [
    ...new Set([
      settings.preferredLanguage,
      // The original language comes right after the preferred one (unless it is the preferred one).
      ...(original && !matchLanguage(settings.preferredLanguage, original) ? [original] : []),
      ...settings.fallbackLanguages,
    ]),
  ];
  // Filling lets fallback languages through classification; whether a series without any preferred trailer may use them
  // is decided afterwards (`fallbackEnabled`).
  const classifying = fill && !settings.fallbackEnabled ? { ...settings, fallbackEnabled: true } : settings;
  const reasons = new Map<number, string>();
  const qualified: Qualified[] = [];
  let youtubeHit = false;

  const hidden = new Set(curation?.hidden);
  const hiddenFiles = candidates.filter((c) => hidden.has(candidateKey(c)));
  for (const [index, candidate] of candidates.entries()) {
    if (hidden.has(candidateKey(candidate)) || (hiddenFiles.length && hiddenTwin(candidate, hiddenFiles))) {
      reasons.set(index, HIDDEN_REASON);
      continue;
    }
    if (otherTitle.has(index)) {
      reasons.set(index, otherTitle.get(index) ? NOT_THIS_TITLE_REASON : NOT_THIS_TITLE_COPY_REASON);
      continue;
    }
    if (wrongLanguage.has(index) && candidate.url) {
      reasons.set(index, wrongLanguage.get(index) ? WRONG_LANGUAGE_REASON : WRONG_LANGUAGE_COPY_REASON);
      continue;
    }
    const verdict = classify(index, candidate, wanted, classifying);
    if ('qualified' in verdict) {
      qualified.push(verdict.qualified);
      continue;
    }
    reasons.set(index, verdict.reason);
    if (
      !candidate.url &&
      bestAudioMatch(candidate.audio, settings.fallbackEnabled ? wanted : wanted.slice(0, 1))
    ) {
      youtubeHit = true;
    }
  }

  // A market code names the storefront, not the audio (MUBI's `fr_fr` F1 file is English): such a candidate counts for a language
  // only where no source with better evidence (a track or a label) has a trailer in it.
  const proven = new Set(
    qualified.filter((q) => q.evidence === 'track' || q.evidence === 'label').map((q) => q.languageIndex),
  );
  for (const q of qualified.filter((q) => q.evidence === 'market-code' && proven.has(q.languageIndex))) {
    reasons.set(
      q.index,
      `${wanted[q.languageIndex]} has a trailer with better language evidence than a market code`,
    );
    qualified.splice(qualified.indexOf(q), 1);
  }

  // An episode page needs a season to count as one (the name and the ranking follow the same rule).
  const labels = new Map<number, SourceLabel>(
    qualified.map((q) => {
      const { episode, ...label } = parseLabel(q.candidate.title);
      return [q.index, episode && label.season ? { ...label, episode } : label];
    }),
  );
  // Only the best available language is returned: fallbacks are not needed when the preferred language has hits. A series
  // that fills seasons decides per season instead (series-level counts as one): a season keeps the trailers of its own
  // best language, so seasons without a preferred trailer get the original, then a fallback language.
  const bestOf = (group: Qualified[]): number => Math.min(...group.map((q) => q.languageIndex));
  const bestLanguage = qualified.length ? bestOf(qualified) : 0;
  const seasonKey = (q: Qualified): number => labels.get(q.index)?.season ?? 0;
  const bestBySeason = new Map<number, number>();
  if (fill && bestLanguage === 0) {
    for (const q of qualified)
      bestBySeason.set(seasonKey(q), Math.min(bestBySeason.get(seasonKey(q)) ?? Infinity, q.languageIndex));
  }
  // A series that fills seasons and has a preferred trailer somewhere: seasons without one get a fill trailer.
  const filling = fill && bestLanguage === 0;
  const rest = qualified.filter((q) => {
    if (fill && !settings.fallbackEnabled && bestLanguage > 0) {
      // No preferred trailer anywhere: the series follows `fallbackEnabled` (off).
      reasons.set(q.index, `fallback language ${wanted[q.languageIndex]} disabled`);
      return false;
    }
    const best = bestBySeason.get(seasonKey(q)) ?? bestLanguage;
    // The series-level slot is no fill slot: when any season has a preferred trailer, a series-level trailer in another
    // language is not added.
    if (filling && seasonKey(q) === 0 && q.languageIndex > 0) {
      reasons.set(
        q.index,
        `the series has trailers in ${wanted[0]}: no series-level ${wanted[q.languageIndex]} fill`,
      );
      return false;
    }
    if (q.languageIndex === best) return true;
    reasons.set(
      q.index,
      bestBySeason.size
        ? `${seasonKey(q) ? `season ${seasonKey(q)}` : 'the series'} has a trailer in ${wanted[best]}`
        : `language ${wanted[q.languageIndex]} not needed (${wanted[bestLanguage]} available)`,
    );
    return false;
  });

  const seasonOf = (q: Qualified): number | undefined =>
    type === 'series' ? labels.get(q.index)?.season : undefined;
  const season = (q: Qualified): number => seasonRank(seasonOf(q), settings.latestSeasonFirst === true);
  // A series lists the trailer of a season before its final trailer, teaser and clip; a movie ranks them last.
  // An episode page ranks behind every other trailer of its season.
  const kind = (q: Qualified): number =>
    type === 'series'
      ? kindOrder(labels.get(q.index)?.kind ?? q.candidate.kind) + (labels.get(q.index)?.episode ? 10 : 0)
      : 0;
  rest.sort((a, b) =>
    compareTuples(
      rankKey(a, settings.preferredQuality, season, kind),
      rankKey(b, settings.preferredQuality, season, kind),
    ),
  );

  // A season label on both sides that differs means two seasons' trailers, however alike they are in length.
  const sameSeason = (a: Qualified, b: Qualified): boolean => {
    const [x, y] = [labels.get(a.index)?.season, labels.get(b.index)?.season];
    return type !== 'series' || x === undefined || y === undefined || x === y;
  };
  const kept: Qualified[] = [];
  const keptCandidates = new Map<number, Candidate>();
  for (const q of rest) {
    const twin = kept.find((k) =>
      sameTrailer(
        keptCandidates.get(k.index)!,
        wanted[k.languageIndex]!,
        q.candidate,
        wanted[q.languageIndex]!,
        sameSeason(k, q),
      ),
    );
    if (twin) {
      keptCandidates.set(twin.index, mergeInto(keptCandidates.get(twin.index)!, q.candidate));
      reasons.set(q.index, `duplicate of ${twin.candidate.id}`);
      continue;
    }
    kept.push(q);
    keptCandidates.set(q.index, q.candidate);
  }

  const chosen =
    type === 'series' ? perSeason(kept, labels, settings, reasons, filling) : limit(kept, settings, reasons);

  // What a person decided comes last, so the rules above stay as they are: the pinned trailer goes first (taking a slot),
  // and an empty answer may get the one trailer whose language is unknown.
  const cap =
    type === 'series' ? (settings.maxTrailersSeries ?? DEFAULT_MAX_TRAILERS_SERIES) : settings.maxTrailers;
  const pin = curation?.pin && !hidden.has(curation.pin) ? curation.pin : undefined;
  let limited = chosen;
  if (pin) {
    const already = chosen.find((q) => candidateKey(q.candidate) === pin);
    const pinned = candidates.flatMap((c, index) =>
      c.url && candidateKey(c) === pin && !otherTitle.has(index) ? [index] : [],
    );
    const first = already ?? qualified.find((q) => pinned.includes(q.index));
    const entry =
      first ??
      (pinned.length
        ? (() => {
            const verdict = classify(pinned[0]!, candidates[pinned[0]!]!, wanted, {
              ...settings,
              fallbackEnabled: true,
            });
            return 'qualified' in verdict
              ? verdict.qualified
              : listable(pinned[0]!, candidates[pinned[0]!]!, wanted.length);
          })()
        : undefined);
    if (entry) {
      // The pin bypasses the dedupe: a trailer it duplicates (same file or same length and language) must not appear twice.
      const languageOf = (q: Qualified): string => q.language ?? wanted[q.languageIndex]!;
      const rest = chosen.filter((q) => {
        if (q === already) return false;
        if (already || !sameTrailer(entry.candidate, languageOf(entry), q.candidate, languageOf(q)))
          return true;
        reasons.set(q.index, 'duplicate of the pinned trailer');
        return false;
      });
      for (const q of rest.slice(cap - 1))
        reasons.set(q.index, 'over limit (a pinned trailer took the slot)');
      limited = [{ ...entry, note: 'pinned by you' }, ...rest.slice(0, cap - 1)];
    }
  }
  if (!limited.length && (settings.unknownLanguageLastResort || curation?.allowUnknown)) {
    const index = pickLastResort(
      candidates,
      (i) => hidden.has(candidateKey(candidates[i]!)) || otherTitle.has(i),
      settings.preferredQuality,
      type === 'series',
    );
    if (index !== undefined)
      limited = [
        {
          ...listable(index, candidates[index]!, wanted.length),
          note: 'last resort: no source states the language',
        },
      ];
  }

  // "Use it anyway" comes after everything else, so an answer without it is what it was: the trailer goes behind the others
  // and, when the list is full, takes the place of the last one, never of the first. Hide wins over it.
  const use = (curation?.use ?? []).filter((key) => !hidden.has(key));
  if (use.length) {
    const listed = new Set(limited.map((q) => candidateKey(q.candidate)));
    const added: Qualified[] = [];
    for (const key of use) {
      if (listed.has(key)) continue;
      const matches = candidates.flatMap((c, i) =>
        c.url && candidateKey(c) === key && !otherTitle.has(i) ? [i] : [],
      );
      // Another source may list the same file with a usable label: that copy goes in, as for a pin.
      const index = matches.find((i) => qualified.some((q) => q.index === i)) ?? matches[0];
      if (index === undefined) continue;
      const verdict = classify(index, candidates[index]!, wanted, { ...settings, fallbackEnabled: true });
      const entry =
        qualified.find((q) => q.index === index) ??
        ('qualified' in verdict ? verdict.qualified : listable(index, candidates[index]!, wanted.length));
      added.push({ ...entry, note: USED_NOTE });
    }
    // More marks than places: the newest ones count. What plays first (a pin or the best regular trailer) stays.
    const room = cap - (limited.length ? 1 : 0);
    const extra = added.slice(Math.max(0, added.length - room));
    for (const q of added.slice(0, added.length - extra.length)) {
      const key = candidateKey(q.candidate);
      for (const [i, c] of candidates.entries()) if (candidateKey(c) === key) reasons.set(i, NO_PLACE_REASON);
    }
    for (const q of limited.slice(cap - extra.length))
      reasons.set(q.index, 'over limit (a trailer you added took the slot)');
    limited = [...limited.slice(0, cap - extra.length), ...extra];
  }

  const labelOf = (q: Qualified): SourceLabel => labels.get(q.index) ?? parseLabel(q.candidate.title);
  // The last resort does not fill seasons: an unknown-language trailer is listed for the title, whatever its title says.
  const seasonIn = (q: Qualified): number | undefined =>
    q.evidence === 'unknown' && q.note !== USED_NOTE && !wrongLanguage.has(q.index)
      ? undefined
      : type === 'series'
        ? labelOf(q).season
        : undefined;
  const selected: SelectedItem[] = limited.map((q, i) => ({
    candidate: keptCandidates.get(q.index) ?? q.candidate,
    n: i + 1,
    mode: q.mode,
    language: q.language ?? wanted[q.languageIndex]!,
    languageIndex: q.languageIndex,
    evidence: q.evidence,
    height: q.height,
    fallback: q.languageIndex > 0,
    label: itemLabel(labelOf(q), seasonIn(q)),
    ...(q.note ? { note: q.note } : {}),
  }));

  const selectedByIndex = new Map(limited.map((q, i) => [q.index, selected[i]!]));
  const decisions: DecisionEntry[] = candidates.map((candidate, index) => {
    const item = selectedByIndex.get(index);
    return {
      candidateId: candidate.id,
      providerId: candidate.providerId,
      result: item
        ? {
            decision: 'selected',
            n: item.n,
            mode: item.mode,
            language: item.language,
            height: item.height,
            ...(item.note ? { note: item.note } : {}),
          }
        : { decision: 'dropped', reason: reasons.get(index) ?? 'not selected' },
    };
  });

  // The preferred language counts when it is present at all; filled seasons do not make a fallback answer of it. A pinned
  // trailer leads the answer, and what plays first decides: the class follows it, not the rest of the list.
  const startsWith = (s: SelectedItem): ResultClass =>
    !s.fallback ? 'preferred' : s.evidence === 'unknown' ? 'language-unknown' : 'fallback';
  // Added trailers play after the others, so they only decide the class when there is nothing else.
  const own = selected.filter((s) => s.note !== USED_NOTE);
  const judged = own.length ? own : selected;
  const resultClass: ResultClass = selected.length
    ? limited[0]?.note === 'pinned by you'
      ? startsWith(selected[0]!)
      : judged.some((s) => !s.fallback)
        ? 'preferred'
        : judged.every((s) => s.evidence === 'unknown')
          ? 'language-unknown'
          : 'fallback'
    : youtubeHit
      ? 'youtube-only'
      : 'none';
  return { selected, decisions, resultClass: resultClass as SelectionResult['resultClass'] };
}
