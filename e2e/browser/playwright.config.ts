// Spec 008: browser end-to-end on the local compose stack (pnpm stack:up), Chromium only.
import { defineConfig, devices } from '@playwright/test';
import { OUTPUT_DIR, baseURL } from './paths.ts';

export default defineConfig({
  testDir: import.meta.dirname,
  testMatch: '*.spec.ts',
  globalSetup: './global-setup.ts',
  // Spec 045 AC16: clears the run's platform admins and disables its tenant; a failure fails the run.
  globalTeardown: './global-teardown.ts',
  outputDir: OUTPUT_DIR,
  workers: 1,
  retries: 0,
  // A new space's first session cold-starts a DSH instance (the smoke check also allows 60 s there).
  timeout: 180_000,
  expect: { timeout: 60_000 },
  reporter: [['list']],
  use: {
    ...devices['Desktop Chrome'],
    baseURL: baseURL(),
    locale: 'zh-CN',
    // bypassCSP stays false: the CSP must hold in the browser (AC5).
    screenshot: 'only-on-failure',
    trace: 'retain-on-failure',
  },
});
