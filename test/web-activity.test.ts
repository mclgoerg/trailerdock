import { describe, expect, it } from 'vitest';
import { attentionItems, changeLabel, type ActivityAlert } from '../web/src/lib/activity.js';
import { mostAskedAction, mostAskedReason, typeShares } from '../web/src/lib/overview.js';

const now = Date.parse('2026-12-23T12:00:00Z');
const alert = (over: Partial<ActivityAlert>): ActivityAlert => ({
  id: 1,
  ts: now - 4 * 3600_000,
  kind: 'cloudflare',
  key: 'strike:addon',
  title: 'addon: Cloudflare challenge or rate-limit strike',
  body: 'The host was paused (10 min left). Requests to addon fail fast until then.',
  state: 'local',
  ...over,
});

describe('Activity: needs attention', () => {
  it('folds repeats of one condition into a row with a count and keeps the originals', () => {
    const items = attentionItems(
      {
        core: ['apple-tv'],
        runs: { count: 7, last: { at: now - 2 * 86400_000, lookups: 14905, misses: 0 } },
        alerts: [
          alert({ id: 1, ts: now - 2 * 86400_000 }),
          alert({ id: 2 }),
          alert({
            id: 3,
            ts: now - 3 * 86400_000,
            kind: 'provider_down',
            key: 'provider_down:ard',
            title: 'Provider ard has been failing for 15 min',
          }),
        ],
      },
      now,
    );
    expect(items.map((i) => [i.title, i.count])).toEqual([
      ['Generic addons slow us down', 2],
      ['ARD Mediathek failed for 15 minutes', 1],
      ['Your client refreshed its catalogs', 7],
    ]);
    expect(items[0]!.text).toBe('Paused for 10 minutes each time, last 4 h ago. Other sources keep working.');
    expect(items[0]!.details.map((d) => d.id)).toEqual([2, 1]);
    expect(items[1]!.text).toBe('Once, on 20 Dec. Optional source: answers do not wait for it.');
    expect(items[2]!.text).toBe('Last run on 21 Dec: 14,905 lookups, all answered.');
  });

  it('says when a core source is down, and shows nothing for an empty report', () => {
    const [item] = attentionItems(
      {
        core: ['mubi'],
        runs: { count: 0, last: null },
        alerts: [alert({ kind: 'provider_down', key: 'provider_down:mubi', title: 'x' })],
      },
      now,
    );
    expect(item!.text).toContain('answers stay provisional');
    expect(attentionItems({ core: [], alerts: [], runs: { count: 0, last: null } })).toEqual([]);
  });

  it('labels a trailer event by source', () => {
    const e = { provider: 'apple-tv', kind: 'new_candidate' };
    expect(changeLabel({ ...e, detail: '1 trailer(s) in a wanted language: X' })).toBe(
      'First one from Apple TV',
    );
    expect(changeLabel({ ...e, detail: '2 more trailer(s): X' })).toBe('One more from Apple TV');
    expect(changeLabel({ ...e, kind: 'higher_quality', detail: 'x' })).toBe('Higher quality from Apple TV');
  });
});

describe('Overview', () => {
  it('splits a type into preferred, fallback, unknown and none', () => {
    expect(typeShares({ preferred: 5, fallback: 2, 'language-unknown': 1, none: 2 })).toMatchObject({
      total: 10,
      preferred: 0.5,
      fallback: 0.2,
      unknown: 0.1,
    });
    expect(typeShares({}).none).toBe(0);
  });

  it('offers Allow only where a trailer of unknown language is stored', () => {
    const g = { kind: 'language_unknown' as const, unknownFile: true, allowUnknown: false };
    expect(mostAskedAction(g, false)).toBe('allow');
    expect(mostAskedAction({ ...g, allowUnknown: true }, false)).toBe('undo');
    expect(mostAskedAction(g, true)).toBe('mute');
    expect(mostAskedAction({ ...g, kind: 'no_ids', unknownFile: false }, false)).toBe('mute');
    expect(mostAskedReason('no_ids')).toBe('No source knows it yet');
  });
});
