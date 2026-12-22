import { useEffect, useState } from 'react';
import { api } from './api';
import { COMMON_TAGS } from './lang';
import type { CoverageLevel, LanguageCoverage } from './types';

/** Coverage per tag (lower case), kept for the page's lifetime: the registry does not change while the server runs. */
const known = new Map<string, LanguageCoverage>();
const pending = new Map<string, Promise<void>>();

const key = (tag: string) => tag.trim().replace(/_/g, '-').toLowerCase();

/** Asks the server for the tags it has not answered yet (one request for all of them). */
export function loadCoverage(tags: string[]): Promise<void> {
  const missing = [...new Set(tags.filter((t) => t.trim() && !known.has(key(t))))];
  if (!missing.length) return Promise.resolve();
  const id = missing.map(key).sort().join(',');
  const request =
    pending.get(id) ??
    api
      .languageCoverage(missing.slice(0, 100))
      .then((list) => {
        // Stored under the tag as it was asked for, and under the canonical one.
        for (const c of list) {
          known.set(key(c.asked), c);
          known.set(key(c.tag), c);
        }
      })
      .catch(() => undefined)
      .finally(() => pending.delete(id));
  pending.set(id, request);
  return request;
}

/** The coverage of the given tags as far as the server has answered; asks for the rest. */
export function useCoverage(tags: string[]): (tag: string) => LanguageCoverage | undefined {
  const [, bump] = useState(0);
  const wanted = tags.join(',');
  useEffect(() => {
    let live = true;
    void loadCoverage(wanted.split(',').filter(Boolean)).then(() => live && bump((n) => n + 1));
    return () => {
      live = false;
    };
  }, [wanted]);
  return (tag) => known.get(key(tag));
}

export const PICKER_TAGS: readonly string[] = COMMON_TAGS;

export const LEVELS: { level: CoverageLevel; title: string }[] = [
  { level: 'well', title: 'Well supported' },
  { level: 'partial', title: 'Partial' },
  { level: 'limited', title: 'Limited' },
  { level: 'none', title: 'No source' },
];

/** What a level means, in one line, for the hint under a picker. */
export const LEVEL_TEXT: Record<CoverageLevel, string> = {
  well: 'Well supported',
  partial: 'Partial coverage',
  limited: 'Limited coverage',
  none: 'No source',
};
