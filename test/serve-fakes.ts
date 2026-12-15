// Starts the fake GitHub for tests written in another language (MiniVault v2's Rust tests in
// src-tauri/core/tests), so both versions are tested against the same server.
//
//   node test/serve-fakes.ts <folder>
//
// Prints one line of JSON with the URL, then takes one JSON command per line on stdin and
// answers each with a line of JSON:
//   {"cmd":"approve","userCode":"ABCD-1001","login":"anna"}   {"cmd":"deny","userCode":"..."}
//   {"cmd":"set","slowDownOnce":true}   {"cmd":"set","rulesetsNeedPlan":true}
//   {"cmd":"hide","repo":"anna/x"}   {"cmd":"uninstall","account":"team"}   {"cmd":"reset"}
//   {"cmd":"vault-fixture","root":"..."}   a vault made by 1.x as anna (see vaultFixture below)
//   {"cmd":"vault-clone","dir":"...","user":"bertil","folders":["Drawings"],"viewOnly":false}
//   {"cmd":"vault-more","root":"..."}   anna checks in a change and a new file
//   {"cmd":"vault-status","dir":"...","user":"bertil"}   1.x's Vault.status() of a folder
//   {"cmd":"vault-call","dir":"...","user":"bertil","method":"getLatest","args":[{}]}   any Vault method;
//     answers {"ok":true,"value":...} or {"ok":true,"error":"<message key>"} for a VaultError
//     with "props":true the vault writes SolidWorks properties with fakePropertyWriter
//   {"cmd":"lfs-fail","uploads":true,"unlock":false,"refuseForce":false}   make the fake LFS server fail
//     uploads or unlocks, or refuse forced unlocks as GitHub does for the App's token (#5)
//   {"cmd":"vault-edit","file":"Docs/notes.txt","size":120,"seed":5}   anna checks in a new version
//   {"cmd":"sw-write","file":"...","type":"ASSEMBLY","refs":[...],"preview":true,"props":{...}}   a test SolidWorks file
//   {"cmd":"sw-read","file":"..."}   1.x's readSolidWorks (the preview as base64)
//   {"cmd":"structure-build","files":[...],"extras":{...}}   1.x's buildStructure
//   {"cmd":"vault-sw","files":[{"path":"Asm/top.sldasm","type":"ASSEMBLY","refs":[...]}]}   anna checks in SolidWorks files
//   {"cmd":"drive-vault","root":"..."}   anna (1.x) makes a vault "drive.git" that keeps its files in the
//     fake Google Drive, shared with bertil; later vault-call/vault-edit with "drive":true use it
//   {"cmd":"drive-approve","userCode":"...","login":"anna"}   approve a Google sign-in code
//   {"cmd":"drive-objects"}   the objects (oids) in that vault's Drive folder
//   {"cmd":"drive-forget","oid":"..."}   removes one object from that Drive folder (as if it was deleted there)
// Fake Google Drive tokens are written to <root>/<user>-google.json ("gtok-<user>").
// Users: anna (1), bertil (2); organization: team. Stops when stdin closes.
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { git } from '../src/core/git.ts';
import { Vault } from '../src/core/vault.ts';
import { readSolidWorks } from '../src/core/solidworks.ts';
import { buildStructure } from '../src/core/structure.ts';
import { PNG, swFile, type FixtureProps, type FixtureRef } from './sw-fixture.ts';
import { startFakeGitHub, tokenFor } from './fake-github.ts';
import { startLfsServer } from './lfs-server.ts';
import { startFakeDrive, googleTokenFor } from './fake-drive.ts';
import { DriveClient } from '../src/core/drive.ts';

const folder = process.argv[2];
if (!folder) throw new Error('usage: node test/serve-fakes.ts <folder>');
const gh = await startFakeGitHub({
  reposDir: path.join(folder, 'repos'),
  users: [
    { id: 1, login: 'anna', name: 'Anna Andersson' },
    { id: 2, login: 'bertil', name: 'Bertil Berg' },
  ],
  orgs: ['team'],
});
const lfs = await startLfsServer({ [tokenFor('anna')]: 'anna', [tokenFor('bertil')]: 'bertil' });
const drive = await startFakeDrive({ users: [{ login: 'anna', email: 'anna@example.com' }, { login: 'bertil', email: 'bertil@example.com' }] });
console.log(JSON.stringify({ github: gh.url, lfs: lfs.url, drive: drive.url }));

// ----- Vaults made and read by 1.x, to compare v2 with -----
let root = '';
let driveFolder = '';
const googleTokenFile = (user: string) => path.join(root, `${user}-google.json`);
const driveConfig = (user: string) => ({ folderId: driveFolder, apiBase: drive.url, tokenFile: googleTokenFile(user), chunkSize: 256 * 1024 });
/** Options for a vault in the Drive vault (drive.git), following its storage. */
const driveOpts = (user: string) => ({
  ...vaultOpts(user),
  lfsUrl: `${lfs.url}drive.git/info/lfs`,
  drive: driveConfig(user),
  storageFor: (s: { kind: string; folderId?: string }) => (s.kind === 'google-drive' && s.folderId ? { ...driveConfig(user), folderId: s.folderId } : null),
});
const vaultOpts = (user: string) => ({
  me: user,
  auth: { token: tokenFor(user), urlPrefix: lfs.url },
  identity: { name: user, email: `${user}@example.com` },
  globalConfigPath: path.join(root, `${user}.gitconfig`),
  lfsUrl: `${lfs.url}vault.git/info/lfs`,
  retryDelayMs: 20,
});
const bytes = (n: number, seed: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31 + seed) % 251));

/**
 * anna makes a vault with non-ASCII names, checks it in, releases revisions, checks in a newer
 * version of a released file, checks out another one (her lock) and leaves an untracked file.
 */
async function vaultFixture(dir: string) {
  root = dir;
  for (const u of ['anna', 'bertil']) await fsp.writeFile(path.join(root, `${u}.gitconfig`), '');
  const bare = path.join(root, 'vault.git');
  await git(['init', '--bare', '-b', 'main', bare], root, {});
  const anna = await Vault.clone(bare, path.join(root, 'anna'), vaultOpts('anna'));
  const src = path.join(root, 'src');
  await fsp.mkdir(src, { recursive: true });
  const files: [string, string, number][] = [
    ['rear bracket ÅÄÖ.sldprt', 'Parts', 3000],
    ['shaft.SLDPRT', 'Parts', 2000],
    ['rear bracket ÅÄÖ.slddrw', 'Drawings', 1500],
    ['notes.txt', 'Docs', 100],
  ];
  const added: string[] = [];
  for (const [name, folder, size] of files) {
    await fsp.writeFile(path.join(src, name), bytes(size, size));
    added.push(...(await anna.addFiles([path.join(src, name)], folder)));
  }
  await anna.checkin(added, 'First version');
  await anna.release(['Parts/rear bracket ÅÄÖ.sldprt', 'Drawings/rear bracket ÅÄÖ.slddrw'], 'To manufacturing');
  await anna.checkout(['Parts/rear bracket ÅÄÖ.sldprt']);
  await fsp.writeFile(path.join(anna.dir, 'Parts/rear bracket ÅÄÖ.sldprt'), bytes(3100, 7));
  await anna.checkin(['Parts/rear bracket ÅÄÖ.sldprt'], 'Reinforcement');
  await anna.checkout(['Parts/shaft.SLDPRT']);
  await fsp.writeFile(path.join(anna.dir, 'Parts/shaft.SLDPRT'), bytes(2100, 9));
  await fsp.writeFile(path.join(anna.dir, 'loose file.txt'), 'not checked in');
  return { bare, lfsUrl: `${lfs.url}vault.git/info/lfs`, authPrefix: lfs.url };
}

/** anna checks in a change of a released drawing and a new file; others see them as newer. */
async function vaultMore() {
  const anna = await Vault.open(path.join(root, 'anna'), vaultOpts('anna'));
  await anna.checkout(['Drawings/rear bracket ÅÄÖ.slddrw']);
  await fsp.writeFile(path.join(anna.dir, 'Drawings/rear bracket ÅÄÖ.slddrw'), bytes(1600, 3));
  const src = path.join(root, 'src', 'cover.sldprt');
  await fsp.writeFile(src, bytes(800, 1));
  const added = await anna.addFiles([src], 'Parts');
  await anna.checkin(['Drawings/rear bracket ÅÄÖ.slddrw', ...added], 'Thicker cover');
  return {};
}

/** anna (1.x) makes a vault that keeps its files in Google Drive and checks in two files. */
async function driveVault(dir: string) {
  root = dir;
  for (const u of ['anna', 'bertil']) {
    await fsp.writeFile(path.join(root, `${u}.gitconfig`), '');
    await fsp.writeFile(googleTokenFile(u), JSON.stringify({ accessToken: googleTokenFor(u), expiresAt: Date.now() + 3600_000 }));
  }
  const client = new DriveClient({ apiBase: drive.url, token: async () => googleTokenFor('anna') });
  driveFolder = (await client.createFolder('MiniVault – team/drive')).id;
  await client.share(driveFolder, 'bertil@example.com');
  drive.pickFolder('bertil', driveFolder);
  const bare = path.join(root, 'drive.git');
  await git(['init', '--bare', '-b', 'main', bare], root, {});
  const anna = await Vault.clone(bare, path.join(root, 'anna-drive'), driveOpts('anna'));
  await anna.setStorage({ kind: 'google-drive', folderId: driveFolder });
  const src = path.join(root, 'src-drive');
  await fsp.mkdir(src, { recursive: true });
  await fsp.writeFile(path.join(src, 'housing.sldprt'), bytes(600_000, 3));
  await fsp.writeFile(path.join(src, 'lid.sldprt'), bytes(9_000, 4));
  const added = await anna.addFiles([path.join(src, 'housing.sldprt'), path.join(src, 'lid.sldprt')], 'Parts');
  const r = await anna.checkin(added, 'First version');
  if (r.status !== 'done') throw new Error(`checkin: ${JSON.stringify(r)}`);
  return { bare, folderId: driveFolder, lfsUrl: `${lfs.url}drive.git/info/lfs`, authPrefix: lfs.url };
}

/**
 * A stand-in for the SolidWorks bridge (vault-call with "props": true): appends the properties
 * to the file, and fails for files with "unsaved" in the name. v2's tests use the same one.
 */
async function fakePropertyWriter(files: { file: string; properties: Record<string, string> }[]) {
  const out: { file: string; error?: string }[] = [];
  for (const f of files) {
    if (path.basename(f.file).includes('unsaved')) {
      out.push({ file: f.file, error: 'The file has unsaved changes in SolidWorks.' });
      continue;
    }
    await fsp.appendFile(f.file, `\n#props ${JSON.stringify(f.properties)}`);
    out.push({ file: f.file });
  }
  return out;
}

const rl = readline.createInterface({ input: process.stdin });
/** A test SolidWorks file from a command: `preview` true = a small PNG, a string = base64 of one. */
function swTestFile(self: string, c: { type?: FixtureRef['type']; refs?: FixtureRef[]; preview?: boolean | string; props?: FixtureProps }): Buffer {
  const preview = c.preview === true ? PNG : typeof c.preview === 'string' ? Buffer.from(c.preview, 'base64') : undefined;
  return swFile(self, c.type ?? 'PART', c.refs ?? [], preview, c.props);
}

rl.on('line', (line) => void handle(line));
async function handle(line: string) {
  if (!line.trim()) return;
  try {
    const c = JSON.parse(line);
    if (c.cmd === 'vault-fixture') return console.log(JSON.stringify({ ok: true, ...(await vaultFixture(c.root)) }));
    if (c.cmd === 'drive-vault') return console.log(JSON.stringify({ ok: true, ...(await driveVault(c.root)) }));
    if (c.cmd === 'drive-objects') return console.log(JSON.stringify({ ok: true, objects: drive.objectsIn(driveFolder).map((o) => o.name).sort(), lfs: lfs.objects.size }));
    if (c.cmd === 'drive-forget') {
      const f = [...drive.files.values()].find((x) => x.parents.includes(driveFolder) && x.name === c.oid);
      if (f) drive.files.delete(f.id);
      return console.log(JSON.stringify({ ok: true, removed: Boolean(f) }));
    }
    if (c.cmd === 'vault-more') return console.log(JSON.stringify({ ok: true, ...(await vaultMore()) }));
    if (c.cmd === 'vault-clone') {
      await Vault.clone(path.join(root, 'vault.git'), c.dir, vaultOpts(c.user), c.folders ?? undefined, c.viewOnly === true);
      return console.log(JSON.stringify({ ok: true }));
    }
    if (c.cmd === 'vault-call') {
      const v = await Vault.open(c.dir, { ...(c.drive ? driveOpts(c.user) : vaultOpts(c.user)), ...(c.props ? { writeProperties: fakePropertyWriter } : {}) });
      try {
        const value = await (v as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>)[c.method](...(c.args ?? []));
        return console.log(JSON.stringify({ ok: true, value: value === undefined ? null : JSON.parse(JSON.stringify(value)) }));
      } catch (e) {
        const key = (e as { key?: string }).key;
        if (!key) throw e;
        return console.log(JSON.stringify({ ok: true, error: key }));
      }
    }
    if (c.cmd === 'lfs-fail') {
      lfs.failUploads = c.uploads === true;
      lfs.failUnlock = c.unlock === true;
      lfs.refuseForce = c.refuseForce === true;
      return console.log(JSON.stringify({ ok: true }));
    }
    if (c.cmd === 'vault-edit') {
      const anna = await Vault.open(path.join(root, 'anna'), vaultOpts('anna'));
      const abs = path.join(anna.dir, c.file);
      if (/\.(sldprt|sldasm|slddrw|step|stp|pdf)$/i.test(c.file)) await anna.checkout([c.file]);
      else await fsp.chmod(abs, 0o644).catch(() => undefined);
      await fsp.writeFile(abs, bytes(c.size, c.seed));
      const r = await anna.checkin([c.file], `Edit ${c.file}`);
      if (r.status !== 'done') throw new Error(`check-in of ${c.file}: ${r.status}`);
      return console.log(JSON.stringify({ ok: true }));
    }
    if (c.cmd === 'sw-write') {
      await fsp.mkdir(path.dirname(c.file), { recursive: true });
      await fsp.writeFile(c.file, swTestFile(path.basename(c.file), c));
      return console.log(JSON.stringify({ ok: true }));
    }
    if (c.cmd === 'sw-read') {
      const r = readSolidWorks(await fsp.readFile(c.file), c.file);
      const value = JSON.parse(JSON.stringify({ ...r, preview: r.preview?.toString('base64') }));
      return console.log(JSON.stringify({ ok: true, value }));
    }
    if (c.cmd === 'structure-build') {
      return console.log(JSON.stringify({ ok: true, value: JSON.parse(JSON.stringify(buildStructure(c.files, c.extras ?? {}))) }));
    }
    if (c.cmd === 'vault-sw') {
      const anna = await Vault.open(path.join(root, 'anna'), vaultOpts('anna'));
      const paths: string[] = c.files.map((f: { path: string }) => f.path);
      const tracked = new Set((await git(['ls-files', '-z', '--', ...paths], anna.dir, vaultOpts('anna'))).stdout.split('\0').filter(Boolean));
      if (tracked.size) await anna.checkout([...tracked]);
      for (const f of c.files) {
        const abs = path.join(anna.dir, f.path);
        await fsp.mkdir(path.dirname(abs), { recursive: true });
        await fsp.writeFile(abs, swTestFile(path.basename(f.path), f));
      }
      const r = await anna.checkin(paths, c.message ?? 'SolidWorks files');
      if (r.status !== 'done') throw new Error(`check-in: ${r.status}`);
      return console.log(JSON.stringify({ ok: true }));
    }
    if (c.cmd === 'vault-status') {
      const v = await Vault.open(c.dir, vaultOpts(c.user));
      const status = JSON.parse(JSON.stringify(await v.status()));
      return console.log(JSON.stringify({ ok: true, status }));
    }
    if (c.cmd === 'approve') gh.approve(c.userCode, c.login);
    else if (c.cmd === 'drive-approve') drive.approve(c.userCode, c.login);
    else if (c.cmd === 'deny') gh.deny(c.userCode);
    else if (c.cmd === 'set') {
      if ('slowDownOnce' in c) gh.slowDownOnce = Boolean(c.slowDownOnce);
      if ('rulesetsNeedPlan' in c) gh.rulesetsNeedPlan = Boolean(c.rulesetsNeedPlan);
    } else if (c.cmd === 'hide') gh.hidden.add(c.repo);
    else if (c.cmd === 'uninstall') gh.uninstalled.add(c.account);
    else if (c.cmd === 'reset') {
      gh.hidden.clear();
      gh.uninstalled.clear();
    } else throw new Error(`unknown command ${c.cmd}`);
    console.log(JSON.stringify({ ok: true }));
  } catch (e) {
    console.log(JSON.stringify({ ok: false, error: String((e as Error)?.stack ?? e) }));
  }
}
rl.on('close', () => void Promise.all([gh.close(), lfs.close()]).then(() => process.exit(0)));
