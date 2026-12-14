// MiniVault core: check-out, check-in, locks, history and revisions on top of
// Git + Git LFS. No UI code here, so everything can be tested automatically.
//
// Safety rules this code follows:
//  * Local changes are never overwritten unless the caller explicitly allows it
//    (and then a backup copy is always made first).
//  * A lock is released only after the upload (git push incl. LFS) has succeeded.
//    What to unlock is stored in a journal in .git/minivault/, so an interrupted
//    check-in can be resumed, even after a restart.
//
// Errors are thrown as VaultError with a message key (see src/i18n) so that the
// UI can show them in the user's language.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { git, GitError, isTransientError, looksLikeNetworkError, retryRefRace, retryTransient, type GitContext, type RunResult } from './git.ts';
import { t, type MessageKey, type Params } from '../i18n/index.ts';
import type { ExportRow } from './export.ts';
import { createHash } from 'node:crypto';
import { kindOf, readSolidWorks, type SwReference } from './solidworks.ts';
import { buildStructure, type StructureIndex } from './structure.ts';
import { formatBytes, sizeLevel } from './limits.ts';
import { Notes, NotesError, reviewState, SUMMARY_VERSION, type FileSummary, type CommentImage, type FileRequest, type Presence, type Board, type BoardSettings, type Change, type ChangeStatus, type Note, type Review } from './notes.ts';
import { PROP_REVISION, PROP_VERSION, versionLabel } from './labels.ts';
import { AGENT_ERRORS, AGENT_NAME, copyObjectsToDrive, driveAgentCommand, localObjects, type DriveAgentConfig, type DriveClient, type StorageSetting } from './drive.ts';

export const LOCKABLE_EXTENSIONS = ['sldprt', 'sldasm', 'slddrw', 'step', 'stp', 'pdf'];
export const REMOTE = 'origin';
export const BRANCH = 'main';
const UPSTREAM = `${REMOTE}/${BRANCH}`;

export type LockState = 'available' | 'locked-by-me' | 'locked-by-other';

export interface LockInfo {
  id: string;
  path: string;
  owner: string;
  lockedAt: string;
}

export interface FileEntry {
  path: string;
  lockable: boolean;
  /** false = new file that has not been checked in yet. */
  tracked: boolean;
  /** false = the file is in a folder that has not been downloaded (selective download). */
  inWorkspace: boolean;
  lockState: LockState;
  lock?: LockInfo;
  /** Changed locally compared with the last downloaded version (or a new file). */
  modified: boolean;
  /** There is a newer version on the server. */
  newerOnServer: boolean;
  /** Checked in locally but not uploaded yet. */
  pendingUpload: boolean;
  /** Latest released revision, e.g. "B". */
  revision?: string;
  /** The file has been changed since its latest revision was released (work towards the next one). */
  changedSinceRevision?: boolean;
  /** Size in bytes of the file on this computer (files in the workspace only). */
  size?: number;
  /** Check-ins since the latest released revision (or since the file was added, if never released). */
  version?: number;
  /** Content id (Git blob) of the version on the server. */
  blob?: string;
}

export interface VaultStatus {
  files: FileEntry[];
  ahead: number;
  behind: number;
  pending: Journal | null;
  folders: string[] | null;
  /** This computer only views the vault and downloads no files (see setViewOnly). */
  viewOnly: boolean;
  /** Combining own check-ins with the server version was interrupted and left unfinished (see repair). */
  interrupted: boolean;
}

export interface Journal {
  /** Files to unlock once the upload has succeeded. */
  unlock: string[];
  /** Revision tags to upload together with the commits (revisions of moved files). */
  tags?: string[];
  startedAt: string;
}

export type GetLatestResult =
  | { ok: true; updated: string[]; backupDir?: string }
  | { ok: false; reason: 'local-changes'; conflicts: string[] }
  | { ok: false; reason: 'files-in-use'; inUse: string[] };

/** Files whose version and revision could not be written into the file (see PropertyWriter). */
export type PropertyProblem = { path: string; error: string };

export type CheckinResult =
  | {
      status: 'done';
      commit?: string;
      propertyProblems?: PropertyProblem[];
      /**
       * Uploaded, but changed again on this computer afterwards (e.g. saved by SolidWorks when it
       * was closed), so these stay checked out by me with the newer changes (#11).
       */
      changedAgain?: string[];
    }
  | { status: 'pending'; uploaded: boolean; error: VaultError };

/**
 * Writes custom properties into SolidWorks files (done through SolidWorks itself, see
 * src/main/solidworks-bridge.ts). Gets absolute paths; returns an error text for each file that
 * could not be written. Files that were written are saved in place.
 */
export type PropertyWriter = (files: { file: string; properties: Record<string, string> }[]) => Promise<{ file: string; error?: string }[]>;

/** What a SolidWorks file held in one version (for comparing versions). */
export interface VersionInfo {
  readable: boolean;
  references: SwReference[];
  properties: Record<string, string>;
  preview?: Buffer;
  size: number;
}

export interface CheckoutResult {
  locked: string[];
  failed: { path: string; owner?: string; error: VaultError }[];
  /** Set if getting the latest version was stopped by local changes or open files. */
  blocked?: Exclude<GetLatestResult, { ok: true }>;
}

export interface HistoryEntry {
  commit: string;
  author: string;
  date: string;
  message: string;
  revisions: string[];
  /** Where the file was in this version (differs from today's path if it was moved). */
  path: string;
  /** The version as shown, e.g. "B.2" (see versionLabel). */
  label: string;
  /** Only moved in this version; the content did not change. */
  moved?: boolean;
}

/** One entry in the activity list: a check-in (or move, delete, new folder) or a released revision. */
export interface ActivityEntry {
  kind: 'commit' | 'release';
  date: string;
  author: string;
  message: string;
  /** Commits: the files and what happened to each. Releases: the one file. */
  files: { path: string; change: 'added' | 'changed' | 'deleted' | 'moved'; from?: string }[];
  revision?: string;
  commit: string;
}

/** How much this vault uses of the Git LFS storage on GitHub, and of the disk on this computer. */
export interface StorageUsage {
  /** Every version of every file in Git LFS, each counted once (what GitHub counts as storage). */
  lfsBytes: number;
  /** Number of stored versions. */
  versions: number;
  /** The files that use the most storage, with all their versions. Largest first. */
  files: { path: string; bytes: number; versions: number }[];
  /** Copies of Git LFS files on this computer. */
  localBytes: number;
  /** Local intermediate versions on this computer. */
  snapshotBytes: number;
}

/** An intermediate version saved on this computer only (never uploaded). */
export interface Snapshot {
  id: string;
  date: string;
  note: string;
  files: { path: string; size: number }[];
}

interface SwCacheEntry {
  key: string;
  readable: boolean;
  references: SwReference[];
  preview: boolean;
  properties?: Record<string, string>;
  /** Cache format; entries without it are read again (older ones have no properties). */
  v?: number;
}

const SW_CACHE_VERSION = 3; // 3: only the components placed in the assembly itself

export class VaultError extends Error {
  readonly key: MessageKey;
  readonly params: Params;
  constructor(key: MessageKey, params: Params = {}) {
    super(t('en', key, params));
    this.name = 'VaultError';
    this.key = key;
    this.params = params;
  }
}

export function isLockable(p: string): boolean {
  const ext = path.extname(p).slice(1).toLowerCase();
  return LOCKABLE_EXTENSIONS.includes(ext);
}

/** Case-insensitive glob, e.g. *.[sS][lL][dD][pP][rR][tT]. */
function ciGlob(ext: string): string {
  return '*.' + [...ext].map((c) => `[${c.toLowerCase()}${c.toUpperCase()}]`).join('');
}

export function gitattributesContent(): string {
  const lines = LOCKABLE_EXTENSIONS.map((e) => `${ciGlob(e)} filter=lfs diff=lfs merge=lfs -text lockable`);
  return `# Created by MiniVault. Lockable CAD files are stored in Git LFS.\n${lines.join('\n')}\n`;
}

export const GITIGNORE_CONTENT = `# Created by MiniVault
~$*
*.tmp
.DS_Store
Thumbs.db
desktop.ini
`;

// ---------- Revision tags ----------

/** Revision letters following common drawing practice: I, O, Q, S, X and Z are skipped. */
const REV_LETTERS = 'ABCDEFGHJKLMNPRTUVWY'.split('');

function revIndex(r: string): number {
  return [...r].reduce((acc, c) => acc * REV_LETTERS.length + REV_LETTERS.indexOf(c) + 1, 0);
}

export function nextRevision(existing: string[]): string {
  if (existing.length === 0) return REV_LETTERS[0];
  const max = Math.max(...existing.map(revIndex));
  let n = max + 1;
  let out = '';
  while (n > 0) {
    n -= 1;
    out = REV_LETTERS[n % REV_LETTERS.length] + out;
    n = Math.floor(n / REV_LETTERS.length);
  }
  return out;
}

function encodePathForRef(p: string): string {
  return [...Buffer.from(p, 'utf8')]
    .map((b) => {
      const c = String.fromCharCode(b);
      return /[A-Za-z0-9_-]/.test(c) ? c : '%' + b.toString(16).toUpperCase().padStart(2, '0');
    })
    .join('');
}

export function revisionTag(p: string, letter: string): string {
  return `rev/${encodePathForRef(p)}/${letter}`;
}

function parseRevisionTag(ref: string): { path: string; letter: string } | null {
  const m = ref.match(/^(?:refs\/tags\/)?rev\/([^/]+)\/([A-Z]+)$/);
  if (!m) return null;
  return { path: decodeURIComponent(m[1]), letter: m[2] };
}

// ---------- Helpers ----------

/** Hidden file that keeps an empty folder in Git. */
export const KEEP_FILE = '.keep';

/**
 * Cleans a folder path typed by the user: forward slashes, no empty, "." or ".." parts and no
 * characters Windows does not allow. '' = the top folder; null = not a valid name.
 */
export function cleanFolder(input: string): string | null {
  const parts = input.replace(/\\/g, '/').split('/').map((x) => x.trim()).filter(Boolean);
  for (const p of parts) {
    if (p === '.' || p === '..' || p.startsWith('.git') || /[:*?"<>|\x00-\x1f]/.test(p) || /[. ]$/.test(p)) return null;
  }
  return parts.join('/');
}

function splitZ(s: string): string[] {
  return s.split('\0').filter((x) => x.length > 0);
}

async function exists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

/** Total size of the files in a folder (0 if it does not exist). */
async function dirSize(dir: string): Promise<number> {
  let total = 0;
  const entries = await fsp.readdir(dir, { withFileTypes: true, recursive: true }).catch(() => []);
  for (const e of entries) {
    if (e.isFile()) total += await fsp.stat(path.join(e.parentPath, e.name)).then((st) => st.size, () => 0);
  }
  return total;
}

/** A clear error when Git LFS failed because an object is missing in the Drive folder. */
function driveError(stderr: string): VaultError | null {
  const m = stderr.match(DRIVE_MISSING);
  if (m) return new VaultError('err.driveObjectMissing', { oid: m[1].slice(0, 12) });
  if (stderr.includes(AGENT_ERRORS.notSignedIn)) return new VaultError('err.driveNotSignedIn');
  if (stderr.includes(AGENT_ERRORS.full)) return new VaultError('err.driveFull');
  return null;
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

// ---------- Vault ----------

export interface VaultOptions extends GitContext {
  /** GitHub login of the signed-in user (compared with lock owners). */
  me: string;
  /** Tests only: wait before trying a lock again after a network hiccup (default 500 ms). */
  retryDelayMs?: number;
  /** Tests only: explicit LFS URL (derived automatically on GitHub). */
  lfsUrl?: string;
  /** Writes the version and revision into SolidWorks files at check-in and release. Off when not set. */
  writeProperties?: PropertyWriter;
  /** Makes a preview picture small enough to share in a file summary (see publishSummaries). */
  shrinkPreview?: (picture: Buffer) => Buffer | null;
  /**
   * File contents live in Google Drive instead of GitHub LFS (the vault's storage.json on the
   * board says so). Unset = GitHub LFS, exactly as before. See docs/drive-storage.md.
   */
  drive?: DriveAgentConfig;
  /**
   * How this computer reaches the Drive folder a vault's storage.json names (null = not
   * possible here). Given: the vault follows the board's choice when cloned and whenever
   * followStorage() is called.
   */
  storageFor?: (storage: StorageSetting) => DriveAgentConfig | null;
}

/** The transfer agent's settings file in .git (see drive-agent.ts). */
const DRIVE_CONFIG_FILE = 'minivault-drive.json';
/** Error text of the agent for an object that is not in the Drive folder. */
const DRIVE_MISSING = /MiniVault: object ([0-9a-f]{64}) is not in the vault's Google Drive folder/;

/** Previews larger than this are left out of file summaries. */
const MAX_SUMMARY_PREVIEW = 48 * 1024;
/** Patterns that keep only these two files in the working folder of a view-only vault. */
const VIEW_ONLY_PATTERNS = ['/.gitattributes', '/.gitignore'];

export class Vault {
  readonly dir: string;
  readonly opts: VaultOptions;
  private queue: Promise<unknown> = Promise.resolve();
  private busy = false;

  constructor(dir: string, opts: VaultOptions) {
    this.dir = dir;
    this.opts = opts;
  }

  // ----- Create / clone -----

  /**
   * Clones an existing vault. If the remote is empty it is initialized with
   * .gitattributes and .gitignore. `folders` = download only these folders.
   */
  static async clone(remoteUrl: string, dir: string, opts: VaultOptions, folders?: string[], viewOnly = false): Promise<Vault> {
    if ((await exists(dir)) && (await fsp.readdir(dir)).length > 0) {
      throw new VaultError('err.folderNotEmpty', { dir });
    }
    await fsp.mkdir(dir, { recursive: true });
    await git(['clone', '--no-checkout', '--origin', REMOTE, remoteUrl, '.'], dir, opts);
    const v = new Vault(dir, opts);
    await v.configure();

    const remoteHasMain = (await v.g(['rev-parse', '--verify', '--quiet', UPSTREAM], true)).exitCode === 0;
    if (!remoteHasMain) {
      await v.initializeEmpty();
      return v;
    }
    // A vault that keeps its files in Google Drive: set that up before any file is downloaded.
    if (opts.storageFor) await v.followStorage();
    if (viewOnly) {
      await v.g(['config', '--local', 'minivault.viewOnly', 'true']);
      await v.g(['sparse-checkout', 'set', '--no-cone', '--', ...VIEW_ONLY_PATTERNS]);
    } else if (folders) {
      // An empty list = only files in the root folder; more folders can be chosen later.
      await v.g(['sparse-checkout', 'set', '--cone', '--', ...folders]);
    }
    const co = await v.g(['checkout', '-B', BRANCH, '--track', UPSTREAM], true);
    if (co.exitCode !== 0) throw driveError(co.stderr) ?? new GitError(['checkout'], co.exitCode, co.stdout, co.stderr);
    await v.enforceReadOnly();
    return v;
  }

  /** Opens a vault that has already been cloned. */
  static async open(dir: string, opts: VaultOptions): Promise<Vault> {
    if (!(await exists(path.join(dir, '.git')))) throw new VaultError('err.notAVault', { dir });
    const v = new Vault(dir, opts);
    await v.configure();
    return v;
  }

  private async initializeEmpty(): Promise<void> {
    await this.g(['checkout', '--orphan', BRANCH], true);
    await fsp.writeFile(path.join(this.dir, '.gitattributes'), gitattributesContent());
    await fsp.writeFile(path.join(this.dir, '.gitignore'), GITIGNORE_CONTENT);
    await this.g(['add', '.gitattributes', '.gitignore']);
    await this.g(['commit', '-m', 'Initialize MiniVault vault']);
    await this.g(['push', '-u', REMOTE, `HEAD:refs/heads/${BRANCH}`]);
    await this.g(['branch', `--set-upstream-to=${UPSTREAM}`]);
  }

  /** Local settings that make the vault safe to use. Applied every time it is opened. */
  async configure(): Promise<void> {
    await this.g(['lfs', 'install', '--local', '--force']);
    const settings: [string, string][] = [
      ['lfs.setlockablereadonly', 'true'],
      ['lfs.locksverify', 'true'],
      ['core.longpaths', 'true'],
      ['core.autocrlf', 'false'],
      ['push.default', 'upstream'],
      ['rebase.autoStash', 'true'],
      ['fetch.prune', 'true'],
      // Fewer retries than the default (8) so that a network error is reported in reasonable time.
      ['lfs.transfer.maxretries', '3'],
    ];
    if (this.opts.lfsUrl) settings.push(['lfs.url', this.opts.lfsUrl]);
    for (const [k, v] of settings) await this.g(['config', '--local', k, v]);
    await this.configureStorage();
  }

  /**
   * Google Drive storage: Git LFS hands every upload and download to MiniVault's own transfer
   * agent (a standalone agent, so the GitHub LFS batch API is never called). Locks still go to
   * GitHub's LFS locks API. Without `drive` every trace of it is removed.
   */
  private async configureStorage(): Promise<void> {
    const cfgFile = path.join(this.dir, '.git', DRIVE_CONFIG_FILE);
    const key = `lfs.customtransfer.${AGENT_NAME}`;
    const drive = this.opts.drive;
    if (!drive) {
      if (!(await exists(cfgFile))) return;
      await this.g(['config', '--local', '--unset', 'lfs.standalonetransferagent'], true);
      await this.g(['config', '--local', '--remove-section', key], true);
      await fsp.rm(cfgFile, { force: true });
      return;
    }
    await fsp.writeFile(cfgFile, JSON.stringify(drive, null, 2) + '\n', { mode: 0o600 });
    const agent = driveAgentCommand();
    const q = (p: string) => `"${p.split(path.sep).join('/')}"`;
    const settings: [string, string][] = [
      [`${key}.path`, agent.path],
      [`${key}.args`, `${q(agent.script)} --config ${q(cfgFile)}`],
      [`${key}.concurrent`, 'true'],
      [`${key}.direction`, 'both'],
      ['lfs.standalonetransferagent', AGENT_NAME],
    ];
    for (const [k, v] of settings) await this.g(['config', '--local', k, v]);
  }

  /**
   * Follows the storage the board names (opts.storageFor decides how this computer reaches
   * it). `storage` = already read; otherwise the board is read (offline: the last download).
   * Returns true when this computer's setting changed.
   */
  async followStorage(storage?: StorageSetting): Promise<boolean> {
    if (!this.opts.storageFor) return false;
    const s = storage ?? (await this.notesApi.board()).storage;
    const want = s.kind === 'google-drive' ? this.opts.storageFor(s) : null;
    if (JSON.stringify(want ?? null) === JSON.stringify(this.opts.drive ?? null)) return false;
    await this.useStorage(want);
    return true;
  }

  /** Where this computer stores file contents now. */
  get storageKind(): 'github-lfs' | 'google-drive' {
    return this.opts.drive ? 'google-drive' : 'github-lfs';
  }

  /** Switches this computer to the vault's storage (null = GitHub LFS). */
  async useStorage(drive: DriveAgentConfig | null): Promise<void> {
    if (drive) this.opts.drive = drive;
    else delete this.opts.drive;
    await this.serial(() => this.configureStorage());
  }

  // ----- Queue: one operation at a time -----

  /** Runs operations in order, so that e.g. background refresh never collides with a check-in. */
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      this.busy = true;
      try {
        return await fn();
      } finally {
        this.busy = false;
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  get isBusy(): boolean {
    return this.busy;
  }

  private g(args: string[], allowFail = false): Promise<RunResult> {
    return git(args, this.dir, this.opts, { allowFail });
  }

  /** `git lfs lock/unlock …`, tried again on a transient network error (see retryTransient). */
  private async lfsLock(args: string[], allowFail = false): Promise<RunResult> {
    const r = await retryTransient(() => this.g(args, true), 3, this.opts.retryDelayMs ?? 500);
    if (r.exitCode !== 0 && !allowFail) throw new GitError(args, r.exitCode, r.stdout, r.stderr);
    return r;
  }

  // ----- Status -----

  async fetch(): Promise<void> {
    const args = ['fetch', REMOTE, '--tags', '--force'];
    const r = await retryRefRace(() => this.g(args, true));
    if (r.exitCode !== 0) throw new GitError(args, r.exitCode, r.stdout, r.stderr);
  }

  /** The LFS server address, e.g. https://github.com/org/repo.git/info/lfs */
  async lfsEndpoint(): Promise<string> {
    if (this.opts.lfsUrl) return this.opts.lfsUrl.replace(/\/+$/, '');
    const url = (await this.g(['remote', 'get-url', REMOTE])).stdout.trim().replace(/\/+$/, '');
    return (url.endsWith('.git') ? url : url + '.git') + '/info/lfs';
  }

  /**
   * All locks on the server. Calls the LFS API directly instead of `git lfs locks`,
   * because that command silently returns an empty list when the server does not
   * respond (which would make every file wrongly look available).
   */
  async locks(): Promise<LockInfo[]> {
    const endpoint = await this.lfsEndpoint();
    const headers: Record<string, string> = { Accept: 'application/vnd.git-lfs+json' };
    if (this.opts.auth) {
      headers.Authorization = 'Basic ' + Buffer.from(`x-access-token:${this.opts.auth.token}`).toString('base64');
    }
    const out: LockInfo[] = [];
    let cursor = '';
    for (let page = 0; page < 100; page++) {
      const url = `${endpoint}/locks?limit=100${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`;
      let res: Response;
      try {
        res = await fetch(url, { headers, signal: AbortSignal.timeout(20_000) });
      } catch (e) {
        throw new VaultError('err.serverUnreachable', { details: (e as Error).message });
      }
      if (!res.ok) throw new VaultError('err.locksHttp', { status: res.status });
      const body = (await res.json()) as {
        locks?: { id: string; path: string; owner?: { name: string }; locked_at: string }[];
        next_cursor?: string;
      };
      for (const l of body.locks ?? []) {
        out.push({ id: l.id, path: l.path, owner: l.owner?.name ?? '?', lockedAt: l.locked_at });
      }
      if (!body.next_cursor) break;
      cursor = body.next_cursor;
    }
    return out;
  }

  private async hasUpstream(): Promise<boolean> {
    return (await this.g(['rev-parse', '--verify', '--quiet', UPSTREAM], true)).exitCode === 0;
  }

  private async aheadBehind(): Promise<{ ahead: number; behind: number }> {
    if (!(await this.hasUpstream())) return { ahead: 0, behind: 0 };
    const r = await this.g(['rev-list', '--left-right', '--count', `HEAD...${UPSTREAM}`]);
    const [ahead, behind] = r.stdout.trim().split(/\s+/).map(Number);
    return { ahead, behind };
  }

  private async changedUpstream(): Promise<string[]> {
    if (!(await this.hasUpstream())) return [];
    const changed = splitZ((await this.g(['diff', '--name-only', '-z', `HEAD...${UPSTREAM}`])).stdout);
    const fetched = await this.fetchedAhead();
    return fetched.size ? changed.filter((p) => !fetched.has(p)) : changed;
  }

  /**
   * Files already brought up to the server version on their own (see `updateFiles`), while the
   * rest of the vault stays at the older version. They are staged in the index with exactly the
   * server's content and are unchanged on disk, so they count neither as changed nor as newer.
   */
  private async fetchedAhead(): Promise<Set<string>> {
    if (!(await this.hasUpstream())) return new Set();
    const staged = splitZ((await this.g(['diff', '--cached', '--name-only', '-z', 'HEAD'])).stdout);
    if (!staged.length) return new Set();
    const notServer = new Set(splitZ((await this.g(['diff', '--cached', '--name-only', '-z', UPSTREAM, '--', ...staged])).stdout));
    const onDisk = new Set(splitZ((await this.g(['diff', '--name-only', '-z', '--', ...staged])).stdout));
    return new Set(staged.filter((p) => !notServer.has(p) && !onDisk.has(p)));
  }

  /**
   * Puts files brought up to date on their own back to the vault's version before a rebase,
   * which needs a clean index. Their content is in the local LFS store, so nothing is downloaded,
   * and the rebase brings them to the server version again.
   */
  private async dropFetchedAhead(): Promise<void> {
    const fetched = [...(await this.fetchedAhead())];
    if (!fetched.length) return;
    const inHead = await this.blobs('HEAD', fetched);
    await this.g(['reset', '-q', '--', ...fetched]);
    for (const p of fetched) {
      if (inHead.has(p)) await this.forceRestore(p);
      else await fsp.rm(path.join(this.dir, p), { force: true });
    }
  }

  private async changedLocallyCommitted(): Promise<string[]> {
    if (!(await this.hasUpstream())) return [];
    return splitZ((await this.g(['diff', '--name-only', '-z', `${UPSTREAM}...HEAD`])).stdout);
  }

  /** Files changed in the working folder (including new, untracked files). */
  private async dirtyFiles(): Promise<{ modified: Set<string>; untracked: Set<string> }> {
    const r = await this.g(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const modified = new Set<string>();
    const untracked = new Set<string>();
    let staged = false;
    const parts = r.stdout.split('\0');
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (entry.length < 4) continue;
      const code = entry.slice(0, 2);
      const p = entry.slice(3);
      if (code === '??') untracked.add(p);
      else modified.add(p);
      if (code[0] !== ' ' && code[0] !== '?') staged = true;
      if (code[0] === 'R' || code[0] === 'C') i++; // the next part is the original name
    }
    if (staged) for (const p of await this.fetchedAhead()) modified.delete(p);
    return { modified, untracked };
  }

  private async revisions(): Promise<Map<string, { letter: string; commit: string }[]>> {
    const r = await this.g(['for-each-ref', '--format=%(refname)%00%(*objectname)%00%(objectname)', 'refs/tags/rev/']);
    const map = new Map<string, { letter: string; commit: string }[]>();
    for (const line of r.stdout.split('\n')) {
      if (!line) continue;
      const [ref, peeled, obj] = line.split('\0');
      const parsed = parseRevisionTag(ref);
      if (!parsed) continue;
      const list = map.get(parsed.path) ?? [];
      list.push({ letter: parsed.letter, commit: peeled || obj });
      map.set(parsed.path, list);
    }
    return map;
  }

  async readJournal(): Promise<Journal | null> {
    try {
      return JSON.parse(await fsp.readFile(this.journalPath(), 'utf8')) as Journal;
    } catch {
      return null;
    }
  }

  private journalPath(): string {
    return path.join(this.dir, '.git', 'minivault', 'pending.json');
  }

  private async writeJournal(j: Journal | null): Promise<void> {
    const p = this.journalPath();
    if (!j || (j.unlock.length === 0 && !j.tags?.length)) {
      await fsp.rm(p, { force: true });
      return;
    }
    await fsp.mkdir(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(j, null, 2));
    await fsp.rename(tmp, p);
  }

  async sparseFolders(): Promise<string[] | null> {
    if (await this.isViewOnly()) return [];
    const r = await this.g(['config', '--bool', 'core.sparseCheckout'], true);
    if (r.stdout.trim() !== 'true') return null;
    const list = await this.g(['sparse-checkout', 'list']);
    return list.stdout.split('\n').filter(Boolean);
  }

  /**
   * Full status. `remote` = read locks from the server (otherwise local only).
   * `fetch` = also download the latest commits (default: same as `remote`).
   */
  status(opts: { remote?: boolean; fetch?: boolean } = {}): Promise<VaultStatus> {
    return this.serial(() => this.statusInner(opts));
  }

  private async statusInner(opts: { remote?: boolean; fetch?: boolean } = {}): Promise<VaultStatus> {
    let locks: LockInfo[] = [];
    if (opts.remote !== false) {
      if (opts.fetch !== false) await this.fetch();
      // A view-only vault has no files to protect, so it simply follows the server.
      if ((await this.isViewOnly()) && (await this.hasUpstream())) await this.g(['merge', '--ff-only', UPSTREAM], true);
      locks = await this.locks();
      // Keep read-only flags in step with the locks (e.g. after someone force-unlocked my file).
      await this.enforceReadOnly(locks);
    }
    const lockByPath = new Map(locks.map((l) => [l.path, l]));

    const ls = await this.g(['ls-files', '-z', '-t']);
    const tracked = splitZ(ls.stdout).map((e) => ({ tag: e[0], path: e.slice(2) }));
    const { modified, untracked } = await this.dirtyFiles();
    const upstream = new Set(await this.changedUpstream());
    const pendingSet = new Set(await this.changedLocallyCommitted());
    const revs = await this.revisions();
    const { ahead, behind } = await this.aheadBehind();

    // Files that only exist on the server (new since the last download) are listed too.
    const onServerOnly: string[] = [];
    if (await this.hasUpstream()) {
      const r = await this.g(['diff', '--name-only', '--diff-filter=A', '-z', `HEAD...${UPSTREAM}`]);
      const fetched = await this.fetchedAhead();
      onServerOnly.push(...splitZ(r.stdout).filter((p) => !fetched.has(p)));
    }

    const files: FileEntry[] = [];
    const seen = new Set<string>();
    const add = (p: string, isTracked: boolean, inWorkspace: boolean) => {
      if (seen.has(p) || p === '.gitattributes' || p === '.gitignore') return;
      seen.add(p);
      const lock = lockByPath.get(p);
      const revList = revs.get(p) ?? [];
      files.push({
        path: p,
        lockable: isLockable(p),
        tracked: isTracked,
        inWorkspace,
        lock,
        lockState: !lock ? 'available' : lock.owner === this.opts.me ? 'locked-by-me' : 'locked-by-other',
        modified: modified.has(p) || untracked.has(p),
        newerOnServer: upstream.has(p),
        pendingUpload: pendingSet.has(p),
        revision: revList.length ? latestLetter(revList.map((r) => r.letter)) : undefined,
      });
    };
    for (const t of tracked) add(t.path, true, t.tag !== 'S');
    for (const u of untracked) add(u, false, true);
    for (const s of onServerOnly) add(s, true, false);
    // Locked files that don't exist locally at all (e.g. a new file someone else locked).
    for (const l of locks) add(l.path, true, false);

    await this.markChangedSinceRevision(files, revs);
    if (files.some((f) => f.tracked)) {
      const ref = UPSTREAM_OR_HEAD(await this.hasUpstream());
      const [blobs, versions] = await Promise.all([this.allBlobs(ref), this.versionCounts(ref, revs)]);
      for (const f of files) {
        if (!f.tracked) continue;
        f.blob = blobs.get(f.path);
        if (f.blob) f.version = versions.get(f.path) ?? 0;
      }
    }
    await Promise.all(files.filter((f) => f.inWorkspace).map(async (f) => {
      f.size = await fsp.stat(path.join(this.dir, f.path)).then((st) => st.size, () => undefined);
    }));
    files.sort((a, b) => a.path.localeCompare(b.path));
    return { files, ahead, behind, pending: await this.readJournal(), folders: await this.sparseFolders(), viewOnly: await this.isViewOnly(), interrupted: this.rebaseLeftOver() !== null };
  }

  /** Content id (blob) of each path in the index. */
  private async indexBlobs(paths: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!paths.length) return out;
    const r = await this.g(['ls-files', '-s', '-z', '--', ...paths], true);
    for (const e of splitZ(r.stdout)) {
      const m = e.match(/^\d+ ([0-9a-f]+) 0\t(.*)$/s);
      if (m) out.set(m[2], m[1]);
    }
    return out;
  }

  /** Content id (blob) of each path in `ref`, read in one call. */
  private async blobs(ref: string, paths: string[]): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    if (!paths.length) return out;
    const r = await this.g(['ls-tree', '-z', ref, '--', ...paths], true);
    for (const e of splitZ(r.stdout)) {
      const m = e.match(/^\d+ blob ([0-9a-f]+)\t(.*)$/s);
      if (m) out.set(m[2], m[1]);
    }
    return out;
  }

  /** Content id of every file in `ref`. */
  private async allBlobs(ref: string): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const r = await this.g(['ls-tree', '-r', '-z', ref], true);
    for (const e of splitZ(r.stdout)) {
      const m = e.match(/^\d+ blob ([0-9a-f]+)\t(.*)$/s);
      if (m) out.set(m[2], m[1]);
    }
    return out;
  }

  private versionCache: { key: string; counts: Map<string, number> } | null = null;

  /**
   * For every file: the number of check-ins that changed it since its latest released revision
   * (all of them if it was never released). Read from the whole history in one go, following
   * moves; a move alone does not count as a new version.
   */
  private async versionCounts(ref: string, revs: Map<string, { letter: string; commit: string }[]>): Promise<Map<string, number>> {
    const head = (await this.g(['rev-parse', '--verify', '--quiet', ref], true)).stdout.trim();
    const stop = new Map<string, string>();
    for (const [p, list] of revs) {
      const l = latestLetter(list.map((x) => x.letter));
      stop.set(p, list.find((x) => x.letter === l)!.commit);
    }
    const key = head + JSON.stringify([...stop]);
    if (this.versionCache?.key === key) return this.versionCache.counts;
    const counts = new Map<string, number>();
    if (head) {
      const r = await this.g(['-c', 'core.quotepath=off', 'log', ref, '--name-status', '-M', '--format=%x1e%H'], true);
      const alias = new Map<string, string>();
      const done = new Set<string>();
      for (const rec of r.stdout.split('\x1e')) {
        const lines = rec.split('\n');
        const commit = lines[0].trim();
        if (!commit) continue;
        for (const line of lines.slice(1)) {
          const parts = line.split('\t');
          if (parts.length < 2) continue;
          const code = parts[0];
          if (code[0] === 'D') continue;
          const p = parts[parts.length - 1];
          const cur = alias.get(p) ?? p;
          if (code[0] === 'R') alias.set(parts[1], cur);
          if (done.has(cur)) continue;
          if (stop.get(cur) === commit) {
            done.add(cur);
            continue;
          }
          if (code === 'R100') continue;
          counts.set(cur, (counts.get(cur) ?? 0) + 1);
        }
      }
    }
    this.versionCache = { key, counts };
    return counts;
  }

  /** Compares each released file with its latest revision, by content (so a move alone is no change). */
  private async markChangedSinceRevision(files: FileEntry[], revs: Map<string, { letter: string; commit: string }[]>): Promise<void> {
    const released = files.filter((f) => f.revision && f.tracked);
    if (!released.length) return;
    const now = await this.blobs(UPSTREAM_OR_HEAD(await this.hasUpstream()), released.map((f) => f.path));
    const byCommit = new Map<string, FileEntry[]>();
    for (const f of released) {
      const commit = revs.get(f.path)!.find((r) => r.letter === f.revision)!.commit;
      byCommit.set(commit, [...(byCommit.get(commit) ?? []), f]);
    }
    for (const [commit, list] of byCommit) {
      const then = await this.blobs(commit, list.map((f) => f.path));
      for (const f of list) {
        // Not at this path in that version: the file was moved since; look it up where it was.
        const old = then.get(f.path) ?? (await this.blobs(commit, [await this.pathAt(f.path, commit)])).values().next().value;
        f.changedSinceRevision = (f.tracked && f.modified) || (Boolean(now.get(f.path)) && now.get(f.path) !== old);
      }
    }
  }

  // ----- Read-only -----

  /** Lockable files not checked out by me must be read-only; mine must be writable. */
  async enforceReadOnly(locks?: LockInfo[]): Promise<void> {
    const myLocks = new Set((locks ?? (await this.locks())).filter((l) => l.owner === this.opts.me).map((l) => l.path));
    const ls = await this.g(['ls-files', '-z', '-t']);
    for (const e of splitZ(ls.stdout)) {
      const p = e.slice(2);
      if (e[0] === 'S' || !isLockable(p)) continue;
      const abs = path.join(this.dir, p);
      try {
        const st = await fsp.stat(abs);
        const writable = (st.mode & 0o200) !== 0;
        const shouldWrite = myLocks.has(p);
        if (writable !== shouldWrite) await fsp.chmod(abs, shouldWrite ? st.mode | 0o200 : st.mode & ~0o222);
      } catch {
        // the file does not exist locally
      }
    }
  }

  // ----- Get latest -----

  /**
   * Gets the latest version of everything. Stops and reports if local changes would
   * be overwritten, unless those files are listed in `overwrite` (then a backup
   * copy is made first).
   */
  getLatest(opts: { overwrite?: string[] } = {}): Promise<GetLatestResult> {
    return this.serial(() => this.getLatestInner(opts));
  }

  private async getLatestInner(opts: { overwrite?: string[] } = {}): Promise<GetLatestResult> {
    await this.fetch();
    const repaired = await this.repairInner();
    const { ahead, behind } = await this.aheadBehind();
    if (behind === 0) {
      await this.enforceReadOnly();
      return { ok: true, updated: [], backupDir: repaired.backupDir };
    }
    const changed = await this.changedUpstream();
    const { modified, untracked } = await this.dirtyFiles();
    const conflicts = changed.filter((p) => modified.has(p) || untracked.has(p));
    const allowed = new Set(opts.overwrite ?? []);
    const blocking = conflicts.filter((p) => !allowed.has(p));
    if (blocking.length > 0) return { ok: false, reason: 'local-changes', conflicts: blocking };

    // Replaying own check-ins also sets aside and puts back every changed file (rebase.autoStash).
    const inUse = await this.filesInUse(ahead > 0 ? await this.filesForRebase() : changed);
    if (inUse.length > 0) return { ok: false, reason: 'files-in-use', inUse };

    let backupDir = repaired.backupDir;
    if (conflicts.length > 0) {
      backupDir = await this.backup(conflicts);
      for (const p of conflicts) {
        if (untracked.has(p)) await fsp.rm(path.join(this.dir, p), { force: true });
        else await this.forceRestore(p);
      }
    }

    if (ahead > 0) {
      // Own check-ins waiting for upload: replay them on top of the server version.
      const r = await this.replayOnServer();
      if ('inUse' in r) return { ok: false, reason: 'files-in-use', inUse: r.inUse };
      if (!r.ok) throw new VaultError('err.cannotCombine', { details: r.details });
    } else {
      const r = await this.g(['merge', '--ff-only', UPSTREAM], true);
      if (r.exitCode !== 0) {
        // A download that fails half-way leaves the changed files removed from the working
        // folder while HEAD stays: put this computer's versions back before reporting it.
        if (this.opts.drive) await this.restoreFromHead(changed);
        throw driveError(r.stderr) ?? new GitError(['merge', '--ff-only', UPSTREAM], r.exitCode, r.stdout, r.stderr);
      }
    }
    await this.enforceReadOnly();
    return { ok: true, updated: changed, backupDir };
  }

  /**
   * Which of these files have a newer version on the server (downloads only the list of
   * changes, not file content). Used before opening a file: the file and what it references.
   * Files outside the folders synced to this computer are left out.
   */
  async newerOf(paths: string[]): Promise<string[]> {
    try {
      await this.serial(() => this.fetch());
    } catch {
      // Offline: answer from the last download.
    }
    return this.serial(() => this.newerInScope(paths));
  }

  /** The files among `paths` that are newer on the server, still exist there, and belong on this computer. */
  private async newerInScope(paths: string[]): Promise<string[]> {
    const upstream = new Set(await this.changedUpstream());
    const want = [...new Set(paths)].filter((p) => upstream.has(p));
    if (!want.length) return [];
    const onServer = await this.blobs(UPSTREAM, want);
    const folders = await this.sparseFolders();
    const tags = new Map(splitZ((await this.g(['ls-files', '-z', '-t', '--', ...want])).stdout).map((e) => [e.slice(2), e[0]]));
    const inScope = (p: string) => {
      const tag = tags.get(p);
      if (tag) return tag !== 'S';
      return folders === null || folders.some((f) => p.startsWith(`${f.replace(/^\/|\/$/g, '')}/`));
    };
    return want.filter((p) => onServer.has(p) && inScope(p));
  }

  /**
   * Downloads the server version of just these files and leaves the rest of the vault as it is,
   * to save data. Files changed on this computer or open in another program are not touched.
   * "Get latest" later brings everything else up to date as usual.
   */
  updateFiles(paths: string[]): Promise<GetLatestResult> {
    return this.serial(async () => {
      await this.assertWritable();
      const todo = await this.newerInScope(paths);
      if (!todo.length) return { ok: true, updated: [] };
      const { modified, untracked } = await this.dirtyFiles();
      const conflicts = todo.filter((p) => modified.has(p) || untracked.has(p));
      if (conflicts.length) return { ok: false, reason: 'local-changes', conflicts };
      const inUse = await this.filesInUse(todo);
      if (inUse.length) return { ok: false, reason: 'files-in-use', inUse };
      // The files are read-only (not checked out); make them writable so they can be replaced.
      for (const p of todo) {
        const abs = path.join(this.dir, p);
        const st = await fsp.stat(abs).catch(() => null);
        if (st) await fsp.chmod(abs, st.mode | 0o200);
      }
      await this.g(['checkout', UPSTREAM, '--', ...todo]);
      await this.enforceReadOnly();
      return { ok: true, updated: todo };
    });
  }

  /** Restores a file to HEAD even if it is read-only. */
  private async forceRestore(p: string): Promise<void> {
    const abs = path.join(this.dir, p);
    try {
      const st = await fsp.stat(abs);
      await fsp.chmod(abs, st.mode | 0o200);
    } catch {
      /* does not exist */
    }
    await this.g(['checkout', 'HEAD', '--', p]);
  }

  /** Puts back the HEAD version of these files (those HEAD has) after a failed update. */
  private async restoreFromHead(paths: string[]): Promise<void> {
    if (!paths.length) return;
    const inHead = splitZ((await this.g(['ls-tree', '-r', '-z', '--name-only', 'HEAD', '--', ...paths], true)).stdout);
    for (const p of inHead) {
      if (!(await exists(path.join(this.dir, p)))) await this.g(['checkout', 'HEAD', '--', p], true);
    }
    await this.enforceReadOnly();
  }

  /** Copies files to .git/minivault/backup/<time>/ and returns that folder. */
  async backup(paths: string[]): Promise<string> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(this.dir, '.git', 'minivault', 'backup', stamp);
    for (const p of paths) {
      const src = path.join(this.dir, p);
      if (!(await exists(src))) continue;
      const dst = path.join(dir, p);
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      await fsp.copyFile(src, dst);
    }
    return dir;
  }

  // ----- Combining own check-ins with the server version -----

  /** The folder of an unfinished rebase (left by an interrupted "get latest" or upload), if any. */
  private rebaseLeftOver(): string | null {
    for (const name of ['rebase-merge', 'rebase-apply']) {
      const dir = path.join(this.dir, '.git', name);
      if (fs.existsSync(dir)) return dir;
    }
    return null;
  }

  /**
   * The files a rebase onto the server version writes: those changed here (rebase.autoStash sets
   * them aside and puts them back), those changed on the server, and those in own check-ins.
   */
  private async filesForRebase(): Promise<string[]> {
    const { modified } = await this.dirtyFiles();
    return [...new Set([...modified, ...(await this.changedUpstream()), ...(await this.changedLocallyCommitted())])];
  }

  /**
   * Replays own check-ins on top of the server version. Starts only when none of the files it
   * writes is open in another program (Windows cannot replace those, and Git would stop half-way).
   * A rebase that fails is undone; if even that fails, the vault needs repair().
   */
  private async replayOnServer(): Promise<{ ok: true } | { ok: false; inUse: string[] } | { ok: false; details: string }> {
    await this.repairInner();
    const inUse = await this.filesInUse(await this.filesForRebase());
    if (inUse.length) return { ok: false, inUse };
    await this.dropFetchedAhead();
    const r = await this.g(['rebase', UPSTREAM], true);
    if (r.exitCode === 0) return { ok: true };
    const abort = await this.g(['rebase', '--abort'], true);
    if (this.rebaseLeftOver() || !(await this.onBranch())) {
      throw new VaultError('err.repairNeeded', { details: (abort.stderr || r.stderr).trim() });
    }
    return { ok: false, details: r.stderr.trim() };
  }

  private async onBranch(): Promise<boolean> {
    return (await this.g(['symbolic-ref', '-q', 'HEAD'], true)).exitCode === 0;
  }

  /**
   * Puts the vault back in order after an interrupted "get latest" or upload: removes the
   * unfinished rebase while keeping own check-ins and changes. Changes Git had set aside
   * (its autostash) stay in Git's stash and are also saved as a backup copy.
   */
  repair(): Promise<{ repaired: boolean; backupDir?: string }> {
    return this.serial(() => this.repairInner());
  }

  private async repairInner(): Promise<{ repaired: boolean; backupDir?: string }> {
    const leftOver = this.rebaseLeftOver();
    if (!leftOver) return { repaired: false };
    const onBranch = await this.onBranch();
    // The files the repair may write: changed here, and (when HEAD is detached) those that differ
    // from the version the rebase started from.
    const touched = new Set((await this.dirtyFiles()).modified);
    const origHead = await fsp.readFile(path.join(leftOver, 'orig-head'), 'utf8').then((x) => x.trim(), () => '');
    if (!onBranch && origHead) {
      for (const p of splitZ((await this.g(['diff', '--name-only', '-z', 'HEAD', origHead], true)).stdout)) touched.add(p);
    }
    const inUse = await this.filesInUse([...touched]);
    if (inUse.length) throw new VaultError('err.filesInUse', { paths: inUse.join(', ') });

    const stashBefore = (await this.g(['rev-parse', '-q', '--verify', 'refs/stash'], true)).stdout.trim();
    // On the branch, the rebase never got going (or check-ins were made on top since): abort
    // would reset the branch to where the rebase started and drop those. Quit leaves it as it is.
    const r = await this.g(['rebase', onBranch ? '--quit' : '--abort'], true);
    if (this.rebaseLeftOver() || !(await this.onBranch())) {
      throw new VaultError('err.repairFailed', { details: (r.stderr || r.stdout).trim() });
    }

    // Files Git could not put back (a conflict while applying its autostash): this vault's version
    // stays, the set-aside version is in the backup below.
    const unmerged = splitZ((await this.g(['diff', '--name-only', '-z', '--diff-filter=U'], true)).stdout);
    if (unmerged.length) await this.g(['checkout', 'HEAD', '--', ...unmerged], true);

    let backupDir: string | undefined;
    const stash = (await this.g(['rev-parse', '-q', '--verify', 'refs/stash'], true)).stdout.trim();
    if (stash && stash !== stashBefore) {
      const files = splitZ((await this.g(['stash', 'show', '--name-only', '-z', stash], true)).stdout);
      if (files.length) backupDir = await this.backupFrom(stash, files);
    }
    await this.enforceReadOnly();
    return { repaired: true, backupDir };
  }

  /** Copies these files as they are in `rev` (with their real content, not LFS pointers) into a new backup folder. */
  private async backupFrom(rev: string, paths: string[]): Promise<string | undefined> {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const dir = path.join(this.dir, '.git', 'minivault', 'backup', stamp);
    await fsp.mkdir(dir, { recursive: true });
    // Checking out into another folder writes the files there through the LFS filter (run from
    // that folder, so the paths are relative to it). It also changes the index for these paths,
    // which the reset puts back.
    const r = await git(['--git-dir', path.join(this.dir, '.git'), '--work-tree', dir, 'checkout', rev, '--', ...paths], dir, this.opts, { allowFail: true });
    await this.g(['reset', '-q', '--', ...paths], true);
    return r.exitCode === 0 ? dir : undefined;
  }

  /**
   * On Windows, files open in e.g. SolidWorks cannot be replaced.
   * Detected by trying to rename the file back and forth.
   */
  private async filesInUse(paths: string[]): Promise<string[]> {
    if (process.platform !== 'win32') return [];
    const busy: string[] = [];
    for (const p of paths) {
      const abs = path.join(this.dir, p);
      if (!fs.existsSync(abs)) continue;
      const tmp = abs + '.mvtest';
      try {
        await fsp.rename(abs, tmp);
        await fsp.rename(tmp, abs);
      } catch (e) {
        if (fs.existsSync(tmp) && !fs.existsSync(abs)) await fsp.rename(tmp, abs);
        if ((e as NodeJS.ErrnoException).code === 'EBUSY' || (e as NodeJS.ErrnoException).code === 'EPERM') busy.push(p);
      }
    }
    return busy;
  }

  // ----- Check out -----

  checkout(paths: string[], opts: { overwrite?: string[] } = {}): Promise<CheckoutResult> {
    return this.serial(async () => {
      await this.assertWritable();
      const res: CheckoutResult = { locked: [], failed: [] };
      for (const p of paths) {
        if (!isLockable(p)) {
          res.failed.push({ path: p, error: new VaultError('err.fileTypeNotLockable') });
        }
      }
      const todo = paths.filter(isLockable);
      if (todo.length === 0) return res;

      // 1. Make sure we have the latest version before locking.
      const latest = await this.getLatestInner(opts);
      if (!latest.ok) {
        res.blocked = latest;
        return res;
      }

      // 2. Lock. Only files that exist on the server or on this computer (a new file).
      for (const p of todo) {
        const onServer = (await this.g(['cat-file', '-e', `HEAD:${p}`], true)).exitCode === 0;
        if (!onServer && !fs.existsSync(path.join(this.dir, p))) {
          res.failed.push({ path: p, error: new VaultError('err.notOnServer', { path: p }) });
          continue;
        }
        const r = await this.lfsLock(['lfs', 'lock', '--json', p], true);
        if (r.exitCode === 0) {
          res.locked.push(p);
          continue;
        }
        const owner = (await this.locks().catch(() => [])).find((l) => l.path === p)?.owner;
        if (owner === this.opts.me) {
          res.locked.push(p); // already checked out by me
        } else {
          res.failed.push({
            path: p,
            owner,
            error: owner
              ? new VaultError('err.lockedBy', { owner })
              : isTransientError(r.stderr)
                ? new VaultError('err.checkoutNetwork', { details: r.stderr.trim() })
                : new VaultError('err.checkoutFailed', { details: r.stderr.trim() }),
          });
        }
      }

      // 3. If someone checked in a new version between fetching and locking: get latest again.
      if (res.locked.length > 0) {
        await this.fetch();
        const changed = new Set(await this.changedUpstream());
        if (res.locked.some((p) => changed.has(p))) {
          const again = await this.getLatestInner();
          if (!again.ok) res.blocked = again;
        }
      }
      await this.enforceReadOnly();
      return res;
    });
  }

  // ----- Check in -----

  checkin(paths: string[], message: string): Promise<CheckinResult> {
    return this.serial(async () => {
      await this.assertWritable();
      if (!message.trim()) throw new VaultError('err.commentRequired');
      if (await this.readJournal()) {
        throw new VaultError('err.pendingUploadExists');
      }
      await this.repairInner();
      const locks = await this.locks();
      const lockByPath = new Map(locks.map((l) => [l.path, l]));
      const { modified, untracked } = await this.dirtyFiles();
      const toUnlock: string[] = [];
      const toCommit: string[] = [];

      for (const p of paths) {
        const isNew = untracked.has(p);
        const lock = lockByPath.get(p);
        if (isLockable(p) && !isNew) {
          if (!lock || lock.owner !== this.opts.me) {
            throw lock
              ? new VaultError('err.lockedByOther', { path: p, owner: lock.owner })
              : new VaultError('err.notCheckedOutByYou', { path: p });
          }
          toUnlock.push(p);
        } else if (isNew && lock && lock.owner !== this.opts.me) {
          throw new VaultError('err.lockedByOther', { path: p, owner: lock.owner });
        } else if (lock && lock.owner === this.opts.me) {
          toUnlock.push(p);
        }
        if (modified.has(p) || isNew) toCommit.push(p);
      }

      await this.checkSizes(toCommit.map((p) => path.join(this.dir, p)), toCommit);
      // New files put straight into a folder outside the downloaded folders (selective download):
      // Git refuses to add them there, so that folder is downloaded too from now on (#10).
      for (const dir of new Set(toCommit.filter((p) => untracked.has(p) && p.includes('/')).map((p) => p.slice(0, p.lastIndexOf('/'))))) {
        await this.includeInSparse(dir);
      }

      // Version and revision into the SolidWorks files, before they are added.
      let propertyProblems: PropertyProblem[] | undefined;
      const sw = toCommit.filter((p) => kindOf(p));
      if (this.opts.writeProperties && sw.length) {
        const ref = UPSTREAM_OR_HEAD(await this.hasUpstream());
        const revs = await this.revisions();
        const counts = await this.versionCounts(ref, revs);
        propertyProblems = await this.writeProps(sw.map((p) => {
          const list = revs.get(p) ?? [];
          const letter = list.length ? latestLetter(list.map((r) => r.letter)) : undefined;
          return { path: p, properties: { [PROP_VERSION]: versionLabel(letter, (counts.get(p) ?? 0) + 1), [PROP_REVISION]: letter ?? '' } };
        }));
      }

      // Journal first: if anything is interrupted we know what to unlock later.
      await this.writeJournal({ unlock: toUnlock, startedAt: new Date().toISOString() });

      let commit: string | undefined;
      if (toCommit.length > 0) {
        try {
          await this.g(['add', '--', ...toCommit]);
          await this.g(['commit', '-m', message.trim(), '--', ...toCommit]);
          commit = (await this.g(['rev-parse', 'HEAD'])).stdout.trim();
        } catch (e) {
          await this.writeJournal(null);
          throw e;
        }
      }
      const r = await this.pushAndUnlock();
      return r.status === 'done' ? { ...r, commit, propertyProblems: propertyProblems?.length ? propertyProblems : undefined } : r;
    });
  }

  /** Runs the property writer; a writer that fails as a whole is reported for every file. */
  private async writeProps(list: { path: string; properties: Record<string, string> }[]): Promise<PropertyProblem[]> {
    const writer = this.opts.writeProperties;
    if (!writer || !list.length) return [];
    const abs = (p: string) => path.join(this.dir, p);
    try {
      const res = await writer(list.map((x) => ({ file: abs(x.path), properties: x.properties })));
      const byFile = new Map(res.map((r) => [path.resolve(r.file), r.error]));
      return list
        .map((x) => ({ path: x.path, error: byFile.has(path.resolve(abs(x.path))) ? byFile.get(path.resolve(abs(x.path))) : 'no answer' }))
        .filter((x): x is PropertyProblem => Boolean(x.error));
    } catch (e) {
      return list.map((x) => ({ path: x.path, error: (e as Error).message }));
    }
  }

  /** Resumes an interrupted check-in (upload + unlock). */
  resumePending(): Promise<CheckinResult> {
    return this.serial(() => this.pushAndUnlock());
  }

  private async pushAndUnlock(): Promise<CheckinResult> {
    const journal = await this.readJournal();
    try {
      await this.repairInner();
    } catch (e) {
      return { status: 'pending', uploaded: false, error: toVaultError(e) };
    }

    // 1. Upload (LFS files first via pre-push, then commits). Retry if the server moved ahead.
    let uploaded = false;
    for (let attempt = 0; attempt < 4 && !uploaded; attempt++) {
      const { ahead } = await this.aheadBehind().catch(() => ({ ahead: 1 }));
      const needsPush = ahead > 0 || !(await this.hasUpstream());
      if (!needsPush) {
        uploaded = true;
        break;
      }
      const r = await this.g(['push', REMOTE, `HEAD:refs/heads/${BRANCH}`], true);
      if (r.exitCode === 0) {
        await this.g(['fetch', REMOTE], true);
        uploaded = true;
        break;
      }
      const err = r.stderr;
      if (/non-fast-forward|fetch first|rejected/i.test(err) && !/pre-push|lfs/i.test(err)) {
        // Someone else uploaded meanwhile. Fetch and replay our check-ins on top.
        try {
          await this.fetch();
        } catch (e) {
          return { status: 'pending', uploaded: false, error: toVaultError(e) };
        }
        let rb: Awaited<ReturnType<Vault['replayOnServer']>>;
        try {
          rb = await this.replayOnServer();
        } catch (e) {
          return { status: 'pending', uploaded: false, error: toVaultError(e) };
        }
        if ('inUse' in rb) return { status: 'pending', uploaded: false, error: new VaultError('err.filesInUse', { paths: rb.inUse.join(', ') }) };
        if (!rb.ok) return { status: 'pending', uploaded: false, error: new VaultError('err.conflictWithServer', { details: rb.details }) };
        continue;
      }
      return { status: 'pending', uploaded: false, error: driveError(err) ?? new VaultError('err.uploadFailed', { details: err.trim() }) };
    }
    if (!uploaded) return { status: 'pending', uploaded: false, error: new VaultError('err.uploadFailedRetries') };

    // Revisions carried over from moved files. The locks are kept until they are uploaded too.
    if (journal?.tags?.length) {
      const r = await this.g(['push', '--atomic', REMOTE, ...journal.tags.map((t) => `refs/tags/${t}`)], true);
      if (r.exitCode !== 0 && !/already exists/i.test(r.stderr)) {
        return { status: 'pending', uploaded: false, error: driveError(r.stderr) ?? new VaultError('err.uploadFailed', { details: r.stderr.trim() }) };
      }
      journal.tags = [];
      await this.writeJournal(journal);
    }

    // 2. Only now: unlock.
    const changedAgain: string[] = [];
    if (journal) {
      const remaining: string[] = [];
      let lastErr = '';
      let current: LockInfo[] | null = null;
      for (const p of journal.unlock) {
        let r = await this.lfsLock(['lfs', 'unlock', p], true);
        if (r.exitCode !== 0 && !(await exists(path.join(this.dir, p)))) {
          // Moved or deleted: unlock by lock id, which does not need the file.
          current ??= await this.locks().catch(() => null);
          const lock = current?.find((l) => l.path === p && l.owner === this.opts.me);
          if (current && !lock) continue;
          if (lock) r = await this.lfsLock(['lfs', 'unlock', '--id', lock.id], true);
        }
        if (r.exitCode === 0 || /no matching locks|lock .* not found|not locked/i.test(r.stderr)) continue;
        // Git LFS keeps the lock of a file that differs from what was checked in: it was changed
        // again after the upload. Releasing it would strand those changes, so the file simply
        // stays checked out (and is no longer part of this upload, which is done) (#11).
        if (/uncommitted changes/i.test(r.stderr)) {
          changedAgain.push(p);
          continue;
        }
        remaining.push(p);
        lastErr = r.stderr.trim();
      }
      await this.writeJournal({ ...journal, unlock: remaining });
      if (remaining.length > 0) {
        return { status: 'pending', uploaded: true, error: new VaultError('err.uploadedButUnlockFailed', { details: lastErr }) };
      }
    }
    await this.enforceReadOnly().catch(() => undefined);
    return changedAgain.length ? { status: 'done', changedAgain } : { status: 'done' };
  }

  // ----- Undo check-out -----

  /**
   * Releases the lock. If the file is modified, `discardChanges: true` is required
   * (the changes are then saved as a backup copy before the file is restored).
   */
  undoCheckout(
    paths: string[],
    opts: { discardChanges?: boolean } = {},
  ): Promise<{ ok: true; backupDir?: string } | { ok: false; modified: string[] }> {
    return this.serial(async () => {
      const journal = await this.readJournal();
      const pending = paths.filter((p) => journal?.unlock.includes(p));
      if (pending.length) throw new VaultError('err.waitingForUpload', { paths: pending.join(', ') });
      const { modified } = await this.dirtyFiles();
      const changed = paths.filter((p) => modified.has(p));
      if (changed.length > 0 && !opts.discardChanges) return { ok: false, modified: changed };
      let backupDir: string | undefined;
      if (changed.length > 0) {
        backupDir = await this.backup(changed);
        for (const p of changed) await this.forceRestore(p);
      }
      for (const p of paths) {
        const r = await this.lfsLock(['lfs', 'unlock', p], true);
        if (r.exitCode !== 0 && !/no matching locks|not locked/i.test(r.stderr)) {
          throw new VaultError('err.cannotUnlock', { path: p, details: r.stderr.trim() });
        }
      }
      await this.enforceReadOnly();
      return { ok: true, backupDir };
    });
  }

  // ----- Force unlock -----

  forceUnlock(p: string): Promise<LockInfo> {
    return this.serial(async () => {
      await this.assertWritable();
      const lock = (await this.locks()).find((l) => l.path === p);
      if (!lock) throw new VaultError('err.notCheckedOut', { path: p });
      await this.lfsLock(['lfs', 'unlock', '--force', '--id', lock.id]);
      await this.enforceReadOnly();
      return lock;
    });
  }

  // ----- Add files -----

  /** Copies files into the vault. They are checked in with checkin(). Never overwrites. */
  addFiles(sources: string[], destFolder: string): Promise<string[]> {
    return this.serial(async () => {
      await this.assertWritable();
      const added: string[] = [];
      const targetDir = path.join(this.dir, destFolder);
      const rel = path.relative(this.dir, targetDir);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new VaultError('err.targetOutsideVault');
      await fsp.mkdir(targetDir, { recursive: true });
      for (const src of sources) {
        const name = path.basename(src);
        if (name.startsWith('~$')) continue;
        const dst = path.join(targetDir, name);
        if (await exists(dst)) throw new VaultError('err.fileExists', { path: toPosix(path.relative(this.dir, dst)) });
      }
      const kept = sources.filter((src) => !path.basename(src).startsWith('~$'));
      await this.checkSizes(kept, kept.map((src) => path.basename(src)));
      for (const src of sources) {
        const name = path.basename(src);
        if (name.startsWith('~$')) continue;
        const dst = path.join(targetDir, name);
        await fsp.copyFile(src, dst, fs.constants.COPYFILE_EXCL);
        const st = await fsp.stat(dst);
        await fsp.chmod(dst, st.mode | 0o200);
        added.push(toPosix(path.relative(this.dir, dst)));
      }
      return added;
    });
  }

  // ----- Folders, moving and deleting -----

  /** Creates a folder on the server. A hidden .keep file makes Git keep it while it is empty. */
  createFolder(folder: string): Promise<CheckinResult> {
    return this.serial(async () => {
      await this.assertWritable();
      const rel = cleanFolder(folder);
      if (!rel) throw new VaultError('err.badFolderName');
      if (await this.readJournal()) throw new VaultError('err.pendingUploadExists');
      if ((await exists(path.join(this.dir, rel))) || (await this.allFolders()).includes(rel)) {
        throw new VaultError('err.folderExists', { path: rel });
      }
      await this.includeInSparse(rel);
      const keep = `${rel}/${KEEP_FILE}`;
      await fsp.mkdir(path.join(this.dir, rel), { recursive: true });
      await fsp.writeFile(path.join(this.dir, keep), '');
      await this.g(['add', '--', keep]);
      await this.g(['commit', '-m', `Create folder ${rel}`, '--', keep]);
      return this.pushAndUnlock();
    });
  }

  /**
   * Moves files to another folder. Files that are checked in must be checked out by me
   * (lockable types) and have no changes that are not checked in. The move is uploaded at
   * once and the check-outs are released, like a check-in.
   */
  moveFiles(paths: string[], destFolder: string): Promise<CheckinResult> {
    return this.serial(async () => {
      await this.assertWritable();
      const dest = cleanFolder(destFolder);
      if (dest === null) throw new VaultError('err.badFolderName');
      if (await this.readJournal()) throw new VaultError('err.pendingUploadExists');
      const { modified, untracked } = await this.dirtyFiles();
      const tracked = new Set(splitZ((await this.g(['ls-files', '-z'])).stdout));
      const moves = paths
        .map((from) => ({ from, to: dest ? `${dest}/${path.posix.basename(from)}` : path.posix.basename(from) }))
        .filter((m) => m.from !== m.to);
      const committed = moves.filter((m) => !untracked.has(m.from));
      const locks = committed.some((m) => isLockable(m.from)) || moves.some((m) => isLockable(m.to)) ? await this.locks() : [];
      const lockByPath = new Map(locks.map((l) => [l.path, l]));

      for (const { from, to } of moves) {
        if (tracked.has(to) || (await exists(path.join(this.dir, to)))) throw new VaultError('err.fileExists', { path: to });
        const destLock = lockByPath.get(to);
        if (destLock && destLock.owner !== this.opts.me) throw new VaultError('err.lockedByOther', { path: to, owner: destLock.owner });
        if (untracked.has(from)) continue;
        if (!(await exists(path.join(this.dir, from)))) throw new VaultError('err.notDownloaded', { path: from });
        if (modified.has(from)) throw new VaultError('err.uncommittedChanges', { path: from });
        this.requireMyLock(from, lockByPath);
      }
      const inUse = await this.filesInUse(moves.map((m) => m.from));
      if (inUse.length) throw new VaultError('err.filesInUse', { paths: inUse.join(', ') });

      if (dest) {
        await this.includeInSparse(dest);
        await fsp.mkdir(path.join(this.dir, dest), { recursive: true });
      }
      for (const m of moves.filter((x) => untracked.has(x.from))) {
        await fsp.rename(path.join(this.dir, m.from), path.join(this.dir, m.to));
      }
      if (committed.length === 0) return { status: 'done' };

      const unlock = committed.filter((m) => lockByPath.get(m.from)?.owner === this.opts.me).map((m) => m.from);
      const revs = await this.revisions();
      const tags: string[] = [];
      await this.writeJournal({ unlock, startedAt: new Date().toISOString() });
      try {
        for (const m of committed) await this.g(['mv', '--', m.from, m.to]);
        const what = committed.length === 1 ? path.posix.basename(committed[0].from) : `${committed.length} files`;
        await this.g(['commit', '-m', `Move ${what} to ${dest || 'the top folder'}`, '--', ...committed.flatMap((m) => [m.from, m.to])]);
        // Released revisions follow the file: the same letters, on the same versions, under the new path.
        for (const m of committed) {
          for (const r of revs.get(m.from) ?? []) {
            const tag = revisionTag(m.to, r.letter);
            if ((await this.g(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`], true)).exitCode === 0) continue;
            const { comment } = await this.revisionInfo(revisionTag(m.from, r.letter));
            await this.g(['tag', '-a', tag, '-m', `Revision ${r.letter}: ${m.to}\n\n${comment}\n\n(Moved from ${m.from}.)`.trim(), r.commit]);
            tags.push(tag);
          }
        }
        if (tags.length) await this.writeJournal({ unlock, tags, startedAt: new Date().toISOString() });
      } catch (e) {
        for (const t of tags) await this.g(['tag', '-d', t], true);
        await this.writeJournal(null);
        throw e;
      }
      const r = await this.pushAndUnlock();
      return r.status === 'done' ? { status: 'done', commit: (await this.g(['rev-parse', 'HEAD'])).stdout.trim() } : r;
    });
  }

  /**
   * Deletes files from the vault (they stay in the history). Checked-in files of lockable
   * types must be checked out by me. A backup copy of every deleted file is kept.
   */
  deleteFiles(paths: string[], message: string): Promise<CheckinResult & { backupDir?: string }> {
    return this.serial(async () => {
      await this.assertWritable();
      if (!message.trim()) throw new VaultError('err.commentRequired');
      if (await this.readJournal()) throw new VaultError('err.pendingUploadExists');
      const { untracked } = await this.dirtyFiles();
      const committed = paths.filter((p) => !untracked.has(p));
      const locks = committed.some(isLockable) ? await this.locks() : [];
      const lockByPath = new Map(locks.map((l) => [l.path, l]));
      for (const p of paths) {
        if (!(await exists(path.join(this.dir, p)))) throw new VaultError('err.notDownloaded', { path: p });
        if (!untracked.has(p)) this.requireMyLock(p, lockByPath);
      }
      const inUse = await this.filesInUse(paths);
      if (inUse.length) throw new VaultError('err.filesInUse', { paths: inUse.join(', ') });

      const backupDir = paths.some((p) => path.posix.basename(p) !== KEEP_FILE) ? await this.backup(paths) : undefined;
      for (const p of paths.filter((x) => untracked.has(x))) await rmrf(path.join(this.dir, p));
      if (committed.length === 0) return { status: 'done', backupDir };

      const unlock = committed.filter((p) => lockByPath.get(p)?.owner === this.opts.me);
      await this.writeJournal({ unlock, startedAt: new Date().toISOString() });
      try {
        for (const p of committed) await fsp.chmod(path.join(this.dir, p), 0o644).catch(() => undefined);
        await this.g(['rm', '-q', '--', ...committed]);
        await this.g(['commit', '-m', message.trim(), '--', ...committed]);
      } catch (e) {
        await this.writeJournal(null);
        throw e;
      }
      const r = await this.pushAndUnlock();
      return { ...r, backupDir };
    });
  }

  private requireMyLock(p: string, lockByPath: Map<string, LockInfo>): void {
    if (!isLockable(p)) return;
    const lock = lockByPath.get(p);
    if (!lock) throw new VaultError('err.notCheckedOutByYou', { path: p });
    if (lock.owner !== this.opts.me) throw new VaultError('err.lockedByOther', { path: p, owner: lock.owner });
  }

  /** With selective download on, a new or target folder must be part of it or Git hides it. */
  private async includeInSparse(folder: string): Promise<void> {
    const current = await this.sparseFolders();
    const top = folder.split('/')[0];
    if (current && !current.some((f) => f === top || folder === f || folder.startsWith(`${f}/`))) {
      await this.g(['sparse-checkout', 'add', '--', folder]);
    }
  }

  // ----- History and older versions -----

  history(p: string): Promise<HistoryEntry[]> {
    return this.serial(async () => {
      const revs = (await this.revisions()).get(p) ?? [];
      const entries = (await this.log(p)).map((e) => ({ ...e, revisions: revs.filter((x) => x.commit === e.commit).map((x) => x.letter), label: '' }));
      // Labels from the oldest version up: a released version is its letter, later ones count from it.
      let letter: string | undefined;
      let n = 0;
      let last = '';
      for (let i = entries.length - 1; i >= 0; i--) {
        const e = entries[i];
        if (e.revisions.length) {
          letter = latestLetter(e.revisions);
          n = 0;
          last = letter;
        } else if (!e.moved || !last) {
          n++;
          last = versionLabel(letter, n);
        }
        e.label = last;
      }
      return entries;
    });
  }

  /** Every version of a file, newest first, following it through moves. */
  private async log(p: string): Promise<Omit<HistoryEntry, 'revisions' | 'label'>[]> {
    const r = await this.g([
      '-c', 'core.quotepath=off', 'log', UPSTREAM_OR_HEAD(await this.hasUpstream()), '--follow', '--name-status',
      '--format=%x1e%H%x1f%an%x1f%aI%x1f%B%x1d', '--', p,
    ]);
    return r.stdout
      .split('\x1e')
      .filter((rec) => rec.includes('\x1d'))
      .map((rec) => {
        const [head, names] = rec.split('\x1d');
        const [commit, author, date, msg] = head.split('\x1f');
        const line = names.trim().split('\n').pop() ?? '';
        const parts = line.split('\t');
        const entry: Omit<HistoryEntry, 'revisions' | 'label'> = { commit, author, date, message: msg.trim(), path: parts[parts.length - 1] || p };
        if (parts[0] === 'R100') entry.moved = true;
        return entry;
      });
  }

  /** Where file `p` was in `commit` (it may have been moved since). */
  private async pathAt(p: string, commit: string): Promise<string> {
    if ((await this.g(['cat-file', '-e', `${commit}:${p}`], true)).exitCode === 0) return p;
    return (await this.log(p)).find((e) => e.commit === commit)?.path ?? p;
  }

  /** Writes the real content (not the LFS pointer) of `p` in `commit` to `destFile`. */
  private async extract(p: string, commit: string, destFile: string, overwrite = false): Promise<void> {
    const from = await this.pathAt(p, commit);
    const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'minivault-'));
    try {
      // .gitattributes must exist in the temporary work tree first, otherwise the LFS
      // filter does not run and you only get the pointer file.
      const env = { GIT_INDEX_FILE: path.join(tmp, '.index') };
      await git(['--work-tree', tmp, 'checkout', commit, '--', '.gitattributes'], this.dir, this.opts, { env, allowFail: true });
      await git(['--work-tree', tmp, 'checkout', commit, '--', from], this.dir, this.opts, { env });
      await fsp.mkdir(path.dirname(destFile), { recursive: true });
      await fsp.copyFile(path.join(tmp, from), destFile, overwrite ? 0 : fs.constants.COPYFILE_EXCL);
      const st = await fsp.stat(destFile);
      await fsp.chmod(destFile, st.mode | 0o200);
    } finally {
      await rmrf(tmp);
    }
  }

  /** What a SolidWorks file held in one version: references, properties and preview. */
  versionInfo(p: string, commit: string): Promise<VersionInfo> {
    return this.serial(async () => {
      if (await this.isViewOnly()) {
        // Nothing is downloaded here: use the shared summary, and the size from the LFS pointer.
        const blob = (await this.blobs(commit, [await this.pathAt(p, commit)])).values().next().value as string | undefined;
        const sum = blob ? (await this.summaries([blob])).get(blob) : undefined;
        const pointer = blob ? (await this.g(['cat-file', '-p', blob], true)).stdout : '';
        const size = Number(pointer.match(/^size (\d+)$/m)?.[1] ?? 0);
        return { readable: Boolean(sum?.readable), references: sum?.references ?? [], properties: sum?.properties ?? {}, preview: sum?.preview ? Buffer.from(sum.preview, 'base64') : undefined, size };
      }
      const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'minivault-v-'));
      try {
        const file = path.join(tmp, path.posix.basename(p));
        await this.extract(p, commit, file);
        const buf = await fsp.readFile(file);
        let info: ReturnType<typeof readSolidWorks> = { readable: false, references: [] };
        try {
          if (kindOf(p)) info = readSolidWorks(buf, p);
        } catch {
          // unreadable: compared by size only
        }
        return { readable: info.readable, references: info.references, properties: info.properties ?? {}, preview: info.preview, size: buf.length };
      } finally {
        await rmrf(tmp);
      }
    });
  }

  /** Saves an older version of the file as a copy (never overwrites). */
  saveVersion(p: string, commit: string, destFile: string): Promise<string> {
    return this.serial(async () => {
      await this.assertWritable();
      if (await exists(destFile)) throw new VaultError('err.fileExists', { path: destFile });
      await this.extract(p, commit, destFile);
      return destFile;
    });
  }

  /** Replaces the working file with an older version. Requires that I have it checked out. */
  restoreVersion(p: string, commit: string): Promise<{ backupDir: string }> {
    return this.serial(async () => {
      await this.assertWritable();
      const lock = (await this.locks()).find((l) => l.path === p);
      if (!lock || lock.owner !== this.opts.me) throw new VaultError('err.checkOutFirst');
      const backupDir = await this.backup([p]);
      await this.extract(p, commit, path.join(this.dir, p), true);
      return { backupDir };
    });
  }

  // ----- Revisions -----

  /**
   * Releases the next revision of each file. The files must be checked in and uploaded, and,
   * when the vault requires it, approved by someone else in their current version. With a
   * property writer, the revision letter is written into the SolidWorks files first and checked
   * in (the files are checked out for that and handed back afterwards).
   */
  release(paths: string[], message: string): Promise<{ path: string; revision: string }[] & { propertyProblems?: PropertyProblem[] }> {
    return this.serial(async () => {
      await this.assertWritable();
      await this.fetch();
      const board = await this.notesApi.board();
      if (board.settings.requireReview) {
        for (const p of paths) {
          const blob = (await this.g(['rev-parse', `${UPSTREAM}:${p}`], true)).stdout.trim();
          if (reviewState(board.reviews, p, blob).state !== 'approved') throw new VaultError('err.notApproved', { path: p });
        }
      }
      const { modified, untracked } = await this.dirtyFiles();
      const pending = new Set(await this.changedLocallyCommitted());
      const upstream = new Set(await this.changedUpstream());
      const revs = await this.revisions();
      const tags: { path: string; revision: string; tag: string; commit: string }[] = [];
      for (const p of paths) {
        if (untracked.has(p)) throw new VaultError('err.notCheckedIn', { path: p });
        if (modified.has(p)) throw new VaultError('err.uncommittedChanges', { path: p });
        if (pending.has(p)) throw new VaultError('err.waitingForUpload', { paths: p });
        if (upstream.has(p)) throw new VaultError('err.newerOnServer', { path: p });
        const commit = (await this.g(['log', '-1', '--format=%H', UPSTREAM, '--', p])).stdout.trim();
        if (!commit) throw new VaultError('err.notOnServer', { path: p });
        const existing = revs.get(p) ?? [];
        if (existing.some((x) => x.commit === commit)) {
          throw new VaultError('err.alreadyReleased', { path: p, revision: existing.find((x) => x.commit === commit)!.letter });
        }
        // Same content as the latest revision (e.g. the file was only moved since): nothing new to release.
        if (existing.length) {
          const last = existing.reduce((a, b) => (revIndex(b.letter) > revIndex(a.letter) ? b : a));
          const now = (await this.g(['rev-parse', `${UPSTREAM}:${p}`], true)).stdout.trim();
          const then = (await this.g(['rev-parse', `${last.commit}:${await this.pathAt(p, last.commit)}`], true)).stdout.trim();
          if (now && now === then) throw new VaultError('err.alreadyReleased', { path: p, revision: last.letter });
        }
        const letter = nextRevision(existing.map((x) => x.letter));
        tags.push({ path: p, revision: letter, tag: revisionTag(p, letter), commit });
      }
      const propertyProblems = await this.writeRevisionProps(tags, message);
      for (const t of tags) {
        const body = `Revision ${t.revision}: ${t.path}\n\n${message.trim()}`;
        await this.g(['tag', '-a', t.tag, '-m', body, t.commit]);
      }
      const r = await this.g(['push', '--atomic', REMOTE, ...tags.map((t) => `refs/tags/${t.tag}`)], true);
      if (r.exitCode !== 0) {
        for (const t of tags) await this.g(['tag', '-d', t.tag], true);
        throw new VaultError('err.releaseFailed', { details: r.stderr.trim() });
      }
      const out = tags.map(({ path, revision }) => ({ path, revision })) as { path: string; revision: string }[] & { propertyProblems?: PropertyProblem[] };
      if (propertyProblems.length) out.propertyProblems = propertyProblems;
      return out;
    });
  }

  /**
   * Writes the new revision letters into the SolidWorks files being released and checks them in,
   * so the release points at a version that carries its own letter. Updates `tags` to the new
   * commit. Files checked out by someone else stop the release; files not downloaded are skipped.
   */
  private async writeRevisionProps(tags: { path: string; revision: string; tag: string; commit: string }[], message: string): Promise<PropertyProblem[]> {
    if (!this.opts.writeProperties) return [];
    const sw = tags.filter((t) => kindOf(t.path) && fs.existsSync(path.join(this.dir, t.path)));
    if (!sw.length) return [];
    const locks = await this.locks();
    const lockedNow: string[] = [];
    for (const t of sw) {
      const lock = locks.find((l) => l.path === t.path);
      if (lock && lock.owner !== this.opts.me) throw new VaultError('err.lockedByOther', { path: t.path, owner: lock.owner });
      if (lock) continue;
      const r = await this.lfsLock(['lfs', 'lock', '--json', t.path], true);
      if (r.exitCode !== 0) {
        for (const p of lockedNow) await this.lfsLock(['lfs', 'unlock', p], true);
        throw new VaultError('err.checkoutFailed', { details: r.stderr.trim() });
      }
      lockedNow.push(t.path);
    }
    await this.enforceReadOnly();
    const problems = await this.writeProps(sw.map((t) => ({ path: t.path, properties: { [PROP_REVISION]: t.revision, [PROP_VERSION]: t.revision } })));
    const { modified } = await this.dirtyFiles();
    const changed = sw.filter((t) => modified.has(t.path)).map((t) => t.path);
    if (!changed.length) {
      for (const p of lockedNow) await this.lfsLock(['lfs', 'unlock', p], true);
      await this.enforceReadOnly();
      return problems;
    }
    await this.writeJournal({ unlock: lockedNow, startedAt: new Date().toISOString() });
    try {
      await this.g(['add', '--', ...changed]);
      const letters = [...new Set(sw.filter((t) => changed.includes(t.path)).map((t) => t.revision))].join(', ');
      await this.g(['commit', '-m', `Release ${letters}: ${message.trim()}`, '--', ...changed]);
    } catch (e) {
      await this.writeJournal(null);
      throw e;
    }
    const r = await this.pushAndUnlock();
    if (r.status !== 'done') throw r.error;
    const head = (await this.g(['rev-parse', 'HEAD'])).stdout.trim();
    for (const t of tags) if (changed.includes(t.path)) t.commit = head;
    return problems;
  }

  /** Who released a revision, when, and with what comment (the tag message without its title). */
  private async revisionInfo(tag: string): Promise<{ at: string; by: string; comment: string }> {
    const r = await this.g(['for-each-ref', '--format=%(taggerdate:iso-strict)%00%(taggername)%00%(contents)', `refs/tags/${tag}`]);
    const [at = '', by = '', contents = ''] = r.stdout.replace(/\n$/, '').split('\0');
    return { at, by, comment: contents.split('\n\n').slice(1).join('\n\n').trim() };
  }

  /**
   * Saves the latest released revision of each file into `destDir`, in the same folders as in
   * the vault (so references between SolidWorks files keep working), for a supplier or a
   * request for quotation. Every file must have a released revision.
   */
  exportRevisions(paths: string[], destDir: string): Promise<ExportRow[]> {
    return this.serial(async () => {
      if ((await exists(destDir)) && (await fsp.readdir(destDir)).length > 0) throw new VaultError('err.folderNotEmpty', { dir: destDir });
      const revs = await this.revisions();
      const plan = paths.map((p) => {
        const list = revs.get(p);
        if (!list?.length) throw new VaultError('err.notReleased', { path: p });
        const letter = latestLetter(list.map((r) => r.letter));
        return { p, letter, commit: list.find((r) => r.letter === letter)!.commit };
      });
      const rows: ExportRow[] = [];
      for (const { p, letter, commit } of plan) {
        await this.extract(p, commit, path.join(destDir, ...p.split('/')));
        const info = await this.revisionInfo(revisionTag(p, letter));
        rows.push({ path: p, revision: letter, releasedAt: info.at, releasedBy: info.by, comment: info.comment, commit });
      }
      return rows;
    });
  }

  // ----- SolidWorks structure and previews -----

  private swCache: Record<string, SwCacheEntry> | null = null;

  private swCachePath(): string {
    return path.join(this.dir, '.git', 'minivault', 'solidworks.json');
  }

  private previewPath(p: string, key: string): string {
    const h = createHash('sha1').update(`${p}\0${key}`).digest('hex');
    return path.join(this.dir, '.git', 'minivault', 'previews', `${h}.png`);
  }

  /** Reads a SolidWorks file in the working folder, or takes the result from the cache if it is unchanged. */
  private async readSw(p: string): Promise<SwCacheEntry | null> {
    const abs = path.join(this.dir, p);
    let st: fs.Stats;
    try {
      st = await fsp.stat(abs);
    } catch {
      return null;
    }
    const key = `${st.size}:${Math.round(st.mtimeMs)}`;
    if (!this.swCache) {
      try {
        this.swCache = JSON.parse(await fsp.readFile(this.swCachePath(), 'utf8')) as Record<string, SwCacheEntry>;
      } catch {
        this.swCache = {};
      }
    }
    const hit = this.swCache[p];
    if (hit?.key === key && hit.v === SW_CACHE_VERSION) return hit;
    let info: ReturnType<typeof readSolidWorks>;
    try {
      info = readSolidWorks(await fsp.readFile(abs), p);
    } catch {
      info = { readable: false, references: [] };
    }
    if (info.preview) {
      const pp = this.previewPath(p, key);
      await fsp.mkdir(path.dirname(pp), { recursive: true });
      await fsp.writeFile(pp, info.preview);
    }
    // The old picture, unless it is the one just written (same file, read again by a newer version).
    if (hit && hit.preview && hit.key !== key) await fsp.rm(this.previewPath(p, hit.key), { force: true });
    const entry: SwCacheEntry = { key, readable: info.readable, references: info.references, preview: Boolean(info.preview), properties: info.properties, v: SW_CACHE_VERSION };
    this.swCache[p] = entry;
    return entry;
  }

  private async saveSwCache(existing: Set<string>): Promise<void> {
    if (!this.swCache) return;
    for (const p of Object.keys(this.swCache)) {
      if (existing.has(p)) continue;
      if (this.swCache[p].preview) await fsp.rm(this.previewPath(p, this.swCache[p].key), { force: true });
      delete this.swCache[p];
    }
    const f = this.swCachePath();
    await fsp.mkdir(path.dirname(f), { recursive: true });
    await fsp.writeFile(`${f}.tmp`, JSON.stringify(this.swCache));
    await fsp.rename(`${f}.tmp`, f);
  }

  /**
   * The product structure of all SolidWorks files in the vault: what each assembly and drawing
   * uses, what each file is used in, and drawings whose models changed after they were released.
   * Files that are not downloaded cannot be read and are marked as such.
   */
  structure(): Promise<StructureIndex> {
    return this.serial(async () => {
      const ls = splitZ((await this.g(['ls-files', '-z', '-t'])).stdout).map((e) => ({ tag: e[0], path: e.slice(2) }));
      const { untracked } = await this.dirtyFiles();
      const all = [...ls.map((e) => ({ path: e.path, local: e.tag !== 'S' })), ...[...untracked].map((p) => ({ path: p, local: true }))];
      const sw = all.filter((f) => kindOf(f.path));
      // Files that are not on this computer: use the summaries shared by those who have them.
      const remote = sw.filter((f) => !f.local).map((f) => f.path);
      const remoteBlobs = remote.length ? await this.blobs(UPSTREAM_OR_HEAD(await this.hasUpstream()), remote) : new Map<string, string>();
      const sums = await this.summaries([...remoteBlobs.values()]);
      const input = [];
      for (const f of sw) {
        if (f.local) {
          const read = await this.readSw(f.path);
          input.push({ path: f.path, read: read ?? undefined });
        } else {
          const sum = sums.get(remoteBlobs.get(f.path) ?? '');
          input.push({ path: f.path, read: sum ? { readable: sum.readable, references: sum.references, properties: sum.properties } : undefined });
        }
      }
      await this.saveSwCache(new Set(sw.map((f) => f.path)));
      // Files added to assemblies and missing files ignored in MiniVault (from the last download of the board).
      const board = await this.notesApi.cached().catch(() => null);
      const index = buildStructure(input, { links: board?.links ?? [], ignores: board?.ignores ?? [] });

      // Drawings released before their model changed.
      const revs = await this.revisions();
      const ref = UPSTREAM_OR_HEAD(await this.hasUpstream());
      for (const node of Object.values(index.nodes)) {
        if (node.kind !== 'drawing') continue;
        const list = revs.get(node.path);
        if (!list?.length) continue;
        const letter = latestLetter(list.map((r) => r.letter));
        const commit = list.find((r) => r.letter === letter)!.commit;
        const models = node.children.map((c) => c.path).filter((p): p is string => Boolean(p));
        if (!models.length) continue;
        const now = await this.blobs(ref, models);
        const changed: string[] = [];
        for (const m of models) {
          const then = (await this.blobs(commit, [await this.pathAt(m, commit)])).values().next().value;
          if (now.get(m) && now.get(m) !== then) changed.push(m);
        }
        if (changed.length) index.staleDrawings[node.path] = changed;
      }
      return index;
    });
  }

  /** The preview picture stored in a SolidWorks file (PNG), or null. */
  async preview(p: string): Promise<Buffer | null> {
    if (!kindOf(p)) return null;
    if (!(await exists(path.join(this.dir, p)))) {
      const blob = (await this.blobs(UPSTREAM_OR_HEAD(await this.hasUpstream()), [p])).get(p);
      const sum = blob ? (await this.summaries([blob])).get(blob) : undefined;
      return sum?.preview ? Buffer.from(sum.preview, 'base64') : null;
    }
    const e = await this.readSw(p);
    if (!e?.preview) return null;
    try {
      return await fsp.readFile(this.previewPath(p, e.key));
    } catch {
      // The picture is gone (1.2.5 removed the ones it had just written): read the file again.
      if (this.swCache) delete this.swCache[p];
      const again = await this.readSw(p);
      if (!again?.preview) return null;
      try {
        return await fsp.readFile(this.previewPath(p, again.key));
      } catch {
        return null;
      }
    }
  }

  /** What the team has done lately: check-ins, moves, deletions and released revisions, newest first. */
  activity(limit = 60): Promise<ActivityEntry[]> {
    return this.serial(async () => {
      const ref = UPSTREAM_OR_HEAD(await this.hasUpstream());
      const r = await this.g([
        '-c', 'core.quotepath=off', 'log', ref, `-n${limit}`, '--name-status', '-M', '--format=%x1e%H%x1f%an%x1f%aI%x1f%B%x1d',
      ], true);
      const out: ActivityEntry[] = [];
      for (const rec of r.stdout.split('\x1e')) {
        if (!rec.includes('\x1d')) continue;
        const [head, body] = rec.split('\x1d');
        const [commit, author, date, message] = head.split('\x1f');
        const files: ActivityEntry['files'] = [];
        for (const line of body.split('\n')) {
          const parts = line.split('\t');
          if (parts.length < 2) continue;
          const code = parts[0][0];
          const p = parts[parts.length - 1];
          if (p === '.gitattributes' || p === '.gitignore') continue;
          if (code === 'R') files.push({ path: p, change: 'moved', from: parts[1] });
          else files.push({ path: p, change: code === 'A' ? 'added' : code === 'D' ? 'deleted' : 'changed' });
        }
        if (!files.length) continue;
        out.push({ kind: 'commit', date, author, message: message.trim(), files, commit });
      }
      const tags = await this.g(['for-each-ref', '--sort=-taggerdate', `--count=${limit}`,
        '--format=%(refname)%00%(taggerdate:iso-strict)%00%(taggername)%00%(*objectname)%00%(contents)%1e', 'refs/tags/rev/'], true);
      for (const rec of tags.stdout.split('\x1e')) {
        const [refname, date, author, commit, contents = ''] = rec.replace(/^\n/, '').split('\0');
        const parsed = refname ? parseRevisionTag(refname) : null;
        if (!parsed || !date) continue;
        // Revisions copied when a file was moved are not new releases.
        if (/\(Moved from .*\.\)\s*$/.test(contents)) continue;
        out.push({
          kind: 'release', date, author, revision: parsed.letter, commit,
          message: contents.split('\n\n').slice(1).join('\n\n').trim(),
          files: [{ path: parsed.path, change: 'changed' }],
        });
      }
      return out.sort((a, b) => Date.parse(b.date) - Date.parse(a.date)).slice(0, limit);
    });
  }

  // ----- Selective download -----

  /** null = download everything. Otherwise only these folders (root files are always included). */
  // ----- Sizes and storage -----

  /** Refuses files GitHub would not accept. `names` = how to name each file in the error. */
  private async checkSizes(files: string[], names: string[]): Promise<void> {
    for (let i = 0; i < files.length; i++) {
      const size = await fsp.stat(files[i]).then((st) => st.size, () => 0);
      if (sizeLevel(size, isLockable(files[i])) === 'tooLarge') {
        throw new VaultError(isLockable(files[i]) ? 'err.fileTooLargeLfs' : 'err.fileTooLargeGit', { path: names[i], size: formatBytes(size) });
      }
    }
  }

  private storageCache: { key: string; value: Omit<StorageUsage, 'localBytes' | 'snapshotBytes'> } | null = null;

  /**
   * Storage used in Git LFS, counted from the history: each version is a small pointer file in Git
   * that holds the size of the real file, so nothing needs to be downloaded.
   */
  storage(): Promise<StorageUsage> {
    return this.serial(async () => {
      const refs = (await this.g(['for-each-ref', '--format=%(objectname)'], true)).stdout;
      const head = (await this.g(['rev-parse', '--verify', '--quiet', 'HEAD'], true)).stdout;
      const key = createHash('sha1').update(refs + head).digest('hex');
      if (this.storageCache?.key !== key) {
        const value = head.trim() ? await this.countLfs() : { lfsBytes: 0, versions: 0, files: [] };
        this.storageCache = { key, value };
      }
      const [localBytes, snapshotBytes] = await Promise.all([
        dirSize(path.join(this.dir, '.git', 'lfs', 'objects')),
        dirSize(path.join(this.dir, '.git', 'minivault', 'snapshots')),
      ]);
      return { ...this.storageCache.value, localBytes, snapshotBytes };
    });
  }

  private async countLfs(): Promise<Omit<StorageUsage, 'localBytes' | 'snapshotBytes'>> {
    const specs = LOCKABLE_EXTENSIONS.map((e) => `:(icase)*.${e}`);
    const r = await this.g(['log', '--all', '--format=', '-p', '-U0', '--no-ext-diff', '--no-textconv', '--no-renames', '--diff-filter=AM', '--', ...specs]);
    const seen = new Map<string, { size: number; path: string }>();
    let file = '';
    let oid = '';
    for (const line of r.stdout.split('\n')) {
      if (line.startsWith('+++ ')) {
        file = line.slice(4).replace(/^b\//, '').replace(/\t$/, '');
        oid = '';
      } else if (line.startsWith('+oid sha256:')) {
        oid = line.slice(12).trim();
      } else if (line.startsWith('+size ') && oid) {
        if (!seen.has(oid)) seen.set(oid, { size: Number(line.slice(6)), path: file });
        oid = '';
      }
    }
    const byFile = new Map<string, { path: string; bytes: number; versions: number }>();
    let lfsBytes = 0;
    for (const { size, path: p } of seen.values()) {
      lfsBytes += size;
      const e = byFile.get(p) ?? { path: p, bytes: 0, versions: 0 };
      e.bytes += size;
      e.versions++;
      byFile.set(p, e);
    }
    const files = [...byFile.values()].sort((a, b) => b.bytes - a.bytes).slice(0, 12);
    return { lfsBytes, versions: seen.size, files };
  }

  /**
   * Deletes copies of older versions from this computer (Git LFS prune). Only versions that are
   * on the server are deleted; the current versions stay. Returns the bytes freed.
   */
  cleanLocal(): Promise<number> {
    return this.serial(async () => {
      const dir = path.join(this.dir, '.git', 'lfs', 'objects');
      const before = await dirSize(dir);
      const r = await this.g(['lfs', 'prune', '--verify-remote'], true);
      if (r.exitCode !== 0) {
        // Nothing is deleted when a version is not on the server (e.g. a check-in waiting for upload).
        if (/missing on remote/i.test(r.stderr + r.stdout)) throw new VaultError('err.cleanNotOnServer');
        throw new GitError(['lfs', 'prune'], r.exitCode, r.stdout, r.stderr);
      }
      return Math.max(0, before - (await dirSize(dir)));
    });
  }

  // ----- Intermediate versions (this computer only) -----

  private snapshotDir(id = ''): string {
    return path.join(this.dir, '.git', 'minivault', 'snapshots', id);
  }

  /** Saves a copy of the files on this computer only. Nothing is uploaded. */
  saveSnapshot(paths: string[], note: string): Promise<Snapshot> {
    return this.serial(async () => {
      await this.assertWritable();
      const id = new Date().toISOString().replace(/[:.]/g, '-');
      const files: Snapshot['files'] = [];
      for (const p of paths) {
        const src = path.join(this.dir, p);
        if (!(await exists(src))) continue;
        const dst = path.join(this.snapshotDir(id), 'files', p);
        await fsp.mkdir(path.dirname(dst), { recursive: true });
        await fsp.copyFile(src, dst);
        files.push({ path: p, size: (await fsp.stat(dst)).size });
      }
      if (!files.length) throw new VaultError('err.nothingToSnapshot');
      const snap: Snapshot = { id, date: new Date().toISOString(), note: note.trim(), files };
      await fsp.writeFile(path.join(this.snapshotDir(id), 'snapshot.json'), JSON.stringify(snap, null, 2));
      return snap;
    });
  }

  /** Intermediate versions, newest first. */
  async snapshots(): Promise<Snapshot[]> {
    const out: Snapshot[] = [];
    for (const id of await fsp.readdir(this.snapshotDir()).catch(() => [] as string[])) {
      try {
        out.push(JSON.parse(await fsp.readFile(path.join(this.snapshotDir(id), 'snapshot.json'), 'utf8')) as Snapshot);
      } catch {
        // not a snapshot folder
      }
    }
    return out.sort((a, b) => b.date.localeCompare(a.date));
  }

  /**
   * Puts a file back as it was in an intermediate version. The file must be checked out by me;
   * the current file is backed up first.
   */
  restoreSnapshot(id: string, p: string): Promise<{ backupDir: string }> {
    return this.serial(async () => {
      await this.assertWritable();
      const src = path.join(this.snapshotDir(path.basename(id)), 'files', p);
      if (!(await exists(src))) throw new VaultError('err.snapshotMissing');
      const lock = (await this.locks()).find((l) => l.path === p);
      if (!lock || lock.owner !== this.opts.me) throw new VaultError('err.notCheckedOutByYou', { path: p });
      const backupDir = await this.backup([p]);
      const dst = path.join(this.dir, p);
      await fsp.mkdir(path.dirname(dst), { recursive: true });
      await fsp.copyFile(src, dst);
      return { backupDir };
    });
  }

  /** Deletes intermediate versions (all of them when `ids` is null). */
  async deleteSnapshots(ids: string[] | null): Promise<void> {
    const list = ids ?? (await fsp.readdir(this.snapshotDir()).catch(() => [] as string[]));
    for (const id of list) await fsp.rm(this.snapshotDir(path.basename(id)), { recursive: true, force: true });
  }

  // ----- View only -----

  private viewOnlyFlag?: boolean;

  /** A view-only vault downloads no files: it shows the list, structure and board, nothing else. */
  async isViewOnly(): Promise<boolean> {
    if (this.viewOnlyFlag === undefined) {
      const r = await this.g(['config', '--bool', 'minivault.viewOnly'], true);
      this.viewOnlyFlag = r.stdout.trim() === 'true';
    }
    return this.viewOnlyFlag;
  }

  private async assertWritable(): Promise<void> {
    if (await this.isViewOnly()) throw new VaultError('err.viewOnly');
  }

  /**
   * Turns view-only on (removes the files from this computer; refused while there are local
   * changes, uploads waiting or files checked out by me) or off (downloads everything again).
   */
  setViewOnly(on: boolean): Promise<void> {
    return this.serial(async () => {
      if (on === (await this.isViewOnly())) return;
      if (on) {
        const { modified, untracked } = await this.dirtyFiles();
        const mine = (await this.locks().catch(() => [] as LockInfo[])).filter((l) => l.owner === this.opts.me).map((l) => l.path);
        const pending = await this.changedLocallyCommitted();
        const blocking = [...new Set([...modified, ...untracked, ...pending, ...mine])].sort();
        if (blocking.length) throw new VaultError('err.viewOnlyBlocked', { paths: blocking.slice(0, 10).join(', ') + (blocking.length > 10 ? ' …' : '') });
        await this.g(['config', '--local', 'minivault.viewOnly', 'true']);
        await this.g(['sparse-checkout', 'set', '--no-cone', '--', ...VIEW_ONLY_PATTERNS]);
      } else {
        await this.g(['config', '--local', '--unset', 'minivault.viewOnly'], true);
        await this.g(['sparse-checkout', 'disable']);
        await this.enforceReadOnly();
      }
      this.viewOnlyFlag = on;
    });
  }

  // ----- File summaries (for computers that do not download the files) -----

  private summaryCache = new Map<string, FileSummary>();
  private summaryFetchedAt = 0;

  /** Summaries of these blobs, from memory or the last downloaded board. */
  private async summaries(blobs: string[]): Promise<Map<string, FileSummary>> {
    const want = [...new Set(blobs)].filter((b) => !this.summaryCache.has(b));
    if (want.length && Date.now() - this.summaryFetchedAt > 30_000) {
      // Some are missing: someone may have shared them since the last download.
      this.summaryFetchedAt = Date.now();
      await this.notesApi.summaryBlobs(true);
    }
    if (want.length) {
      for (const [b, sum] of await this.notesApi.readSummaries(want)) this.summaryCache.set(b, sum);
    }
    const out = new Map<string, FileSummary>();
    for (const b of blobs) {
      const sum = this.summaryCache.get(b);
      if (sum) out.set(b, sum);
    }
    return out;
  }

  /**
   * Shares a summary (references, properties, small preview) of every SolidWorks file on this
   * computer that is unchanged since its last check-in and has none yet. Returns how many were
   * added. Done in the background by computers that have the files.
   */
  async publishSummaries(): Promise<number> {
    if (await this.isViewOnly()) return 0;
    const have = await this.notesApi.summaryBlobs();
    const items = await this.serial(async () => {
      const out = new Map<string, FileSummary>();
      const ls = splitZ((await this.g(['ls-files', '-z', '-t'])).stdout).map((e) => ({ tag: e[0], path: e.slice(2) }));
      const { modified } = await this.dirtyFiles();
      const local = ls.filter((e) => e.tag !== 'S' && kindOf(e.path) && !modified.has(e.path)).map((e) => e.path);
      if (!local.length) return out;
      // The index, not HEAD: files brought up to date on their own are newer than HEAD.
      const blobs = await this.indexBlobs(local);
      // Assemblies summarized by older versions also list their sub-assemblies' parts: redo them.
      const shared = local.filter((p) => kindOf(p) === 'assembly' && have.has(blobs.get(p) ?? '')).map((p) => blobs.get(p)!);
      const old = new Set<string>();
      if (shared.length) for (const [b, sum] of await this.notesApi.readSummaries(shared)) if ((sum.v ?? 1) < SUMMARY_VERSION) old.add(b);
      for (const p of local) {
        const blob = blobs.get(p);
        if (!blob || (have.has(blob) && !old.has(blob)) || out.has(blob)) continue;
        const e = await this.readSw(p);
        if (!e) continue;
        const sum: FileSummary = { kind: kindOf(p)!, readable: e.readable, references: e.references, v: SUMMARY_VERSION };
        if (e.properties && Object.keys(e.properties).length) sum.properties = e.properties;
        if (e.preview) {
          try {
            const raw = await fsp.readFile(this.previewPath(p, e.key));
            const small = this.opts.shrinkPreview ? this.opts.shrinkPreview(raw) : raw;
            if (small && small.length <= MAX_SUMMARY_PREVIEW) sum.preview = small.toString('base64');
          } catch {
            // no preview then
          }
        }
        out.set(blob, sum);
        if (out.size >= 200) break; // the rest next time
      }
      await this.saveSwCache(new Set(ls.map((e) => e.path)));
      return out;
    });
    if (!items.size) return 0;
    await this.notesApi.putSummaries(items);
    for (const [b, sum] of items) this.summaryCache.set(b, sum);
    return items.size;
  }

  // ----- Comments and to-dos (on their own branch, see notes.ts) -----

  private notesStore?: Notes;
  private get notesApi(): Notes {
    this.notesStore ??= new Notes((args, o) => git(args, this.dir, this.opts, o), path.join(this.dir, '.git'), this.opts.me);
    return this.notesStore;
  }

  /** All comments; offline: true when they come from the last download. */
  notes(): Promise<{ notes: Note[]; offline: boolean }> {
    return this.notesApi.list();
  }

  /** Comments, to-dos, reviews, change orders and vault settings. */
  board(): Promise<Board> {
    return this.notesApi.board();
  }

  private async onBoard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (e) {
      throw noteError(e);
    }
  }

  addNote(filePath: string, text: string, todo: boolean, extra: { assignee?: string; due?: string; images?: Omit<CommentImage, 'id'>[] } = {}): Promise<Note> {
    return this.onBoard(() => this.notesApi.add(filePath, text, todo, extra));
  }

  setNoteDone(id: string, done: boolean): Promise<void> {
    return this.onBoard(() => this.notesApi.setDone(id, done));
  }

  updateTodo(id: string, patch: { assignee?: string | null; due?: string | null }): Promise<void> {
    return this.onBoard(() => this.notesApi.updateTodo(id, patch));
  }

  deleteNote(id: string): Promise<void> {
    return this.onBoard(() => this.notesApi.remove(id));
  }

  /** A picture pasted into a comment. */
  commentImage(id: string): Promise<CommentImage | null> {
    return this.notesApi.image(id);
  }

  /** Asks the person who has `p` checked out for it. */
  requestFile(p: string, message = '', release = false): Promise<FileRequest> {
    return this.onBoard(async () => {
      const lock = (await this.locks()).find((l) => l.path === p);
      if (!lock || lock.owner === this.opts.me) throw new VaultError('err.requestNotLocked');
      return this.notesApi.requestFile(p, lock.owner, message, release);
    });
  }

  /**
   * Does what an admin asked in a release request for one of my check-outs: undoes the check-out
   * if I have not changed the file, and closes the request. A changed file keeps its check-out
   * (nothing is thrown away); the request stays so I see it. The caller checks that `from` is an admin.
   */
  async honorRelease(req: FileRequest): Promise<'released' | 'changed' | 'gone'> {
    if (!req.release || req.to !== this.opts.me) return 'gone';
    const lock = (await this.locks()).find((l) => l.path === req.path);
    if (!lock || lock.owner !== this.opts.me) {
      await this.closeRequest(req.id);
      return 'gone';
    }
    // Changed, or waiting to finish uploading: keep it.
    const r = await this.undoCheckout([req.path]).catch(() => ({ ok: false as const, modified: [req.path] }));
    if (!r.ok) return 'changed';
    await this.closeRequest(req.id);
    return 'released';
  }

  closeRequest(id: string): Promise<void> {
    return this.onBoard(() => this.notesApi.closeRequest(id));
  }

  /** Shares whether this person is online (and, if they want, what they work on). */
  setPresence(p: Omit<Presence, 'login' | 'at'>): Promise<void> {
    return this.notesApi.setPresence(p);
  }

  /** What everyone in the team shares. */
  presence(): Promise<Presence[]> {
    return this.notesApi.presence();
  }

  /** Asks someone to review the version of `p` on the server. It must be checked in and uploaded. */
  requestReview(p: string, message: string, reviewer?: string): Promise<Review> {
    return this.onBoard(async () => {
      const blob = await this.serial(async () => {
        await this.fetch().catch(() => undefined);
        const { modified, untracked } = await this.dirtyFiles();
        if (untracked.has(p)) throw new VaultError('err.notCheckedIn', { path: p });
        if (modified.has(p)) throw new VaultError('err.uncommittedChanges', { path: p });
        if ((await this.changedLocallyCommitted()).includes(p)) throw new VaultError('err.waitingForUpload', { paths: p });
        const b = (await this.g(['rev-parse', `${UPSTREAM_OR_HEAD(await this.hasUpstream())}:${p}`], true)).stdout.trim();
        if (!b) throw new VaultError('err.notOnServer', { path: p });
        return b;
      });
      return this.notesApi.requestReview(p, blob, message, reviewer);
    });
  }

  decideReview(id: string, approve: boolean, comment: string): Promise<void> {
    return this.onBoard(() => this.notesApi.decideReview(id, approve, comment));
  }

  withdrawReview(id: string): Promise<void> {
    return this.onBoard(() => this.notesApi.withdrawReview(id));
  }

  addChange(title: string, reason: string, files: string[]): Promise<Change> {
    return this.onBoard(() => this.notesApi.addChange(title, reason, files));
  }

  updateChange(id: string, patch: { title?: string; reason?: string; files?: string[]; status?: ChangeStatus }): Promise<void> {
    return this.onBoard(() => this.notesApi.updateChange(id, patch));
  }

  /** Shows a file under an assembly in MiniVault only; the assembly file is not changed. */
  addLink(assembly: string, p: string, quantity: number): Promise<void> {
    return this.onBoard(async () => {
      if (kindOf(assembly) !== 'assembly') throw new VaultError('err.linkNotAssembly');
      const k = kindOf(p);
      if (!k || k === 'drawing' || p === assembly) throw new VaultError('err.linkBadFile');
      await this.notesApi.addLink(assembly, p, quantity);
    });
  }

  removeLink(id: string): Promise<void> {
    return this.onBoard(() => this.notesApi.removeLink(id));
  }

  ignoreReference(assembly: string, name: string): Promise<void> {
    return this.onBoard(() => this.notesApi.ignoreReference(assembly, name));
  }

  unignoreReference(id: string): Promise<void> {
    return this.onBoard(() => this.notesApi.unignoreReference(id));
  }

  /** Hides an issue of the vault check for everyone, with a reason. */
  dismissIssue(key: string, reason: string): Promise<void> {
    return this.onBoard(async () => {
      await this.notesApi.dismissIssue(key, reason);
    });
  }

  undismissIssue(id: string): Promise<void> {
    return this.onBoard(() => this.notesApi.undismissIssue(id));
  }

  setBoardSettings(patch: Partial<BoardSettings>): Promise<void> {
    return this.onBoard(() => this.notesApi.setSettings(patch));
  }

  // ----- Storage (MiniVault 2.0 prototype, see docs/drive-storage.md) -----

  /** Chooses where the vault's file contents live, for the whole team (storage.json on the board). */
  setStorage(storage: StorageSetting): Promise<void> {
    return this.onBoard(() => this.notesApi.setStorage(storage));
  }

  /**
   * Copies every version of every file in the vault from GitHub LFS to the Drive folder, before
   * the vault switches to Drive storage. Downloads all objects from GitHub LFS first (always
   * from GitHub, even if this computer already uses Drive), then uploads the ones the folder
   * does not have yet, so it can be run again after an interruption.
   */
  /**
   * The way back: copies every version of every file from the Drive folder to GitHub LFS,
   * before the vault switches back to GitHub storage. Downloads all objects through the Drive
   * agent (this computer must use Drive now), then uploads them with the normal Git LFS
   * transfer. Objects GitHub already has are skipped by Git LFS. The files also stay in Drive.
   */
  copyToGitHub(): Promise<{ objects: number }> {
    return this.serial(async () => {
      if (!this.opts.drive) throw new VaultError('err.driveNotUsed');
      const fetchArgs = ['lfs', 'fetch', '--all', REMOTE];
      const f = await this.g(fetchArgs, true);
      if (f.exitCode !== 0) throw driveError(f.stderr) ?? new GitError(fetchArgs, f.exitCode, f.stdout, f.stderr);
      const pushArgs = ['-c', 'lfs.standalonetransferagent=', 'lfs', 'push', '--all', REMOTE];
      const p = await this.g(pushArgs, true);
      if (p.exitCode !== 0) throw new VaultError('err.uploadFailed', { details: p.stderr.trim() });
      return { objects: (await localObjects(path.join(this.dir, '.git'))).length };
    });
  }

  copyToDrive(client: DriveClient, folderId: string, onProgress?: (done: number, total: number) => void): Promise<{ uploaded: number; skipped: number }> {
    return this.serial(async () => {
      const args = ['-c', 'lfs.standalonetransferagent=', 'lfs', 'fetch', '--all', REMOTE];
      const r = await this.g(args, true);
      if (r.exitCode !== 0) throw new GitError(args, r.exitCode, r.stdout, r.stderr);
      return copyObjectsToDrive(client, folderId, await localObjects(path.join(this.dir, '.git')), onProgress);
    });
  }

  setFolders(folders: string[] | null): Promise<void> {
    return this.serial(async () => {
      await this.assertWritable();
      if (folders === null || folders.length === 0) {
        await this.g(['sparse-checkout', 'disable']);
      } else {
        // Refuse to remove folders that contain local changes.
        const { modified, untracked } = await this.dirtyFiles();
        const keep = folders.map((f) => f.replace(/\/+$/, '') + '/');
        const lost = [...modified, ...untracked].filter((p) => p.includes('/') && !keep.some((k) => p.startsWith(k)));
        if (lost.length) throw new VaultError('err.foldersHaveChanges', { paths: lost.join(', ') });
        await this.g(['sparse-checkout', 'set', '--cone', '--', ...folders]);
      }
      await this.enforceReadOnly();
    });
  }

  /** All folders in the vault (for choosing what to download). */
  async allFolders(): Promise<string[]> {
    const ref = (await this.hasUpstream()) ? UPSTREAM : 'HEAD';
    const r = await this.g(['ls-tree', '-r', '-d', '--name-only', '-z', ref]);
    return splitZ(r.stdout);
  }
}

/** Turns errors from the comments store into messages the user can read. */
function noteError(e: unknown): VaultError {
  if (e instanceof VaultError) return e;
  if (e instanceof NotesError) {
    const key = ({
      empty: 'err.noteEmpty', notYours: 'err.noteNotYours', notFound: 'err.noteNotFound', conflict: 'err.noteConflict',
      ownReview: 'err.ownReview', reviewClosed: 'err.reviewClosed', notReviewer: 'err.notReviewer',
    } as const)[e.key];
    return new VaultError(key);
  }
  return new VaultError('err.notesOffline', { details: (e as Error).message });
}

function toVaultError(e: unknown): VaultError {
  return e instanceof VaultError ? e : new VaultError('err.uploadFailed', { details: (e as Error).message });
}

function UPSTREAM_OR_HEAD(hasUpstream: boolean): string {
  return hasUpstream ? UPSTREAM : 'HEAD';
}

function latestLetter(letters: string[]): string {
  return letters.reduce((best, l) => (revIndex(l) > revIndex(best) ? l : best));
}

async function rmrf(p: string): Promise<void> {
  // Read-only files on Windows must be made writable before they can be deleted.
  try {
    await fsp.rm(p, { recursive: true, force: true });
  } catch {
    const walk = async (d: string) => {
      for (const e of await fsp.readdir(d, { withFileTypes: true })) {
        const f = path.join(d, e.name);
        if (e.isDirectory()) await walk(f);
        else await fsp.chmod(f, 0o666).catch(() => undefined);
      }
    };
    await walk(p).catch(() => undefined);
    await fsp.rm(p, { recursive: true, force: true });
  }
}

export { GitError, looksLikeNetworkError };
