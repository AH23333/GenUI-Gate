import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['packages/*/test/**/*.test.{ts,tsx}'],
    // Full-parallel default (one fork per core) starves the vitest main
    // thread under coverage instrumentation until worker RPC calls time out
    // (birpc 60s default is not configurable). 2 forks leave headroom for
    // the main thread's coverage merge work.
    poolOptions: {
      forks: {
        maxForks: 2,
      },
    },
    coverage: {
      provider: 'v8',
      // Only what the gate reads: the console table + machine-readable summary.
      // Default reporter set (html/lcov/clover/...) is pure main-thread waste.
      reporter: ['text', 'json-summary'],
      include: ['packages/*/src/**/*.{ts,tsx}'],
      exclude: [
        'packages/*/src/index.ts',
        'packages/*/src/types.ts',
        'packages/*/src/main.ts',
        'packages/*/src/main.tsx',
      ],
      thresholds: {
        statements: 90,
        branches: 90,
        functions: 85,
        lines: 90,
      },
    },
  },
});
