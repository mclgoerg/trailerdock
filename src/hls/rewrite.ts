/**
 * Ported and extended from trailers-ng `src/hls.js` `playlistForLanguage` (MIT, Copyright (c) 2026 skoruppa;
 * see THIRD_PARTY_NOTICES.md). Builds a master that starts in one language.
 *
 * Callers must not route masters with muxed audio (no `EXT-X-MEDIA:TYPE=AUDIO`) through this: such a master has
 * one audio track and nothing to trim; the rewrite reports `muxed-audio` for it.
 */
import {
  absoluteHttpsUri,
  formatAttributes,
  parseMaster,
  type AudioRendition,
  type Variant,
} from '../probe/hls.js';
import { formatTag, parseTag, pickTag } from '../selection/language.js';

export type Quality = 2160 | 1080 | 720 | 'best-compatible';

export interface RewriteOptions {
  /** Target language as BCP-47, e.g. `de-DE`. */
  language: string;
  quality: Quality;
}

interface RewriteStats {
  renditionsBefore: number;
  renditionsAfter: number;
  variantsBefore: number;
  variantsAfter: number;
  /** Kept CDN pathway (PATHWAY-ID, or the host when the playlist has none). */
  pathway?: string;
  /** The concrete audio tag all kept renditions carry, e.g. `de` or `fr-FR`. */
  audioTag?: string;
}

type NotTrimmableReason =
  | 'not-a-playlist'
  | 'not-a-master'
  | 'muxed-audio'
  | 'unsupported-feature'
  | 'drm'
  | 'language-missing'
  | 'no-variant';

export type RewriteResult =
  | { ok: true; playlist: string; stats: RewriteStats }
  | { ok: false; reason: NotTrimmableReason; stats?: RewriteStats };

type VideoFamily = 'avc' | 'hevc' | 'dv' | 'av1' | 'vp9' | 'other' | 'none';
type AudioFamily = 'aac' | 'ac3' | 'ec3' | 'other' | 'none';

function videoFamily(codecs: string[]): VideoFamily {
  for (const c of codecs) {
    if (/^(avc1|avc3)\b/.test(c)) return 'avc';
    if (/^(hvc1|hev1)\b/.test(c)) return 'hevc';
    if (/^(dvh1|dvhe|dvav|dva1)\b/.test(c)) return 'dv';
    if (/^av01\b/.test(c)) return 'av1';
    if (/^vp0?9\b/.test(c)) return 'vp9';
    if (/^(mp4a|ac-3|ec-3|ac-4|opus|flac|alac)\b/.test(c)) continue;
    return 'other';
  }
  return 'none';
}

function audioFamily(codecs: string[]): AudioFamily {
  // Atmos groups list `ac-3,ec-3`; AAC wins over everything else when a variant offers it.
  if (codecs.some((c) => c.startsWith('mp4a'))) return 'aac';
  if (codecs.includes('ec-3')) return 'ec3';
  if (codecs.includes('ac-3')) return 'ac3';
  if (codecs.some((c) => /^(ac-4|opus|flac|alac)\b/.test(c))) return 'other';
  return 'none';
}

function heightCap(quality: Quality): number {
  return quality === 'best-compatible' ? 1080 : quality;
}

function variantAllowed(variant: Variant, quality: Quality): boolean {
  if (variant.height !== null && variant.height > heightCap(quality)) return false;
  const video = videoFamily(variant.codecs);
  const audio = audioFamily(variant.codecs);
  if (quality === 'best-compatible') return video === 'avc' && audio === 'aac';
  // One AAC group is enough; EC-3 (Atmos) only pays off at 2160.
  if (audio === 'ac3' || audio === 'other') return false;
  if (audio === 'ec3' && quality !== 2160) return false;
  return true;
}

function pathwayKey(variant: Variant): string | undefined {
  if (variant.pathwayId) return variant.pathwayId;
  return variant.uri ? new URL(variant.uri).host : undefined;
}

/** One rendition per audio group, all with the same settled tag; audio description never. */
function pickRenditions(
  renditions: AudioRendition[],
  language: string,
  baseUrl: string,
): { tag: string; byGroup: Map<string, AudioRendition> } | null {
  const usable = renditions.filter(
    (r) => !r.isAudioDescription && r.groupId && absoluteHttpsUri(r.uri, baseUrl),
  );
  const tag = pickTag(
    language,
    usable.map((r) => r.language),
  );
  if (!tag) return null;
  const byGroup = new Map<string, AudioRendition>();
  for (const r of usable) {
    const parsed = parseTag(r.language);
    if (parsed && formatTag(parsed) === tag && !byGroup.has(r.groupId)) byGroup.set(r.groupId, r);
  }
  return { tag, byGroup };
}

/**
 * lavf (mpv) opens every audio group, so keep one per audio family: the group of that family's highest-bandwidth
 * variant. Variants of the same family on other groups (lower audio bitrates) are dropped.
 */
function oneGroupPerAudioFamily(variants: Variant[]): Variant[] {
  const top = new Map<AudioFamily, Variant>();
  for (const v of variants) {
    const family = audioFamily(v.codecs);
    const known = top.get(family);
    if (!known || (v.bandwidth ?? 0) > (known.bandwidth ?? 0)) top.set(family, v);
  }
  return variants.filter((v) => v.audioGroup === top.get(audioFamily(v.codecs))?.audioGroup);
}

/**
 * Keeps one variant per (video family, nominal height, audio family): the one with the highest bandwidth. Variants
 * that differ only in their audio group or bitrate rung collapse, which keeps the master small for lavf.
 */
function thin(variants: Variant[]): Variant[] {
  const best = new Map<string, Variant>();
  for (const v of variants) {
    const key = `${videoFamily(v.codecs)}|${v.height ?? 'none'}|${audioFamily(v.codecs)}`;
    const known = best.get(key);
    if (!known || (v.bandwidth ?? 0) > (known.bandwidth ?? 0)) best.set(key, v);
  }
  return [...best.values()].sort((a, b) => a.line - b.line);
}

/**
 * Returns a master playlist containing only the target-language audio (DEFAULT=YES, one concrete tag), a thinned
 * ladder of one CDN pathway within the quality cap, and no subtitles, steering or session data.
 *
 * Not trimmable (with a reason): not a playlist or a media playlist, muxed audio, DRM, features this rewrite does
 * not carry over (`EXT-X-DEFINE`, `TYPE=VIDEO` renditions), missing language, or no surviving variant.
 */
export function rewriteMaster(playlist: string, baseUrl: string, options: RewriteOptions): RewriteResult {
  const master = parseMaster(playlist, baseUrl);
  if (!master) return { ok: false, reason: 'not-a-playlist' };
  if (master.isMediaPlaylist || !master.variants.length) return { ok: false, reason: 'not-a-master' };
  if (master.drm) return { ok: false, reason: 'drm' };
  if (master.hasDefine || master.hasVideoRenditions || master.variants.some((v) => v.hasVideoGroup)) {
    return { ok: false, reason: 'unsupported-feature' };
  }

  const stats: RewriteStats = {
    renditionsBefore: master.audio.length,
    renditionsAfter: 0,
    variantsBefore: master.variants.length,
    variantsAfter: 0,
  };
  if (!master.audio.length) return { ok: false, reason: 'muxed-audio', stats };

  const picked = pickRenditions(master.audio, options.language, baseUrl);
  if (!picked) return { ok: false, reason: 'language-missing', stats };
  stats.audioTag = picked.tag;

  // ExoPlayer rejects variants without BANDWIDTH; variants whose audio group lacks the language cannot start in it.
  let candidates = master.variants.filter(
    (v) =>
      v.uri &&
      v.bandwidth &&
      v.audioGroup &&
      picked.byGroup.has(v.audioGroup) &&
      variantAllowed(v, options.quality),
  );
  // Variants without RESOLUTION only stay as a last resort, never for best-compatible.
  const withResolution = candidates.filter((v) => v.height !== null);
  candidates = withResolution.length || options.quality === 'best-compatible' ? withResolution : candidates;
  const first = candidates[0];
  if (!first) return { ok: false, reason: 'no-variant', stats };

  const pathway = pathwayKey(first);
  stats.pathway = pathway;
  let kept = candidates.filter((v) => pathwayKey(v) === pathway);
  // Below 2160 prefer plain AVC when the master has it; higher families add startup cost without a gain.
  if (options.quality !== 2160 && kept.some((v) => videoFamily(v.codecs) === 'avc')) {
    kept = kept.filter((v) => videoFamily(v.codecs) === 'avc');
  }
  // Variants that do not name their audio codec are redundant when others do.
  if (kept.some((v) => audioFamily(v.codecs) !== 'none'))
    kept = kept.filter((v) => audioFamily(v.codecs) !== 'none');
  kept = thin(oneGroupPerAudioFamily(kept));
  stats.variantsAfter = kept.length;

  const usedGroups = [...new Set(kept.map((v) => v.audioGroup!))];
  const media = usedGroups.map((group) => {
    const rendition = picked.byGroup.get(group)!;
    const attributes = new Map(rendition.attributes);
    attributes.set('URI', `"${absoluteHttpsUri(rendition.uri, baseUrl)}"`);
    attributes.set('DEFAULT', 'YES');
    attributes.set('AUTOSELECT', 'YES');
    attributes.delete('PATHWAY-ID');
    attributes.delete('STABLE-RENDITION-ID');
    return `#EXT-X-MEDIA:${formatAttributes(attributes)}`;
  });
  const variants = kept.flatMap((v) => {
    const attributes = new Map(v.attributes);
    for (const name of ['SUBTITLES', 'CLOSED-CAPTIONS', 'PATHWAY-ID', 'STABLE-VARIANT-ID'])
      attributes.delete(name);
    return [`#EXT-X-STREAM-INF:${formatAttributes(attributes)}`, v.uri!];
  });

  stats.renditionsAfter = media.length;
  return { ok: true, playlist: ['#EXTM3U', ...master.header, ...media, ...variants, ''].join('\n'), stats };
}
