/** A latency: milliseconds below a second, seconds with one decimal from there (`14134.8` → `14.1 s`). */
export function durationLabel(ms: number | null): string {
  if (ms === null) return '–';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.round(ms * 10) / 10} ms`;
}

/** The event loop's target is 30 ms; a window past 200 ms is a stall other requests felt. */
export const EVENT_LOOP_TARGET_MS = 30;
export const EVENT_LOOP_STALL_MS = 200;

export function eventLoopTone(ms: number | null): 'ok' | 'amber' | 'red' {
  if (ms === null || ms <= EVENT_LOOP_TARGET_MS) return 'ok';
  return ms > EVENT_LOOP_STALL_MS ? 'red' : 'amber';
}

/**
 * The last `count` hourly slots up to the hour of `now` (UTC `YYYY-MM-DDTHH` keys, oldest first), hours without traffic as
 * zero, so the time axis does not jump over quiet hours.
 */
export function hourSlots(
  hours: { hour: string; answers: number }[],
  now: number,
  count = 24,
): { hour: string; answers: number }[] {
  const answered = new Map(hours.map((h) => [h.hour, h.answers]));
  const top = Math.floor(now / 3600_000) * 3600_000;
  return Array.from({ length: count }, (_, i) => {
    const hour = new Date(top - (count - 1 - i) * 3600_000).toISOString().slice(0, 13);
    return { hour, answers: answered.get(hour) ?? 0 };
  });
}

/** Label for an hourly slot: the hour on every `every`-th slot (counted from the newest), empty between. */
export function hourTick(index: number, count: number, hour: string, every = 3): string {
  return (count - 1 - index) % every === 0 ? hour.slice(11) : '';
}

/** Private-use code points (Apple's logo U+F8FF and the like) are no text: sources put them in titles and fonts draw a box. */
export function stripPrivateUse(text: string): string {
  return text
    .replace(/[\uE000-\uF8FF\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/gu, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/** Shows the newest `limit` entries, or all of them. */
export function newest<T>(items: T[], showAll: boolean, limit = 5): T[] {
  return showAll ? items : items.slice(0, limit);
}
