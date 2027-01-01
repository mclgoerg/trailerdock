import type { Services } from '../services.js';
import { PRIORITY } from './scheduler.js';

const MARKER = 'migrated:budget-repeats';
const DAY = 86400;

/**
 * Once: drops the catalogue titles that were re-run every day only because JustWatch's budget was used up. They have a final
 * answer already, so the normal refresh covers them. Titles without an answer or with a provisional one, and requested titles
 * (priority 0 and 1), stay in the list.
 */
export function clearBudgetRepeats({ db, store }: Pick<Services, 'db' | 'store'>): number {
  if (store.get(MARKER)) return 0;
  const { changes } = db
    .prepare(
      `DELETE FROM bg_queue WHERE priority >= ? AND degraded > 0 AND EXISTS (
         SELECT 1 FROM idx_answers a WHERE a.profile_id = bg_queue.profile_id AND a.imdb_id = bg_queue.imdb_id
           AND a.type = bg_queue.type AND a.provisional = 0)`,
    )
    .run(PRIORITY.seed);
  store.set(MARKER, 1, { fresh: 3650 * DAY, keep: 3650 * DAY });
  return Number(changes);
}
