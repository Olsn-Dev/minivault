// Builds main, preload and renderer with esbuild into dist/.
import { build } from 'esbuild';
import { cp, mkdir } from 'node:fs/promises';
import { scramble } from './scramble.mjs';

// Release builds: the Google OAuth client secret comes from the GitHub Actions secret
// GOOGLE_CLIENT_SECRET and is put into main.mjs scrambled (see src/main/embedded-secret.ts).
// Never print it. Without it (development), the app reads the client file instead.
const googleSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
const secretDefine = { __MV_GOOGLE_CLIENT__: JSON.stringify(googleSecret ? scramble(googleSecret) : '') };

await mkdir('dist', { recursive: true });
const common = { bundle: true, sourcemap: true, logLevel: 'info', target: 'node22' };
await build({
  ...common,
  entryPoints: ['src/main/main.ts'],
  outfile: 'dist/main.mjs',
  platform: 'node',
  format: 'esm',
  external: ['electron'],
  define: secretDefine,
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
// Git LFS starts this as a separate program for vaults that keep files in Google Drive (see src/core/drive.ts).
await build({ ...common, entryPoints: ['src/core/drive-agent.ts'], outfile: 'dist/drive-agent.mjs', platform: 'node', format: 'esm' });
await build({ ...common, entryPoints: ['src/main/preload.ts'], outfile: 'dist/preload.cjs', platform: 'node', format: 'cjs', external: ['electron'] });
// React's production build, minified: faster and lighter than the development build, which
// only adds checks and warnings for programmers. MINIVAULT_DEV_REACT=1 keeps the development build.
const devReact = process.env.MINIVAULT_DEV_REACT === '1';
await build({
  ...common,
  entryPoints: ['src/renderer/index.tsx'],
  outfile: 'dist/renderer.js',
  platform: 'browser',
  format: 'iife',
  target: 'chrome130',
  jsx: 'automatic',
  minify: !devReact,
  define: { 'process.env.NODE_ENV': JSON.stringify(devReact ? 'development' : 'production') },
});
await cp('src/renderer/index.html', 'dist/index.html');
await cp('src/renderer/styles.css', 'dist/styles.css');
await cp('assets/logo-mono.svg', 'dist/logo-mono.svg');
await cp('assets/logo-v2.svg', 'dist/logo-v2.svg');
