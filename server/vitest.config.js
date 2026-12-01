import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    environment: 'node',
    globalSetup: './test/global-setup.js',
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 60000,
    include: ['src/**/*.test.js', 'test/**/*.test.js'],
  },
});
