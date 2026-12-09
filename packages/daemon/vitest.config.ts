import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  resolve: {
    alias: {
      '@coveworker/shared': path.resolve(__dirname, '../shared/src/index.ts'),
      '@coveworker/relay': path.resolve(__dirname, '../relay/src/index.ts'),
    },
  },
  test: {
    environment: 'node',
    testTimeout: 15000,
  },
});
