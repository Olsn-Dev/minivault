// Electron main process: owns the GitHub session and the open vault, and answers the UI over IPC.
import { app, BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { git, GitError } from '../core/git.ts';
import { GitHubClient, GitHubError, noreplyEmail, isValidRepoName, type GitHubUser, type DeviceCode } from '../core/github.ts';
import { Vault, VaultError, type CheckinResult } from '../core/vault.ts';
import { isLang, t, type MessageKey } from '../i18n/index.ts';
import { API_METHODS, type ErrorInfo, type MiniVaultApi, type Result, type VaultRef, type CheckinView } from '../shared/api.ts';
import { fill, loadEndpoints } from './config.ts';
import { loadSettings, saveSettings } from './settings.ts';
import { deleteToken, loadToken, saveToken } from './token-store.ts';
import { checkUpdate, installUpdate, updateProgress } from './updater.ts';
import { UpdateError } from '../core/update.ts';

// Point dugite at the bundled Git folder. In the packaged app it lives in resources/git.
process.env.LOCAL_GIT_DIRECTORY = app.isPackaged
  ? path.join(process.resourcesPath, 'git')
  : path.join(app.getAppPath(), 'node_modules', 'dugite', 'git');

// Lets the dev script run several instances side by side, one per test user.
if (process.env.MINIVAULT_USER_DATA) app.setPath('userData', process.env.MINIVAULT_USER_DATA);

async function versions() {
  const cwd = app.getPath('temp');
  const g = await git(['--version'], cwd, {});
  const l = await git(['lfs', 'version'], cwd, {});
  return { git: g.stdout.trim(), lfs: l.stdout.trim() };
}

// `MiniVault --selftest`: checks that the bundled Git/LFS can run, then exits (used in CI).
if (process.argv.includes('--selftest')) {
  try {
    const v = await versions();
    console.log(`SELFTEST OK\n${v.git}\n${v.lfs}`);
    app.exit(0);
  } catch (e) {
    console.error('SELFTEST FAIL', e);
    app.exit(1);
  }
}

// ---------- Automated UI tests ----------
// With MINIVAULT_AUTOMATION=1 (only honoured against the fake GitHub of `npm run dev`), file
// dialogs take their answer from <userData>/automation-dialog.json (a JSON array of paths)
// and nothing is opened outside the app (browser, clipboard, Finder/Explorer, other programs).
const automation = Boolean(process.env.MINIVAULT_GITHUB_WEB) && process.env.MINIVAULT_AUTOMATION === '1';

function automationAnswer(): string[] | null {
  const f = path.join(app.getPath('userData'), 'automation-dialog.json');
  try {
    const v = JSON.parse(fs.readFileSync(f, 'utf8')) as string[];
    fs.rmSync(f, { force: true });
    return v;
  } catch {
    return null;
  }
}

async function openDialog(opts: Electron.OpenDialogOptions): Promise<string[]> {
  if (automation) return automationAnswer() ?? [];
  const win = BrowserWindow.getFocusedWindow();
  const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  return r.canceled ? [] : r.filePaths;
}

async function saveDialog(opts: Electron.SaveDialogOptions): Promise<string | null> {
  if (automation) return automationAnswer()?.[0] ?? null;
  const win = BrowserWindow.getFocusedWindow();
  const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
  return r.canceled || !r.filePath ? null : r.filePath;
}

/** Runs an action that leaves the app (browser, clipboard, other programs) unless automated. */
async function outside(what: string, fn: () => unknown): Promise<void> {
  if (automation) console.log(`[automation] skipped: ${what}`);
  else await fn();
}

// ---------- State ----------

const endpoints = loadEndpoints();
const github = new GitHubClient(endpoints);
let settings = loadSettings();
let token: string | null = null;
let user: GitHubUser | null = null;
let pendingSignIn: { code: DeviceCode; abort: AbortController } | null = null;
let vault: Vault | null = null;
let vaultRef: VaultRef | null = null;
const displayNames = new Map<string, string>();

function globalGitConfig(): string {
  const p = path.join(app.getPath('userData'), 'gitconfig');
  if (!fs.existsSync(p)) {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '');
  }
  return p;
}

function vaultOptions(owner: string, repo: string) {
  if (!token || !user) throw new VaultError('err.notSignedIn');
  return {
    me: user.login,
    auth: { token, urlPrefix: endpoints.authPrefix },
    identity: { name: user.name || user.login, email: noreplyEmail(user) },
    globalConfigPath: globalGitConfig(),
    lfsUrl: endpoints.lfsTemplate ? fill(endpoints.lfsTemplate, owner, repo) : undefined,
  };
}

function requireVault(): Vault {
  if (!vault) throw new VaultError('err.noVaultOpen');
  return vault;
}

function rememberVault(ref: VaultRef) {
  settings = {
    ...settings,
    vaults: [ref, ...settings.vaults.filter((v) => v.dir !== ref.dir)],
    lastVault: ref.dir,
  };
  saveSettings(settings);
}

// ---------- Errors ----------

function toErrorInfo(e: unknown): ErrorInfo {
  if (e instanceof VaultError) return { key: e.key, params: e.params };
  if (e instanceof GitHubError) return { key: `gh.${e.code}` as MessageKey, params: { details: e.message } };
  if (e instanceof UpdateError) return { key: `update.err.${e.code}` as MessageKey, params: { details: e.message } };
  if (e instanceof GitError) {
    const details = (e.stderr || e.stdout).trim().split('\n').slice(-6).join('\n');
    return { key: 'err.git', params: { details } };
  }
  return { key: 'err.unexpected', params: { details: e instanceof Error ? e.message : String(e) } };
}

async function wrap<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    console.error(e);
    return { ok: false, error: toErrorInfo(e) };
  }
}

function checkinView(r: CheckinResult): CheckinView {
  return r.status === 'done' ? { status: 'done' } : { status: 'pending', uploaded: r.uploaded, error: toErrorInfo(r.error) };
}

const CLOUD_FOLDER = /onedrive|dropbox|google ?drive|icloud|mobile documents|box sync|\/box\//i;

// ---------- API ----------

const api: MiniVaultApi = {
  async appInfo() {
    return { platform: process.platform, version: app.getVersion(), language: settings.language };
  },
  async setLanguage(lang) {
    if (!isLang(lang)) return;
    settings = { ...settings, language: lang };
    saveSettings(settings);
  },

  // ----- Sign-in -----
  currentUser: () =>
    wrap(async () => {
      const configured = Boolean(endpoints.clientId);
      if (!token) token = loadToken();
      if (!token) return { user: null, configured };
      try {
        user = await github.getUser(token);
      } catch (e) {
        if (e instanceof GitHubError && e.code === 'unauthorized') {
          deleteToken();
          token = null;
          user = null;
          return { user: null, configured };
        }
        throw e;
      }
      return { user, configured };
    }),
  startSignIn: () =>
    wrap(async () => {
      pendingSignIn?.abort.abort(new Error('restarted'));
      const code = await github.requestDeviceCode();
      pendingSignIn = { code, abort: new AbortController() };
      await outside('copy code', () => clipboard.writeText(code.userCode));
      return { userCode: code.userCode, verificationUri: code.verificationUri, expiresIn: code.expiresIn };
    }),
  waitSignIn: (remember) =>
    wrap(async () => {
      const p = pendingSignIn;
      if (!p) throw new VaultError('err.notSignedIn');
      const newToken = await github.pollForToken(p.code, p.abort.signal);
      const u = await github.getUser(newToken);
      token = newToken;
      user = u;
      saveToken(newToken, remember !== false);
      pendingSignIn = null;
      return u;
    }),
  async cancelSignIn() {
    pendingSignIn?.abort.abort(new Error('cancelled'));
    pendingSignIn = null;
  },
  async openSignInPage() {
    const p = pendingSignIn;
    if (p) await outside(`open ${p.code.verificationUri}`, () => shell.openExternal(p.code.verificationUri));
  },
  async signOut() {
    deleteToken();
    token = null;
    user = null;
    vault = null;
    vaultRef = null;
  },

  // ----- Repositories -----
  listRepos: () => wrap(async () => github.listRepos(requireToken())),
  listOrgs: () => wrap(async () => github.listOrgs(requireToken(), user?.login)),
  createRepo: (org, name) =>
    wrap(async () => {
      if (!isValidRepoName(name)) throw new VaultError('err.invalidRepoName');
      return github.createRepo(requireToken(), org, name, 'MiniVault: SolidWorks files');
    }),

  // ----- Vaults -----
  async knownVaults() {
    return settings.vaults.filter((v) => fs.existsSync(path.join(v.dir, '.git')));
  },
  async chooseFolder() {
    const r = await openDialog({ properties: ['openDirectory', 'createDirectory'] });
    return r[0] ?? null;
  },
  async folderWarning(dir) {
    if (CLOUD_FOLDER.test(dir)) return 'cloud';
    // An earlier clone of the same vault may be reopened.
    if (fs.existsSync(path.join(dir, '.git'))) return null;
    try {
      if (fs.readdirSync(dir).length > 0) return 'notEmpty';
    } catch {
      // does not exist yet: fine
    }
    return null;
  },
  setupVault: (owner, repo, parentDir, selective) =>
    wrap(async () => {
      const dir = path.join(parentDir, repo);
      const opts = vaultOptions(owner, repo);
      const remote = fill(endpoints.remoteTemplate, owner, repo);
      if (fs.existsSync(path.join(dir, '.git'))) {
        // Already cloned here before: just open it again.
        vault = await Vault.open(dir, opts);
      } else {
        vault = await Vault.clone(remote, dir, opts, selective ? [] : undefined);
      }
      vaultRef = { dir, owner, repo };
      rememberVault(vaultRef);
      return vaultRef;
    }),
  openVault: (dir) =>
    wrap(async () => {
      const ref = settings.vaults.find((v) => v.dir === dir);
      if (!ref) throw new VaultError('err.notAVault', { dir });
      vault = await Vault.open(dir, vaultOptions(ref.owner, ref.repo));
      vaultRef = ref;
      rememberVault(ref);
      return ref;
    }),
  async closeVault() {
    vault = null;
    vaultRef = null;
    settings = { ...settings, lastVault: undefined };
    saveSettings(settings);
  },
  async forgetVault(dir) {
    settings = { ...settings, vaults: settings.vaults.filter((v) => v.dir !== dir) };
    saveSettings(settings);
  },

  // ----- Vault operations -----
  status: (fetch) =>
    wrap(async () => {
      const v = requireVault();
      const s = await v.status({ remote: true, fetch });
      const owners = [...new Set(s.files.map((f) => f.lock?.owner).filter((o): o is string => Boolean(o)))];
      await Promise.all(
        owners
          .filter((o) => !displayNames.has(o))
          .map(async (o) => displayNames.set(o, await github.getDisplayName(requireToken(), o))),
      );
      return { ...s, names: Object.fromEntries(owners.map((o) => [o, displayNames.get(o) ?? o])), checkedAt: new Date().toISOString() };
    }),
  getLatest: (overwrite) => wrap(() => requireVault().getLatest({ overwrite })),
  checkout: (paths, overwrite) =>
    wrap(async () => {
      const r = await requireVault().checkout(paths, { overwrite });
      return { ...r, failed: r.failed.map((f) => ({ path: f.path, owner: f.owner, error: toErrorInfo(f.error) })) };
    }),
  checkin: (paths, message) => wrap(async () => checkinView(await requireVault().checkin(paths, message))),
  resumeUpload: () => wrap(async () => checkinView(await requireVault().resumePending())),
  undoCheckout: (paths, discard) => wrap(() => requireVault().undoCheckout(paths, { discardChanges: discard })),
  forceUnlock: (p) =>
    wrap(async () => {
      await requireVault().forceUnlock(p);
    }),
  addFiles: (destFolder) =>
    wrap(async () => {
      const v = requireVault();
      const files = await openDialog({ properties: ['openFile', 'multiSelections'] });
      if (files.length === 0) return [];
      return v.addFiles(files, destFolder);
    }),
  createFolder: (folder) => wrap(async () => checkinView(await requireVault().createFolder(folder))),
  moveFiles: (paths, dest) => wrap(async () => checkinView(await requireVault().moveFiles(paths, dest))),
  deleteFiles: (paths, message) =>
    wrap(async () => {
      const r = await requireVault().deleteFiles(paths, message);
      return { ...checkinView(r), backupDir: r.backupDir };
    }),
  history: (p) => wrap(() => requireVault().history(p)),
  saveVersion: (p, commit, label) =>
    wrap(async () => {
      const v = requireVault();
      const ext = path.extname(p);
      const base = path.basename(p, ext);
      const defaultPath = path.join(app.getPath('documents'), `${base}_${label}${ext}`);
      const target = await saveDialog({ defaultPath });
      if (!target) return null;
      // Never save the copy inside the vault folder: it would show up as a new file.
      if (path.resolve(target).startsWith(path.resolve(v.dir) + path.sep)) throw new VaultError('err.copyInsideVault');
      await v.saveVersion(p, commit, target);
      await outside('show saved copy', () => shell.showItemInFolder(target));
      return target;
    }),
  release: (paths, message) => wrap(() => requireVault().release(paths, message)),
  folders: () =>
    wrap(async () => {
      const v = requireVault();
      return { all: await v.allFolders(), selected: await v.sparseFolders() };
    }),
  setFolders: (folders) => wrap(() => requireVault().setFolders(folders)),
  openFile: (p) =>
    wrap(async () => {
      const v = requireVault();
      let err = '';
      await outside(`open ${p}`, async () => (err = await shell.openPath(path.join(v.dir, p))));
      if (err) throw new VaultError('err.openFailed', { details: err });
    }),
  async showInFolder(p) {
    const v = vault;
    if (v) await outside('show in folder', () => shell.showItemInFolder(path.join(v.dir, p)));
  },
  checkUpdate: () => wrap(() => checkUpdate(settings.language, token ?? loadToken())),
  installUpdate: () => wrap(() => installUpdate()),
  async updateProgress() {
    return updateProgress();
  },
  async openUpdatePage(url) {
    if (url.startsWith('https://github.com/')) await outside(`open ${url}`, () => shell.openExternal(url));
  },
  async openBackup(dir) {
    if (vault && path.resolve(dir).startsWith(path.resolve(vault.dir))) await outside('open backup', () => shell.openPath(dir));
  },
};

function requireToken(): string {
  if (!token) throw new VaultError('err.notSignedIn');
  return token;
}

for (const name of API_METHODS) {
  const fn = api[name] as (...args: unknown[]) => Promise<unknown>;
  ipcMain.handle(`mv:${name}`, (_e, ...args: unknown[]) => fn(...args));
}

// ---------- Window ----------

function createWindow() {
  const win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 820,
    minHeight: 520,
    title: 'MiniVault',
    backgroundColor: '#f6f8fb',
    webPreferences: {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  win.removeMenu();
  win.loadFile(path.join(import.meta.dirname, 'index.html'));
  // Links open in the user's browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void outside(`open ${url}`, () => shell.openExternal(url));
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
}

if (!process.argv.includes('--selftest')) {
  app.whenReady().then(createWindow);
  app.on('window-all-closed', () => app.quit());
}

// Used by translated window titles etc. in the future.
export const translate = (key: MessageKey) => t(settings.language, key);
