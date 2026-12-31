import react from '@vitejs/plugin-react';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  root: 'web',
  plugins: [react()],
  build: { outDir: '../dist', emptyOutDir: true, target: 'es2023' },
  server: {
    port: 5273,
    proxy: {
      '/api': 'http://localhost:4710',
      '/auth': 'http://localhost:4710',
      '/media': 'http://localhost:4710',
      '/ws': { target: 'ws://localhost:4710', ws: true },
    },
  },
  test: { root: '.', include: ['tests/**/*.test.ts'] },
});
