/**
 * Ported and extended from trailers-ng `src/hls.js` (MIT, Copyright (c) 2026 skoruppa; see THIRD_PARTY_NOTICES.md).
 * Parses HLS master playlists: audio renditions, variants and DRM markers.
 */

export type Attributes = Map<string, string>;

export interface AudioRendition {
  groupId: string;
  name: string;
  language: string;
  uri?: string;
  isDefault: boolean;
  isAudioDescription: boolean;
  pathwayId?: string;
  attributes: Attributes;
  /** Index of the source line, used to keep playlist order. */
  line: number;
}

export interface Variant {
  attributes: Attributes;
  /** Absolute https URI of the media playlist, or null when it is missing or not https. */
  uri: string | null;
  audioGroup?: string;
  codecs: string[];
  /** Nominal height (2160, 1080, 720, ...) derived from RESOLUTION. */
  height: number | null;
  pathwayId?: string;
  bandwidth: number | null;
  /** The variant names a `VIDEO` rendition group. */
  hasVideoGroup: boolean;
  line: number;
}

export interface MasterPlaylist {
  header: string[];
  audio: AudioRendition[];
  variants: Variant[];
  /** Number of `#EXT-X-I-FRAME-STREAM-INF` lines. */
  iframeCount: number;
  subtitleCount: number;
  /** `EXT-X-SESSION-KEY`, or `EXT-X-KEY` with a method other than NONE. */
  drm: boolean;
  /** `EXT-X-DEFINE` makes URIs depend on variable substitution, which the rewrite does not implement. */
  hasDefine: boolean;
  /** `#EXT-X-MEDIA:TYPE=VIDEO` alternate renditions. */
  hasVideoRenditions: boolean;
  /** The text is a media playlist (segments), not a master. */
  isMediaPlaylist: boolean;
}

export function parseAttributes(line: string): Attributes {
  const body = line.slice(line.indexOf(':') + 1);
  return new Map(
    Array.from(body.matchAll(/([A-Z0-9-]+)=("[^"]*"|[^,]*)/g), ([, name, value]) => [name!, value!]),
  );
}

export function attribute(attributes: Attributes, name: string): string | undefined {
  return attributes.get(name)?.replace(/^"|"$/g, '');
}

export function formatAttributes(attributes: Attributes): string {
  return Array.from(attributes, ([name, value]) => `${name}=${value}`).join(',');
}

/** Maps a pixel size to the usual nominal height, so 1920x870 counts as 1080. */
export function nominalHeight(
  width: number | string | undefined,
  height: number | string | undefined,
): number | null {
  const w = Number(width) || 0;
  const h = Number(height) || 0;
  if (!w && !h) return null;
  if (w >= 3800 || h >= 2000) return 2160;
  if (w >= 2500 || h >= 1300) return 1440;
  if (w >= 1900 || h >= 1000) return 1080;
  if (w >= 1260 || h >= 700) return 720;
  return h || null;
}

export function absoluteHttpsUri(value: string | undefined, baseUrl: string): string | null {
  if (!value || value.startsWith('#')) return null;
  try {
    const url = new URL(value, baseUrl);
    return url.protocol === 'https:' ? url.href : null;
  } catch {
    return null;
  }
}

function splitLines(playlist: string): string[] {
  return playlist
    .replace(/^\uFEFF/, '')
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim());
}

/** Returns null when the text is not an HLS playlist. */
export function parseMaster(playlist: string, baseUrl: string): MasterPlaylist | null {
  if (typeof playlist !== 'string') return null;
  const all = splitLines(playlist);
  if (all[0] !== '#EXTM3U') return null;

  const master: MasterPlaylist = {
    header: [],
    audio: [],
    variants: [],
    iframeCount: 0,
    subtitleCount: 0,
    drm: false,
    hasDefine: false,
    hasVideoRenditions: false,
    isMediaPlaylist: false,
  };

  for (const [index, line] of all.entries()) {
    if (/^#EXT-X-VERSION:\d+$/.test(line) || line === '#EXT-X-INDEPENDENT-SEGMENTS') {
      master.header.push(line);
    } else if (line.startsWith('#EXTINF:') || line.startsWith('#EXT-X-TARGETDURATION:')) {
      master.isMediaPlaylist = true;
    } else if (line.startsWith('#EXT-X-DEFINE:')) {
      master.hasDefine = true;
    } else if (line.startsWith('#EXT-X-SESSION-KEY:')) {
      master.drm = true;
    } else if (line.startsWith('#EXT-X-KEY:')) {
      if ((attribute(parseAttributes(line), 'METHOD') ?? 'NONE') !== 'NONE') master.drm = true;
    } else if (line.startsWith('#EXT-X-I-FRAME-STREAM-INF:')) {
      master.iframeCount++;
    } else if (line.startsWith('#EXT-X-MEDIA:')) {
      const attributes = parseAttributes(line);
      const type = attribute(attributes, 'TYPE');
      if (type === 'SUBTITLES') master.subtitleCount++;
      if (type === 'VIDEO') master.hasVideoRenditions = true;
      if (type !== 'AUDIO') continue;
      master.audio.push({
        groupId: attribute(attributes, 'GROUP-ID') ?? '',
        name: attribute(attributes, 'NAME') ?? '',
        language: attribute(attributes, 'LANGUAGE') ?? '',
        uri: attribute(attributes, 'URI'),
        isDefault: attribute(attributes, 'DEFAULT') === 'YES',
        isAudioDescription: (attribute(attributes, 'CHARACTERISTICS') ?? '').includes(
          'public.accessibility.describes-video',
        ),
        pathwayId: attribute(attributes, 'PATHWAY-ID'),
        attributes,
        line: index,
      });
    } else if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const attributes = parseAttributes(line);
      let next = index + 1;
      while (
        next < all.length &&
        (all[next] === '' || (all[next]!.startsWith('#') && !all[next]!.startsWith('#EXT')))
      )
        next++;
      const uriLine = all[next];
      const [width, height] = (attribute(attributes, 'RESOLUTION') ?? '').split('x');
      master.variants.push({
        attributes,
        uri: uriLine && !uriLine.startsWith('#') ? absoluteHttpsUri(uriLine, baseUrl) : null,
        audioGroup: attribute(attributes, 'AUDIO'),
        codecs: (attribute(attributes, 'CODECS') ?? '')
          .split(',')
          .map((c) => c.trim())
          .filter(Boolean),
        height: nominalHeight(width, height),
        pathwayId: attribute(attributes, 'PATHWAY-ID'),
        bandwidth: Number(attribute(attributes, 'BANDWIDTH')) || null,
        hasVideoGroup: attributes.has('VIDEO'),
        line: index,
      });
    }
  }
  return master;
}

export interface MasterSummary {
  /** Distinct audio tracks by language and audio-description flag. */
  audio: { lang: string; isDefault: boolean; isAudioDescription: boolean }[];
  multiAudio: boolean;
  /** Language of the track that plays by default (DEFAULT=YES, not audio description). */
  defaultLang?: string;
  maxHeight: number | null;
  drm: boolean;
}

/** Condensed view of a master for provider candidates and the decision log. */
export function describeMaster(master: MasterPlaylist): MasterSummary {
  const seen = new Map<string, MasterSummary['audio'][number]>();
  for (const r of master.audio) {
    if (!r.language) continue;
    const key = `${r.language.toLowerCase()}|${r.isAudioDescription}`;
    const known = seen.get(key);
    if (known) known.isDefault ||= r.isDefault;
    else
      seen.set(key, { lang: r.language, isDefault: r.isDefault, isAudioDescription: r.isAudioDescription });
  }
  const audio = [...seen.values()];
  const plain = audio.filter((a) => !a.isAudioDescription);
  const languages = new Set(plain.map((a) => a.lang.toLowerCase()));
  const heights = master.variants.map((v) => v.height ?? 0);
  return {
    audio,
    multiAudio: languages.size > 1,
    defaultLang: plain.find((a) => a.isDefault)?.lang,
    maxHeight: heights.length ? Math.max(...heights) || null : null,
    drm: master.drm,
  };
}

/** True when a media playlist declares encryption (`EXT-X-KEY` with a method other than NONE, or `EXT-X-SESSION-KEY`). */
export function mediaPlaylistHasDrm(playlist: string): boolean {
  return splitLines(playlist).some((line) => {
    if (line.startsWith('#EXT-X-SESSION-KEY:')) return true;
    if (line.startsWith('#EXT-X-KEY:'))
      return (attribute(parseAttributes(line), 'METHOD') ?? 'NONE') !== 'NONE';
    return false;
  });
}
