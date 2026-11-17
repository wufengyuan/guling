// Image tests: only run by `pnpm plugin-runner:image:check` (apps/plugin-runner/image/check.ts), never by `pnpm test`.
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    name: 'plugin-runner-image',
    root: import.meta.dirname,
    include: ['*.test.ts'],
    testTimeout: 300_000,
    hookTimeout: 300_000,
    fileParallelism: false,
    sequence: { concurrent: false },
  },
});
