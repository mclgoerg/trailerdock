import { VERSION } from '../version.js';
import { baseLanguage } from '../selection/language.js';
import type { Settings } from '../settings/schema.js';

export interface Manifest {
  id: string;
  version: string;
  name: string;
  description: string;
  resources: ({ name: string; types: string[]; idPrefixes: string[] } | string)[];
  types: string[];
  idPrefixes: string[];
  catalogs: never[];
  behaviorHints: { configurable: boolean; configurationRequired: boolean; trailerProvider: boolean };
}

export function buildManifest(settings: Settings): Manifest {
  const resources: Manifest['resources'] = [{ name: 'meta', types: ['movie', 'series'], idPrefixes: ['tt'] }];
  // AIOMetadata calls the stream endpoint as soon as a stream resource exists and caches that choice for 24 h.
  if (settings.output.streamResource)
    resources.push({ name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt'] });
  return {
    id: 'dev.trailerdock',
    version: VERSION,
    name: `TrailerDock (${baseLanguage(settings.preferredLanguage).toUpperCase()})`,
    description: 'Direct-play trailers by audio language',
    resources,
    types: ['movie', 'series'],
    idPrefixes: ['tt'],
    catalogs: [],
    behaviorHints: { configurable: true, configurationRequired: false, trailerProvider: true },
  };
}
