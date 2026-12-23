import { describe, expect, it } from 'vitest';
import {
  connectNeedsAttention,
  foundLabel,
  jellyfinHint,
  lastRequestLabel,
  speedLabel,
  typesNote,
  winLabel,
  winShare,
} from '../web/src/lib/providers.js';

describe('provider row helpers', () => {
  it('names a source that serves one media type only', () => {
    expect(typesNote(['movie'])).toBe('films only');
    expect(typesNote(['series'])).toBe('series only');
    expect(typesNote(['movie', 'series'])).toBe('');
    expect(typesNote([])).toBe('');
  });

  it('shows the found rate over all runs, failures included', () => {
    expect(foundLabel({ ok: 27, empty: 46, failed: 27 })).toBe('27% found');
    expect(foundLabel({ ok: 0, empty: 0, failed: 0 })).toBe('no runs');
  });

  it('formats speed and unique wins', () => {
    expect(speedLabel(1700)).toBe('1.7 s');
    expect(speedLabel(null)).toBe('–');
    expect(speedLabel(90_000)).toBe('60+ s');
    expect(winShare(null, 100)).toBeNull();
    expect(winShare(5, 0)).toBeNull();
    expect(winLabel(winShare(103, 1000))).toBe('10%');
    expect(winLabel(winShare(13, 1000))).toBe('1.3%');
    expect(winLabel(winShare(0, 1000))).toBe('under 0.1%');
    expect(winLabel(null)).toBe('–');
  });
});

describe('Connect helpers', () => {
  const now = Date.parse('2026-12-22T12:00:00Z');
  it('says when AIOMetadata last asked and when the steps still matter', () => {
    expect(lastRequestLabel(null, now)).toBe('No request yet');
    expect(lastRequestLabel(now - 2 * 60_000, now)).toBe('Last request 2 min ago');
    expect(connectNeedsAttention(null, now)).toBe(true);
    expect(connectNeedsAttention(now - 3600_000, now)).toBe(false);
    expect(connectNeedsAttention(now - 72 * 3600_000, now)).toBe(true);
  });

  it('warns about the Jellyfin cap only above 8 series trailers', () => {
    expect(jellyfinHint(8)).toBeNull();
    expect(jellyfinHint(12)).toContain('JELLYFIN_MAX_TRAILERS=12');
  });
});
