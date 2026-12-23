import { buildAnswer, type BuiltAnswer } from './answer.js';
import type { NoneReason } from './insights.js';
import type { Registry } from './providers/index.js';
import type { MediaType } from './providers/types.js';
import type { ResultClass } from './selection/types.js';
import type { Settings } from './settings/schema.js';
import { runsFor } from './indexer/runs.js';
import type { CandidateRow, TitleRow } from './indexer/store.js';
import type { TitleOverrides } from './title-overrides.js';

export interface Preview {
  /** False when the index holds no stored provider answer for the title (nothing to select from). */
  indexed: boolean;
  type: MediaType;
  title?: string;
  result?: ResultClass;
  reason?: NoneReason | '';
  /** The stream names in the order clients list them. */
  items: string[];
  /** Enabled sources that have no stored answer for these settings: the real answer waits for the indexer. */
  missing: string[];
}

export interface PreviewInput {
  settings: Settings;
  imdbId: string;
  type: MediaType;
  rows: CandidateRow[];
  info?: TitleRow;
  registry: Pick<Registry, 'providers'>;
  /** The profile's pins, hides and allows for this title: the dry run respects them. */
  overrides?: TitleOverrides;
  now: number;
}

/**
 * "What would this profile answer?" for settings that are not saved: the normal selection over the candidates the index
 * already holds. CPU only: no upstream request, no write, no token is stored (the URLs are placeholders and never leave).
 */
export function previewAnswer(input: PreviewInput): Preview {
  const { type, rows, info } = input;
  if (!rows.length) return { indexed: false, type, title: info?.title, items: [], missing: [] };
  const { built, missing } = buildFromStored(input);
  return {
    indexed: true,
    type,
    title: info?.title,
    result: built.result,
    reason: built.reason,
    items: built.items.map((i) => i.title),
    missing,
  };
}

/** The selection behind a preview, with the output items (their URLs are placeholders). */
export function buildFromStored(input: PreviewInput): { built: BuiltAnswer; missing: string[] } {
  const { settings, imdbId, type, rows, info } = input;
  const { runs, missing } = runsFor(settings, type, rows, input.registry);
  const built = buildAnswer({
    profile: { id: 'preview', name: 'preview', settings },
    imdbId,
    type,
    runs,
    title: info?.title,
    year: info?.year,
    released: info?.released,
    hasIds: info?.hasIds,
    overrides: input.overrides,
    publicUrl: 'http://preview.invalid',
    tokens: { compute: () => 'preview' },
    now: input.now,
    lean: true,
  });
  return { built, missing };
}
