import { describe, expect, it } from 'vitest';
import {
  createPlayerWrites,
  playingOf,
  writeError,
  type ListAnswer,
  type Note,
  type Playing,
  type WriteApi,
} from '../web/src/lib/player-writes.js';

type Answer = ListAnswer & { current: boolean };

const item = (key: string) => ({ key, url: `https://cdn.example/${key}.mp4`, title: 'Trailer · DE · X' });
const answer = (keys: string[], overrides: Answer['overrides'] = {}): Answer => ({
  profileId: 'p',
  type: 'movie',
  imdbId: 'tt1',
  current: true,
  items: keys.map(item),
  overrides,
});

const gate = () => {
  let open!: () => void;
  const done = new Promise<void>((resolve) => (open = resolve));
  return { done, open };
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

/** A player with `on` on the screen; every write and every read of the answer waits until the test lets it through. */
function player(start: Answer, on: string) {
  const put = gate();
  const read = gate();
  const sent: string[] = [];
  const screen = {
    playing: playingOf(item(on)) as Playing | undefined,
    list: start as Answer,
    note: undefined as Note | undefined,
    changes: 0,
    served: start as Answer,
  };
  const send = async (what: string) => {
    sent.push(what);
    await put.done;
  };
  const api: WriteApi = {
    setTitleOverride: (_, body) => send(`${body.action} ${body.key}`),
    clearTitleOverride: (_, action, key) => send(`un${action} ${key}`),
    setTitleMark: (_, key, mark) => send(`${mark} ${key}`),
    clearTitleMark: (_, key, mark) => send(`un-${mark} ${key}`),
  };
  const writes = createPlayerWrites<Answer>(api, {
    playing: () => screen.playing,
    play: (next) => (screen.playing = next),
    list: (a) => (screen.list = a),
    note: (n) => (screen.note = n),
    busy: () => {},
    read: async () => {
      await read.done;
      return screen.served;
    },
    wait: async () => {},
    changed: () => (screen.changes += 1),
  });
  const pick = (key: string) => (screen.playing = playingOf(item(key)));
  return { writes, screen, sent, put, read, pick };
}

describe('a write that is still under way', () => {
  it('leaves a closed player alone: nothing starts to play', async () => {
    const start = answer(['a', 'b']);
    const t = player(start, 'a');
    t.writes.hide(start, 0);
    t.writes.close();
    t.screen.playing = undefined;
    t.screen.served = answer(['b']);
    t.put.open();
    t.read.open();
    await tick();
    expect(t.screen.playing).toBeUndefined();
    expect(t.screen.list).toBe(start);
    expect(t.screen.note).toBeUndefined();
    // the page underneath still hears of it
    expect(t.screen.changes).toBe(1);
  });

  it('does not put its trailers into the player that was opened for another title', async () => {
    const start = answer(['a', 'b']);
    const t = player(start, 'a');
    t.writes.hide(start, 0);
    t.writes.close();
    const other = answer(['x', 'y']);
    t.screen.list = other;
    t.pick('x');
    t.screen.served = answer(['b']);
    t.put.open();
    t.read.open();
    await tick();
    expect(t.screen.list).toBe(other);
    expect(t.screen.playing?.key).toBe('x');
    // a button of the old player sends nothing any more
    t.writes.hide(start, 1);
    expect(t.sent).toEqual(['hide a']);
  });

  it('keeps the trailer picked during the write of a removal', async () => {
    const start = answer(['a', 'b', 'c']);
    const t = player(start, 'a');
    t.writes.hide(start, 0);
    t.pick('c');
    t.screen.served = answer(['b', 'c']);
    t.put.open();
    t.read.open();
    await tick();
    expect(t.screen.playing?.key).toBe('c');
    expect(t.screen.list.items.map((i) => i.key)).toEqual(['b', 'c']);
  });

  it('keeps the trailer picked during the rebuild after "Other language"', async () => {
    const start = answer(['a', 'b', 'c']);
    const t = player(start, 'a');
    t.writes.otherLanguage(start, 0);
    t.put.open();
    await tick();
    t.pick('c');
    t.screen.served = answer(['b', 'c']);
    t.read.open();
    await tick();
    expect(t.screen.playing?.key).toBe('c');
    expect(t.screen.note?.text).toMatch(/left out/);
  });

  it('goes on with the next trailer when the removed one is still on screen', async () => {
    const start = answer(['a', 'b', 'c']);
    const t = player(start, 'b');
    t.writes.otherLanguage(start, 1);
    t.screen.served = answer(['a', 'c']);
    t.put.open();
    t.read.open();
    await tick();
    expect(t.screen.playing?.key).toBe('c');
  });

  it('brings the trailer back on Undo, unless another one was picked meanwhile', async () => {
    for (const picked of [false, true]) {
      const start = answer(['a', 'b', 'c']);
      const t = player(start, 'a');
      t.screen.served = answer(['b', 'c']);
      t.put.open();
      t.read.open();
      t.writes.hide(start, 0);
      await tick();
      expect(t.screen.playing?.key).toBe('b');
      t.screen.served = start;
      t.screen.note!.undo!();
      if (picked) t.pick('c');
      await tick();
      expect(t.screen.playing?.key).toBe(picked ? 'c' : 'a');
    }
  });
});

describe('every decision can be undone', () => {
  const undone = async (start: Answer, act: 'pin' | 'languageRight', index: number) => {
    const t = player(start, start.items[index]!.key!);
    t.put.open();
    t.read.open();
    t.writes[act](start, index);
    await tick();
    t.screen.note!.undo!();
    await tick();
    return t.sent;
  };

  it('Unpin and "Language is right"', async () => {
    expect(await undone(answer(['a', 'b'], { pin: { key: 'a' } }), 'pin', 0)).toEqual(['unpin a', 'pin a']);
    expect(await undone(answer(['a'], { wrongLanguage: ['a'] }), 'languageRight', 0)).toEqual([
      'un-wrong-language a',
      'wrong-language a',
    ]);
  });

  it('a new pin goes back to the earlier one only when that one was in effect', async () => {
    expect(await undone(answer(['a', 'b'], { pin: { key: 'a' } }), 'pin', 1)).toEqual(['pin b', 'pin a']);
    expect(await undone(answer(['a', 'b'], { pin: { key: 'left-out' } }), 'pin', 1)).toEqual([
      'pin b',
      'unpin b',
    ]);
  });

  it('says in a sentence why a write was refused', () => {
    expect(writeError({ status: 400, message: 'validation' })).toMatch(/no longer holds this trailer/);
    expect(writeError({ status: 409 })).toMatch(/too many/);
    expect(writeError(new TypeError('Failed to fetch'))).not.toMatch(/fetch|validation/);
  });
});
