import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: [
      'test/**/*.{test,spec}.{ts,tsx}',
      'tests/**/*.{test,spec}.{ts,tsx}',
      'src/**/*.{test,spec}.{ts,tsx}',
    ],
    environment: 'node',
    globals: false,
    exclude: ['node_modules/**', 'dist/**'],
    testTimeout: 10_000,
  },
})
