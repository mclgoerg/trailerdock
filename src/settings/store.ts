import { randomBytes } from 'node:crypto';
import type { Db } from '../db/index.js';
import { settingsSchema, type Settings } from './schema.js';

export interface Profile {
  id: string;
  name: string;
  settings: Settings;
  createdAt: number;
}

/**
 * What is written to the database. A setting added by a newer version is left out while it has its default, so the previous
 * image (a strict schema that rejects unknown keys) still loads the profile after a rollback; read back, the schema default applies.
 */
export function stored(settings: Settings): string {
  const { unknownLanguageLastResort, ...rest } = settings;
  return JSON.stringify(unknownLanguageLastResort ? settings : rest);
}

export const PROFILE_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Random URL-safe profile id. The manifest URL carries it and never changes when settings change. */
function newProfileId(): string {
  return randomBytes(12).toString('base64url');
}

export function createProfiles(db: Db, options: { cacheMs?: number } = {}) {
  // The serving thread keeps parsed profiles in memory (its own writes invalidate them); the indexer thread reads fresh.
  const cache = new Map<string, { at: number; profile: Profile | undefined }>();
  const forget = () => cache.clear();
  type Row = { id: string; name: string; settings: string; created_at: number };
  const toProfile = (row: Row): Profile => ({
    id: row.id,
    name: row.name,
    // Re-parsing applies defaults for settings added after the profile was stored.
    settings: settingsSchema.parse(JSON.parse(row.settings)),
    createdAt: row.created_at,
  });
  return {
    get(id: string): Profile | undefined {
      const hit = options.cacheMs ? cache.get(id) : undefined;
      if (hit && Date.now() - hit.at < options.cacheMs!) return hit.profile;
      const row = db.prepare('SELECT * FROM profiles WHERE id = ?').get(id) as Row | undefined;
      const profile = row && toProfile(row);
      if (options.cacheMs) {
        if (cache.size > 200) cache.clear();
        cache.set(id, { at: Date.now(), profile });
      }
      return profile;
    },
    list(): Profile[] {
      return (db.prepare('SELECT * FROM profiles ORDER BY created_at').all() as Row[]).map(toProfile);
    },
    create(name: string, settings: unknown = {}): Profile {
      const parsed = settingsSchema.parse(settings);
      const profile: Profile = {
        id: newProfileId(),
        name: name.trim().slice(0, 60) || 'profile',
        settings: parsed,
        createdAt: Date.now(),
      };
      forget();
      db.prepare('INSERT INTO profiles (id, name, settings, created_at) VALUES (?, ?, ?, ?)').run(
        profile.id,
        profile.name,
        stored(profile.settings),
        profile.createdAt,
      );
      return profile;
    },
    /** Validates and stores new settings; throws a zod error when invalid. */
    update(id: string, settings: unknown): Profile | undefined {
      const parsed = settingsSchema.parse(settings);
      forget();
      const result = db.prepare('UPDATE profiles SET settings = ? WHERE id = ?').run(stored(parsed), id);
      return Number(result.changes) ? this.get(id) : undefined;
    },
    rename(id: string, name: string): void {
      forget();
      db.prepare('UPDATE profiles SET name = ? WHERE id = ?').run(name.trim().slice(0, 60) || 'profile', id);
    },
    delete(id: string): void {
      forget();
      db.prepare('DELETE FROM profiles WHERE id = ?').run(id);
    },
    /**
     * Creates the profile with this id or replaces its name and settings (the env/file-managed profiles). `changed` is
     * false when the stored values already equal them, so a restart with the same config leaves everything alone.
     */
    upsert(
      id: string,
      name: string,
      settings: unknown,
    ): { profile: Profile; created: boolean; changed: boolean } {
      const parsed = settingsSchema.parse(settings);
      const cleanName = name.trim().slice(0, 60) || 'profile';
      const row = db.prepare('SELECT * FROM profiles WHERE id = ?').get(id) as Row | undefined;
      forget();
      if (!row) {
        const profile: Profile = { id, name: cleanName, settings: parsed, createdAt: Date.now() };
        db.prepare('INSERT INTO profiles (id, name, settings, created_at) VALUES (?, ?, ?, ?)').run(
          id,
          cleanName,
          stored(parsed),
          profile.createdAt,
        );
        return { profile, created: true, changed: true };
      }
      const before = toProfile(row);
      // Compared in schema order: a stored value and a freshly parsed one can list the same keys differently.
      const canonical = (value: Settings) => JSON.stringify(settingsSchema.parse(value));
      const changed = before.name !== cleanName || canonical(before.settings) !== canonical(parsed);
      if (changed)
        db.prepare('UPDATE profiles SET name = ?, settings = ? WHERE id = ?').run(
          cleanName,
          stored(parsed),
          id,
        );
      return { profile: { ...before, name: cleanName, settings: parsed }, created: false, changed };
    },
    /** The first profile; created on first start with the given settings (e.g. the installation's language). */
    ensureDefault(settings: unknown = {}): Profile {
      return this.list()[0] ?? this.create('default', settings);
    },
  };
}

export type Profiles = ReturnType<typeof createProfiles>;
