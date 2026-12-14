// Copies the UI that `npm run build` made (in the repository's dist/) into src-tauri/web/,
// unchanged. Only the renderer files: main.mjs, preload and the Drive agent belong to Electron.
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const here = path.resolve(import.meta.dirname, '..');
const root = path.resolve(here, '..');
const dist = path.join(root, 'dist');
const web = path.join(here, 'web');
if (!existsSync(path.join(dist, 'renderer.js'))) throw new Error('dist/renderer.js is missing: run `npm run build` in the repository first');
rmSync(web, { recursive: true, force: true });
mkdirSync(web);
for (const f of ['index.html', 'renderer.js', 'styles.css', 'logo-mono.svg', 'logo-v2.svg']) cpSync(path.join(dist, f), path.join(web, f));

// The method names of the UI-to-core seam (API_METHODS in src/shared/api.ts), for the bridge
// script that stands in for Electron's preload (src/bridge.js).
const api = readFileSync(path.join(root, 'src/shared/api.ts'), 'utf8');
const list = api.slice(api.indexOf('export const API_METHODS'));
const names = [...list.slice(list.indexOf('['), list.indexOf('];')).matchAll(/'(\w+)'/g)].map((m) => m[1]);
writeFileSync(path.join(here, 'src/api-methods.json'), JSON.stringify(names) + '\n');
console.log(`web/ ready, ${names.length} API methods`);
