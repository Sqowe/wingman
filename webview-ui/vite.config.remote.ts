import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * The phone page's UI — the second build of the webview (design doc §8).
 *
 * The same React app, with two differences made at build time, so that the
 * VS Code bundle carries none of the phone's code:
 *
 * - the channel to the host: every import of `src/vscodeApi.ts` becomes
 *   `src/remote/remoteApi.ts`, the phone's channel through the loader;
 * - `__WINGMAN_REMOTE__` is `true`, which hides what only VS Code can do.
 *
 * It emits **one JavaScript file and one CSS file** — `dist/remote/main.js`
 * and `main.css` — which the extension packs into one container, hashes and
 * sends to the phone (the UI bundle of `@sqowe/remote-protocol/host`, §8.1). The loader runs
 * them from `blob:` URLs, so the script is a classic one (IIFE) with nothing to
 * load after it, and the stylesheet has its fonts and images inlined.
 */
export default defineConfig({
  plugins: [react(), phoneChannel()],
  define: {
    __WINGMAN_REMOTE__: 'true',
    // A library build leaves this to its user; the phone runs React's
    // production build.
    'process.env.NODE_ENV': JSON.stringify('production'),
  },
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, '../src/shared'),
    },
  },
  publicDir: false,
  build: {
    outDir: path.resolve(__dirname, '../dist/remote'),
    emptyOutDir: true,
    // Safari 16.4 is the oldest the phone page supports.
    target: ['es2020', 'safari16'],
    cssCodeSplit: false,
    lib: {
      entry: path.resolve(__dirname, 'src/remote/main.tsx'),
      formats: ['iife'],
      name: 'wingmanPhoneUi',
      fileName: () => 'main.js',
    },
    rollupOptions: {
      output: {
        assetFileNames: (asset) => (asset.name?.endsWith('.css') ? 'main.css' : '[name][extname]'),
      },
    },
  },
});

/**
 * Swap the channel: `vscodeApi.ts` becomes `remote/remoteApi.ts`, wherever
 * it is imported from. The swap is by the file the import resolves to, not
 * by how it is spelled, so that no import can reach the VS Code channel.
 */
function phoneChannel(): Plugin {
  const vscodeApi = path.resolve(__dirname, 'src/vscodeApi.ts');
  const remoteApi = path.resolve(__dirname, 'src/remote/remoteApi.ts');
  return {
    name: 'wingman-phone-channel',
    enforce: 'pre',
    async resolveId(source, importer, options) {
      if (!/vscodeApi(\.ts)?$/.test(source)) return null;
      const resolved = await this.resolve(source, importer, { ...options, skipSelf: true });
      if (resolved && path.normalize(resolved.id) === vscodeApi) return remoteApi;
      return null;
    },
  };
}
