// Packs a built v2 the way 1.x is released, so 1.2.8's updater can install it:
//   macOS:   MiniVault-<v>-mac-arm64.zip with MiniVault.app at the top (ditto, links kept)
//   Windows: MiniVault-<v>-win-<arch>.zip (MiniVault.exe and git) and the Inno Setup installer
//            MiniVault-<v>-win-<arch>-setup.exe (same AppId as 1.x, so it upgrades 1.x in place)
// and SHA256SUMS for the files it made. It only writes into --out; it uploads nothing.
//
//   node src-tauri/scripts/package.mjs --out <dir> [--arch x64|arm64] [--target <rust triple>]
//
// Build first with the real identity:
//   cd src-tauri && tauri build --config tauri.release.conf.json --features real-id [--target …]
// and on macOS `node scripts/place-git.mjs` (git inside the .app, signed ad hoc).
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const arg = (name, fallback) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const here = path.resolve(import.meta.dirname, '..');
const root = path.resolve(here, '..');
const version = JSON.parse(readFileSync(path.join(here, 'tauri.release.conf.json'), 'utf8')).version;
const out = path.resolve(arg('out', path.join(root, 'release/v2')));
const arch = arg('arch', process.arch === 'arm64' ? 'arm64' : 'x64');
const triple = arg('target', '');
const targetDir = process.env.CARGO_TARGET_DIR ?? path.join(here, 'target');
const releaseDir = path.join(targetDir, triple, 'release');
mkdirSync(out, { recursive: true });
const made = [];

if (process.platform === 'darwin') {
  const app = path.join(releaseDir, 'bundle/macos/MiniVault.app');
  if (!existsSync(app)) throw new Error(`${app} is missing: build with tauri.release.conf.json first`);
  if (!existsSync(path.join(app, 'Contents/Resources/git/bin/git'))) throw new Error('git is not in the app: run scripts/place-git.mjs');
  const plist = execFileSync('plutil', ['-extract', 'CFBundleIdentifier', 'raw', path.join(app, 'Contents/Info.plist')], { encoding: 'utf8' }).trim();
  if (plist !== 'se.minivault.app') throw new Error(`the app's id is ${plist}, not se.minivault.app: not the real build`);
  const zip = path.join(out, `MiniVault-${version}-mac-${arch}.zip`);
  rmSync(zip, { force: true });
  // As electron-builder's zip: the .app at the top, links and signature kept.
  execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', app, zip]);
  made.push(zip);
} else if (process.platform === 'win32') {
  const exe = path.join(releaseDir, 'MiniVault.exe');
  if (!existsSync(exe)) throw new Error(`${exe} is missing: build with tauri.release.conf.json first`);
  const git = path.join(root, 'build/git');
  if (!existsSync(path.join(git, 'cmd/git.exe'))) throw new Error('build/git is missing: run `node scripts/prune-git.mjs`');
  const folder = path.join(out, `win-${arch}-unpacked`);
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  cpSync(exe, path.join(folder, 'MiniVault.exe'));
  cpSync(git, path.join(folder, 'git'), { recursive: true });
  const zip = path.join(out, `MiniVault-${version}-win-${arch}.zip`);
  rmSync(zip, { force: true });
  // tar.exe ships with Windows 10 and later and writes zip files (-a picks the format by name).
  execFileSync(path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe'), ['-a', '-c', '-f', zip, '-C', folder, '.']);
  made.push(zip);
  // Microsoft's WebView2 bootstrapper for the installer (run there only when WebView2 is missing).
  // From Microsoft's own link; WEBVIEW2_SETUP can point at a copy instead.
  // Kept outside --out, so it is never published with the release files.
  const webview2 = process.env.WEBVIEW2_SETUP ?? path.join(tmpdir(), 'minivault-MicrosoftEdgeWebview2Setup.exe');
  if (!existsSync(webview2)) {
    const r = await fetch('https://go.microsoft.com/fwlink/p/?LinkId=2124703');
    if (!r.ok) throw new Error(`could not download the WebView2 bootstrapper: HTTP ${r.status}`);
    writeFileSync(webview2, Buffer.from(await r.arrayBuffer()));
  }
  // Only a file with a valid Authenticode signature from Microsoft goes into the installer.
  const check = `Import-Module Microsoft.PowerShell.Security; $s = Get-AuthenticodeSignature -LiteralPath $env:MV_WEBVIEW2; "$($s.Status)|$($s.SignerCertificate.Subject)"`;
  // Windows PowerShell started from PowerShell 7 (as CI does) inherits its PSModulePath and then
  // cannot find its own Security module, so it gets its default module path instead.
  const psEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => k.toLowerCase() !== 'psmodulepath'));
  const [status, subject = ''] = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], { env: { ...psEnv, MV_WEBVIEW2: webview2 }, encoding: 'utf8' }).trim().split('|');
  console.log(`WebView2 bootstrapper: ${status}, ${subject}`);
  if (status !== 'Valid' || !/(^|,\s*)O=Microsoft Corporation(,|$)/.test(subject)) {
    // A downloaded copy is removed so the next build downloads it again; a copy named in WEBVIEW2_SETUP is left alone.
    if (!process.env.WEBVIEW2_SETUP) rmSync(webview2, { force: true });
    throw new Error(`the WebView2 bootstrapper is not signed by Microsoft (${status}, ${subject || 'no signer'})`);
  }
  const iscc = process.env.ISCC ?? path.join(process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)', 'Inno Setup 6', 'ISCC.exe');
  execFileSync(iscc, ['/Q', `/DWebView2Setup=${webview2}`, `/DAppVersion=${version}`, `/DFileVersion=${version.split('-')[0]}`, `/DArch=${arch}`, `/DAppFiles=${folder}`, `/DOutputDir=${out}`, path.join(root, 'build/installer/minivault.iss')], { stdio: 'inherit' });
  made.push(path.join(out, `MiniVault-${version}-win-${arch}-setup.exe`));
} else {
  throw new Error('MiniVault is built for macOS and Windows only');
}

// "<sha256>  <name>" lines, as sha256sum writes them and 1.x reads them (parseChecksums).
const sums = made.map((f) => `${createHash('sha256').update(readFileSync(f)).digest('hex')}  ${path.basename(f)}`);
writeFileSync(path.join(out, 'SHA256SUMS'), sums.join('\n') + '\n');
console.log(`packed in ${out}:\n${readdirSync(out).join('\n')}`);
