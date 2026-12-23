/**
 * What the player shows about the other trailers of the title that is playing: the list with next and previous, and the four
 * decisions about the one on screen (Other language, Not this title, Hide, Play this first), each with Undo.
 */
import { useEffect, useRef, useState, type RefObject } from 'react';
import { api, type ApiError } from '../lib/api';
import { backdropUrl } from '../lib/media';
import { afterRemoval, findItem, itemLabels, itemLanguage, languageMarked } from '../lib/player-list';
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

/** What is on the screen; a list reloaded underneath does not restart it. */
export interface Playing {
  url: string;
  container?: 'hls' | 'mp4' | 'webm';
  key?: string;
}

const AUTO_KEY = 'td-play-next';
const playingOf = (i: ServedItem): Playing => ({ url: i.url, container: i.container, key: i.key });

function readAuto(): boolean {
  try {
    return window.localStorage.getItem(AUTO_KEY) === '1';
  } catch {
    return false;
  }
}

interface Note {
  text: string;
  undo?: () => void;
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
  // One per opening of the player: what comes back after it closed or changed title is dropped.
  const session = useRef(0);
  const writes = useRef(0);
  const now = useRef(playing);
  now.current = playing;

  useEffect(() => {
    const mine = (session.current += 1);
    setAnswer(undefined);
    setNote(undefined);
    setBusy(false);
    if (!target) return;
    api.answer(target.type, target.imdbId, target.profileId).then(
      (a) => {
        if (session.current === mine) setAnswer(a);
      },
      () => {},
    );
  }, [target]);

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

  /** The answer once the indexer rebuilt it from the stored candidates; undefined when that takes longer. */
  async function rebuilt(t: PlayTarget, profileId: string, tries = 8): Promise<ServedAnswer | undefined> {
    for (let attempt = 0; attempt < tries; attempt += 1) {
      const next = await api.answer(t.type, t.imdbId, profileId).catch(() => undefined);
      if (next?.current) return next;
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    return undefined;
  }

  /** One write at a time. `after` gets the rebuilt answer and says what to tell. */
  async function write(run: () => Promise<unknown>, after: (next: ServedAnswer | undefined) => Note) {
    if (busy || !target || !answer) return;
    const mine = session.current;
    const nth = (writes.current += 1);
    setBusy(true);
    setNote(undefined);
    try {
      await run();
      const next = await rebuilt(target, answer.profileId);
      // Slower than usual (the indexer just started): the list and the page underneath follow when it is done.
      if (!next)
        void rebuilt(target, answer.profileId, 60).then((late) => {
          if (!late) return;
          if (session.current === mine && writes.current === nth) setAnswer(late);
          titleChanged(target.imdbId);
        });
      if (session.current === mine) {
        if (next) setAnswer(next);
        const said = after(next);
        setNote(next ? said : { ...said, text: `${said.text} The list follows shortly.` });
      }
    } catch (e) {
      if (session.current === mine) setNote({ text: (e as ApiError).message });
    } finally {
      if (session.current === mine) setBusy(false);
      titleChanged(target.imdbId);
    }
  }

  const at = answer && {
    profileId: answer.profileId,
    type: answer.type,
    imdbId: answer.imdbId,
  };
  const pinnedKey = answer?.overrides.pin?.key;
  const labels = itemLabels(items);

  /** Takes the trailer on screen out of the answer: the next one plays at once, and Undo brings this one back. */
  function remove(said: string, run: () => Promise<unknown>, back: () => Promise<unknown>) {
    const gone = item!;
    const before = items;
    const rest = before.filter((i) => i.key !== gone.key);
    const label = labels[current]!;
    void write(
      async () => {
        await run();
        setAnswer((a) => a && { ...a, items: rest });
        const to = afterRemoval(before, current, rest);
        setPlaying(rest[to] ? playingOf(rest[to]) : undefined);
      },
      (next) => {
        // A copy of the trailer may have left with it.
        if (next && now.current && findItem(next.items, now.current) < 0) {
          const to = afterRemoval(before, current, next.items);
          setPlaying(next.items[to] ? playingOf(next.items[to]) : undefined);
        }
        return { text: `${said}: ${label}.`, undo: () => restore(back, gone) };
      },
    );
  }

  /** Undo: takes the write back and plays that trailer again. */
  function restore(run: () => Promise<unknown>, was: ServedItem) {
    void write(run, (next) => {
      const found = next ? findItem(next.items, was) : -1;
      if (found >= 0) setPlaying(playingOf(next!.items[found]!));
      return { text: 'Undone.' };
    });
  }

  const key = item?.key;
  const acts =
    at && item && key
      ? {
          pinned: pinnedKey === key,
          marked: !!answer.overrides.wrongLanguage?.includes(key),
          unknown: !item.language || item.language === '??',
          hide: () => {
            const wasPinned = pinnedKey === key;
            remove(
              'Hidden',
              () => api.setTitleOverride(at, { action: 'hide', key }),
              async () => {
                await api.clearTitleOverride(at, 'hide', key);
                if (wasPinned) await api.setTitleOverride(at, { action: 'pin', key });
              },
            );
          },
          notThisTitle: () =>
            remove(
              'Marked as not this title',
              () => api.setTitleMark(at, key, 'wrong-title'),
              () => api.clearTitleMark(at, key, 'wrong-title'),
            ),
          otherLanguage: () => {
            const was = item;
            const before = items;
            const index = current;
            void write(
              () => api.setTitleMark(at, key, 'wrong-language'),
              (next) => {
                const undo = () => restore(() => api.clearTitleMark(at, key, 'wrong-language'), was);
                if (!next) return { text: 'Marked: its language is no longer trusted.', undo };
                const served = findItem(next.items, was) >= 0;
                if (!served) {
                  const to = afterRemoval(before, index, next.items);
                  setPlaying(next.items[to] ? playingOf(next.items[to]) : undefined);
                }
                return { text: languageMarked(served, next.overrides.pin?.key === key), undo };
              },
            );
          },
          languageRight: () =>
            void write(
              () => api.clearTitleMark(at, key, 'wrong-language'),
              () => ({ text: 'Its stated language counts again.' }),
            ),
          pin: () => {
            const previous = pinnedKey;
            const undo = () =>
              void write(
                () =>
                  previous
                    ? api.setTitleOverride(at, { action: 'pin', key: previous })
                    : api.clearTitleOverride(at, 'pin', key),
                () => ({ text: 'Undone.' }),
              );
            if (previous === key)
              void write(
                () => api.clearTitleOverride(at, 'pin', key),
                () => ({ text: 'Unpinned: back to the automatic order.' }),
              );
            else
              void write(
                () => api.setTitleOverride(at, { action: 'pin', key }),
                () => ({ text: 'It now plays first.', undo }),
              );
          },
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
                  <i>{item.language ?? '??'}</i>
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
