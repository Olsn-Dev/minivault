// Integrationstester: två (eller tre) användare mot en lokal LFS-server med lås.
// Kör: npm test

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomBytes } from 'node:crypto';
import { git } from '../src/core/git.ts';
import { Vault, VaultError, nextRevision, revisionTag } from '../src/core/vault.ts';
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

const P = 'Detaljer/fäste bak.sldprt';
const Q = 'Detaljer/axel.SLDPRT';
const R = 'Ritningar/fäste bak.slddrw';

const file = (v: Vault, p: string) => path.join(v.dir, p);
const read = (v: Vault, p: string) => fsp.readFile(file(v, p));
const isWritable = (v: Vault, p: string) => (fs.statSync(file(v, p)).mode & 0o200) !== 0;

/** Skriver till en fil även om den är skrivskyddad (simulerar SolidWorks-sparning). */
async function edit(v: Vault, p: string, data: Buffer) {
  await fsp.chmod(file(v, p), 0o644);
  await fsp.writeFile(file(v, p), data);
}

async function stateOf(v: Vault, p: string) {
  const s = await v.status();
  const f = s.files.find((x) => x.path === p);
  assert.ok(f, `${p} saknas i fillistan`);
  return f;
}

before(async () => {
  server = await startLfsServer(TOKENS);
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'minivault-test-'));
  bare = path.join(root, 'vault.git');
  await git(['init', '--bare', '-b', 'main', bare], root, {});
  for (const u of ['anna', 'bertil', 'cecilia']) await fsp.writeFile(path.join(root, `${u}.gitconfig`), '');

  // Anna skapar arkivet (tomt fjärrarkiv -> initieras).
  anna = await Vault.clone(bare, path.join(root, 'anna'), opts('anna'));
  assert.ok(fs.existsSync(file(anna, '.gitattributes')));

  // Anna lägger till tre filer och checkar in.
  const src = path.join(root, 'src');
  await fsp.mkdir(src);
  await fsp.writeFile(path.join(src, 'fäste bak.sldprt'), randomBytes(300_000));
  await fsp.writeFile(path.join(src, 'axel.SLDPRT'), randomBytes(100_000));
  await fsp.writeFile(path.join(src, 'fäste bak.slddrw'), randomBytes(50_000));
  await fsp.writeFile(path.join(src, '~$fäste bak.sldprt'), 'temp');
  const added = [
    ...(await anna.addFiles([path.join(src, 'fäste bak.sldprt'), path.join(src, 'axel.SLDPRT'), path.join(src, '~$fäste bak.sldprt')], 'Detaljer')),
    ...(await anna.addFiles([path.join(src, 'fäste bak.slddrw')], 'Ritningar')),
  ];
  assert.deepEqual(added.sort(), [Q, P, R].sort());
  const r = await anna.checkin(added, 'Första versionen');
  assert.equal(r.status, 'klar');

  bertil = await Vault.clone(bare, path.join(root, 'bertil'), opts('bertil'));
});

after(async () => {
  await server?.close();
  await fsp.rm(root, { recursive: true, force: true }).catch(() => undefined);
});

test('filer lagras i LFS och är skrivskyddade när de inte är utcheckade', async () => {
  assert.ok(server.objects.size >= 3, 'LFS-objekt ska ha laddats upp');
  assert.deepEqual(await read(bertil, P), await read(anna, P));
  assert.equal(isWritable(bertil, P), false);
  assert.equal(isWritable(anna, P), false);
  const f = await stateOf(bertil, P);
  assert.equal(f.lockState, 'ledig');
  assert.equal(f.lockable, true);
  // Versaler i filändelsen ska också vara låsbara via LFS.
  assert.equal((await stateOf(bertil, Q)).lockable, true);
  const attr = await git(['check-attr', 'lockable', 'filter', '--', Q], bertil.dir, {});
  assert.match(attr.stdout, /lockable: set/);
  assert.match(attr.stdout, /filter: lfs/);
});

test('~$-filer ignoreras', async () => {
  await fsp.writeFile(file(anna, 'Detaljer/~$axel.SLDPRT'), 'temp');
  const s = await anna.status({ remote: false });
  assert.equal(s.files.some((f) => f.path.includes('~$')), false);
});

test('utcheckning låser för andra och visar vem', async () => {
  const r = await anna.checkout([P]);
  assert.deepEqual(r.locked, [P]);
  assert.equal(isWritable(anna, P), true);

  const f = await stateOf(bertil, P);
  assert.equal(f.lockState, 'utcheckad-av-annan');
  assert.equal(f.lock?.owner, 'anna');
  assert.equal((await stateOf(anna, P)).lockState, 'utcheckad-av-mig');

  const rb = await bertil.checkout([P]);
  assert.deepEqual(rb.locked, []);
  assert.equal(rb.failed[0].owner, 'anna');
  assert.equal(isWritable(bertil, P), false);
});

test('incheckning kräver kommentar och laddar upp innan låset släpps', async () => {
  const v2 = randomBytes(310_000);
  await fsp.writeFile(file(anna, P), v2);
  await assert.rejects(anna.checkin([P], '   '), VaultError);
  assert.equal((await stateOf(anna, P)).lockState, 'utcheckad-av-mig');

  const r = await anna.checkin([P], 'Hål flyttat 2 mm');
  assert.equal(r.status, 'klar');
  assert.equal(server.locks.size, 0);
  assert.equal(isWritable(anna, P), false);

  const fb = await stateOf(bertil, P);
  assert.equal(fb.newerOnServer, true);
  assert.equal(fb.lockState, 'ledig');
  const g = await bertil.getLatest();
  assert.equal(g.ok, true);
  assert.deepEqual(await read(bertil, P), v2);
  assert.equal(isWritable(bertil, P), false);
});

test('andra kan inte checka in en fil de inte har utcheckad', async () => {
  await edit(bertil, P, randomBytes(10));
  await assert.rejects(bertil.checkin([P], 'fusk'), /inte utcheckad av dig/);
  // Återställ Bertils fil (ångra hans otillåtna ändring) för följande tester.
  const u = await bertil.getLatest();
  assert.equal(u.ok, true);
  await git(['checkout', 'HEAD', '--', P], bertil.dir, {});
});

test('hämta senaste skriver aldrig över lokala ändringar utan lov', async () => {
  // Bertil har ändrat filen lokalt (utan att checka ut). Anna checkar in en ny version.
  const local = randomBytes(1234);
  await edit(bertil, Q, local);
  await anna.checkout([Q]);
  const v2 = randomBytes(100_001);
  await fsp.writeFile(file(anna, Q), v2);
  assert.equal((await anna.checkin([Q], 'Ny axel')).status, 'klar');

  const g = await bertil.getLatest();
  assert.equal(g.ok, false);
  assert.ok(!g.ok && g.reason === 'lokala-ändringar' && g.conflicts.includes(Q));
  assert.deepEqual(await read(bertil, Q), local, 'lokala ändringen ska vara orörd');

  // Användaren godkänner överskrivning: säkerhetskopia skapas.
  const g2 = await bertil.getLatest({ overwrite: [Q] });
  assert.ok(g2.ok && g2.backupDir);
  assert.deepEqual(await read(bertil, Q), v2);
  assert.deepEqual(await fsp.readFile(path.join(g2.backupDir!, Q)), local);
});

test('nätverksfel vid uppladdning: låset behålls och inget går förlorat', async () => {
  await anna.checkout([P]);
  const v3 = randomBytes(320_000);
  await fsp.writeFile(file(anna, P), v3);

  server.failUploads = true;
  const r = await anna.checkin([P], 'Version 3');
  server.failUploads = false;
  assert.equal(r.status, 'väntar');
  assert.ok(r.status === 'väntar' && !r.uploaded);

  // Låset finns kvar, filen finns kvar lokalt, inget har nått servern.
  assert.equal(server.locks.get(P)?.owner.name, 'anna');
  assert.deepEqual(await read(anna, P), v3);
  const fa = await stateOf(anna, P);
  assert.equal(fa.pendingUpload, true);
  assert.equal(fa.lockState, 'utcheckad-av-mig');
  assert.ok((await anna.readJournal())?.unlock.includes(P));
  assert.equal((await stateOf(bertil, P)).lockState, 'utcheckad-av-annan');

  // En ny incheckning nekas tills den väntande är klar.
  await assert.rejects(anna.checkin([P], 'igen'), /väntar på uppladdning/);

  // Nätet tillbaka: återuppta.
  const r2 = await anna.resumePending();
  assert.equal(r2.status, 'klar');
  assert.equal(server.locks.size, 0);
  assert.equal(await anna.readJournal(), null);
  assert.equal((await bertil.getLatest()).ok, true);
  assert.deepEqual(await read(bertil, P), v3);
});

test('uppladdning lyckas men upplåsning misslyckas: låset släpps vid nästa försök', async () => {
  await anna.checkout([P]);
  const v4 = randomBytes(330_000);
  await fsp.writeFile(file(anna, P), v4);
  server.failUnlock = true;
  const r = await anna.checkin([P], 'Version 4');
  server.failUnlock = false;
  assert.ok(r.status === 'väntar' && r.uploaded);
  assert.equal(server.locks.get(P)?.owner.name, 'anna');
  assert.equal((await anna.resumePending()).status, 'klar');
  assert.equal(server.locks.size, 0);
});

test('helt offline: status och utcheckning ger fel men förstör inget', async () => {
  server.offline = true;
  try {
    await assert.rejects(anna.checkout([P]), /låsstatus|checka ut/i);
    // Status får aldrig visa filer som "lediga" när servern inte svarar.
    await assert.rejects(anna.status(), /låsstatus/);
  } finally {
    server.offline = false;
  }
  assert.equal(server.locks.size, 0);
  assert.equal(isWritable(anna, P), false);
});

test('samtidiga incheckningar av olika filer (rebase vid uppladdning)', async () => {
  assert.equal((await bertil.getLatest()).ok, true);
  assert.deepEqual((await anna.checkout([P])).locked, [P]);
  assert.deepEqual((await bertil.checkout([R])).locked, [R]);
  const a = randomBytes(300_100);
  const b = randomBytes(50_100);
  await fsp.writeFile(file(anna, P), a);
  await fsp.writeFile(file(bertil, R), b);
  assert.equal((await anna.checkin([P], 'Anna ändrar detalj')).status, 'klar');
  // Bertil ligger efter men ska ändå kunna checka in (hans commit läggs ovanpå).
  assert.equal((await bertil.checkin([R], 'Bertil ändrar ritning')).status, 'klar');
  assert.equal((await anna.getLatest()).ok, true);
  assert.deepEqual(await read(anna, R), b);
  assert.deepEqual(await read(bertil, P), a);
});

test('ångra utcheckning frågar om ändringar och sparar kopia', async () => {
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

test('tvingad upplåsning', async () => {
  await anna.checkout([P]);
  await fsp.writeFile(file(anna, P), randomBytes(7));
  const lock = await bertil.forceUnlock(P);
  assert.equal(lock.owner, 'anna');
  assert.equal(server.locks.size, 0);
  // Anna kan inte längre checka in, men hennes ändringar finns kvar lokalt.
  await assert.rejects(anna.checkin([P], 'för sent'), /inte utcheckad av dig/);
  assert.equal((await fsp.stat(file(anna, P))).size, 7);
  await anna.undoCheckout([P], { discardChanges: true });
});

test('historik och hämta äldre version', async () => {
  const h = await bertil.history(P);
  assert.ok(h.length >= 5, `förväntade minst 5 versioner, fick ${h.length}`);
  assert.equal(h[h.length - 1].message, 'Första versionen');
  assert.equal(h.find((e) => e.message === 'Hål flyttat 2 mm')?.author, 'anna');
  const first = h[h.length - 1];
  const dest = path.join(root, 'export', 'fäste_v1.sldprt');
  await bertil.saveVersion(P, first.commit, dest);
  const v1 = await bertil.saveVersion(P, first.commit, path.join(root, 'export', 'kopia2.sldprt'));
  assert.equal((await fsp.stat(v1)).size, 300_000);
  assert.equal((await fsp.stat(dest)).size, 300_000);
  await assert.rejects(bertil.saveVersion(P, first.commit, dest), /finns redan/);
});

test('släpp revision A, B med Git-taggar', async () => {
  assert.equal(nextRevision([]), 'A');
  assert.equal(nextRevision(['A', 'B', 'H']), 'J');
  assert.equal(nextRevision(['Y']), 'AA');
  const r1 = await anna.release([P, R], 'Till tillverkning');
  assert.deepEqual(r1.map((x) => x.revision), ['A', 'A']);
  await assert.rejects(anna.release([P], 'igen'), /redan släppt/);

  await anna.checkout([P]);
  await fsp.writeFile(file(anna, P), randomBytes(300_200));
  await anna.checkin([P], 'Förstärkning');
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

test('hämta bara valda mappar', async () => {
  const cecilia = await Vault.clone(bare, path.join(root, 'cecilia'), opts('cecilia'), ['Ritningar']);
  assert.equal(fs.existsSync(file(cecilia, R)), true);
  assert.equal(fs.existsSync(file(cecilia, P)), false);
  const s = await cecilia.status();
  assert.equal(s.files.find((f) => f.path === P)?.inWorkspace, false);
  assert.equal(s.files.find((f) => f.path === R)?.inWorkspace, true);
  assert.deepEqual(s.folders, ['Ritningar']);
  assert.deepEqual((await cecilia.allFolders()).sort(), ['Detaljer', 'Ritningar']);
  await cecilia.setFolders(['Ritningar', 'Detaljer']);
  assert.equal(fs.existsSync(file(cecilia, P)), true);
  assert.equal(isWritable(cecilia, P), false);
  await cecilia.setFolders(null);
  assert.equal((await cecilia.status()).folders, null);
});

test('ny fil med samma namn hos två användare: den andra stoppas utan dataförlust', async () => {
  const name = 'Detaljer/ny.sldprt';
  const a = randomBytes(1000);
  const b = randomBytes(2000);
  await fsp.writeFile(file(anna, name), a);
  await fsp.writeFile(file(bertil, name), b);
  assert.equal((await anna.checkin([name], 'Anna ny')).status, 'klar');
  const r = await bertil.checkin([name], 'Bertil ny');
  assert.equal(r.status, 'väntar');
  assert.deepEqual(await read(bertil, name), b, 'Bertils fil ska finnas kvar');
});
