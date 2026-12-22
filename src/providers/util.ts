import { createHash } from 'node:crypto';

/** Stable candidate id from provider and source identity. */
export function candidateId(providerId: string, source: string): string {
  return createHash('sha256').update(`${providerId}\n${source}`).digest('hex').slice(0, 12);
}

/** Lower-cased, diacritic-free, alphanumeric-only form for exact title comparison. */
export function normalizeTitle(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}
