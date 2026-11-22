import { defineConfig } from 'vitest/config';

// unit: 快速、无外部依赖；contract: 内核契约（假内核 + 真实 DSH）；isolation: 隔离与红队（需要真实 DSH 与数据平面）
export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'unit',
          include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'apps/connectors/*/test/**/*.test.ts', 'tools/*/test/**/*.test.ts', 'e2e/fixtures/dsh-plugins/*/test/**/*.test.ts'],
          exclude: ['**/*.contract.test.ts', '**/*.isolation.test.ts', '**/node_modules/**', 'apps/workbench/**', 'apps/plugin-runner/test/image/**'],
        },
      },
      {
        // Web workbench (spec 006): components and browser modules in jsdom.
        extends: './apps/workbench/vite.config.ts',
        test: {
          name: 'web',
          root: './apps/workbench',
          environment: 'jsdom',
          include: ['test/**/*.test.{ts,tsx}'],
          setupFiles: ['test/setup.ts'],
        },
      },
      {
        test: {
          name: 'contract',
          include: ['packages/*/test/**/*.contract.test.ts', 'apps/*/test/**/*.contract.test.ts', 'e2e/**/*.contract.test.ts'],
          testTimeout: 120_000,
          hookTimeout: 120_000,
          fileParallelism: false,
        },
      },
      {
        test: {
          name: 'isolation',
          include: ['e2e/**/*.isolation.test.ts', 'packages/*/test/**/*.isolation.test.ts', 'apps/*/test/**/*.isolation.test.ts', 'apps/connectors/*/test/**/*.isolation.test.ts'],
          testTimeout: 180_000,
          hookTimeout: 180_000,
          fileParallelism: false,
        },
      },
    ],
  },
});
