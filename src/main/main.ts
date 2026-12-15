// Electron main process: owns the GitHub session and the open vault, and answers the UI over IPC.
import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, nativeTheme, powerMonitor, shell } from 'electron';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { git, GitError } from '../core/git.ts';
import { GitHubClient, GitHubError, noreplyEmail, isValidRepoName, type GitHubUser, type DeviceCode, type TokenSet } from '../core/github.ts';
import { Vault, VaultError, type CheckinResult } from '../core/vault.ts';
import { isLang, t, type MessageKey } from '../i18n/index.ts';
import { API_METHODS, type ErrorInfo, type MiniVaultApi, type Result, type VaultRef, type CheckinView, type MenuState, type FileLink, type MyStatus, type ConnectionStep } from '../shared/api.ts';
import { makeLink, parseLink } from '../shared/link.ts';
import { redact } from '../core/redact.ts';
import { ISSUES_URL, issueUrl } from '../core/report.ts';
import { fill, loadEndpoints } from './config.ts';
import { loadSettings, saveSettings } from './settings.ts';
import { deleteToken, loadSession, saveSession } from './token-store.ts';
import { TokenKeeper } from '../core/token-keeper.ts';
import { GoogleAuth, GoogleError } from '../core/google.ts';
import { DriveClient, DriveError, folderUrl, tokenFromFile, type DriveAgentConfig, type DriveQuota, type StorageSetting } from '../core/drive.ts';
import { embeddedGoogleSecret } from './embedded-secret.ts';
import { accessTokenFile, clientFileHint, deleteGoogleSession, loadGoogleClientSecret, loadGoogleSession, saveGoogleSession } from './google-store.ts';
import { checkUpdate, cleanUpdates, installUpdate, startSetupUpdate, updateProgress } from './updater.ts';
import { UpdateError } from '../core/update.ts';
import { csvSeparator, toCsv } from '../core/export.ts';
import { billOfMaterials, totals } from '../core/structure.ts';
import { description, material, partNumber, versionLabel } from '../core/labels.ts';
import { setAppMenu } from './menu.ts';
import { exportFiles, exportTarget, makeWritableInSolidWorks, solidWorksAvailable, writeProperties } from './solidworks-bridge.ts';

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

/**
 * Uses the bundled Git and Git LFS for real, offline: a repository with a file in LFS, cloned
 * and its LFS content downloaded again, and Git's HTTPS helper present. Catches a bundled Git
 * that lost a part it needs (see scripts/prune-git.mjs).
 */
async function selfTestGit(): Promise<void> {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mv-selftest-'));
  try {
    const ctx = { identity: { name: 'MiniVault self-test', email: 'selftest@example.com' } };
    const a = path.join(tmp, 'a');
    const b = path.join(tmp, 'b');
    fs.mkdirSync(a);
    await git(['init', '-q'], a, ctx);
    await git(['lfs', 'install', '--local'], a, ctx);
    fs.writeFileSync(path.join(a, '.gitattributes'), '*.sldprt filter=lfs diff=lfs merge=lfs -text lockable\n');
    const content = Buffer.alloc(4096, 'selftest');
    fs.writeFileSync(path.join(a, 'part.sldprt'), content);
    await git(['add', '.gitattributes', 'part.sldprt'], a, ctx);
    await git(['commit', '-q', '-m', 'self-test'], a, ctx);
    if (!(await git(['lfs', 'ls-files', '--name-only'], a, ctx)).stdout.includes('part.sldprt')) throw new Error('the file is not in Git LFS');
    // file:///C:/… on Windows, file:///Users/… on macOS.
    const url = `file://${a.startsWith('/') ? '' : '/'}${a.replace(/\\/g, '/')}`;
    await git(['clone', '-q', url, b], tmp, ctx);
    await git(['lfs', 'pull'], b, ctx);
    if (!fs.readFileSync(path.join(b, 'part.sldprt')).equals(content)) throw new Error('Git LFS did not download the file');
    // Git's HTTPS helper must be there: asking a local port where nothing listens has to fail
    // with a connection error, not with "unable to find remote helper".
    const r = await git(['ls-remote', 'https://127.0.0.1:9/selftest.git'], tmp, ctx, { allowFail: true });
    if (/remote helper|not a git command|unable to find/i.test(r.stderr)) throw new Error(`Git cannot use HTTPS: ${r.stderr.trim()}`);
  } finally {
    // Best effort: on Windows Git can still hold the folder for a moment, and it is in Temp anyway.
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    } catch {
      // Left for Windows to clean up.
    }
  }
}

// `MiniVault --selftest`: checks that the bundled Git/LFS can run and work, then exits (used in CI).
// On Windows the app has no console, so `--selftest-log=<file>` also writes the result there.
if (process.argv.includes('--selftest')) {
  const logArg = process.argv.find((a) => a.startsWith('--selftest-log='));
  const report = (text: string) => {
    if (logArg) fs.writeFileSync(logArg.slice('--selftest-log='.length), `${text}\n`);
  };
  try {
    const v = await versions();
    await selfTestGit();
    const text = `SELFTEST OK\n${v.git}\n${v.lfs}\nGit and Git LFS work (commit, clone, LFS download)`;
    console.log(text);
    report(text);
    app.exit(0);
  } catch (e) {
    const err = e as Error & { stderr?: string; stdout?: string };
    const text = `SELFTEST FAIL ${err.stack ?? String(e)}${err.stderr ? `\nstderr: ${err.stderr}` : ''}${err.stdout ? `\nstdout: ${err.stdout}` : ''}`;
    console.error(text);
    report(text);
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
// The interface follows prefers-color-scheme, which Electron takes from this.
nativeTheme.themeSource = settings.theme;
/** "Remember me": keep the tokens on disk, so a renewed token must be saved too. */
let remember = true;
/** Shared with every vault, so Git and Git LFS use a renewed token at once. */
const gitAuth = { token: '', urlPrefix: endpoints.authPrefix };
const keeper = new TokenKeeper(github, (t) => {
  if (t) {
    gitAuth.token = t.token;
    saveSession(t, remember);
  } else {
    forgetSignIn(); // the refresh token is no longer valid: sign in again
  }
});
let user: GitHubUser | null = null;

// ----- Google (Drive storage, 2.0 prototype; see docs/drive-storage.md) -----
const googleAuth = new GoogleAuth({
  oauthUrl: endpoints.googleOauthUrl,
  clientId: endpoints.googleClientId,
  // Development: the dev server's or the downloaded client file; release builds: built in.
  clientSecret: () => endpoints.googleClientSecret ?? embeddedGoogleSecret() ?? loadGoogleClientSecret(endpoints.googleClientId),
});
const googleKeeper = new TokenKeeper(googleAuth, (t) => {
  if (t) saveGoogleSession(t, remember);
  else forgetGoogle(); // the refresh token no longer works: sign in to Google again
});
let googleAccount: { email: string; name: string } | null = null;
let pendingGoogle: { code: DeviceCode; abort: AbortController } | null = null;
/** Progress of copying a vault's files to Drive (Switch to Google Drive storage). */
let driveCopy = { running: false, done: 0, total: 0 };

/** Talks to Drive with the signed-in Google account (the same token file the agent reads). */
function driveClient(): DriveClient {
  if (!googleKeeper.tokens) throw new VaultError('err.driveNotSignedIn');
  return new DriveClient({ apiBase: endpoints.googleApiUrl, token: tokenFromFile(accessTokenFile()) });
}

/** How this computer reaches a vault's Drive folder (see VaultOptions.storageFor). */
function storageFor(s: StorageSetting): DriveAgentConfig | null {
  if (s.kind !== 'google-drive' || !s.folderId) return null;
  const apiBase = endpoints.googleApiUrl.replace(/\/+$/, '');
  return { folderId: s.folderId, tokenFile: accessTokenFile(), ...(apiBase !== 'https://www.googleapis.com' ? { apiBase } : {}) };
}

function forgetGoogle() {
  deleteGoogleSession();
  googleKeeper.set(null);
  googleAccount = null;
}

/** Picks up a remembered Google sign-in at start (only when a vault needs it does it matter). */
async function restoreGoogle(): Promise<void> {
  if (googleKeeper.tokens || !googleAuth.configured) return;
  const stored = loadGoogleSession();
  if (!stored) return;
  googleKeeper.set({ ...stored, expiresAt: 0 }); // renew at once: the stored access token may be old
  await googleKeeper.ensureFresh();
}
let pendingSignIn: { code: DeviceCode; abort: AbortController } | null = null;
let vault: Vault | null = null;
/** Files I have checked out, from the latest status (for the reminder when the window closes). */
let myCheckouts = 0;
/** My check-outs that I have not changed: they can be released without losing anything. */
let myUnchanged: string[] = [];
const unchangedOf = (files: { path: string; lockState: string; tracked: boolean; modified: boolean; pendingUpload?: boolean }[]) =>
  files.filter((f) => f.lockState === 'locked-by-me' && f.tracked && !f.modified && !f.pendingUpload).map((f) => f.path);
let vaultRef: VaultRef | null = null;
/** The file last opened through MiniVault (shared with the team only if the user wants). */
let lastOpened: string | undefined;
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
  if (!keeper.tokens || !user) throw new VaultError('err.notSignedIn');
  return {
    me: user.login,
    auth: gitAuth,
    identity: { name: user.name || user.login, email: noreplyEmail(user) },
    globalConfigPath: globalGitConfig(),
    lfsUrl: endpoints.lfsTemplate ? fill(endpoints.lfsTemplate, owner, repo) : undefined,
    writeProperties: propertyWriter(),
    shrinkPreview,
    storageFor,
  };
}

/** A preview small enough to share in a file summary: 200 pixels wide, as JPEG. */
function shrinkPreview(picture: Buffer): Buffer | null {
  const img = nativeImage.createFromBuffer(picture);
  if (img.isEmpty()) return null;
  const small = img.getSize().width > 200 ? img.resize({ width: 200, quality: 'good' }) : img;
  return small.toJPEG(80);
}

let summaryTimer: NodeJS.Timeout | null = null;
let summaryRunning = false;

/**
 * Shares summaries of the files on this computer a little later, in the background, so that
 * computers that only view the vault can show the structure. Errors are ignored: it is tried
 * again after the next check-in or the next time the vault is opened.
 */
function shareSummariesSoon(delay = 5_000) {
  if (summaryTimer) clearTimeout(summaryTimer);
  summaryTimer = setTimeout(async () => {
    summaryTimer = null;
    const v = vault;
    if (!v || summaryRunning) return;
    summaryRunning = true;
    try {
      // Up to 200 per round; keep going while there are more.
      while (vault === v && (await v.publishSummaries()) >= 200);
    } catch (e) {
      console.warn('sharing file summaries failed:', (e as Error).message);
    } finally {
      summaryRunning = false;
    }
  }, delay);
}

/** The property writer for vaults, when the user turned it on and SolidWorks can be used. */
function propertyWriter() {
  return process.platform === 'win32' && settings.writeProperties
    ? async (files: Parameters<typeof writeProperties>[0]) => rememberSolidWorks('write properties', await writeProperties(files))
    : undefined;
}

/** SolidWorks' answers that are errors go into "Copy diagnostics", so they can be found later. */
function rememberSolidWorks<T extends { file: string; error?: string }>(what: string, results: T[]): T[] {
  for (const r of results) if (r.error) rememberError(`SolidWorks (${what}) ${path.basename(r.file)}: ${r.error}`);
  return results;
}

function requireVault(): Vault {
  if (!vault) throw new VaultError('err.noVaultOpen');
  return vault;
}

function requireRef(): VaultRef {
  if (!vaultRef) throw new VaultError('err.noVaultOpen');
  return vaultRef;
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
  if (e instanceof GoogleError) return { key: `google.err.${e.code}` as MessageKey, params: { details: e.message } };
  if (e instanceof DriveError) return { key: `drive.err.${e.code}` as MessageKey, params: { details: e.message } };
  if (e instanceof UpdateError) return { key: `update.err.${e.code}` as MessageKey, params: { details: e.message } };
  if (e instanceof GitError) {
    const details = (e.stderr || e.stdout).trim().split('\n').slice(-6).join('\n');
    return { key: 'err.git', params: { details } };
  }
  return { key: 'err.unexpected', params: { details: e instanceof Error ? e.message : String(e) } };
}

async function wrap<T>(fn: () => Promise<T>): Promise<Result<T>> {
  try {
    await ensureFreshToken();
    return { ok: true, value: await fn() };
  } catch (e) {
    console.error(e);
    const error = toErrorInfo(e);
    rememberError(error);
    return { ok: false, error };
  }
}

// ---------- Recent errors, for "Copy diagnostics" ----------

const recentErrors: { at: string; text: string }[] = [];

function rememberError(e: ErrorInfo | string) {
  const text = typeof e === 'string' ? e : [e.key, ...Object.entries(e.params ?? {}).map(([k, v]) => `${k}=${String(v)}`)].join(' ');
  recentErrors.unshift({ at: new Date().toISOString(), text: redact(text).slice(0, 500) });
  recentErrors.length = Math.min(recentErrors.length, 20);
}

function checkinView(r: CheckinResult): CheckinView {
  return r.status === 'done'
    ? { status: 'done', propertyProblems: r.propertyProblems, changedAgain: r.changedAgain }
    : { status: 'pending', uploaded: r.uploaded, error: toErrorInfo(r.error) };
}

const CLOUD_FOLDER = /onedrive|dropbox|google ?drive|icloud|mobile documents|box sync|\/box\//i;

// ---------- API ----------

const api: MiniVaultApi = {
  async appInfo() {
    return {
      platform: process.platform, version: app.getVersion(), language: settings.language, theme: settings.theme,
      tutorialSeen: settings.tutorialSeen, solidWorks: await solidWorksAvailable(), writeProperties: settings.writeProperties,
      notifications: settings.notifications, presence: settings.presence, betaUpdates: settings.betaUpdates === true,
    };
  },
  async setSharing(choice) {
    const next = { ...settings };
    if (typeof choice?.notifications === 'boolean') next.notifications = choice.notifications;
    if (choice?.presence === 'off' || choice?.presence === 'online' || choice?.presence === 'activity') next.presence = choice.presence;
    const presenceChanged = next.presence !== settings.presence;
    settings = next;
    saveSettings(settings);
    if (presenceChanged) void sharePresence();
  },
  async myStatus() {
    return myStatus();
  },
  async setMyStatus(choice) {
    const next = { ...settings };
    if (choice === 'hidden') {
      if (next.presence && next.presence !== 'off') next.presenceBefore = next.presence;
      next.presence = 'off';
      next.away = false;
    } else if (choice === 'online' || choice === 'away') {
      if (!next.presence || next.presence === 'off') next.presence = next.presenceBefore ?? 'online';
      next.away = choice === 'away';
    }
    settings = next;
    saveSettings(settings);
    await sharePresence();
    return myStatus();
  },
  async diagnostics() {
    const text = await diagnosticsText();
    await outside('copy diagnostics', () => clipboard.writeText(text));
    return text;
  },
  async focusWindow() {
    const win = BrowserWindow.getAllWindows()[0];
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  },
  async takeLink() {
    const l = pendingLink;
    pendingLink = null;
    return l;
  },
  copyLink: (file) =>
    wrap(async () => {
      const v = requireRef();
      const link = makeLink({ owner: v.owner, repo: v.repo, file });
      await outside('copy link', () => clipboard.writeText(link));
      return link;
    }),
  async setWriteProperties(on) {
    settings = { ...settings, writeProperties: on === true };
    saveSettings(settings);
    if (vault) vault.opts.writeProperties = propertyWriter();
  },
  async setBetaUpdates(on) {
    settings = { ...settings, betaUpdates: on === true };
    saveSettings(settings);
  },
  async keepLocalData(data) {
    if (!data || typeof data !== 'object' || Array.isArray(data)) return;
    const clean = Object.fromEntries(Object.entries(data).filter(([k, v]) => typeof k === 'string' && typeof v === 'string'));
    const text = JSON.stringify({ savedAt: new Date().toISOString(), version: app.getVersion(), data: clean }, null, 1);
    if (text.length > 4_000_000) return;
    const file = path.join(app.getPath('userData'), 'local-data.json');
    await fsp.writeFile(`${file}.tmp`, text);
    await fsp.rename(`${file}.tmp`, file);
  },
  async setTheme(theme) {
    if (theme !== 'system' && theme !== 'light' && theme !== 'dark') return;
    nativeTheme.themeSource = theme;
    settings = { ...settings, theme };
    saveSettings(settings);
  },
  async setTutorialSeen() {
    settings = { ...settings, tutorialSeen: true };
    saveSettings(settings);
  },
  async setLanguage(lang) {
    if (!isLang(lang)) return;
    settings = { ...settings, language: lang };
    saveSettings(settings);
    refreshMenu();
  },
  async setMenuState(state) {
    menuState = { vault: Boolean(state?.vault), enabled: { ...(state?.enabled ?? {}) } };
    refreshMenu();
  },

  // ----- Sign-in -----
  currentUser: () =>
    wrap(async () => {
      const configured = Boolean(endpoints.clientId);
      if (!keeper.tokens) {
        const stored = loadSession();
        if (stored.kind === 'oldSignIn') return { user: null, configured, oldSignIn: true };
        if (stored.kind === 'none') return { user: null, configured };
        setTokens(stored.tokens);
        remember = true;
        await ensureFreshToken();
        if (!keeper.tokens) return { user: null, configured };
      }
      try {
        user = await github.getUser(keeper.tokens.token);
      } catch (e) {
        if (e instanceof GitHubError && e.code === 'unauthorized') {
          forgetSignIn();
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
  waitSignIn: (rememberMe) =>
    wrap(async () => {
      const p = pendingSignIn;
      if (!p) throw new VaultError('err.notSignedIn');
      const got = await github.pollForToken(p.code, p.abort.signal);
      const u = await github.getUser(got.token);
      setTokens(got);
      user = u;
      remember = rememberMe !== false;
      saveSession(got, remember);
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
  async openInstallPage() {
    const url = github.installUrl(endpoints.appSlug);
    await outside(`open ${url}`, () => shell.openExternal(url));
  },
  async signOut() {
    forgetSignIn();
    vault = null;
    vaultRef = null;
  },

  // ----- Repositories -----
  listRepos: () => wrap(async () => github.listRepos(requireToken())),
  listOrgs: () => wrap(async () => github.listOrgs(requireToken())),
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
  async vaultTarget(chosen, _owner, repo) {
    return { dir: path.join(chosen, repo), reuse: false, problem: null };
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
  setupVault: (owner, repo, parentDir, selective, viewOnly) =>
    wrap(async () => {
      const dir = path.join(parentDir, repo);
      const opts = vaultOptions(owner, repo);
      const remote = fill(endpoints.remoteTemplate, owner, repo);
      await restoreGoogle().catch(() => undefined);
      if (fs.existsSync(path.join(dir, '.git'))) {
        // Already cloned here before: just open it again.
        vault = await Vault.open(dir, opts);
      } else {
        vault = await Vault.clone(remote, dir, opts, selective ? [] : undefined, viewOnly === true);
      }
      vaultRef = { dir, owner, repo };
      rememberVault(vaultRef);
      shareSummariesSoon(15_000);
      startPresence();
      return vaultRef;
    }),
  openVault: (dir) =>
    wrap(async () => {
      const ref = settings.vaults.find((v) => v.dir === dir);
      if (!ref) throw new VaultError('err.notAVault', { dir });
      // Already open (e.g. the window was reloaded): keep it. Opening it again would rewrite the
      // Git settings while the earlier window's last refresh may still be running.
      if (vault?.dir !== dir) {
        vault = await Vault.open(dir, vaultOptions(ref.owner, ref.repo));
        await restoreGoogle().catch((e) => console.warn('Google sign-in could not be restored:', (e as Error).message));
        await vault.followStorage().catch((e) => console.warn('reading the vault storage failed:', (e as Error).message));
      }
      vaultRef = ref;
      rememberVault(ref);
      shareSummariesSoon(15_000);
      startPresence();
      return ref;
    }),
  async closeVault() {
    await leavePresence();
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
      myCheckouts = s.files.filter((f) => f.lockState === 'locked-by-me').length;
      myUnchanged = unchangedOf(s.files);
      return { ...s, names: Object.fromEntries(owners.map((o) => [o, displayNames.get(o) ?? o])), checkedAt: new Date().toISOString() };
    }),
  getLatest: (overwrite) => wrap(() => requireVault().getLatest({ overwrite })),
  newerOf: (paths) => wrap(() => requireVault().newerOf(paths.map(String))),
  updateFiles: (paths) => wrap(() => requireVault().updateFiles(paths.map(String))),
  checkout: (paths, overwrite) =>
    wrap(async () => {
      const v = requireVault();
      const r = await v.checkout(paths, { overwrite });
      const view = { ...r, failed: r.failed.map((f) => ({ path: f.path, owner: f.owner, error: toErrorInfo(f.error) })) };
      // Files already open in SolidWorks are read-only there: make them writable at once.
      const sw = r.locked.filter((p) => /\.(sldprt|sldasm|slddrw)$/i.test(p));
      if (sw.length && (await solidWorksAvailable())) {
        const results = rememberSolidWorks('make writable', await makeWritableInSolidWorks(sw.map((p) => path.join(v.dir, p))));
        const failed = results.filter((x) => x.error);
        return {
          ...view,
          solidWorksTried: failed.length === 0,
          writableInSolidWorks: results.filter((x) => x.changed).map((x) => path.relative(v.dir, x.file).split(path.sep).join('/')),
        };
      }
      return view;
    }),
  checkin: (paths, message) =>
    wrap(async () => {
      const r = checkinView(await requireVault().checkin(paths, message));
      shareSummariesSoon();
      return r;
    }),
  resumeUpload: () =>
    wrap(async () => {
      const r = checkinView(await requireVault().resumePending());
      shareSummariesSoon();
      return r;
    }),
  repairVault: () => wrap(() => requireVault().repair()),
  undoCheckout: (paths, discard) => wrap(() => requireVault().undoCheckout(paths, { discardChanges: discard })),
  releaseUnchanged: () => wrap(() => releaseUnchanged()),
  testConnection: () => wrap(() => testConnection()),
  forceUnlock: (p) =>
    wrap(async () => {
      const v = requireVault();
      const ref = requireRef();
      const team = await github.team(requireToken(), ref.owner, ref.repo);
      if (!team.isAdmin) throw new VaultError('err.forceAdminOnly');
      try {
        await v.forceUnlock(String(p));
        return { requested: false };
      } catch (e) {
        // GitHub only lets its own admin tools force-unlock, not apps: ask the owner's MiniVault
        // to release the file instead (it does so when the file is unchanged).
        if (e instanceof GitError && /admin access/i.test(e.stderr)) {
          await v.requestFile(String(p), '', true);
          return { requested: true };
        }
        throw e;
      }
    }),
  honorRelease: (id) =>
    wrap(async () => {
      const v = requireVault();
      const ref = requireRef();
      const req = (await v.board()).requests.find((r) => r.id === id);
      if (!req?.release) return { result: 'gone' as const };
      // Only an admin may ask for this; anyone else's request is left as an ordinary one.
      const team = await github.team(requireToken(), ref.owner, ref.repo);
      if (req.from !== ref.owner && team.members.find((m) => m.login === req.from)?.role !== 'admin') return { result: 'notAdmin' as const };
      return { result: await v.honorRelease(req), path: req.path, from: req.from };
    }),
  chooseFiles: () => wrap(() => openDialog({ properties: ['openFile', 'multiSelections'] })),
  addFiles: (paths, destFolder) =>
    wrap(async () => {
      const v = requireVault();
      // Only files (a dropped folder is skipped), given as full paths outside the vault.
      const files = (Array.isArray(paths) ? paths : []).filter((p): p is string => typeof p === 'string' && path.isAbsolute(p))
        .filter((p) => {
          try {
            return fs.statSync(p).isFile();
          } catch {
            return false;
          }
        });
      if (files.length === 0) return [];
      return v.addFiles(files, String(destFolder ?? ''));
    }),
  createFolder: (folder) => wrap(async () => checkinView(await requireVault().createFolder(folder))),
  moveFiles: (paths, dest) => wrap(async () => checkinView(await requireVault().moveFiles(paths, dest))),
  pdfData: () => Promise.resolve({ ok: true, value: null }),
  outsideReferences: () => Promise.resolve({ ok: true, value: [] }),
  writeFileProperties: () => Promise.resolve({ ok: false, error: { key: 'err.unexpected', params: { details: 'Editing properties is in MiniVault 2' } } }),
  setPropertyNames: () => Promise.resolve(),
  copyFiles: () => Promise.resolve({ ok: false, error: { key: 'err.unexpected', params: { details: 'Copying is in MiniVault 2' } } }),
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
  release: (paths, message) =>
    wrap(async () => {
      const r = await requireVault().release(paths, message);
      shareSummariesSoon();
      return { released: r.map(({ path: p, revision }) => ({ path: p, revision })), propertyProblems: r.propertyProblems };
    }),
  // v2 only: 1.x (Electron) cannot take a release back.
  undoRelease: () => wrap(async () => { throw new VaultError('err.undoReleaseFailed', { details: 'MiniVault 2 is needed.' }); }),
  versionInfo: (p, commit) =>
    wrap(async () => {
      const info = await requireVault().versionInfo(String(p), String(commit));
      let preview: string | null = null;
      if (info.preview) {
        const img = nativeImage.createFromBuffer(info.preview);
        if (!img.isEmpty()) preview = (img.getSize().width > 480 ? img.resize({ width: 480, quality: 'good' }) : img).toDataURL();
      }
      return { readable: info.readable, references: info.references, properties: info.properties, preview, size: info.size };
    }),
  exportRevisions: (paths, convert) =>
    wrap(async () => {
      const v = requireVault();
      const [parent] = await openDialog({ properties: ['openDirectory', 'createDirectory'], defaultPath: app.getPath('documents') });
      if (!parent) return null;
      const stem = path.join(parent, `${path.basename(v.dir)} export ${new Date().toISOString().slice(0, 10)}`);
      let dir = stem;
      for (let n = 2; fs.existsSync(dir); n++) dir = `${stem} (${n})`;
      // Never inside the vault folder: the copies would show up as new files.
      if (path.resolve(dir).startsWith(path.resolve(v.dir) + path.sep)) throw new VaultError('err.copyInsideVault');
      const rows = await v.exportRevisions(paths, dir);
      const csv = toCsv(
        ['File', 'Revision', 'Released', 'Released by', 'Comment', 'Commit'],
        rows.map((r) => [r.path, r.revision, r.releasedAt, r.releasedBy, r.comment, r.commit]),
        csvSeparator(app.getSystemLocale()),
      );
      fs.writeFileSync(path.join(dir, 'manifest.csv'), csv);
      let converted = 0;
      const failed: { path: string; error: string }[] = [];
      if (convert === true && process.platform === 'win32') {
        const jobs = rows
          .map((r) => ({ path: r.path, file: path.join(dir, ...r.path.split('/')) }))
          .map((x) => ({ ...x, target: exportTarget(x.file) }))
          .filter((x): x is { path: string; file: string; target: string } => Boolean(x.target));
        const res = rememberSolidWorks('export', await exportFiles(jobs.map(({ file, target }) => ({ file, target }))));
        res.forEach((r, i) => (r.error ? failed.push({ path: jobs[i].path, error: r.error }) : converted++));
      }
      await outside('show export', () => shell.openPath(dir));
      return { dir, count: rows.length, converted, failed };
    }),
  structure: () => wrap(() => requireVault().structure()),
  preview: (p, size) =>
    wrap(async () => {
      const png = await requireVault().preview(p);
      if (!png) return null;
      const img = nativeImage.createFromBuffer(png);
      if (img.isEmpty()) return null;
      const width = Math.min(size, img.getSize().width);
      return (width < img.getSize().width ? img.resize({ width, quality: 'good' }) : img).toDataURL();
    }),
  activity: () => wrap(() => requireVault().activity()),
  exportBom: (root, summed) =>
    wrap(async () => {
      const v = requireVault();
      const name = path.posix.basename(root).replace(/\.[^.]+$/, '');
      const target = await saveDialog({
        defaultPath: path.join(app.getPath('documents'), `${name} BOM ${new Date().toISOString().slice(0, 10)}.csv`),
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (!target) return null;
      const [index, s] = [await v.structure(), await v.status({ remote: false })];
      const byPath = new Map(s.files.map((f) => [f.path, f]));
      const rev = (p: string | null) => (p ? byPath.get(p)?.revision ?? '' : '');
      const prop = (p: string | null, f: (x?: Record<string, string>) => string | undefined) => (p ? f(index.nodes[p]?.properties) ?? '' : '');
      const kind = (k: string) => (k === 'assembly' ? 'Assembly' : 'Part');
      const rows = billOfMaterials(index, root);
      const sep = csvSeparator(app.getSystemLocale());
      const csv = summed
        ? toCsv(['File', 'Part number', 'Description', 'Material', 'Type', 'Total quantity', 'Revision', 'In vault'],
          totals(rows).map((r) => [r.path ?? r.name, prop(r.path, partNumber), prop(r.path, description), prop(r.path, material), kind(r.kind), String(r.total), rev(r.path), r.path ? 'Yes' : 'No']), sep)
        : toCsv(['Level', 'File', 'Part number', 'Description', 'Material', 'Type', 'Quantity', 'Total quantity', 'Revision', 'In vault'],
          rows.map((r) => [String(r.level), r.path ?? r.name, prop(r.path, partNumber), prop(r.path, description), prop(r.path, material), kind(r.kind), String(r.quantity), String(r.total), rev(r.path), r.path ? 'Yes' : 'No']), sep);
      fs.writeFileSync(target, csv);
      return target;
    }),
  exportList: () =>
    wrap(async () => {
      const v = requireVault();
      const target = await saveDialog({
        defaultPath: path.join(app.getPath('documents'), `${path.basename(v.dir)} files ${new Date().toISOString().slice(0, 10)}.csv`),
        filters: [{ name: 'CSV', extensions: ['csv'] }],
      });
      if (!target) return null;
      const s = await v.status({ fetch: false });
      const rows = s.files
        .filter((f) => path.posix.basename(f.path) !== '.keep')
        .map((f) => [
          f.path,
          f.revision ?? '',
          f.tracked ? versionLabel(f.revision, f.version) : '',
          !f.revision ? 'In work' : f.changedSinceRevision ? `Changed since ${f.revision}` : 'Released',
          f.lock ? displayNames.get(f.lock.owner) ?? f.lock.owner : '',
          f.lock?.lockedAt ?? '',
        ]);
      fs.writeFileSync(target, toCsv(['File', 'Revision', 'Version', 'Status', 'Checked out by', 'Checked out at'], rows, csvSeparator(app.getSystemLocale())));
      return target;
    }),
  storage: () => wrap(async () => requireVault().storage()),
  cleanLocal: () => wrap(async () => requireVault().cleanLocal()),
  saveSnapshot: (paths, note) => wrap(async () => requireVault().saveSnapshot(paths, note)),
  snapshots: () => wrap(async () => requireVault().snapshots()),
  restoreSnapshot: (id, p) => wrap(async () => requireVault().restoreSnapshot(id, p)),
  deleteSnapshots: (ids) => wrap(async () => requireVault().deleteSnapshots(ids)),
  notes: () => wrap(async () => requireVault().notes()),
  addNote: (p, text, todo, assignee, due, images) =>
    wrap(async () => requireVault().addNote(String(p), String(text), todo === true, {
      assignee: typeof assignee === 'string' ? assignee : Array.isArray(assignee) ? assignee[0] : undefined, due: typeof due === 'string' ? due : undefined,
      images: Array.isArray(images) ? images : undefined,
    })),
  commentImage: (id) => wrap(() => requireVault().commentImage(String(id))),
  requestFile: (p, message) => wrap(() => requireVault().requestFile(String(p), typeof message === 'string' ? message : '')),
  closeRequest: (id) => wrap(() => requireVault().closeRequest(String(id))),
  presence: () => wrap(() => requireVault().presence()),
  setNoteDone: (id, done) => wrap(async () => requireVault().setNoteDone(String(id), done === true)),
  updateTodo: (id, patch) => wrap(async () => requireVault().updateTodo(String(id), {
    assignee: Array.isArray(patch?.assignees) ? (patch.assignees[0] ?? null) : patch?.assignee === null || patch?.assignees === null ? null : typeof patch?.assignee === 'string' ? patch.assignee : undefined,
    due: patch?.due === null ? null : typeof patch?.due === 'string' ? patch.due : undefined,
  })),
  board: () =>
    wrap(async () => {
      const v = requireVault();
      const b = await v.board();
      // The admin may have switched the vault's storage: follow it on this computer too.
      await v.followStorage(b.storage).catch((e) => console.warn('following the vault storage failed:', (e as Error).message));
      return b;
    }),

  // ----- Google Drive storage (2.0 prototype) -----
  googleStatus: () =>
    wrap(async () => {
      await restoreGoogle().catch(() => undefined);
      let quota: DriveQuota | undefined;
      if (googleKeeper.tokens) {
        const c = driveClient();
        googleAccount ??= await c.me().catch(() => null);
        // The quota matters only where uploads go to Drive.
        if (vault?.storageKind === 'google-drive') quota = await c.quota().catch(() => undefined);
      }
      return {
        configured: googleAuth.configured,
        clientFolder: clientFileHint(),
        account: googleKeeper.tokens ? googleAccount ?? { email: '', name: '' } : null,
        quota,
        storage: vault?.storageKind ?? null,
      };
    }),
  startGoogleSignIn: () =>
    wrap(async () => {
      pendingGoogle?.abort.abort(new Error('restarted'));
      const code = await googleAuth.requestDeviceCode();
      pendingGoogle = { code, abort: new AbortController() };
      await outside('copy code', () => clipboard.writeText(code.userCode));
      return { userCode: code.userCode, verificationUri: code.verificationUri, expiresIn: code.expiresIn };
    }),
  waitGoogleSignIn: () =>
    wrap(async () => {
      const p = pendingGoogle;
      if (!p) throw new VaultError('err.driveNotSignedIn');
      const got = await googleAuth.pollForToken(p.code, p.abort.signal);
      pendingGoogle = null;
      googleKeeper.set(got);
      saveGoogleSession(got, remember);
      googleAccount = await driveClient().me().catch(() => ({ email: '', name: '' }));
      return googleAccount;
    }),
  async cancelGoogleSignIn() {
    pendingGoogle?.abort.abort(new Error('cancelled'));
    pendingGoogle = null;
  },
  async openGoogleSignInPage() {
    const p = pendingGoogle;
    if (p) await outside(`open ${p.code.verificationUri}`, () => shell.openExternal(p.code.verificationUri));
  },
  async googleSignOut() {
    forgetGoogle();
  },
  switchToDrive: () =>
    wrap(async () => {
      const v = requireVault();
      const ref = requireRef();
      if (!(await github.team(requireToken(), ref.owner, ref.repo)).isAdmin) throw new VaultError('err.driveAdminOnly');
      const board = await v.board();
      if (board.offline) throw new VaultError('err.driveOffline');
      if (board.storage.kind === 'google-drive') throw new VaultError('err.driveAlready');
      if (driveCopy.running) throw new VaultError('err.driveBusy');
      const client = driveClient();
      driveCopy = { running: true, done: 0, total: 0 };
      try {
        const folder = await client.createFolder(`MiniVault – ${ref.owner}/${ref.repo}`);
        const r = await v.copyToDrive(client, folder.id, (done, total) => (driveCopy = { running: true, done, total }));
        await v.setStorage({ kind: 'google-drive', folderId: folder.id });
        await v.followStorage();
        return { folderId: folder.id, uploaded: r.uploaded, skipped: r.skipped };
      } finally {
        driveCopy = { ...driveCopy, running: false };
      }
    }),
  switchToGitHub: () =>
    wrap(async () => {
      const v = requireVault();
      const ref = requireRef();
      if (!(await github.team(requireToken(), ref.owner, ref.repo)).isAdmin) throw new VaultError('err.driveAdminOnly');
      const board = await v.board();
      if (board.offline) throw new VaultError('err.driveOffline');
      if (board.storage.kind !== 'google-drive') throw new VaultError('err.driveNotUsed');
      if (driveCopy.running) throw new VaultError('err.driveBusy');
      await v.followStorage(board.storage); // make sure this computer reads from Drive
      driveCopy = { running: true, done: 0, total: 0 };
      try {
        const r = await v.copyToGitHub();
        await v.setStorage({ kind: 'github-lfs' });
        await v.followStorage({ kind: 'github-lfs' });
        return r;
      } finally {
        driveCopy = { ...driveCopy, running: false };
      }
    }),
  async driveProgress() {
    return driveCopy;
  },
  shareDriveFolder: (email) =>
    wrap(async () => {
      const v = requireVault();
      const address = String(email ?? '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new VaultError('err.invalidEmail');
      const s = (await v.board()).storage;
      if (s.kind !== 'google-drive' || !s.folderId) throw new VaultError('err.driveNotUsed');
      await driveClient().share(s.folderId, address, 'writer');
    }),
  openGithubBilling: () =>
    wrap(async () => {
      const ref = requireRef();
      const isOrg = await github.ownerIsOrg(requireToken(), ref.owner, ref.repo);
      const url = isOrg ? `https://github.com/organizations/${encodeURIComponent(ref.owner)}/settings/billing` : 'https://github.com/settings/billing';
      await outside(`open ${url}`, () => shell.openExternal(url));
    }),
  fixDriveObjects: () =>
    wrap(async () => {
      // The Drive check is in MiniVault 2 only.
      throw new VaultError('err.driveNotUsed');
    }),
  openDriveFolder: () =>
    wrap(async () => {
      const s = (await requireVault().board()).storage;
      if (s.kind !== 'google-drive' || !s.folderId) throw new VaultError('err.driveNotUsed');
      const url = folderUrl(s.folderId);
      await outside(`open ${url}`, () => shell.openExternal(url));
    }),
  requestReview: (p, message, reviewer) =>
    wrap(async () => requireVault().requestReview(String(p), String(message ?? ''), typeof reviewer === 'string' ? reviewer : undefined)),
  decideReview: (id, approve, comment) => wrap(async () => requireVault().decideReview(String(id), approve === true, String(comment ?? ''))),
  withdrawReview: (id) => wrap(async () => requireVault().withdrawReview(String(id))),
  addChange: (title, reason, files) =>
    wrap(async () => requireVault().addChange(String(title), String(reason ?? ''), Array.isArray(files) ? files.map(String) : [])),
  updateChange: (id, patch) =>
    wrap(async () => {
      const clean: { title?: string; reason?: string; files?: string[]; status?: 'open' | 'done' | 'cancelled' } = {};
      if (typeof patch?.title === 'string') clean.title = patch.title;
      if (typeof patch?.reason === 'string') clean.reason = patch.reason;
      if (Array.isArray(patch?.files)) clean.files = patch.files.map(String);
      if (patch?.status === 'open' || patch?.status === 'done' || patch?.status === 'cancelled') clean.status = patch.status;
      return requireVault().updateChange(String(id), clean);
    }),
  setBoardSettings: (patch) => wrap(async () => requireVault().setBoardSettings({ requireReview: patch?.requireReview === true })),
  addLink: (assembly, p, quantity) => wrap(() => requireVault().addLink(String(assembly), String(p), Number(quantity) || 1)),
  removeLink: (id) => wrap(() => requireVault().removeLink(String(id))),
  ignoreReference: (assembly, name) => wrap(() => requireVault().ignoreReference(String(assembly), String(name))),
  unignoreReference: (id) => wrap(() => requireVault().unignoreReference(String(id))),
  dismissIssue: (key, reason) => wrap(() => requireVault().dismissIssue(String(key), String(reason))),
  undismissIssue: (id) => wrap(() => requireVault().undismissIssue(String(id))),
  names: (logins) =>
    wrap(async () => {
      const list = (Array.isArray(logins) ? logins : []).map(String).filter((l) => /^[A-Za-z0-9-]{1,39}$/.test(l)).slice(0, 100);
      await Promise.all(list.filter((l) => !displayNames.has(l)).map(async (l) => {
        displayNames.set(l, await github.getDisplayName(requireToken(), l).catch(() => l));
      }));
      return Object.fromEntries(list.map((l) => [l, displayNames.get(l) ?? l]));
    }),
  deleteNote: (id) => wrap(async () => requireVault().deleteNote(String(id))),
  team: () =>
    wrap(async () => {
      const ref = requireRef();
      return github.team(requireToken(), ref.owner, ref.repo);
    }),
  invite: (login, role) =>
    wrap(async () => {
      const ref = requireRef();
      const name = login.trim().replace(/^@/, '');
      if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(name)) throw new VaultError('err.invalidLogin');
      try {
        return await github.invite(requireToken(), ref.owner, ref.repo, name, role);
      } catch (e) {
        if (e instanceof GitHubError && e.code === 'notFound') throw new VaultError('err.userNotFound', { login: name });
        throw e;
      }
    }),
  removeMember: (login) =>
    wrap(async () => {
      const ref = requireRef();
      await github.removeMember(requireToken(), ref.owner, ref.repo, login);
    }),
  cancelInvitation: (id) =>
    wrap(async () => {
      const ref = requireRef();
      await github.cancelInvitation(requireToken(), ref.owner, ref.repo, id);
    }),
  protectRevisions: (owner, repo) => wrap(async () => github.protectRevisions(requireToken(), owner, repo)),
  folders: () =>
    wrap(async () => {
      const v = requireVault();
      return { all: await v.allFolders(), selected: await v.sparseFolders() };
    }),
  setFolders: (folders) => wrap(() => requireVault().setFolders(folders)),
  setViewOnly: (on) =>
    wrap(async () => {
      const v = requireVault();
      if (on) {
        // Share what this computer knows about its files before they are removed from it.
        try {
          while ((await v.publishSummaries()) >= 200);
        } catch (e) {
          console.warn('sharing file summaries failed:', (e as Error).message);
        }
      }
      await v.setViewOnly(on === true);
      if (!on) shareSummariesSoon();
    }),
  openFile: (p) =>
    wrap(async () => {
      const v = requireVault();
      let err = '';
      lastOpened = p;
      await outside(`open ${p}`, async () => (err = await shell.openPath(path.join(v.dir, p))));
      if (err) throw new VaultError('err.openFailed', { details: err });
    }),
  async showInFolder(p) {
    const v = vault;
    if (v) await outside('show in folder', () => shell.showItemInFolder(path.join(v.dir, p)));
  },
  checkUpdate: () => wrap(() => checkUpdate(keeper.tokens?.token ?? null, settings.betaUpdates === true)),
  installUpdate: () => wrap(() => installUpdate()),
  async updateProgress() {
    return updateProgress();
  },
  async reportIssue(kind, errors = []) {
    const error = errors.map((e) => t('en', e.key, e.params)).join('\n') || undefined;
    const hide = vaultRef ? [vaultRef.owner, vaultRef.repo] : [];
    const url = issueUrl({ kind, version: app.getVersion(), platform: process.platform, release: os.release(), error, hide });
    await outside(`open ${ISSUES_URL}`, () => shell.openExternal(url));
  },
  async openUpdatePage(url) {
    if (url.startsWith('https://github.com/')) await outside(`open ${url}`, () => shell.openExternal(url));
  },
  async openBackup(dir) {
    if (vault && path.resolve(dir).startsWith(path.resolve(vault.dir))) await outside('open backup', () => shell.openPath(dir));
  },
};

function setTokens(t: TokenSet) {
  keeper.set(t);
  gitAuth.token = t.token;
}

function forgetSignIn() {
  deleteToken();
  keeper.set(null);
  gitAuth.token = '';
  user = null;
}

/** Renews the token shortly before it expires; also called before every request. */
function ensureFreshToken(): Promise<void> {
  return Promise.all([keeper.ensureFresh(), googleKeeper.ensureFresh()]).then(() => undefined);
}
setInterval(() => void ensureFreshToken(), 5 * 60_000).unref?.();

function requireToken(): string {
  if (!keeper.tokens) throw new VaultError('err.notSignedIn');
  return keeper.tokens.token;
}

for (const name of API_METHODS) {
  const fn = api[name] as (...args: unknown[]) => Promise<unknown>;
  ipcMain.handle(`mv:${name}`, (_e, ...args: unknown[]) => fn(...args));
}

// ---------- Presence: who in the team is online ----------

const PRESENCE_EVERY = 2 * 60_000;
/** Without keyboard or mouse for this long, a person shows as away. */
const IDLE_AWAY_SECONDS = 10 * 60;
let presenceTimer: NodeJS.Timeout | null = null;
let idleTimer: NodeJS.Timeout | null = null;
let presenceShared = false;
let presenceSharedAt: string | undefined;
let presenceError: ErrorInfo | undefined;
/** The screen is locked or the computer is going to sleep. */
let lockedOrAsleep = false;
/** Away without having chosen it: locked, asleep, or not used for a while. */
let autoAway = false;

function myStatus(): MyStatus {
  return { mode: settings.presence, manualAway: settings.away === true, autoAway, sharedAt: presenceSharedAt, error: presenceError };
}

/** Tells the team this person is online (and maybe what they work on), as they chose. */
async function sharePresence(): Promise<void> {
  const v = vault;
  const mode = settings.presence;
  if (!v || !mode) return;
  try {
    if (mode === 'off') {
      // Turned off: say once that they are gone, then nothing more.
      if (presenceShared) await v.setPresence({ online: false });
      presenceShared = false;
      presenceError = undefined;
      return;
    }
    const name = user?.name || undefined;
    const away = settings.away === true || autoAway ? { away: true } : {};
    await v.setPresence(mode === 'activity' ? { online: true, name, file: lastOpened, checkedOut: myCheckouts, ...away } : { online: true, name, ...away });
    presenceShared = true;
    presenceSharedAt = new Date().toISOString();
    presenceError = undefined;
  } catch (e) {
    console.warn('sharing presence failed:', (e as Error).message);
    presenceError = toErrorInfo(e);
    rememberError(presenceError);
  }
}

/** Away when the computer is locked, asleep or not used for a while; tells the team when that changes. */
function checkAway() {
  let idle = false;
  try {
    idle = powerMonitor.getSystemIdleTime() >= IDLE_AWAY_SECONDS;
  } catch {
    // Not available on this system: only locking and sleep count.
  }
  const next = lockedOrAsleep || idle;
  if (next === autoAway) return;
  autoAway = next;
  void sharePresence();
}

function startPresence() {
  if (presenceTimer) clearInterval(presenceTimer);
  if (idleTimer) clearInterval(idleTimer);
  presenceTimer = setInterval(() => void sharePresence(), PRESENCE_EVERY);
  idleTimer = setInterval(checkAway, 30_000);
  setTimeout(() => void sharePresence(), 3_000);
}

app.whenReady().then(() => {
  const away = (on: boolean) => () => {
    lockedOrAsleep = on;
    checkAway();
  };
  powerMonitor.on('lock-screen', away(true));
  powerMonitor.on('suspend', away(true));
  powerMonitor.on('unlock-screen', away(false));
  powerMonitor.on('resume', away(false));
});

/** When MiniVault closes or the vault is left: say so, but never wait more than a few seconds. */
async function leavePresence(): Promise<void> {
  const v = vault;
  if (!v || !presenceShared) return;
  presenceShared = false;
  await Promise.race([v.setPresence({ online: false }).catch(() => undefined), new Promise((r) => setTimeout(r, 3_000))]);
}

// ---------- Diagnostics ----------

async function diagnosticsText(): Promise<string> {
  const yes = (b: boolean) => (b ? 'yes' : 'no');
  const lines = [
    `MiniVault ${app.getVersion()}`,
    `System: ${process.platform} ${process.arch}, ${os.release()} (Electron ${process.versions.electron}, Chrome ${process.versions.chrome})`,
    `Language: ${settings.language}, theme: ${settings.theme}`,
    `Signed in to GitHub: ${yes(Boolean(keeper.tokens))}`,
  ];
  if (vault && vaultRef) {
    let viewOnly = false;
    try {
      viewOnly = await vault.isViewOnly();
    } catch {
      // unknown
    }
    lines.push(`Vault: ${vaultRef.owner}/${vaultRef.repo}, storage: ${vault.storageKind === 'google-drive' ? 'Google Drive (beta)' : 'GitHub LFS'}, view only: ${yes(viewOnly)}`);
    lines.push(`Files checked out by me: ${myCheckouts}`);
  } else lines.push('Vault: none open');
  lines.push(`Signed in to Google: ${yes(Boolean(googleKeeper.tokens))}`);
  lines.push(`Notifications: ${settings.notifications === undefined ? 'not chosen' : settings.notifications ? 'on' : 'off'}`);
  lines.push(`Presence: ${settings.presence ?? 'not chosen'}${settings.away ? ', away (by choice)' : autoAway ? ', away (idle)' : ''}, last shared: ${presenceSharedAt ?? 'never'}`);
  lines.push('', recentErrors.length ? 'Recent errors (newest first):' : 'No errors since MiniVault started.');
  for (const e of recentErrors) lines.push(`  ${e.at}  ${e.text}`);
  return redact(lines.join('\n'));
}

// ---------- Links to files (minivault://open?vault=owner/repo&file=path) ----------

let pendingLink: FileLink | null = null;

/** A link was clicked somewhere: wake the window and let the UI show the file. */
function handleLink(url: string | undefined) {
  const link = url ? parseLink(url) : null;
  if (!link) return;
  pendingLink = link;
  const win = BrowserWindow.getAllWindows()[0];
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  win.webContents.send('mv:link');
}

// ---------- Window ----------

let menuState: MenuState = { vault: false, enabled: {} };
let lastMenu = '';
function refreshMenu() {
  const key = JSON.stringify([settings.language, menuState]);
  if (key === lastMenu) return;
  lastMenu = key;
  setAppMenu(settings.language, menuState, () => BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0] ?? null);
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1180,
    height: 760,
    minWidth: 820,
    minHeight: 520,
    title: 'MiniVault',
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#151515' : '#ececec',
    webPreferences: {
      preload: path.join(import.meta.dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
    },
  });
  if (process.platform === 'darwin') refreshMenu();
  else win.removeMenu();
  win.loadFile(path.join(import.meta.dirname, 'index.html'));
  // Links open in the user's browser, never inside the app.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) void outside(`open ${url}`, () => shell.openExternal(url));
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  // Closing with files still checked out: remind, since nobody else can change them meanwhile,
  // and offer to release the ones I have not changed first.
  let released = false;
  win.on('close', (e) => {
    if (released || !vault || myCheckouts === 0 || automation || updateProgress().phase === 'installing') return;
    const lang = settings.language;
    const unchanged = myUnchanged.length;
    const buttons = unchanged
      ? [t(lang, 'close.quit'), t(lang, 'close.releaseAndQuit', { count: unchanged }), t(lang, 'common.cancel')]
      : [t(lang, 'close.quit'), t(lang, 'common.cancel')];
    const cancel = buttons.length - 1;
    const choice = dialog.showMessageBoxSync(win, {
      type: 'question',
      buttons,
      // Not releasing by default: SolidWorks may hold unsaved changes that MiniVault cannot see.
      defaultId: cancel,
      cancelId: cancel,
      message: t(lang, 'close.title', { count: myCheckouts }),
      detail: t(lang, unchanged ? 'close.detailUnchanged' : 'close.detail', { count: unchanged }),
    });
    if (choice === cancel) return e.preventDefault();
    if (unchanged && choice === 1) {
      e.preventDefault();
      void releaseUnchanged()
        .catch((err) => console.warn('releasing unchanged check-outs failed:', (err as Error).message))
        .finally(() => {
          released = true;
          win.close();
        });
    }
  });
}

/**
 * "Test connection": the steps a check-out takes, one at a time, without changing anything in
 * the vault (fetching only updates what this computer knows about the server).
 */
async function testConnection(): Promise<ConnectionStep[]> {
  const steps: ConnectionStep[] = [];
  const step = async (name: ConnectionStep['name'], run: () => Promise<unknown>) => {
    const started = Date.now();
    try {
      await run();
      steps.push({ name, ok: true, ms: Date.now() - started });
    } catch (e) {
      steps.push({ name, ok: false, ms: Date.now() - started, error: toErrorInfo(e) });
    }
  };
  await step('signIn', () => github.getUser(requireToken()));
  const ref = vault ? requireRef() : null;
  if (ref) {
    await step('repo', () => github.team(requireToken(), ref.owner, ref.repo));
    await step('fetch', () => requireVault().fetch());
    await step('locks', () => requireVault().locks());
  }
  return steps;
}

/** Undoes the check-out of my files that I have not changed (nothing is lost). */
async function releaseUnchanged(): Promise<{ released: string[] }> {
  const v = requireVault();
  const s = await v.status({ remote: true });
  const list = unchangedOf(s.files);
  if (list.length) {
    const r = await v.undoCheckout(list);
    // Changed in the meantime: those keep their check-out.
    if (!r.ok) {
      const rest = list.filter((p) => !r.modified.includes(p));
      if (rest.length) await v.undoCheckout(rest);
      return { released: rest };
    }
  }
  myUnchanged = [];
  return { released: list };
}

// CI only (MINIVAULT_UPDATE_TEST=1): the installed app updates itself with the given installer,
// exactly like the in-app update, so the whole path is tested on a real Windows machine.
const updateTest = process.env.MINIVAULT_UPDATE_TEST === '1'
  ? process.argv.find((a) => a.startsWith('--test-setup-update='))?.slice('--test-setup-update='.length)
  : undefined;

// Links to files: MiniVault opens minivault:// links. One app at a time, so a link clicked while
// it runs goes to the running app (Windows starts a second copy with the link; macOS sends an event).
const singleInstance = process.argv.includes('--selftest') || updateTest ? true : app.requestSingleInstanceLock();
if (!singleInstance) app.quit();
if (app.isPackaged) app.setAsDefaultProtocolClient('minivault');
app.on('open-url', (e, url) => {
  e.preventDefault();
  handleLink(url);
});
app.on('second-instance', (_e, argv) => {
  handleLink(argv.find((a) => a.startsWith('minivault://')));
  const win = BrowserWindow.getAllWindows()[0];
  if (win) {
    if (win.isMinimized()) win.restore();
    win.focus();
  }
});
{
  const startLink = process.argv.find((a) => a.startsWith('minivault://'));
  if (startLink) pendingLink = parseLink(startLink);
}

// Closing: tell the team this person is no longer online (waits at most a few seconds).
let leaving = false;
app.on('before-quit', (e) => {
  if (leaving || !presenceShared) return;
  e.preventDefault();
  leaving = true;
  void leavePresence().finally(() => app.quit());
});

// Without "Remember me" the Google access token file is not left behind.
app.on('will-quit', () => {
  if (!remember) deleteGoogleSession(true);
});

if (!process.argv.includes('--selftest') && singleInstance) {
  app.whenReady().then(() => {
    createWindow();
    if (updateTest) {
      setTimeout(() => {
        startSetupUpdate(updateTest).then(() => setTimeout(() => app.quit(), 300), (e) => {
          console.error('UPDATE TEST FAIL', e);
          app.exit(2);
        });
      }, 3000);
    } else {
      cleanUpdates();
    }
  });
  app.on('window-all-closed', () => app.quit());
}

// Used by translated window titles etc. in the future.
export const translate = (key: MessageKey) => t(settings.language, key);
