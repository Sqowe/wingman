import { defineConfig } from 'vite';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * The service worker's build: `sw.js`, next to the loader in
 * `dist/remote-loader/`. It runs after `vite.config.loader.ts`, which empties
 * and fills the directory — so this build adds its file and touches nothing
 * else.
 */
export default defineConfig({
  publicDir: false,
  build: {
    outDir: path.resolve(__dirname, '../dist/remote-loader'),
    emptyOutDir: false,
    target: ['es2020', 'safari16'],
    lib: {
      entry: path.resolve(__dirname, 'sw/sw.ts'),
      formats: ['iife'],
      name: 'wingmanServiceWorker',
      fileName: () => 'sw.js',
    },
  },
});
