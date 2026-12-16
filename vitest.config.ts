import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true, // lets tests use describe/test/expect without importing them
    include: ['src/**/*.test.ts'],
    setupFiles: ['src/test-setup.ts'],
  },
});
