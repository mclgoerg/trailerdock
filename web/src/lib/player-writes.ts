/**
 * The writes of the player's buttons and their Undo. A write and the rebuild after it take a while, in which the player can be
 * closed, opened for another title or moved to another trailer: after `close()` nothing touches the screen any more, and what
 * plays only changes when the trailer on screen left the list.
 */
import { afterRemoval, findItem, itemLabels, languageMarked, type ListItem } from './player-list.js';

/** What is on the screen; a list reloaded underneath does not restart it. */
export interface Playing {
  url: string;
  container?: 'hls' | 'mp4' | 'webm';
  key?: string;
}

interface TitleRef {
  profileId: string;
  type: 'movie' | 'series';
  imdbId: string;
}

/** The parts of the served answer the writes read. */
export interface ListAnswer extends TitleRef {
  items: ListItem[];
  overrides: { pin?: { key: string }; wrongLanguage?: string[] };
}

export interface Note {
  text: string;
  undo?: () => void;
}

export interface WriteApi {
  setTitleOverride: (at: TitleRef, body: { action: 'pin' | 'hide'; key: string }) => Promise<unknown>;
  clearTitleOverride: (at: TitleRef, action: 'pin' | 'hide', key: string) => Promise<unknown>;
  setTitleMark: (at: TitleRef, key: string, mark: 'wrong-language' | 'wrong-title') => Promise<unknown>;
  clearTitleMark: (at: TitleRef, key: string, mark: 'wrong-language' | 'wrong-title') => Promise<unknown>;
}

export interface Screen<A extends ListAnswer> {
  playing: () => Playing | undefined;
  /** Undefined: nothing is left to play. */
  play: (next: Playing | undefined) => void;
  list: (answer: A) => void;
  note: (note: Note | undefined) => void;
  busy: (on: boolean) => void;
  /** The answer as it is stored now; `current` false while the indexer has not rebuilt it. */
  read: (at: TitleRef) => Promise<(A & { current: boolean }) | undefined>;
  wait: () => Promise<void>;
  /** The page underneath reads its title again (also after the player closed). */
  changed: (imdbId: string) => void;
}

export const playingOf = (i: ListItem): Playing => ({ url: i.url, container: i.container, key: i.key });

/** A sentence for a refused or failed write. */
export function writeError(error: unknown): string {
  const status = (error as { status?: number }).status;
  if (status === 400) return 'Nothing was changed: the index no longer holds this trailer.';
  if (status === 409)
    return 'Nothing was changed: this title already has too many hidden or marked trailers.';
  return 'That did not work. Please try again.';
}

export function createPlayerWrites<A extends ListAnswer>(api: WriteApi, screen: Screen<A>) {
  let closed = false;
  let busy = false;
  let writes = 0;

  async function rebuilt(at: TitleRef, tries: number): Promise<A | undefined> {
    for (let attempt = 0; attempt < tries; attempt += 1) {
      const next = await screen.read(at);
      if (next?.current) return next;
      await screen.wait();
    }
    return undefined;
  }

  /** One write at a time. `after` gets the rebuilt answer and says what to tell. */
  async function write(at: TitleRef, run: () => Promise<unknown>, after: (next: A | undefined) => Note) {
    if (busy || closed) return;
    busy = true;
    const nth = (writes += 1);
    screen.busy(true);
    screen.note(undefined);
    const tell = (next: A | undefined) => {
      if (closed) return;
      if (next) screen.list(next);
      const said = after(next);
      screen.note(next ? said : { ...said, text: `${said.text} The list follows shortly.` });
    };
    try {
      await run();
      const next = await rebuilt(at, 8);
      tell(next);
      // Slower than usual (the indexer just started): the list and the page underneath follow when it is done.
      if (!next)
        void rebuilt(at, 60).then((late) => {
          if (!late) return;
          if (writes === nth) tell(late);
          screen.changed(at.imdbId);
        });
    } catch (e) {
      if (!closed) screen.note({ text: writeError(e) });
    } finally {
      busy = false;
      if (!closed) screen.busy(false);
      screen.changed(at.imdbId);
    }
  }

  /** Goes on with the next trailer, but only when the one on screen is not in the list any more. */
  function settle(before: ListItem[], index: number, items: ListItem[]) {
    const on = screen.playing();
    if (on && findItem(items, on) >= 0) return;
    const next = items[afterRemoval(before, index, items)];
    screen.play(next && playingOf(next));
  }

  /** Undo of a removal: plays that trailer again, unless another one was picked while it was being undone. */
  function restore(at: TitleRef, run: () => Promise<unknown>, was: ListItem) {
    const shown = screen.playing();
    void write(at, run, (next) => {
      const found = next?.items[findItem(next.items, was)];
      if (found && screen.playing() === shown) screen.play(playingOf(found));
      return { text: 'Undone.' };
    });
  }

  /** Takes the trailer on screen out of the answer: the next one plays at once. */
  function remove(
    answer: A,
    index: number,
    said: string,
    run: () => Promise<unknown>,
    back: () => Promise<unknown>,
  ) {
    const before = answer.items;
    const gone = before[index]!;
    const rest = before.filter((i) => i.key !== gone.key);
    const label = itemLabels(before)[index]!;
    void write(
      answer,
      async () => {
        await run();
        if (closed) return;
        screen.list({ ...answer, items: rest });
        settle(before, index, rest);
      },
      (next) => {
        // A copy of the trailer may have left with it, or another one may have taken the free place.
        if (next) settle(before, index, next.items);
        return { text: `${said}: ${label}.`, undo: () => restore(answer, back, gone) };
      },
    );
  }

  function markLanguage(answer: A, index: number, said?: string) {
    const was = answer.items[index]!;
    const key = was.key!;
    void write(
      answer,
      () => api.setTitleMark(answer, key, 'wrong-language'),
      (next) => {
        const undo = said
          ? undefined
          : () => restore(answer, () => api.clearTitleMark(answer, key, 'wrong-language'), was);
        if (!next) return { text: said ?? 'Marked: its language is no longer trusted.', undo };
        const served = findItem(next.items, was) >= 0;
        if (!served) settle(answer.items, index, next.items);
        return { text: said ?? languageMarked(served, next.overrides.pin?.key === key), undo };
      },
    );
  }

  return {
    close() {
      closed = true;
    },

    hide(answer: A, index: number) {
      const key = answer.items[index]!.key!;
      const wasPinned = answer.overrides.pin?.key === key;
      remove(
        answer,
        index,
        'Hidden',
        () => api.setTitleOverride(answer, { action: 'hide', key }),
        async () => {
          await api.clearTitleOverride(answer, 'hide', key);
          if (wasPinned) await api.setTitleOverride(answer, { action: 'pin', key });
        },
      );
    },

    notThisTitle(answer: A, index: number) {
      const key = answer.items[index]!.key!;
      remove(
        answer,
        index,
        'Marked as not this title',
        () => api.setTitleMark(answer, key, 'wrong-title'),
        () => api.clearTitleMark(answer, key, 'wrong-title'),
      );
    },

    otherLanguage(answer: A, index: number) {
      markLanguage(answer, index);
    },

    languageRight(answer: A, index: number) {
      const key = answer.items[index]!.key!;
      void write(
        answer,
        () => api.clearTitleMark(answer, key, 'wrong-language'),
        (next) => ({
          text: 'Its stated language counts again.',
          undo: () => {
            const items = next?.items ?? answer.items;
            const at = findItem(items, answer.items[index]!);
            markLanguage({ ...answer, items }, at < 0 ? index : at, 'Undone.');
          },
        }),
      );
    },

    pin(answer: A, index: number) {
      const key = answer.items[index]!.key!;
      const previous = answer.overrides.pin?.key;
      const set = (to: string) => api.setTitleOverride(answer, { action: 'pin', key: to });
      const clear = () => api.clearTitleOverride(answer, 'pin', key);
      const undo = (run: () => Promise<unknown>) => () =>
        void write(answer, run, () => ({ text: 'Undone.' }));
      if (previous === key) {
        void write(answer, clear, () => ({
          text: 'Unpinned: back to the automatic order.',
          undo: undo(() => set(key)),
        }));
        return;
      }
      // An earlier pin only comes back when it was in effect: pinning it again would lift its "not this title".
      const effective = !!previous && answer.items.some((i) => i.key === previous);
      void write(
        answer,
        () => set(key),
        () => ({ text: 'It now plays first.', undo: undo(() => (effective ? set(previous!) : clear())) }),
      );
    },
  };
}
