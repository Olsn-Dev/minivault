// Types shared between the main process and the UI (the IPC contract).
import type { Lang, MessageKey, Params } from '../i18n/index.ts';
import type { GitHubOrg, GitHubRepo, GitHubUser, TeamInfo } from '../core/github.ts';
import type { ActivityEntry, CheckoutResult, GetLatestResult, HistoryEntry, PropertyProblem, Snapshot, StorageUsage, VaultStatus } from '../core/vault.ts';
import type { StructureIndex } from '../core/structure.ts';
import type { Board, BoardSettings, Change, ChangeStatus, CommentImage, FileRequest, Note, Presence, Review } from '../core/notes.ts';
import type { SwReference } from '../core/solidworks.ts';
import type { NoteBlock } from '../core/update.ts';
import type { DriveQuota } from '../core/drive.ts';

export interface ErrorInfo {
  key: MessageKey;
  params: Params;
}

export type Result<T> = { ok: true; value: T } | { ok: false; error: ErrorInfo };

export type Theme = 'system' | 'light' | 'dark';

/** Commands from the menu bar (macOS), carried out by the UI. */
export type MenuCommand =
  | 'addFiles' | 'newFolder' | 'getLatest' | 'switchVault' | 'settings' | 'team' | 'guide' | 'checkUpdate' | 'find'
  | 'tab:files' | 'tab:structure' | 'tab:todo' | 'tab:changes' | 'tab:activity' | 'tab:check'
  | 'getSelected' | 'favorite' | 'copyLink' | 'requestFile'
  | 'open' | 'showInFolder' | 'checkout' | 'checkin' | 'undo' | 'snapshot' | 'comments' | 'history' | 'release'
  | 'move' | 'copy' | 'showPdf' | 'properties' | 'delete' | 'forceUnlock' | 'undoRelease';

/** Which menu commands can be used right now (sent by the UI when it changes). */
export interface MenuState {
  vault: boolean;
  enabled: Partial<Record<MenuCommand, boolean>>;
}

export interface AppInfo {
  platform: NodeJS.Platform;
  version: string;
  language: Lang;
  theme: Theme;
  /** False until the getting-started guide has been shown once. */
  tutorialSeen: boolean;
  /** SolidWorks is installed on this computer (Windows only). */
  solidWorks: boolean;
  /** Write the version and revision into SolidWorks files at check-in and release. */
  writeProperties: boolean;
  propertyNames?: PropertyNames;
  /** Notifications for mentions, to-dos and reviews; undefined until chosen at the first start. */
  notifications?: boolean;
  /** What this person shares with the team; undefined until chosen at the first start. */
  presence?: PresenceMode;
  /** MiniVault Beta (v2): view only, the core refuses every change. */
  betaReadOnly?: boolean;
  /** Updates include beta versions (GitHub pre-releases). */
  betaUpdates: boolean;
}

/** What a person shares with the team: nothing, only that they are online, or also what they work on. */
export type PresenceMode = 'off' | 'online' | 'activity';

/** The status a person picks for themself: online, away, or not shown to the team. */
export type MyStatusChoice = 'online' | 'away' | 'hidden';

/** How this person shows to the team right now, and whether telling the team worked. */
export interface MyStatus {
  /** What is shared (undefined until chosen at the first start). */
  mode?: PresenceMode;
  /** Away by their own choice. */
  manualAway: boolean;
  /** Away because the computer is locked, asleep or has not been used for a while. */
  autoAway: boolean;
  /** When the team was last told (ISO time). */
  sharedAt?: string;
  /** Why the last attempt to tell the team failed (cleared when it works again). */
  error?: ErrorInfo;
}

/** A link to a file in a vault, opened from outside (minivault://open?vault=owner/repo&file=path). */
/** One step of "Test connection". */
/** The Google Drive check of Test connection: the history's versions against the Drive folder. */
export interface DriveCheckDetail {
  total: number;
  found: number;
  missingCount: number;
  /** How many of the missing versions this computer still has, so they can be sent again. */
  fixable: number;
  /** The first missing versions (a short id, the file, its size). */
  missing: { oid: string; path: string; size: number; onThisComputer: boolean }[];
}

export interface ConnectionStep {
  name: 'signIn' | 'repo' | 'fetch' | 'locks' | 'google' | 'driveFolder' | 'driveObjects';
  ok: boolean;
  ms: number;
  error?: ErrorInfo;
  detail?: DriveCheckDetail;
}

export interface FileLink {
  owner: string;
  repo: string;
  file: string;
}

export interface VaultRef {
  dir: string;
  owner: string;
  repo: string;
}

export interface DeviceStart {
  userCode: string;
  verificationUri: string;
  expiresIn: number;
}

export interface StatusView extends VaultStatus {
  /** GitHub login -> display name, for lock owners. */
  names: Record<string, string>;
  checkedAt: string;
}

/** Results crossing IPC: errors inside them are flattened to ErrorInfo. */
export type CheckoutView = Omit<CheckoutResult, 'failed'> & {
  /** Windows: SolidWorks files that were open read-only in SolidWorks and are writable there now. */
  writableInSolidWorks?: string[];
  /** Windows with SolidWorks: whether open files could be made writable (false = reload them by hand). */
  solidWorksTried?: boolean;
  failed: { path: string; owner?: string; error: ErrorInfo }[];
};
export type CheckinView =
  | { status: 'done'; propertyProblems?: PropertyProblem[]; changedAgain?: string[] }
  | { status: 'pending'; uploaded: boolean; error: ErrorInfo };

/** One version of a SolidWorks file, for comparing versions. */
export interface VersionView {
  readable: boolean;
  references: SwReference[];
  properties: Record<string, string>;
  /** Data URL of the preview picture, or null. */
  preview: string | null;
  size: number;
}

/** The Google sign-in for Drive storage on this computer (2.0 prototype). */
export interface GoogleStatus {
  /** The Google OAuth client file was found (see google-store.ts). */
  configured: boolean;
  /** Where to put the client file when it is missing. */
  clientFolder: string;
  account: { email: string; name: string } | null;
  quota?: DriveQuota;
  /** Where the open vault keeps file contents on this computer (null: no vault open). */
  storage: 'github-lfs' | 'google-drive' | null;
}

export interface UpdateView {
  current: string;
  version: string;
  pageUrl: string;
  /** Download size in bytes. */
  size: number;
  /** v2: going back from a beta to the newest normal release, because beta versions were turned off. */
  back?: boolean;
  /** Every release newer than the running one, newest first, with its notes. */
  releases: { version: string; date: string; notes: NoteBlock[] }[];
  /** False when this installation cannot update itself; `blocked` says why. */
  canInstall: boolean;
  blocked?: MessageKey;
}

export interface UpdateProgress {
  phase: 'idle' | 'downloading' | 'installing' | 'error';
  received: number;
  total: number;
}

export interface MiniVaultApi {
  appInfo(): Promise<AppInfo>;
  setLanguage(lang: Lang): Promise<void>;
  setTheme(theme: Theme): Promise<void>;
  setTutorialSeen(): Promise<void>;
  setWriteProperties(on: boolean): Promise<void>;
  /** Which property names get the version, the revision and who checked in (empty: defaults). */
  setPropertyNames(names: PropertyNames): Promise<void>;
  /** The choices made at the first start (or later in Settings). */
  setSharing(choice: { notifications?: boolean; presence?: PresenceMode }): Promise<void>;
  /** Offer beta versions when looking for updates. */
  setBetaUpdates(on: boolean): Promise<void>;
  /**
   * Keeps a copy of the window's own saved choices (favourites, columns, what was seen) in a file
   * in the app's data folder, so the next major version can take them over.
   */
  keepLocalData(data: Record<string, string>): Promise<void>;
  /** How this person shows to the team right now. */
  myStatus(): Promise<MyStatus>;
  /** Online, away or hidden, chosen by the person; the team is told at once. */
  setMyStatus(choice: MyStatusChoice): Promise<MyStatus>;
  /** Facts for troubleshooting (versions, storage, recent errors; never tokens), also copied to the clipboard. */
  diagnostics(): Promise<string>;
  /**
   * Opens GitHub's form for a bug report (with these errors) or an idea for MiniVault in the
   * browser, filled in with the version and system. Nothing is sent until the person submits it.
   */
  reportIssue(kind: 'bug' | 'idea', errors?: ErrorInfo[]): Promise<void>;
  /** Brings the window to the front (e.g. after a click on a notification). */
  focusWindow(): Promise<void>;
  /** A file link that started or woke the app and has not been handled yet. */
  takeLink(): Promise<FileLink | null>;
  /** Copies a minivault:// link to a file in the open vault; resolves to the link. */
  copyLink(file: string): Promise<Result<string>>;

  /** oldSignIn: a sign-in from before 0.3.0 was dropped; the user must sign in again. */
  currentUser(): Promise<Result<{ user: GitHubUser | null; configured: boolean; oldSignIn?: boolean }>>;
  startSignIn(): Promise<Result<DeviceStart>>;
  /** `remember`: keep the sign-in for the next start (stored in the app's own folder). */
  waitSignIn(remember: boolean): Promise<Result<GitHubUser>>;
  cancelSignIn(): Promise<void>;
  openSignInPage(): Promise<void>;
  /** Opens the GitHub page where MiniVault is installed and its repositories chosen. */
  openInstallPage(): Promise<void>;
  signOut(): Promise<void>;

  listRepos(): Promise<Result<GitHubRepo[]>>;
  listOrgs(): Promise<Result<GitHubOrg[]>>;
  createRepo(org: string | null, name: string): Promise<Result<GitHubRepo>>;

  knownVaults(): Promise<VaultRef[]>;
  chooseFolder(): Promise<string | null>;
  folderWarning(dir: string): Promise<'cloud' | 'notEmpty' | null>;
  /** Where connecting puts the vault: an existing copy of it is reused, and never inside another vault. */
  vaultTarget(chosen: string, owner: string, repo: string): Promise<VaultTarget>;
  setupVault(owner: string, repo: string, parentDir: string, selective: boolean, viewOnly?: boolean): Promise<Result<VaultRef>>;
  openVault(dir: string): Promise<Result<VaultRef>>;
  closeVault(): Promise<void>;
  forgetVault(dir: string): Promise<void>;

  status(fetch: boolean): Promise<Result<StatusView>>;
  getLatest(overwrite?: string[]): Promise<Result<GetLatestResult>>;
  /** Tells the menu bar which commands can be used. */
  setMenuState(state: MenuState): Promise<void>;
  /** Which of these files are newer on the server (before opening a file and its references). */
  newerOf(paths: string[]): Promise<Result<string[]>>;
  /** Downloads the server version of just these files. */
  updateFiles(paths: string[]): Promise<Result<GetLatestResult>>;
  checkout(paths: string[], overwrite?: string[]): Promise<Result<CheckoutView>>;
  checkin(paths: string[], message: string): Promise<Result<CheckinView>>;
  resumeUpload(): Promise<Result<CheckinView>>;
  /** Finishes what an interrupted get latest or upload left behind (see Vault.repair). */
  repairVault(): Promise<Result<{ repaired: boolean; backupDir?: string }>>;
  /** Runs what a check-out needs, step by step, and says which step fails. Changes nothing. */
  testConnection(): Promise<Result<ConnectionStep[]>>;
  /** Undoes the check-out of every file I have checked out but not changed. */
  releaseUnchanged(): Promise<Result<{ released: string[] }>>;
  undoCheckout(paths: string[], discard: boolean): Promise<Result<{ ok: true; backupDir?: string } | { ok: false; modified: string[] }>>;
  /**
   * Admins only. GitHub refuses MiniVault's force-unlock, so then the owner's MiniVault is asked
   * to release it instead (`requested`), which it does when the file is unchanged.
   */
  forceUnlock(path: string): Promise<Result<{ requested: boolean }>>;
  /** Carries out an admin's release request for one of my check-outs (see Vault.honorRelease). */
  honorRelease(id: string): Promise<Result<{ result: 'released' | 'changed' | 'gone' | 'notAdmin'; path?: string; from?: string }>>;
  /** Lets the user pick files to add (nothing is added yet). */
  chooseFiles(): Promise<Result<string[]>>;
  /** Copies these files (full paths on this computer) into the vault folder `destFolder`. */
  addFiles(paths: string[], destFolder: string): Promise<Result<string[]>>;
  createFolder(folder: string): Promise<Result<CheckinView>>;
  moveFiles(paths: string[], destFolder: string): Promise<Result<CheckinView>>;
  /** Copies files into a folder as new files, to be checked in; returns the new files (wish 8). */
  copyFiles(paths: string[], destFolder: string): Promise<Result<string[]>>;
  /** Writes SolidWorks custom properties into one file checked out by me (Windows, wish 13). */
  writeFileProperties(path: string, properties: Record<string, string>): Promise<Result<{ problems: PropertyProblem[] }>>;
  /** A PDF in the vault as base64, for showing it; null when it cannot be shown (v2, wish 4). */
  pdfData(path: string): Promise<Result<string | null>>;
  /** Parts that SolidWorks files among `paths` use but that are not in the vault (v2, wish 3). */
  outsideReferences(paths: string[]): Promise<Result<OutsideReference[]>>;
  deleteFiles(paths: string[], message: string): Promise<Result<CheckinView & { backupDir?: string }>>;
  history(path: string): Promise<Result<HistoryEntry[]>>;
  saveVersion(path: string, commit: string, label: string): Promise<Result<string | null>>;
  release(paths: string[], message: string): Promise<Result<{ released: { path: string; revision: string }[]; propertyProblems?: PropertyProblem[] }>>;
  /** v2: takes back the newest released revision of a file (only the person who released it). */
  undoRelease(path: string): Promise<Result<{ revision: string }>>;
  /**
   * Saves the latest released revision of each file in a new folder, with manifest.csv. null = cancelled.
   * `convert`: also save drawings as PDF and models as STEP (needs SolidWorks on Windows).
   */
  exportRevisions(paths: string[], convert: boolean): Promise<Result<{ dir: string; count: number; converted: number; failed: PropertyProblem[] } | null>>;
  /** What a SolidWorks file held in one version (preview, references, properties). */
  versionInfo(path: string, commit: string): Promise<Result<VersionView>>;
  /** Saves a CSV list of all files. null = cancelled. */
  exportList(): Promise<Result<string | null>>;
  /** Bill of materials of an assembly as CSV: indented, or one row per file with the total. null = cancelled. */
  exportBom(root: string, summed: boolean): Promise<Result<string | null>>;
  structure(): Promise<Result<StructureIndex>>;
  /** The preview picture of a SolidWorks file as a data URL, at most `size` pixels wide. */
  preview(path: string, size: number): Promise<Result<string | null>>;
  activity(): Promise<Result<ActivityEntry[]>>;
  /** Storage used on GitHub (Git LFS) and on this computer. */
  storage(): Promise<Result<StorageUsage>>;
  /** Deletes older versions cached on this computer (they stay on GitHub). Returns the bytes freed. */
  cleanLocal(): Promise<Result<number>>;
  /** Saves save points (local copies) of files on this computer only. */
  saveSnapshot(paths: string[], note: string): Promise<Result<Snapshot>>;
  snapshots(): Promise<Result<Snapshot[]>>;
  restoreSnapshot(id: string, path: string): Promise<Result<{ backupDir: string }>>;
  /** null = delete all. */
  deleteSnapshots(ids: string[] | null): Promise<Result<void>>;
  /** Comments and to-dos on files, shared through the vault. offline: shown from the last download. */
  notes(): Promise<Result<{ notes: Note[]; offline: boolean }>>;
  addNote(path: string, text: string, todo: boolean, assignee?: string | string[], due?: string, images?: Omit<CommentImage, 'id'>[]): Promise<Result<Note>>;
  commentImage(id: string): Promise<Result<CommentImage | null>>;
  /** Asks the person who has the file checked out for it. */
  requestFile(path: string, message?: string): Promise<Result<FileRequest>>;
  closeRequest(id: string): Promise<Result<void>>;
  /** What the team shares about being online. */
  presence(): Promise<Result<Presence[]>>;
  setNoteDone(id: string, done: boolean): Promise<Result<void>>;
  /** Who a to-do is for and when it is due; null clears. */
  updateTodo(id: string, patch: { assignee?: string | null; assignees?: string[] | null; due?: string | null }): Promise<Result<void>>;
  /** Comments, to-dos, review requests, change orders and vault settings. */
  board(): Promise<Result<Board>>;
  requestReview(path: string, message: string, reviewer?: string): Promise<Result<Review>>;
  decideReview(id: string, approve: boolean, comment: string): Promise<Result<void>>;
  withdrawReview(id: string): Promise<Result<void>>;
  addChange(title: string, reason: string, files: string[]): Promise<Result<Change>>;
  updateChange(id: string, patch: { title?: string; reason?: string; files?: string[]; status?: ChangeStatus }): Promise<Result<void>>;
  setBoardSettings(patch: Partial<BoardSettings>): Promise<Result<void>>;
  /** Google sign-in and quota, for vaults that keep their files in Google Drive. */
  googleStatus(): Promise<Result<GoogleStatus>>;
  startGoogleSignIn(): Promise<Result<DeviceStart>>;
  waitGoogleSignIn(): Promise<Result<{ email: string; name: string }>>;
  cancelGoogleSignIn(): Promise<void>;
  openGoogleSignInPage(): Promise<void>;
  googleSignOut(): Promise<void>;
  /** Admins: copy every file version to a new Drive folder and switch the vault to it, for everyone. */
  switchToDrive(): Promise<Result<{ folderId: string; uploaded: number; skipped: number }>>;
  driveProgress(): Promise<{ running: boolean; done: number; total: number }>;
  /** Admins: copy every file version back to GitHub LFS and switch the vault back, for everyone. */
  switchToGitHub(): Promise<Result<{ objects: number }>>;
  /** Gives a team member's Google account access to the vault's Drive folder. */
  /** Opens GitHub's billing page for the vault's owner, where its own Git LFS figure is. */
  openGithubBilling(): Promise<Result<void>>;
  shareDriveFolder(email: string): Promise<Result<void>>;
  /** Sends the versions the Drive folder is missing, that this computer still has, to the folder. */
  fixDriveObjects(): Promise<Result<{ sent: number; stillMissing: number }>>;
  openDriveFolder(): Promise<Result<void>>;
  /** Shows a file under an assembly in MiniVault only (the assembly file is not changed). */
  addLink(assembly: string, path: string, quantity: number): Promise<Result<void>>;
  removeLink(id: string): Promise<Result<void>>;
  /** Stops reporting a missing file of an assembly. */
  ignoreReference(assembly: string, name: string): Promise<Result<void>>;
  unignoreReference(id: string): Promise<Result<void>>;
  /** Hides an issue of the vault check for everyone, with a reason (`key` from issueKey). */
  dismissIssue(key: string, reason: string): Promise<Result<void>>;
  undismissIssue(id: string): Promise<Result<void>>;
  /** Display names of GitHub users (login -> name). */
  names(logins: string[]): Promise<Result<Record<string, string>>>;
  /** Only the author can delete a comment. */
  deleteNote(id: string): Promise<Result<void>>;
  /** Who has access to the open vault, open invitations, and whether revisions are protected. */
  team(): Promise<Result<TeamInfo>>;
  invite(login: string, role: 'write' | 'read'): Promise<Result<'invited' | 'member'>>;
  removeMember(login: string): Promise<Result<void>>;
  cancelInvitation(id: number): Promise<Result<void>>;
  /** Protects released revisions in a repository with a tag ruleset. */
  protectRevisions(owner: string, repo: string): Promise<Result<void>>;
  /** `newBig`: new folders too big to be downloaded on their own (v2, wish 9). */
  folders(): Promise<Result<{ all: string[]; selected: string[] | null; newBig?: string[] }>>;
  setFolders(folders: string[] | null): Promise<Result<void>>;
  /** This computer only views the vault: removes the files here (on) or downloads them again (off). */
  setViewOnly(on: boolean): Promise<Result<void>>;
  /** `allowProgram`: the person said yes to opening a program or script (err.isProgram otherwise). */
  openFile(path: string, allowProgram?: boolean): Promise<Result<void>>;
  showInFolder(path: string): Promise<void>;
  openBackup(dir: string): Promise<void>;

  checkUpdate(): Promise<Result<UpdateView | null>>;
  installUpdate(): Promise<Result<void>>;
  updateProgress(): Promise<UpdateProgress>;
  openUpdatePage(url: string): Promise<void>;
}

/** A part an assembly or drawing uses that is not in the vault (wish 3). */
export interface OutsideReference {
  /** The vault file that uses it. */
  from: string;
  name: string;
  /** Where SolidWorks found it, e.g. "E:\\Project\\Bolt.SLDPRT". */
  storedPath: string;
  kind: 'part' | 'assembly';
  /** It is on this computer at storedPath, so it can be brought into the vault. */
  here: boolean;
}

/** Where connecting puts a vault (wish 1): `reuse` when the chosen folder already is a copy of it. */
export interface VaultTarget {
  dir: string;
  reuse: boolean;
  problem: 'insideVault' | 'otherRepo' | null;
  outer?: string;
}

/** All method names, used to generate the preload bridge and the IPC handlers. */
export const API_METHODS: (keyof MiniVaultApi)[] = [
  'appInfo', 'setLanguage', 'setTheme', 'setTutorialSeen', 'setWriteProperties', 'setPropertyNames', 'setSharing', 'setBetaUpdates', 'keepLocalData', 'myStatus', 'setMyStatus', 'diagnostics', 'reportIssue', 'focusWindow', 'takeLink', 'copyLink',
  'currentUser', 'startSignIn', 'waitSignIn', 'cancelSignIn', 'openSignInPage', 'openInstallPage', 'signOut',
  'listRepos', 'listOrgs', 'createRepo',
  'knownVaults', 'chooseFolder', 'folderWarning', 'vaultTarget', 'setupVault', 'openVault', 'closeVault', 'forgetVault',
  'status', 'getLatest', 'setMenuState', 'newerOf', 'updateFiles', 'checkout', 'checkin', 'resumeUpload', 'repairVault', 'undoCheckout', 'releaseUnchanged', 'testConnection', 'forceUnlock', 'honorRelease', 'chooseFiles', 'addFiles',
  'createFolder', 'moveFiles', 'copyFiles', 'writeFileProperties', 'outsideReferences', 'pdfData', 'deleteFiles',
  'history', 'saveVersion', 'versionInfo', 'release', 'undoRelease', 'exportRevisions', 'exportList', 'exportBom', 'structure', 'preview', 'activity',
  'storage', 'cleanLocal', 'saveSnapshot', 'snapshots', 'restoreSnapshot', 'deleteSnapshots',
  'notes', 'addNote', 'commentImage', 'requestFile', 'closeRequest', 'presence', 'setNoteDone', 'updateTodo', 'deleteNote',
  'board', 'requestReview', 'decideReview', 'withdrawReview', 'addChange', 'updateChange', 'setBoardSettings',
  'googleStatus', 'startGoogleSignIn', 'waitGoogleSignIn', 'cancelGoogleSignIn', 'openGoogleSignInPage', 'googleSignOut',
  'switchToDrive', 'switchToGitHub', 'driveProgress', 'shareDriveFolder', 'fixDriveObjects', 'openGithubBilling', 'openDriveFolder', 'names', 'addLink', 'removeLink', 'ignoreReference', 'unignoreReference',
  'dismissIssue', 'undismissIssue',
  'team', 'invite', 'removeMember', 'cancelInvitation', 'protectRevisions', 'folders', 'setFolders', 'setViewOnly', 'openFile', 'showInFolder', 'openBackup',
  'checkUpdate', 'installUpdate', 'updateProgress', 'openUpdatePage',
];

/** Settings → SolidWorks: the property each vault field is written into (wish 13). */
export interface PropertyNames {
  version?: string;
  revision?: string;
  checkedInBy?: string;
}
