import { describe, expect, it } from 'vitest';
import {
  durationLabel,
  eventLoopTone,
  hourSlots,
  hourTick,
  newest,
  stripPrivateUse,
} from '../web/src/lib/insights.js';

describe('Insights helpers', () => {
  it('shows a latency in seconds from one second up', () => {
    expect(durationLabel(null)).toBe('–');
    expect(durationLabel(12.34)).toBe('12.3 ms');
    expect(durationLabel(999)).toBe('999 ms');
    expect(durationLabel(1000)).toBe('1.0 s');
    expect(durationLabel(14134.8)).toBe('14.1 s');
  });

  it('colours the event loop by the 30 ms target and the 200 ms stall', () => {
    expect(eventLoopTone(null)).toBe('ok');
    expect(eventLoopTone(11)).toBe('ok');
    expect(eventLoopTone(30)).toBe('ok');
    expect(eventLoopTone(31)).toBe('amber');
    expect(eventLoopTone(200)).toBe('amber');
    expect(eventLoopTone(201)).toBe('red');
    expect(eventLoopTone(14134.8)).toBe('red');
  });

  it('fills quiet hours with zeros so the slots are contiguous', () => {
    const now = Date.UTC(2026, 11, 23, 19, 40);
    const slots = hourSlots(
      [
        { hour: '2026-12-23T15', answers: 4 },
        { hour: '2026-12-23T18', answers: 7 },
        { hour: '2026-12-23T19', answers: 1 },
        { hour: '2026-12-21T01', answers: 99 },
      ],
      now,
      6,
    );
    expect(slots).toEqual([
      { hour: '2026-12-23T14', answers: 0 },
      { hour: '2026-12-23T15', answers: 4 },
      { hour: '2026-12-23T16', answers: 0 },
      { hour: '2026-12-23T17', answers: 0 },
      { hour: '2026-12-23T18', answers: 7 },
      { hour: '2026-12-23T19', answers: 1 },
    ]);
    expect(hourSlots([], now)).toHaveLength(24);
    expect(hourSlots([], Date.UTC(2026, 0, 1, 0, 5), 3).map((s) => s.hour)).toEqual([
      '2025-12-31T22',
      '2025-12-31T23',
      '2026-01-01T00',
    ]);
  });

  it('labels every third slot counted from the newest', () => {
    const labels = Array.from({ length: 7 }, (_, i) => hourTick(i, 7, `2026-12-23T${String(i + 10)}`));
    expect(labels).toEqual(['10', '', '', '13', '', '', '16']);
  });

  it('strips private-use glyphs from source titles', () => {
    expect(stripPrivateUse('Addon · \u{F8FF}TV 1080p Atmos')).toBe('Addon · TV 1080p Atmos');
    expect(stripPrivateUse('\u{F8FF}')).toBe('');
    expect(stripPrivateUse('TV')).toBe('TV');
    expect(stripPrivateUse('Bande-annonce VF – Épisode 3 ✓')).toBe('Bande-annonce VF – Épisode 3 ✓');
    expect(stripPrivateUse('日本語 \u{F0001}予告')).toBe('日本語 予告');
  });

  it('shows the newest five unless all are asked for', () => {
    const items = [1, 2, 3, 4, 5, 6, 7];
    expect(newest(items, false)).toEqual([1, 2, 3, 4, 5]);
    expect(newest(items, true)).toEqual(items);
    expect(newest([1, 2], false)).toEqual([1, 2]);
  });
});
