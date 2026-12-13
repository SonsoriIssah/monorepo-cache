import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['test/e2e/**/*.test.ts'],
    testTimeout: 600_000,
    hookTimeout: 120_000,
    // The two CLI suites install packages and run builds; keep them sequential.
    fileParallelism: false,
  },
});
