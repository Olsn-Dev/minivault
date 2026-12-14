// Starts 1.x (Electron) and v2 (Tauri) side by side against the same fake servers, both signed
// in as bertil in the same vault, so the two UIs can be compared screen by screen (phase 6).
//
//   npm run build                     (in the repository: 1.x and the UI)
//   cd src-tauri && npm run web && cargo build
//   node src-tauri/scripts/side-by-side.ts        (from the repository root)
//
// Everything lives in a new temporary folder: the fake GitHub, LFS and Google, the vault, and
// each app's own settings folder (MINIVAULT_USER_DATA). The installed MiniVault, its settings
// and real vaults are never used. Set MINIVAULT_V2_BIN to the v2 binary when it is not in
// $CARGO_TARGET_DIR/debug, and MINIVAULT_SIDE_THEME to light, dark or system. Stops both apps and the servers on Ctrl+C or when stdin closes.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { git } from '../../src/core/git.ts';
import { Vault } from '../../src/core/vault.ts';
import { startFakeGitHub, tokenFor } from '../../test/fake-github.ts';
import { startLfsServer } from '../../test/lfs-server.ts';
import { startFakeDrive } from '../../test/fake-drive.ts';
import { PNG, swFile } from '../../test/sw-fixture.ts';

const repoRoot = path.join(import.meta.dirname, '..', '..');
const require = createRequire(import.meta.url);
const electron = require('electron') as unknown as string;
const v2Bin = process.env.MINIVAULT_V2_BIN ?? path.join(process.env.CARGO_TARGET_DIR ?? path.join(repoRoot, 'src-tauri', 'target'), 'debug', 'minivault');
if (!fs.existsSync(v2Bin)) throw new Error(`v2 binary not found: ${v2Bin} (cargo build, or set MINIVAULT_V2_BIN)`);

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'minivault-side-'));
const reposDir = path.join(root, 'github');
const bare = path.join(reposDir, 'team', 'demo.git');
fs.mkdirSync(path.dirname(bare), { recursive: true });
await git(['init', '--bare', '-b', 'main', bare], root, {});

const users = [
  { id: 1, login: 'anna', name: 'Anna Andersson' },
  { id: 2, login: 'bertil', name: 'Bertil Berg' },
];
const gh = await startFakeGitHub({ reposDir, users, orgs: ['team'], interval: 1 });
const lfs = await startLfsServer(Object.fromEntries(users.map((u) => [tokenFor(u.login), u.login])));
const drive = await startFakeDrive({ users: users.map((u) => ({ login: u.login, email: `${u.login}@example.com`, name: u.name })), interval: 1 });
const lfsUrl = `${lfs.url}team/demo.git/info/lfs`;

const opts = (user: string) => ({
  me: user,
  auth: { token: tokenFor(user), urlPrefix: lfs.url },
  identity: { name: user, email: `${user}@example.com` },
  globalConfigPath: path.join(root, `${user}.gitconfig`),
  lfsUrl,
});
for (const u of users) fs.writeFileSync(path.join(root, `${u.login}.gitconfig`), '');

// anna fills the vault: parts with previews, an assembly, a drawing, documents; releases some,
// checks in a newer version of one and keeps one checked out (locked by her).
const bytes = (n: number, seed: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + seed) % 251));
const anna = await Vault.clone(bare, path.join(root, 'anna'), opts('anna'));
const src = path.join(root, 'src');
fs.mkdirSync(src);
const files: [string, string, Buffer][] = [
  ['bracket.sldprt', 'Parts', swFile('bracket.sldprt', 'PART', [], PNG, { custom: { Description: 'Rear bracket', Material: 'Steel' } })],
  ['shaft.sldprt', 'Parts', swFile('shaft.sldprt', 'PART', [], PNG, { custom: { Description: 'Drive shaft', Material: 'Aluminium' } })],
  ['cover ÅÄÖ.sldprt', 'Parts', swFile('cover ÅÄÖ.sldprt', 'PART', [], PNG)],
  ['gearbox.sldasm', 'Assemblies', swFile('gearbox.sldasm', 'ASSEMBLY', [{ file: 'bracket.sldprt', type: 'PART' }, { file: 'shaft.sldprt', type: 'PART' }], PNG)],
  ['bracket.slddrw', 'Drawings', swFile('bracket.slddrw', 'DRAWING', [{ file: 'bracket.sldprt', type: 'PART' }], PNG)],
  ['notes.txt', 'Docs', bytes(200, 3)],
  ['test report.pdf', 'Docs', bytes(4000, 5)],
  ['TQ903S Micro Torque Sensor - ULTRAFORCE MEASUREMENT AND CONTROL SYSTEM datasheet rev 4.pdf', 'Docs', bytes(4000, 6)],
];
const added: string[] = [];
for (const [name, folder, data] of files) {
  fs.writeFileSync(path.join(src, name), data);
  added.push(...(await anna.addFiles([path.join(src, name)], folder)));
}
await anna.checkin(added, 'First version');
await anna.release(['Parts/bracket.sldprt', 'Drawings/bracket.slddrw'], 'To manufacturing');
await anna.checkout(['Parts/shaft.sldprt']);
await fsp.appendFile(path.join(anna.dir, 'Parts/shaft.sldprt'), bytes(50, 9));
await anna.checkin(['Parts/shaft.sldprt'], 'Longer keyway');
await anna.checkout(['Assemblies/gearbox.sldasm']);

// Some to-dos, comments and a change order, so every list has something to show.
try {
  const day = (n: number) => {
    const d = new Date();
    d.setDate(d.getDate() + n);
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  };
  await anna.addNote('Parts/bracket.sldprt', 'Check the hole pattern against the frame', true, { assignee: 'bertil', due: day(0) });
  await anna.addNote('Parts/bracket.sldprt', 'Add a chamfer on the outer edge', true, { due: day(3) });
  await anna.addNote('Assemblies/gearbox.sldasm', 'Update the BOM after the shaft change', true, { assignee: 'bertil', due: day(-2) });
  await anna.addNote('Drawings/bracket.slddrw', 'New revision block on the drawing', true, { due: day(8) });
  await anna.addNote('Parts/shaft.sldprt', 'Order material for the longer shaft', true, { assignee: 'anna', due: day(1) });
  await anna.addNote('Docs/notes.txt', 'Write down the torque test setup', true);
  await anna.addNote('Parts/shaft.sldprt', 'The keyway is 2 mm longer now, @bertil please check the drawing', false);
  await anna.addNote('Docs/test report.pdf', 'Test passed at 120 Nm', false);
  await anna.addChange('Longer keyway on the drive shaft', 'The hub slipped at full torque.', ['Parts/shaft.sldprt', 'Assemblies/gearbox.sldasm']);
} catch (e) {
  console.error('sample notes failed:', e);
}

// bertil's folder and settings for each app; the session is the format both write.
async function prepare(name: string): Promise<{ userData: string; dir: string }> {
  const userData = path.join(root, `app-${name}`);
  const dir = path.join(root, `bertil-${name}`);
  await Vault.clone(bare, dir, opts('bertil'));
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'session.json'), JSON.stringify({ kind: 'github-app', token: tokenFor('bertil') }), { mode: 0o600 });
  const settings = { language: 'en', vaults: [{ dir, owner: 'team', repo: 'demo' }], lastVault: dir, theme: process.env.MINIVAULT_SIDE_THEME ?? 'light', tutorialSeen: true, notifications: false, presence: 'off' };
  fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify(settings, null, 2));
  return { userData, dir };
}

const env = {
  ...process.env,
  MINIVAULT_CLIENT_ID: 'fake-client-id',
  MINIVAULT_GITHUB_WEB: gh.url,
  MINIVAULT_GITHUB_API: gh.url,
  MINIVAULT_GIT_REMOTE: path.join(reposDir, '{owner}', '{repo}.git'),
  MINIVAULT_LFS_URL: `${lfs.url}{owner}/{repo}.git/info/lfs`,
  MINIVAULT_AUTH_PREFIX: lfs.url,
  MINIVAULT_GOOGLE_CLIENT_ID: 'fake-google-client',
  MINIVAULT_GOOGLE_CLIENT_SECRET: drive.clientSecret,
  MINIVAULT_GOOGLE_OAUTH: drive.url,
  MINIVAULT_GOOGLE_API: drive.url,
};

// MINIVAULT_SIDE_ONLY=v2 starts only v2 (for looking at v2's own UI).
const onlyV2 = process.env.MINIVAULT_SIDE_ONLY === 'v2';
const one = onlyV2 ? null : await prepare('electron');
const two = await prepare('tauri');
const children: ChildProcess[] = [
  ...(one ? [spawn(electron, ['.'], { cwd: repoRoot, env: { ...env, MINIVAULT_USER_DATA: one.userData }, stdio: 'inherit' })] : []),
  spawn(v2Bin, [], { cwd: path.join(repoRoot, 'src-tauri'), env: { ...env, MINIVAULT_USER_DATA: two.userData }, stdio: 'inherit' }),
];
console.log(JSON.stringify({ root, github: gh.url, electron: one ? children[0]!.pid : null, tauri: children[children.length - 1]!.pid }));

const shutdown = async () => {
  for (const c of children) c.kill();
  await Promise.all([gh.close(), lfs.close(), drive.close()]);
  process.exit(0);
};
process.stdin.on('end', shutdown);
process.stdin.resume();
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
