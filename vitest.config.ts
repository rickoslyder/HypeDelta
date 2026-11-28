import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@': path.resolve(__dirname, 'apps/web/src'),
      '@hypedelta/core': path.resolve(__dirname, 'src/core/index.ts'),
      '@hypedelta/types': path.resolve(__dirname, 'src/types.ts'),
      '@hypedelta/storage': path.resolve(__dirname, 'src/storage.ts'),
    },
  },
  test: {
    include: ['src/__tests__/**/*.test.ts', 'apps/web/src/__tests__/**/*.test.ts'],
  },
});
