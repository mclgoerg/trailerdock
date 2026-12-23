/**
 * What the player shows about the other trailers of the title that is playing: the list with next and previous, and the four
 * decisions about the one on screen (Other language, Not this title, Hide, Play this first), each with Undo. The writes are in
 * `lib/player-writes`.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { api } from '../lib/api';
import { backdropUrl } from '../lib/media';
import { findItem, itemLabels, itemLanguage } from '../lib/player-list';
import { createPlayerWrites, playingOf, type Note, type Playing } from '../lib/player-writes';
import { titleChanged } from '../lib/title-events';
import type { ServedAnswer, ServedItem } from '../lib/types';
import { Icon } from './Icon';

export interface PlayTarget {
  type: 'movie' | 'series';
  imdbId: string;
  /** Absent: the first profile, as the server picks it. */
  profileId?: string;
  name: string;
  /** `candidateKey()` of the opened trailer, when the page knows it. */
  key?: string;
}

export type { Playing };

const AUTO_KEY = 'td-play-next';

function readAuto(): boolean {
  try {
    return window.localStorage.getItem(AUTO_KEY) === '1';
  } catch {
    return false;
  }
}

export function useTrailerList(
  target: PlayTarget | undefined,
  playing: Playing | undefined,
  /** Undefined: nothing is left to play. */
  setPlaying: (next: Playing | undefined) => void,
) {
  const [answer, setAnswer] = useState<ServedAnswer>();
  const [note, setNote] = useState<Note>();
  const [busy, setBusy] = useState(false);
  const [auto, setAutoState] = useState(readAuto);
  const now = useRef(playing);
  now.current = playing;
  // One per opening of the player: once it closed or changed title, nothing that comes back touches the screen.
  const writes = useRef<ReturnType<typeof createPlayerWrites<ServedAnswer>>>(undefined);

  useEffect(() => {
    setAnswer(undefined);
    setNote(undefined);
    setBusy(false);
    if (!target) return;
    let live = true;
    const mine = createPlayerWrites<ServedAnswer>(api, {
      playing: () => now.current,
      play: (next) => {
        now.current = next;
        setPlaying(next);
      },
      list: setAnswer,
      note: setNote,
      busy: setBusy,
      read: (at) => api.answer(at.type, at.imdbId, at.profileId).catch(() => undefined),
      wait: () => new Promise((resolve) => setTimeout(resolve, 500)),
      changed: titleChanged,
    });
    writes.current = mine;
    api.answer(target.type, target.imdbId, target.profileId).then(
      (a) => {
        if (live) setAnswer(a);
      },
      () => {},
    );
    return () => {
      live = false;
      mine.close();
    };
  }, [target, setPlaying]);

  const items = answer?.items ?? [];
  const current = playing ? findItem(items, playing) : -1;
  const item: ServedItem | undefined = items[current];

  const show = (i: number, list: ServedItem[] = items) => {
    const next = list[i];
    if (next) setPlaying(playingOf(next));
  };
  const step = (by: -1 | 1) => {
    if (!items.length) return;
    // A trailer that is not in the list counts as before its first one.
    const to = current < 0 ? (by > 0 ? 0 : -1) : current + by;
    show(to);
  };

  const setAuto = (on: boolean) => {
    setAutoState(on);
    try {
      window.localStorage.setItem(AUTO_KEY, on ? '1' : '0');
    } catch {
      // private mode: the switch holds until the page is left
    }
  };

  const labels = itemLabels(items);
  const key = item?.key;
  const run = (what: 'hide' | 'notThisTitle' | 'otherLanguage' | 'languageRight' | 'pin') => () => {
    if (answer) writes.current?.[what](answer, current);
  };
  const acts =
    answer && item && key
      ? {
          pinned: answer.overrides.pin?.key === key,
          marked: !!answer.overrides.wrongLanguage?.includes(key),
          unknown: !item.language || item.language === '??',
          hide: run('hide'),
          notThisTitle: run('notThisTitle'),
          otherLanguage: run('otherLanguage'),
          languageRight: run('languageRight'),
          pin: run('pin'),
        }
      : undefined;

  return { answer, items, labels, current, item, note, busy, auto, setAuto, show, step, acts };
}

export type TrailerList = ReturnType<typeof useTrailerList>;

function Thumb({ item, imdbId }: { item: ServedItem; imdbId: string }) {
  const [broken, setBroken] = useState(false);
  return broken ? null : (
    <img
      src={item.thumbnail ?? backdropUrl(imdbId)}
      alt=""
      loading="lazy"
      referrerPolicy="no-referrer"
      onError={() => setBroken(true)}
    />
  );
}

/** The strip under the video, the note with Undo and the four buttons. */
export function TrailerPanel({
  list,
  currentThumb,
}: {
  list: TrailerList;
  currentThumb: RefObject<HTMLButtonElement | null>;
}) {
  const { answer, items, labels, current, acts, note, busy } = list;
  const strip = useRef<HTMLDivElement>(null);

  // Keeps the trailer on screen in view without moving the dialog itself.
  useEffect(() => {
    const box = strip.current;
    const on = currentThumb.current;
    if (!box || !on) return;
    const [a, b] = [on.getBoundingClientRect(), box.getBoundingClientRect()];
    if (a.left < b.left) box.scrollLeft -= b.left - a.left + 8;
    else if (a.right > b.right) box.scrollLeft += a.right - b.right + 8;
  }, [current, items.length, currentThumb]);

  if (!answer) return null;
  // With one trailer there is nothing to choose from: the list is left out.
  const several = items.length > 1 || (items.length === 1 && current < 0);
  return (
    <>
      {several && (
        <div className="p-list">
          <div className="p-count">
            <b aria-live="polite">
              {current < 0
                ? `${items.length} ${items.length === 1 ? 'trailer' : 'trailers'} served now`
                : `${current + 1} of ${items.length} trailers`}
            </b>
            <label>
              Play the next one
              <input
                type="checkbox"
                role="switch"
                checked={list.auto}
                onChange={(e) => list.setAuto(e.target.checked)}
              />
            </label>
          </div>
          <div className="p-strip" ref={strip}>
            {items.map((item, i) => (
              <button
                type="button"
                key={item.key ?? item.url}
                ref={i === current ? currentThumb : undefined}
                aria-current={i === current ? 'true' : undefined}
                aria-label={`Trailer ${i + 1}: ${labels[i]}, ${itemLanguage(item)}`}
                onClick={() => list.show(i)}
              >
                <span className="p-pic">
                  <Thumb item={item} imdbId={answer.imdbId} />
                  <i className={item.languageUnknown ? undefined : item.fallback ? 'fill' : 'pref'}>
                    {item.language ?? '??'}
                  </i>
                </span>
                <b>{labels[i]}</b>
              </button>
            ))}
          </div>
        </div>
      )}
      <p className="p-note" role="status">
        {note?.text}
        {note?.undo && (
          <button type="button" className="btn quiet" aria-disabled={busy} onClick={note.undo}>
            Undo
          </button>
        )}
      </p>
      {acts ? (
        <div className="p-acts" role="group" aria-label="This trailer">
          <span>Something wrong?</span>
          {acts.marked ? (
            <button type="button" className="btn quiet" aria-disabled={busy} onClick={acts.languageRight}>
              <Icon name="globe" /> Language is right
            </button>
          ) : (
            !acts.unknown && (
              <button type="button" className="btn quiet" aria-disabled={busy} onClick={acts.otherLanguage}>
                <Icon name="globe" /> Other language
              </button>
            )
          )}
          <button type="button" className="btn quiet" aria-disabled={busy} onClick={acts.notThisTitle}>
            <Icon name="miss" /> Not this title
          </button>
          <button type="button" className="btn quiet" aria-disabled={busy} onClick={acts.hide}>
            <Icon name="eyeoff" /> Hide
          </button>
          <button type="button" className="btn quiet" aria-disabled={busy} onClick={acts.pin}>
            <Icon name="pin" /> {acts.pinned ? 'Unpin' : 'Play this first'}
          </button>
        </div>
      ) : (
        items.length > 0 &&
        current < 0 && <p className="p-note">This trailer is not in the answer served now.</p>
      )}
    </>
  );
}
