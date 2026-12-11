// Tests for self-update: version logic, release lookup, verified download and the scripts
// that swap the app folder (each script is run for real on its own platform in CI).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import {
  assetName,
  changelogSection,
  checkForUpdate,
  compareVersions,
  downloadVerified,
  foreignEntries,
  macInstallScript,
  NOTES_END,
  parseChecksums,
  parseNotes,
  UpdateError,
  windowsInstallScript,
  windowsSetupArgs,
} from '../src/core/update.ts';

let root: string;
let server: http.Server;
let base: string;
const zipBytes = Buffer.from('pretend this is a zip '.repeat(5000));
const zipSha = createHash('sha256').update(zipBytes).digest('hex');
let lastAuth: string | undefined;
let rejectToken = false;

function release(tag: string, extra: Record<string, unknown> = {}) {
  const v = tag.replace(/^v/, '');
  return {
    tag_name: tag,
    name: `MiniVault ${tag}`,
    body: `### Added\n- Feature in ${v}\n\n${NOTES_END}\n\n### Download\n| a | b |`,
    html_url: `https://github.com/Olsn-Dev/minivault/releases/tag/${tag}`,
    published_at: '2026-12-05T10:00:00Z',
    draft: false,
    prerelease: false,
    assets: [
      { name: `MiniVault-${v}-win-x64.zip`, browser_download_url: `${base}/dl/${v}/win-x64.zip`, size: zipBytes.length },
      { name: `MiniVault-${v}-win-arm64.zip`, browser_download_url: `${base}/dl/${v}/win-arm64.zip`, size: zipBytes.length },
      { name: `MiniVault-${v}-win-x64-setup.exe`, browser_download_url: `${base}/dl/${v}/win-x64-setup.exe`, size: zipBytes.length },
      { name: `MiniVault-${v}-mac-arm64.zip`, browser_download_url: `${base}/dl/${v}/mac-arm64.zip`, size: zipBytes.length },
      { name: 'SHA256SUMS', browser_download_url: `${base}/dl/${v}/SHA256SUMS`, size: 100 },
    ],
    ...extra,
  };
}

before(async () => {
  root = await fsp.mkdtemp(path.join(os.tmpdir(), 'minivault-update-'));
  server = http.createServer((req, res) => {
    lastAuth = req.headers.authorization;
    const url = req.url ?? '';
    if (url.startsWith('/repo/releases')) {
      if (rejectToken && req.headers.authorization) {
        res.writeHead(401).end('{}');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify([release('v0.1.0'), release('v0.2.0'), release('v0.1.1'), release('v0.3.0', { draft: true }), release('v0.2.1-beta', { prerelease: true })]));
    } else if (url.endsWith('/SHA256SUMS')) {
      res.end(`${zipSha}  MiniVault-0.2.0-win-arm64.zip\n${'0'.repeat(64)}  MiniVault-0.2.0-mac-arm64.zip\n`);
    } else if (url.startsWith('/dl/')) {
      res.writeHead(200, { 'Content-Length': zipBytes.length });
      res.end(zipBytes);
    } else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  await fsp.rm(root, { recursive: true, force: true });
});

test('version comparison and asset names', () => {
  assert.ok(compareVersions('0.1.1', '0.1.0') > 0);
  assert.ok(compareVersions('v0.10.0', '0.9.9') > 0);
  assert.ok(compareVersions('1.0.0', '1.0.0') === 0);
  assert.ok(compareVersions('0.1.0', 'v0.2.0') < 0);
  assert.equal(assetName('0.1.1', 'win32', 'arm64'), 'MiniVault-0.1.1-win-arm64.zip');
  assert.equal(assetName('0.1.1', 'win32', 'x64'), 'MiniVault-0.1.1-win-x64.zip');
  assert.equal(assetName('0.1.1', 'darwin', 'arm64'), 'MiniVault-0.1.1-mac-arm64.zip');
  assert.equal(assetName('0.1.1', 'linux', 'x64'), null);
  assert.equal(assetName('0.1.1', 'win32', 'x64', true), 'MiniVault-0.1.1-win-x64-setup.exe');
  assert.equal(assetName('0.1.1', 'darwin', 'arm64', true), null);
});

test('finds newer releases, newest first, ignoring drafts and pre-releases', async () => {
  const plan = await checkForUpdate({ apiBase: `${base}/repo`, current: '0.1.0', platform: 'win32', arch: 'arm64', token: 'tok' });
  assert.ok(plan);
  assert.equal(plan.latest.version, '0.2.0');
  assert.deepEqual(plan.newer.map((r) => r.version), ['0.2.0', '0.1.1']);
  assert.equal(plan.asset?.name, 'MiniVault-0.2.0-win-arm64.zip');
  assert.equal(plan.checksums?.name, 'SHA256SUMS');
  assert.equal(lastAuth, 'Bearer tok');
  assert.equal(await checkForUpdate({ apiBase: `${base}/repo`, current: '0.2.0', platform: 'darwin', arch: 'arm64' }), null);
});

test('pre-releases sort before their release, and parts compare as numbers', () => {
  assert.ok(compareVersions('2.0.0-beta.1', '1.2.8') > 0);
  assert.ok(compareVersions('2.0.0-beta.2', '2.0.0-beta.1') > 0);
  assert.ok(compareVersions('2.0.0-beta.10', '2.0.0-beta.2') > 0);
  assert.ok(compareVersions('2.0.0', '2.0.0-beta.2') > 0);
  assert.ok(compareVersions('2.0.0-beta.1', '2.0.0') < 0);
  assert.ok(compareVersions('2.0.0-rc.1', '2.0.0-beta.9') > 0);
  assert.ok(compareVersions('2.0.0-beta', '2.0.0-beta.1') < 0);
  assert.equal(compareVersions('v2.0.0-beta.1', '2.0.0-beta.1'), 0);
});

test('beta versions are offered only to those who chose them, and only with a file for this system', async () => {
  const list = (items: object[]) => (async () => new Response(JSON.stringify(items), { status: 200 })) as unknown as typeof fetch;
  const macOnly = (v: string) => release(`v${v}`, {
    prerelease: true,
    assets: [
      { name: `MiniVault-${v}-mac-arm64.zip`, browser_download_url: `${base}/dl/${v}/mac-arm64.zip`, size: 1 },
      { name: 'SHA256SUMS', browser_download_url: `${base}/dl/${v}/SHA256SUMS`, size: 1 },
    ],
  });
  const releases = [release('v1.2.8'), release('v1.2.9'), release('v2.0.0-beta.1', { prerelease: true }), macOnly('2.0.0-beta.2')];
  const opts = { apiBase: `${base}/repo`, current: '1.2.8', fetchImpl: list(releases) };

  // Without the choice: the newest normal release.
  assert.equal((await checkForUpdate({ ...opts, platform: 'darwin', arch: 'arm64' }))?.latest.version, '1.2.9');
  // With it: the newest beta.
  const mac = await checkForUpdate({ ...opts, platform: 'darwin', arch: 'arm64', beta: true });
  assert.equal(mac?.latest.version, '2.0.0-beta.2');
  assert.equal(mac?.asset?.name, 'MiniVault-2.0.0-beta.2-mac-arm64.zip');
  // beta.2 has no Windows file: Windows gets beta.1, which has one.
  const win = await checkForUpdate({ ...opts, platform: 'win32', arch: 'arm64', beta: true });
  assert.equal(win?.latest.version, '2.0.0-beta.1');
  assert.equal(win?.asset?.name, 'MiniVault-2.0.0-beta.1-win-arm64.zip');
  // The final release comes after every beta of it.
  const final = await checkForUpdate({ ...opts, current: '2.0.0-beta.2', platform: 'darwin', arch: 'arm64', beta: true, fetchImpl: list([...releases, release('v2.0.0')]) });
  assert.equal(final?.latest.version, '2.0.0');
});

test('a copy installed with the Windows installer is updated with the next installer', async () => {
  const plan = await checkForUpdate({ apiBase: `${base}/repo`, current: '0.1.0', platform: 'win32', arch: 'x64', installer: true });
  assert.equal(plan?.asset?.name, 'MiniVault-0.2.0-win-x64-setup.exe');
  // No installer for this architecture in the release: nothing to install, rather than the zip.
  const arm = await checkForUpdate({ apiBase: `${base}/repo`, current: '0.1.0', platform: 'win32', arch: 'arm64', installer: true });
  assert.equal(arm?.asset, undefined);
});

test('a rejected token does not block the update check', async () => {
  rejectToken = true;
  try {
    const plan = await checkForUpdate({ apiBase: `${base}/repo`, current: '0.1.0', platform: 'darwin', arch: 'arm64', token: 'old' });
    assert.equal(plan?.latest.version, '0.2.0');
    assert.equal(lastAuth, undefined);
  } finally {
    rejectToken = false;
  }
});

test('download is verified against SHA256SUMS; a bad file is never kept', async () => {
  const plan = await checkForUpdate({ apiBase: `${base}/repo`, current: '0.1.0', platform: 'win32', arch: 'arm64' });
  const sumsText = await (await fetch(plan!.checksums!.url)).text();
  const sums = parseChecksums(sumsText);
  const dest = path.join(root, 'dl', plan!.asset!.name);
  let last = 0;
  await downloadVerified({ asset: plan!.asset!, expectedSha256: sums.get(plan!.asset!.name)!, dest, onProgress: (r) => (last = r) });
  assert.equal(last, zipBytes.length);
  assert.deepEqual(await fsp.readFile(dest), zipBytes);

  const bad = path.join(root, 'dl', 'bad.zip');
  await assert.rejects(
    downloadVerified({ asset: plan!.asset!, expectedSha256: sums.get('MiniVault-0.2.0-mac-arm64.zip')!, dest: bad }),
    (e: unknown) => e instanceof UpdateError && e.code === 'checksum',
  );
  assert.equal(fs.existsSync(bad), false);
  assert.equal(fs.existsSync(`${bad}.part`), false);
});

test('release notes: parsing, end marker and changelog sections', () => {
  const blocks = parseNotes(`### Added\n- **Bold** item with \`code\` and [link](https://x)\n  continued\n- Second\n\nPlain text\n${NOTES_END}\n### Download\n- hidden`);
  assert.deepEqual(blocks, [
    { kind: 'heading', text: 'Added' },
    { kind: 'item', text: 'Bold item with code and link continued' },
    { kind: 'item', text: 'Second' },
    { kind: 'text', text: 'Plain text' },
  ]);
  const log = '# Changelog\n\n## [Unreleased]\n\n## [0.1.1] - 2026-12-05\n\n### Added\n- New\n\n## [0.1.0] - 2026-12-04\n\nFirst release.\n';
  assert.equal(changelogSection(log, '0.1.1'), '### Added\n- New');
  assert.equal(changelogSection(log, '0.1.0'), 'First release.');
  assert.equal(changelogSection(log, '9.9.9'), null);
});

test('the Windows update refuses a folder with other files in it', () => {
  const app = ['MiniVault.exe', 'resources', 'locales', 'ffmpeg.dll'];
  assert.deepEqual(foreignEntries([...app, 'debug.log'], app), []);
  assert.deepEqual(foreignEntries([...app, 'Homework.docx', 'Photos'], app), ['Homework.docx', 'Photos']);
});

/** A process that stands in for the running app: the script waits until it exits. */
function fakeApp(): number {
  const p = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 700)'], { stdio: 'ignore' });
  return p.pid!;
}

/** Runs a script without blocking, so this process can reap the fake app when it exits. */
function runScript(cmd: string, args: string[]): Promise<{ status: number | null; out: string }> {
  return new Promise((resolve) => {
    const p = spawn(cmd, args);
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.stderr.on('data', (d) => (out += d));
    p.on('close', (status) => resolve({ status, out }));
  });
}

async function waitFor(check: () => boolean, ms = 20000) {
  const t0 = Date.now();
  while (!check()) {
    if (Date.now() - t0 > ms) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 200));
  }
}

test('macOS install script swaps the app bundle and starts the new one', { skip: process.platform !== 'darwin' }, async () => {
  const dir = path.join(root, 'mac');
  const appPath = path.join(dir, 'Apps', 'MiniVault.app');
  const staging = path.join(dir, 'Apps', '.MiniVault-update');
  const newApp = path.join(staging, 'MiniVault.app');
  await fsp.mkdir(path.join(appPath, 'Contents'), { recursive: true });
  await fsp.writeFile(path.join(appPath, 'Contents', 'version'), 'old');
  await fsp.mkdir(path.join(newApp, 'Contents'), { recursive: true });
  await fsp.writeFile(path.join(newApp, 'Contents', 'version'), 'new');
  const script = path.join(dir, 'install.sh');
  await fsp.writeFile(script, macInstallScript(), { mode: 0o755 });
  // "Launch" by writing a marker instead of opening an app.
  const launcher = path.join(dir, 'launch.sh');
  await fsp.writeFile(launcher, '#!/bin/sh\necho started > "$1/Contents/launched"\n', { mode: 0o755 });

  const r = await runScript('/bin/sh', [script, String(fakeApp()), newApp, appPath, launcher]);
  assert.equal(r.status, 0, r.out);
  await waitFor(() => fs.existsSync(path.join(appPath, 'Contents', 'launched')));
  assert.equal(await fsp.readFile(path.join(appPath, 'Contents', 'version'), 'utf8'), 'new');
  assert.equal(fs.existsSync(`${appPath}.old`), false);
  assert.equal(fs.existsSync(staging), false);
});

test('Windows install script swaps the app folder and starts the new one', { skip: process.platform !== 'win32' }, async () => {
  const dir = path.join(root, 'win');
  const appDir = path.join(dir, 'MiniVault');
  const staging = `${appDir}.update`;
  const newDir = path.join(staging, 'inner');
  await fsp.mkdir(appDir, { recursive: true });
  await fsp.writeFile(path.join(appDir, 'version.txt'), 'old');
  await fsp.mkdir(newDir, { recursive: true });
  await fsp.writeFile(path.join(newDir, 'version.txt'), 'new');
  const script = path.join(dir, 'install.ps1');
  await fsp.writeFile(script, windowsInstallScript());
  const launcher = path.join(dir, 'launch.cmd');
  await fsp.writeFile(launcher, '@echo started> "%~1\\launched.txt"\r\n');

  const r = await runScript('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script,
    '-AppPid', String(fakeApp()), '-NewDir', newDir, '-AppDir', appDir, '-Exe', 'MiniVault.exe', '-Staging', staging, '-Launch', launcher,
  ]);
  assert.equal(r.status, 0, r.out);
  await waitFor(() => fs.existsSync(path.join(appDir, 'launched.txt')));
  assert.equal((await fsp.readFile(path.join(appDir, 'version.txt'), 'utf8')).trim(), 'new');
  await waitFor(() => !fs.existsSync(`${appDir}.old`) && !fs.existsSync(staging));
});

test('Windows installer update: silent, waits for the app, closes leftovers, logs, starts the app again', () => {
  const args = windowsSetupArgs(4242, 'C:\\Users\\a b\\AppData\\Roaming\\MiniVault\\updates\\install.log');
  for (const a of ['/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/FORCECLOSEAPPLICATIONS', '/update=1', '/waitpid=4242']) {
    assert.ok(args.includes(a), `${a} missing`);
  }
  assert.ok(args.some((a) => a.startsWith('/LOG=') && a.endsWith('install.log')));
  // The installer only starts MiniVault again when it is an update (see minivault.iss).
  const iss = fs.readFileSync(path.join(import.meta.dirname, '..', 'build', 'installer', 'minivault.iss'), 'utf8');
  assert.match(iss, /Check: IsUpdate/);
  assert.match(iss, /\{param:waitpid\|0\}/);
});
