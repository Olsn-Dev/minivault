// Integration tests: two (or three) users against a local LFS server with locking.
// Run: npm test

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { git } from '../src/core/git.ts';
import { Vault, VaultError, cleanFolder, nextRevision, revisionTag } from '../src/core/vault.ts';
import type { MessageKey } from '../src/i18n/index.ts';
import { startLfsServer, type LfsTestServer } from './lfs-server.ts';

let server: LfsTestServer;
let root: string;
let bare: string;
let anna: Vault;
let bertil: Vault;

const TOKENS = { 'tok-anna': 'anna', 'tok-bertil': 'bertil', 'tok-cecilia': 'cecilia' };

function opts(user: 'anna' | 'bertil' | 'cecilia') {
  return {
    me: user,
    auth: { token: `tok-${user}`, urlPrefix: server.url },
    identity: { name: user, email: `${user}@example.com` },
    globalConfigPath: path.join(root, `${user}.gitconfig`),
    lfsUrl: `${server.url}vault.git/info/lfs`,
  };
}

// Non-ASCII names and spaces on purpose: real CAD file names often have them.
const P = 'Parts/rear bracket ÅÄÖ.sldprt';
const Q = 'Parts/shaft.SLDPRT';
const R = 'Drawings/rear bracket ÅÄÖ.slddrw';

const file = (v: Vault, p: string) => path.join(v.dir, p);
const read = (v: Vault, p: string) => fsp.readFile(file(v, p));
const isWritable = (v: Vault, p: string) => (fs.statSync(file(v, p)).mode & 0o200) !== 0;

/** Writes to a file even if it is read-only (simulates saving from SolidWorks). */
async function edit(v: Vault, p: string, data: Buffer) {
  await fsp.chmod(file(v, p), 0o644);
  await fsp.writeFile(file(v, p), data);
}

/** Asserts that a promise rejects with a VaultError with the given message key. */
async function rejectsWith(promise: Promise<unknown>, key: MessageKey) {
  await assert.rejects(promise, (e: unknown) => {
    assert.ok(e instanceof VaultError, `expected VaultError, got ${e}`);
    assert.equal(e.key, key);
    return true;
  });
}

async function stateOf(v: Vault, p: string) {
  const s = await v.status();
  const f = s.files.find((x) => x.path === p);
  assert.ok(f, `${p} missing from the file list`);
  return f;
}

before(async () => {
  server = await startLfsServer(TOKENS);
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'minivault-test-'));
  bare = path.join(root, 'vault.git');
  await git(['init', '--bare', '-b', 'main', bare], root, {});
  for (const u of ['anna', 'bertil', 'cecilia']) await fsp.writeFile(path.join(root, `${u}.gitconfig`), '');

  // Anna creates the vault (empty remote -> initialized).
  anna = await Vault.clone(bare, path.join(root, 'anna'), opts('anna'));
  assert.ok(fs.existsSync(file(anna, '.gitattributes')));

  // Anna adds three files and checks them in.
  const src = path.join(root, 'src');
  await fsp.mkdir(src);
  await fsp.writeFile(path.join(src, path.basename(P)), randomBytes(300_000));
  await fsp.writeFile(path.join(src, path.basename(Q)), randomBytes(100_000));
  await fsp.writeFile(path.join(src, path.basename(R)), randomBytes(50_000));
  await fsp.writeFile(path.join(src, '~$temp.sldprt'), 'temp');
  const added = [
    ...(await anna.addFiles(
      [path.join(src, path.basename(P)), path.join(src, path.basename(Q)), path.join(src, '~$temp.sldprt')],
      'Parts',
    )),
    ...(await anna.addFiles([path.join(src, path.basename(R))], 'Drawings')),
  ];
  assert.deepEqual(added.sort(), [Q, P, R].sort());
  const r = await anna.checkin(added, 'First version');
  assert.equal(r.status, 'done');

  bertil = await Vault.clone(bare, path.join(root, 'bertil'), opts('bertil'));
});

after(async () => {
  await server?.close();
  await fsp.rm(root, { recursive: true, force: true }).catch(() => undefined);
});

test('files are stored in LFS and read-only when not checked out', async () => {
  assert.ok(server.objects.size >= 3, 'LFS objects should have been uploaded');
  assert.deepEqual(await read(bertil, P), await read(anna, P));
  assert.equal(isWritable(bertil, P), false);
  assert.equal(isWritable(anna, P), false);
  const f = await stateOf(bertil, P);
  assert.equal(f.lockState, 'available');
  assert.equal(f.lockable, true);
  // Upper-case extensions must be lockable through LFS too.
  assert.equal((await stateOf(bertil, Q)).lockable, true);
  const attr = await git(['check-attr', 'lockable', 'filter', '--', Q], bertil.dir, {});
  assert.match(attr.stdout, /lockable: set/);
  assert.match(attr.stdout, /filter: lfs/);
});

test('~$ temp files are ignored', async () => {
  await fsp.writeFile(file(anna, 'Parts/~$shaft.SLDPRT'), 'temp');
  const s = await anna.status({ remote: false });
  assert.equal(s.files.some((f) => f.path.includes('~$')), false);
});

test('check-out locks the file for others and shows who has it', async () => {
  const r = await anna.checkout([P]);
  assert.deepEqual(r.locked, [P]);
  assert.equal(isWritable(anna, P), true);

  const f = await stateOf(bertil, P);
  assert.equal(f.lockState, 'locked-by-other');
  assert.equal(f.lock?.owner, 'anna');
  assert.equal((await stateOf(anna, P)).lockState, 'locked-by-me');

  const rb = await bertil.checkout([P]);
  assert.deepEqual(rb.locked, []);
  assert.equal(rb.failed[0].owner, 'anna');
  assert.equal(rb.failed[0].error.key, 'err.lockedBy');
  assert.equal(isWritable(bertil, P), false);
});

test('check-in requires a comment and uploads before releasing the lock', async () => {
  const v2 = randomBytes(310_000);
  await fsp.writeFile(file(anna, P), v2);
  await rejectsWith(anna.checkin([P], '   '), 'err.commentRequired');
  assert.equal((await stateOf(anna, P)).lockState, 'locked-by-me');

  const r = await anna.checkin([P], 'Moved hole 2 mm');
  assert.equal(r.status, 'done');
  assert.equal(server.locks.size, 0);
  assert.equal(isWritable(anna, P), false);

  const fb = await stateOf(bertil, P);
  assert.equal(fb.newerOnServer, true);
  assert.equal(fb.lockState, 'available');
  const g = await bertil.getLatest();
  assert.equal(g.ok, true);
  assert.deepEqual(await read(bertil, P), v2);
  assert.equal(isWritable(bertil, P), false);
});

test('others cannot check in a file they have not checked out', async () => {
  await edit(bertil, P, randomBytes(10));
  await rejectsWith(bertil.checkin([P], 'sneaky'), 'err.notCheckedOutByYou');
  // Undo Bertil's unauthorized change for the following tests.
  assert.equal((await bertil.getLatest()).ok, true);
  await git(['checkout', 'HEAD', '--', P], bertil.dir, {});
});

test('get latest never overwrites local changes without permission', async () => {
  // Bertil changed the file locally (without checking it out). Anna checks in a new version.
  const local = randomBytes(1234);
  await edit(bertil, Q, local);
  await anna.checkout([Q]);
  const v2 = randomBytes(100_001);
  await fsp.writeFile(file(anna, Q), v2);
  assert.equal((await anna.checkin([Q], 'New shaft')).status, 'done');

  const g = await bertil.getLatest();
  assert.ok(!g.ok && g.reason === 'local-changes' && g.conflicts.includes(Q));
  assert.deepEqual(await read(bertil, Q), local, 'the local change must be untouched');

  // The user allows overwriting: a backup is made.
  const g2 = await bertil.getLatest({ overwrite: [Q] });
  assert.ok(g2.ok && g2.backupDir);
  assert.deepEqual(await read(bertil, Q), v2);
  assert.deepEqual(await fsp.readFile(path.join(g2.backupDir!, Q)), local);
});

test('network error during upload: the lock is kept and nothing is lost', async () => {
  await anna.checkout([P]);
  const v3 = randomBytes(320_000);
  await fsp.writeFile(file(anna, P), v3);

  server.failUploads = true;
  const r = await anna.checkin([P], 'Version 3');
  server.failUploads = false;
  assert.ok(r.status === 'pending' && !r.uploaded);

  // The lock remains, the file remains locally, nothing has reached the server.
  assert.equal(server.locks.get(P)?.owner.name, 'anna');
  assert.deepEqual(await read(anna, P), v3);
  const fa = await stateOf(anna, P);
  assert.equal(fa.pendingUpload, true);
  assert.equal(fa.lockState, 'locked-by-me');
  assert.ok((await anna.readJournal())?.unlock.includes(P));
  assert.equal((await stateOf(bertil, P)).lockState, 'locked-by-other');

  // A new check-in is refused until the pending one is done.
  await rejectsWith(anna.checkin([P], 'again'), 'err.pendingUploadExists');

  // Network is back: resume.
  const r2 = await anna.resumePending();
  assert.equal(r2.status, 'done');
  assert.equal(server.locks.size, 0);
  assert.equal(await anna.readJournal(), null);
  assert.equal((await bertil.getLatest()).ok, true);
  assert.deepEqual(await read(bertil, P), v3);
});

test('upload succeeds but unlock fails: the lock is released on the next attempt', async () => {
  await anna.checkout([P]);
  await fsp.writeFile(file(anna, P), randomBytes(330_000));
  server.failUnlock = true;
  const r = await anna.checkin([P], 'Version 4');
  server.failUnlock = false;
  assert.ok(r.status === 'pending' && r.uploaded);
  assert.equal(r.error.key, 'err.uploadedButUnlockFailed');
  assert.equal(server.locks.get(P)?.owner.name, 'anna');
  assert.equal((await anna.resumePending()).status, 'done');
  assert.equal(server.locks.size, 0);
});

test('fully offline: errors are reported, nothing is shown as available, nothing breaks', async () => {
  server.offline = true;
  try {
    await rejectsWith(anna.checkout([P]), 'err.locksHttp');
    // Status must never show files as "available" when the server does not respond.
    await rejectsWith(anna.status(), 'err.locksHttp');
  } finally {
    server.offline = false;
  }
  assert.equal(server.locks.size, 0);
  assert.equal(isWritable(anna, P), false);
});

test('simultaneous check-ins of different files (rebase on upload)', async () => {
  assert.equal((await bertil.getLatest()).ok, true);
  assert.deepEqual((await anna.checkout([P])).locked, [P]);
  assert.deepEqual((await bertil.checkout([R])).locked, [R]);
  const a = randomBytes(300_100);
  const b = randomBytes(50_100);
  await fsp.writeFile(file(anna, P), a);
  await fsp.writeFile(file(bertil, R), b);
  assert.equal((await anna.checkin([P], 'Anna changes the part')).status, 'done');
  // Bertil is behind but can still check in (his commit is replayed on top).
  assert.equal((await bertil.checkin([R], 'Bertil changes the drawing')).status, 'done');
  assert.equal((await anna.getLatest()).ok, true);
  assert.deepEqual(await read(anna, R), b);
  assert.deepEqual(await read(bertil, P), a);
});

test('undo check-out asks about changes and keeps a backup', async () => {
  const before = await read(anna, P);
  await anna.checkout([P]);
  await fsp.writeFile(file(anna, P), randomBytes(5));
  const r = await anna.undoCheckout([P]);
  assert.ok(!r.ok && r.modified.includes(P));
  assert.equal(server.locks.get(P)?.owner.name, 'anna');
  const r2 = await anna.undoCheckout([P], { discardChanges: true });
  assert.ok(r2.ok && r2.backupDir);
  assert.deepEqual(await read(anna, P), before);
  assert.equal(server.locks.size, 0);
  assert.equal(isWritable(anna, P), false);
});

test('force unlock', async () => {
  await anna.checkout([P]);
  await fsp.writeFile(file(anna, P), randomBytes(7));
  const lock = await bertil.forceUnlock(P);
  assert.equal(lock.owner, 'anna');
  assert.equal(server.locks.size, 0);
  // Anna can no longer check in, but her changes stay on her computer.
  await rejectsWith(anna.checkin([P], 'too late'), 'err.notCheckedOutByYou');
  assert.equal((await fsp.stat(file(anna, P))).size, 7);
  await anna.undoCheckout([P], { discardChanges: true });
});

test('a file that exists nowhere cannot be checked out', async () => {
  const r = await anna.checkout(['Parts/does not exist.sldprt']);
  assert.deepEqual(r.locked, []);
  assert.equal(r.failed[0].error.key, 'err.notOnServer');
  assert.equal(server.locks.size, 0);
});

test('history and saving an older version', async () => {
  const h = await bertil.history(P);
  assert.ok(h.length >= 5, `expected at least 5 versions, got ${h.length}`);
  assert.equal(h[h.length - 1].message, 'First version');
  assert.equal(h.find((e) => e.message === 'Moved hole 2 mm')?.author, 'anna');
  const first = h[h.length - 1];
  const dest = path.join(root, 'export', 'bracket_v1.sldprt');
  await bertil.saveVersion(P, first.commit, dest);
  assert.equal((await fsp.stat(dest)).size, 300_000, 'must be the real content, not the LFS pointer');
  await rejectsWith(bertil.saveVersion(P, first.commit, dest), 'err.fileExists');
});

test('release revisions A, B as Git tags', async () => {
  assert.equal(nextRevision([]), 'A');
  assert.equal(nextRevision(['A', 'B', 'H']), 'J');
  assert.equal(nextRevision(['Y']), 'AA');
  const r1 = await anna.release([P, R], 'To manufacturing');
  assert.deepEqual(r1.map((x) => x.revision), ['A', 'A']);
  await rejectsWith(anna.release([P], 'again'), 'err.alreadyReleased');

  await anna.checkout([P]);
  await fsp.writeFile(file(anna, P), randomBytes(300_200));
  await anna.checkin([P], 'Reinforcement');
  const r2 = await anna.release([P], 'Rev B');
  assert.equal(r2[0].revision, 'B');

  assert.equal((await bertil.getLatest()).ok, true);
  assert.equal((await stateOf(bertil, P)).revision, 'B');
  assert.equal((await stateOf(bertil, R)).revision, 'A');
  const h = await bertil.history(P);
  assert.deepEqual(h[0].revisions, ['B']);
  assert.ok(h.some((e) => e.revisions.includes('A')));
  const tags = await git(['ls-remote', '--tags', bare], root, {});
  assert.ok(tags.stdout.includes(revisionTag(P, 'B')));
});

test('download only selected folders', async () => {
  const cecilia = await Vault.clone(bare, path.join(root, 'cecilia'), opts('cecilia'), ['Drawings']);
  assert.equal(fs.existsSync(file(cecilia, R)), true);
  assert.equal(fs.existsSync(file(cecilia, P)), false);
  const s = await cecilia.status();
  assert.equal(s.files.find((f) => f.path === P)?.inWorkspace, false);
  assert.equal(s.files.find((f) => f.path === R)?.inWorkspace, true);
  assert.deepEqual(s.folders, ['Drawings']);
  assert.deepEqual((await cecilia.allFolders()).sort(), ['Drawings', 'Parts']);
  await cecilia.setFolders(['Drawings', 'Parts']);
  assert.equal(fs.existsSync(file(cecilia, P)), true);
  assert.equal(isWritable(cecilia, P), false);
  await cecilia.setFolders(null);
  assert.equal((await cecilia.status()).folders, null);
});

test('folder names are cleaned and checked', () => {
  assert.equal(cleanFolder(' Parts / Bolts '), 'Parts/Bolts');
  assert.equal(cleanFolder('Parts\\Bolts\\'), 'Parts/Bolts');
  assert.equal(cleanFolder(''), '');
  for (const bad of ['..', 'a/../b', 'a:b', 'what?', 'name.', '.git', 'x/.git/y']) assert.equal(cleanFolder(bad), null, bad);
});

test('new folders are shared right away, also while empty', async () => {
  const r = await anna.createFolder('Assemblies/Suspension');
  assert.equal(r.status, 'done');
  await rejectsWith(anna.createFolder('Assemblies/Suspension'), 'err.folderExists');
  await rejectsWith(anna.createFolder('a/../b'), 'err.badFolderName');
  await bertil.getLatest();
  assert.ok(fs.existsSync(file(bertil, 'Assemblies/Suspension/.keep')));
  assert.ok((await bertil.status()).files.some((f) => f.path === 'Assemblies/Suspension/.keep'));
});

test('moving files: needs a check-out, uploads at once and releases the lock', async () => {
  const src = 'Parts/mover.sldprt';
  const dst = 'Assemblies/Suspension/mover.sldprt';
  await fsp.writeFile(file(anna, src), randomBytes(5000));
  assert.equal((await anna.checkin([src], 'Add mover')).status, 'done');
  const content = await read(anna, src);

  await rejectsWith(anna.moveFiles([src], 'Assemblies/Suspension'), 'err.notCheckedOutByYou');
  await bertil.getLatest();
  await bertil.checkout([src]);
  await rejectsWith(anna.moveFiles([src], 'Assemblies/Suspension'), 'err.lockedByOther');
  await bertil.undoCheckout([src]);

  await anna.checkout([src]);
  await edit(anna, src, randomBytes(10));
  await rejectsWith(anna.moveFiles([src], 'Assemblies/Suspension'), 'err.uncommittedChanges');
  await anna.undoCheckout([src], { discardChanges: true });
  await anna.checkout([src]);

  const r = await anna.moveFiles([src], 'Assemblies/Suspension');
  assert.equal(r.status, 'done');
  assert.equal(fs.existsSync(file(anna, src)), false);
  assert.deepEqual(await read(anna, dst), content);
  assert.equal(isWritable(anna, dst), false, 'not checked out after the move');
  assert.equal((await anna.readJournal()), null);
  const s = await anna.status();
  assert.equal(s.files.find((f) => f.path === dst)?.lockState, 'available');
  assert.equal(s.files.some((f) => f.path === src), false);
  assert.equal((await anna.locks()).some((l) => l.path === src), false, 'the old lock is released');

  await bertil.getLatest();
  assert.deepEqual(await read(bertil, dst), content);
  assert.equal((await bertil.history(dst)).length >= 2, true, 'history follows the move');

  // New files that are not checked in yet are just moved on disk.
  await fsp.writeFile(file(anna, 'loose.txt'), 'hi');
  assert.equal((await anna.moveFiles(['loose.txt'], 'Assemblies')).status, 'done');
  assert.ok(fs.existsSync(file(anna, 'Assemblies/loose.txt')));
  await rejectsWith(anna.moveFiles([dst], 'Assemblies/Suspension/../x'), 'err.badFolderName');
});

test('deleting files keeps a backup and the history', async () => {
  const p = 'Assemblies/Suspension/mover.sldprt';
  await rejectsWith(anna.deleteFiles([p], 'Gone'), 'err.notCheckedOutByYou');
  await anna.checkout([p]);
  await rejectsWith(anna.deleteFiles([p], ' '), 'err.commentRequired');
  const content = await read(anna, p);
  const r = await anna.deleteFiles([p, 'Assemblies/loose.txt'], 'Not needed');
  assert.equal(r.status, 'done');
  assert.ok(r.backupDir);
  assert.deepEqual(await fsp.readFile(path.join(r.backupDir!, p)), content);
  assert.equal(fs.existsSync(file(anna, p)), false);
  assert.equal((await anna.locks()).some((l) => l.path === p), false);
  await bertil.getLatest();
  assert.equal(fs.existsSync(file(bertil, p)), false);
  // The folder stays because of its .keep file; deleting that removes the folder.
  assert.ok(fs.existsSync(file(bertil, 'Assemblies/Suspension/.keep')));
  assert.equal((await anna.deleteFiles(['Assemblies/Suspension/.keep'], 'Delete folder')).status, 'done');
  await bertil.getLatest();
  assert.equal(fs.existsSync(file(bertil, 'Assemblies/Suspension')), false);
});

test('two users add a new file with the same name: the second is stopped without data loss', async () => {
  const name = 'Parts/new.sldprt';
  const a = randomBytes(1000);
  const b = randomBytes(2000);
  await fsp.writeFile(file(anna, name), a);
  await fsp.writeFile(file(bertil, name), b);
  assert.equal((await anna.checkin([name], 'Anna new')).status, 'done');
  const r = await bertil.checkin([name], 'Bertil new');
  assert.equal(r.status, 'pending');
  assert.deepEqual(await read(bertil, name), b, "Bertil's file must still exist");
});
