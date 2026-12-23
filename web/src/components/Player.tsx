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
import { arrowStep, infoLine } from '../lib/player-list';
import { Icon } from './Icon';
import { TrailerPanel, useTrailerList, type Playing, type PlayTarget } from './PlayerList';

export interface PlaySpec {
  title: string;
  /** The exact URL from `trailerStreams`. */
  url: string;
  /** From the candidate; `/play/…` redirects, so the URL alone does not say what it is. */
  container?: 'hls' | 'mp4' | 'webm';
  /** The info line when the answer served now does not hold the trailer (language, quality, provider). */
  summary?: string;
  /** The title it belongs to: the player then lists its other trailers. */
  target?: PlayTarget;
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
  const [playing, setPlaying] = useState<Playing>();
  const dialog = useRef<HTMLDialogElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const hlsRef = useRef<Hls | null>(null);
  const currentThumb = useRef<HTMLButtonElement>(null);
  const closer = useRef<HTMLButtonElement>(null);
  const [proof, setProof] = useState<Proof>({ text: '', engine: '' });
  const [problem, setProblem] = useState<string>();
  const [size, setSize] = useState<string>();
  const proofEngine = useRef<Proof['engine']>('');
  const list = useTrailerList(spec?.target, playing, setPlaying);
  const ended = useRef<() => void>(() => {});
  ended.current = () => {
    if (list.auto && list.current >= 0 && list.current < list.items.length - 1) list.step(1);
  };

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

  // The element that opened the player and what holds it: focus goes back there when the element itself is gone.
  const opener = useRef<Element[]>([]);
  const open = useCallback((next: PlaySpec) => {
    if (!dialog.current?.open) {
      opener.current = [];
      for (let el = document.activeElement; el && el !== document.body; el = el.parentElement)
        opener.current.push(el);
    }
    setSpec(next);
    setPlaying({ url: next.url, container: next.container, key: next.target?.key });
  }, []);

  useEffect(() => {
    if (!spec) return;
    if (!dialog.current!.open) dialog.current!.showModal();
  }, [spec]);

  // A button that left with its trailer or at the end of the list would drop the focus out of the dialog.
  useEffect(() => {
    const d = dialog.current;
    if (d?.open && !d.contains(document.activeElement)) (currentThumb.current ?? closer.current)?.focus();
  });

  useEffect(() => {
    setProof({ text: '', engine: '' });
    setProblem(undefined);
    setSize(undefined);
    if (!playing) return;
    const v = video.current!;
    let cancelled = false;

    /** Our own URLs explain a failure better than the player: ask them what is wrong. */
    const fail = async (generic: string) => {
      if (cancelled) return;
      let message = generic;
      if (isOwnUrl(playing.url)) {
        try {
          const res = await fetch(playing.url, { redirect: 'manual', cache: 'no-store' });
          const body = res.status === 404 || res.status === 502 ? await res.text().catch(() => '') : '';
          message = ownUrlProblem(playing.url, res.status, body) ?? generic;
        } catch {
          // offline or blocked: the generic message stays
        }
      }
      if (!cancelled) setProblem(message);
    };

    if (isRedactedUrl(playing.url)) {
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
                text: 'Native HLS (this browser does not report the audio track it plays)',
              },
        );
      }
    };
    const onPlaying = () => !cancelled && setProof((p) => ({ ...p, playing: true }));
    const onError = () => void fail(mediaErrorMessage(v.error?.code));
    const onEnded = () => !cancelled && ended.current();
    v.addEventListener('ended', onEnded);
    v.addEventListener('loadedmetadata', onMeta);
    v.addEventListener('playing', onPlaying);
    v.addEventListener('error', onError);

    const hlsWanted = playing.container ? playing.container === 'hls' : /\.m3u8(\?|$)/i.test(playing.url);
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
      v.src = playing.url;
      setProof({ text: 'MP4 file', engine: 'file' });
      play();
    } else if (engine === 'native') {
      v.src = playing.url;
      setProof({ text: 'Native HLS', engine: 'native' });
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
          hls.loadSource(playing.url);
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
      v.removeEventListener('ended', onEnded);
      stop();
    };
  }, [playing, stop]);

  const close = () => {
    dialog.current?.close();
  };
  /** The browser puts the focus back on the opener; without it (hidden trailer, list reloaded) it would fall to the page. */
  const keepFocus = () => {
    // At the close event the focus may still sit on a button inside the closed dialog.
    const now = document.activeElement;
    if (now && now !== document.body && !dialog.current?.contains(now)) return;
    const near = opener.current.find((el) => el.isConnected);
    const target =
      near?.querySelector<HTMLElement>('button:not([disabled]), a[href]') ??
      document.querySelector<HTMLElement>('main');
    if (target?.tagName === 'MAIN') target.tabIndex = -1;
    target?.focus();
  };
  const value = useMemo(() => open, [open]);

  const name = spec?.target?.name ?? spec?.title;
  const about = list.item ? infoLine(list.item) : list.answer && !playing ? '' : (spec?.summary ?? '');
  const info = [about, proof.audioName ? `audio ${proof.audioName}` : ''].filter(Boolean).join(' · ');
  // Also with one served trailer when another one, not in the answer, is on screen.
  const several = list.items.length > 1 || (list.items.length === 1 && list.current < 0);

  return (
    <Ctx.Provider value={value}>
      {children}
      <dialog
        id="player"
        ref={dialog}
        aria-labelledby="pTitle"
        onClose={() => {
          stop();
          setPlaying(undefined);
          setSpec(undefined);
          keepFocus();
        }}
        onClick={(e) => {
          if (e.target === dialog.current) close();
        }}
        onKeyDown={(e) => {
          const by = arrowStep({ ...e, key: e.key, target: e.target as HTMLInputElement });
          if (!by || !several) return;
          e.preventDefault();
          list.step(by);
          // Focus on the strip follows the trailer.
          if ((e.target as HTMLElement).closest('.p-strip'))
            requestAnimationFrame(() => currentThumb.current?.focus());
        }}
      >
        <div className="head">
          <div>
            <h2 id="pTitle">{name}</h2>
            <p
              id="proof"
              title={[proof.text, size].filter(Boolean).join(' · ')}
              data-audio-lang={proof.audioLang ?? ''}
              data-audio-name={proof.audioName ?? ''}
              data-height={proof.height ?? ''}
              data-engine={proof.engine}
            >
              {info}
            </p>
          </div>
          <button ref={closer} className="square" aria-label="Close player" onClick={close}>
            <Icon name="x" />
          </button>
        </div>
        <div id="screen">
          <video
            ref={video}
            controls
            playsInline
            hidden={!!spec && !playing}
            aria-label={[name, about].filter(Boolean).join(' · ') || 'Trailer'}
            data-engine={proof.engine}
            data-playing={proof.playing ? '1' : '0'}
          />
          {spec && !playing && <p>No trailer is served for this title now.</p>}
          {several && list.current > 0 && (
            <button
              type="button"
              className="p-step prev"
              aria-label="Previous trailer"
              onClick={() => list.step(-1)}
            >
              <Icon name="left" />
            </button>
          )}
          {several && list.current < list.items.length - 1 && (
            <button
              type="button"
              className="p-step next"
              aria-label="Next trailer"
              onClick={() => list.step(1)}
            >
              <Icon name="right" />
            </button>
          )}
        </div>
        {problem && (
          <p id="problem" role="alert">
            {problem}{' '}
            {playing && (
              <a href={playing.url} target="_blank" rel="noreferrer noopener">
                Open the URL
              </a>
            )}
          </p>
        )}
        {spec?.target && <TrailerPanel list={list} currentThumb={currentThumb} />}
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
