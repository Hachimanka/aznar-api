import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    environment: 'node',
    hookTimeout: 180_000,
    testTimeout: 30_000,
    fileParallelism: false,
    setupFiles: ['./tests/setup.ts'],
  },
})
