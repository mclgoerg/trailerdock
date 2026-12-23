import { z } from 'zod';
import { defaultProvidersFor } from '../providers/index.js';
import { normalizeCoreOverrides } from '../providers/tier.js';
import { formatTag, parseTag } from '../selection/language.js';

const languageTag = z
  .string()
  .trim()
  .max(35)
  .refine((tag) => parseTag(tag) !== null, 'must be a BCP-47 language tag such as de-DE')
  // Stored in canonical form: `de_DE` → `de-DE`, `DE-de` → `de-DE`, `ger` → `de`, `zh-hans` → `zh-Hans`.
  .transform((tag) => formatTag(parseTag(tag)!));

export const qualitySchema = z.union([
  z.literal(2160),
  z.literal(1080),
  z.literal(720),
  z.literal('best-compatible'),
]);

const httpsUrl = z
  .string()
  .trim()
  .max(300)
  .refine((value) => {
    try {
      const url = new URL(value);
      return url.protocol === 'https:' && !url.username && !url.password;
    } catch {
      return false;
    }
  }, 'must be an https URL');

/** Strict: an unknown key (a typo, or a setting from a newer version) is a 400, not silently dropped. */
export const settingsSchema = z
  .strictObject({
    preferredLanguage: languageTag.default('en-US'),
    fallbackLanguages: z.array(languageTag).max(5).default(['en']),
    fallbackEnabled: z.boolean().default(false),
    preferredQuality: qualitySchema.default(1080),
    /** Absent = the default set for `preferredLanguage` (see `defaultProvidersFor`). */
    enabledProviders: z
      .array(z.string().regex(/^[a-z0-9-]{1,40}$/))
      .max(24)
      .optional(),
    /**
     * Providers set as core (true: an answer waits for them) or optional (false) against the language's defaults
     * (`defaultCoreFor`); only deviations are kept, so a language change brings the new defaults.
     */
    coreOverrides: z
      .record(z.string().regex(/^[a-z0-9-]{1,40}$/), z.boolean())
      .refine((o) => Object.keys(o).length <= 24, 'at most 24 providers')
      .default({}),
    maxTrailers: z.number().int().min(1).max(10).default(5),
    /** Series: one trailer per season first, up to this many (AIOMetadata's Jellyfin layer shows up to 8). */
    maxTrailersSeries: z.number().int().min(1).max(20).default(8),
    /**
     * Series: a season without a trailer in the preferred language is filled from the original language, then the
     * fallback languages. Independent of `fallbackEnabled`, which still decides a series with no preferred trailer at all.
     */
    fillMissingSeasons: z.boolean().default(true),
    /** Series: spoiler-safe order (series-level and season 1 first, then ascending) unless this is set. */
    latestSeasonFirst: z.boolean().default(false),
    /**
     * A title that would have no trailer at all gets one trailer whose audio language no source states (named `??`), instead of
     * an empty answer. Off by default; a title can allow it on its own (`title_overrides`).
     */
    unknownLanguageLastResort: z.boolean().default(false),
    /** Generic Stremio trailer addons (manifest or base URLs). */
    addonUrls: z.array(httpsUrl).max(5).default([]),
    output: z
      .strictObject({
        /** `meta.links` for Fusion. Experimental. */
        links: z.boolean().default(false),
        /** Adds the `stream` resource to the manifest. Experimental; AIOMetadata switches endpoint when present. */
        streamResource: z.boolean().default(false),
      })
      .default({ links: false, streamResource: false }),
  })
  .transform((s) => ({
    ...s,
    enabledProviders: s.enabledProviders ?? defaultProvidersFor(s.preferredLanguage),
    coreOverrides: normalizeCoreOverrides(s.preferredLanguage, s.coreOverrides),
  }));

export type Settings = z.infer<typeof settingsSchema>;

export const DEFAULT_SETTINGS: Settings = settingsSchema.parse({});
