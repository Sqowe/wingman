import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');

const ctx = await esbuild.context({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  format: 'cjs',
  minify: !watch,
  sourcemap: watch ? 'inline' : false,
  sourcesContent: false,
  platform: 'node',
  outfile: 'dist/extension.js',
  // vscode is provided at runtime by the extension host — never bundle it.
  //
  // `bufferutil` and `utf-8-validate` are the optional native add-ons of
  // `ws`. They are not installed and must not be: they are native binaries,
  // and the VSIX is a single universal package. `ws` requires them inside a
  // try/catch and carries on without them, so leaving the requires external
  // is exactly what `ws` expects.
  external: ['vscode', 'bufferutil', 'utf-8-validate'],
  logLevel: 'info',
});

if (watch) {
  await ctx.watch();
  console.log('[esbuild] Watching for changes…');
} else {
  await ctx.rebuild();
  await ctx.dispose();
}
