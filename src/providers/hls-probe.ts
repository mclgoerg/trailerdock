import { HttpError, type Http, type RequestOptions } from '../net/http.js';
import type { Quality } from '../hls/rewrite.js';
import { describeMaster, mediaPlaylistHasDrm, parseMaster } from '../probe/hls.js';
import { rewriteMaster } from '../hls/rewrite.js';
import type { AudioInfo, HlsInfo } from './types.js';

const PROBE_QUALITIES: Quality[] = [2160, 1080, 720, 'best-compatible'];

interface HlsProbe {
  audio: AudioInfo[];
  height?: number;
  hls: HlsInfo;
  /** Short note for the decision log. */
  note: string;
}

export type HlsProbeResult = { ok: true; probe: HlsProbe } | { ok: false; reason: string };

/**
 * Fetches an HLS master and describes it: audio tracks (evidence `track`), default language and the languages it
 * can be trimmed to. DRM is detected in the master and, once, in one media playlist of a variant (R1-5).
 */
export async function probeHlsMaster(
  http: Http,
  masterUrl: string,
  wantedLanguages: string[],
  request: RequestOptions,
  /** Hosts of media playlists and segments when they differ from the master host. */
  mediaHosts?: readonly string[],
): Promise<HlsProbeResult> {
  const response = await http.get(masterUrl, { ...request, maxBytes: 4 * 1024 * 1024 });
  if (response.status === 404 || response.status === 410) return { ok: false, reason: 'master not found' };
  if (response.status < 200 || response.status >= 300)
    throw new HttpError(`HTTP ${response.status}`, 'status', response.status);
  const text = response.text();
  // Relative URIs resolve against the URL the master was served from, after redirects.
  const baseUrl = response.url;
  const master = parseMaster(text, baseUrl);
  if (!master) return { ok: false, reason: 'not an HLS playlist' };
  if (master.isMediaPlaylist || !master.variants.length)
    return { ok: false, reason: 'not a master playlist' };
  if (master.drm) return { ok: false, reason: 'DRM (session key)' };

  const summary = describeMaster(master);
  const trimmable: Record<string, string[]> = {};
  let sample: string | null = null;
  for (const quality of PROBE_QUALITIES) {
    const tags: string[] = [];
    for (const language of wantedLanguages) {
      const result = rewriteMaster(text, baseUrl, { language, quality });
      if (!result.ok) continue;
      const tag = result.stats.audioTag;
      if (tag && !tags.includes(tag)) tags.push(tag);
      sample ??= result.playlist.split('\n').find((line) => line.startsWith('https://')) ?? null;
    }
    trimmable[String(quality)] = tags;
  }
  sample ??= master.variants.find((v) => v.uri)?.uri ?? null;
  if (sample) {
    const media = await http
      .getText(sample, {
        ...request,
        allowHosts: mediaHosts ?? request.allowHosts,
        maxBytes: 2 * 1024 * 1024,
      })
      .catch(() => null);
    if (media && mediaPlaylistHasDrm(media)) return { ok: false, reason: 'DRM (media playlist key)' };
  }

  const audio: AudioInfo[] = summary.audio.map((a) => ({
    lang: a.lang,
    evidence: 'track',
    isDefault: a.isDefault || undefined,
    isAudioDescription: a.isAudioDescription || undefined,
  }));
  const avc = master.variants.some(
    (v) => v.codecs.some((c) => /^(avc1|avc3)/.test(c)) && v.codecs.some((c) => c.startsWith('mp4a')),
  );
  const note = summary.multiAudio
    ? `multi-audio (${summary.audio.filter((a) => !a.isAudioDescription).length} tracks), default ${summary.defaultLang ?? '?'}, trimmable to ${union(trimmable).join(',') || 'none'}`
    : `single audio ${summary.defaultLang ?? summary.audio[0]?.lang ?? '?'}`;
  return {
    ok: true,
    probe: {
      audio,
      height: summary.maxHeight ?? undefined,
      note,
      hls: { multiAudio: summary.multiAudio, defaultLang: summary.defaultLang, trimmable, avc, masterUrl },
    },
  };
}

/** Every tag a master can be trimmed to at any probed quality. */
function union(trimmable: Record<string, string[]>): string[] {
  return [...new Set(Object.values(trimmable).flat())];
}
