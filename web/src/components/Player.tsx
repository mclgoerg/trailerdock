import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import type Hls from 'hls.js';
import {
  chooseEngine,
  hlsErrorMessage,
  isOwnUrl,
  isRedactedUrl,
  mediaErrorMessage,
  ownUrlProblem,
  SECRET_LINK_MESSAGE,
} from '../lib/player-errors';
import { Icon } from './Icon';

export interface PlaySpec {
  title: string;
  /** The exact URL from `trailerStreams`. */
  url: string;
  /** From the candidate; `/play/…` redirects, so the URL alone does not say what it is. */
  container?: 'hls' | 'mp4' | 'webm';
  /** What the history says is delivered: shown next to what the player reports. */
  facts?: { label: string; value: string }[];
  /** Fallback proof line for MP4 (audio language, quality, provider) until the video reports its size. */
  summary?: string;
}

interface Proof {
  text: string;
  engine: 'hls.js' | 'native' | 'file' | '';
  audioLang?: string;
  audioName?: string;
  height?: number;
  playing?: boolean;
}

const Ctx = createContext<(spec: PlaySpec) => void>(() => {});
export const usePlayer = () => useContext(Ctx);

/** Audio track and video level that hls.js is actually playing, as one line. */
export function describeHls(hls: Hls): {
  text: string;
  audioLang?: string;
  audioName?: string;
  height?: number;
} {
  const track = hls.audioTracks[hls.audioTrack];
  const level = hls.levels[hls.currentLevel >= 0 ? hls.currentLevel : hls.loadLevel >= 0 ? hls.loadLevel : 0];
  const audio = track
    ? `Audio: ${track.name}${track.lang ? ` (${track.lang}${(track as { default?: boolean }).default ? ', default' : ''})` : ''}`
    : 'Audio: muxed in the video';
  const video = level
    ? `${level.height ? `${level.height}p` : ''}${level.videoCodec ? ` ${level.videoCodec.split('.')[0]}` : ''}`.trim()
    : '';
  return {
    text: [audio, video, 'HLS · hls.js'].filter(Boolean).join(' · '),
    audioLang: track?.lang,
    audioName: track?.name,
    height: level?.height,
  };
}

export function PlayerProvider({ children }: { children: ReactNode }) {
  const [spec, setSpec] = useState<PlaySpec>();
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const [proof, setProof] = useState<Proof>({ text: '', engine: '' });
  const [problem, setProblem] = useState<string>();
  const [size, setSize] = useState<string>();
  const proofEngine = useRef<Proof['engine']>('');

  const stop = useCallback(() => {
    hlsRef.current?.destroy();
    hlsRef.current = null;
    const v = video.current;
    if (v) {
      v.pause();
      v.removeAttribute('src');
      v.load();
    }
  }, []);

  const open = useCallback((next: PlaySpec) => {
    setProof({ text: '', engine: '' });
    setProblem(undefined);
    setSize(undefined);
    setSpec(next);
  }, []);

  useEffect(() => {
    if (!spec) return;
    const d = dialog.current!;
    const v = video.current!;
    if (!d.open) d.showModal();
    let cancelled = false;

    /** Our own URLs explain a failure better than the player: ask them what is wrong. */
    const fail = async (generic: string) => {
      if (cancelled) return;
      let message = generic;
      if (isOwnUrl(spec.url)) {
        try {
          const res = await fetch(spec.url, { redirect: 'manual', cache: 'no-store' });
          const body = res.status === 404 || res.status === 502 ? await res.text().catch(() => '') : '';
          message = ownUrlProblem(spec.url, res.status, body) ?? generic;
        } catch {
          // offline or blocked: the generic message stays
        }
      }
      if (!cancelled) setProblem(message);
    };

    if (isRedactedUrl(spec.url)) {
      setProblem(SECRET_LINK_MESSAGE);
      return;
    }

    const onMeta = () => {
      if (cancelled) return;
      setSize(`${v.videoWidth}×${v.videoHeight}`);
      // Native HLS: the browser may expose which audio track plays.
      const tracks = (
        v as unknown as { audioTracks?: ArrayLike<{ enabled: boolean; language: string; label: string }> }
      ).audioTracks;
      if (proofEngine.current === 'native') {
        const active = tracks ? Array.from(tracks).find((t) => t.enabled) : undefined;
        setProof((p) =>
          active
            ? {
                ...p,
                text: `Audio: ${active.label || active.language} (${active.language || '?'}) · HLS · native`,
                audioLang: active.language,
                audioName: active.label,
              }
            : {
                ...p,
                text: `Expected: ${spec.summary ?? 'HLS'} · native HLS (this browser does not report the audio track it plays)`,
              },
        );
      }
    };
    const onPlaying = () => !cancelled && setProof((p) => ({ ...p, playing: true }));
    const onError = () => void fail(mediaErrorMessage(v.error?.code));
    v.addEventListener('loadedmetadata', onMeta);
    v.addEventListener('playing', onPlaying);
    v.addEventListener('error', onError);

    const hlsWanted = spec.container ? spec.container === 'hls' : /\.m3u8(\?|$)/i.test(spec.url);
    const play = () => void v.play().catch(() => undefined);
    const nativeHls = !!v.canPlayType('application/vnd.apple.mpegurl');
    const safari = /^((?!chrome|chromium|android).)*safari/i.test(navigator.userAgent);
    const engine = chooseEngine({
      hlsWanted,
      mse: typeof window.MediaSource !== 'undefined',
      safari,
      nativeHls,
    });
    proofEngine.current = engine === 'unsupported' ? '' : engine === 'hls.js' ? 'hls.js' : engine;

    if (engine === 'file') {
      v.src = spec.url;
      setProof({ text: spec.summary ?? 'MP4 file', engine: 'file' });
      play();
    } else if (engine === 'native') {
      v.src = spec.url;
      setProof({ text: `Expected: ${spec.summary ?? 'HLS'} · native HLS`, engine: 'native' });
      play();
    } else if (engine === 'unsupported') {
      void fail("This browser can't play HLS.");
    } else {
      void import('hls.js').then(
        ({ default: HlsLib }) => {
          if (cancelled) return;
          if (!HlsLib.isSupported()) return void fail("This browser can't play HLS.");
          const hls = new HlsLib({
            // Trailers are short: the main thread is fine, and no blob: worker needs to be allowed by the CSP.
            enableWorker: false,
            lowLatencyMode: false,
            // Start near the top of the ladder instead of climbing from the lowest rung.
            abrEwmaDefaultEstimate: 12_000_000,
          });
          hlsRef.current = hls;
          const refresh = () =>
            !cancelled && setProof((p) => ({ ...p, engine: 'hls.js', ...describeHls(hls) }));
          hls.on(HlsLib.Events.MANIFEST_PARSED, refresh);
          hls.on(HlsLib.Events.AUDIO_TRACKS_UPDATED, refresh);
          hls.on(HlsLib.Events.AUDIO_TRACK_SWITCHED, refresh);
          hls.on(HlsLib.Events.LEVEL_SWITCHED, refresh);
          hls.on(HlsLib.Events.LEVEL_LOADED, refresh);
          hls.on(HlsLib.Events.ERROR, (_e, data) => {
            if (data.fatal) void fail(hlsErrorMessage(data.details));
          });
          hls.loadSource(spec.url);
          hls.attachMedia(v);
          hls.once(HlsLib.Events.MANIFEST_PARSED, play);
        },
        () => void fail('The player could not be loaded.'),
      );
    }
    return () => {
      cancelled = true;
      v.removeEventListener('loadedmetadata', onMeta);
      v.removeEventListener('playing', onPlaying);
      v.removeEventListener('error', onError);
      stop();
    };
  }, [spec, stop]);

  const close = () => {
    dialog.current?.close();
  };
  const value = useMemo(() => open, [open]);

  return (
    <Ctx.Provider value={value}>
      {children}
      <dialog
        id="player"
        ref={dialog}
        aria-labelledby="pTitle"
        onClose={() => {
          stop();
          setSpec(undefined);
        }}
        onClick={(e) => {
          if (e.target === dialog.current) close();
        }}
      >
        <div className="head">
          <h2 id="pTitle">{spec?.title}</h2>
          <button className="square" aria-label="Close player" onClick={close}>
            <Icon name="x" />
          </button>
        </div>
        <div id="screen">
          <video
            ref={video}
            controls
            playsInline
            aria-label={spec?.title ?? 'Trailer'}
            data-engine={proof.engine}
            data-playing={proof.playing ? '1' : '0'}
          />
          {proof.text && !problem && (
            <div
              id="proof"
              data-audio-lang={proof.audioLang ?? ''}
              data-audio-name={proof.audioName ?? ''}
              data-height={proof.height ?? ''}
              data-engine={proof.engine}
            >
              {proof.text}
              {size && proof.engine !== 'hls.js' ? ` · ${size}` : ''}
            </div>
          )}
        </div>
        {problem && (
          <p id="problem" role="alert">
            {problem}{' '}
            {spec && (
              <a href={spec.url} target="_blank" rel="noreferrer noopener">
                Open the URL
              </a>
            )}
          </p>
        )}
        {spec?.facts && (
          <div className="facts">
            {spec.facts.map((f) => (
              <span key={f.label}>
                {f.label}: <b>{f.value}</b>
              </span>
            ))}
            {size && (
              <span>
                Video: <b>{size}</b>
              </span>
            )}
          </div>
        )}
      </dialog>
    </Ctx.Provider>
  );
}

const ToastCtx = createContext<(message: string) => void>(() => {});
export const useToast = () => useContext(ToastCtx);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [message, setMessage] = useState('');
  const timer = useRef<number | undefined>(undefined);
  const show = useCallback((m: string) => {
    setMessage(m);
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setMessage(''), 2600);
  }, []);
  return (
    <ToastCtx.Provider value={show}>
      {children}
      <div id="toast" role="status">
        {message}
      </div>
    </ToastCtx.Provider>
  );
}
