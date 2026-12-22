import { readFileSync } from 'node:fs';

/** Package version, read once from `package.json` (next to `src` in dev, next to `dist` in the image). */
export const VERSION: string = (() => {
  try {
    return (
      JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
    ).version;
  } catch {
    return '0.0.0';
  }
})();
