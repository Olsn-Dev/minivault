// MiniVault-kärnan: utcheckning, incheckning, lås, historik och revisioner
// ovanpå Git + Git LFS. Ingen GUI-kod här, så allt kan testas automatiskt.
//
// Säkerhetsregler som koden följer:
//  * Lokala ändringar skrivs aldrig över utan att anroparen uttryckligen godkänt det
//    (och då sparas alltid en säkerhetskopia först).
//  * Ett lås släpps först när uppladdningen (git push inkl. LFS) har lyckats.
//    Vad som ska låsas upp sparas i en journal i .git/minivault/, så att
//    en avbruten incheckning kan återupptas även efter omstart.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { git, GitError, looksLikeNetworkError, type GitContext, type RunResult } from './git.ts';

export const LOCKABLE_EXTENSIONS = ['sldprt', 'sldasm', 'slddrw', 'step', 'stp', 'pdf'];
export const REMOTE = 'origin';
export const BRANCH = 'main';
const UPSTREAM = `${REMOTE}/${BRANCH}`;

export type LockState = 'ledig' | 'utcheckad-av-mig' | 'utcheckad-av-annan';

export interface LockInfo {
  id: string;
  path: string;
  owner: string;
  lockedAt: string;
}

export interface FileEntry {
  path: string;
  lockable: boolean;
  /** false = ny fil som inte checkats in än. */
  tracked: boolean;
  /** false = filen ligger i en mapp som inte hämtats (selektiv hämtning). */
  inWorkspace: boolean;
  lockState: LockState;
  lock?: LockInfo;
  /** Ändrad lokalt jämfört med senast hämtade version (eller ny fil). */
  modified: boolean;
  /** Det finns en nyare version på servern. */
  newerOnServer: boolean;
  /** Incheckad lokalt men inte uppladdad än. */
  pendingUpload: boolean;
  /** Senast släppta revision, t.ex. "B". */
  revision?: string;
}

export interface VaultStatus {
  files: FileEntry[];
  ahead: number;
  behind: number;
  pending: Journal | null;
  folders: string[] | null;
}

export interface Journal {
  /** Filer som ska låsas upp när uppladdningen lyckats. */
  unlock: string[];
  startedAt: string;
}

export type GetLatestResult =
  | { ok: true; updated: string[]; backupDir?: string }
  | { ok: false; reason: 'lokala-ändringar'; conflicts: string[] }
  | { ok: false; reason: 'filer-öppna'; inUse: string[] };

export type CheckinResult =
  | { status: 'klar'; commit?: string }
  | { status: 'väntar'; uploaded: boolean; error: string };

export interface CheckoutResult {
  locked: string[];
  failed: { path: string; owner?: string; message: string }[];
  /** Om senaste-hämtningen stoppades av lokala ändringar eller öppna filer. */
  blocked?: Exclude<GetLatestResult, { ok: true }>;
}

export interface HistoryEntry {
  commit: string;
  author: string;
  date: string;
  message: string;
  revisions: string[];
}

export class VaultError extends Error {}

export function isLockable(p: string): boolean {
  const ext = path.extname(p).slice(1).toLowerCase();
  return LOCKABLE_EXTENSIONS.includes(ext);
}

/** Skiftlägesokänsligt glob-mönster, t.ex. *.[sS][lL][dD][pP][rR][tT]. */
function ciGlob(ext: string): string {
  return '*.' + [...ext].map((c) => `[${c.toLowerCase()}${c.toUpperCase()}]`).join('');
}

export function gitattributesContent(): string {
  const lines = LOCKABLE_EXTENSIONS.map((e) => `${ciGlob(e)} filter=lfs diff=lfs merge=lfs -text lockable`);
  return `# Skapad av MiniVault. Låsbara CAD-filer lagras i Git LFS.\n${lines.join('\n')}\n`;
}

export const GITIGNORE_CONTENT = `# Skapad av MiniVault
~$*
*.tmp
.DS_Store
Thumbs.db
desktop.ini
`;

// ---------- Revisionstaggar ----------

/** Revisionsbokstäver enligt vanlig praxis: I, O, Q, S, X och Z hoppas över. */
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

// ---------- Hjälpfunktioner ----------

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

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

// ---------- Vault ----------

export interface VaultOptions extends GitContext {
  /** GitHub-login för den inloggade användaren (jämförs med låsägare). */
  me: string;
  /** Endast för tester: explicit LFS-URL (på GitHub räknas den ut automatiskt). */
  lfsUrl?: string;
}

export class Vault {
  readonly dir: string;
  readonly opts: VaultOptions;
  private queue: Promise<unknown> = Promise.resolve();
  private busy = false;

  constructor(dir: string, opts: VaultOptions) {
    this.dir = dir;
    this.opts = opts;
  }

  // ----- Skapa / klona -----

  /**
   * Klonar ett befintligt arkiv. Om fjärrarkivet är tomt initieras det med
   * .gitattributes och .gitignore. `folders` = hämta bara dessa mappar.
   */
  static async clone(remoteUrl: string, dir: string, opts: VaultOptions, folders?: string[]): Promise<Vault> {
    if ((await exists(dir)) && (await fsp.readdir(dir)).length > 0) {
      throw new VaultError(`Mappen ${dir} är inte tom.`);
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
    if (folders && folders.length > 0) {
      await v.g(['sparse-checkout', 'set', '--cone', '--', ...folders]);
    }
    await v.g(['checkout', '-B', BRANCH, '--track', UPSTREAM]);
    await v.enforceReadOnly();
    return v;
  }

  /** Öppnar ett redan klonat arkiv. */
  static async open(dir: string, opts: VaultOptions): Promise<Vault> {
    if (!(await exists(path.join(dir, '.git')))) throw new VaultError(`${dir} är inte ett MiniVault-arkiv.`);
    const v = new Vault(dir, opts);
    await v.configure();
    return v;
  }

  private async initializeEmpty(): Promise<void> {
    await this.g(['checkout', '--orphan', BRANCH], true);
    await fsp.writeFile(path.join(this.dir, '.gitattributes'), gitattributesContent());
    await fsp.writeFile(path.join(this.dir, '.gitignore'), GITIGNORE_CONTENT);
    await this.g(['add', '.gitattributes', '.gitignore']);
    await this.g(['commit', '-m', 'Skapa MiniVault-arkiv']);
    await this.g(['push', '-u', REMOTE, `HEAD:refs/heads/${BRANCH}`]);
    await this.g(['branch', `--set-upstream-to=${UPSTREAM}`]);
  }

  /** Lokala inställningar som gör arkivet säkert att använda. Körs varje gång arkivet öppnas. */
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
      // Färre omförsök än standard (8) så att ett nätverksfel rapporteras inom rimlig tid.
      ['lfs.transfer.maxretries', '3'],
    ];
    if (this.opts.lfsUrl) settings.push(['lfs.url', this.opts.lfsUrl]);
    for (const [k, v] of settings) await this.g(['config', '--local', k, v]);
  }

  // ----- Kö: en operation åt gången -----

  /** Kör operationer i tur och ordning så att t.ex. bakgrundsuppdatering inte krockar med en incheckning. */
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

  // ----- Läs status -----

  async fetch(): Promise<void> {
    await this.g(['fetch', REMOTE, '--tags', '--force']);
  }

  /** LFS-serverns adress, t.ex. https://github.com/org/repo.git/info/lfs */
  async lfsEndpoint(): Promise<string> {
    if (this.opts.lfsUrl) return this.opts.lfsUrl.replace(/\/+$/, '');
    const url = (await this.g(['remote', 'get-url', REMOTE])).stdout.trim().replace(/\/+$/, '');
    return (url.endsWith('.git') ? url : url + '.git') + '/info/lfs';
  }

  /**
   * Alla lås på servern. Anropar LFS-API:t direkt i stället för `git lfs locks`,
   * eftersom det kommandot tyst returnerar en tom lista när servern inte svarar
   * (då skulle alla filer felaktigt se lediga ut).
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
        throw new VaultError(`Kunde inte nå servern för att läsa låsstatus: ${(e as Error).message}`);
      }
      if (!res.ok) throw new VaultError(`Kunde inte läsa låsstatus (HTTP ${res.status}).`);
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
    return splitZ((await this.g(['diff', '--name-only', '-z', `HEAD...${UPSTREAM}`])).stdout);
  }

  private async changedLocallyCommitted(): Promise<string[]> {
    if (!(await this.hasUpstream())) return [];
    return splitZ((await this.g(['diff', '--name-only', '-z', `${UPSTREAM}...HEAD`])).stdout);
  }

  /** Filer som är ändrade i arbetsmappen (inkl. nya, ej spårade filer). */
  private async dirtyFiles(): Promise<{ modified: Set<string>; untracked: Set<string> }> {
    const r = await this.g(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
    const modified = new Set<string>();
    const untracked = new Set<string>();
    const parts = r.stdout.split('\0');
    for (let i = 0; i < parts.length; i++) {
      const entry = parts[i];
      if (entry.length < 4) continue;
      const code = entry.slice(0, 2);
      const p = entry.slice(3);
      if (code === '??') untracked.add(p);
      else modified.add(p);
      if (code[0] === 'R' || code[0] === 'C') i++; // nästa del är ursprungsnamnet
    }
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
    if (!j || j.unlock.length === 0) {
      await fsp.rm(p, { force: true });
      return;
    }
    await fsp.mkdir(path.dirname(p), { recursive: true });
    const tmp = p + '.tmp';
    await fsp.writeFile(tmp, JSON.stringify(j, null, 2));
    await fsp.rename(tmp, p);
  }

  async sparseFolders(): Promise<string[] | null> {
    const r = await this.g(['config', '--bool', 'core.sparseCheckout'], true);
    if (r.stdout.trim() !== 'true') return null;
    const list = await this.g(['sparse-checkout', 'list']);
    return list.stdout.split('\n').filter(Boolean);
  }

  /**
   * Full status. `remote` = hämta lås och senaste från servern (annars bara lokalt).
   */
  status(opts: { remote?: boolean } = {}): Promise<VaultStatus> {
    return this.serial(() => this.statusInner(opts));
  }

  private async statusInner(opts: { remote?: boolean } = {}): Promise<VaultStatus> {
    let locks: LockInfo[] = [];
    if (opts.remote !== false) {
      await this.fetch();
      locks = await this.locks();
    }
    const lockByPath = new Map(locks.map((l) => [l.path, l]));

    const ls = await this.g(['ls-files', '-z', '-t']);
    const tracked = splitZ(ls.stdout).map((e) => ({ tag: e[0], path: e.slice(2) }));
    const { modified, untracked } = await this.dirtyFiles();
    const upstream = new Set(await this.changedUpstream());
    const pendingSet = new Set(await this.changedLocallyCommitted());
    const revs = await this.revisions();
    const { ahead, behind } = await this.aheadBehind();

    // Filer som bara finns på servern (nya sedan senaste hämtning) visas också.
    const onServerOnly: string[] = [];
    if (await this.hasUpstream()) {
      const r = await this.g(['diff', '--name-only', '--diff-filter=A', '-z', `HEAD...${UPSTREAM}`]);
      onServerOnly.push(...splitZ(r.stdout));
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
        lockState: !lock ? 'ledig' : lock.owner === this.opts.me ? 'utcheckad-av-mig' : 'utcheckad-av-annan',
        modified: modified.has(p) || untracked.has(p),
        newerOnServer: upstream.has(p),
        pendingUpload: pendingSet.has(p),
        revision: revList.length ? latestLetter(revList.map((r) => r.letter)) : undefined,
      });
    };
    for (const t of tracked) add(t.path, true, t.tag !== 'S');
    for (const u of untracked) add(u, false, true);
    for (const s of onServerOnly) add(s, true, false);
    // Låsta filer som inte finns lokalt alls (t.ex. ny fil som någon annan låst).
    for (const l of locks) add(l.path, true, false);

    files.sort((a, b) => a.path.localeCompare(b.path, 'sv'));
    return { files, ahead, behind, pending: await this.readJournal(), folders: await this.sparseFolders() };
  }

  // ----- Skrivskydd -----

  /** Låsbara filer som inte är utcheckade av mig ska vara skrivskyddade; mina ska vara skrivbara. */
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
        // filen finns inte lokalt
      }
    }
  }

  // ----- Hämta senaste -----

  /**
   * Hämtar senaste versionen av allt. Stoppar och rapporterar om lokala ändringar
   * skulle skrivas över, om inte de filerna finns med i `overwrite`
   * (då sparas en säkerhetskopia först).
   */
  getLatest(opts: { overwrite?: string[] } = {}): Promise<GetLatestResult> {
    return this.serial(() => this.getLatestInner(opts));
  }

  private async getLatestInner(opts: { overwrite?: string[] } = {}): Promise<GetLatestResult> {
    await this.fetch();
    const { ahead, behind } = await this.aheadBehind();
    if (behind === 0) {
      await this.enforceReadOnly();
      return { ok: true, updated: [] };
    }
    const changed = await this.changedUpstream();
    const { modified, untracked } = await this.dirtyFiles();
    const conflicts = changed.filter((p) => modified.has(p) || untracked.has(p));
    const allowed = new Set(opts.overwrite ?? []);
    const blocking = conflicts.filter((p) => !allowed.has(p));
    if (blocking.length > 0) return { ok: false, reason: 'lokala-ändringar', conflicts: blocking };

    const inUse = await this.filesInUse(changed);
    if (inUse.length > 0) return { ok: false, reason: 'filer-öppna', inUse };

    let backupDir: string | undefined;
    if (conflicts.length > 0) {
      backupDir = await this.backup(conflicts);
      for (const p of conflicts) {
        if (untracked.has(p)) await fsp.rm(path.join(this.dir, p), { force: true });
        else await this.forceRestore(p);
      }
    }

    if (ahead > 0) {
      // Egna incheckningar som väntar på uppladdning: lägg dem ovanpå serverns version.
      const r = await this.g(['rebase', UPSTREAM], true);
      if (r.exitCode !== 0) {
        await this.g(['rebase', '--abort'], true);
        throw new VaultError(`Kunde inte kombinera dina väntande incheckningar med serverns version:\n${r.stderr}`);
      }
    } else {
      await this.g(['merge', '--ff-only', UPSTREAM]);
    }
    await this.enforceReadOnly();
    return { ok: true, updated: changed, backupDir };
  }

  /** Återställer en fil till HEAD även om den är skrivskyddad. */
  private async forceRestore(p: string): Promise<void> {
    const abs = path.join(this.dir, p);
    try {
      const st = await fsp.stat(abs);
      await fsp.chmod(abs, st.mode | 0o200);
    } catch {
      /* finns inte */
    }
    await this.g(['checkout', 'HEAD', '--', p]);
  }

  /** Kopierar filer till .git/minivault/backup/<tid>/ och returnerar mappen. */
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

  /**
   * På Windows: filer som är öppna i t.ex. SolidWorks kan inte ersättas.
   * Testas genom att försöka byta namn fram och tillbaka.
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

  // ----- Checka ut -----

  checkout(paths: string[], opts: { overwrite?: string[] } = {}): Promise<CheckoutResult> {
    return this.serial(async () => {
      const res: CheckoutResult = { locked: [], failed: [] };
      for (const p of paths) {
        if (!isLockable(p)) {
          res.failed.push({ path: p, message: 'Filtypen kan inte checkas ut.' });
        }
      }
      const todo = paths.filter(isLockable);
      if (todo.length === 0) return res;

      // 1. Se till att vi har senaste versionen innan vi låser.
      const latest = await this.getLatestInner(opts);
      if (!latest.ok) {
        res.blocked = latest;
        return res;
      }

      // 2. Lås.
      for (const p of todo) {
        const r = await this.g(['lfs', 'lock', '--json', p], true);
        if (r.exitCode === 0) {
          res.locked.push(p);
          continue;
        }
        const owner = (await this.locks().catch(() => [])).find((l) => l.path === p)?.owner;
        if (owner === this.opts.me) {
          res.locked.push(p); // redan utcheckad av mig
        } else {
          res.failed.push({
            path: p,
            owner,
            message: owner ? `Utcheckad av ${owner}.` : `Kunde inte checka ut: ${r.stderr.trim()}`,
          });
        }
      }

      // 3. Om någon hann checka in en ny version mellan hämtning och låsning: hämta igen.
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

  // ----- Checka in -----

  checkin(paths: string[], message: string): Promise<CheckinResult> {
    return this.serial(async () => {
      if (!message.trim()) throw new VaultError('En kommentar krävs vid incheckning.');
      if (await this.readJournal()) {
        throw new VaultError('En tidigare incheckning väntar på uppladdning. Försök ladda upp den först.');
      }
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
            throw new VaultError(
              lock ? `${p} är utcheckad av ${lock.owner}, inte av dig.` : `${p} är inte utcheckad av dig.`,
            );
          }
          toUnlock.push(p);
        } else if (isNew && lock && lock.owner !== this.opts.me) {
          throw new VaultError(`${p} är låst av ${lock.owner}.`);
        } else if (lock && lock.owner === this.opts.me) {
          toUnlock.push(p);
        }
        if (modified.has(p) || isNew) toCommit.push(p);
      }

      // Journal först: om något avbryts vet vi vad som ska låsas upp senare.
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
      return r.status === 'klar' ? { status: 'klar', commit } : r;
    });
  }

  /** Återupptar en avbruten incheckning (uppladdning + upplåsning). */
  resumePending(): Promise<CheckinResult> {
    return this.serial(() => this.pushAndUnlock());
  }

  private async pushAndUnlock(): Promise<CheckinResult> {
    const journal = await this.readJournal();

    // 1. Ladda upp (LFS-filer först via pre-push, sedan commits). Försök igen om servern gått före.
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
        // Någon annan har laddat upp under tiden. Hämta och lägg våra incheckningar ovanpå.
        try {
          await this.fetch();
        } catch (e) {
          return { status: 'väntar', uploaded: false, error: (e as Error).message };
        }
        const rb = await this.g(['rebase', UPSTREAM], true);
        if (rb.exitCode !== 0) {
          await this.g(['rebase', '--abort'], true);
          return { status: 'väntar', uploaded: false, error: `Konflikt med serverns version: ${rb.stderr.trim()}` };
        }
        continue;
      }
      return { status: 'väntar', uploaded: false, error: err.trim() || 'Uppladdningen misslyckades.' };
    }
    if (!uploaded) return { status: 'väntar', uploaded: false, error: 'Uppladdningen misslyckades efter flera försök.' };

    // 2. Först nu: lås upp.
    if (journal) {
      const remaining: string[] = [];
      let lastErr = '';
      for (const p of journal.unlock) {
        const r = await this.g(['lfs', 'unlock', p], true);
        if (r.exitCode === 0 || /no matching locks|lock .* not found|not locked/i.test(r.stderr)) continue;
        remaining.push(p);
        lastErr = r.stderr.trim();
      }
      await this.writeJournal({ ...journal, unlock: remaining });
      if (remaining.length > 0) {
        return { status: 'väntar', uploaded: true, error: `Uppladdat, men kunde inte släppa låset: ${lastErr}` };
      }
    }
    await this.enforceReadOnly().catch(() => undefined);
    return { status: 'klar' };
  }

  // ----- Ångra utcheckning -----

  /**
   * Släpper låset. Om filen är ändrad krävs `discardChanges: true` (ändringarna sparas
   * då som säkerhetskopia innan filen återställs).
   */
  undoCheckout(
    paths: string[],
    opts: { discardChanges?: boolean } = {},
  ): Promise<{ ok: true; backupDir?: string } | { ok: false; modified: string[] }> {
    return this.serial(async () => {
      const journal = await this.readJournal();
      const pending = paths.filter((p) => journal?.unlock.includes(p));
      if (pending.length) throw new VaultError(`Väntar på uppladdning: ${pending.join(', ')}`);
      const { modified } = await this.dirtyFiles();
      const changed = paths.filter((p) => modified.has(p));
      if (changed.length > 0 && !opts.discardChanges) return { ok: false, modified: changed };
      let backupDir: string | undefined;
      if (changed.length > 0) {
        backupDir = await this.backup(changed);
        for (const p of changed) await this.forceRestore(p);
      }
      for (const p of paths) {
        const r = await this.g(['lfs', 'unlock', p], true);
        if (r.exitCode !== 0 && !/no matching locks|not locked/i.test(r.stderr)) {
          throw new VaultError(`Kunde inte släppa låset för ${p}: ${r.stderr.trim()}`);
        }
      }
      await this.enforceReadOnly();
      return { ok: true, backupDir };
    });
  }

  // ----- Tvinga upplåsning -----

  forceUnlock(p: string): Promise<LockInfo> {
    return this.serial(async () => {
      const lock = (await this.locks()).find((l) => l.path === p);
      if (!lock) throw new VaultError(`${p} är inte utcheckad.`);
      await this.g(['lfs', 'unlock', '--force', '--id', lock.id]);
      await this.enforceReadOnly();
      return lock;
    });
  }

  // ----- Lägg till filer -----

  /** Kopierar in filer i arkivet. De checkas in med checkin(). Skriver aldrig över. */
  addFiles(sources: string[], destFolder: string): Promise<string[]> {
    return this.serial(async () => {
      const added: string[] = [];
      const targetDir = path.join(this.dir, destFolder);
      const rel = path.relative(this.dir, targetDir);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new VaultError('Målmappen ligger utanför arkivet.');
      await fsp.mkdir(targetDir, { recursive: true });
      for (const src of sources) {
        const name = path.basename(src);
        if (name.startsWith('~$')) continue;
        const dst = path.join(targetDir, name);
        if (await exists(dst)) throw new VaultError(`${toPosix(path.relative(this.dir, dst))} finns redan.`);
      }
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

  // ----- Historik och äldre versioner -----

  history(p: string): Promise<HistoryEntry[]> {
    return this.serial(async () => {
      const r = await this.g(['log', UPSTREAM_OR_HEAD(await this.hasUpstream()), '--follow', '--format=%H%x1f%an%x1f%aI%x1f%B%x1e', '--', p]);
      const revs = (await this.revisions()).get(p) ?? [];
      return r.stdout
        .split('\x1e')
        .map((s) => s.trim())
        .filter(Boolean)
        .map((rec) => {
          const [commit, author, date, msg] = rec.split('\x1f');
          return {
            commit,
            author,
            date,
            message: msg.trim(),
            revisions: revs.filter((x) => x.commit === commit).map((x) => x.letter),
          };
        });
    });
  }

  /** Sparar en äldre version av filen som en kopia (skriver aldrig över). */
  saveVersion(p: string, commit: string, destFile: string): Promise<string> {
    return this.serial(async () => {
      if (await exists(destFile)) throw new VaultError(`${destFile} finns redan.`);
      const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'minivault-'));
      try {
        // .gitattributes måste finnas i den tillfälliga arbetsmappen först, annars körs inte LFS-filtret
        // och man får bara pekarfilen.
        const env = { GIT_INDEX_FILE: path.join(tmp, '.index') };
        await git(['--work-tree', tmp, 'checkout', commit, '--', '.gitattributes'], this.dir, this.opts, { env, allowFail: true });
        await git(['--work-tree', tmp, 'checkout', commit, '--', p], this.dir, this.opts, { env });
        await fsp.mkdir(path.dirname(destFile), { recursive: true });
        await fsp.copyFile(path.join(tmp, p), destFile, fs.constants.COPYFILE_EXCL);
        const st = await fsp.stat(destFile);
        await fsp.chmod(destFile, st.mode | 0o200);
        return destFile;
      } finally {
        await rmrf(tmp);
      }
    });
  }

  /** Ersätter arbetsfilen med en äldre version. Kräver att filen är utcheckad av mig. */
  restoreVersion(p: string, commit: string): Promise<{ backupDir: string }> {
    return this.serial(async () => {
      const lock = (await this.locks()).find((l) => l.path === p);
      if (!lock || lock.owner !== this.opts.me) throw new VaultError('Checka ut filen först.');
      const backupDir = await this.backup([p]);
      await this.g(['checkout', commit, '--', p]);
      await this.g(['reset', '-q', '--', p]); // behåll som ändring i arbetsmappen, inte i indexet
      return { backupDir };
    });
  }

  // ----- Revisioner -----

  /** Släpper nästa revision för varje fil. Filerna måste vara incheckade och uppladdade. */
  release(paths: string[], message: string): Promise<{ path: string; revision: string }[]> {
    return this.serial(async () => {
      await this.fetch();
      const { modified, untracked } = await this.dirtyFiles();
      const pending = new Set(await this.changedLocallyCommitted());
      const upstream = new Set(await this.changedUpstream());
      const revs = await this.revisions();
      const tags: { path: string; revision: string; tag: string; commit: string }[] = [];
      for (const p of paths) {
        if (untracked.has(p)) throw new VaultError(`${p} är inte incheckad.`);
        if (modified.has(p)) throw new VaultError(`${p} har ändringar som inte är incheckade.`);
        if (pending.has(p)) throw new VaultError(`${p} väntar på uppladdning.`);
        if (upstream.has(p)) throw new VaultError(`Det finns en nyare version av ${p}. Hämta senaste först.`);
        const commit = (await this.g(['log', '-1', '--format=%H', UPSTREAM, '--', p])).stdout.trim();
        if (!commit) throw new VaultError(`${p} finns inte på servern.`);
        const existing = revs.get(p) ?? [];
        if (existing.some((x) => x.commit === commit)) {
          throw new VaultError(`Den här versionen av ${p} är redan släppt som ${existing.find((x) => x.commit === commit)!.letter}.`);
        }
        const letter = nextRevision(existing.map((x) => x.letter));
        tags.push({ path: p, revision: letter, tag: revisionTag(p, letter), commit });
      }
      for (const t of tags) {
        const body = `Revision ${t.revision}: ${t.path}\n\n${message.trim()}`;
        await this.g(['tag', '-a', t.tag, '-m', body, t.commit]);
      }
      const r = await this.g(['push', '--atomic', REMOTE, ...tags.map((t) => `refs/tags/${t.tag}`)], true);
      if (r.exitCode !== 0) {
        for (const t of tags) await this.g(['tag', '-d', t.tag], true);
        throw new VaultError(`Kunde inte släppa revision: ${r.stderr.trim()}`);
      }
      return tags.map(({ path, revision }) => ({ path, revision }));
    });
  }

  // ----- Selektiv hämtning -----

  /** null = hämta allt. Annars bara dessa mappar (filer i roten hämtas alltid). */
  setFolders(folders: string[] | null): Promise<void> {
    return this.serial(async () => {
      if (folders === null || folders.length === 0) {
        await this.g(['sparse-checkout', 'disable']);
      } else {
        // Vägra ta bort mappar med lokala ändringar.
        const { modified, untracked } = await this.dirtyFiles();
        const keep = folders.map((f) => f.replace(/\/+$/, '') + '/');
        const lost = [...modified, ...untracked].filter((p) => p.includes('/') && !keep.some((k) => p.startsWith(k)));
        if (lost.length) throw new VaultError(`Dessa filer har lokala ändringar och skulle försvinna: ${lost.join(', ')}`);
        await this.g(['sparse-checkout', 'set', '--cone', '--', ...folders]);
      }
      await this.enforceReadOnly();
    });
  }

  /** Alla mappar i arkivet (för att välja vad som ska hämtas). */
  async allFolders(): Promise<string[]> {
    const ref = (await this.hasUpstream()) ? UPSTREAM : 'HEAD';
    const r = await this.g(['ls-tree', '-r', '-d', '--name-only', '-z', ref]);
    return splitZ(r.stdout);
  }
}

function UPSTREAM_OR_HEAD(hasUpstream: boolean): string {
  return hasUpstream ? UPSTREAM : 'HEAD';
}

function latestLetter(letters: string[]): string {
  return letters.reduce((best, l) => (revIndex(l) > revIndex(best) ? l : best));
}

async function rmrf(p: string): Promise<void> {
  // Skrivskyddade filer på Windows kräver att skrivskyddet tas bort först.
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
