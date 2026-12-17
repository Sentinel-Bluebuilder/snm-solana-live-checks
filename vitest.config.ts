import { defineConfig } from 'vitest/config';
import react from '@vitejs/plugin-react';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: { '@': '/src/renderer/src' },
  },
  test: {
    include: ['tests/unit/**/*.test.ts', 'tests/renderer/**/*.test.tsx'],
    setupFiles: ['tests/setup-kept-answers.ts'],
    // The default is one fork per core: 15 processes (~1.3 GB) even for one test file.
    poolOptions: { forks: { minForks: 1, maxForks: 4 } },
    environmentMatchGlobs: [
      ['tests/renderer/**', 'happy-dom'],
      ['tests/unit/**', 'node'],
    ],
    coverage: {
      provider: 'v8',
      reporter: ['text', 'html'],
      include: ['src/main/services/**/*.ts', 'src/shared/**/*.ts'],
    },
  },
});
