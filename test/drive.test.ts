// MiniVault 2.0 prototype: file contents in Google Drive, everything else on GitHub.
// Two (three) users, a local LFS server for locks and a fake Google Drive. Run: npm test

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { git } from '../src/core/git.ts';
import { Vault, VaultError } from '../src/core/vault.ts';
import { DriveClient, DriveError, driveAgentCommand, tokenFromFile, type DriveAgentConfig, type StorageSetting } from '../src/core/drive.ts';
import { GoogleAuth, GoogleError, parseClientFile } from '../src/core/google.ts';
import { TokenKeeper } from '../src/core/token-keeper.ts';
import type { MessageKey } from '../src/i18n/index.ts';
import { startLfsServer, type LfsTestServer } from './lfs-server.ts';
import { startFakeDrive, googleTokenFor, type FakeDrive } from './fake-drive.ts';

type User = 'anna' | 'bertil' | 'cecilia';
const USERS: User[] = ['anna', 'bertil', 'cecilia'];
const TOKENS = { 'tok-anna': 'anna', 'tok-bertil': 'bertil', 'tok-cecilia': 'cecilia' };
const email = (u: User) => `${u}@example.com`;

let lfs: LfsTestServer;
let drive: FakeDrive;
let root: string;
let folderId: string;
let anna: Vault;
let bertil: Vault;

const P = 'Parts/rear bracket ÅÄÖ.sldprt';
const Q = 'Parts/shaft.SLDPRT';

const tokenFile = (u: User) => path.join(root, `${u}.google-token.json`);
const client = (u: User, chunkSize?: number) => new DriveClient({ apiBase: drive.url, token: tokenFromFile(tokenFile(u)), chunkSize });
const driveConfig = (u: User, folder = folderId): DriveAgentConfig => ({ folderId: folder, apiBase: drive.url, tokenFile: tokenFile(u), chunkSize: 256 * 1024 });

function opts(u: User, bareName: string, withDrive: DriveAgentConfig | undefined) {
  return {
    me: u,
    auth: { token: `tok-${u}`, urlPrefix: lfs.url },
    identity: { name: u, email: email(u) },
    globalConfigPath: path.join(root, `${u}.gitconfig`),
    lfsUrl: `${lfs.url}${bareName}/info/lfs`,
    ...(withDrive ? { drive: withDrive } : {}),
  };
}

const file = (v: Vault, p: string) => path.join(v.dir, p);
const read = (v: Vault, p: string) => fsp.readFile(file(v, p));
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

async function edit(v: Vault, p: string, data: Buffer) {
  await fsp.chmod(file(v, p), 0o644);
  await fsp.writeFile(file(v, p), data);
}

async function rejectsWith(promise: Promise<unknown>, key: MessageKey) {
  await assert.rejects(promise, (e: unknown) => {
    assert.ok(e instanceof VaultError, `expected VaultError, got ${e}`);
    assert.equal(e.key, key);
    return true;
  });
}

async function newBare(name: string) {
  const bare = path.join(root, name);
  await git(['init', '--bare', '-b', 'main', bare], root, {});
  return bare;
}

async function addAndCheckin(v: Vault, files: Record<string, Buffer>, message: string) {
  const src = await fsp.mkdtemp(path.join(root, 'src-'));
  const byFolder = new Map<string, string[]>();
  for (const [p, data] of Object.entries(files)) {
    const f = path.join(src, path.basename(p));
    await fsp.writeFile(f, data);
    const folder = path.dirname(p);
    byFolder.set(folder, [...(byFolder.get(folder) ?? []), f]);
  }
  const added: string[] = [];
  for (const [folder, list] of byFolder) added.push(...(await v.addFiles(list, folder)));
  const r = await v.checkin(added, message);
  assert.equal(r.status, 'done', JSON.stringify(r));
}

before(async () => {
  lfs = await startLfsServer(TOKENS);
  drive = await startFakeDrive({ users: USERS.map((u) => ({ login: u, email: email(u) })) });
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'minivault-drive-test-'));
  for (const u of USERS) {
    await fsp.writeFile(path.join(root, `${u}.gitconfig`), '');
    await fsp.writeFile(tokenFile(u), JSON.stringify({ accessToken: googleTokenFor(u), expiresAt: Date.now() + 3600_000 }));
  }

  // Anna (the admin) makes the vault's Drive folder and shares it with Bertil, who picks it
  // for MiniVault (drive.file scope, see fake-drive.ts).
  folderId = (await client('anna').createFolder('MiniVault – vault')).id;
  await client('anna').share(folderId, email('bertil'));
  drive.pickFolder('bertil', folderId);

  // Anna creates the vault, chooses Drive storage for the team and checks in two files.
  const bare = await newBare('vault.git');
  anna = await Vault.clone(bare, path.join(root, 'anna'), opts('anna', 'vault.git', driveConfig('anna')));
  await anna.setStorage({ kind: 'google-drive', folderId });
  await addAndCheckin(anna, { [P]: randomBytes(700_000), [Q]: randomBytes(90_000) }, 'First version');

  // Bertil follows the vault's choice, read from the board before he downloads any file.
  const probe = await Vault.clone(bare, path.join(root, 'probe'), { ...opts('bertil', 'vault.git', undefined) }, undefined, true);
  const storage = (await probe.board()).storage;
  assert.equal(storage.kind, 'google-drive');
  bertil = await Vault.clone(bare, path.join(root, 'bertil'), opts('bertil', 'vault.git', driveConfig('bertil', storage.folderId)));
});

after(async () => {
  await lfs?.close();
  await drive?.close();
  await fsp.rm(root, { recursive: true, force: true }).catch(() => undefined);
});

test('check-in uploads file contents to Google Drive, not to GitHub LFS', async () => {
  const objects = drive.objectsIn(folderId);
  assert.equal(objects.length, 2);
  for (const o of objects) {
    assert.equal(sha(o.data), o.name, 'each Drive file is named by its SHA-256 (the LFS oid)');
    assert.equal(o.owner, 'anna');
  }
  assert.equal(lfs.objects.size, 0, 'nothing may reach the LFS server');
  assert.equal(lfs.batchRequests, 0, 'the LFS batch API is never called');
  // The Git repository itself holds only pointers.
  const blob = await git(['cat-file', '-p', `HEAD:${P}`], anna.dir, {});
  assert.match(blob.stdout, /^version https:\/\/git-lfs\.github\.com\/spec\/v1/);
});

test('the other user gets the files from Google Drive', async () => {
  assert.deepEqual(await read(bertil, P), await read(anna, P));
  assert.deepEqual(await read(bertil, Q), await read(anna, Q));
  assert.equal(lfs.batchRequests, 0);
  assert.ok(drive.log.some((l) => l.startsWith('GET /drive/v3/files/')), 'downloaded with files.get alt=media');
});

test('the storage choice is on the board for the whole team', async () => {
  const s = (await bertil.board()).storage;
  assert.equal(s.kind, 'google-drive');
  assert.equal(s.folderId, folderId);
  assert.equal(s.setBy, 'anna');
});

test('locks still go through the GitHub LFS locks API, and each upload counts for its uploader', async () => {
  const r = await anna.checkout([P]);
  assert.deepEqual(r.locked, [P]);
  assert.equal([...lfs.locks.values()][0]?.owner.name, 'anna');
  const rb = await bertil.checkout([P]);
  assert.deepEqual(rb.locked, []);
  assert.equal(rb.failed[0].owner, 'anna');

  const v2 = randomBytes(400_000);
  await edit(anna, P, v2);
  assert.equal((await anna.checkin([P], 'Thicker')).status, 'done');
  assert.equal(lfs.locks.size, 0, 'the lock was released after the upload');

  const latest = await bertil.getLatest();
  assert.ok(latest.ok);
  assert.deepEqual(await read(bertil, P), v2);

  // Bertil changes the other file: his upload is his own Drive file and uses his own quota.
  const before = drive.usage('bertil');
  assert.deepEqual((await bertil.checkout([Q])).locked, [Q]);
  const q2 = randomBytes(120_000);
  await edit(bertil, Q, q2);
  assert.equal((await bertil.checkin([Q], 'Longer shaft')).status, 'done');
  const mine = drive.objectsIn(folderId).find((o) => o.name === sha(q2));
  assert.equal(mine?.owner, 'bertil');
  assert.equal(drive.usage('bertil') - before, q2.length);
  assert.equal((await client('bertil').quota()).usage, drive.usage('bertil'));
  assert.ok(await anna.getLatest());
  assert.deepEqual(await read(anna, Q), q2);
  assert.equal(lfs.objects.size, 0);
  assert.equal(lfs.batchRequests, 0);
});

test('a version missing in Google Drive gives a clear error', async () => {
  const lost = randomBytes(50_000);
  await anna.checkout([Q]);
  await edit(anna, Q, lost);
  assert.equal((await anna.checkin([Q], 'Lost later')).status, 'done');
  // Someone deletes the object from Drive.
  const f = drive.objectsIn(folderId).find((o) => o.name === sha(lost));
  assert.ok(f);
  drive.files.delete(f.id);

  const had = await read(bertil, Q);
  await rejectsWith(bertil.getLatest(), 'err.driveObjectMissing');
  // Bertil's copy is left as it was, not removed half-way through the update.
  assert.deepEqual(await read(bertil, Q), had);
  assert.equal((await git(['status', '--porcelain'], bertil.dir, {})).stdout.trim(), '');

  // When the object is back (re-uploaded from Anna's computer), Get latest works again.
  const back = await client('anna').upload(folderId, sha(lost), file(anna, Q), lost.length);
  assert.equal(back, true);
  const again = await bertil.getLatest();
  assert.ok(again.ok);
  assert.deepEqual(await read(bertil, Q), lost);
});

test('resumable upload in chunks survives a dropped connection', async () => {
  const data = randomBytes(256 * 1024 * 3 + 1234);
  const f = path.join(root, 'big.bin');
  await fsp.writeFile(f, data);
  drive.dropChunkAfter = 1; // the second chunk arrives, its answer is lost
  const seen: number[] = [];
  assert.equal(await client('anna', 256 * 1024).upload(folderId, sha(data), f, data.length, (so) => seen.push(so)), true);
  const stored = drive.objectsIn(folderId).find((o) => o.name === sha(data));
  assert.deepEqual(stored?.data, data);
  assert.equal(seen.at(-1), data.length);
  // The same content again is not uploaded twice.
  assert.equal(await client('bertil').upload(folderId, sha(data), f, data.length), false);
});

test('a full Google Drive is reported as a quota error', async () => {
  drive.limits.set('bertil', drive.usage('bertil') + 1000);
  const data = randomBytes(5000);
  const f = path.join(root, 'small.bin');
  await fsp.writeFile(f, data);
  await assert.rejects(client('bertil').upload(folderId, sha(data), f, data.length), (e: unknown) => e instanceof DriveError && e.code === 'quota');
  drive.limits.set('bertil', 15 * 1024 ** 3);
});

test('a check-in that does not fit in Drive keeps the lock and can be sent again', async () => {
  assert.deepEqual((await bertil.getLatest()).ok, true);
  assert.deepEqual((await bertil.checkout([P])).locked, [P]);
  const data = randomBytes(80_000);
  await edit(bertil, P, data);
  drive.limits.set('bertil', drive.usage('bertil') + 1000);
  const r = await bertil.checkin([P], 'Too big for my Drive');
  assert.equal(r.status, 'pending');
  assert.ok(r.error instanceof VaultError);
  assert.equal(r.error.key, 'err.driveFull');
  assert.equal([...lfs.locks.values()].find((l) => l.path === P)?.owner.name, 'bertil', 'still checked out');
  drive.limits.set('bertil', 15 * 1024 ** 3);
  const again = await bertil.resumePending();
  assert.equal(again.status, 'done');
  assert.equal(lfs.locks.size, 0);
});

test('with drive.file, objects are hidden until the folder is picked for MiniVault', async () => {
  await client('anna').share(folderId, email('cecilia'));
  const [one] = drive.objectsIn(folderId);
  assert.equal(await client('cecilia').find(folderId, one.name), null);
  drive.pickFolder('cecilia', folderId);
  assert.ok(await client('cecilia').find(folderId, one.name));
});

test('the transfer agent speaks the Git LFS custom transfer protocol', async () => {
  const cfg = path.join(root, 'agent-git', 'minivault-drive.json');
  await fsp.mkdir(path.dirname(cfg), { recursive: true });
  await fsp.writeFile(cfg, JSON.stringify(driveConfig('anna')));
  const data = randomBytes(10_000);
  const src = path.join(root, 'agent-src.bin');
  await fsp.writeFile(src, data);
  const oid = sha(data);
  const missing = 'f'.repeat(64);

  const agent = driveAgentCommand();
  const child = spawn(agent.path, [agent.script, '--config', cfg], { stdio: ['pipe', 'pipe', 'inherit'] });
  const out: Record<string, unknown>[] = [];
  let buf = '';
  const waitFor = (pred: (m: Record<string, unknown>) => boolean) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const check = () => {
        const m = out.find(pred);
        if (m) resolve(m);
        else setTimeout(check, 10);
      };
      check();
    });
  child.stdout.on('data', (c: Buffer) => {
    buf += c.toString();
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      out.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
  });
  const send = (m: unknown) => child.stdin.write(JSON.stringify(m) + '\n');

  send({ event: 'init', operation: 'upload', remote: 'origin', concurrent: true, concurrenttransfers: 3 });
  await waitFor((m) => Object.keys(m).length === 0);
  send({ event: 'upload', oid, size: data.length, path: src, action: null });
  const up = await waitFor((m) => m.event === 'complete' && m.oid === oid);
  assert.equal(up.error, undefined);
  assert.ok(out.some((m) => m.event === 'progress' && m.oid === oid));

  send({ event: 'download', oid, size: data.length, action: null });
  const down = await waitFor((m) => m.event === 'complete' && m.oid === oid && typeof m.path === 'string');
  assert.deepEqual(await fsp.readFile(down.path as string), data);
  assert.ok((down.path as string).startsWith(path.join(root, 'agent-git', 'lfs', 'tmp')));

  send({ event: 'download', oid: missing, size: 1, action: null });
  const err = (await waitFor((m) => m.event === 'complete' && m.oid === missing)).error as { code: number; message: string };
  assert.equal(err.code, 404);
  assert.match(err.message, /not in the vault's Google Drive folder/);

  send({ event: 'terminate' });
  const code = await new Promise((r) => child.on('exit', r));
  assert.equal(code, 0);
});

test('a vault without storage.json uses GitHub LFS; switching copies old versions to Drive', async () => {
  const bare = await newBare('old.git');
  const before = lfs.objects.size;
  const cecilia = await Vault.clone(bare, path.join(root, 'cecilia-old'), opts('cecilia', 'old.git', undefined));
  const v1 = randomBytes(60_000);
  await addAndCheckin(cecilia, { [P]: v1 }, 'On LFS');
  await cecilia.checkout([P]);
  const v2 = randomBytes(70_000);
  await edit(cecilia, P, v2);
  assert.equal((await cecilia.checkin([P], 'Still on LFS')).status, 'done');
  assert.equal((await cecilia.board()).storage.kind, 'github-lfs');
  assert.equal(lfs.objects.size - before, 2, 'exactly as before 2.0: both versions on the LFS server');
  const cfg = await git(['config', '--get-regexp', '^lfs\\.(standalonetransferagent|customtransfer)'], cecilia.dir, {}, { allowFail: true });
  assert.equal(cfg.stdout.trim(), '');

  // The admin switches: a new folder, copy every version, then tell the team.
  const target = (await client('cecilia').createFolder('MiniVault – old')).id;
  const copied = await cecilia.copyToDrive(client('cecilia'), target);
  assert.equal(copied.uploaded, 2);
  assert.equal((await cecilia.copyToDrive(client('cecilia'), target)).uploaded, 0, 'running it again uploads nothing');
  await cecilia.setStorage({ kind: 'google-drive', folderId: target });
  await cecilia.useStorage(driveConfig('cecilia', target));
  await client('cecilia').share(target, email('bertil'));
  drive.pickFolder('bertil', target);

  // Another computer that already had the vault follows the board's choice.
  const follow = (u: User) => (st: StorageSetting) => (st.folderId ? driveConfig(u, st.folderId) : null);
  const cecilia2 = await Vault.open(path.join(root, 'cecilia-old'), { ...opts('cecilia', 'old.git', undefined), storageFor: follow('cecilia') });
  assert.equal(cecilia2.storageKind, 'github-lfs');
  assert.equal(await cecilia2.followStorage(), true);
  assert.equal(cecilia2.storageKind, 'google-drive');
  assert.equal(await cecilia2.followStorage(), false, 'nothing changes the second time');

  // A new computer reads the choice before it downloads anything, and gets every version from
  // Drive; the LFS server is not asked.
  const batches = lfs.batchRequests;
  const b = await Vault.clone(bare, path.join(root, 'bertil-old'), { ...opts('bertil', 'old.git', undefined), storageFor: follow('bertil') });
  assert.equal(b.storageKind, 'google-drive');
  assert.deepEqual(await read(b, P), v2);
  const old = await git(['lfs', 'smudge'], b.dir, {}, {
    input: (await git(['cat-file', '-p', `HEAD~1:${P}`], b.dir, {})).stdout,
    allowFail: true,
  });
  assert.equal(old.exitCode, 0);
  assert.equal(lfs.batchRequests, batches);

  // Switching back removes the agent again.
  await b.useStorage(null);
  assert.equal(fs.existsSync(path.join(b.dir, '.git', 'minivault-drive.json')), false);
  const gone = await git(['config', '--get', 'lfs.standalonetransferagent'], b.dir, {}, { allowFail: true });
  assert.notEqual(gone.exitCode, 0);
});

test('Google sign-in: device flow, renewal, and a sign-in that no longer works', async () => {
  const auth = new GoogleAuth({ oauthUrl: drive.url, clientId: 'fake-google-client', clientSecret: drive.clientSecret });
  const code = await auth.requestDeviceCode();
  assert.match(code.verificationUri, /\/device$/);
  const noSleep = async () => undefined;
  let polls = 0;
  const got = await auth.pollForToken(code, undefined, async () => {
    if (++polls === 2) drive.approve(code.userCode, 'bertil');
  });
  assert.equal(got.token, googleTokenFor('bertil'));
  assert.ok(got.refreshToken);
  assert.ok((got.expiresAt ?? 0) > Date.now());

  // The token works for Drive, and the account is known (drive.file is enough for that).
  const me = await new DriveClient({ apiBase: drive.url, token: async () => got.token }).me();
  assert.equal(me.email, email('bertil'));

  // Renewal keeps the refresh token (Google does not rotate it).
  const fresh = await auth.refresh(got.refreshToken!);
  assert.equal(fresh.refreshToken, got.refreshToken);

  // Denied, wrong secret, revoked.
  const c2 = await auth.requestDeviceCode();
  drive.deny(c2.userCode);
  await assert.rejects(auth.pollForToken(c2, undefined, noSleep), (e: unknown) => e instanceof GoogleError && e.code === 'denied');
  const wrong = new GoogleAuth({ oauthUrl: drive.url, clientId: 'fake-google-client', clientSecret: 'nope' });
  await assert.rejects(wrong.refresh(got.refreshToken!), (e: unknown) => e instanceof GoogleError && e.code === 'unauthorized');
  assert.equal(new GoogleAuth({ oauthUrl: drive.url, clientId: 'x' }).configured, false);

  // A revoked sign-in signs the person out of Google through the token keeper.
  drive.revokeAll();
  const changes: unknown[] = [];
  const keeper = new TokenKeeper(auth, (t) => changes.push(t));
  keeper.set({ ...got, expiresAt: Date.now() });
  await keeper.ensureFresh();
  assert.deepEqual(changes, [null]);
  assert.equal(keeper.tokens, null);
});

test('the OAuth client file from Google Cloud is read', () => {
  const file = JSON.stringify({ installed: { client_id: 'id.apps.googleusercontent.com', client_secret: 'shh', token_uri: 'https://oauth2.googleapis.com/token' } });
  assert.deepEqual(parseClientFile(file), { clientId: 'id.apps.googleusercontent.com', clientSecret: 'shh' });
  assert.equal(parseClientFile('{"installed":{"client_id":"x"}}'), null);
  assert.equal(parseClientFile('not json'), null);
});

test('without a Google sign-in, a Drive vault says so clearly', async () => {
  const lost = randomBytes(30_000);
  await anna.checkout([Q]);
  await edit(anna, Q, lost);
  assert.equal((await anna.checkin([Q], 'For the signed-out test')).status, 'done');
  const saved = await fsp.readFile(tokenFile('bertil'));
  await fsp.rm(tokenFile('bertil'));
  try {
    await rejectsWith(bertil.getLatest(), 'err.driveNotSignedIn');
  } finally {
    await fsp.writeFile(tokenFile('bertil'), saved);
  }
  assert.ok((await bertil.getLatest()).ok);
  assert.deepEqual(await read(bertil, Q), lost);
});

test('switching back copies versions made in Drive to GitHub LFS', async () => {
  const bare = await newBare('back.git');
  const follow = (u: User) => (st: StorageSetting) => (st.folderId ? driveConfig(u, st.folderId) : null);
  const target = (await client('cecilia').createFolder('MiniVault – back')).id;
  const c = await Vault.clone(bare, path.join(root, 'cecilia-back'), { ...opts('cecilia', 'back.git', undefined), storageFor: follow('cecilia') });
  await c.setStorage({ kind: 'google-drive', folderId: target });
  assert.equal(await c.followStorage(), true);
  const onlyInDrive = randomBytes(40_000);
  await addAndCheckin(c, { [P]: onlyInDrive }, 'Made while on Drive');
  assert.equal(lfs.objects.has(sha(onlyInDrive)), false);

  const r = await c.copyToGitHub();
  assert.ok(r.objects >= 1);
  assert.deepEqual(lfs.objects.get(sha(onlyInDrive)), onlyInDrive);
  await c.setStorage({ kind: 'github-lfs' });
  assert.equal(await c.followStorage(), true);
  assert.equal(c.storageKind, 'github-lfs');

  // A new computer now gets the file from GitHub LFS, without asking Drive.
  const driveCalls = drive.log.length;
  const b = await Vault.clone(bare, path.join(root, 'bertil-back'), { ...opts('bertil', 'back.git', undefined), storageFor: follow('bertil') });
  assert.equal(b.storageKind, 'github-lfs');
  assert.deepEqual(await read(b, P), onlyInDrive);
  assert.equal(drive.log.length, driveCalls);
});

test('the client secret is scrambled in release builds and read back', async () => {
  // @ts-expect-error plain JavaScript build helper
  const { scramble } = await import('../scripts/scramble.mjs');
  const { unscramble } = await import('../src/main/embedded-secret.ts');
  const secret = 'GOCSPX-example-not-a-real-secret_123';
  const a = scramble(secret) as string;
  const b = scramble(secret) as string;
  assert.notEqual(a, b, 'a new key for every build');
  assert.equal(a.includes(secret), false);
  assert.equal(Buffer.from(a).toString('base64').includes(Buffer.from(secret).toString('base64')), false);
  assert.equal(unscramble(a), secret);
  assert.equal(unscramble(b), secret);
});
