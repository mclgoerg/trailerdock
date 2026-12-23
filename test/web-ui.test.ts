// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  addonSummary,
  causeLabel,
  coverageShare,
  fallbackSummary,
  hostOf,
  isYoutubeOnly,
  moveItem,
  NONE_REASON_LABEL,
  pct,
  qualityLabel,
  relativeTime,
  resultSummary,
  sameJson,
  smallShare,
  statusLine,
  tracksSummary,
  whySentence,
} from '../web/src/lib/format.js';
import { backdropUrl, isHls, langBadge, logoUrl, providerName, upstreamName } from '../web/src/lib/media.js';
import { filterLanguages, isValidTag, languageName, languageOptions } from '../web/src/lib/lang.js';
import { avatarHue, initials } from '../web/src/lib/avatar.js';
import { applyTheme, readTheme, saveTheme } from '../web/src/lib/theme.js';
import { countDropped, parseLog } from '../web/src/lib/log.js';

describe('list and settings helpers', () => {
  it('reorders lists without mutating, and compares settings ignoring key order', () => {
    const list = ['en', 'fr', 'de'];
    expect(moveItem(list, 2, 0)).toEqual(['de', 'en', 'fr']);
    expect(moveItem(list, 0, -1)).toBe(list);
    expect(list).toEqual(['en', 'fr', 'de']);
    expect(sameJson({ a: 1, b: { c: [1, 2], d: 3 } }, { b: { d: 3, c: [1, 2] }, a: 1 })).toBe(true);
    expect(sameJson({ a: [1, 2] }, { a: [2, 1] })).toBe(false);
  });

  it('formats time and quality', () => {
    const now = 1_000_000_000_000;
    expect(relativeTime(now - 5_000, now)).toBe('just now');
    expect(relativeTime(now - 5 * 60_000, now)).toBe('5 min ago');
    expect(relativeTime(now - 3 * 3600_000, now)).toBe('3 h ago');
    expect(qualityLabel(1080)).toBe('1080p');
    expect(qualityLabel('best-compatible')).toContain('H.264');
  });

  it('searches languages by name or tag and validates custom tags', () => {
    const options = languageOptions('en');
    expect(languageName('pt-BR')).toBe('Brazilian Portuguese');
    expect(filterLanguages(options, 'german').map((o) => o.tag)).toEqual(
      expect.arrayContaining(['de', 'de-DE', 'de-AT']),
    );
    expect(filterLanguages(options, 'pt-br')[0]!.tag).toBe('pt-BR');
    expect(filterLanguages(options, 'zzzz')).toEqual([]);
    expect(isValidTag('de-AT')).toBe(true);
    expect(isValidTag('zh-Hant-TW')).toBe(true);
    expect(isValidTag('de-DE-x-private')).toBe(false);
    expect(isValidTag('not a tag')).toBe(false);
  });
});

describe('audio track summary', () => {
  const f1 = [
    { lang: 'en', isDefault: true },
    ...['de', 'es-419', 'es-ES', 'fr-CA', 'fr-FR', 'it', 'ja', 'pl', 'pt-BR', 'tr'].map((lang) => ({ lang })),
    { lang: 'en', isAudioDescription: true },
  ];
  it('summarizes a trimmed multi-audio master, an untrimmable one and single-audio files', () => {
    expect(
      tracksSummary(f1, {
        multiAudio: true,
        defaultLang: 'en',
        trimmable: { '2160': ['de'], '1080': ['de'] },
      }),
    ).toBe('11 tracks · default en · trimmed to de · 1 audio description');
    expect(tracksSummary(f1.slice(0, 3), { multiAudio: true, defaultLang: 'en', trimmable: {} })).toBe(
      '3 tracks · default en · not trimmable',
    );
    expect(tracksSummary([{ lang: 'de' }])).toBe('1 track · de');
    expect(tracksSummary([])).toBe('no audio information');
  });
});

describe('home status line', () => {
  const index = { ready: 0.984, queued: 1204, pauses: [] as { name: string; seconds: number }[] };
  it('says working, the failing sources and how ready the index is', () => {
    expect(statusLine({ failing: 0, index })).toEqual({
      tone: 'ok',
      text: 'Working · Index 98% ready · 1,204 queued',
    });
    expect(statusLine({ failing: 2, index: { ...index, queued: 0 } })).toEqual({
      tone: 'warn',
      text: 'Working · 2 sources failing · Index 98% ready',
    });
    expect(statusLine({ failing: 1, index: { ...index, ready: null } }).text).toBe(
      'Working · 1 source failing · 1,204 queued',
    );
    expect(statusLine({ failing: 3, index }).text).not.toMatch(/burst|warm run|partial|deadline/i);
  });
  it('turns amber on a pause and names the longest one instead of the queue', () => {
    expect(
      statusLine({
        failing: 0,
        index: {
          ...index,
          pauses: [
            { name: 'Filmstarts', seconds: 90 },
            { name: 'Wikidata hub', seconds: 1700 },
          ],
        },
      }),
    ).toEqual({
      tone: 'warn',
      text: 'Paused · Wikidata hub pushed back, resumes in 29 min · Index 98% ready',
    });
  });
});

describe('result explanations', () => {
  it('cause chips, fallback order, small shares and upstream names', () => {
    expect(causeLabel('fallback', 14)).toBe('14 fallbacks');
    expect(causeLabel('fallback', 1)).toBe('1 fallback');
    expect(causeLabel('none', 43)).toBe('43 no trailer');
    expect(causeLabel('provider-error', 2)).toBe('2 provider errors');
    expect(causeLabel('youtube-only', 1200)).toBe('1,200 YouTube only');
    expect(causeLabel('partial', 3)).toBe('3 not found yet');
    expect(fallbackSummary(true, ['de-AT', 'en-US', 'fr'])).toBe('de → en → fr');
    expect(fallbackSummary(false, ['en'])).toBe('Off');
    expect(fallbackSummary(true, [])).toBe('no languages');
    expect(smallShare(41, 100)).toBe('41%');
    expect(smallShare(32, 1000)).toBe('3.2%');
    expect(smallShare(2, 1000)).toBe('<0.5%');
    expect(smallShare(0, 1000)).toBe('0%');
    expect(smallShare(1, 0)).toBe('–');
    expect(upstreamName('webedia')).toBe('Webedia');
    expect(upstreamName('plex')).toBe('Plex / IVA');
  });

  it('the "why this choice" sentence for each outcome, in any language', () => {
    expect(
      whySentence({
        result: 'preferred',
        wanted: 'German',
        chosen: { language: 'German', provider: 'Apple TV', evidence: 'track', height: 1080 },
        fallbackEnabled: false,
      }),
    ).toBe('Best German match: Apple TV, language read from the audio track, 1080p.');
    expect(
      whySentence({
        result: 'fallback',
        wanted: 'Japanese',
        chosen: { language: 'English', provider: 'MUBI', evidence: 'url-code' },
        fallbackEnabled: true,
      }),
    ).toBe(
      'No Japanese trailer found, so the first fallback with a trailer was used: English from MUBI, language taken from the file name.',
    );
    expect(whySentence({ result: 'none', wanted: 'Korean', fallbackEnabled: false })).toBe(
      'No source has a Korean trailer, and fallback is off.',
    );
    expect(whySentence({ result: 'none', wanted: 'French', fallbackEnabled: true })).toBe(
      'No source has a trailer in French or a fallback language.',
    );
    expect(
      whySentence({
        result: 'provider-error',
        wanted: 'Spanish',
        failedProvider: 'Plex / IVA',
        fallbackEnabled: true,
      }),
    ).toBe('Plex / IVA failed and no other source had a Spanish trailer.');
    expect(whySentence({ result: 'youtube-only', wanted: 'Italian', fallbackEnabled: false })).toContain(
      'Only YouTube trailers exist in Italian',
    );
    expect(whySentence({ result: 'partial', wanted: 'German', fallbackEnabled: false })).not.toMatch(
      /partial|deadline/,
    );
  });
});

describe('addon and insights summaries', () => {
  it('summarizes the last 7 days of an addon and flags YouTube-only addons', () => {
    expect(addonSummary({ runs: 12, direct: 0, youtube: 9, avgMs: 1840, failed: 2 })).toBe(
      'Last 7 days: 12 runs · 0 direct · 9 YouTube-only · avg 1.8 s · 2 failed or timed out',
    );
    expect(isYoutubeOnly({ direct: 0, youtube: 9 })).toBe(true);
    expect(isYoutubeOnly({ direct: 1, youtube: 9 })).toBe(false);
    expect(isYoutubeOnly({ direct: 0, youtube: 0 })).toBe(false);
    expect(hostOf('https://streailer.elfhosted.com/language=de-DE/')).toBe('streailer.elfhosted.com');
  });

  it('coverage share, result summary, percent and language-free reason labels', () => {
    expect(coverageShare({ preferred: 6, fallback: 2, none: 2 })).toBeCloseTo(0.8);
    expect(coverageShare({})).toBeNull();
    expect(pct(0.835)).toBe('84%');
    expect(pct(null)).toBe('–');
    expect(resultSummary({ none: 2, preferred: 6, 'youtube-only': 0, fallback: 2 })).toBe(
      '6 preferred · 2 none · 2 fallback',
    );
    expect(Object.keys(NONE_REASON_LABEL).sort()).toEqual([
      'language_unknown',
      'no_ids',
      'no_source',
      'only_other_languages',
      'only_youtube',
      'provider_failed',
      'removed_by_you',
    ]);
    for (const label of Object.values(NONE_REASON_LABEL))
      expect(label).not.toMatch(/German|Deutsch|English|French/i);
  });
});

const memory = () => {
  const store = new Map<string, string>();
  return {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  };
};
const root = () => {
  const attrs = new Map<string, string>();
  return {
    dataset: new Proxy(
      {},
      { set: (_t, k, v) => (attrs.set(String(k), String(v)), true), get: (_t, k) => attrs.get(String(k)) },
    ),
    removeAttribute: (k: string) => attrs.delete(k.replace('data-', '')),
    attrs,
  } as unknown as HTMLElement & { attrs: Map<string, string> };
};

describe('theme switch', () => {
  it('persists dark, light and system; unknown values mean system', () => {
    const s = memory();
    expect(readTheme(s)).toBe('system');
    for (const mode of ['dark', 'light', 'system'] as const) {
      saveTheme(mode, s);
      expect(readTheme(s)).toBe(mode);
    }
    s.setItem('td-theme', 'neon');
    expect(readTheme(s)).toBe('system');
  });

  it('sets data-theme for dark/light and removes it for system, so the media query decides', () => {
    const r = root();
    applyTheme('dark', r);
    expect(r.attrs.get('theme')).toBe('dark');
    applyTheme('light', r);
    expect(r.attrs.get('theme')).toBe('light');
    applyTheme('system', r);
    expect(r.attrs.has('theme')).toBe(false);
  });
});

describe('profile avatars', () => {
  it('derives a stable hue from the profile id and initials from one or two words', () => {
    expect(avatarHue('profile-a-fake-id')).toBe(avatarHue('profile-a-fake-id'));
    expect(avatarHue('abc')).not.toBe(avatarHue('abd'));
    for (const id of ['a', 'profile-a-fake-id', 'x'.repeat(40), '']) {
      const h = avatarHue(id);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(360);
    }
    expect(initials('Living room')).toBe('LR');
    expect(initials('Kids')).toBe('KI');
    expect(initials('  japan   trip  ')).toBe('JT');
    expect(initials('')).toBe('?');
    expect(initials('a')).toBe('A');
  });

  it('keeps letters and digits only in initials', () => {
    expect(initials('Dev (auth disabled)')).toBe('DA');
    expect(initials('(Dev)')).toBe('DE');
    expect(initials('Zoë Ünal')).toBe('ZÜ');
    expect(initials('Room 2')).toBe('R2');
    expect(initials('()')).toBe('?');
  });
});

describe('media helpers', () => {
  it('builds the artwork URLs and names providers and language badges', () => {
    expect(logoUrl('tt16311594')).toBe('https://images.metahub.space/logo/medium/tt16311594/img');
    expect(backdropUrl('tt16311594')).toBe('https://images.metahub.space/background/medium/tt16311594/img');
    expect(providerName('apple-tv')).toBe('Apple TV');
    expect(providerName('unknown-one')).toBe('unknown-one');
    expect(langBadge('de-DE')).toBe('DE');
  });

  it('knows HLS by container, else by path (never by query)', () => {
    expect(isHls('https://td.example/play/AAAA', 'hls')).toBe(true);
    expect(isHls('https://td.example/hls/AAAA.m3u8?expire=1')).toBe(true);
    expect(isHls('https://x/a.mp4?u=b.m3u8')).toBe(false);
    expect(isHls('https://td.example/play/AAAA', 'mp4')).toBe(false);
  });
});

describe('request log parser', () => {
  const log = [
    '2026-12-20T10:00:00.000Z req=ab12cd34 tt16311594 movie "F1" profile=Living room lang=de-DE fallback=off quality=1080',
    'ids warning: Cinemeta: HTTP 500',
    'provider apple-tv ok 210ms candidates=1',
    '  note apple-tv: storefront de ok',
    'provider webedia timeout 4500ms candidates=0',
    'provider mubi provider_failed 12ms candidates=0 reason: HTTP 503',
    '  note mubi: warning: slow',
    'cand aaa apple-tv hls 1080p "Trailer" audio=de evidence=track -> selected #1 hls-trim de',
    'cand bbb webedia mp4 720p "Trailer OV" audio=en evidence=label -> dropped: language en not wanted',
    'select #1 aaa https://td.example/hls/x.m3u8 de 1080p',
    'result preferred (1 trailer)',
  ].join('\n');

  it('groups lines into the five sections in order', () => {
    const sections = parseLog(log);
    expect(sections.map((s) => s.id)).toEqual(['request', 'providers', 'candidates', 'selection', 'result']);
    expect(sections[0]!.lines).toHaveLength(2);
    expect(sections[1]!.lines).toHaveLength(5);
    expect(sections[2]!.lines).toHaveLength(2);
  });

  it('marks selected, dropped, failed, timeout and warnings with a word as well as a tone', () => {
    const lines = parseLog(log).flatMap((s) => s.lines);
    const by = (needle: string) => lines.find((l) => l.text.includes(needle))!;
    expect(by('-> selected')).toMatchObject({ tone: 'selected', marker: 'selected' });
    expect(by('-> dropped')).toMatchObject({ tone: 'dropped', marker: 'dropped' });
    expect(by('provider webedia')).toMatchObject({ tone: 'failed', marker: 'timeout' });
    expect(by('provider mubi')).toMatchObject({ tone: 'failed', marker: 'failed' });
    expect(by('note mubi')).toMatchObject({ tone: 'warn', marker: 'warning' });
    expect(by('ids warning')).toMatchObject({ tone: 'warn' });
    expect(by('provider apple-tv').tone).toBe('info');
    expect(countDropped(parseLog(log))).toBe(1);
  });

  it('keeps unknown lines with the section before them, and handles an empty log', () => {
    expect(parseLog('')).toEqual([]);
    const out = parseLog('provider x ok 1ms candidates=0\nsomething else');
    expect(out).toHaveLength(1);
    expect(out[0]!.lines).toHaveLength(2);
  });
});
