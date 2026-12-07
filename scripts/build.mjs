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
// Git LFS starts this as a separate program for vaults that keep files in Google Drive (see src/core/drive.ts).
await build({ ...common, entryPoints: ['src/core/drive-agent.ts'], outfile: 'dist/drive-agent.mjs', platform: 'node', format: 'esm' });
await build({ ...common, entryPoints: ['src/main/preload.ts'], outfile: 'dist/preload.cjs', platform: 'node', format: 'cjs', external: ['electron'] });
await build({ ...common, entryPoints: ['src/renderer/index.tsx'], outfile: 'dist/renderer.js', platform: 'browser', format: 'iife', target: 'chrome130', jsx: 'automatic' });
await cp('src/renderer/index.html', 'dist/index.html');
await cp('src/renderer/styles.css', 'dist/styles.css');
await cp('assets/logo-mono.svg', 'dist/logo-mono.svg');
// Fonts are bundled (the app works offline): Anton and Space Mono, both SIL Open Font License.
const fonts = {
  'anton-400.woff2': '@fontsource/anton/files/anton-latin-400-normal.woff2',
  'space-mono-400.woff2': '@fontsource/space-mono/files/space-mono-latin-400-normal.woff2',
  'space-mono-700.woff2': '@fontsource/space-mono/files/space-mono-latin-700-normal.woff2',
};
await mkdir('dist/fonts', { recursive: true });
for (const [name, src] of Object.entries(fonts)) await cp(`node_modules/${src}`, `dist/fonts/${name}`);
