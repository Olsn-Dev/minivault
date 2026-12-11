// The update from 1.2.8 to v2 on macOS, with 1.2.8's own update code (src/core/update.ts, the
// same file as on main) against a fake release server, all in a temp folder:
//   - normal users (no beta versions) are not offered v2; with "Get beta versions" they are
//   - the v2 zip is found by name, downloaded and checked against SHA256SUMS
//   - it unpacks as 1.2.8 unpacks it (ditto) to a MiniVault.app
//   - 1.2.8's install script swaps a stand-in for the installed 1.x app for it, and the
//     signature, the links inside and the bundled git survive
//
// Nothing is launched: the install script's launch command is a recorder. On a Mac with MiniVault
// installed, only apps with ids of their own are used (never se.minivault.app), so macOS cannot
// mix them up; the real build is checked the same way on GitHub's runners (.github/workflows/v2.yml).
// Usage, with any built v2 .app (a development or Beta build):
//   node src-tauri/scripts/update-chain-mac.ts "<path>/MiniVault Beta.app"
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { assetName, checkForUpdate, downloadVerified, macInstallScript, parseChecksums } from '../../src/core/update.ts';

const source = process.argv[2];
if (!source || !existsSync(path.join(source, 'Contents/MacOS'))) throw new Error('give a built v2 .app');
const plistOf = (app: string, key: string) =>
  execFileSync('plutil', ['-extract', key, 'raw', path.join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
// The real id only on a CI runner (no installed MiniVault, no sign-in): on a person's Mac macOS
// could mix it up with the installed MiniVault.
if (plistOf(source, 'CFBundleIdentifier') === 'se.minivault.app' && process.env.GITHUB_ACTIONS !== 'true') {
  throw new Error('use a development or Beta build here, never one with the real id');
}

const VERSION = '2.0.0-beta.1';
const tmp = mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'mv-update-chain-'));
const step = (m: string) => console.log(`- ${m}`);
const check = (ok: unknown, m: string) => {
  if (!ok) throw new Error(`FAILED: ${m}`);
  console.log(`  ok: ${m}`);
};

// The release files, named and packed as package.mjs does.
const build = path.join(tmp, 'build');
execFileSync('ditto', [source, path.join(build, 'MiniVault.app')]);
const zipName = `MiniVault-${VERSION}-mac-arm64.zip`;
const zip = path.join(tmp, 'server', zipName);
mkdirSync(path.dirname(zip));
execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', path.join(build, 'MiniVault.app'), zip]);
const sha = createHash('sha256').update(readFileSync(zip)).digest('hex');
const sums = `${sha}  ${zipName}\n${'0'.repeat(64)}  MiniVault-${VERSION}-win-x64-setup.exe\n`;

// A fake GitHub release list: 1.2.8 as the latest normal release, v2 as a pre-release.
const server = http.createServer((req, res) => {
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  if (req.url?.startsWith('/repos/x/minivault/releases')) {
    const asset = (name: string, size: number) => ({ name, browser_download_url: `${base}/dl/${name}`, size });
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify([
      { tag_name: `v${VERSION}`, name: VERSION, body: '## New\n- v2', html_url: 'https://example.invalid/v2', published_at: '2026-12-12T00:00:00Z', draft: false, prerelease: true,
        assets: [asset(zipName, readFileSync(zip).length), asset('SHA256SUMS', sums.length)] },
      { tag_name: 'v1.2.8', name: '1.2.8', body: '', html_url: 'https://example.invalid/128', published_at: '2026-12-11T00:00:00Z', draft: false, prerelease: false, assets: [] },
    ]));
  } else if (req.url === `/dl/${zipName}`) {
    res.end(readFileSync(zip));
  } else if (req.url === '/dl/SHA256SUMS') {
    res.end(sums);
  } else {
    res.statusCode = 404;
    res.end();
  }
});
await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
const apiBase = `http://127.0.0.1:${(server.address() as AddressInfo).port}/repos/x/minivault`;

try {
  step('1.2.8 looks for updates');
  const normal = await checkForUpdate({ apiBase, current: '1.2.8', platform: 'darwin', arch: 'arm64' });
  check(normal === null, 'without "Get beta versions", 1.2.8 is not offered v2');
  const plan = await checkForUpdate({ apiBase, current: '1.2.8', platform: 'darwin', arch: 'arm64', beta: true });
  check(plan?.latest.version === VERSION, `with beta versions it is offered ${VERSION}`);
  check(plan?.asset?.name === zipName, `the Mac file is ${zipName}`);
  check(assetName(VERSION, 'win32', 'x64', true) === `MiniVault-${VERSION}-win-x64-setup.exe`, 'installed Windows copies look for the setup with the name package.mjs gives it');
  check(assetName(VERSION, 'win32', 'arm64') === `MiniVault-${VERSION}-win-arm64.zip`, 'and zip copies for the zip with its name');

  step('1.2.8 downloads and checks it');
  const expected = parseChecksums(await (await fetch(plan!.checksums!.url)).text()).get(zipName);
  const dest = path.join(tmp, 'userData/updates', zipName);
  await downloadVerified({ asset: plan!.asset!, expectedSha256: expected!, dest });
  check(createHash('sha256').update(readFileSync(dest)).digest('hex') === sha, 'the download matches SHA256SUMS');

  step('1.2.8 unpacks it next to the installed app (updater.ts)');
  // A stand-in for the installed 1.x app, with an id of its own.
  const installed = path.join(tmp, 'Applications/MiniVault.app');
  execFileSync('mkdir', ['-p', path.join(installed, 'Contents/MacOS')]);
  writeFileSync(path.join(installed, 'Contents/MacOS/MiniVault'), '#!/bin/sh\n');
  writeFileSync(path.join(installed, 'Contents/Info.plist'), '<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>se.minivault.test-old</string><key>CFBundleShortVersionString</key><string>1.2.8</string></dict></plist>');
  const staging = path.join(path.dirname(installed), '.MiniVault-update');
  execFileSync('/usr/bin/ditto', ['-x', '-k', dest, staging]);
  const newApp = path.join(staging, path.basename(installed));
  check(existsSync(path.join(newApp, 'Contents', 'MacOS')), 'MiniVault.app/Contents/MacOS is in the update, where 1.2.8 looks');

  step("1.2.8's install script swaps the apps (launch replaced by a recorder)");
  const script = path.join(tmp, 'userData/updates/install-update.sh');
  writeFileSync(script, macInstallScript(), { mode: 0o755 });
  const launched = path.join(tmp, 'launched.txt');
  const recorder = path.join(tmp, 'record-launch');
  writeFileSync(recorder, `#!/bin/sh\necho "$@" >> "${launched}"\n`);
  chmodSync(recorder, 0o755);
  const gone = spawnSync('/usr/bin/true').pid ?? 999999; // a process that has already quit
  const r = spawnSync('/bin/sh', [script, String(gone), newApp, installed, recorder], { encoding: 'utf8', timeout: 90_000 });
  check(r.status === 0, `the script finished (exit ${r.status})`);
  check(plistOf(installed, 'CFBundleIdentifier') === plistOf(source, 'CFBundleIdentifier'), 'the installed app is now v2');
  check(readFileSync(launched, 'utf8').trim() === installed, 'it would start the app at the same place');
  check(!existsSync(`${installed}.old`) && !existsSync(staging), 'the old app and the staging folder are gone');
  const verify = spawnSync('codesign', ['--verify', '--deep', '--strict', installed], { encoding: 'utf8' });
  check(verify.status === 0, `the signature is intact after zip, download and swap ${verify.stderr.trim()}`);
  const git = path.join(installed, 'Contents/Resources/git');
  check(existsSync(path.join(git, 'bin/git')), 'the bundled git is there');
  const links = execFileSync('find', [git, '-type', 'l'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean).length;
  check(links > 0, `git's links are still links (${links})`);
  const xattrs = spawnSync('xattr', ['-r', '-l', installed], { encoding: 'utf8' }).stdout;
  check(!xattrs.includes('com.apple.quarantine'), 'no quarantine flag');
  console.log(`\nthe update chain 1.2.8 -> ${VERSION} works on this Mac (temp folder ${tmp})`);
  console.log(readdirSync(path.dirname(installed)).join(', '));
} finally {
  server.close();
}
