// Reads a settings folder with MiniVault 1.x's own code (src/main/settings.ts, token-store.ts,
// google-store.ts) and prints what 1.x sees, as JSON. Electron is replaced by a stand-in whose
// userData is the folder given, so nothing of an installed MiniVault is read.
//   node src-tauri/scripts/read-as-1x.ts <settings folder>
// Used by core/tests/read_by_1x.rs: everything v2 writes must read the same in 1.x.
import { registerHooks } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const dir = path.resolve(process.argv[2] ?? '');
if (!process.argv[2] || !fs.existsSync(dir)) throw new Error('give the settings folder');
process.env.MV_1X_USER_DATA = dir;
const stub = `export const app = {
  getPath: (n) => { if (n !== 'userData') throw new Error('only userData: ' + n); return process.env.MV_1X_USER_DATA; },
  getPreferredSystemLanguages: () => ['en-US'],
  getLocale: () => 'en-US',
};
export default { app };`;
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === 'electron' ? { url: `data:text/javascript,${encodeURIComponent(stub)}`, shortCircuit: true } : next(specifier, context),
});

const { loadSettings } = await import('../../src/main/settings.ts');
const { loadSession } = await import('../../src/main/token-store.ts');
const { loadGoogleSession } = await import('../../src/main/google-store.ts');
const settings = loadSettings();
const session = loadSession();
const google = loadGoogleSession();
console.log(JSON.stringify({ settings, session, google }));
