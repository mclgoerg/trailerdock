import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Many files build a full app; closing one can take seconds on a busy machine.
  test: { include: ['test/**/*.test.ts'], environment: 'node', hookTimeout: 30_000 },
});
