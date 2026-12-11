// Integration tests: two (or three) users against a local LFS server with locking.
// Run: npm test

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { PNG, swFile } from './sw-fixture.ts';
import { git } from '../src/core/git.ts';
import { Vault, VaultError, cleanFolder, nextRevision, revisionTag } from '../src/core/vault.ts';
import { formatBytes, sizeLevel } from '../src/core/limits.ts';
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
    retryDelayMs: 20,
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

test('a lock request that is dropped once is tried again (e.g. REFUSED_STREAM)', async () => {
  // Dropped before the server locked: the second try locks.
  server.dropLocks = 1;
  server.dropAfterLocking = false;
  let r = await bertil.checkout([Q]);
  assert.deepEqual(r.locked, [Q]);
  assert.deepEqual(r.failed, []);
  assert.equal(server.dropLocks, 0);
  assert.equal(server.locks.get(Q)?.owner.name, 'bertil');
  await bertil.undoCheckout([Q]);

  // Dropped after the server locked: the next try says "already locked", and it is mine.
  server.dropLocks = 1;
  server.dropAfterLocking = true;
  r = await bertil.checkout([Q]);
  assert.deepEqual(r.locked, [Q]);
  assert.equal(server.locks.get(Q)?.owner.name, 'bertil');
  await bertil.undoCheckout([Q]);
  server.dropAfterLocking = false;
  assert.equal(server.locks.has(Q), false);

  // Still dropped after every try: reported as a failure, nothing is shown as checked out.
  server.dropLocks = 10;
  r = await bertil.checkout([Q]);
  assert.deepEqual(r.locked, []);
  assert.equal(r.failed.length, 1);
  server.dropLocks = 0;
  assert.equal(server.locks.has(Q), false);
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
  // Older versions from before the move can still be saved.
  const firstVersion = (await bertil.history(dst)).at(-1)!;
  assert.equal(firstVersion.path, src);
  const copy = path.join(root, 'export', 'mover_v1.sldprt');
  await bertil.saveVersion(dst, firstVersion.commit, copy);
  assert.deepEqual(await fsp.readFile(copy), content);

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

test('released revisions follow a file when it is moved', async () => {
  const dst = `Parts/Rear/${path.posix.basename(P)}`;
  await anna.getLatest();
  await anna.checkout([P]);
  assert.equal((await anna.moveFiles([P], 'Parts/Rear')).status, 'done');
  assert.equal(await anna.readJournal(), null);
  assert.equal((await stateOf(anna, dst)).revision, 'B');

  const cecilia = await Vault.clone(bare, path.join(root, 'cecilia-rev'), opts('cecilia'));
  assert.equal((await stateOf(cecilia, dst)).revision, 'B');
  assert.equal((await stateOf(cecilia, dst)).changedSinceRevision, false, 'a move alone is no change');
  const h = await cecilia.history(dst);
  assert.deepEqual(h.find((e) => e.revisions.includes('A'))?.path, P);
  // Only moved, same content: no new revision.
  await rejectsWith(cecilia.release([dst], 'Again'), 'err.alreadyReleased');

  await cecilia.checkout([dst]);
  await fsp.writeFile(file(cecilia, dst), randomBytes(1234));
  await cecilia.checkin([dst], 'Changed after the move');
  assert.equal((await stateOf(cecilia, dst)).changedSinceRevision, true);
  assert.equal((await cecilia.release([dst], 'Rev C'))[0].revision, 'C');

  // Export package: the released revision of each file, in its folders, never the work in progress.
  const released = await read(cecilia, dst);
  await cecilia.checkout([dst]);
  await fsp.writeFile(file(cecilia, dst), randomBytes(99));
  await cecilia.checkin([dst], 'Work towards D');
  const out = path.join(root, 'rfq');
  const rows = await cecilia.exportRevisions([dst, R], out);
  assert.deepEqual(rows.map((r) => [r.path, r.revision]), [[dst, 'C'], [R, 'A']]);
  assert.equal(rows[0].comment, 'Rev C');
  assert.equal(rows[1].comment, 'To manufacturing');
  assert.deepEqual(await fsp.readFile(path.join(out, ...dst.split('/'))), released);
  assert.equal((await fsp.stat(path.join(out, ...R.split('/')))).size > 1000, true, 'real content, not the LFS pointer');
  await rejectsWith(cecilia.exportRevisions([dst], out), 'err.folderNotEmpty');
  await rejectsWith(cecilia.exportRevisions(['Parts/new.sldprt'], path.join(root, 'rfq2')), 'err.notReleased');
});

test('structure from SolidWorks files, previews, drawings out of date and the activity list', async () => {
  const put = (p: string, data: Buffer) => fsp.mkdir(path.dirname(file(anna, p)), { recursive: true }).then(() => fsp.writeFile(file(anna, p), data));
  await put('Str/Top.sldasm', swFile('Top.sldasm', 'ASSEMBLY', [{ file: 'Sub.SLDASM', type: 'ASSEMBLY', count: 1 }, { file: 'Pin.SLDPRT', type: 'PART', count: 2 }]));
  await put('Str/Sub/Sub.sldasm', swFile('Sub.sldasm', 'ASSEMBLY', [{ file: 'Pin.SLDPRT', type: 'PART', count: 3 }, { file: 'Lost.SLDPRT', type: 'PART', count: 1 }]));
  await put('Str/Pin.sldprt', swFile('Pin.sldprt', 'PART', [], PNG));
  await put('Str/Pin.slddrw', swFile('Pin.slddrw', 'DRAWING', [{ file: 'Pin.SLDPRT', type: 'PART' }]));
  const all = ['Str/Top.sldasm', 'Str/Sub/Sub.sldasm', 'Str/Pin.sldprt', 'Str/Pin.slddrw'];
  assert.equal((await anna.checkin(all, 'Pin assembly')).status, 'done');
  await anna.release(['Str/Pin.slddrw'], 'Drawing for the workshop');

  const s = await anna.structure();
  assert.ok(s.roots.includes('Str/Top.sldasm'));
  assert.ok(!s.roots.includes('Str/Sub/Sub.sldasm'));
  assert.deepEqual(s.nodes['Str/Top.sldasm'].children.map((c) => [c.path, c.quantity]), [['Str/Sub/Sub.sldasm', 1], ['Str/Pin.sldprt', 2]]);
  assert.equal(s.nodes['Str/Sub/Sub.sldasm'].children[1].path, null, 'Lost.SLDPRT is not in the vault');
  assert.deepEqual(s.usedIn['Str/Pin.sldprt'].sort(), ['Str/Sub/Sub.sldasm', 'Str/Top.sldasm']);
  assert.deepEqual(s.drawings['Str/Pin.sldprt'], ['Str/Pin.slddrw']);
  assert.deepEqual(s.staleDrawings, {});
  assert.equal(s.nodes[P.replace('Parts/', 'Parts/Rear/')]?.state ?? 'unreadable', 'unreadable', 'random bytes are not a SolidWorks file');
  assert.deepEqual(await anna.preview('Str/Pin.sldprt'), PNG);
  assert.equal(await anna.preview('Str/Top.sldasm'), null);
  // A newer version reads the unchanged file again and must keep its picture (1.2.5 removed it).
  const cacheFile = path.join(anna.dir, '.git', 'minivault', 'solidworks.json');
  const older = (v: number) => {
    const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8')) as Record<string, { v?: number }>;
    for (const e of Object.values(c)) e.v = v;
    fs.writeFileSync(cacheFile, JSON.stringify(c));
  };
  await anna.structure(); // writes the cache
  older(1);
  assert.deepEqual(await (await Vault.open(anna.dir, opts('anna'))).preview('Str/Pin.sldprt'), PNG);
  // Pictures already lost that way come back.
  await anna.structure();
  fs.rmSync(path.join(anna.dir, '.git', 'minivault', 'previews'), { recursive: true, force: true });
  assert.deepEqual(await (await Vault.open(anna.dir, opts('anna'))).preview('Str/Pin.sldprt'), PNG);

  // Cecilia has not downloaded the folder: she still sees the files, marked as not read.
  const cecilia = await Vault.clone(bare, path.join(root, 'cecilia-str'), opts('cecilia'), ['Parts']);
  assert.equal((await cecilia.structure()).nodes['Str/Top.sldasm'].state, 'notDownloaded');
  await cecilia.setFolders(null);
  assert.equal((await cecilia.structure()).nodes['Str/Top.sldasm'].state, 'ok');

  // The part changes after the drawing was released: the drawing is out of date.
  await anna.checkout(['Str/Pin.sldprt']);
  await put('Str/Pin.sldprt', swFile('Pin.sldprt', 'PART', [], Buffer.concat([PNG, Buffer.from('v2')])));
  await anna.checkin(['Str/Pin.sldprt'], 'Longer pin');
  assert.deepEqual((await anna.structure()).staleDrawings, { 'Str/Pin.slddrw': ['Str/Pin.sldprt'] });

  const act = await cecilia.activity();
  await cecilia.getLatest();
  const act2 = await cecilia.activity();
  assert.ok(act2.length >= act.length);
  assert.equal(act2[0].kind, 'commit');
  assert.equal(act2[0].message, 'Longer pin');
  assert.deepEqual(act2[0].files, [{ path: 'Str/Pin.sldprt', change: 'changed' }]);
  const rel = act2.find((e) => e.kind === 'release' && e.files[0].path === 'Str/Pin.slddrw');
  assert.equal(rel?.revision, 'A');
  assert.equal(rel?.message, 'Drawing for the workshop');
  assert.ok(act2.some((e) => e.files.some((f) => f.change === 'moved')), 'moves are listed');
  const rear = act2.filter((e) => e.kind === 'release' && e.files[0].path.startsWith('Parts/Rear/')).map((e) => e.revision);
  assert.deepEqual(rear, ['C'], 'revisions A and B copied by the move are not new releases');
});

test('storage used in Git LFS, intermediate versions and size limits', async () => {
  const put = (p: string, data: Buffer) => fsp.mkdir(path.dirname(file(anna, p)), { recursive: true }).then(() => fsp.writeFile(file(anna, p), data));
  const before = await anna.storage();
  const a = randomBytes(30_000);
  await put('Store/Plate.sldprt', a);
  await put('Store/Copy of plate.sldprt', a); // the same content is stored once
  await anna.checkin(['Store/Plate.sldprt', 'Store/Copy of plate.sldprt'], 'Plate');
  let s = await anna.storage();
  assert.equal(s.lfsBytes - before.lfsBytes, 30_000);
  assert.equal(s.versions - before.versions, 1);

  await anna.checkout(['Store/Plate.sldprt']);
  await edit(anna, 'Store/Plate.sldprt', randomBytes(50_000));
  assert.equal((await stateOf(anna, 'Store/Plate.sldprt')).size, 50_000);

  // Intermediate version: saved on this computer only, then restored.
  const snap = await anna.saveSnapshot(['Store/Plate.sldprt'], 'Before the holes');
  assert.deepEqual(snap.files, [{ path: 'Store/Plate.sldprt', size: 50_000 }]);
  const saved = await read(anna, 'Store/Plate.sldprt');
  await edit(anna, 'Store/Plate.sldprt', randomBytes(10));
  const { backupDir } = await anna.restoreSnapshot(snap.id, 'Store/Plate.sldprt');
  assert.deepEqual(await read(anna, 'Store/Plate.sldprt'), saved);
  assert.equal(fs.statSync(path.join(backupDir, 'Store/Plate.sldprt')).size, 10);
  assert.equal((await anna.snapshots())[0].note, 'Before the holes');
  const snapBytes = (await anna.storage()).snapshotBytes;
  assert.ok(snapBytes >= 50_000 && snapBytes < 51_000, `snapshot bytes ${snapBytes}`);
  const other = await Vault.clone(bare, path.join(root, 'cecilia-store'), opts('cecilia'));
  assert.equal((await other.snapshots()).length, 0, 'not shared');
  await rejectsWith(other.restoreSnapshot(snap.id, 'Store/Plate.sldprt'), 'err.snapshotMissing');
  await rejectsWith(anna.saveSnapshot(['Store/nothing.sldprt'], ''), 'err.nothingToSnapshot');

  await anna.checkin(['Store/Plate.sldprt'], 'Holes');
  s = await anna.storage();
  assert.equal(s.lfsBytes - before.lfsBytes, 80_000);
  // Identical content in two files is counted once, under one of them.
  const store = s.files.filter((f) => f.path.startsWith('Store/'));
  assert.equal(store.reduce((n, f) => n + f.bytes, 0), 80_000);
  assert.equal(store.reduce((n, f) => n + f.versions, 0), 2);
  await rejectsWith(anna.restoreSnapshot(snap.id, 'Store/Plate.sldprt'), 'err.notCheckedOutByYou');
  await anna.deleteSnapshots(null);
  assert.equal((await anna.snapshots()).length, 0);

  // Others see the same storage after getting the latest version, and can clean their copies.
  await other.getLatest();
  assert.equal((await other.storage()).lfsBytes, s.lfsBytes);
  assert.ok((await other.cleanLocal()) >= 0);
  assert.equal((await read(other, 'Store/Plate.sldprt')).length, 50_000, 'the current version stays');

  // Size limits.
  assert.equal(sizeLevel(200 * 1024 ** 2, true), 'large');
  assert.equal(sizeLevel(3 * 1024 ** 3, true), 'plan');
  assert.equal(sizeLevel(6 * 1024 ** 3, true), 'tooLarge');
  assert.equal(sizeLevel(120 * 1024 ** 2, false), 'tooLarge');
  assert.equal(formatBytes(1536, ','), '1,50 KB');
  const big = path.join(root, 'big.zip');
  await fsp.writeFile(big, '');
  await fsp.truncate(big, 101 * 1024 ** 2);
  await rejectsWith(anna.addFiles([big], 'Store'), 'err.fileTooLargeGit');
  assert.ok(!fs.existsSync(file(anna, 'Store/big.zip')));
});

test('comments and to-dos are shared, kept off the file list, and survive concurrent writers', async () => {
  // No comments yet: the branch does not exist on the server.
  assert.deepEqual(await anna.notes(), { notes: [], offline: false });

  const a = await anna.addNote(P, '  Check the hole tolerance  ', true);
  assert.equal(a.text, 'Check the hole tolerance');
  // Two people commenting at the same moment: both comments must survive.
  const [b, c] = await Promise.all([bertil.addNote(P, 'Looks good', false), anna.addNote(Q, 'Shorten by 2 mm', true)]);
  await rejectsWith(anna.addNote(P, '   ', false), 'err.noteEmpty');

  let { notes } = await bertil.notes();
  assert.deepEqual(notes.map((n) => n.id).sort(), [a.id, b.id, c.id].sort());
  assert.equal(notes.find((n) => n.id === b.id)!.author, 'bertil');

  // Anyone can mark a to-do done; only the author can delete.
  await bertil.setNoteDone(a.id, true);
  notes = (await anna.notes()).notes;
  const done = notes.find((n) => n.id === a.id)!;
  assert.equal(done.done, true);
  assert.equal(done.doneBy, 'bertil');
  await anna.setNoteDone(a.id, false);
  assert.equal((await bertil.notes()).notes.find((n) => n.id === a.id)!.doneBy, undefined);
  await rejectsWith(anna.deleteNote(b.id), 'err.noteNotYours');
  await bertil.deleteNote(b.id);
  assert.equal((await anna.notes()).notes.length, 2);

  // The comments live on their own branch: not among the files, not in the main history.
  const s = await anna.status();
  assert.ok(!s.files.some((f) => f.path.includes('notes')));
  const log = await git(['log', '--format=%s', 'main'], bare, {});
  assert.ok(!/Comment on/.test(log.stdout));
  await anna.getLatest();
  assert.ok(!(await anna.status()).pending);
});

/** Adds a new file in `folder` and checks it in (by `v`). */
/** A second, fresh copy of the vault for Bertil (his first copy has a check-in that cannot be uploaded). */
let bertil2: Vault | undefined;
async function freshBertil(): Promise<Vault> {
  bertil2 ??= await Vault.clone(bare, path.join(root, 'bertil2'), opts('bertil'));
  return bertil2;
}

async function addAndCheckIn(v: Vault, folder: string, name: string, data: Buffer, message = 'Add') {
  const src = await fsp.mkdtemp(path.join(root, 'src-'));
  await fsp.writeFile(path.join(src, name), data);
  const [p] = await v.addFiles([path.join(src, name)], folder);
  assert.equal((await v.checkin([p], message)).status, 'done');
  return p;
}

/** Checks out, changes and checks in a file. */
async function change(v: Vault, p: string, data: Buffer, message = 'Change') {
  assert.deepEqual((await v.checkout([p])).locked, [p]);
  await edit(v, p, data);
  const r = await v.checkin([p], message);
  assert.equal(r.status, 'done');
  return r;
}

test('versions count the check-ins since the latest revision, also across moves', async () => {
  const V = await addAndCheckIn(anna, 'Ver', 'plate.sldprt', randomBytes(64), 'First');
  const label = async () => {
    const f = await stateOf(anna, V);
    return `${f.revision ?? '–'}.${f.version}`;
  };
  assert.equal(await label(), '–.1');
  await change(anna, V, randomBytes(64), 'Second');
  assert.equal(await label(), '–.2');
  assert.deepEqual((await anna.release([V], 'To the workshop')).map((r) => r.revision), ['A']);
  assert.equal(await label(), 'A.0');
  await change(anna, V, randomBytes(64), 'Third');
  assert.equal(await label(), 'A.1');
  // Bertil sees the same numbers.
  const b = await freshBertil();
  await b.getLatest();
  assert.equal((await stateOf(b, V)).version, 1);

  // A move alone is not a new version.
  assert.deepEqual((await anna.checkout([V])).locked, [V]);
  assert.equal((await anna.moveFiles([V], 'Ver2')).status, 'done');
  const moved = 'Ver2/plate.sldprt';
  const f = await stateOf(anna, moved);
  assert.equal(f.revision, 'A');
  assert.equal(f.version, 1);
  const h = await anna.history(moved);
  assert.deepEqual(h.map((e) => e.label), ['A.1', 'A.1', 'A', '–.1']);
  assert.equal(h[0].moved, true);
});

test('the version and revision are written into SolidWorks files at check-in and release, when turned on', async () => {
  const calls: { file: string; properties: Record<string, string> }[][] = [];
  let failFor = '';
  anna.opts.writeProperties = async (files) => {
    calls.push(files);
    return files.map(({ file, properties }) => {
      if (failFor && file.endsWith(failFor)) return { file, error: 'unsaved changes in SolidWorks' };
      // Stands in for SolidWorks saving the file with the new properties.
      fs.chmodSync(file, 0o644);
      fs.appendFileSync(file, `\n${JSON.stringify(properties)}`);
      return { file };
    });
  };
  try {
    const W = await addAndCheckIn(anna, 'Props', 'arm.sldprt', randomBytes(64), 'First');
    assert.deepEqual(calls.at(-1)!.map((c) => c.properties), [{ Version: '–.1', Revision: '' }]);
    assert.ok((await read(anna, W)).toString('utf8').endsWith('{"Version":"–.1","Revision":""}'));
    assert.equal((await stateOf(anna, W)).modified, false, 'the written properties were checked in');

    // Release: the letter is written and checked in first, and the revision points at that version.
    const before = (await git(['rev-parse', 'HEAD'], anna.dir, {})).stdout.trim();
    assert.deepEqual((await anna.release([W], 'Approved')).map((r) => r.revision), ['A']);
    assert.deepEqual(calls.at(-1)!.map((c) => c.properties), [{ Revision: 'A', Version: 'A' }]);
    const head = (await git(['rev-parse', 'HEAD'], anna.dir, {})).stdout.trim();
    assert.notEqual(head, before);
    assert.match((await git(['log', '-1', '--format=%s'], anna.dir, {})).stdout, /^Release A: Approved/);
    assert.equal((await git(['rev-parse', `${revisionTag(W, 'A')}^{commit}`], anna.dir, {})).stdout.trim(), head);
    const f = await stateOf(anna, W);
    assert.equal(f.lockState, 'available', 'the file was handed back after the release');
    assert.equal(f.version, 0);
    assert.equal(f.changedSinceRevision, false);

    // A file SolidWorks could not write is reported, and still checked in.
    failFor = 'arm.sldprt';
    assert.deepEqual((await anna.checkout([W])).locked, [W]);
    await edit(anna, W, randomBytes(64));
    const r = await anna.checkin([W], 'Edited with SolidWorks open');
    assert.equal(r.status, 'done');
    assert.deepEqual(r.status === 'done' && r.propertyProblems, [{ path: W, error: 'unsaved changes in SolidWorks' }]);
    assert.deepEqual(calls.at(-1)!.map((c) => c.properties), [{ Version: 'A.1', Revision: 'A' }]);

    // Someone else has the file checked out: the release is stopped before anything is written.
    failFor = '';
    const b = await freshBertil();
    assert.deepEqual((await b.checkout([W])).locked, [W]);
    const n = calls.length;
    await rejectsWith(anna.release([W], 'B'), 'err.lockedByOther');
    assert.equal(calls.length, n);
    await b.undoCheckout([W]);
  } finally {
    delete anna.opts.writeProperties;
  }
});

test('to-dos for someone, reviews before release, change orders and vault settings are shared', async () => {
  const X = await addAndCheckIn(anna, 'Review', 'hinge.sldprt', randomBytes(64));
  const bertil = await freshBertil();
  await bertil.getLatest();

  // To-dos with a person and a date; anyone can change them.
  const todo = await anna.addNote(X, 'Check the radius @bertil', true, { assignee: 'bertil', due: '2026-12-24' });
  assert.equal(todo.assignee, 'bertil');
  assert.equal(todo.due, '2026-12-24');
  await bertil.updateTodo(todo.id, { due: null, assignee: 'anna' });
  let board = await anna.board();
  const got = board.notes.find((n) => n.id === todo.id)!;
  assert.equal(got.due, undefined);
  assert.equal(got.assignee, 'anna');
  const plain = await anna.addNote(X, 'Just a comment', false, { assignee: 'bertil', due: '2026-01-01' });
  assert.equal(plain.assignee, undefined, 'only to-dos are given to someone');

  // Reviews: nobody approves their own request, and approval is for one version only.
  await anna.setBoardSettings({ requireReview: true });
  assert.equal((await bertil.board()).settings.requireReview, true);
  await rejectsWith(anna.release([X], 'Without review'), 'err.notApproved');
  const req = await anna.requestReview(X, 'Please check the radius', 'bertil');
  assert.equal(req.reviewer, 'bertil');
  await rejectsWith(anna.decideReview(req.id, true, ''), 'err.ownReview');
  await bertil.decideReview(req.id, true, 'Looks good');
  await rejectsWith(bertil.decideReview(req.id, false, 'changed my mind'), 'err.reviewClosed');
  board = await anna.board();
  assert.equal(board.reviews.find((r) => r.id === req.id)!.decidedBy, 'bertil');
  assert.deepEqual((await anna.release([X], 'Approved by Bertil')).map((r) => r.revision), ['A']);

  // A new check-in needs a new review.
  await change(anna, X, randomBytes(64));
  await rejectsWith(anna.release([X], 'Again'), 'err.notApproved');
  const again = await anna.requestReview(X, 'Second round');
  await bertil.decideReview(again.id, false, 'Hole is too small');
  await rejectsWith(anna.release([X], 'Again'), 'err.notApproved');
  // A file with changes that are not checked in cannot be sent for review.
  assert.deepEqual((await anna.checkout([X])).locked, [X]);
  await edit(anna, X, randomBytes(64));
  await rejectsWith(anna.requestReview(X, 'x'), 'err.uncommittedChanges');
  await anna.undoCheckout([X], { discardChanges: true });
  await anna.setBoardSettings({ requireReview: false });

  // Change orders get their own numbers, also when made at the same moment.
  const [e1, e2] = await Promise.all([anna.addChange('Thicker hinge', 'Bend test failed', [X, X]), bertil.addChange('New bolts', '', [])]);
  assert.deepEqual([e1.number, e2.number].sort(), [1, 2]);
  assert.deepEqual(e1.files, [X]);
  await rejectsWith(anna.addChange('   ', '', []), 'err.noteEmpty');
  await bertil.updateChange(e1.id, { status: 'done' });
  board = await anna.board();
  const done = board.changes.find((c) => c.id === e1.id)!;
  assert.equal(done.status, 'done');
  assert.equal(done.closedBy, 'bertil');
  await anna.updateChange(e1.id, { status: 'open', files: [] });
  board = await anna.board();
  assert.equal(board.changes.find((c) => c.id === e1.id)!.closedBy, undefined);

  // Nothing of this shows up among the files or in the main history.
  const log = await git(['log', '--format=%s', 'main'], bare, {});
  assert.ok(!/review|change order/i.test(log.stdout));
});

test('a view-only computer downloads no files, but shows the structure from shared summaries', async () => {
  const put = (p: string, data: Buffer) => fsp.mkdir(path.dirname(file(anna, p)), { recursive: true }).then(() => fsp.writeFile(file(anna, p), data));
  await anna.getLatest();
  await put('View/Top.sldasm', swFile('Top.sldasm', 'ASSEMBLY', [{ file: 'Sub.SLDASM', type: 'ASSEMBLY', count: 1 }]));
  await put('View/Sub.sldasm', swFile('Sub.sldasm', 'ASSEMBLY', [{ file: 'Nut.SLDPRT', type: 'PART', count: 4 }]));
  await put('View/Nut.sldprt', swFile('Nut.sldprt', 'PART', [], PNG, { custom: { 'Part number': 'NUT-8' } }));
  const all = ['View/Top.sldasm', 'View/Sub.sldasm', 'View/Nut.sldprt'];
  assert.equal((await anna.checkin(all, 'Nut assembly')).status, 'done');

  const dora = await Vault.clone(bare, path.join(root, 'cecilia-view'), opts('cecilia'), undefined, true);
  const s = await dora.status();
  assert.equal(s.viewOnly, true);
  assert.deepEqual(s.folders, []);
  for (const p of all) {
    assert.equal(fs.existsSync(file(dora, p)), false, `${p} must not be downloaded`);
    assert.equal(s.files.find((f) => f.path === p)?.inWorkspace, false);
  }
  assert.equal(fs.existsSync(path.join(dora.dir, '.git', 'lfs', 'objects')), false, 'nothing fetched from LFS');
  assert.equal((await dora.structure()).nodes['View/Top.sldasm'].state, 'notDownloaded');

  // Anna's computer shares summaries; once is enough.
  assert.ok((await anna.publishSummaries()) >= 3);
  assert.equal(await anna.publishSummaries(), 0);
  // A summary written by an older version (it listed the sub-assemblies' parts too) is redone once.
  const inner = anna as unknown as { g(a: string[]): Promise<{ stdout: string }>; notesApi: { putSummaries(m: Map<string, object>): Promise<void> } };
  const topBlob = (await inner.g(['rev-parse', ':View/Top.sldasm'])).stdout.trim();
  await inner.notesApi.putSummaries(new Map([[topBlob, { kind: 'assembly', readable: true, references: [{ name: 'Nut.SLDPRT', storedPath: 'Nut.SLDPRT', kind: 'part', quantity: 4, excludedFromBom: false }] }]]));
  assert.equal(await anna.publishSummaries(), 1);
  assert.equal(await anna.publishSummaries(), 0);

  await dora.board(); // the app downloads the board regularly
  const st = await dora.structure();
  assert.equal(st.nodes['View/Top.sldasm'].state, 'ok');
  assert.deepEqual(st.nodes['View/Top.sldasm'].children.map((c) => c.path), ['View/Sub.sldasm']);
  assert.deepEqual(st.nodes['View/Sub.sldasm'].children.map((c) => [c.path, c.quantity]), [['View/Nut.sldprt', 4]]);
  assert.equal(st.nodes['View/Nut.sldprt'].properties?.['Part number'], 'NUT-8');
  assert.deepEqual(await dora.preview('View/Nut.sldprt'), PNG);
  const [h] = await dora.history('View/Nut.sldprt');
  const info = await dora.versionInfo('View/Nut.sldprt', h.commit);
  assert.equal(info.properties['Part number'], 'NUT-8');
  assert.ok(info.size > 0);

  // Nothing can be changed; comments still work.
  await rejectsWith(dora.checkout(['View/Nut.sldprt']), 'err.viewOnly');
  await rejectsWith(dora.release(['View/Nut.sldprt'], 'x'), 'err.viewOnly');
  await dora.addNote('View/Nut.sldprt', 'Looks good', false);

  // New check-ins show up without downloading anything.
  await anna.checkout(['View/Top.sldasm']);
  await put('View/Top.sldasm', swFile('Top.sldasm', 'ASSEMBLY', [{ file: 'Sub.SLDASM', type: 'ASSEMBLY', count: 2 }]));
  await anna.checkin(['View/Top.sldasm'], 'Two subs');
  await anna.publishSummaries();
  const s2 = await dora.status();
  assert.equal(s2.behind, 0, 'a view-only computer follows the server by itself');
  assert.equal(s2.files.find((f) => f.path === 'View/Top.sldasm')?.newerOnServer, false);
  assert.equal(fs.existsSync(file(dora, 'View/Top.sldasm')), false);
  await dora.board();
  assert.equal((await dora.structure()).nodes['View/Top.sldasm'].children[0].quantity, 2);

  // Turning it off downloads the files; turning it on again needs nothing checked out.
  await dora.setViewOnly(false);
  assert.equal((await dora.status()).viewOnly, false);
  assert.ok(fs.existsSync(file(dora, 'View/Nut.sldprt')));
  assert.deepEqual((await dora.checkout(['View/Nut.sldprt'])).locked, ['View/Nut.sldprt']);
  await rejectsWith(dora.setViewOnly(true), 'err.viewOnlyBlocked');
  await dora.undoCheckout(['View/Nut.sldprt'], { discardChanges: false });
  await dora.setViewOnly(true);
  assert.equal(fs.existsSync(file(dora, 'View/Nut.sldprt')), false);
  assert.equal((await dora.status()).viewOnly, true);
});

test('files added to an assembly and ignored missing files are shared with the team', async () => {
  const put = (p: string, data: Buffer) => fsp.mkdir(path.dirname(file(anna, p)), { recursive: true }).then(() => fsp.writeFile(file(anna, p), data));
  await anna.getLatest();
  await put('Link/Frame.sldasm', swFile('Frame.sldasm', 'ASSEMBLY', [{ file: 'Gone.SLDPRT', type: 'PART', count: 1 }]));
  await put('Link/Washer.sldprt', swFile('Washer.sldprt', 'PART', []));
  assert.equal((await anna.checkin(['Link/Frame.sldasm', 'Link/Washer.sldprt'], 'Frame')).status, 'done');

  await anna.addLink('Link/Frame.sldasm', 'Link/Washer.sldprt', 6);
  await rejectsWith(anna.addLink('Link/Washer.sldprt', 'Link/Frame.sldasm', 1), 'err.linkNotAssembly');
  await anna.ignoreReference('Link/Frame.sldasm', 'Gone.SLDPRT');
  const mine = (await anna.structure()).nodes['Link/Frame.sldasm'];
  assert.deepEqual(mine.children.map((c) => [c.path, c.quantity, Boolean(c.link)]), [['Link/Washer.sldprt', 6, true]]);
  assert.equal(mine.ignored?.[0].name, 'Gone.SLDPRT');

  const b = await freshBertil();
  await b.getLatest();
  await b.board();
  const theirs = (await b.structure()).nodes['Link/Frame.sldasm'];
  assert.deepEqual(theirs.children.map((c) => c.path), ['Link/Washer.sldprt']);
  await b.removeLink(theirs.children[0].link!);
  await b.unignoreReference(theirs.ignored![0].id);
  const after = (await b.structure()).nodes['Link/Frame.sldasm'];
  assert.deepEqual(after.children.map((c) => [c.name, c.path]), [['Gone.SLDPRT', null]]);
  assert.equal(after.ignored, undefined);
});

test('before opening, only the opened file and its references are brought up to date', async () => {
  const put = (v: Vault, p: string, data: Buffer) => fsp.mkdir(path.dirname(file(v, p)), { recursive: true }).then(() => fsp.writeFile(file(v, p), data));
  const A = 'Lazy/a.sldprt';
  const B = 'Lazy/b.sldprt';
  const N = 'Lazy/new.sldprt';
  const D = 'Lazy/d.slddrw';
  await anna.getLatest();
  await put(anna, A, randomBytes(2000));
  await put(anna, B, randomBytes(2000));
  await put(anna, D, randomBytes(500));
  assert.equal((await anna.checkin([A, B, D], 'Lazy parts')).status, 'done');
  const b = await freshBertil();
  await b.getLatest();
  const oldB = await read(b, B);

  // Anna changes both parts and adds a new one.
  await anna.checkout([A, B]);
  const a2 = randomBytes(3000);
  await fsp.writeFile(file(anna, A), a2);
  await fsp.writeFile(file(anna, B), randomBytes(3000));
  await put(anna, N, randomBytes(100));
  assert.equal((await anna.checkin([A, B, N], 'Lazy v2')).status, 'done');

  assert.deepEqual((await b.newerOf([A, N, D])).sort(), [A, N].sort());
  const r = await b.updateFiles([A, N, D]);
  assert.ok(r.ok);
  assert.deepEqual(r.updated.sort(), [A, N].sort());
  assert.deepEqual(await read(b, A), a2);
  assert.deepEqual(await read(b, B), oldB, 'files that were not asked for stay as they were');
  assert.equal(isWritable(b, A), false);
  const s = await b.status();
  const at = (p: string) => s.files.find((f) => f.path === p)!;
  assert.equal(at(A).newerOnServer, false);
  assert.equal(at(A).modified, false);
  assert.equal(at(N).inWorkspace, true);
  assert.equal(at(N).modified, false);
  assert.equal(at(B).newerOnServer, true);
  assert.deepEqual(await b.newerOf([A, B]), [B]);

  // Checking in something else still works, and Get latest brings the rest.
  assert.deepEqual((await b.checkout([D])).locked, [D]);
  await fsp.writeFile(file(b, D), randomBytes(600));
  assert.equal((await b.checkin([D], 'Drawing')).status, 'done');
  assert.ok((await b.getLatest()).ok);
  assert.deepEqual(await read(b, B), await read(anna, B));
  const s2 = await b.status();
  assert.ok(s2.files.filter((f) => f.path.startsWith('Lazy/')).every((f) => !f.modified && !f.newerOnServer));
});

test('pictures in comments, asking for a checked-out file, and who is online', async () => {
  const A_FILE = 'Ask/x.sldprt';
  const b = await freshBertil();
  await anna.getLatest();
  await fsp.mkdir(path.dirname(file(anna, A_FILE)), { recursive: true });
  await fsp.writeFile(file(anna, A_FILE), randomBytes(500));
  assert.equal((await anna.checkin([A_FILE], 'Ask')).status, 'done');
  await b.getLatest();
  const pic = randomBytes(3000).toString('base64');
  const note = await anna.addNote(A_FILE, '', false, { images: [{ type: 'image/png', data: pic }] });
  assert.equal(note.images?.length, 1);
  await b.board();
  assert.equal((await b.commentImage(note.images![0]))?.data, pic);
  await rejectsWith(b.addNote(A_FILE, '  ', false), 'err.noteEmpty');

  // Bertil asks Anna for a file she has checked out.
  assert.deepEqual((await anna.checkout([A_FILE])).locked, [A_FILE]);
  await rejectsWith(anna.requestFile(A_FILE), 'err.requestNotLocked');
  const req = await b.requestFile(A_FILE, 'Need it for the frame');
  assert.equal(req.to, 'anna');
  assert.equal((await anna.board()).requests.length, 1);
  await b.requestFile(A_FILE); // asking again replaces the first request
  assert.equal((await anna.board()).requests.length, 1);
  await anna.undoCheckout([A_FILE]);
  await b.closeRequest((await b.board()).requests[0].id);
  assert.equal((await anna.board()).requests.length, 0);

  // An admin's release request: Anna's MiniVault releases an unchanged file, keeps a changed one.
  assert.deepEqual((await anna.checkout([A_FILE])).locked, [A_FILE]);
  let rel = await b.requestFile(A_FILE, '', true);
  assert.equal(rel.release, true);
  await fsp.appendFile(file(anna, A_FILE), 'changed');
  rel = (await anna.board()).requests.find((r) => r.id === rel.id)!;
  assert.equal(await anna.honorRelease(rel), 'changed');
  assert.equal(server.locks.get(A_FILE)?.owner.name, 'anna');
  assert.equal(fs.readFileSync(file(anna, A_FILE)).toString().endsWith('changed'), true, 'nothing is thrown away');
  await anna.undoCheckout([A_FILE], { discardChanges: true });
  assert.deepEqual((await anna.checkout([A_FILE])).locked, [A_FILE]);
  assert.equal(await anna.honorRelease(rel), 'released');
  assert.equal(server.locks.has(A_FILE), false);
  assert.equal((await anna.board()).requests.some((r) => r.id === rel.id), false, 'the request is closed');
  // Not mine (any more): just closed.
  assert.equal(await anna.honorRelease({ ...rel, id: 'x' }), 'gone');

  // Presence: one ref per person, replaced each time.
  await anna.setPresence({ online: true, file: 'Lazy/a.sldprt', checkedOut: 2 });
  await b.setPresence({ online: true });
  await anna.setPresence({ online: false });
  const seen = await b.presence();
  assert.deepEqual(seen.map((p) => [p.login, p.online]).sort(), [['anna', false], ['bertil', true]]);
  assert.equal(seen.find((p) => p.login === 'anna')!.file, undefined);
  // Away: still online, shown as away.
  await anna.setPresence({ online: true, away: true });
  const away = (await b.presence()).find((p) => p.login === 'anna')!;
  assert.equal(away.online, true);
  assert.equal(away.away, true);
});

test('issues of the vault check can be hidden for everyone with a reason, and shown again', async () => {
  const b = await freshBertil();
  const KEY = 'duplicate:bracket.sldprt';
  await rejectsWith(anna.dismissIssue(KEY, '   '), 'err.noteEmpty');
  await anna.dismissIssue(KEY, '  Same name on purpose  ');
  let hidden = (await b.board()).dismissed;
  assert.equal(hidden.length, 1);
  assert.deepEqual([hidden[0].key, hidden[0].reason, hidden[0].author], [KEY, 'Same name on purpose', 'anna']);
  // Hiding the same issue again replaces the reason.
  await b.dismissIssue(KEY, 'Mirrored copy');
  hidden = (await anna.board()).dismissed;
  assert.deepEqual(hidden.map((d) => [d.reason, d.author]), [['Mirrored copy', 'bertil']]);
  // Anyone may show it again.
  await anna.undismissIssue(hidden[0].id);
  assert.equal((await b.board()).dismissed.length, 0);
});

/** Runs Git in a vault as it is, outside MiniVault (to bring it into states MiniVault leaves behind when interrupted). */
const raw = (v: Vault, args: string[]) => git(args, v.dir, opts('cecilia')).then((r) => r.stdout.trim());

test('a rebase stopped while HEAD is still on the branch is repaired without losing later check-ins or set-aside changes (#8)', async () => {
  const c = await Vault.clone(bare, path.join(root, 'cecilia-8a'), opts('cecilia'));
  const p = await addAndCheckIn(c, 'Rebase8', 'wip.sldprt', randomBytes(20_000));
  assert.deepEqual((await c.checkout([p])).locked, [p]);
  const wip = randomBytes(20_100);
  await fsp.writeFile(file(c, p), wip);
  // What Windows left behind in #8: Git set the changed file aside (autostash) and wrote its
  // rebase folder, then could not replace the file open in SolidWorks and stopped. HEAD stayed
  // on the branch, and a check-in was made on top afterwards.
  const stash = await raw(c, ['stash', 'create']);
  assert.ok(stash);
  const dir = path.join(c.dir, '.git', 'rebase-merge');
  await fsp.mkdir(dir);
  const head = await raw(c, ['rev-parse', 'HEAD']);
  for (const [name, value] of [['head-name', 'refs/heads/main'], ['onto', head], ['orig-head', head], ['autostash', stash]]) {
    await fsp.writeFile(path.join(dir, name), `${value}\n`);
  }
  await fsp.writeFile(file(c, 'Rebase8/later.txt'), 'made after the stop');
  await raw(c, ['add', 'Rebase8/later.txt']);
  await raw(c, ['commit', '-q', '-m', 'Later check-in']);
  const later = await raw(c, ['rev-parse', 'HEAD']);

  assert.equal((await c.status()).interrupted, true);
  const r = await c.repair();
  assert.equal(r.repaired, true);
  assert.equal(await raw(c, ['rev-parse', 'HEAD']), later, 'the later check-in is kept');
  assert.equal(await raw(c, ['symbolic-ref', 'HEAD']), 'refs/heads/main');
  assert.equal((await c.status()).interrupted, false);
  // The working file is left as it was, and the set-aside version is in a backup with its real content.
  assert.deepEqual(await read(c, p), wip);
  assert.ok(r.backupDir);
  assert.deepEqual(await fsp.readFile(path.join(r.backupDir, p)), wip);
  assert.equal(await raw(c, ['diff', '--cached', '--name-only']), '', 'the index is back as it was');
  assert.match(await raw(c, ['stash', 'list']), /autostash/);
  // Nothing more to repair; uploading and getting latest work again.
  assert.equal((await c.repair()).repaired, false);
  assert.equal((await c.resumePending()).status, 'done');
  assert.equal((await c.getLatest()).ok, true);
});

test('a rebase stopped half-way on a detached HEAD is undone, also automatically before get latest', async () => {
  const c = await Vault.clone(bare, path.join(root, 'cecilia-8b'), opts('cecilia'));
  const p = await addAndCheckIn(c, 'Rebase8', 'both.sldprt', randomBytes(20_000));
  const d = await Vault.clone(bare, path.join(root, 'anna-8b'), opts('anna'));
  // Anna uploads a new version; Cecilia has a different one committed here (outside MiniVault),
  // so replaying hers stops on a conflict with HEAD detached.
  assert.deepEqual((await d.checkout([p])).locked, [p]);
  await fsp.writeFile(file(d, p), randomBytes(20_200));
  assert.equal((await d.checkin([p], 'Anna')).status, 'done');
  await edit(c, p, randomBytes(20_300));
  await raw(c, ['commit', '-q', '-am', 'Cecilia']);
  const mine = await raw(c, ['rev-parse', 'HEAD']);
  await c.fetch();
  await git(['rebase', 'origin/main'], c.dir, opts('cecilia'), { allowFail: true });
  assert.notEqual((await git(['symbolic-ref', '-q', 'HEAD'], c.dir, {}, { allowFail: true })).exitCode, 0, 'HEAD is detached');
  assert.equal((await c.status()).interrupted, true);

  // Get latest repairs first, then tries again: the same conflict, now reported and cleaned up.
  await rejectsWith(c.getLatest(), 'err.cannotCombine');
  assert.equal((await c.status()).interrupted, false);
  assert.equal(await raw(c, ['rev-parse', 'HEAD']), mine);
  assert.equal(await raw(c, ['symbolic-ref', 'HEAD']), 'refs/heads/main');
});

test('a file changed again after its check-in was uploaded stays checked out instead of blocking the upload (#11)', async () => {
  const c = await Vault.clone(bare, path.join(root, 'cecilia-11'), opts('cecilia'));
  const p = await addAndCheckIn(c, 'Issue11', 'drawing.slddrw', randomBytes(20_000));
  assert.deepEqual((await c.checkout([p])).locked, [p]);
  const checkedIn = randomBytes(20_100);
  await fsp.writeFile(file(c, p), checkedIn);
  server.failUploads = true;
  const r = await c.checkin([p], 'Drawing');
  server.failUploads = false;
  assert.ok(r.status === 'pending' && !r.uploaded);
  // SolidWorks saves the drawing once more when it is closed.
  const newer = randomBytes(20_200);
  await fsp.writeFile(file(c, p), newer);

  const done = await c.resumePending();
  assert.equal(done.status, 'done');
  assert.deepEqual(done.status === 'done' && done.changedAgain, [p]);
  assert.equal(await c.readJournal(), null, 'nothing is left waiting');
  assert.equal(server.locks.get(p)?.owner.name, 'cecilia', 'still checked out');
  assert.deepEqual(await read(c, p), newer, 'the newer changes are kept');
  const f = await stateOf(c, p);
  assert.equal(f.modified, true);
  assert.equal(f.pendingUpload, false);
  // The uploaded version is on the server, and the newer one can be checked in as usual.
  const other = await Vault.clone(bare, path.join(root, 'anna-11'), opts('anna'));
  assert.deepEqual(await read(other, p), checkedIn);
  assert.equal((await c.checkin([p], 'Saved again')).status, 'done');
  assert.equal(server.locks.has(p), false);
  assert.equal((await other.getLatest()).ok, true);
  assert.deepEqual(await read(other, p), newer);
});

test('new files put straight into a folder that is not downloaded here can be checked in (#10)', async () => {
  const c = await Vault.clone(bare, path.join(root, 'cecilia-10'), opts('cecilia'), ['Drawings']);
  const p = 'Imported 10/trelleborg/trelleborg.SLDASM';
  await fsp.mkdir(path.dirname(file(c, p)), { recursive: true });
  const data = randomBytes(15_000);
  await fsp.writeFile(file(c, p), data);
  assert.equal((await stateOf(c, p)).tracked, false);
  assert.equal((await c.checkin([p], 'Imported model')).status, 'done');
  assert.ok((await c.status()).folders?.some((f) => p.startsWith(`${f}/`)), 'its folder is downloaded from now on');
  assert.deepEqual(await read(c, p), data, 'the file stays on this computer');
  const other = await Vault.clone(bare, path.join(root, 'anna-10'), opts('anna'));
  assert.deepEqual(await read(other, p), data);
});
