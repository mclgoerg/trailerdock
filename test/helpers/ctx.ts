import { createHttp } from '../../src/net/http.js';
import type { DecisionEvent, ExternalIds, LookupContext, MediaType } from '../../src/providers/types.js';
import type { Fake } from './fake-fetch.js';

export function makeCtx(
  fake: Fake,
  partial: {
    imdbId: string;
    type?: MediaType;
    ids?: Partial<ExternalIds>;
    languages?: string[];
    addonUrls?: string[];
  },
): LookupContext & { events: DecisionEvent[]; partials: string[] } {
  const events: DecisionEvent[] = [];
  const partials: string[] = [];
  const imdbId = partial.imdbId;
  return {
    imdbId,
    type: partial.type ?? 'movie',
    ids: { imdbId, titles: [], ...partial.ids },
    languages: partial.languages ?? ['de-DE'],
    http: createHttp(fake.fetch),
    log: (e) => events.push(e),
    partial: (reason) => partials.push(reason),
    signal: new AbortController().signal,
    options: { addonUrls: partial.addonUrls ?? [] },
    events,
    partials,
  };
}
