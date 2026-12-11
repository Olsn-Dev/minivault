// Self-update: finds newer releases on GitHub, downloads the zip for this system,
// checks its SHA-256 checksum and builds the small script that swaps the app folder
// after MiniVault has quit. No Electron imports here, so it can be tested with plain Node.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export interface ReleaseAsset {
  name: string;
  url: string;
  size: number;
}

export interface ReleaseInfo {
  version: string;
  tag: string;
  date: string;
  pageUrl: string;
  /** Release notes in English (the GitHub release text). */
  notes: string;
  assets: ReleaseAsset[];
}

export interface UpdatePlan {
  current: string;
  latest: ReleaseInfo;
  /** All releases newer than the current version, newest first. */
  newer: ReleaseInfo[];
  /** Zip for this system, if the release has one. */
  asset?: ReleaseAsset;
  checksums?: ReleaseAsset;
}

export class UpdateError extends Error {
  readonly code: 'network' | 'http' | 'noAsset' | 'checksum' | 'unpack' | 'folder' | 'launch';
  constructor(code: UpdateError['code'], message: string) {
    super(message);
    this.name = 'UpdateError';
    this.code = code;
  }
}

// ---------- Versions ----------

/** Parses "v1.2.3" or "1.2.3" (a pre-release suffix such as "-beta.1" is left out here). */
export function parseVersion(v: string): [number, number, number] | null {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(v.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** The pre-release part of a version ("2.0.0-beta.1" gives ["beta", "1"]), empty for a normal release. */
export function preRelease(v: string): string[] {
  const m = /^v?\d+\.\d+\.\d+-([0-9A-Za-z.-]+)/.exec(v.trim());
  return m ? m[1].split('.') : [];
}

/**
 * >0 if a is newer than b, <0 if older, 0 if equal or unparseable. Follows semver:
 * 2.0.0-beta.1 < 2.0.0-beta.2 < 2.0.0, and parts of a pre-release compare as numbers when both are numbers.
 */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] - y[i];
  const pa = preRelease(a);
  const pb = preRelease(b);
  if (!pa.length || !pb.length) return pb.length - pa.length;
  for (let i = 0; i < Math.min(pa.length, pb.length); i++) {
    const na = /^\d+$/.test(pa[i]);
    const nb = /^\d+$/.test(pb[i]);
    if (na && nb) {
      if (Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) - Number(pb[i]);
    } else if (na !== nb) {
      return na ? -1 : 1;
    } else if (pa[i] !== pb[i]) {
      return pa[i] < pb[i] ? -1 : 1;
    }
  }
  return pa.length - pb.length;
}

/**
 * File name of the release file for this system: the zip built by electron-builder
 * (`MiniVault-${version}-${os}-${arch}.zip`), or with `installer` the Windows installer
 * (`MiniVault-${version}-win-${arch}-setup.exe`) for copies that were installed with it.
 */
export function assetName(version: string, platform: NodeJS.Platform, arch: string, installer = false): string | null {
  const os = platform === 'win32' ? 'win' : platform === 'darwin' ? 'mac' : null;
  if (!os || (arch !== 'x64' && arch !== 'arm64')) return null;
  if (installer) return os === 'win' ? `MiniVault-${version}-win-${arch}-setup.exe` : null;
  return `MiniVault-${version}-${os}-${arch}.zip`;
}

// ---------- GitHub releases ----------

interface GhRelease {
  tag_name: string;
  name: string | null;
  body: string | null;
  html_url: string;
  published_at: string | null;
  draft: boolean;
  prerelease: boolean;
  assets: { name: string; browser_download_url: string; size: number }[];
}

/**
 * Reads the releases of the MiniVault repository and returns what to install, or null if
 * this version is the newest. `apiBase` is e.g. https://api.github.com/repos/Olsn-Dev/minivault.
 */
export async function checkForUpdate(opts: {
  apiBase: string;
  current: string;
  platform: NodeJS.Platform;
  arch: string;
  /** This copy was installed with the Windows installer, so update it with the next one. */
  installer?: boolean;
  /** Also offer pre-releases (beta versions); off unless the person chose it in Settings. */
  beta?: boolean;
  token?: string | null;
  fetchImpl?: typeof fetch;
}): Promise<UpdatePlan | null> {
  const f = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await f(`${opts.apiBase}/releases?per_page=30`, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'MiniVault',
        ...(opts.token ? { Authorization: `Bearer ${opts.token}` } : {}),
      },
      signal: AbortSignal.timeout(20_000),
    });
  } catch (e) {
    throw new UpdateError('network', (e as Error).message);
  }
  // A revoked or expired token must not block update checks: retry without it.
  if (res.status === 401 && opts.token) return checkForUpdate({ ...opts, token: null });
  if (!res.ok) throw new UpdateError('http', `HTTP ${res.status}`);
  const list = (await res.json()) as GhRelease[];

  const releases: ReleaseInfo[] = list
    .filter((r) => !r.draft && (!r.prerelease || opts.beta) && parseVersion(r.tag_name))
    .map((r) => ({
      version: r.tag_name.replace(/^v/, ''),
      tag: r.tag_name,
      date: r.published_at ?? '',
      pageUrl: r.html_url,
      notes: (r.body ?? '').trim(),
      assets: r.assets.map((a) => ({ name: a.name, url: a.browser_download_url, size: a.size })),
    }))
    .sort((a, b) => compareVersions(b.version, a.version));

  let newer = releases.filter((r) => compareVersions(r.version, opts.current) > 0);
  // A beta may be built for some systems only: then offer the newest release that has a file for
  // this one, so nobody is stuck on a beta they cannot install while a newer normal release exists.
  if (opts.beta) {
    const has = (r: ReleaseInfo) => r.assets.some((a) => a.name === assetName(r.version, opts.platform, opts.arch, opts.installer));
    const first = newer.findIndex(has);
    newer = first < 0 ? newer.filter((r) => !preRelease(r.version).length) : newer.slice(first);
  }
  if (newer.length === 0) return null;
  const latest = newer[0];
  const name = assetName(latest.version, opts.platform, opts.arch, opts.installer);
  return {
    current: opts.current,
    latest,
    newer,
    asset: latest.assets.find((a) => a.name === name),
    checksums: latest.assets.find((a) => a.name === 'SHA256SUMS'),
  };
}

/** Downloads a small text asset (checksums, translated notes). */
export async function fetchText(url: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  let res: Response;
  try {
    res = await fetchImpl(url, { headers: { 'User-Agent': 'MiniVault' }, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    throw new UpdateError('network', (e as Error).message);
  }
  if (!res.ok) throw new UpdateError('http', `HTTP ${res.status}`);
  return res.text();
}

/** Parses `sha256sum` output: "<hex>  <file name>" per line. */
export function parseChecksums(text: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of text.split(/\r?\n/)) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/i.exec(line.trim());
    if (m) map.set(m[2].trim(), m[1].toLowerCase());
  }
  return map;
}

/**
 * Downloads `asset` to `dest` and verifies it against the SHA-256 from SHA256SUMS.
 * The file is written to `dest.part` first and only renamed when the checksum matches.
 */
export async function downloadVerified(opts: {
  asset: ReleaseAsset;
  expectedSha256: string;
  dest: string;
  onProgress?: (received: number, total: number) => void;
  fetchImpl?: typeof fetch;
  signal?: AbortSignal;
}): Promise<void> {
  const f = opts.fetchImpl ?? fetch;
  const part = `${opts.dest}.part`;
  await fsp.mkdir(path.dirname(opts.dest), { recursive: true });
  let res: Response;
  try {
    res = await f(opts.asset.url, { headers: { 'User-Agent': 'MiniVault' }, signal: opts.signal });
  } catch (e) {
    throw new UpdateError('network', (e as Error).message);
  }
  if (!res.ok || !res.body) throw new UpdateError('http', `HTTP ${res.status}`);
  const total = Number(res.headers.get('content-length')) || opts.asset.size;
  const hash = createHash('sha256');
  const out = fs.createWriteStream(part);
  let received = 0;
  try {
    for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
      hash.update(chunk);
      received += chunk.length;
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      opts.onProgress?.(received, total);
    }
  } catch (e) {
    out.destroy();
    await fsp.rm(part, { force: true });
    throw new UpdateError('network', (e as Error).message);
  }
  await new Promise<void>((resolve, reject) => out.end((err?: Error | null) => (err ? reject(err) : resolve())));
  const actual = hash.digest('hex');
  if (actual !== opts.expectedSha256.toLowerCase()) {
    await fsp.rm(part, { force: true });
    throw new UpdateError('checksum', `expected ${opts.expectedSha256}, got ${actual}`);
  }
  await fsp.rename(part, opts.dest);
}

// ---------- Release notes ----------

export type NoteBlock = { kind: 'heading' | 'item' | 'text'; text: string };

/** Everything after this line in a release text (download help) is not shown in the app. */
export const NOTES_END = '<!-- end of notes -->';

/** Turns the simple Markdown used in CHANGELOG.md into blocks the UI renders as plain text. */
export function parseNotes(md: string): NoteBlock[] {
  const clean = (s: string) =>
    s
      .replace(/\*\*(.+?)\*\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
      .trim();
  const blocks: NoteBlock[] = [];
  for (const raw of md.split(/\r?\n/)) {
    if (raw.trim() === NOTES_END) break;
    const line = raw.trimEnd();
    if (!line.trim() || /^<!--/.test(line.trim())) continue;
    const h = /^#{1,6}\s+(.*)$/.exec(line);
    const li = /^\s*[-*]\s+(.*)$/.exec(line);
    if (h) blocks.push({ kind: 'heading', text: clean(h[1]) });
    else if (li) blocks.push({ kind: 'item', text: clean(li[1]) });
    else if (blocks.length && blocks[blocks.length - 1].kind === 'item' && /^\s{2,}/.test(raw)) blocks[blocks.length - 1].text += ` ${clean(line)}`;
    else blocks.push({ kind: 'text', text: clean(line) });
  }
  return blocks;
}

/** Extracts the section for `version` from CHANGELOG.md (used when publishing a release). */
export function changelogSection(changelog: string, version: string): string | null {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((l) => new RegExp(`^## \\[${version.replace(/\./g, '\\.')}\\]`).test(l));
  if (start < 0) return null;
  let end = lines.findIndex((l, i) => i > start && /^## /.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end).join('\n').trim();
}

// ---------- Install scripts ----------

/**
 * Files in the installed app folder that the new version does not have. The Windows update
 * replaces the whole folder, so it refuses when the folder holds anything else (for example
 * when the zip was unpacked straight onto the Desktop).
 */
export function foreignEntries(installed: string[], incoming: string[]): string[] {
  const known = new Set(incoming.map((x) => x.toLowerCase()));
  const harmless = /^(debug\.log|.*\.tmp|thumbs\.db|desktop\.ini)$/i;
  return installed.filter((x) => !known.has(x.toLowerCase()) && !harmless.test(x));
}


/**
 * PowerShell script for Windows: waits until MiniVault has quit, moves the old app folder
 * aside, moves the new one in, starts it, and deletes the old copy. If anything fails, the
 * old folder is put back and started again, so the user is never left without an app.
 */
export function windowsInstallScript(): string {
  return `param([int]$AppPid, [string]$NewDir, [string]$AppDir, [string]$Exe, [string]$Staging = "", [string]$Launch = "")
$ErrorActionPreference = "Stop"
$log = Join-Path $env:TEMP "minivault-update.log"
function Log($m) { Add-Content -Path $log -Value ("{0}  {1}" -f (Get-Date -Format s), $m) }
function Start-App($dir) {
  if ($Launch) { & $Launch $dir } else { Start-Process -FilePath (Join-Path $dir $Exe) }
}
Log "update: waiting for $AppPid"
try { Wait-Process -Id $AppPid -Timeout 60 -ErrorAction SilentlyContinue } catch {}
Start-Sleep -Milliseconds 500
$backup = "$AppDir.old"
if (Test-Path $backup) { Remove-Item $backup -Recurse -Force }
$moved = $false
for ($i = 0; $i -lt 20 -and -not $moved; $i++) {
  try { Move-Item -LiteralPath $AppDir -Destination $backup; $moved = $true }
  catch { Log "retry move old: $($_.Exception.Message)"; Start-Sleep -Milliseconds 500 }
}
if (-not $moved) { Log "could not move old app folder"; Start-App $AppDir; exit 1 }
try {
  Move-Item -LiteralPath $NewDir -Destination $AppDir
} catch {
  Log "could not move new app folder: $($_.Exception.Message)"
  Move-Item -LiteralPath $backup -Destination $AppDir
  Start-App $AppDir
  exit 1
}
Start-App $AppDir
Start-Sleep -Seconds 2
try { Remove-Item $backup -Recurse -Force } catch { Log "old copy left at $backup" }
if ($Staging -and (Test-Path $Staging)) { try { Remove-Item $Staging -Recurse -Force } catch {} }
Log "update: done"
`;
}

/**
 * Arguments for an installed copy's update: the new installer runs silently, waits until the
 * app (pid) has quit, closes any MiniVault process still holding a file, writes a log, and starts
 * MiniVault again when it is done (see build/installer/minivault.iss). No script in between:
 * the app starts the installer itself.
 */
export function windowsSetupArgs(pid: number, logFile: string): string[] {
  return [
    '/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/NOCANCEL', '/SP-',
    '/CLOSEAPPLICATIONS', '/FORCECLOSEAPPLICATIONS',
    '/update=1', `/waitpid=${pid}`, `/LOG=${logFile}`,
  ];
}

/** Shell script for macOS: same steps as the Windows script, for MiniVault.app. */
export function macInstallScript(): string {
  return `#!/bin/sh
# args: <pid> <new .app> <installed .app> [launch command]
APP_PID="$1"; NEW="$2"; APP="$3"; LAUNCH="\${4:-open}"
STAGING="$(dirname "$NEW")"
LOG="\${TMPDIR:-/tmp}/minivault-update.log"
log() { echo "$(date '+%Y-%m-%dT%H:%M:%S')  $*" >> "$LOG"; }
log "update: waiting for $APP_PID"
i=0
while kill -0 "$APP_PID" 2>/dev/null && [ $i -lt 120 ]; do sleep 0.5; i=$((i+1)); done
BACKUP="$APP.old"
rm -rf "$BACKUP"
if ! mv "$APP" "$BACKUP"; then log "could not move old app"; $LAUNCH "$APP"; exit 1; fi
if ! mv "$NEW" "$APP"; then
  log "could not move new app"
  mv "$BACKUP" "$APP"; $LAUNCH "$APP"; exit 1
fi
xattr -dr com.apple.quarantine "$APP" 2>/dev/null
$LAUNCH "$APP"
sleep 2
rm -rf "$BACKUP"
rmdir "$STAGING" 2>/dev/null
log "update: done"
`;
}
