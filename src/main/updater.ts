// Self-update in the main process: checks GitHub Releases, downloads and verifies the zip for
// this system, unpacks it next to the installed app and hands over to a small script that
// swaps the folders once MiniVault has quit. A copy installed with the Windows installer is
// updated by running the next installer silently instead.
import { app } from 'electron';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  checkForUpdate,
  downloadVerified,
  fetchText,
  foreignEntries,
  macInstallScript,
  parseChecksums,
  parseNotes,
  UpdateError,
  windowsInstallScript,
  windowsSetupArgs,
  type UpdatePlan,
} from '../core/update.ts';
import type { MessageKey } from '../i18n/index.ts';
import type { UpdateProgress, UpdateView } from '../shared/api.ts';

const run = promisify(execFile);

/** Where releases are read from. Overridable for tests: MINIVAULT_UPDATE_API. */
export const UPDATE_API = process.env.MINIVAULT_UPDATE_API ?? 'https://api.github.com/repos/Olsn-Dev/minivault';

let plan: UpdatePlan | null = null;
let progress: UpdateProgress = { phase: 'idle', received: 0, total: 0 };

/** Where the app is installed, and whether we can replace it ourselves. */
function installTarget(): { dir: string; kind: 'win' | 'winSetup' | 'mac' } | { blocked: MessageKey } {
  if (!app.isPackaged && process.env.MINIVAULT_UPDATE_ALLOW_DEV !== '1') return { blocked: 'update.blockedDev' };
  if (process.platform === 'win32') {
    const dir = path.dirname(process.execPath);
    if (!canWrite(dir)) return { blocked: 'update.blockedPermission' };
    // Installed with the installer (it leaves its uninstaller next to the app): update with the
    // next installer, so Windows' list of apps shows the right version.
    return { dir, kind: installedWithSetup(dir) ? 'winSetup' : 'win' };
  }
  if (process.platform === 'darwin') {
    const bundle = path.resolve(process.execPath, '..', '..', '..');
    if (!bundle.endsWith('.app')) return { blocked: 'update.blockedDev' };
    // Started straight from Downloads without moving the app: macOS runs it from a
    // read-only copy ("App Translocation"), which cannot be replaced.
    if (bundle.includes('/AppTranslocation/')) return { blocked: 'update.blockedTranslocated' };
    return canWrite(bundle) ? { dir: bundle, kind: 'mac' } : { blocked: 'update.blockedPermission' };
  }
  return { blocked: 'update.blockedPlatform' };
}

function installedWithSetup(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'unins000.exe'));
}

function canWrite(dir: string): boolean {
  try {
    fs.accessSync(dir, fs.constants.W_OK);
    fs.accessSync(path.dirname(dir), fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

async function toView(p: UpdatePlan): Promise<UpdateView> {
  const target = installTarget();
  let blocked: MessageKey | undefined = 'blocked' in target ? target.blocked : undefined;
  if (!blocked && (!p.asset || !p.checksums)) blocked = 'update.blockedNoAsset';
  const releases = [];
  for (const r of p.newer) {
    // Release notes are written in English only, like everything else on GitHub.
    releases.push({ version: r.version, date: r.date, notes: parseNotes(r.notes) });
  }
  return {
    current: p.current,
    version: p.latest.version,
    pageUrl: p.latest.pageUrl,
    size: p.asset?.size ?? 0,
    releases,
    canInstall: !blocked,
    blocked,
  };
}

export async function checkUpdate(token: string | null, beta = false): Promise<UpdateView | null> {
  plan = await checkForUpdate({
    apiBase: UPDATE_API,
    current: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    installer: process.platform === 'win32' && installedWithSetup(path.dirname(process.execPath)),
    token,
    beta,
  });
  return plan ? toView(plan) : null;
}

export function updateProgress(): UpdateProgress {
  return progress;
}

/** Downloads, verifies and unpacks the update, then quits so the script can swap the app. */
export async function installUpdate(): Promise<void> {
  if (!plan?.asset || !plan.checksums) throw new UpdateError('noAsset', 'no update for this system');
  if (progress.phase === 'downloading' || progress.phase === 'installing') return;
  const target = installTarget();
  if ('blocked' in target) throw new UpdateError('noAsset', target.blocked);
  const { asset, checksums } = plan;

  try {
    progress = { phase: 'downloading', received: 0, total: asset.size };
    const sums = parseChecksums(await fetchText(checksums.url));
    const expected = sums.get(asset.name);
    if (!expected) throw new UpdateError('checksum', `${asset.name} missing in SHA256SUMS`);
    const zip = path.join(app.getPath('userData'), 'updates', asset.name);
    await downloadVerified({
      asset,
      expectedSha256: expected,
      dest: zip,
      onProgress: (received, total) => (progress = { phase: 'downloading', received, total }),
    });

    progress = { ...progress, phase: 'installing' };
    const scriptDir = path.join(app.getPath('userData'), 'updates');
    if (target.kind === 'winSetup') {
      await startSetupUpdate(zip);
      // The installer waits until MiniVault has quit, and starts it again when it is done.
      setTimeout(() => app.quit(), 300);
      return;
    }
    if (target.kind === 'win') {
      const staging = `${target.dir}.update`;
      await fsp.rm(staging, { recursive: true, force: true });
      await fsp.mkdir(staging, { recursive: true });
      // tar.exe ships with Windows 10 (1803) and later and can read zip files.
      const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
      await run(tar, ['-xf', zip, '-C', staging]).catch((e) => {
        throw new UpdateError('unpack', (e as Error).message);
      });
      const exe = path.basename(process.execPath);
      const newDir = findDirWith(staging, exe);
      if (!newDir) throw new UpdateError('unpack', `${exe} not found in the update`);
      const extra = foreignEntries(fs.readdirSync(target.dir), fs.readdirSync(newDir));
      if (extra.length > 0) {
        await fsp.rm(staging, { recursive: true, force: true });
        throw new UpdateError('folder', extra.slice(0, 5).join(', '));
      }
      const script = path.join(scriptDir, 'install-update.ps1');
      await fsp.writeFile(script, windowsInstallScript());
      spawn(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-WindowStyle', 'Hidden', '-File', script,
          '-AppPid', String(process.pid), '-NewDir', newDir, '-AppDir', target.dir, '-Exe', exe, '-Staging', staging],
        { detached: true, stdio: 'ignore', windowsHide: true },
      ).unref();
    } else {
      const staging = path.join(path.dirname(target.dir), '.MiniVault-update');
      await fsp.rm(staging, { recursive: true, force: true });
      await fsp.mkdir(staging, { recursive: true });
      await run('/usr/bin/ditto', ['-x', '-k', zip, staging]).catch((e) => {
        throw new UpdateError('unpack', (e as Error).message);
      });
      const newApp = path.join(staging, path.basename(target.dir));
      if (!fs.existsSync(path.join(newApp, 'Contents', 'MacOS'))) throw new UpdateError('unpack', `${path.basename(target.dir)} not found in the update`);
      const script = path.join(scriptDir, 'install-update.sh');
      await fsp.writeFile(script, macInstallScript(), { mode: 0o755 });
      spawn('/bin/sh', [script, String(process.pid), newApp, target.dir], { detached: true, stdio: 'ignore' }).unref();
    }
    await fsp.rm(zip, { force: true });
    // Give the UI a moment to show "restarting", then quit; the script takes over.
    setTimeout(() => app.quit(), 600);
  } catch (e) {
    progress = { phase: 'error', received: 0, total: 0 };
    throw e;
  }
}

function findDirWith(root: string, file: string): string | null {
  if (fs.existsSync(path.join(root, file))) return root;
  for (const d of fs.readdirSync(root, { withFileTypes: true })) {
    if (d.isDirectory() && fs.existsSync(path.join(root, d.name, file))) return path.join(root, d.name);
  }
  return null;
}

/**
 * Starts the new installer for an installed copy and returns once it is running, so the app can
 * quit. Throws (and the app stays open) if the installer does not start: better than closing and
 * never coming back. The installer writes its log next to it in the updates folder.
 */
export async function startSetupUpdate(setup: string): Promise<void> {
  const log = path.join(path.dirname(setup), 'install.log');
  await fsp.rm(log, { force: true });
  const child = spawn(setup, windowsSetupArgs(process.pid, log), { detached: true, stdio: 'ignore' });
  let failure: string | null = null;
  child.on('error', (e) => (failure = e.message));
  child.on('exit', (code) => (failure ??= `installer quit early (exit code ${code})`));
  child.unref();
  // Inno Setup starts its log as soon as it runs; until then it is only unpacking itself.
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (failure) break;
    if (fs.existsSync(log)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new UpdateError('launch', failure ?? 'the installer did not start within 30 seconds');
}

/** Removes installers and logs left in the updates folder by an earlier update. */
export function cleanUpdates(): void {
  const dir = path.join(app.getPath('userData'), 'updates');
  // Later, so a just-finished installer has quit and its file is no longer in use.
  setTimeout(() => {
    if (progress.phase === 'downloading' || progress.phase === 'installing') return;
    let names: string[] = [];
    try {
      names = fs.readdirSync(dir);
    } catch {
      return;
    }
    for (const n of names.filter((x) => /-setup\.exe$|^install\.log$|^install-update\.ps1$/.test(x))) {
      fs.rm(path.join(dir, n), { force: true }, () => undefined);
    }
  }, 60_000).unref();
}
