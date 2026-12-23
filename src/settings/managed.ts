import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Env } from '../config/env.js';
import type { Overrides } from '../ids/overrides.js';
import { defaultProvidersFor, PROVIDER_IDS } from '../providers/index.js';
import { settingsSchema } from './schema.js';
import type { Profile, Profiles } from './store.js';

/**
 * Configuration that lives in the environment (or a JSON file) instead of the web UI. The declared values are written to
 * the database at every start: the env is authoritative for the profiles it manages, the UI shows them read-only, and
 * the indexer thread (which reads profiles from the database) sees the same values as the server.
 */

export type ManagedSource = 'env' | 'file';

/** Ids chosen by the operator are stricter than stored ids: they are the only secret of a manifest URL. */
export const MANAGED_PROFILE_ID = /^[A-Za-z0-9_-]{16,64}$/;

export interface ManagedProfile {
  /** Unset only for the env profile without `PROFILE_ID`: the oldest profile is managed then. */
  id?: string;
  name?: string;
  /** Raw settings (input of `settingsSchema`), validated when the config is read. */
  settings: Record<string, unknown>;
}

export interface ManagedOverride {
  imdbId: string;
  appleId: string;
  kind: 'movie' | 'show';
}

export interface ManagedConfig {
  source: ManagedSource;
  profiles: ManagedProfile[];
  appleOverrides: ManagedOverride[];
  /** Things worth a warning line at start. */
  warnings: string[];
}

/** The setting each variable describes, to name the variable when a value is wrong. */
const VARIABLE_OF: Record<string, string> = {
  preferredLanguage: 'PROFILE_LANGUAGE',
  fallbackEnabled: 'PROFILE_FALLBACK',
  fallbackLanguages: 'PROFILE_FALLBACK_LANGUAGES',
  preferredQuality: 'PROFILE_QUALITY',
  enabledProviders: 'PROFILE_PROVIDERS',
  coreOverrides: 'PROFILE_CORE',
  maxTrailers: 'PROFILE_MAX_TRAILERS',
  maxTrailersSeries: 'PROFILE_MAX_TRAILERS_SERIES',
  fillMissingSeasons: 'PROFILE_SEASON_FILL',
  latestSeasonFirst: 'PROFILE_LATEST_SEASON_FIRST',
  unknownLanguageLastResort: 'PROFILE_UNKNOWN_LAST_RESORT',
  addonUrls: 'PROFILE_ADDON_URLS',
};

const csv = (value: string) =>
  value
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);

function bool(name: string, value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === 'true' || v === '1') return true;
  if (v === 'false' || v === '0') return false;
  throw new Error(`${name} must be true or false`);
}

function whole(name: string, value: string): number {
  if (!/^\d{1,4}$/.test(value.trim())) throw new Error(`${name} must be a whole number`);
  return Number(value.trim());
}

/** `+id` and `-id` entries change the language's default list; plain ids replace it. Mixed forms are an error. */
export function resolveProviders(value: string, language: string): string[] | undefined {
  const items = csv(value);
  if (!items.length || (items.length === 1 && items[0]!.toLowerCase() === 'default')) return undefined;
  const signed = items.filter((i) => i.startsWith('+') || i.startsWith('-'));
  if (signed.length && signed.length !== items.length) {
    throw new Error(
      'PROFILE_PROVIDERS mixes a list with +/- changes: use either a full list (apple-tv,plex) or only changes (-plex,+itunes)',
    );
  }
  const known = new Set(PROVIDER_IDS);
  const unknown = items.map((i) => i.replace(/^[+-]/, '')).filter((id) => !known.has(id));
  if (unknown.length) {
    throw new Error(
      `PROFILE_PROVIDERS: unknown provider ${unknown.join(', ')} (known: ${PROVIDER_IDS.join(', ')})`,
    );
  }
  if (!signed.length) return items;
  const list = defaultProvidersFor(language);
  for (const item of items) {
    const id = item.slice(1);
    if (item.startsWith('-')) list.splice(0, list.length, ...list.filter((p) => p !== id));
    else if (!list.includes(id)) list.push(id);
  }
  return list;
}

function resolveCore(value: string): Record<string, boolean> | undefined {
  const items = csv(value);
  if (!items.length) return undefined;
  const out: Record<string, boolean> = {};
  for (const item of items) {
    const [id, role, extra] = item.split('=').map((p) => p.trim());
    if (!id || (role !== 'core' && role !== 'optional') || extra !== undefined) {
      throw new Error(`PROFILE_CORE: "${item}" must look like plex=optional or mubi=core`);
    }
    if (!PROVIDER_IDS.includes(id)) throw new Error(`PROFILE_CORE: unknown provider ${id}`);
    out[id] = role === 'core';
  }
  return out;
}

/** Validates raw settings with the schema; a wrong value is reported with the variable (or file path) it came from. */
function validate(raw: Record<string, unknown>, label: (path: string) => string): void {
  const result = settingsSchema.safeParse(raw);
  if (result.success) return;
  const issue = result.error.issues[0]!;
  const key = String(issue.path[0] ?? '');
  throw new Error(`${label(key)}: ${issue.message}`);
}

function fromEnv(env: Env): ManagedConfig | null {
  const set = (value: string) => value.trim() !== '';
  const id = env.PROFILE_ID.trim();
  const anySet = [
    env.PROFILE_ID,
    env.PROFILE_NAME,
    env.PROFILE_LANGUAGE,
    env.PROFILE_FALLBACK,
    env.PROFILE_FALLBACK_LANGUAGES,
    env.PROFILE_QUALITY,
    env.PROFILE_MAX_TRAILERS,
    env.PROFILE_MAX_TRAILERS_SERIES,
    env.PROFILE_PROVIDERS,
    env.PROFILE_CORE,
    env.PROFILE_SEASON_FILL,
    env.PROFILE_LATEST_SEASON_FIRST,
    env.PROFILE_UNKNOWN_LAST_RESORT,
    env.PROFILE_ADDON_URLS,
    env.PROFILE_OUTPUT_LINKS,
    env.PROFILE_OUTPUT_STREAM,
  ].some(set);
  if (!anySet) return null;
  if (id && !MANAGED_PROFILE_ID.test(id)) {
    throw new Error(
      'PROFILE_ID must be 16 to 64 characters of A-Z a-z 0-9 _ - (for example `openssl rand -hex 12`)',
    );
  }
  const name = env.PROFILE_NAME.trim();
  if (name.length > 60) throw new Error('PROFILE_NAME must be at most 60 characters');

  const warnings: string[] = [];
  const raw: Record<string, unknown> = {};
  const language = env.PROFILE_LANGUAGE.trim() || env.DEFAULT_LANGUAGE.trim();
  if (env.PROFILE_LANGUAGE.trim() && env.DEFAULT_LANGUAGE.trim()) {
    warnings.push(
      `Both PROFILE_LANGUAGE (${env.PROFILE_LANGUAGE.trim()}) and DEFAULT_LANGUAGE (${env.DEFAULT_LANGUAGE.trim()}) are set: PROFILE_LANGUAGE wins; remove DEFAULT_LANGUAGE`,
    );
  }
  if (language) raw.preferredLanguage = language;
  if (set(env.PROFILE_FALLBACK)) raw.fallbackEnabled = bool('PROFILE_FALLBACK', env.PROFILE_FALLBACK);
  if (set(env.PROFILE_FALLBACK_LANGUAGES)) raw.fallbackLanguages = csv(env.PROFILE_FALLBACK_LANGUAGES);
  if (set(env.PROFILE_QUALITY)) {
    const q = env.PROFILE_QUALITY.trim().toLowerCase();
    raw.preferredQuality = q === 'best-compatible' ? q : Number(q);
  }
  if (set(env.PROFILE_MAX_TRAILERS))
    raw.maxTrailers = whole('PROFILE_MAX_TRAILERS', env.PROFILE_MAX_TRAILERS);
  if (set(env.PROFILE_MAX_TRAILERS_SERIES)) {
    raw.maxTrailersSeries = whole('PROFILE_MAX_TRAILERS_SERIES', env.PROFILE_MAX_TRAILERS_SERIES);
  }
  if (set(env.PROFILE_SEASON_FILL))
    raw.fillMissingSeasons = bool('PROFILE_SEASON_FILL', env.PROFILE_SEASON_FILL);
  if (set(env.PROFILE_LATEST_SEASON_FIRST)) {
    raw.latestSeasonFirst = bool('PROFILE_LATEST_SEASON_FIRST', env.PROFILE_LATEST_SEASON_FIRST);
  }
  if (set(env.PROFILE_UNKNOWN_LAST_RESORT))
    raw.unknownLanguageLastResort = bool('PROFILE_UNKNOWN_LAST_RESORT', env.PROFILE_UNKNOWN_LAST_RESORT);
  if (set(env.PROFILE_ADDON_URLS))
    // Whitespace, or a comma before the next https:// URL, separates addon URLs; a comma inside one stays.
    raw.addonUrls = env.PROFILE_ADDON_URLS.split(/\s+|,(?=\s*https?:\/\/)/)
      .map((u) => u.replace(/,$/, '').trim())
      .filter(Boolean);
  const output: Record<string, boolean> = {};
  if (set(env.PROFILE_OUTPUT_LINKS)) output.links = bool('PROFILE_OUTPUT_LINKS', env.PROFILE_OUTPUT_LINKS);
  if (set(env.PROFILE_OUTPUT_STREAM))
    output.streamResource = bool('PROFILE_OUTPUT_STREAM', env.PROFILE_OUTPUT_STREAM);
  if (Object.keys(output).length) raw.output = output;
  const core = resolveCore(env.PROFILE_CORE);
  if (core) raw.coreOverrides = core;

  // The provider list is relative to the language, so the language has to be valid and canonical first.
  validate(raw, (key) => VARIABLE_OF[key] ?? 'PROFILE_*');
  const canonical = settingsSchema.parse(raw).preferredLanguage;
  const providers = resolveProviders(env.PROFILE_PROVIDERS, canonical);
  if (providers) raw.enabledProviders = providers;
  validate(raw, (key) => VARIABLE_OF[key] ?? 'PROFILE_*');

  return {
    source: 'env',
    profiles: [{ ...(id ? { id } : {}), ...(name ? { name } : {}), settings: raw }],
    appleOverrides: [],
    warnings,
  };
}

const overrideValue = z.union([
  z.string(),
  z.strictObject({ appleId: z.string(), kind: z.enum(['movie', 'show']).default('movie') }),
]);

const fileSchema = z.strictObject({
  profiles: z
    .array(
      z.strictObject({
        id: z.string().regex(MANAGED_PROFILE_ID, 'must be 16 to 64 characters of A-Z a-z 0-9 _ -'),
        name: z.string().trim().min(1).max(60).optional(),
        settings: z.record(z.string(), z.unknown()).default({}),
      }),
    )
    .min(1)
    .max(50),
  appleOverrides: z.record(z.string().regex(/^tt\d{5,12}$/, 'must be an IMDb id'), overrideValue).default({}),
});

function fromFile(env: Env, read: (path: string) => string): ManagedConfig {
  let json: unknown;
  try {
    json = JSON.parse(read(env.CONFIG_FILE));
  } catch (error) {
    throw new Error(`CONFIG_FILE (${env.CONFIG_FILE}) cannot be read as JSON: ${(error as Error).message}`, {
      cause: error,
    });
  }
  const parsed = fileSchema.safeParse(json);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    throw new Error(`CONFIG_FILE ${issue.path.join('.') || '(root)'}: ${issue.message}`);
  }
  const ids = parsed.data.profiles.map((p) => p.id);
  const duplicate = ids.find((id, i) => ids.indexOf(id) !== i);
  if (duplicate) throw new Error(`CONFIG_FILE: profile id ${duplicate} appears twice`);
  parsed.data.profiles.forEach((p, i) => {
    validate(p.settings, (key) => `CONFIG_FILE profiles.${i}.settings.${key}`);
    const providers = p.settings.enabledProviders;
    if (Array.isArray(providers)) {
      const unknown = providers.filter((id) => !PROVIDER_IDS.includes(String(id)));
      if (unknown.length)
        throw new Error(
          `CONFIG_FILE profiles.${i}.settings.enabledProviders: unknown provider ${unknown.join(', ')}`,
        );
    }
  });
  return {
    source: 'file',
    profiles: parsed.data.profiles,
    appleOverrides: Object.entries(parsed.data.appleOverrides).map(([imdbId, value]) => {
      const { appleId, kind } =
        typeof value === 'string' ? { appleId: value, kind: 'movie' as const } : value;
      if (!/^umc\.cmc\.[a-z0-9]+$/i.test(appleId)) {
        throw new Error(
          `CONFIG_FILE appleOverrides.${imdbId}: "${appleId}" is not an Apple id (umc.cmc....)`,
        );
      }
      return { imdbId, appleId, kind };
    }),
    warnings: [],
  };
}

/** The managed configuration of this environment, or null when everything is managed in the UI. Throws with the variable's name. */
export function readManaged(
  env: Env,
  read: (path: string) => string = (p) => readFileSync(p, 'utf8'),
): ManagedConfig | null {
  return env.CONFIG_FILE.trim() ? fromFile(env, read) : fromEnv(env);
}

/** The language new profiles start with: `PROFILE_LANGUAGE`, else the legacy `DEFAULT_LANGUAGE`, else the schema default. */
export function profileDefaults(env: Env): { preferredLanguage?: string } {
  const language = env.PROFILE_LANGUAGE.trim() || env.DEFAULT_LANGUAGE.trim();
  return language ? { preferredLanguage: language } : {};
}

/** Which profile ids the config manages, given the profiles that exist (the env profile without an id is the oldest). */
export function managedIds(config: ManagedConfig | null, existing: Profile[]): Map<string, ManagedSource> {
  const ids = new Map<string, ManagedSource>();
  if (!config) return ids;
  for (const p of config.profiles) {
    const id = p.id ?? existing[0]?.id;
    if (id) ids.set(id, config.source);
  }
  return ids;
}

export interface ManagedResult {
  source: ManagedSource | null;
  ids: Map<string, ManagedSource>;
  /** Profiles that were created or whose stored values changed: the indexer must hear about them. */
  changed: string[];
  /** Titles whose Apple id override changed: they are fetched again. */
  changedOverrides: ManagedOverride[];
  warnings: string[];
}

/** Writes the declared profiles and overrides to the database. Nothing else is touched or deleted. */
export function applyManaged(
  config: ManagedConfig | null,
  profiles: Profiles,
  overrides: Overrides,
): ManagedResult {
  const result: ManagedResult = {
    source: config?.source ?? null,
    ids: new Map(),
    changed: [],
    changedOverrides: [],
    warnings: [...(config?.warnings ?? [])],
  };
  if (!config) return result;
  for (const declared of config.profiles) {
    const existing = profiles.list();
    const id = declared.id ?? existing[0]?.id;
    const target = id ?? undefined;
    const name =
      declared.name ??
      (target ? profiles.get(target)?.name : undefined) ??
      (config.source === 'env' ? 'default' : 'profile');
    if (!target) {
      // No profile yet and no PROFILE_ID: a fresh random id, which stays stable from now on.
      const created = profiles.create(name, declared.settings);
      result.ids.set(created.id, config.source);
      result.changed.push(created.id);
      continue;
    }
    const before = profiles.get(target);
    const { changed } = profiles.upsert(target, name, declared.settings);
    // The declared values replace everything the profile had; the old ones are written down once so nothing is lost silently.
    if (changed && before)
      result.warnings.push(
        `Profile ${target} is now set by ${config.source === 'env' ? 'PROFILE_* variables' : 'CONFIG_FILE'}; the values it had before: ${JSON.stringify(before.settings)}`,
      );
    result.ids.set(target, config.source);
    if (changed) result.changed.push(target);
  }
  for (const o of config.appleOverrides) {
    const before = overrides.get(o.imdbId);
    if (before?.appleId === o.appleId && before.kind === o.kind) continue;
    overrides.set(o);
    result.changedOverrides.push(o);
  }
  return result;
}
