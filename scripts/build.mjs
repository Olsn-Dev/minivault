// Builds main, preload and renderer with esbuild into dist/.
import { build } from 'esbuild';
import { cp, mkdir } from 'node:fs/promises';

await mkdir('dist', { recursive: true });
const common = { bundle: true, sourcemap: true, logLevel: 'info', target: 'node22' };
await build({
  ...common,
  entryPoints: ['src/main/main.ts'],
  outfile: 'dist/main.mjs',
  platform: 'node',
  format: 'esm',
  external: ['electron'],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
await build({ ...common, entryPoints: ['src/main/preload.ts'], outfile: 'dist/preload.cjs', platform: 'node', format: 'cjs', external: ['electron'] });
await build({ ...common, entryPoints: ['src/renderer/index.tsx'], outfile: 'dist/renderer.js', platform: 'browser', format: 'iife', target: 'chrome130', jsx: 'automatic' });
await cp('src/renderer/index.html', 'dist/index.html');
await cp('src/renderer/styles.css', 'dist/styles.css');
await cp('assets/logo-mono.svg', 'dist/logo-mono.svg');
