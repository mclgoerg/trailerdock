import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['dist', 'web/dist', 'node_modules', 'test/fixtures'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    // The acceptance script runs in Node and passes functions into the browser page.
    files: ['scripts/*.mjs'],
    languageOptions: {
      globals: Object.fromEntries(
        [
          'process',
          'console',
          'fetch',
          'document',
          'window',
          'getComputedStyle',
          'innerWidth',
          'innerHeight',
          'localStorage',
          'setTimeout',
          'AbortSignal',
          'URL',
          'URLSearchParams',
          'Buffer',
        ].map((g) => [g, 'readonly']),
      ),
    },
  },
);
