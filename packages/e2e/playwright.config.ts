import { defineConfig } from '@playwright/test';

/**
 * Real-browser e2e (v2 §5.2): runs OUTSIDE the default vitest suite on purpose -
 * `pnpm e2e` from the repo root. Chromium only (the inert-behavior contract
 * under test is a native browser behavior; jsdom coverage lives in gate-react).
 */
export default defineConfig({
  testDir: './tests',
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  use: {
    baseURL: 'http://localhost:4174',
    headless: true,
    acceptDownloads: true,
  },
  webServer: {
    command: 'pnpm run serve',
    url: 'http://localhost:4174',
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
