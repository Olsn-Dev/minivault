import { createPortal } from 'react-dom';
import { Icon, TileIcon } from './icons.tsx';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { ActivityEntry, FileEntry, HistoryEntry, StorageUsage } from '../core/vault.ts';
import { descendants, groupByAssembly, type StructureIndex } from '../core/structure.ts';
import { ActivityTab } from './Activity.tsx';
import { BigPreview, PdfPreview, StructureTab, Thumb, clearPreviews } from './Structure.tsx';
import { PropertiesDialog } from './Properties.tsx';
import type { GitHubUser } from '../core/github.ts';
import type { ErrorInfo, FileLink, GoogleStatus, OutsideReference, MenuCommand, MyStatus, MyStatusChoice, PresenceMode, Result, StatusView, VaultRef } from '../shared/api.ts';
import type { StorageSetting } from '../core/drive.ts';
import { droppedPaths, mv, onLink, onMenu } from './api.ts';
import { useI18n } from './i18n.tsx';
import { ColumnHeader, ColumnsMenu, useColumns, type ColumnKey, type Columns } from './Columns.tsx';
import { Appear, Busy, EmptyState, MenuButton, Modal, SearchField, Skeleton, StickyBar, Toast, basename, dirname, useHeightVar } from './ui.tsx';
import { useUpdate } from './Update.tsx';
import { CommentsTab, NoteList, TodoTab, UnreadDot, useUnread, type NoteActions, type Person, type TargetLabel } from './Notes.tsx';
import { useLayout, usePrefs } from './Prefs.tsx';
import { Overview } from './Overview.tsx';
import { CommandPalette, type PaletteCommand } from './CommandPalette.tsx';
import { CalendarTab, DueTodayList } from './Calendar.tsx';
import { RecentCards, RecentSide, addRecent, recentKey, useRecent } from './Recent.tsx';
import { isBeta } from './beta.ts';
import { CheckTab, MyStatusButton, OLD_CHECKOUT_DAYS, PresenceStrip, SharingDialog, daysSince, duplicateNames, isOnline, useIssues } from './Team.tsx';
import { partNumber } from '../core/labels.ts';
import type { BoardSettings, Change, DismissedIssue, FileRequest, Note, Presence } from '../core/notes.ts';
import { changeTarget, checkTarget, isFileTarget } from '../shared/targets.ts';
import { assigneesOf, mentions, reviewState, type Review } from '../core/workflow.ts';
import { versionLabel } from '../core/labels.ts';
import type { PropertyProblem } from '../core/vault.ts';
import {
  ChangesTab, CompareDialog, PartCell, PropertiesBox, ReviewBox, ReviewQueue, ReviewTag, SettingsDialog,
  canDecide, ecoName, propertyText, type ChangeActions, type ReviewActions,
} from './Workflow.tsx';
import { SnapshotDialog, SnapshotList, StorageDialog, TeamDialog, quotaBytes, useBytes, useQuota, useSizeNote } from './Storage.tsx';

/**
 * How often lock status is refreshed: often while MiniVault is the window in use, less often
 * when it is in the background, and rarely when it is minimized or the computer is locked,
 * asleep or not used. New versions are fetched from the server at most every FETCH_MS.
 * Coming back to the window refreshes at once.
 */
const POLL_MS = 30_000;
const POLL_BACKGROUND_MS = 2 * 60_000;
const POLL_IDLE_MS = 10 * 60_000;
const FETCH_MS = 2 * 60_000;
/** Below this window width the sidebar shows only icons, unless the person chose otherwise. */
const NARROW_WINDOW = 1100;
const SOLIDWORKS = /\.(sldprt|sldasm|slddrw)$/i;
const PDF = /\.pdf$/i;
/** The colour of each status filter, the same as the state pills (wish 10). */
const FILTER_COLOUR: Record<string, string> = {
  all: 'var(--muted)', newer: 'var(--orange)', modified: 'var(--blue)', new: 'var(--yellow)', others: 'var(--red)', unread: 'var(--brand)',
};
/** Hidden placeholder that keeps an empty folder on the server (see Vault.createFolder). */
const KEEP = '.keep';
const isKeep = (p: string) => basename(p) === KEEP;

/** Every folder in the vault, parents included, sorted. */
function allDirs(files: FileEntry[]): string[] {
  const out = new Set<string>();
  for (const f of files) {
    const parts = dirname(f.path).split('/').filter(Boolean);
    for (let i = 1; i <= parts.length; i++) out.add(parts.slice(0, i).join('/'));
  }
  return [...out].sort((a, b) => a.localeCompare(b));
}

type StatusFilter = 'all' | 'favorites' | 'newer' | 'modified' | 'new' | 'others' | 'unread';
type SortKey = 'name' | 'part' | 'status' | 'version';

/** What the "before opening" dialog shows. */
interface BeforeOpen {
  paths: string[];
  /** The files and what they use, newer on the server. */
  newer: string[];
  /** Files that are not checked out by me. */
  notMine: FileEntry[];
  /** What the opened assemblies use that I could check out too (none start ticked). */
  parts: string[];
}

type Dialog =
  | { kind: 'checkin'; paths: string[]; extra: string[] }
  | { kind: 'overwrite'; files: string[]; retry: (overwrite: string[]) => Promise<void> }
  | { kind: 'inUse'; files: string[] }
  | { kind: 'undoModified'; paths: string[]; modified: string[] }
  | { kind: 'forceUnlock'; file: FileEntry }
  | { kind: 'undoRelease'; file: FileEntry }
  | { kind: 'release'; paths: string[]; extra: string[]; skip: string[]; change?: Change }
  | { kind: 'releasedCheckout'; paths: string[]; released: string[] }
  | { kind: 'asmCheckout'; paths: string[]; candidates: string[]; released: string[] }
  | { kind: 'export'; paths: string[]; bomRoot: string | null }
  | { kind: 'preview'; path: string }
  | { kind: 'pdf'; path: string }
  | { kind: 'properties'; path: string }
  | { kind: 'add'; paths?: string[] }
  | { kind: 'duplicates'; paths: string[]; dest: string; dups: { name: string; existing: string[] }[] }
  | { kind: 'newFolder' }
  | { kind: 'move'; paths: string[]; usedIn: string[] }
  | { kind: 'copy'; paths: string[] }
  | { kind: 'delete'; paths: string[] }
  | { kind: 'folders'; all: string[]; selected: string[] | null; newBig?: string[] }
  | { kind: 'checkoutFailed'; failed: { path: string; error: ErrorInfo }[] }
  | { kind: 'propertyProblems'; problems: PropertyProblem[] }
  | { kind: 'changedAgain'; files: string[] }
  | { kind: 'exportProblems'; problems: PropertyProblem[] }
  | { kind: 'error'; error: ErrorInfo };

const PLACES = ['overview', 'files', 'structure', 'todo', 'calendar', 'comments', 'changes', 'activity', 'check'] as const;

export function VaultView({ vault, user, platform, onClose, onSignOut, link }: {
  vault: VaultRef;
  user: GitHubUser;
  platform: string;
  onClose(): void;
  onSignOut(): void;
  /** A link to a file in this vault that was clicked outside the app (a new object each time). */
  link?: FileLink | null;
}) {
  const { t, tErr, lang } = useI18n();
  const update = useUpdate();
  update.useDot();
  const [status, setStatus] = useState<StatusView | null>(null);
  const [offline, setOffline] = useState<ErrorInfo | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState('');
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const columns = useColumns();
  const [columnsAt, setColumnsAt] = useState<{ x: number; y: number } | null>(null);
  const columnsMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    setColumnsAt({ x: e.clientX, y: e.clientY });
  };
  // The sidebar: icons only when chosen, or by itself in a narrow window (e.g. next to SolidWorks).
  const [sideChoice, setSideChoice] = useState<'auto' | 'wide' | 'narrow'>(() => {
    const v = localStorage.getItem('minivault.sidebar');
    return v === 'wide' || v === 'narrow' ? v : 'auto';
  });
  const [smallWindow, setSmallWindow] = useState(() => window.innerWidth < NARROW_WINDOW);
  useEffect(() => {
    const onResize = () => setSmallWindow(window.innerWidth < NARROW_WINDOW);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const layout = useLayout();
  const narrowSide = sideChoice === 'narrow' || (sideChoice === 'auto' && smallWindow);
  function toggleSide() {
    // Back to automatic when the choice matches what the window size would give anyway.
    const next = narrowSide ? (smallWindow ? 'wide' : 'auto') : smallWindow ? 'auto' : 'narrow';
    setSideChoice(next);
    if (next === 'auto') localStorage.removeItem('minivault.sidebar');
    else localStorage.setItem('minivault.sidebar', next);
  }
  const [backupDir, setBackupDir] = useState<string | null>(null);
  const [historyFor, setHistoryFor] = useState<string | null>(null);
  const [sideMode, setSideMode] = useState<'comments' | 'history'>('comments');
  const [beforeOpen, setBeforeOpen] = useState<BeforeOpen | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number } | null>(null);
  const [requests, setRequests] = useState<FileRequest[]>([]);
  const requestsRef = useRef<FileRequest[]>([]);
  const [presence, setPresence] = useState<Presence[]>([]);
  const [sharing, setSharing] = useState<{ notifications?: boolean; presence?: PresenceMode } | null>(null);
  const sharingRef = useRef(sharing);
  sharingRef.current = sharing;
  const [askSharing, setAskSharing] = useState(false);
  const [myStatus, setMyStatus] = useState<MyStatus | null>(null);
  const [boardStorage, setBoardStorage] = useState<StorageSetting | null>(null);
  const [isAdmin, setIsAdmin] = useState<boolean | null>(null);
  const [dragging, setDragging] = useState(false);
  // The folder row a dragged file would land in (dropped on a folder row: straight into that folder).
  const [dropDir, setDropDir] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<StatusFilter>('all');
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 } | null>(null);
  const favKey = `minivault.favorites.${vault.dir}`;
  const [favorites, setFavorites] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem(favKey) ?? '[]') as string[]));
  const toggleFavorite = (paths: string[]) => {
    const next = new Set(favorites);
    const add = paths.some((p) => !next.has(p));
    for (const p of paths) {
      if (add) next.add(p);
      else next.delete(p);
    }
    setFavorites(next);
    localStorage.setItem(favKey, JSON.stringify([...next]));
  };
  const [oldHidden, setOldHidden] = useState(false);
  const [newHidden, setNewHidden] = useState(false);
  const [tab, setTab] = useState<'overview' | 'files' | 'structure' | 'todo' | 'calendar' | 'comments' | 'changes' | 'activity' | 'check'>('files');
  const [notes, setNotes] = useState<Note[] | null>(null);
  const [reviews, setReviews] = useState<Review[]>([]);
  const [changes, setChanges] = useState<Change[] | null>(null);
  const changesRef = useRef<Change[] | null>(null);
  changesRef.current = changes;
  const [dismissed, setDismissed] = useState<DismissedIssue[]>([]);
  const [changeFocus, setChangeFocus] = useState<{ id: string } | null>(null);
  const [checkFocus, setCheckFocus] = useState<{ key: string } | null>(null);
  const [boardSettings, setBoardSettings] = useState<BoardSettings | null>(null);
  const [notesOffline, setNotesOffline] = useState(false);
  const [people, setPeople] = useState<Person[]>([]);
  const [solidWorks, setSolidWorks] = useState(false);
  const [writeProps, setWriteProps] = useState(false);
  const [structure, setStructure] = useState<StructureIndex | null>(null);
  const [activity, setActivity] = useState<ActivityEntry[] | null>(null);
  const [myOnly, setMyOnly] = useState(false);
  const [usage, setUsage] = useState<StorageUsage | null>(null);
  const [google, setGoogle] = useState<GoogleStatus | null>(null);
  const [quotaGb, setQuotaGb] = useQuota(vault.owner);
  const [panel, setPanel] = useState<null | { kind: 'storage' } | { kind: 'team' } | { kind: 'settings' } | { kind: 'snapshot'; paths: string[] }>(null);
  const [storageHidden, setStorageHidden] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const actionBarRef = useHeightVar('--actionbar-h');
  useEffect(() => {
    if (!moreOpen) return;
    const close = () => setMoreOpen(false);
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [moreOpen]);
  useEffect(() => {
    if (!ctxMenu) return;
    const close = () => setCtxMenu(null);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('click', close);
    window.addEventListener('blur', close);
    window.addEventListener('keydown', onKey);
    window.addEventListener('scroll', close, true);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('blur', close);
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('scroll', close, true);
    };
  }, [ctxMenu]);
  const bytes = useBytes();
  const sizeNote = useSizeNote();
  const seenKey = `minivault.activitySeen.${vault.dir}`;
  const [seen, setSeen] = useState<string | null>(() => localStorage.getItem(seenKey));
  const watchKey = `minivault.watch.${vault.dir}`;
  const [watch, setWatch] = useState<Set<string>>(() => new Set(JSON.parse(localStorage.getItem(watchKey) ?? '[]') as string[]));
  const watchRef = useRef(watch);
  /** The last refresh also fetched from the server (the board and activity follow it). */
  const fetched = useRef(false);
  const lastPoll = useRef(0);
  const lastFetch = useRef(0);
  const inFlight = useRef(false);
  const resumed = useRef(false);

  const refresh = useCallback(async (fetch: boolean) => {
    if (inFlight.current) return;
    inFlight.current = true;
    lastPoll.current = Date.now();
    if (fetch) lastFetch.current = Date.now();
    fetched.current = fetch;
    try {
      const r = await mv.status(fetch);
      if (r.ok) {
        setStatus(r.value);
        setOffline(null);
        notifyFreed(r.value.files);
        // Drop selections of files that disappeared.
        setSelected((s) => new Set([...s].filter((p) => r.value.files.some((f) => f.path === p))));
        // An interrupted check-in from an earlier session: try to finish it once.
        if (r.value.pending && !resumed.current) {
          resumed.current = true;
          const u = await mv.resumeUpload();
          if (u.ok && u.value.status === 'done') {
            setToast(t('toast.uploadResumed'));
            if (u.value.changedAgain?.length) setDialog({ kind: 'changedAgain', files: u.value.changedAgain });
            const again = await mv.status(false);
            if (again.ok) setStatus(again.value);
          }
        }
      } else {
        setOffline(r.error);
      }
    } finally {
      inFlight.current = false;
    }
  }, [t]);

  useEffect(() => {
    refresh(true);
    const id = setInterval(async () => {
      let every = POLL_MS;
      if (document.visibilityState === 'hidden') every = POLL_IDLE_MS;
      else if (!document.hasFocus()) {
        // Locked, asleep or not used for a while: the same signal that shows me as away.
        const away = await mv.myStatus().then((m) => m.autoAway).catch(() => false);
        every = away ? POLL_IDLE_MS : POLL_BACKGROUND_MS;
      }
      const now = Date.now();
      if (now - lastPoll.current < every - 1_000) return;
      refresh(now - lastFetch.current >= FETCH_MS - 1_000);
    }, POLL_MS);
    const onFocus = () => refresh(true);
    window.addEventListener('focus', onFocus);
    return () => {
      clearInterval(id);
      window.removeEventListener('focus', onFocus);
    };
  }, [refresh]);

  /** Files I asked to be told about: say so when they are no longer checked out by someone else. */
  function notifyFreed(list: FileEntry[]) {
    const freed = [...watchRef.current].filter((p) => list.find((f) => f.path === p)?.lockState !== 'locked-by-other');
    if (!freed.length) return;
    for (const p of freed) {
      const body = t('watch.body', { file: basename(p) });
      setToast(body);
      notify(t('watch.title'), body, p);
      // My request for the file is answered: take it off the board.
      for (const r of requestsRef.current) if (r.path === p && r.from === user.login) void mv.closeRequest(r.id);
    }
    saveWatch(new Set([...watchRef.current].filter((p) => !freed.includes(p))));
  }

  /** What the newest functions need from inside timers and notification clicks. */
  const latest = useRef({ showFile: (_p: string) => {}, showSide: (_p: string, _m: 'comments' | 'history') => {}, openTarget: (_t: string) => {} });

  /** A system notification, if the user wants them; a click shows the comments it is about. */
  function notify(title: string, body: string, target?: string) {
    if (sharingRef.current?.notifications === false) return;
    try {
      const n = new Notification(title, { body });
      n.onclick = () => {
        void mv.focusWindow();
        if (target) latest.current.openTarget(target);
      };
    } catch {
      // Notifications are not available; the message in the app is enough.
    }
  }

  function saveWatch(next: Set<string>) {
    watchRef.current = next;
    setWatch(next);
    localStorage.setItem(watchKey, JSON.stringify([...next]));
  }

  // The structure is read again whenever the status has been refreshed (cheap: unchanged files are cached).
  const structureBusy = useRef(false);
  useEffect(() => {
    if (!status || structureBusy.current) return;
    structureBusy.current = true;
    mv.structure().then((r) => r.ok && setStructure(r.value)).finally(() => (structureBusy.current = false));
  }, [status?.checkedAt]);

  /** Changes the structure on the board (added files, ignored references), then shows the result. */
  async function structureOp(op: () => Promise<Result<void>>): Promise<boolean> {
    let r: Result<void>;
    try {
      r = await op();
    } catch (e) {
      r = { ok: false, error: { key: 'err.unexpected', params: { details: (e as Error).message } } };
    }
    if (!r.ok) {
      setDialog({ kind: 'error', error: r.error });
      return false;
    }
    const s = await mv.structure();
    if (s.ok) setStructure(s.value);
    return true;
  }

  // Storage: counted from the history, cached by the main process until something changes.
  const loadUsage = useCallback(() => {
    mv.storage().then((r) => r.ok && setUsage(r.value));
    mv.googleStatus().then((r) => r.ok && setGoogle(r.value));
  }, []);
  useEffect(() => {
    if (status) loadUsage();
  }, [status?.checkedAt]);
  // A vault that keeps its files in Google Drive: what counts is the person's own Google storage.
  const driveQuota = google?.storage === 'google-drive' && google.quota?.limit ? google.quota : null;
  const quota = driveQuota ? driveQuota.limit! : quotaBytes(quotaGb);
  const usedBytes = driveQuota ? driveQuota.usage : usage?.lfsBytes ?? 0;
  const usageRatio = usage ? usedBytes / quota : 0;

  // Activity: loaded when new versions are fetched, and when the tab is opened.
  const loadActivity = useCallback(() => {
    mv.activity().then((r) => {
      if (!r.ok) return;
      setActivity(r.value);
      // First time: everything so far counts as seen.
      if (!localStorage.getItem(seenKey)) {
        const now = r.value[0]?.date ?? new Date().toISOString();
        localStorage.setItem(seenKey, now);
        setSeen(now);
      }
    });
  }, []);
  useEffect(() => {
    if (status && (tab === 'activity' || tab === 'overview' || fetched.current)) loadActivity();
  }, [status?.checkedAt, tab]);
  useEffect(() => {
    if (tab !== 'activity' || !activity) return;
    // Opening the tab marks everything as seen (the highlight stays until the tab is left).
    return () => {
      const now = activity[0]?.date ?? new Date().toISOString();
      localStorage.setItem(seenKey, now);
      setSeen(now);
    };
  }, [tab, activity]);
  // The team board (comments, to-dos, reviews, change orders): loaded with new versions, and
  // when the To-do or Changes tab or a file panel opens.
  const boardSeenKey = `minivault.boardSeen.${vault.dir}`;
  const loadNotes = useCallback(async () => {
    const r = await mv.board();
    if (r.ok) {
      setNotes(r.value.notes);
      setReviews(r.value.reviews);
      setChanges(r.value.changes);
      setBoardSettings(r.value.settings);
      setBoardStorage(r.value.storage);
      setDismissed(r.value.dismissed ?? []);
      setNotesOffline(r.value.offline);
      setRequests(r.value.requests);
      requestsRef.current = r.value.requests;
      notifyBoard(r.value.notes, r.value.reviews, r.value.requests, r.value.changes);
      void honorReleases(r.value.requests);
    } else {
      setNotes((n) => n ?? []);
      setChanges((c) => c ?? []);
      setNotesOffline(true);
    }
  }, []);
  useEffect(() => {
    if (status && (notes === null || tab === 'overview' || tab === 'todo' || tab === 'calendar' || tab === 'comments' || tab === 'changes' || tab === 'check' || fetched.current)) void loadNotes();
  }, [status?.checkedAt, tab]);

  /**
   * Tells me about new to-dos for me, mentions of me, review requests for me and comments on my
   * change orders, written by others.
   */
  function notifyBoard(list: Note[], revs: Review[], reqs: FileRequest[], ecos: Change[]) {
    const items: { at: string; body: string; path?: string }[] = [];
    const meLower = user.login.toLowerCase();
    const label = (target: string) => targetLabel(target, ecos);
    for (const n of list) {
      if (n.author === user.login || n.done) continue;
      if (n.todo && assigneesOf(n).includes(user.login)) items.push({ at: n.createdAt, path: n.path, body: t('notify.todo', { name: personName(n.author), file: label(n.path) }) });
      else if (mentions(n.text).includes(meLower)) items.push({ at: n.createdAt, path: n.path, body: t('notify.mention', { name: personName(n.author), file: label(n.path) }) });
      else if (n.path.startsWith('change:') && ecos.some((c) => changeTarget(c.id) === n.path && c.author === user.login)) {
        items.push({ at: n.createdAt, path: n.path, body: t('notify.changeComment', { name: personName(n.author), change: label(n.path) }) });
      }
    }
    for (const r of revs) if (canDecide(r, user.login)) items.push({ at: r.requestedAt, path: r.path, body: t('notify.review', { name: personName(r.requestedBy), file: basename(r.path) }) });
    for (const r of reqs) {
      if (r.to === user.login && r.from !== user.login) items.push({ at: r.createdAt, path: r.path, body: t('notify.request', { name: personName(r.from), file: basename(r.path) }) });
    }
    const seenAt = localStorage.getItem(boardSeenKey);
    const newest = items.reduce((m, i) => (i.at > m ? i.at : m), seenAt ?? '');
    if (seenAt) {
      const fresh = items.filter((i) => i.at > seenAt);
      const shown = fresh.length > 3 ? [{ at: '', body: t('notify.many', { count: fresh.length }) }] : fresh;
      for (const i of shown) {
        setToast(i.body);
        notify('MiniVault', i.body, fresh.length > 3 ? undefined : i.path);
      }
    }
    localStorage.setItem(boardSeenKey, newest || new Date().toISOString());
  }

  /** An admin asked my MiniVault to release one of my check-outs: do it if I have not changed the file. */
  const honored = useRef(new Set<string>());
  async function honorReleases(list: FileRequest[]) {
    for (const req of list) {
      if (!req.release || req.to !== user.login || honored.current.has(req.id)) continue;
      honored.current.add(req.id);
      const r = await mv.honorRelease(req.id);
      if (!r.ok) continue;
      const file = basename(req.path);
      const by = name(req.from);
      if (r.value.result === 'released') {
        setToast(t('toast.releasedByAdmin', { file, name: by }));
        notify('MiniVault', t('toast.releasedByAdmin', { file, name: by }), req.path);
        void refresh(false);
      } else if (r.value.result === 'changed') {
        setToast(t('toast.releaseAskedChanged', { file, name: by }));
        notify('MiniVault', t('toast.releaseAskedChanged', { file, name: by }), req.path);
      }
    }
  }

  // People who can be given to-dos and reviews: the vault's members, with their names.
  useEffect(() => {
    void (async () => {
      const team = await mv.team();
      const logins = new Set<string>([user.login]);
      if (team.ok) setIsAdmin(team.value.isAdmin);
      if (team.ok) for (const m of [...team.value.members, ...team.value.invitations]) logins.add(m.login);
      const names = await mv.names([...logins]);
      const nameOf = (l: string) => (names.ok ? names.value[l] : undefined) ?? (l === user.login ? user.name || l : l);
      setPeople([...logins].map((l) => ({ login: l, name: nameOf(l) })).sort((a, b) => a.name.localeCompare(b.name)));
    })();
    void mv.appInfo().then((i) => {
      setSolidWorks(i.solidWorks);
      setWriteProps(i.writeProperties);
      setSharing({ notifications: i.notifications, presence: i.presence });
      // Asked once on every computer, the first time a vault is opened.
      if (i.notifications === undefined || i.presence === undefined) setAskSharing(true);
    });
  }, [vault.dir]);
  useEffect(() => {
    if (historyFor) void loadNotes();
  }, [historyFor]);

  // Who in the team is online: read every minute (only a few small refs are fetched).
  useEffect(() => {
    let alive = true;
    const load = () => {
      void mv.presence().then((r) => alive && r.ok && setPresence(r.value));
      void mv.myStatus().then((s) => alive && setMyStatus(s));
    };
    void load();
    const id = setInterval(load, 60_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [vault.dir]);

  // A link to a file in this vault: show the file and its comments once the list is there.
  useEffect(() => {
    if (!link || !status) return;
    if (byPath.has(link.file)) {
      showFile(link.file);
      showSide(link.file, 'comments');
    } else setToast(t('link.notFound', { file: basename(link.file) }));
  }, [link, Boolean(status)]);
  // Everyone who has written on the board counts too (e.g. people with access through an organization team).
  const everyone = useMemo(() => {
    const known = new Map(people.map((p) => [p.login, p]));
    for (const n of notes ?? []) for (const l of [n.author, ...assigneesOf(n)]) if (l && !known.has(l)) known.set(l, { login: l, name: status?.names[l] ?? l });
    for (const r of reviews) if (!known.has(r.requestedBy)) known.set(r.requestedBy, { login: r.requestedBy, name: r.requestedBy });
    return [...known.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [people, notes, reviews, status?.names]);
  const personName = (login: string) =>
    status?.names[login] ?? people.find((p) => p.login === login)?.name ?? (login === user.login ? user.name || login : login);
  /** Notifications and what is shared with the team, from the first-start dialog or Settings. */
  async function changeSharing(c: { notifications?: boolean; presence?: PresenceMode }) {
    setSharing((s) => ({ ...s, ...c }));
    await mv.setSharing(c);
    if (c.notifications && typeof Notification !== 'undefined' && Notification.permission === 'default') void Notification.requestPermission();
    setMyStatus(await mv.myStatus());
  }

  /** Online, away or hidden, picked in the menu at the bottom of the sidebar. */
  async function chooseStatus(choice: MyStatusChoice) {
    const s = await mv.setMyStatus(choice);
    setMyStatus(s);
    setSharing((x) => ({ ...x, presence: s.mode }));
    if (s.error) setToast(t('status.failedText', { error: tErr(s.error) }));
    const r = await mv.presence();
    if (r.ok) setPresence(r.value);
  }

  /** In words, what a comment is about: a file name, "ECO-3: title" or the check issue. */
  function targetLabel(target: string, ecos = changesRef.current ?? []): string {
    if (target.startsWith('change:')) {
      const c = ecos.find((x) => changeTarget(x.id) === target);
      return c ? `${ecoName(c)}: ${c.title}` : t('target.changeGone');
    }
    if (target.startsWith('check:')) {
      const i = issuesRef.current.find((x) => checkTarget(x.key) === target);
      return i ? t('target.check', { text: i.text }) : t('target.checkGone');
    }
    return basename(target);
  }

  /** Shows what a comment is about: the file's comments, the change order or the check issue. */
  function openTarget(target: string) {
    if (target.startsWith('change:')) {
      setTab('changes');
      setChangeFocus({ id: target.slice('change:'.length) });
    } else if (target.startsWith('check:')) {
      setTab('check');
      setCheckFocus({ key: target.slice('check:'.length) });
    } else {
      showFile(target);
      showSide(target, 'comments');
    }
  }

  const targets: TargetLabel = {
    label: (target) => targetLabel(target),
    open: openTarget,
    exists: (target) => (target.startsWith('change:') ? (changes ?? []).some((c) => changeTarget(c.id) === target)
      : target.startsWith('check:') ? allIssues.some((i) => checkTarget(i.key) === target) : byPath.has(target)),
  };

  const imageCache = useRef(new Map<string, string>());
  const noteActions: NoteActions = {
    me: user.login,
    name: personName,
    people: everyone,
    async loadImage(id) {
      if (imageCache.current.has(id)) return imageCache.current.get(id)!;
      const r = await mv.commentImage(id);
      const url = r.ok && r.value ? `data:${r.value.type};base64,${r.value.data}` : null;
      if (url) imageCache.current.set(id, url);
      return url;
    },
    async onAdd(path, text, todo, assignees, due, images) {
      const r = await mv.addNote(path, text, todo, assignees, due, images);
      if (!r.ok) {
        setDialog({ kind: 'error', error: r.error });
        return false;
      }
      setNotes((n) => [...(n ?? []), r.value]);
      return true;
    },
    async onDone(id, done) {
      setNotes((n) => n?.map((x) => (x.id === id ? { ...x, done, doneBy: done ? user.login : undefined, doneAt: done ? new Date().toISOString() : undefined } : x)) ?? n);
      const r = await mv.setNoteDone(id, done);
      if (!r.ok) setDialog({ kind: 'error', error: r.error });
      void loadNotes();
    },
    async onUpdate(id, patch) {
      setNotes((n) => n?.map((x) => {
        if (x.id !== id) return x;
        const next = { ...x };
        if (patch.assignees !== undefined) {
          const list = patch.assignees ?? [];
          next.assignee = list[0];
          next.assignees = list.length > 1 ? list : undefined;
        }
        if (patch.due !== undefined) next.due = patch.due ?? undefined;
        return next;
      }) ?? n);
      const r = await mv.updateTodo(id, patch);
      if (!r.ok) setDialog({ kind: 'error', error: r.error });
      void loadNotes();
    },
    async onDelete(id) {
      if (!window.confirm(t('notes.deleteConfirm'))) return;
      const r = await mv.deleteNote(id);
      if (!r.ok) setDialog({ kind: 'error', error: r.error });
      else setNotes((n) => n?.filter((x) => x.id !== id) ?? n);
    },
  };
  const reviewActions: ReviewActions = {
    me: user.login,
    name: personName,
    people: everyone,
    async onRequest(path, message, reviewer) {
      const r = await mv.requestReview(path, message, reviewer);
      if (!r.ok) {
        setDialog({ kind: 'error', error: r.error });
        return false;
      }
      setToast(t('toast.reviewRequested', { file: basename(path) }));
      await loadNotes();
      return true;
    },
    async onDecide(id, approve, comment) {
      const r = await mv.decideReview(id, approve, comment);
      if (!r.ok) {
        setDialog({ kind: 'error', error: r.error });
        return false;
      }
      setToast(t(approve ? 'toast.approved' : 'toast.rejected'));
      await loadNotes();
      return true;
    },
    async onWithdraw(id) {
      const r = await mv.withdrawReview(id);
      if (!r.ok) setDialog({ kind: 'error', error: r.error });
      await loadNotes();
    },
  };
  const changeActions: ChangeActions = {
    async onCreate(title, reason, list) {
      const r = await mv.addChange(title, reason, list);
      if (!r.ok) {
        setDialog({ kind: 'error', error: r.error });
        return false;
      }
      setToast(t('toast.ecoCreated', { name: ecoName(r.value) }));
      await loadNotes();
      return true;
    },
    async onUpdate(id, patch) {
      const r = await mv.updateChange(id, patch);
      if (!r.ok) {
        setDialog({ kind: 'error', error: r.error });
        return false;
      }
      await loadNotes();
      return true;
    },
    onRelease(list, change) {
      openRelease(list, change);
    },
    onShowFiles(list) {
      setFilter('');
      setMyOnly(false);
      setSelected(new Set(list));
      setTab('files');
    },
  };
  const reviewOf = (f: FileEntry) => reviewState(reviews, f.path, f.blob);
  const ecosOf = useMemo(() => {
    const m = new Map<string, Change[]>();
    for (const c of changes ?? []) if (c.status === 'open') for (const p of c.files) m.set(p, [...(m.get(p) ?? []), c]);
    return m;
  }, [changes]);
  const openChanges = (changes ?? []).filter((c) => c.status === 'open').length;
  const forMeCount = (notes ?? []).filter((n) => n.todo && !n.done && assigneesOf(n).includes(user.login)).length
    + reviews.filter((r) => canDecide(r, user.login) && status?.files.find((f) => f.path === r.path)?.blob === r.blob).length;
  const openTodos = (notes ?? []).filter((n) => n.todo && !n.done).length;
  const notesByPath = useMemo(() => {
    const m = new Map<string, { comments: number; todos: number }>();
    for (const n of notes ?? []) {
      const c = m.get(n.path) ?? { comments: 0, todos: 0 };
      c.comments++;
      if (n.todo && !n.done) c.todos++;
      m.set(n.path, c);
    }
    return m;
  }, [notes]);

  const me = user.name || user.login;
  const unseen = activity && seen ? activity.filter((e) => e.author !== me && Date.parse(e.date) > Date.parse(seen)).length : 0;

  /** Runs an operation with a busy indicator, shows errors, then refreshes. */
  async function run<T>(label: string, op: () => Promise<Result<T>>, onOk?: (v: T) => void | Promise<void>): Promise<void> {
    setBusy(label);
    try {
      const r = await op();
      if (!r.ok) setDialog({ kind: 'error', error: r.error });
      else await onOk?.(r.value);
    } finally {
      setBusy(null);
      clearPreviews();
      inFlight.current = false;
      await refresh(false);
    }
  }

  // ----- Derived state -----

  const files = status?.files ?? [];
  const byPath = useMemo(() => new Map(files.map((f) => [f.path, f])), [files]);
  const recent = useRecent(recentKey(user.login, vault.dir), byPath);
  const sel = [...selected].map((p) => byPath.get(p)).filter((f): f is FileEntry => Boolean(f));
  const unread = useUnread(vault.dir, notes, user.login);
  const unreadFiles = useMemo(() => new Set([...unread.counts.keys()].filter(isFileTarget)), [unread.counts]);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return files
      .filter((f) => !q || (!isKeep(f.path) && (f.path.toLowerCase().includes(q) || propertyText(structure?.nodes[f.path]?.properties).includes(q))))
      .filter((f) => !myOnly || f.lockState === 'locked-by-me')
      .filter((f) => statusFilter === 'all' || isKeep(f.path) || matchesStatus(f, statusFilter, favorites, unreadFiles))
      // Group by folder, so a subfolder never splits its parent's files in two.
      .sort((a, b) => dirname(a.path).localeCompare(dirname(b.path)) || compareFiles(a, b, sort, structure) || a.path.localeCompare(b.path));
  }, [files, filter, myOnly, structure, statusFilter, favorites, sort, unreadFiles]);
  /** Back to the whole file list: no search text, no status filter, not only mine. */
  function resetFilters() {
    setFilter('');
    setStatusFilter('all');
    setMyOnly(false);
    setTab('files');
  }
  const filtersOn = tab === 'files' && (filter.trim() !== '' || statusFilter !== 'all' || myOnly);
  // Group the file list by folder (as on disk) or by assembly (virtual folders: nothing moves).
  const [groupBy, setGroupByState] = useState<'folder' | 'assembly'>(() => (localStorage.getItem('minivault.groupBy') === 'assembly' ? 'assembly' : 'folder'));
  const setGroupBy = (g: 'folder' | 'assembly') => {
    setGroupByState(g);
    localStorage.setItem('minivault.groupBy', g);
  };
  /** The rows of the file list, each with the group header to show above it (if it starts a group). */
  const listing = useMemo(() => {
    const out: { f: FileEntry; header: { label: string; dir?: string; count?: number; assembly?: boolean } | null; pinned?: boolean }[] = [];
    // Favorites first, as a group of their own (they also stay in their usual place).
    const pinFavorites = (list: FileEntry[]) => {
      if (statusFilter === 'favorites') return;
      list.filter((f) => favorites.has(f.path)).sort((a, b) => basename(a.path).localeCompare(basename(b.path)))
        .forEach((f, i) => out.push({ f, header: i === 0 ? { label: `★ ${t('fav.title')}` } : null, pinned: true }));
    };
    if (groupBy === 'assembly' && structure) {
      const visible = shown.filter((f) => !isKeep(f.path));
      const by = new Map(visible.map((f) => [f.path, f]));
      pinFavorites(visible);
      for (const g of groupByAssembly(structure, visible.map((f) => f.path))) {
        const label = g.kind === 'assembly' ? g.trail.map(basename).join(' / ')
          : t(g.kind === 'shared' ? 'group.shared' : g.kind === 'loose' ? 'group.loose' : 'group.other');
        const list = sort ? [...g.files].sort((a, b) => compareFiles(by.get(a)!, by.get(b)!, sort, structure)) : g.files;
        list.forEach((p, i) => out.push({ f: by.get(p)!, header: i === 0 ? { label, count: list.length, assembly: g.kind === 'assembly' } : null }));
      }
      return out;
    }
    pinFavorites(shown.filter((f) => !isKeep(f.path)));
    let last: string | null = null;
    for (const f of shown) {
      const dir = dirname(f.path);
      out.push({ f, header: dir !== last ? { label: `/ ${dir || t('vault.rootFolder')}`, dir } : null });
      last = dir;
    }
    return out;
  }, [shown, groupBy, structure, t, favorites, statusFilter, sort]);
  const mine = files.filter((f) => f.lockState === 'locked-by-me').length;
  const unchangedMine = files.filter((f) => f.lockState === 'locked-by-me' && f.tracked && !f.modified && !f.pendingUpload).length;
  const myOld = files.filter((f) => f.lockState === 'locked-by-me' && daysSince(f.lock?.lockedAt) >= OLD_CHECKOUT_DAYS);
  const dupNames = useMemo(() => duplicateNames(files), [files]);
  const allIssues = useIssues(files, structure, (l) => status?.names[l] ?? l);
  const issuesRef = useRef(allIssues);
  issuesRef.current = allIssues;
  // Issues the team hid (with a reason) are not counted.
  const issues = allIssues.filter((i) => !dismissed.some((d) => d.key === i.key));
  // The file whose comments are open counts as read, also when new ones arrive meanwhile.
  useEffect(() => {
    if (historyFor && sideMode === 'comments') unread.markRead(historyFor);
  }, [historyFor, sideMode, notes]);
  const counts = Object.fromEntries((['favorites', 'newer', 'modified', 'new', 'others', 'unread'] as const).map((k) => [k, files.filter((f) => !isKeep(f.path) && matchesStatus(f, k, favorites, unreadFiles)).length])) as Record<Exclude<StatusFilter, 'all'>, number>;
  const shownFiles = shown.filter((f) => !isKeep(f.path));
  const fileCount = files.filter((f) => !isKeep(f.path)).length;
  const newer = files.filter((f) => f.newerOnServer).length;
  /** Files added on this computer that were never checked in: nobody else has them yet. */
  const newFiles = files.filter((f) => !f.tracked && f.inWorkspace && !isKeep(f.path)).map((f) => f.path);
  const online = !offline;
  /** This computer only views the vault: no files are downloaded, nothing can be changed. */
  const viewOnly = status?.viewOnly === true;
  const name = (login: string) => status?.names[login] ?? login;

  const canCheckout = online && sel.length > 0 && sel.every((f) => f.lockable && f.tracked && f.inWorkspace && f.lockState === 'available');
  /** Everything I can check in: my check-outs, files never checked in, and changed files that cannot be locked. */
  const allToCheckin = files
    .filter((f) => !isKeep(f.path) && (f.lockState === 'locked-by-me' || (!f.tracked && f.inWorkspace) || (f.tracked && !f.lockable && f.modified)))
    .sort((a, b) => kindRank(a.path) - kindRank(b.path) || a.path.localeCompare(b.path))
    .map((f) => f.path);
  const canCheckin = online && sel.length > 0 && sel.every((f) => f.lockState === 'locked-by-me' || (!f.tracked && f.inWorkspace) || (!f.lockable && f.modified));
  const canUndo = online && sel.length > 0 && sel.every((f) => f.lockState === 'locked-by-me' && !f.pendingUpload);
  const canSnapshot = sel.length > 0 && sel.every((f) => f.inWorkspace && (f.lockState === 'locked-by-me' || !f.tracked));
  const single = sel.length === 1 ? sel[0] : null;
  const canOpen = Boolean(single?.inWorkspace);
  const canHistory = Boolean(single?.tracked);
  const canRelease = online && sel.length > 0 && sel.every((f) => f.tracked && f.lockable && !f.modified && !f.pendingUpload);
  /** Why a file cannot be released yet because of the review rule (null = it can). */
  const reviewBlock = (p: string): string | null => {
    if (!boardSettings?.requireReview) return null;
    const f = byPath.get(p);
    if (!f) return null;
    const st = reviewState(reviews, p, f.blob).state;
    return st === 'approved' ? null : st === 'open' ? t('reason.waitingReview') : t('reason.notApproved');
  };
  // GitHub only lets admins release someone else's check-out.
  const canForce = online && single?.lockState === 'locked-by-other' && isAdmin === true;
  const canMove = online && sel.length > 0 && sel.every((f) => f.inWorkspace && !f.pendingUpload);
  // Copies are new files on this computer, so only downloaded files can be copied (wish 8).
  const canCopy = sel.length > 0 && sel.every((f) => f.inWorkspace);
  const canDelete = canMove;

  /** Selected files, and what they use, that are newer on the server. */
  const selectedNewer = useMemo(() => {
    const set = new Set<string>();
    for (const f of sel) {
      set.add(f.path);
      if (structure) for (const d of descendants(structure, f.path)) set.add(d);
    }
    return [...set].filter((p) => byPath.get(p)?.newerOnServer);
  }, [sel, structure, byPath]);

  const openLabel = () => (single && platform === 'win32' && SOLIDWORKS.test(single.path) ? t('action.openSolidWorks') : t('action.open'));

  /** The file actions, as in the action bar: for the right-click menu and the menu bar. */
  const fileActions: { id: MenuCommand; label: string; enabled: boolean; run(): void; danger?: boolean; group: number }[] = [
    { id: 'open', group: 0, label: openLabel(), enabled: !viewOnly && canOpen, run: () => single && void open(single) },
    { id: 'showInFolder', group: 0, label: t(platform === 'darwin' ? 'action.showInFinder' : 'action.showInFolder'), enabled: Boolean(single?.inWorkspace), run: () => single && void mv.showInFolder(single.path) },
    { id: 'checkout', group: 1, label: t('action.checkout'), enabled: !viewOnly && canCheckout, run: () => startCheckout(sel) },
    { id: 'checkin', group: 1, label: t('action.checkin'), enabled: !viewOnly && canCheckin, run: openCheckin },
    { id: 'undo', group: 1, label: t('action.undo'), enabled: !viewOnly && canUndo, run: () => void undo(sel.map((f) => f.path), false) },
    { id: 'snapshot', group: 1, label: t('action.snapshot'), enabled: !viewOnly && canSnapshot, run: () => setPanel({ kind: 'snapshot', paths: sel.map((f) => f.path) }) },
    { id: 'getSelected', group: 0, label: t('action.getSelected'), enabled: !viewOnly && online && selectedNewer.length > 0, run: () => void getSelected(sel.map((f) => f.path)) },
    { id: 'favorite', group: 0, label: t(sel.length && sel.every((f) => favorites.has(f.path)) ? 'fav.remove' : 'fav.add'), enabled: sel.length > 0, run: () => toggleFavorite(sel.map((f) => f.path)) },
    { id: 'copyLink', group: 0, label: t('action.copyLink'), enabled: Boolean(single), run: () => single && void copyLink(single.path) },
    { id: 'requestFile', group: 1, label: t('action.requestFile'), enabled: !viewOnly && online && single?.lockState === 'locked-by-other', run: () => single && void requestFile(single.path) },
    { id: 'showPdf', group: 2, label: t('action.showPdf'), enabled: Boolean(single && PDF.test(single.path)), run: () => single && setDialog({ kind: 'pdf', path: single.path }) },
    { id: 'properties', group: 2, label: t('action.properties'), enabled: Boolean(single && SOLIDWORKS.test(single.path) && single.tracked), run: () => single && setDialog({ kind: 'properties', path: single.path }) },
    { id: 'comments', group: 2, label: t('action.comments'), enabled: Boolean(single), run: () => single && showSide(single.path, 'comments') },
    { id: 'history', group: 2, label: t('action.history'), enabled: canHistory, run: () => single && showSide(single.path, 'history') },
    { id: 'release', group: 2, label: t('action.release'), enabled: !viewOnly && canRelease, run: () => openRelease() },
    { id: 'undoRelease', group: 2, label: single?.revision ? t('action.undoReleaseOf', { revision: single.revision }) : t('action.undoRelease'), enabled: !viewOnly && online && Boolean(single?.revision), run: () => single && setDialog({ kind: 'undoRelease', file: single }) },
    { id: 'move', group: 3, label: t('action.move'), enabled: !viewOnly && canMove, run: openMove },
    { id: 'copy', group: 3, label: t('action.copy'), enabled: !viewOnly && canCopy, run: () => setDialog({ kind: 'copy', paths: sel.map((f) => f.path) }) },
    { id: 'delete', group: 3, label: t('action.delete'), enabled: !viewOnly && canDelete, run: () => setDialog({ kind: 'delete', paths: sel.map((f) => f.path) }) },
    { id: 'forceUnlock', group: 3, label: t('action.forceUnlock'), enabled: !viewOnly && canForce, danger: true, run: () => single && setDialog({ kind: 'forceUnlock', file: single }) },
  ];

  latest.current = { showFile, showSide, openTarget };

  // ----- Menu bar (macOS) -----
  const { openGuide, setTheme } = usePrefs();
  const searchRef = useRef<HTMLInputElement>(null);
  const menuHandler = useRef<(c: MenuCommand) => void>(() => {});
  menuHandler.current = (c) => {
    if (busy) return;
    if (c.startsWith('tab:')) return setTab(c.slice(4) as typeof tab);
    switch (c) {
      case 'addFiles': return setDialog({ kind: 'add' });
      case 'newFolder': return setDialog({ kind: 'newFolder' });
      case 'getLatest': return void getLatest();
      case 'switchVault': return onClose();
      case 'settings': return setPanel({ kind: 'settings' });
      case 'team': return setPanel({ kind: 'team' });
      case 'guide': return openGuide();
      case 'checkUpdate': return update.checkNow();
      case 'find': return searchRef.current?.focus();
    }
    const a = fileActions.find((x) => x.id === c);
    if (a?.enabled) a.run();
  };
  useEffect(() => onMenu((c) => menuHandler.current(c)), []);

  // ----- Command palette (Cmd+K / Ctrl+K) -----
  const [paletteOpen, setPaletteOpen] = useState(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((o) => !o);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const paletteCommands = (): PaletteCommand[] => {
    const go = t('palette.goTo');
    const act = t('palette.actions');
    const onSel = t('palette.selection');
    const selHint = single ? basename(single.path) : t('vault.selected', { count: sel.length });
    const list: PaletteCommand[] = (['overview', 'files', 'structure', 'todo', 'calendar', 'comments', 'changes', 'activity', 'check'] as const)
      .map((k) => ({ id: `tab:${k}`, label: t(`tab.${k}`), group: go, run: () => setTab(k) }));
    if (sel.length) {
      for (const a of fileActions) if (a.enabled && (!viewOnly || a.group > 1)) list.push({ id: `sel:${a.id}`, label: a.label, group: onSel, hint: selHint, run: a.run });
    }
    const actions: [string, string, () => void, boolean?][] = [
      ['getLatest', t('action.getLatest'), () => void getLatest(), !viewOnly && online],
      ['addFiles', t('action.addFiles'), () => setDialog({ kind: 'add' }), !viewOnly],
      ['newFolder', t('action.newFolder'), () => setDialog({ kind: 'newFolder' }), !viewOnly && online],
      ['export', t('action.export'), () => setDialog({ kind: 'export', paths: [], bomRoot: null })],
      ['resetFilters', t('filter.reset'), resetFilters, filtersOn],
      ['settings', t('action.settings'), () => setPanel({ kind: 'settings' })],
      ['team', t('action.team'), () => setPanel({ kind: 'team' })],
      ['guide', t('palette.guide'), openGuide],
      ['sidebar', t(narrowSide ? 'sidebar.expand' : 'sidebar.collapse'), toggleSide, layout === 'side'],
      ['light', t('palette.themeLight'), () => setTheme('light')],
      ['dark', t('palette.themeDark'), () => setTheme('dark')],
      ['system', t('palette.themeSystem'), () => setTheme('system')],
      ['checkUpdate', t('update.check'), update.checkNow],
      ['switchVault', t('common.switchVault'), onClose],
    ];
    for (const [id, label, run, ok] of actions) if (ok !== false) list.push({ id, label, group: act, run });
    return list;
  };
  const menuKey = JSON.stringify({
    ...Object.fromEntries(fileActions.map((a) => [a.id, a.enabled])),
    addFiles: !viewOnly, newFolder: !viewOnly && online, getLatest: !viewOnly && online,
  });
  useEffect(() => {
    void mv.setMenuState({ vault: true, enabled: JSON.parse(menuKey) });
  }, [menuKey]);
  useEffect(() => () => void mv.setMenuState({ vault: false, enabled: {} }), []);

  /** Right-click on a file: select it (unless it is already part of the selection) and show the menu. */
  function contextMenu(p: string, e: React.MouseEvent) {
    e.preventDefault();
    if (!selected.has(p)) setSelected(new Set([p]));
    setMoreOpen(false);
    setCtxMenu({ x: e.clientX, y: e.clientY });
  }

  // ----- Actions -----

  function handleBlocked(b: { reason: 'local-changes'; conflicts: string[] } | { reason: 'files-in-use'; inUse: string[] }, retry: (o: string[]) => Promise<void>) {
    if (b.reason === 'local-changes') setDialog({ kind: 'overwrite', files: b.conflicts, retry });
    else setDialog({ kind: 'inUse', files: b.inUse });
  }

  async function getLatest(overwrite?: string[]) {
    await run(t('busy.gettingLatest'), () => mv.getLatest(overwrite), (r) => {
      if (!r.ok) return handleBlocked(r, (o) => getLatest(o));
      if (r.backupDir) setBackupDir(r.backupDir);
      setToast(r.updated.length ? t('toast.updated', { count: r.updated.length }) : t('toast.upToDate'));
    });
  }

  async function checkout(paths: string[], overwrite?: string[]) {
    await run(t('busy.checkingOut'), () => mv.checkout(paths, overwrite), (r) => {
      if (r.blocked) return handleBlocked(r.blocked, (o) => checkout(paths, o));
      if (r.failed.length) {
        // Show the lock owner's display name instead of the GitHub login.
        const failed = r.failed.map((f) =>
          f.error.key === 'err.lockedBy' ? { ...f, error: { ...f.error, params: { ...f.error.params, owner: name(String(f.error.params.owner)) } } } : f,
        );
        setDialog({ kind: 'checkoutFailed', failed });
      } else {
        // A file that was already open in SolidWorks stays read-only there until it is reloaded.
        // On Windows MiniVault makes them writable in SolidWorks itself when it can.
        const sw = r.locked.some((p) => /\.(sldprt|sldasm|slddrw)$/i.test(p));
        if (r.writableInSolidWorks?.length) setToast(t('toast.checkedOutWritable', { count: r.locked.length, open: r.writableInSolidWorks.length }));
        else setToast(t(sw && !r.solidWorksTried ? 'toast.checkedOutReload' : 'toast.checkedOut', { count: r.locked.length }));
      }
    });
  }

  /** Released files get a warning first: checking in after this starts the next revision. */
  function startCheckout(list: FileEntry[]) {
    const paths = list.map((f) => f.path);
    const released = list.filter((f) => f.revision && !f.changedSinceRevision).map((f) => f.path);
    // Assemblies: offer to check out parts too (never automatically).
    const below = new Set(structure ? paths.flatMap((p) => descendants(structure, p)) : []);
    const candidates = [...below].filter((p) => !paths.includes(p) && byPath.has(p) && byPath.get(p)!.lockable).sort((a, b) => basename(a).localeCompare(basename(b)));
    if (candidates.length) setDialog({ kind: 'asmCheckout', paths, candidates, released });
    else if (released.length) setDialog({ kind: 'releasedCheckout', paths, released });
    else void checkout(paths);
  }

  /**
   * Check-in: what the selection uses (parts and sub-assemblies, or a drawing's models) and the
   * drawings of all of these are offered too, when I have them checked out (changed or not: an
   * unchanged one is simply released) or they are new. Ones checked out by someone else are shown
   * but cannot be picked.
   */
  function openCheckin() {
    const paths = sel.map((f) => f.path);
    const below = new Set(structure ? paths.flatMap((p) => descendants(structure, p)) : []);
    const drawingsOf = (p: string) => structure?.drawings[p] ?? [];
    const near = new Set<string>([...below, ...paths.flatMap(drawingsOf)]);
    const far = new Set<string>([...below].flatMap(drawingsOf));
    const extra = [...new Set([...near, ...far])].filter((p) => {
      const f = byPath.get(p);
      if (!f || paths.includes(p)) return false;
      if (f.lockState === 'locked-by-me' || (!f.tracked && f.inWorkspace)) return true;
      return f.lockState === 'locked-by-other' && near.has(p);
    }).sort((a, b) => kindRank(a) - kindRank(b) || basename(a).localeCompare(basename(b)));
    setDialog({ kind: 'checkin', paths, extra });
  }

  /** Release: offer what is used in the selection (and its drawings) that changed since its last revision. */
  function openRelease(list?: string[], change?: Change) {
    const paths = list ?? sel.map((f) => f.path);
    const extra = new Set<string>();
    if (structure) {
      const all = [...paths, ...paths.flatMap((p) => descendants(structure, p))];
      for (const p of all) {
        extra.add(p);
        for (const d of structure.drawings[p] ?? []) extra.add(d);
      }
    }
    const more = [...extra].filter((p) => {
      const f = byPath.get(p);
      return f && !paths.includes(p) && f.tracked && f.lockable && (!f.revision || f.changedSinceRevision);
    }).sort((a, b) => basename(a).localeCompare(basename(b)));
    // Selected files already released and unchanged are skipped instead of failing the whole release.
    const skip = paths.filter((p) => {
      const f = byPath.get(p);
      return Boolean(f?.revision && !f.changedSinceRevision && !f.modified);
    });
    setDialog({ kind: 'release', paths, extra: more, skip, change });
  }

  function openMove() {
    const paths = sel.map((f) => f.path);
    const usedIn = new Set(structure ? paths.flatMap((p) => structure.usedIn[p] ?? []) : []);
    setDialog({ kind: 'move', paths, usedIn: [...usedIn].filter((p) => !paths.includes(p)) });
  }

  async function openMany(paths: string[]) {
    await openFiles(paths);
  }

  /**
   * Opens files. First checks whether they or the files they use have newer versions on the
   * server (only those are offered for download, not the whole vault), and warns when a file is
   * not checked out, since changes to it cannot be saved.
   */
  async function openFiles(paths: string[]) {
    const refs = new Set(paths);
    if (structure) for (const p of paths) for (const d of descendants(structure, p)) refs.add(d);
    let newer: string[] = [];
    if (online && !viewOnly) {
      setBusy(t('busy.checkingNewer'));
      try {
        const r = await mv.newerOf([...refs]);
        if (r.ok) newer = r.value;
      } finally {
        setBusy(null);
      }
    }
    const notMine = paths.map((p) => byPath.get(p)).filter((f): f is FileEntry => Boolean(f && f.tracked && f.lockable && f.lockState !== 'locked-by-me'));
    const parts = [...refs].filter((p) => {
      const f = byPath.get(p);
      return !paths.includes(p) && f?.tracked && f.lockable && f.inWorkspace && f.lockState === 'available';
    }).sort((a, b) => basename(a).localeCompare(basename(b)));
    if (newer.length || notMine.length) setBeforeOpen({ paths, newer, notMine, parts: viewOnly || !online ? [] : parts });
    else await launch(paths);
  }

  async function launch(paths: string[]) {
    for (const p of paths) {
      let r = await mv.openFile(p);
      // A program or script: it would run, so only after a clear yes for this one file.
      if (!r.ok && r.error.key === 'err.isProgram') {
        if (!window.confirm(t('open.programConfirm', { file: basename(p) }))) continue;
        r = await mv.openFile(p, true);
      }
      if (!r.ok) return setDialog({ kind: 'error', error: r.error });
      addRecent(recentKey(user.login, vault.dir), p);
    }
  }

  /** After the "before opening" dialog: download what was chosen, check out if asked, then open. */
  async function confirmOpen(update: string[], lock: string[]) {
    const b = beforeOpen;
    setBeforeOpen(null);
    if (!b) return;
    let stop = false;
    if (update.length) {
      const apply = async (list: string[]) => {
        await run(t('busy.updatingFiles'), () => mv.updateFiles(list), async (r) => {
          if (r.ok) return;
          if (r.reason === 'files-in-use') {
            stop = true;
            setDialog({ kind: 'inUse', files: r.inUse });
          } else {
            // Changed on this computer: leave those alone and update the rest.
            const rest = list.filter((p) => !r.conflicts.includes(p));
            setToast(t('toast.keptLocal', { count: r.conflicts.length }));
            if (rest.length) await apply(rest);
          }
        });
      };
      await apply(update);
    }
    if (stop) return;
    if (lock.length) await checkout(lock);
    await launch(b.paths);
  }

  // The side panel follows the checkboxes: when its file is no longer checked it moves to the
  // one checked file, or closes if none or several are checked. Only a change of the checked
  // files does this, so a panel opened from a link stays open.
  const historyForRef = useRef(historyFor);
  historyForRef.current = historyFor;
  useEffect(() => {
    const open = historyForRef.current;
    if (!open || selected.has(open)) return;
    setHistoryFor(selected.size === 1 ? [...selected][0] : null);
  }, [selected]);

  function showSide(p: string, mode: 'comments' | 'history') {
    setSideMode(mode);
    setHistoryFor(p);
  }

  /** Downloads the newer versions of these files and of what they use, and nothing else. */
  async function getSelected(paths: string[]) {
    const all = new Set(paths);
    if (structure) for (const p of paths) for (const d of descendants(structure, p)) all.add(d);
    const list = [...all].filter((p) => byPath.get(p)?.newerOnServer);
    if (!list.length) return setToast(t('toast.upToDate'));
    const apply = async (todo: string[]) => {
      await run(t('busy.updatingFiles'), () => mv.updateFiles(todo), async (r) => {
        if (r.ok) return setToast(t('toast.updated', { count: r.updated.length }));
        if (r.reason === 'files-in-use') return setDialog({ kind: 'inUse', files: r.inUse });
        setToast(t('toast.keptLocal', { count: r.conflicts.length }));
        const rest = todo.filter((p) => !r.conflicts.includes(p));
        if (rest.length) await apply(rest);
      });
    };
    await apply(list);
  }

  /** A link that opens this file in MiniVault, for a chat or an e-mail. */
  async function copyLink(p: string) {
    const r = await mv.copyLink(p);
    if (r.ok) setToast(t('toast.linkCopied'));
    else setDialog({ kind: 'error', error: r.error });
  }

  /** Asks the person who has the file checked out for it, and tells me when it is free. */
  async function requestFile(p: string) {
    const r = await mv.requestFile(p);
    if (!r.ok) return setDialog({ kind: 'error', error: r.error });
    saveWatch(new Set([...watchRef.current, p]));
    setToast(t('toast.requested', { name: personName(r.value.to) }));
    void loadNotes();
  }

  async function exportBom(root: string, summed: boolean) {
    setDialog(null);
    await run(t('busy.exporting'), () => mv.exportBom(root, summed), (r) => {
      if (r) setToast(t('toast.bomSaved'));
    });
  }

  /** From the Activity tab or a tag: show the file in the Files tab. */
  function showFile(p: string) {
    if (!byPath.has(p)) return;
    addRecent(recentKey(user.login, vault.dir), p);
    setFilter('');
    setMyOnly(false);
    setSelected(new Set([p]));
    setTab('files');
    setTimeout(() => document.querySelector(`tr[data-path="${CSS.escape(p)}"]`)?.scrollIntoView({ block: 'center' }), 50);
  }

  function renderStatus(f: FileEntry) {
    const asked = requests.some((r) => r.path === f.path && r.from === user.login);
    const days = daysSince(f.lock?.lockedAt);
    const waiting = f.lockState === 'locked-by-me' ? requests.filter((r) => r.path === f.path && r.to === user.login && r.from !== user.login) : [];
    return (
      <div className="status-cell">
        <StatePill file={f} online={online} name={name} ownerOnline={f.lock ? presenceOnline(f.lock.owner) : undefined} />
        {f.lock && days >= 1 && <span className={days >= OLD_CHECKOUT_DAYS ? 'tag warn' : 'tag'} title={t('checkout.sinceHint')}>{t('checkout.since', { days })}</span>}
        {waiting.length > 0 && (
          <span className="tag warn" title={waiting.map((r) => `${personName(r.from)}${r.message ? `: ${r.message}` : ''}`).join('\n')}>
            {t('request.waiting', { name: waiting.map((r) => personName(r.from)).join(', ') })}
          </span>
        )}
        {f.lockState === 'locked-by-other' && online && !viewOnly && (
          asked
            ? <span className="muted small">{t('request.asked')}</span>
            : <button className="link small row-action" title={t('request.hint', { name: name(f.lock!.owner) })} onClick={(e) => { e.stopPropagation(); void requestFile(f.path); }}>{t('action.requestFile')}</button>
        )}
        {f.lockState === 'locked-by-other' && online && (viewOnly || asked) && (
          <button className={watch.has(f.path) ? 'link small' : 'link small row-action'} onClick={(e) => {
            e.stopPropagation();
            const next = new Set(watch);
            if (next.has(f.path)) next.delete(f.path);
            else next.add(f.path);
            saveWatch(next);
          }}>{watch.has(f.path) ? t('watch.watching') : t('watch.notify')}</button>
        )}
      </div>
    );
  }

  /** Whether a person is online (undefined when they share nothing). */
  function presenceOnline(login: string): boolean | undefined {
    const p = presence.find((x) => x.login.toLowerCase() === login.toLowerCase());
    return p ? isOnline(p) : undefined;
  }

  async function exportRevisions(paths: string[], convert: boolean) {
    setDialog(null);
    await run(convert ? t('busy.converting') : t('busy.exporting'), () => mv.exportRevisions(paths, convert), (r) => {
      if (!r) return;
      setToast(convert ? t('toast.exportedConverted', { count: r.count, converted: r.converted }) : t('toast.exported', { count: r.count }));
      if (r.failed.length) setDialog({ kind: 'exportProblems', problems: r.failed });
    });
  }

  async function exportList() {
    setDialog(null);
    await run(t('busy.exporting'), () => mv.exportList(), (r) => {
      if (r) setToast(t('toast.listExported'));
    });
  }

  async function checkin(paths: string[], message: string) {
    setDialog(null);
    await run(t('busy.checkingIn'), () => mv.checkin(paths, message), (r) => {
      if (r.status === 'done') {
        setToast(t('toast.checkedIn', { count: paths.length }));
        setSelected(new Set());
        if (r.changedAgain?.length) setDialog({ kind: 'changedAgain', files: r.changedAgain });
        else if (r.propertyProblems?.length) setDialog({ kind: 'propertyProblems', problems: r.propertyProblems });
      } else {
        setDialog({ kind: 'error', error: r.error });
      }
    });
  }

  async function resume() {
    await run(t('busy.uploading'), () => mv.resumeUpload(), (r) => {
      if (r.status !== 'done') return setDialog({ kind: 'error', error: r.error });
      setToast(t('toast.uploadResumed'));
      if (r.changedAgain?.length) setDialog({ kind: 'changedAgain', files: r.changedAgain });
    });
  }

  async function repair() {
    await run(t('busy.repairing'), () => mv.repairVault(), (r) => {
      if (r.backupDir) setBackupDir(r.backupDir);
      setToast(t(r.repaired ? 'toast.repaired' : 'toast.repairedNothing'));
    });
  }

  async function undo(paths: string[], discard: boolean) {
    setDialog(null);
    await run(t('busy.undoing'), () => mv.undoCheckout(paths, discard), (r) => {
      if (!r.ok) return setDialog({ kind: 'undoModified', paths, modified: r.modified });
      if (r.backupDir) setBackupDir(r.backupDir);
      setToast(t('toast.undone'));
    });
  }

  async function releaseUnchanged() {
    await run(t('busy.undoing'), () => mv.releaseUnchanged(), (r) => setToast(t('toast.releasedUnchanged', { count: r.released.length })));
  }

  async function forceUnlock(f: FileEntry) {
    setDialog(null);
    await run(t('busy.unlocking'), () => mv.forceUnlock(f.path), (r) =>
      setToast(r.requested
        ? t('toast.forceRequested', { file: basename(f.path), owner: name(f.lock!.owner) })
        : t('toast.forceUnlocked', { file: basename(f.path) })));
  }

  async function undoRelease(f: FileEntry) {
    setDialog(null);
    await run(t('busy.undoingRelease'), () => mv.undoRelease(f.path), (r) =>
      setToast(t('toast.releaseUndone', { file: basename(f.path), revision: r.revision })));
  }

  async function release(paths: string[], message: string, change?: Change) {
    setDialog(null);
    await run(t('busy.releasing'), () => mv.release(paths, message), async (r) => {
      setToast(r.released.map((x) => t('toast.released', { file: basename(x.path), revision: x.revision })).join(' · '));
      if (r.propertyProblems?.length) setDialog({ kind: 'propertyProblems', problems: r.propertyProblems });
      // A change order is done once every file in it has a released revision.
      if (change) {
        const done = new Set(r.released.map((x) => x.path));
        const all = change.files.filter((p) => byPath.get(p)?.tracked).every((p) => {
          const f = byPath.get(p)!;
          return done.has(p) || (f.revision && !f.changedSinceRevision);
        });
        if (all) {
          await mv.updateChange(change.id, { status: 'done' });
          setToast(t('toast.ecoDone', { name: ecoName(change) }));
        }
        void loadNotes();
      }
    });
  }

  /**
   * Adds files to the vault folder `dest`: chosen in a dialog, or dropped on the window. A file
   * whose name is already used in another folder gets a warning first, since SolidWorks finds
   * referenced files by name and could pick the wrong one.
   */
  async function addFiles(dest: string, paths?: string[], confirmed = false) {
    setDialog(null);
    let list = paths;
    if (!list) {
      const r = await mv.chooseFiles();
      if (!r.ok) return setDialog({ kind: 'error', error: r.error });
      list = r.value;
    }
    if (!list.length) return;
    if (!confirmed) {
      const known = new Map<string, string[]>();
      for (const f of files) {
        if (isKeep(f.path) || !SOLIDWORKS.test(f.path)) continue;
        const k = basename(f.path).toLowerCase();
        known.set(k, [...(known.get(k) ?? []), f.path]);
      }
      const dups = list.map((p) => p.split(/[\\/]/).pop() ?? p).filter((n) => SOLIDWORKS.test(n))
        .map((n) => ({ name: n, existing: (known.get(n.toLowerCase()) ?? []).filter((x) => dirname(x) !== dest) }))
        .filter((d) => d.existing.length > 0);
      if (dups.length) return setDialog({ kind: 'duplicates', paths: list, dest, dups });
    }
    const chosen = list;
    await run(t('busy.adding'), () => mv.addFiles(chosen, dest), (added) => {
      if (added.length === 0) return;
      setSelected(new Set(added));
      setToast(t('toast.added', { count: added.length }));
    });
  }

  async function createFolder(folder: string) {
    setDialog(null);
    await run(t('busy.creatingFolder'), () => mv.createFolder(folder), (r) => {
      if (r.status === 'done') setToast(t('toast.folderCreated', { folder }));
      else setDialog({ kind: 'error', error: r.error });
    });
  }

  async function moveFiles(paths: string[], dest: string) {
    setDialog(null);
    await run(t('busy.moving'), () => mv.moveFiles(paths, dest), (r) => {
      if (r.status !== 'done') return setDialog({ kind: 'error', error: r.error });
      setToast(t('toast.moved', { count: paths.length }));
      setSelected(new Set(paths.map((p) => (dest ? `${dest}/` : '') + basename(p))));
    });
  }

  async function copyFiles(paths: string[], dest: string) {
    setDialog(null);
    await run(t('busy.copying'), () => mv.copyFiles(paths, dest), (added) => {
      setToast(t('toast.copied', { count: added.length }));
      setSelected(new Set(added));
    });
  }

  async function deleteFiles(paths: string[], message: string, folder?: string) {
    setDialog(null);
    await run(t('busy.deleting'), () => mv.deleteFiles(paths, message), (r) => {
      if (r.status !== 'done') return setDialog({ kind: 'error', error: r.error });
      if (r.backupDir && !folder) setBackupDir(r.backupDir);
      setToast(folder ? t('toast.folderDeleted', { folder }) : t('toast.deleted', { count: paths.length }));
      setSelected(new Set());
    });
  }

  async function openFolders() {
    await run(t('busy.loading'), () => mv.folders(), (r) => setDialog({ kind: 'folders', all: r.all, selected: r.selected, newBig: r.newBig }));
  }

  async function saveFolders(list: string[] | null) {
    setDialog(null);
    await run(t('busy.downloading'), () => mv.setFolders(list), () => setToast(t('toast.foldersSaved')));
  }

  async function open(f: FileEntry) {
    await openFiles([f.path]);
  }

  function toggle(p: string, additive: boolean) {
    setSelected((s) => {
      const next = new Set(additive ? s : []);
      if (additive && s.has(p)) next.delete(p);
      else next.add(p);
      return next;
    });
  }

  // ----- Render -----

  /** The places (tabs): the same buttons in the sidebar and in the bar at the top. */
  const renderTabs = (forTop: boolean) => (
    PLACES.map((k, i) => (
            <button key={k} role="tab" aria-selected={tab === k} aria-label={t(`tab.${k}`)} className={tab === k ? 'tab on' : 'tab'} onClick={() => setTab(k)} title={forTop || narrowSide ? t(`tab.${k}`) : undefined}
              // One tab stop for the places; the arrow keys move between them (the tablist pattern).
              tabIndex={tab === k ? 0 : -1}
              onKeyDown={(e) => {
                const [prev, next] = forTop ? ['ArrowLeft', 'ArrowRight'] : ['ArrowUp', 'ArrowDown'];
                const to = e.key === next ? (i + 1) % PLACES.length : e.key === prev ? (i + PLACES.length - 1) % PLACES.length
                  : e.key === 'Home' ? 0 : e.key === 'End' ? PLACES.length - 1 : -1;
                if (to < 0) return;
                e.preventDefault();
                const row = e.currentTarget.parentElement;
                setTab(PLACES[to]);
                requestAnimationFrame(() => (row?.children[to] as HTMLElement | undefined)?.focus());
              }}>
              <TileIcon name={k} />
              <span className="tab-label">{t(`tab.${k}`)}</span>
              {k === 'activity' && unseen > 0 && tab !== 'activity' ? <span className="badge">{unseen}</span> : null}
              {k === 'todo' && forMeCount > 0 ? <span className="badge new" title={t('todo.forMeBadge')}>{forMeCount}</span> : null}
              {k === 'todo' && openTodos > 0 ? <span className="badge info">{openTodos}</span> : null}
              {k === 'comments' && unread.total > 0 ? <span className="badge new" title={t('unread.count', { count: unread.total })}>{unread.total}</span> : null}
              {k === 'changes' && openChanges > 0 ? <span className="badge info">{openChanges}</span> : null}
              {k === 'check' && issues.length > 0 ? <span className="badge info">{issues.length}</span> : null}
            </button>
          ))
  );

  return (
    <div className="app"
      onDragOver={(e) => {
        if (viewOnly || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'copy';
        if (!dragging) setDragging(true);
        const over = (e.target as Element).closest?.('tr[data-dir]')?.getAttribute('data-dir') ?? null;
        if (over !== dropDir) setDropDir(over);
      }}
      onDragLeave={(e) => { if (!e.relatedTarget) { setDragging(false); setDropDir(null); } }}
      onDrop={(e) => {
        if (viewOnly || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        setDragging(false);
        setDropDir(null);
        const paths = droppedPaths(e.dataTransfer.files);
        if (!paths.length) return setToast(t('drop.nothing'));
        // Dropped on a folder in the file list: straight into that folder.
        const dir = (e.target as Element).closest?.('tr[data-dir]')?.getAttribute('data-dir');
        if (dir !== null && dir !== undefined) void addFiles(dir, paths);
        else setDialog({ kind: 'add', paths });
      }}>
      {dragging && <div className="drop-overlay"><div>{t('drop.hint')}</div></div>}
      {layout === 'side' ? <aside className={narrowSide ? 'sidebar narrow' : 'sidebar'}>
        <div className="side-brand">
          <img src="logo-v2.svg" alt="" title={narrowSide ? `${vault.owner}/${vault.repo}` : undefined} />
          <div className="side-brand-text">
            <div className="title" title={`${vault.owner}/${vault.repo}`}>{vault.repo}</div>
            <div className="sub" title={vault.dir}>{vault.owner}</div>
          </div>
          <button className="icon-btn side-toggle" onClick={toggleSide} aria-expanded={!narrowSide}
            title={t(narrowSide ? 'sidebar.expand' : 'sidebar.collapse')} aria-label={t(narrowSide ? 'sidebar.expand' : 'sidebar.collapse')}>
            <Icon name="sidebar" />
          </button>
        </div>
        <nav className="vault-tabs" role="tablist" aria-orientation="vertical">
          {renderTabs(false)}
        </nav>
        {!narrowSide && <RecentSide recent={recent} onShow={showFile} />}
        <div className="spacer" />
        <PresenceStrip people={everyone} presence={presence} me={user.login} name={personName} />
        {/* A shorter bottom (wish 14): Settings here; Team, Guide and Switch vault in the menu behind
            your name; theme and language in Settings. */}
        <div className="side-nav">
          <button className="nav-btn" onClick={() => setPanel({ kind: 'settings' })} title={narrowSide ? t('action.settings') : undefined}><TileIcon name="settings" /> <span className="nav-label">{t('action.settings')}</span></button>
        </div>
        <div className="side-user">
          <MyStatusButton name={user.name || user.login} status={myStatus} onChoose={chooseStatus} onSettings={() => setPanel({ kind: 'settings' })}
            more={[
              { label: t('action.team'), run: () => setPanel({ kind: 'team' }) },
              { label: t('guide.button'), run: openGuide },
              { label: t('common.switchVault'), run: onClose },
            ]} />
          <button className="icon-btn" onClick={onSignOut} title={t('common.signOut')} aria-label={t('common.signOut')}><Icon name="signOut" /></button>
        </div>
      </aside> : (
        <header className="topbar" {...(/Mac/.test(navigator.platform) ? { 'data-tauri-drag-region': '' } : {})}>
          <button className="top-search" onClick={() => setPaletteOpen(true)} aria-label={t('top.search')} aria-keyshortcuts="Control+K Meta+K" title={t('top.search')}>
            <Icon name="search" size={16} />
            <span className="top-search-text">{t('top.search')}</span>
            <kbd>{/Mac/.test(navigator.platform) ? '\u2318K' : 'Ctrl K'}</kbd>
          </button>
          <nav className="vault-tabs" role="tablist" aria-orientation="horizontal">
            {renderTabs(true)}
          </nav>
          <div className="top-right">
            <div className="top-brand" title={`${vault.owner}/${vault.repo} \u00b7 ${vault.dir}`}>
              <img src="logo-v2.svg" alt="" />
              <span className="top-brand-name">{vault.repo}</span>
              <span className={`status-dot${offline ? ' bad' : status?.pending ? ' warn' : ''}`} role="img"
                aria-label={offline ? t('vault.offlineTitle') : status?.pending ? t('vault.pendingTitle') : t('presence.online')}
                title={offline ? t('vault.offlineTitle') : status?.pending ? t('vault.pendingTitle') : t('presence.online')} />
            </div>
            <PresenceStrip people={everyone} presence={presence} me={user.login} name={personName} />
            <button className="icon-btn" onClick={() => setPanel({ kind: 'settings' })} title={t('action.settings')} aria-label={t('action.settings')}><Icon name="settings" /></button>
            <MyStatusButton down name={user.name || user.login} status={myStatus} onChoose={chooseStatus} onSettings={() => setPanel({ kind: 'settings' })}
              more={[
                { label: t('action.team'), run: () => setPanel({ kind: 'team' }) },
                { label: t('guide.button'), run: openGuide },
                { label: t('common.switchVault'), run: onClose },
              ]} />
            <button className="icon-btn" onClick={onSignOut} title={t('common.signOut')} aria-label={t('common.signOut')}><Icon name="signOut" /></button>
          </div>
        </header>
      )}

      <div className={`main${tab === 'overview' ? ' on-overview' : ''}${sel.length ? '' : ' no-selection'}${tab === 'files' || tab === 'structure' ? '' : ' no-toolbar'}`}>
      <header className="page-head">
        <div className="page-title">
          <span className={`status-dot${offline ? ' bad' : status?.pending ? ' warn' : ''}`} aria-hidden="true" />
          {/* The vault's name is in the sidebar already (wish 14). */}
          <h2 title={`${vault.owner}/${vault.repo} · ${vault.dir}`}>{t(`tab.${tab}`)}</h2>
        </div>
        {/* The four figures where they help: on Files (Overview has its own) (wish 14). */}
        {tab === 'files' && <div className="figures">
          <button className="figure link-figure" onClick={resetFilters} title={t('figure.showAll')}>
            <span className="fig-icon tone-blue" aria-hidden="true"><Icon name="files" size={18} /></span>
            <div className="fig-text"><b>{fileCount}</b><span>{t('figure.files')}</span></div>
          </button>
          <button className="figure link-figure" disabled={mine === 0} onClick={() => { resetFilters(); setMyOnly(true); }} title={t('figure.showMine')}>
            <span className={`fig-icon${mine > 0 ? ' tone-yellow' : ''}`} aria-hidden="true"><Icon name="lock" size={18} /></span>
            <div className="fig-text"><b className={mine > 0 ? 'accent' : ''}>{mine}</b><span>{t('figure.mine')}</span></div>
          </button>
          <button className="figure link-figure" disabled={newer === 0} onClick={() => { resetFilters(); setStatusFilter('newer'); }} title={t('figure.showNewer')}>
            <span className={`fig-icon${newer > 0 ? ' tone-orange live' : ' tone-green'}`} aria-hidden="true">
              <Icon name={newer > 0 ? 'download' : 'check'} size={18} />
            </span>
            <div className="fig-text"><b className={newer > 0 ? 'warn' : ''}>{newer}</b><span>{t('figure.newer')}</span></div>
          </button>
          {usage && (
            <button className="figure link-figure" onClick={() => setPanel({ kind: 'storage' })}>
              <StorageRing ratio={usageRatio} />
              <div className="fig-text">
                <b className={usageRatio >= 0.8 ? 'bad' : ''}>{Math.round(usageRatio * 100)}%</b>
                <span>{t(driveQuota ? 'figure.driveStorage' : 'figure.storage', { used: bytes(usedBytes), quota: bytes(quota) })}</span>
              </div>
            </button>
          )}
        </div>}
      </header>

      <div className="toolbar">
        {viewOnly ? (
          <button className="toggle on" onClick={() => setPanel({ kind: 'settings' })} title={t('viewOnly.text')}>👁 {t('viewOnly.badge')}</button>
        ) : <>
          <button className="primary" onClick={() => getLatest()} disabled={!online}>
            {t('action.getLatest')}{newer > 0 ? ` (${newer})` : ''}
          </button>
          <button onClick={() => setDialog({ kind: 'add' })}>{t('action.addFiles')}</button>
        </>}
        {/* Less used: one menu (wish 14). */}
        <MenuButton label={<>{t('action.more')} <span aria-hidden="true">▾</span></>} title={t('action.moreHint')}>
          {(close) => <>
            {!viewOnly && <button role="menuitem" disabled={!online} onClick={() => { close(); setDialog({ kind: 'newFolder' }); }}>{t('action.newFolder')}</button>}
            {!viewOnly && <button role="menuitem" disabled={!online} onClick={() => { close(); void openFolders(); }}>{t('action.folders')}</button>}
            <button role="menuitem" onClick={() => {
              close();
              setDialog({
                kind: 'export',
                paths: sel.filter((f) => f.revision).map((f) => f.path),
                bomRoot: single && structure?.nodes[single.path]?.kind === 'assembly' ? single.path : null,
              });
            }}>{t('action.export')}</button>
          </>}
        </MenuButton>
        <div className="spacer" />
        {/* My check-outs and what to do with them, together and in the "mine" colour (wish 10). */}
        {(mine > 0 || myOnly) && (
          <div className="my-work" role="group" aria-label={t('figure.mine')}>
            <button className={myOnly ? 'toggle on' : 'toggle'} aria-pressed={myOnly} onClick={() => { setMyOnly(!myOnly); setTab('files'); }}>
              <Icon name="lock" size={14} /> {t('filter.mine', { count: mine })}
            </button>
            {allToCheckin.length > 0 && !viewOnly && (
              <button className="strong" onClick={() => setDialog({ kind: 'checkin', paths: allToCheckin, extra: [] })} disabled={!online} title={t('action.checkinAllHint')}>
                <Icon name="upload" size={14} /> {t('action.checkinAll', { count: allToCheckin.length })}
              </button>
            )}
            {unchangedMine > 0 && !viewOnly && (
              <button onClick={releaseUnchanged} disabled={!online} title={t('action.releaseUnchangedHint')}>
                {t('action.releaseUnchanged', { count: unchangedMine })}
              </button>
            )}
          </div>
        )}
        {filtersOn && (
          <span className="filter-chip" role="status">
            {t('filter.shown', { shown: shown.filter((f) => !isKeep(f.path)).length, total: fileCount })}
            <button className="link" onClick={resetFilters}>{t('filter.reset')}</button>
          </span>
        )}
        <SearchField inputRef={searchRef} value={filter} onChange={setFilter} placeholder={t('vault.search')} />
        <button className="icon" onClick={() => refresh(true)} title={t('action.refresh')} aria-label={t('action.refresh')}><Icon name="refresh" /></button>
      </div>

      {isBeta() && (
        <div className="banner info beta-banner" role="note">
          <span className="beta-tag">{t('beta.tag')}</span>
          <span className="grow">{t('beta.banner')}</span>
        </div>
      )}
      {/* Banners come in and leave softly (Appear). Problems are announced at once (alert), the rest politely (status). */}
      <Appear show={Boolean(offline)}>{() => (
        <div className="banner danger" role="alert">
          <b>{t('vault.offlineTitle')}</b>
          <span className="grow">{t('vault.offlineText')} <span className="small">({tErr(offline!)})</span></span>
          <button onClick={() => refresh(true)}>{t('common.retry')}</button>
        </div>
      )}</Appear>
      <Appear show={Boolean(status?.interrupted)}>{() => (
        <div className="banner warn" role="status">
          <b>{t('vault.interruptedTitle')}</b>
          <span className="grow">{t('vault.interruptedText')}</span>
          <button onClick={repair}>{t('vault.repair')}</button>
        </div>
      )}</Appear>
      <Appear show={Boolean(status?.pending)}>{() => (
        <div className="banner warn" role="status">
          <b>{t('vault.pendingTitle')}</b>
          <span className="grow">{t('vault.pendingText', { count: status!.pending!.unlock.length })}</span>
          <button onClick={resume} disabled={!online}>{t('vault.pendingRetry')}</button>
        </div>
      )}</Appear>
      <Appear show={newFiles.length > 0 && !newHidden && !viewOnly}>{() => (
        <div className="banner warn" role="status">
          <b>{t('vault.newFilesTitle')}</b>
          <span className="grow">{t('vault.newFilesText', { count: newFiles.length })}</span>
          <button onClick={() => { setStatusFilter('new'); setTab('files'); }}>{t('checkout.oldShow')}</button>
          <button onClick={() => setDialog({ kind: 'checkin', paths: newFiles, extra: [] })} disabled={!online}>{t('action.checkin')}…</button>
          <button className="link" onClick={() => setNewHidden(true)}>{t('common.dismiss')}</button>
        </div>
      )}</Appear>
      <Appear show={Boolean(usage) && usageRatio >= 0.8 && !storageHidden}>{() => (
        <div className={usageRatio >= 0.95 ? 'banner danger' : 'banner warn'} role={usageRatio >= 0.95 ? 'alert' : 'status'}>
          <b>{t(usageRatio >= 0.95 ? 'storage.fullTitle' : 'storage.warnTitle')}</b>
          <span className="grow">{t(driveQuota ? 'storage.driveWarnText' : 'storage.warnText', { used: bytes(usedBytes), quota: bytes(quota), percent: Math.round(usageRatio * 100) })}</span>
          <button onClick={() => setPanel({ kind: 'storage' })}>{t('storage.details')}</button>
          <button className="link" onClick={() => setStorageHidden(true)}>{t('common.dismiss')}</button>
        </div>
      )}</Appear>
      <Appear show={!oldHidden && myOld.length > 0}>{() => (
        <div className="banner warn" role="status">
          <span className="grow">{t('checkout.oldText', { count: myOld.length, days: OLD_CHECKOUT_DAYS })}</span>
          <button onClick={() => { setMyOnly(true); setTab('files'); }}>{t('checkout.oldShow')}</button>
          <button className="link" onClick={() => setOldHidden(true)}>{t('common.dismiss')}</button>
        </div>
      )}</Appear>
      <Appear show={Boolean(backupDir)}>{() => (
        <div className="banner info" role="status">
          <span className="grow">{t('vault.backupText')}</span>
          <button onClick={() => mv.openBackup(backupDir!)}>{t('vault.backupShow')}</button>
          <button className="link" onClick={() => setBackupDir(null)}>{t('common.dismiss')}</button>
        </div>
      )}</Appear>

      <div className="content">
        {tab === 'structure' && (
          <div className="table-wrap">
            <StructureTab index={structure} byPath={byPath} selected={selected} filter={filter}
              onToggle={toggle} onSelectMany={(ps) => setSelected(new Set(ps))} onOpen={(p) => { const f = byPath.get(p); if (f) void open(f); }}
              onOpenMany={openMany} onContext={contextMenu} onGetLatest={online && !viewOnly ? (ps) => void getSelected(ps) : undefined}
              favorites={favorites} onBom={(root) => setDialog({ kind: 'export', paths: [], bomRoot: root })}
              onPreview={(p) => setDialog({ kind: 'preview', path: p })} status={renderStatus} storageKey={vault.dir}
              onLink={(a, p, n) => structureOp(() => mv.addLink(a, p, n))}
              onUnlink={(id) => void structureOp(() => mv.removeLink(id))}
              onIgnore={(a, name) => void structureOp(() => mv.ignoreReference(a, name))}
              onUnignore={(id) => void structureOp(() => mv.unignoreReference(id))}
              onUseSuggestion={(a, name, p, n) => void structureOp(async () => {
                const r = await mv.addLink(a, p, n);
                return r.ok ? mv.ignoreReference(a, name) : r;
              })} />
          </div>
        )}
        {tab === 'todo' && (
          <div className="table-wrap">
            <TodoTab notes={notes} offline={notesOffline} byPath={byPath} filter={filter} actions={noteActions} targets={targets}
              top={<ReviewQueue reviews={reviews} byPath={byPath} actions={reviewActions} onFile={(p) => { showFile(p); showSide(p, 'comments'); }} />} />
          </div>
        )}
        {tab === 'calendar' && (
          <div className="table-wrap">
            <CalendarTab notes={notes} offline={notesOffline || !online} actions={noteActions} targets={targets} />
          </div>
        )}
        {tab === 'comments' && (
          <div className="table-wrap">
            <CommentsTab notes={notes} offline={notesOffline} filter={filter} actions={noteActions} targets={targets} unread={unread} />
          </div>
        )}
        {tab === 'changes' && (
          <div className="table-wrap">
            <ChangesTab changes={changes} byPath={byPath} selected={[...selected]} reviews={reviews} offline={notesOffline || !online}
              filter={filter} name={personName} actions={changeActions} notes={notes} noteActions={noteActions} unread={unread} focus={changeFocus} />
          </div>
        )}
        {tab === 'check' && (
          <div className="table-wrap">
            <CheckTab issues={allIssues} dismissed={dismissed} notes={notes} noteActions={noteActions} unread={unread} offline={notesOffline || !online}
              focus={checkFocus}
              onDismiss={async (key, reason) => {
                const r = await mv.dismissIssue(key, reason);
                if (!r.ok) {
                  setDialog({ kind: 'error', error: r.error });
                  return false;
                }
                await loadNotes();
                return true;
              }}
              onUndismiss={async (id) => {
                const r = await mv.undismissIssue(id);
                if (!r.ok) setDialog({ kind: 'error', error: r.error });
                await loadNotes();
              }}
              onShow={(p, where) => {
                if (where === 'structure') {
                  setSelected(new Set([p]));
                  setTab('structure');
                } else showFile(p);
              }} />
          </div>
        )}
        {tab === 'overview' && (
          <div className="ov-scroll">
            <Overview due={<DueTodayList notes={notes} me={user.login} name={personName} targets={targets} onCalendar={() => setTab('calendar')} />} top={<RecentCards recent={recent} byPath={byPath} onShow={showFile} onOpen={(p) => void openFiles([p])} />} me={user.login} files={files} notes={notes} reviews={reviews} changes={changes} requests={requests} presence={presence}
              people={everyone} activity={activity} issues={issues.length} checkedAt={status?.checkedAt} label={(x) => targets.label(x)} name={personName}
              onGo={(g) => {
                if (g.kind === 'mine') { setStatusFilter('all'); setMyOnly(true); setTab('files'); }
                else if (g.kind === 'newer') { setMyOnly(false); setStatusFilter('newer'); setTab('files'); }
                else if (g.kind === 'tab') setTab(g.tab);
                else openTarget(g.target);
              }} />
          </div>
        )}
        {tab === 'activity' && (
          <div className="table-wrap"><ActivityTab entries={activity} seen={seen} onFile={showFile} /></div>
        )}
        {tab === 'files' && <div className="table-wrap">
          {(shown.length > 0 || statusFilter !== 'all') && (
            <StickyBar>
              {/* One filter menu instead of a row of buttons, and the active filter as a chip (wish 14). */}
              <MenuButton className="filter-btn" label={<>{t('filter.label')}: <b>{t(`filter.${statusFilter}`)}</b> <span aria-hidden="true">▾</span></>}>
                {(close) => (['all', 'favorites', 'newer', 'modified', 'new', 'others', 'unread'] as const)
                  .filter((k) => k !== 'unread' || counts.unread > 0 || statusFilter === 'unread')
                  .map((k) => (
                    <button key={k} role="menuitemradio" aria-checked={statusFilter === k} onClick={() => { close(); setStatusFilter(k); }}>
                      {k !== 'favorites' && <span className="state-dot" style={{ '--dot': FILTER_COLOUR[k] } as React.CSSProperties} aria-hidden="true" />}
                      {t(`filter.${k}`)}{k !== 'all' && counts[k] > 0 ? ` (${counts[k]})` : ''}
                      {statusFilter === k && <span className="check-mark" aria-hidden="true">✓</span>}
                    </button>
                  ))}
              </MenuButton>
              {statusFilter !== 'all' && (
                <span className="chip">
                  {t(`filter.${statusFilter}`)}
                  <button className="tag-x" aria-label={t('filter.clear')} title={t('filter.clear')} onClick={() => setStatusFilter('all')}>✕</button>
                </span>
              )}
              {groupBy === 'assembly' && (
                <span className="chip" title={t('group.assemblyHint')}>
                  {t('group.assemblyChip')}
                  <button className="tag-x" aria-label={t('group.clear')} title={t('group.clear')} onClick={() => setGroupBy('folder')}>✕</button>
                </span>
              )}
              <span className="grow" />
              <MenuButton align="right" label={<>{t('view.button')} <span aria-hidden="true">▾</span></>}>
                {(close) => <>
                  <div className="menu-head">{t('group.by')}</div>
                  {(['folder', 'assembly'] as const).map((k) => (
                    <button key={k} role="menuitemradio" aria-checked={groupBy === k} onClick={() => { close(); setGroupBy(k); }}>
                      {t(k === 'folder' ? 'group.folder' : 'group.assembly')}
                      {groupBy === k && <span className="check-mark" aria-hidden="true">✓</span>}
                    </button>
                  ))}
                  <div className="menu-sep" role="separator" />
                  <button role="menuitem" onClick={(e) => {
                    const r = (e.currentTarget.closest('.menu-wrap') as HTMLElement).getBoundingClientRect();
                    close();
                    setColumnsAt({ x: Math.min(r.right - 230, window.innerWidth - 240), y: r.bottom + 6 });
                  }}>{t('columns.button')}…</button>
                </>}
              </MenuButton>
            </StickyBar>
          )}
          {!status && !offline && <Skeleton rows={8} />}
          {status && fileCount === 0 && shown.length === 0 && (
            <EmptyState icon="files" text={t('vault.empty')}
              action={!viewOnly && <button className="primary" onClick={() => setDialog({ kind: 'add' })}>{t('action.addFiles')}</button>} />
          )}
          {status && fileCount > 0 && shown.length === 0 && statusFilter !== 'all' && (
            <EmptyState icon="files" text={t('filter.none')} action={<button onClick={() => setStatusFilter('all')}>{t('figure.showAll')}</button>} />
          )}
          {shown.length > 0 && (
            <table className="fade-in">
              <thead>
                <tr>
                  <th className="check">
                    <input
                      type="checkbox"
                      aria-label={t('vault.selectAll')}
                      checked={shownFiles.length > 0 && shownFiles.every((f) => selected.has(f.path))}
                      onChange={(e) => setSelected(e.target.checked ? new Set(shownFiles.map((f) => f.path)) : new Set())}
                    />
                  </th>
                  <SortHeader k="name" label={t('col.name')} sort={sort} setSort={setSort} onMenu={columnsMenu} />
                  {columns.shown('part') && <SortHeader k="part" label={t('col.part')} sort={sort} setSort={setSort} columns={columns} onMenu={columnsMenu} />}
                  {columns.shown('status') && <SortHeader k="status" label={t('col.status')} sort={sort} setSort={setSort} columns={columns} onMenu={columnsMenu} />}
                  {columns.shown('version') && <SortHeader k="version" label={t('col.version')} title={t('col.versionHint')} sort={sort} setSort={setSort} columns={columns} onMenu={columnsMenu} />}
                  {columns.shown('info') && <ColumnHeader k="info" columns={columns} onMenu={columnsMenu}>{t('col.info')}</ColumnHeader>}
                </tr>
              </thead>
              <tbody>
                {listing.map(({ f, header, pinned }, i) => {
                  // Floating modules (wish 18): a gap before each group, and the
                  // last row of a group rounds the module's bottom corners.
                  const groupEnd = i === listing.length - 1 || listing[i + 1].header !== null;
                  const dir = dirname(f.path);
                  const keep = isKeep(f.path);
                  // A folder that holds nothing but its placeholder is empty and can be deleted.
                  const empty = keep && !files.some((x) => x.path !== f.path && x.path.startsWith(`${dir}/`));
                  return (
                    <Fragment key={pinned ? `★${f.path}` : f.path}>
                      {header && <tr className="module-gap" aria-hidden="true"><td colSpan={columns.count} /></tr>}
                      {header && (
                        <tr className={`folder${pinned ? ' fav' : ''}${groupEnd && keep ? ' group-end' : ''}${dragging && !pinned && groupBy === 'folder' && dropDir === header.dir ? ' drop-target' : ''}`} data-dir={!pinned && groupBy === 'folder' ? header.dir : undefined}>
                          <td colSpan={columns.count}>
                            <div className="row">
                              {header.assembly && <span className="kind-tile" data-kind="asm" aria-hidden="true">ASM</span>}
                              <span>{header.label}</span>
                              {(header.count ?? 0) > 1 && <span className="group-count">{t('group.files', { count: header.count ?? 0 })}</span>}
                              {empty && <span className="muted small">({t('vault.emptyFolder')})</span>}
                              <span className="spacer" />
                              {empty && online && f.tracked && f.inWorkspace && (
                                <button className="link" onClick={() => deleteFiles([f.path], `Delete folder ${dir}`, dir)}>{t('vault.deleteFolder')}</button>
                              )}
                            </div>
                          </td>
                        </tr>
                      )}
                      {!keep && <tr
                        className={`file${selected.has(f.path) ? ' selected' : ''}${groupEnd ? ' group-end' : ''}`}
                        onClick={(e) => toggle(f.path, e.ctrlKey || e.metaKey || e.shiftKey)}
                        onDoubleClick={() => f.inWorkspace && open(f)}
                        onContextMenu={(e) => contextMenu(f.path, e)}
                        data-path={f.path}
                      >
                        <td className="check" onClick={(e) => e.stopPropagation()}>
                          <input type="checkbox" checked={selected.has(f.path)} onChange={() => toggle(f.path, true)} aria-label={f.path} />
                        </td>
                        <td className="name-col">
                          <div className="filename">
                            <button className={`star${favorites.has(f.path) ? ' on' : ''}`} aria-pressed={favorites.has(f.path)}
                              title={t(favorites.has(f.path) ? 'fav.remove' : 'fav.add')} aria-label={t(favorites.has(f.path) ? 'fav.remove' : 'fav.add')}
                              onClick={(e) => { e.stopPropagation(); toggleFavorite([f.path]); }}>{favorites.has(f.path) ? '★' : '☆'}</button>
                            {PDF.test(f.path)
                              ? <button className="thumb pdf" title={t('action.showPdf')} aria-label={t('action.showPdf')}
                                  onClick={(e) => { e.stopPropagation(); setDialog({ kind: 'pdf', path: f.path }); }}>PDF</button>
                              : <Thumb file={f} onShow={(p) => setDialog({ kind: 'preview', path: p })} />}
                            <FileName name={basename(f.path)} />
                            <UnreadDot count={unread.count(f.path)} />
                          </div>
                        </td>
                        {columns.shown('part') && <td><PartCell properties={structure?.nodes[f.path]?.properties} /></td>}
                        {columns.shown('status') && <td>{renderStatus(f)}</td>}
                        {columns.shown('version') && <td><VersionCell revision={f.revision} version={f.tracked ? f.version : undefined} /></td>}
                        {columns.shown('info') && <td>
                          {!f.tracked && <span className="tag warn">{t('tag.new')}</span>}
                          {f.tracked && f.modified && <span className="tag warn">{t('tag.modified')}</span>}
                          {f.newerOnServer && <span className="tag info">{t('tag.newer')}</span>}
                          {dupNames.has(basename(f.path).toLowerCase()) && (
                            <span className="tag warn" title={t('tag.duplicateHint', { paths: dupNames.get(basename(f.path).toLowerCase())!.join('\n') })}>{t('tag.duplicate')}</span>
                          )}
                          {f.pendingUpload && <span className="tag warn">{t('tag.pending')}</span>}
                          {!f.inWorkspace && !viewOnly && <span className="tag">{t('tag.notDownloaded')}</span>}
                          {(() => {
                            const n = sizeNote(f);
                            return n && <span className={n.level === 'large' ? 'tag' : 'tag bad'} title={n.text}>{t('tag.size', { size: bytes(f.size!) })}</span>;
                          })()}
                          {f.revision && (f.changedSinceRevision
                            ? <span className="tag warn">{t('tag.changedSinceRev', { revision: f.revision })}</span>
                            : <span className="tag ok">{t('tag.released')}</span>)}
                          {f.tracked && f.lockable && <ReviewTag info={reviewOf(f)} />}
                          {(ecosOf.get(f.path) ?? []).map((c) => (
                            <button key={c.id} className="tag info link-tag" title={c.title} onClick={(e) => { e.stopPropagation(); setTab('changes'); }}>{ecoName(c)}</button>
                          ))}
                          {(() => {
                            const c = notesByPath.get(f.path);
                            if (!c) return null;
                            return (
                              <button className={c.todos > 0 ? 'tag info link-tag' : 'tag link-tag'} onClick={(e) => { e.stopPropagation(); setSelected(new Set([f.path])); showSide(f.path, 'comments'); }}>
                                {c.todos > 0 ? t('tag.todos', { count: c.todos }) : t('tag.comments', { count: c.comments })}
                              </button>
                            );
                          })()}
                          {structure?.staleDrawings[f.path] && <span className="tag warn" title={structure.staleDrawings[f.path].join('\n')}>{t('structure.drawingStale')}</span>}
                          {(structure?.usedIn[f.path]?.length ?? 0) > 1 && (
                            <button className="tag link-tag" onClick={(e) => { e.stopPropagation(); setSelected(new Set([f.path])); setTab('structure'); }}>
                              {t('tag.usedIn', { count: structure!.usedIn[f.path].length })}
                            </button>
                          )}
                        </td>}
                      </tr>}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>}
        {historyFor && (
          <HistoryPanel path={historyFor} mode={sideMode} onClose={() => setHistoryFor(null)} lang={lang}
            tracked={Boolean(byPath.get(historyFor)?.tracked)}
            notes={<>
              <NoteList path={historyFor} notes={notes} offline={notesOffline} actions={noteActions} />
              {byPath.get(historyFor) && (
                <ReviewBox file={byPath.get(historyFor)!} reviews={reviews} requireReview={Boolean(boardSettings?.requireReview)} actions={reviewActions} />
              )}
              <PropertiesBox properties={structure?.nodes[historyFor]?.properties} />
            </>}
            mine={byPath.get(historyFor)?.lockState === 'locked-by-me'}
            onRestored={(dir) => { setBackupDir(dir); setToast(t('toast.snapshotRestored')); void refresh(false); }}
            onError={(error) => setDialog({ kind: 'error', error })} />
        )}
      </div>

      <div className={sel.length ? 'actionbar' : 'actionbar idle'} ref={actionBarRef} aria-hidden={sel.length === 0}>
        <span className="muted">{sel.length ? t('vault.selected', { count: sel.length }) : t('vault.selectHint')}</span>
        {sel.length > 0 && (
          <button className="icon-btn clear-sel" onClick={() => setSelected(new Set())} title={t('vault.clearSelection')} aria-label={t('vault.clearSelection')}>✕</button>
        )}
        <div className="spacer" />
        {!viewOnly && <>
          <button className="primary" disabled={!canCheckout} onClick={() => startCheckout(sel)}>{t('action.checkout')}</button>
          <button className="primary" disabled={!canCheckin} onClick={openCheckin}>{t('action.checkin')}</button>
          <button disabled={!canUndo} onClick={() => undo(sel.map((f) => f.path), false)}>{t('action.undo')}</button>
          <button disabled={!canSnapshot} onClick={() => setPanel({ kind: 'snapshot', paths: sel.map((f) => f.path) })}>{t('action.snapshot')}</button>
          <button disabled={!canOpen} onClick={() => single && open(single)}>{openLabel()}</button>
          <span className="bar-sep" aria-hidden />
        </>}
        <button disabled={!single} className={historyFor && sideMode === 'comments' ? 'toggle on' : ''} onClick={() => single && showSide(single.path, 'comments')}>{t('action.comments')}</button>
        <button disabled={!canHistory} className={historyFor && sideMode === 'history' ? 'toggle on' : ''} onClick={() => single && showSide(single.path, 'history')}>{t('action.history')}</button>
        {!viewOnly && <div className="menu-wrap">
          <button aria-haspopup="menu" aria-expanded={moreOpen} disabled={!canRelease && !canMove && !canCopy && !canDelete && !canForce}
            onClick={(e) => { e.stopPropagation(); setMoreOpen(!moreOpen); }}>{t('action.more')} ▴</button>
          {moreOpen && (
            <div className="menu" role="menu">
              <button role="menuitem" disabled={!canRelease} onClick={() => { setMoreOpen(false); openRelease(); }}>{t('action.release')}</button>
              <div className="menu-sep" role="separator" />
              <button role="menuitem" disabled={!canMove} onClick={() => { setMoreOpen(false); openMove(); }}>{t('action.move')}</button>
              <button role="menuitem" disabled={!canCopy} onClick={() => { setMoreOpen(false); setDialog({ kind: 'copy', paths: sel.map((f) => f.path) }); }}>{t('action.copy')}</button>
              <button role="menuitem" disabled={!canDelete} onClick={() => { setMoreOpen(false); setDialog({ kind: 'delete', paths: sel.map((f) => f.path) }); }}>{t('action.delete')}</button>
              {isAdmin && <div className="menu-sep" role="separator" />}
              {isAdmin && <button role="menuitem" className="danger" disabled={!canForce} onClick={() => { setMoreOpen(false); if (single) setDialog({ kind: 'forceUnlock', file: single }); }}>{t('action.forceUnlock')}</button>}
            </div>
          )}
        </div>}
      </div>
      <div className="statusbar">
        {status && <span>{t('vault.lastChecked', { time: new Date(status.checkedAt).toLocaleTimeString(lang === 'sv' ? 'sv-SE' : 'en-GB') })}</span>}
        <span className="spacer" />
        {update.available
          ? <button className="link update-dot" onClick={update.openUpdate}>
              <span className="dot" aria-hidden="true" />{t('update.dot', { version: update.available })}
            </button>
          : <>
              <span>{t('update.appVersion', { version: update.version })}</span>
              <button className="link" onClick={update.checkNow}>{t('update.check')}</button>
            </>}
      </div>
      </div>

      {paletteOpen && (
        <CommandPalette commands={paletteCommands()} recent={recent.map((r) => r.path)} files={files.filter((f) => !isKeep(f.path)).map((f) => f.path)}
          onFile={(p) => showFile(p)} onClose={() => setPaletteOpen(false)} />
      )}
      {ctxMenu && sel.length > 0 && (
        <ContextMenu x={ctxMenu.x} y={ctxMenu.y} title={single ? basename(single.path) : t('vault.selected', { count: sel.length })}
          items={fileActions.filter((a) => !viewOnly || a.enabled)} onPick={(a) => { setCtxMenu(null); a.run(); }} />
      )}
      {askSharing && sharing && (
        <SharingDialog initial={sharing} onClose={sharing.notifications !== undefined && sharing.presence !== undefined ? () => setAskSharing(false) : undefined}
          onSave={async (c) => {
            setAskSharing(false);
            await changeSharing(c);
          }} />
      )}
      {beforeOpen && (
        <BeforeOpenDialog info={beforeOpen} viewOnly={viewOnly} online={online} name={name} onCancel={() => setBeforeOpen(null)}
          onOpen={(u, l) => void confirmOpen(u, l)} />
      )}
      {dialog && (
        <Dialogs dialog={dialog} close={() => setDialog(null)} name={name} files={files} reviewBlock={reviewBlock}
          canConvert={platform === 'win32' && solidWorks}
          structure={structure} canWriteProperties={platform === 'win32' && writeProps} onPropertiesSaved={() => void refresh(true)}
          onCheckin={checkin} onUndo={undo} onForce={forceUnlock} onUndoRelease={undoRelease} onRelease={release} onAdd={addFiles} onFolders={saveFolders}
          onNewFolder={createFolder} onMove={moveFiles} onCopy={copyFiles} onDelete={deleteFiles}
          onCheckout={(paths) => { setDialog(null); void checkout(paths); }} onExportRevisions={exportRevisions} onExportList={exportList}
          onExportBom={exportBom} usage={usage} quota={quota} />
      )}
      {panel?.kind === 'storage' && (
        <StorageDialog usage={usage} drive={driveQuota} quotaGb={quotaGb} setQuotaGb={setQuotaGb} onClose={() => setPanel(null)} onChanged={loadUsage}
          onError={(error) => setDialog({ kind: 'error', error })} onToast={setToast} />
      )}
      {panel?.kind === 'settings' && (
        <SettingsDialog board={boardSettings} offline={notesOffline || !online} isWindows={platform === 'win32'} onClose={() => setPanel(null)}
          viewOnly={viewOnly}
          sharing={sharing}
          onSharing={changeSharing}
          vaultKey={vault.dir}
          storageKnown={{ google, storage: boardStorage, isAdmin }}
          onToast={setToast}
          onViewOnly={async (on) => {
            let ok = false;
            await run(t(on ? 'busy.viewOnlyOn' : 'busy.viewOnlyOff'), () => mv.setViewOnly(on), () => {
              ok = true;
              setToast(t(on ? 'toast.viewOnlyOn' : 'toast.viewOnlyOff'));
            });
            return ok;
          }}
          onBoard={async (patch) => {
            const r = await mv.setBoardSettings(patch);
            if (!r.ok) {
              setDialog({ kind: 'error', error: r.error });
              return false;
            }
            await loadNotes();
            return true;
          }} />
      )}
      {panel?.kind === 'team' && (
        <TeamDialog owner={vault.owner} repo={vault.repo} me={user.login} onClose={() => setPanel(null)} onToast={setToast} />
      )}
      {panel?.kind === 'snapshot' && (
        <SnapshotDialog paths={panel.paths} onClose={() => setPanel(null)}
          onSaved={() => { setPanel(null); setToast(t('toast.snapshotSaved')); loadUsage(); }}
          onError={(error) => { setPanel(null); setDialog({ kind: 'error', error }); }} />
      )}
      {busy && <Busy text={busy} />}
      <Appear show={Boolean(toast)}>{() => <Toast text={toast!} onDone={() => setToast(null)} />}</Appear>
      {columnsAt && <ColumnsMenu columns={columns} at={columnsAt} onClose={() => setColumnsAt(null)} />}
    </div>
  );
}

/** A file name with its extension muted, so the name itself reads first. */
function FileName({ name }: { name: string }) {
  const i = name.lastIndexOf('.');
  if (i <= 0) return <span className="fname" title={name}>{name}</span>;
  return <span className="fname" title={name}>{name.slice(0, i)}<span className="ext">{name.slice(i)}</span></span>;
}

/**
 * The version as a letter badge for a released revision and "v3" for work versions, instead of
 * the title-block form "A.3" / "–.1" (still shown as the hover text).
 */
function VersionCell({ revision, version }: { revision?: string; version?: number }) {
  const { t } = useI18n();
  if (version === undefined && !revision) return <span className="muted">–</span>;
  const title = `${t('col.versionHint')} (${versionLabel(revision, version)})`;
  return (
    <span className="version-cell" title={title}>
      {revision && <span className="rev-badge">{revision}</span>}
      {version !== undefined && (version > 0 || !revision) && <span className="work-version">v{version}</span>}
    </span>
  );
}

function StatePill({ file, online, name, ownerOnline }: { file: FileEntry; online: boolean; name(login: string): string; ownerOnline?: boolean }) {
  const { t } = useI18n();
  // Which pill this is. When it changes (e.g. right after a check out) the new pill blinks once,
  // so the action is seen to have worked; rows that did not change never move.
  const kind = !file.tracked && file.lockState !== 'locked-by-other' ? 'local'
    : !file.lockable ? 'none'
    : !online ? 'unknown'
    : file.lockState === 'locked-by-me' ? 'mine'
    : file.lockState === 'locked-by-other' ? 'other'
    : 'available';
  const was = useRef(kind);
  // Only while the window has focus (a hidden window pauses the blink half-way), and not when
  // going offline or back, which changes every row at once.
  const changed = was.current !== kind && kind !== 'unknown' && was.current !== 'unknown' && document.hasFocus();
  was.current = kind;
  const cls = (k: string) => `pill ${k}${changed ? ' changed' : ''}`;
  const dot = <span className="pill-dot" aria-hidden="true" />;
  const lock = <Icon name="lock" size={12} />;
  // Never checked in: only this computer has it, so nobody can check it out or lock it yet.
  if (kind === 'local') return <span key={kind} className={cls('local')}>{dot}{t('state.onlyHere')}</span>;
  if (kind === 'none') return <span className="muted small">{t('state.notLockable')}</span>;
  if (kind === 'unknown') return <span key={kind} className={cls('unknown')}>{t('state.unknown')}</span>;
  if (kind === 'mine') return <span key={kind} className={cls('mine')}>{lock}{t('state.lockedByMe')}</span>;
  if (kind === 'other') {
    return (
      <span key={kind} className={cls('other')}>{lock}{t('state.lockedByOther', { owner: name(file.lock!.owner) })}
        {ownerOnline !== undefined && <span className={`presence-dot${ownerOnline ? ' on' : ''}`} title={t(ownerOnline ? 'presence.online' : 'presence.away')} />}
      </span>
    );
  }
  // Available is the normal state: said quietly, so the rows that need attention stand out.
  return <span key={kind} className={cls('available quiet')}>{dot}{t('state.available')}</span>;
}

function HistoryPanel({ path, mode, onClose, lang, mine, onRestored, onError, notes, tracked }: {
  path: string;
  mode: 'comments' | 'history';
  notes: ReactNode;
  tracked: boolean;
  onClose(): void;
  lang: string;
  mine: boolean;
  onRestored(backupDir: string): void;
  onError(e: ErrorInfo): void;
}) {
  const { t, tErr } = useI18n();
  const [entries, setEntries] = useState<HistoryEntry[] | null>(null);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const [picked, setPicked] = useState<string[]>([]);
  const [comparing, setComparing] = useState(false);

  useEffect(() => {
    setEntries(null);
    setError(null);
    setPicked([]);
    if (!tracked || mode !== 'history') return setEntries([]);
    mv.history(path).then((r) => (r.ok ? setEntries(r.value) : setError(r.error)));
  }, [path, tracked, mode]);

  async function save(e: HistoryEntry, index: number) {
    const label = e.revisions.length ? `rev${e.revisions[e.revisions.length - 1]}` : `v${e.label.replace('–', '0')}`;
    void index;
    const r = await mv.saveVersion(path, e.commit, label);
    if (!r.ok) setError(r.error);
    else if (r.value) setSaved(r.value);
  }

  return (
    <aside className="side" aria-label={t(mode === 'history' ? 'history.title' : 'notes.title')}>
      <header>
        <div className="grow">
          <h3>{basename(path)}</h3>
          <div className="muted small">{t(mode === 'history' ? 'history.title' : 'notes.title')}</div>
        </div>
        <button onClick={onClose} aria-label={t('common.close')}>✕</button>
      </header>
      <div className="body">
        {error && <div className="warnbox" role="alert" style={{ margin: 10 }}>{tErr(error)}</div>}
        {saved && <div className="banner info" style={{ margin: 10 }}>{t('history.saved', { file: saved })}</div>}
        {mode === 'comments' && notes}
        {mode === 'history' && <SnapshotList path={path} mine={mine} onRestored={onRestored} onError={onError} lang={lang} />}
        {mode === 'history' && !tracked && <div className="muted small notes-pad">{t('history.notTracked')}</div>}
        {mode === 'history' && tracked && (
          <div className="hist-head row">
            <span className="grow">{t('history.title')}</span>
            {entries && entries.length > 1 && (
              <button className="small" disabled={picked.length !== 2} title={t('compare.hint')} onClick={() => setComparing(true)}>
                {t('compare.button', { count: picked.length })}
              </button>
            )}
          </div>
        )}
        {mode === 'history' && !entries && !error && <Skeleton kind="list" rows={4} />}
        {mode === 'history' && entries?.map((e, i) => (
          <div className="hist" key={e.commit}>
            <div className="row">
              {entries.length > 1 && (
                <input type="checkbox" aria-label={t('compare.pick')} title={t('compare.pick')} checked={picked.includes(e.commit)}
                  onChange={(ev) => setPicked((p) => (ev.target.checked ? [...p, e.commit].slice(-2) : p.filter((x) => x !== e.commit)))} />
              )}
              <b>{t('history.version', { n: e.label })}</b>
              {e.moved && <span className="tag">{t('history.moved')}</span>}
              {i === 0 && <span className="tag info">{t('history.latest')}</span>}
              {e.revisions.map((r) => (
                <span key={r} className="tag warn">{t('history.revision', { revision: r })}</span>
              ))}
              <div className="spacer" />
              <button onClick={() => save(e, i)}>{t('history.saveCopy')}</button>
            </div>
            <div className="msg">{e.message}</div>
            <div className="muted small">
              {e.author} · {new Date(e.date).toLocaleString(lang === 'sv' ? 'sv-SE' : 'en-GB')}
            </div>
          </div>
        ))}
      </div>
      {comparing && entries && picked.length === 2 && (
        <CompareDialog path={path} a={entries.find((x) => x.commit === picked[0])!} b={entries.find((x) => x.commit === picked[1])!} onClose={() => setComparing(false)} />
      )}
    </aside>
  );
}

/**
 * Parts that the assemblies and drawings being checked in use but that are not in the vault
 * (wish 3): the team would not find them. Those on this computer can be brought in next to the
 * file that uses them, and are then checked in with it.
 */
function OutsideRefs({ paths, onBrought }: { paths: string[]; onBrought(added: string[]): void }) {
  const { t, tErr } = useI18n();
  const [refs, setRefs] = useState<OutsideReference[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const key = paths.filter((p) => SOLIDWORKS.test(p)).join('\n');
  useEffect(() => {
    let live = true;
    if (!key) return setRefs([]);
    void mv.outsideReferences(key.split('\n')).then((r) => live && r.ok && setRefs(r.value));
    return () => {
      live = false;
    };
  }, [key]);
  if (refs.length === 0) return null;
  const here = refs.filter((r) => r.here);
  async function bringIn() {
    setBusy(true);
    setError(null);
    const added: string[] = [];
    // Next to the file that uses them.
    for (const dir of new Set(here.map((r) => dirname(r.from)))) {
      const r = await mv.addFiles(here.filter((x) => dirname(x.from) === dir).map((x) => x.storedPath), dir);
      if (!r.ok) {
        setError(r.error);
        break;
      }
      added.push(...r.value);
    }
    setBusy(false);
    if (added.length) {
      onBrought(added);
      setRefs((list) => list.filter((x) => !x.here || !added.some((a) => basename(a).toLowerCase() === x.name.toLowerCase())));
    }
  }
  return (
    <div className="warnbox small stack" style={{ gap: 6 }} role="status">
      <b>{t('outside.title', { count: refs.length })}</b>
      <span>{t('outside.text')}</span>
      <ul className="outside-list">
        {refs.map((r) => (
          <li key={r.name}>
            <code>{r.name}</code> <span className="muted">{t('outside.usedBy', { file: basename(r.from) })}</span>
            <div className="muted small path-line" title={r.storedPath}>{r.here ? r.storedPath : t('outside.notHere', { path: r.storedPath })}</div>
          </li>
        ))}
      </ul>
      {here.length > 0 && (
        <div className="row">
          <button onClick={bringIn} disabled={busy}>{busy ? <span className="spinner" /> : t('outside.bringIn', { count: here.length })}</button>
          <span className="muted small grow">{t('outside.bringInHint')}</span>
        </div>
      )}
      {error && <div role="alert">{tErr(error)}</div>}
    </div>
  );
}

function Dialogs(props: {
  dialog: Dialog;
  close(): void;
  name(login: string): string;
  files: FileEntry[];
  onCheckin(paths: string[], message: string): void;
  onUndo(paths: string[], discard: boolean): void;
  onForce(f: FileEntry): void;
  onUndoRelease(f: FileEntry): void;
  onRelease(paths: string[], message: string, change?: Change): void;
  onAdd(dest: string, paths?: string[], confirmed?: boolean): void;
  onFolders(list: string[] | null): void;
  onNewFolder(folder: string): void;
  onMove(paths: string[], dest: string): void;
  onCopy(paths: string[], dest: string): void;
  onDelete(paths: string[], message: string): void;
  onCheckout(paths: string[]): void;
  onExportRevisions(paths: string[], convert: boolean): void;
  reviewBlock(p: string): string | null;
  canConvert: boolean;
  onExportList(): void;
  onExportBom(root: string, summed: boolean): void;
  usage: StorageUsage | null;
  quota: number;
  structure: StructureIndex | null;
  canWriteProperties: boolean;
  onPropertiesSaved(): void;
}) {
  const { t, tErr } = useI18n();
  const bytes = useBytes();
  const sizeNote = useSizeNote();
  const { dialog: d, close } = props;
  const [text, setText] = useState(d.kind === 'release' && d.change ? `${ecoName(d.change)}: ${d.change.title}` : '');
  const [confirmed, setConfirmed] = useState(false);
  const [convert, setConvert] = useState(false);
  const [dest, setDest] = useState('');
  const [newFolder, setNewFolder] = useState('');
  const [folderSel, setFolderSel] = useState<Set<string>>(d.kind === 'folders' ? new Set(d.selected ?? topLevel(d.all)) : new Set());
  const [allFolders, setAllFolders] = useState(d.kind === 'folders' ? d.selected === null : true);
  // Parts brought into the vault from the check-in dialog (wish 3): checked in with the rest.
  const [brought, setBrought] = useState<string[]>([]);
  const cancel = <button onClick={close}>{t('common.cancel')}</button>;
  const fileList = (paths: string[]) => (
    <ul>{paths.map((p) => <li key={p}><code>{p}</code></li>)}</ul>
  );
  const fileOf = (p: string) => props.files.find((x) => x.path === p);
  /** Why a file cannot be added to a check-out or a release (null = it can). */
  const reason = (p: string, mode: 'checkout' | 'release' | 'checkin'): string | null => {
    const f = fileOf(p);
    if (!f) return t('reason.notDownloaded');
    if (mode === 'checkout') {
      if (!f.tracked) return t('reason.notCheckedIn');
      if (!f.inWorkspace) return t('reason.notDownloaded');
      if (f.lockState === 'locked-by-me') return t('reason.mine');
      if (f.lockState === 'locked-by-other') return t('reason.lockedBy', { owner: props.name(f.lock!.owner) });
    }
    if (mode === 'checkin' && f.lockState === 'locked-by-other') return t('reason.lockedBy', { owner: props.name(f.lock!.owner) });
    if (mode === 'release') {
      if (f.modified) return t('reason.modified');
      if (f.pendingUpload) return t('reason.pending');
      if (f.newerOnServer) return t('reason.newer');
      const r = props.reviewBlock(p);
      if (r) return r;
    }
    return null;
  };
  const extraMode = d.kind === 'asmCheckout' ? 'checkout' : d.kind === 'release' ? 'release' : 'checkin';
  const extraList = d.kind === 'asmCheckout' ? d.candidates : d.kind === 'release' || d.kind === 'checkin' ? d.extra : [];
  // Parts for an assembly check-out start unticked (never locked automatically); the rest start ticked.
  const [picked, setPicked] = useState<Set<string>>(() =>
    new Set(d.kind === 'asmCheckout' ? [] : extraList.filter((p) => !reason(p, extraMode))),
  );
  const pickable = extraList.filter((p) => !reason(p, extraMode));
  const picker = (title: string) => extraList.length > 0 && (
    <div className="stack picker" style={{ gap: 6 }}>
      <div className="row">
        <b className="grow">{title}</b>
        {pickable.length > 1 && <>
          <button className="link small" onClick={() => setPicked(new Set(pickable))}>{t('dlg.selectAll')}</button>
          <button className="link small" onClick={() => setPicked(new Set())}>{t('dlg.selectNone')}</button>
        </>}
      </div>
      <ul className="pick-list">
        {extraList.map((p) => {
          const why = reason(p, extraMode);
          const f = fileOf(p);
          return (
            <li key={p} className={why ? 'muted' : ''}>
              <label className="row">
                <input type="checkbox" disabled={Boolean(why)} checked={!why && picked.has(p)} onChange={(e) => {
                  const n = new Set(picked);
                  if (e.target.checked) n.add(p);
                  else n.delete(p);
                  setPicked(n);
                }} />
                <code>{p}</code>
                {why ? <span className="small">({why})</span>
                  : f?.revision && d.kind === 'release' ? <span className="small muted">({t('dlg.currentRevision', { revision: f.revision })})</span>
                  : d.kind === 'checkin' && f?.tracked && !f.modified ? <span className="small muted">({t('dlg.unchangedReleased')})</span>
                  : null}
              </label>
            </li>
          );
        })}
      </ul>
    </div>
  );
  const withPicked = (paths: string[]) => [...paths, ...extraList.filter((p) => picked.has(p) && !reason(p, extraMode))];

  switch (d.kind) {
    case 'checkin': {
      const all = [...withPicked(d.paths), ...brought.filter((p) => !d.paths.includes(p))];
      const changed = (p: string) => { const f = fileOf(p); return Boolean(f && (f.modified || !f.tracked)); };
      const upload = all.filter(changed).reduce((sum, p) => sum + (fileOf(p)?.size ?? 0), 0);
      const nothing = all.every((p) => !changed(p));
      const after = props.usage ? props.usage.lfsBytes + upload : 0;
      const notes = all.map((p) => fileOf(p)).filter((f): f is FileEntry => Boolean(f && changed(f.path))).map((f) => sizeNote(f)).filter(Boolean);
      return (
        <Modal title={t('dlg.checkinTitle', { count: d.paths.length })} onClose={close}
          footer={<>{cancel}{nothing
            ? <button className="primary" onClick={() => props.onUndo(all, false)}>{t('checkin.handBack')}</button>
            : <button className="primary" disabled={!text.trim()} onClick={() => props.onCheckin(all, text)}>{t('action.checkin')}</button>}</>}>
          <ul>
            {d.paths.map((p) => (
              <li key={p}><code>{p}</code>{' '}
                <span className="muted small">({changed(p) ? t('checkin.upload', { size: bytes(fileOf(p)?.size ?? 0) }) : t('checkin.unchanged')})</span>
              </li>
            ))}
          </ul>
          {brought.length > 0 && <>
            <b>{t('outside.brought')}</b>
            {fileList(brought)}
          </>}
          {picker(t('dlg.checkinAlso'))}
          <OutsideRefs paths={all} onBrought={(added) => setBrought((b) => [...b, ...added])} />
          {nothing && <p>{t('checkin.allUnchanged')}</p>}
          {!nothing && <p className="small">{t('checkin.total', { size: bytes(upload) })}</p>}
          {notes.map((n, i) => <p key={i} className={n!.level === 'large' ? 'muted small' : 'warnbox small'}>{n!.text}</p>)}
          {!nothing && props.usage && after / props.quota >= 0.8 && (
            <p className="notebox small">{t('checkin.quota', { used: bytes(after), quota: bytes(props.quota) })}</p>
          )}
          {!nothing && <>
            <label className="stack" style={{ gap: 6 }}>
              <b>{t('dlg.comment')}</b>
              <textarea autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={t('dlg.commentPlaceholder')} />
            </label>
            <p className="muted small">{t('dlg.checkinHint')}</p>
          </>}
        </Modal>
      );
    }
    case 'overwrite':
      return (
        <Modal title={t('dlg.overwriteTitle')} onClose={close}
          footer={<>{cancel}<button className="danger solid" onClick={() => { close(); d.retry(d.files); }}>{t('dlg.overwriteButton')}</button></>}>
          <p>{t('dlg.overwriteText')}</p>
          {fileList(d.files)}
          <p className="muted small">{t('dlg.backupNote')}</p>
        </Modal>
      );
    case 'inUse':
      return (
        <Modal title={t('dlg.inUseTitle')} onClose={close} footer={<button className="primary" onClick={close}>{t('common.ok')}</button>}>
          <p>{t('dlg.inUseText')}</p>
          {fileList(d.files)}
        </Modal>
      );
    case 'changedAgain':
      return (
        <Modal title={t('dlg.changedAgainTitle')} onClose={close} footer={<button className="primary" onClick={close}>{t('common.ok')}</button>}>
          <p>{t('dlg.changedAgainText')}</p>
          {fileList(d.files)}
          <p className="muted small">{t('dlg.changedAgainHint')}</p>
        </Modal>
      );
    case 'undoModified':
      return (
        <Modal title={t('dlg.undoTitle')} onClose={close}
          footer={<>{cancel}<button className="danger solid" onClick={() => props.onUndo(d.paths, true)}>{t('dlg.undoButton')}</button></>}>
          <p>{t('dlg.undoText')}</p>
          {fileList(d.modified)}
          <p className="muted small">{t('dlg.backupNote')}</p>
        </Modal>
      );
    case 'forceUnlock': {
      const owner = props.name(d.file.lock!.owner);
      return (
        <Modal title={t('dlg.forceTitle')} onClose={close}
          footer={<>{cancel}<button className="danger solid" disabled={!confirmed} onClick={() => props.onForce(d.file)}>{t('action.forceUnlock')}</button></>}>
          <div className="warnbox stack" style={{ gap: 6 }}>
            <b>{t('dlg.forceWarningTitle', { owner, file: basename(d.file.path) })}</b>
            <span>{t('dlg.forceWarningText', { owner })}</span>
          </div>
          <p className="muted small">{t('dlg.forceAdvice', { owner })}</p>
          <p className="muted small">{t('dlg.forceRequestNote')}</p>
          <label className="row">
            <input type="checkbox" checked={confirmed} onChange={(e) => setConfirmed(e.target.checked)} />
            {t('dlg.forceConfirm')}
          </label>
        </Modal>
      );
    }
    case 'undoRelease':
      return (
        <Modal title={t('dlg.undoReleaseTitle', { revision: d.file.revision ?? '' })} onClose={close}
          footer={<>{cancel}<button className="danger solid" onClick={() => props.onUndoRelease(d.file)}>{t('action.undoReleaseOf', { revision: d.file.revision ?? '' })}</button></>}>
          <p>{t('dlg.undoReleaseText', { file: basename(d.file.path), revision: d.file.revision ?? '' })}</p>
          <p className="muted small">{t('dlg.undoReleaseNote')}</p>
        </Modal>
      );
    case 'release': {
      const blocked = d.paths.filter((p) => !d.skip.includes(p) && props.reviewBlock(p));
      const go = withPicked(d.paths.filter((p) => !d.skip.includes(p) && !blocked.includes(p)));
      return (
        <Modal title={d.change ? `${t('dlg.releaseTitle')} · ${ecoName(d.change)}` : t('dlg.releaseTitle')} onClose={close}
          footer={<>{cancel}<button className="primary" disabled={!text.trim() || !go.length} onClick={() => props.onRelease(go, text, d.change)}>{t('action.release')}</button></>}>
          <p>{t('dlg.releaseText')}</p>
          <ul>
            {d.paths.map((p) => {
              const f = props.files.find((x) => x.path === p);
              const why = props.reviewBlock(p);
              return (
                <li key={p} className={d.skip.includes(p) || why ? 'muted' : undefined}>
                  <code>{p}</code>{' '}
                  {d.skip.includes(p)
                    ? <span className="muted">({t('dlg.releaseSkip', { revision: f?.revision ?? '' })})</span>
                    : why ? <span className="small">({why})</span>
                      : f?.revision ? <span className="muted">({t('dlg.currentRevision', { revision: f.revision })})</span> : null}
                </li>
              );
            })}
          </ul>
          {blocked.length > 0 && <p className="notebox small">{t('dlg.releaseNeedsReview')}</p>}
          {picker(t('dlg.releaseAlso'))}
          <label className="stack" style={{ gap: 6 }}>
            <b>{t('dlg.comment')}</b>
            <textarea autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={t('dlg.releasePlaceholder')} />
          </label>
        </Modal>
      );
    }
    case 'releasedCheckout':
      return (
        <Modal title={t('dlg.releasedCheckoutTitle')} onClose={close}
          footer={<>{cancel}<button className="primary" autoFocus onClick={() => props.onCheckout(d.paths)}>{t('dlg.checkoutAnyway')}</button></>}>
          <p>{t('dlg.releasedCheckoutText')}</p>
          <ul>
            {d.released.map((p) => {
              const f = props.files.find((x) => x.path === p);
              return <li key={p}><code>{p}</code> <span className="muted">({t('dlg.currentRevision', { revision: f?.revision ?? '' })})</span></li>;
            })}
          </ul>
        </Modal>
      );
    case 'asmCheckout': {
      const asm = d.paths.filter((p) => /\.sldasm$/i.test(p)).map(basename).join(', ');
      return (
        <Modal title={t('dlg.asmCheckoutTitle', { file: asm || basename(d.paths[0]) })} onClose={close}
          footer={<>{cancel}<button className="primary" autoFocus onClick={() => props.onCheckout(withPicked(d.paths))}>{t('action.checkout')}</button></>}>
          <p>{t('dlg.asmCheckoutText')}</p>
          {picker(t('dlg.alsoCheckout'))}
          {d.released.length > 0 && <p className="notebox small">{t('dlg.releasedCheckoutText')}</p>}
        </Modal>
      );
    }
    case 'properties':
      return (
        <PropertiesDialog path={d.path} properties={props.structure?.nodes[d.path]?.properties as Record<string, unknown> | undefined}
          mine={props.files.find((f) => f.path === d.path)?.lockState === 'locked-by-me'}
          canWrite={props.canWriteProperties} onClose={close} onSaved={props.onPropertiesSaved} />
      );
    case 'pdf':
      return (
        <Modal title={basename(d.path)} onClose={close} wide footer={<button onClick={close}>{t('common.close')}</button>}>
          <PdfPreview path={d.path} />
        </Modal>
      );
    case 'preview':
      return (
        <Modal title={basename(d.path)} onClose={close} wide footer={<button onClick={close}>{t('common.close')}</button>}>
          <BigPreview path={d.path} />
        </Modal>
      );
    case 'export':
      return (
        <Modal title={t('dlg.exportTitle')} onClose={close} footer={cancel}>
          {d.bomRoot && <>
            <div className="stack" style={{ gap: 6 }}>
              <b>{t('dlg.exportBom', { file: basename(d.bomRoot) })}</b>
              <p className="muted small">{t('dlg.exportBomHint')}</p>
              <div className="row">
                <button className="primary" onClick={() => props.onExportBom(d.bomRoot!, false)}>{t('dlg.bomIndented')}</button>
                <button onClick={() => props.onExportBom(d.bomRoot!, true)}>{t('dlg.bomSummed')}</button>
              </div>
            </div>
            <hr />
          </>}
          <div className="stack" style={{ gap: 6 }}>
            <b>{t('dlg.exportRevisions')}</b>
            <p className="muted small">{t('dlg.exportRevisionsHint')}</p>
            {d.paths.length ? fileList(d.paths) : <p className="small">{t('dlg.exportRevisionsNone')}</p>}
            {props.canConvert && (
              <label className="row small">
                <input type="checkbox" checked={convert} onChange={(e) => setConvert(e.target.checked)} /> {t('dlg.exportConvert')}
              </label>
            )}
            <div><button className="primary" disabled={!d.paths.length} onClick={() => props.onExportRevisions(d.paths, convert)}>{t('dlg.exportChoose')}</button></div>
          </div>
          <hr />
          <div className="stack" style={{ gap: 6 }}>
            <b>{t('dlg.exportList')}</b>
            <p className="muted small">{t('dlg.exportListHint')}</p>
            <div><button onClick={props.onExportList}>{t('dlg.exportSave')}</button></div>
          </div>
        </Modal>
      );
    case 'newFolder': {
      const name = newFolder.trim();
      const target = (dest ? `${dest}/` : '') + name;
      const taken = allDirs(props.files).some((f) => f.toLowerCase() === target.toLowerCase());
      return (
        <Modal title={t('dlg.newFolderTitle')} onClose={close}
          footer={<>{cancel}<button className="primary" disabled={!name || taken} onClick={() => props.onNewFolder(target)}>{t('dlg.create')}</button></>}>
          <label className="stack" style={{ gap: 6 }}>
            <b>{t('dlg.newFolderParent')}</b>
            <select value={dest} onChange={(e) => setDest(e.target.value)}>
              <option value="">{t('vault.rootFolder')}</option>
              {allDirs(props.files).map((f) => <option key={f} value={f}>{f}</option>)}
            </select>
          </label>
          <label className="stack" style={{ gap: 6, marginTop: 10 }}>
            <b>{t('dlg.newFolderName')}</b>
            <input type="text" autoFocus value={newFolder} onChange={(e) => setNewFolder(e.target.value.replace(/[\\/:*?"<>|]/g, ''))}
              onKeyDown={(e) => e.key === 'Enter' && name && !taken && props.onNewFolder(target)} placeholder={t('dlg.newFolderPlaceholder')} />
          </label>
          {taken && <p className="warnbox">{t('err.folderExists', { path: target })}</p>}
          <p className="muted small">{t('dlg.newFolderHint')}</p>
        </Modal>
      );
    }
    case 'copy': {
      const options = ['', ...allDirs(props.files)];
      const first = dirname(d.paths[0] ?? '');
      const target = options.includes(dest) ? dest : options.includes(first) ? first : '';
      return (
        <Modal title={t('dlg.copyTitle', { count: d.paths.length })} onClose={close}
          footer={<>{cancel}<button className="primary" onClick={() => props.onCopy(d.paths, target)}>{t('dlg.copyButton')}</button></>}>
          {fileList(d.paths)}
          <label className="stack" style={{ gap: 6 }}>
            <b>{t('dlg.copyTo')}</b>
            <select value={target} onChange={(e) => setDest(e.target.value)}>
              {options.map((f) => <option key={f} value={f}>{f || t('vault.rootFolder')}</option>)}
            </select>
          </label>
          <p className="muted small">{t('dlg.copyHint')}</p>
          {d.paths.some((p) => SOLIDWORKS.test(p)) && <div className="warnbox" style={{ marginTop: 10 }}>{t('dlg.copySwWarning')}</div>}
        </Modal>
      );
    }
    case 'move': {
      const here = new Set(d.paths.map(dirname));
      const options = ['', ...allDirs(props.files)].filter((f) => !(here.size === 1 && here.has(f)));
      const target = options.includes(dest) ? dest : options[0] ?? '';
      return (
        <Modal title={t('dlg.moveTitle', { count: d.paths.length })} onClose={close}
          footer={<>{cancel}<button className="primary" disabled={options.length === 0} onClick={() => props.onMove(d.paths, target)}>{t('dlg.moveButton')}</button></>}>
          {fileList(d.paths)}
          <label className="stack" style={{ gap: 6 }}>
            <b>{t('dlg.moveTo')}</b>
            <select value={target} onChange={(e) => setDest(e.target.value)}>
              {options.map((f) => <option key={f} value={f}>{f || t('vault.rootFolder')}</option>)}
            </select>
          </label>
          {d.usedIn.length > 0
            ? <div className="warnbox" style={{ marginTop: 10 }}>{t('dlg.moveUsedIn')}{fileList(d.usedIn)}</div>
            : d.paths.some((p) => SOLIDWORKS.test(p)) && <div className="warnbox" style={{ marginTop: 10 }}>{t('dlg.moveSwWarning')}</div>}
          <p className="muted small">{t('dlg.moveHint')}</p>
        </Modal>
      );
    }
    case 'delete':
      return (
        <Modal title={t('dlg.deleteTitle', { count: d.paths.length })} onClose={close}
          footer={<>{cancel}<button className="danger solid" disabled={!text.trim()} onClick={() => props.onDelete(d.paths, text)}>{t('dlg.deleteButton')}</button></>}>
          <p>{t('dlg.deleteText')}</p>
          {fileList(d.paths)}
          <label className="stack" style={{ gap: 6 }}>
            <b>{t('dlg.comment')}</b>
            <textarea autoFocus value={text} onChange={(e) => setText(e.target.value)} placeholder={t('dlg.deletePlaceholder')} />
          </label>
          <p className="muted small">{t('dlg.deleteHint')}</p>
        </Modal>
      );
    case 'add': {
      const folders = allDirs(props.files);
      const target = newFolder.trim() ? (dest ? `${dest}/` : '') + newFolder.trim() : dest;
      return (
        <Modal title={t('dlg.addTitle')} onClose={close}
          footer={<>{cancel}<button className="primary" onClick={() => props.onAdd(target, d.paths)}>
            {d.paths ? t('dlg.addDropped', { count: d.paths.length }) : t('dlg.addChoose')}
          </button></>}>
          {d.paths ? fileList(d.paths.map((p) => p.split(/[\\/]/).pop() ?? p)) : <p>{t('dlg.addText')}</p>}
          <label className="stack" style={{ gap: 6 }}>
            <b>{t('dlg.addFolder')}</b>
            <select value={dest} onChange={(e) => setDest(e.target.value)}>
              <option value="">{t('vault.rootFolder')}</option>
              {folders.map((f) => <option key={f} value={f}>{f}</option>)}
            </select>
          </label>
          <label className="stack" style={{ gap: 6, marginTop: 10 }}>
            <b>{t('dlg.addNewFolder')}</b>
            <input type="text" value={newFolder} onChange={(e) => setNewFolder(e.target.value.replace(/[\\:*?"<>|]/g, ''))} placeholder={t('dlg.addNewFolderPlaceholder')} />
          </label>
          <p className="muted small">{t('dlg.addHint')}</p>
        </Modal>
      );
    }
    case 'duplicates':
      return (
        <Modal title={t('dlg.dupTitle')} onClose={close} wide
          footer={<>{cancel}<button className="primary" onClick={() => props.onAdd(d.dest, d.paths, true)}>{t('dlg.dupAddAnyway')}</button></>}>
          <p>{t('dlg.dupText')}</p>
          <ul>
            {d.dups.map((x) => (
              <li key={x.name}><code>{x.name}</code> {t('dlg.dupExists')} {x.existing.map((p) => <code key={p} className="dup-path">/{dirname(p)}</code>)}</li>
            ))}
          </ul>
          <p className="muted small">{t('dlg.dupHint')}</p>
        </Modal>
      );
    case 'folders': {
      const tops = topLevel(d.all);
      return (
        <Modal title={t('dlg.foldersTitle')} onClose={close}
          footer={<>{cancel}<button className="primary" onClick={() => props.onFolders(allFolders ? null : [...folderSel])}>{t('common.save')}</button></>}>
          <p>{t('dlg.foldersText')}</p>
          <label className="row"><input type="radio" checked={allFolders} onChange={() => setAllFolders(true)} /> {t('dlg.foldersAll')}</label>
          <label className="row"><input type="radio" checked={!allFolders} onChange={() => setAllFolders(false)} /> {t('dlg.foldersSome')}</label>
          {!allFolders && (
            <div className="list" style={{ marginTop: 8 }}>
              {tops.length === 0 && <div className="empty">{t('dlg.foldersNone')}</div>}
              {tops.map((f) => (
                <label className="list-item" key={f}>
                  <input type="checkbox" checked={folderSel.has(f)} onChange={(e) => {
                    const next = new Set(folderSel);
                    if (e.target.checked) next.add(f);
                    else next.delete(f);
                    setFolderSel(next);
                  }} />
                  / {f}
                  {d.newBig?.includes(f) && <span className="tag info" title={t('dlg.foldersNewBigHint')}>{t('dlg.foldersNew')}</span>}
                </label>
              ))}
            </div>
          )}
          {d.selected && <p className="muted small">{t('dlg.foldersAuto')}</p>}
        </Modal>
      );
    }
    case 'checkoutFailed':
      return (
        <Modal title={t('dlg.checkoutFailedTitle')} onClose={close} footer={<>
          {d.failed.some((f) => f.error.key !== 'err.lockedBy') && <ReportButton errors={d.failed.map((f) => f.error)} />}
          <button className="primary" onClick={close}>{t('common.ok')}</button>
        </>}>
          <ul>{d.failed.map((f) => <li key={f.path}><code>{basename(f.path)}</code>: {tErr(f.error)}</li>)}</ul>
        </Modal>
      );
    case 'propertyProblems':
    case 'exportProblems':
      return (
        <Modal title={t(d.kind === 'propertyProblems' ? 'dlg.propsFailedTitle' : 'dlg.convertFailedTitle')} onClose={close}
          footer={<button className="primary" onClick={close}>{t('common.ok')}</button>}>
          <p>{t(d.kind === 'propertyProblems' ? 'dlg.propsFailedText' : 'dlg.convertFailedText')}</p>
          <ul>{d.problems.map((x) => <li key={x.path}><code>{basename(x.path)}</code>: {x.error}</li>)}</ul>
        </Modal>
      );
    case 'error':
      return (
        <Modal title={t('dlg.errorTitle')} onClose={close} footer={<>
          <ReportButton errors={[d.error]} />
          <button className="primary" onClick={close}>{t('common.ok')}</button>
        </>}>
          <p style={{ whiteSpace: 'pre-wrap' }}>{tErr(d.error)}</p>
        </Modal>
      );
  }
}

/** Opens a bug report on GitHub with these errors filled in; the person reads it before sending. */
function ReportButton({ errors }: { errors: ErrorInfo[] }) {
  const { t } = useI18n();
  return <button title={t('report.errorHint')} onClick={() => void mv.reportIssue('bug', errors)}>{t('report.error')}</button>;
}

/** Assemblies, then parts, then drawings. */
function kindRank(p: string): number {
  const ext = p.toLowerCase().split('.').pop();
  return ext === 'sldasm' ? 0 : ext === 'sldprt' ? 1 : ext === 'slddrw' ? 2 : 3;
}

function topLevel(all: string[]): string[] {
  return all.filter((f) => !f.includes('/')).sort();
}

/** Shown before opening a file: newer versions of it and what it uses, and a warning when it is not checked out. */
/** A column header that sorts the file list: click to sort, again to reverse, a third time to stop. */
function SortHeader({ k, label, title, sort, setSort, columns, onMenu }: {
  k: SortKey;
  label: string;
  title?: string;
  sort: { key: SortKey; dir: 1 | -1 } | null;
  setSort(s: { key: SortKey; dir: 1 | -1 } | null): void;
  /** For an optional column: it can be hidden and made wider or narrower. */
  columns?: Columns;
  onMenu(e: React.MouseEvent): void;
}) {
  const on = sort?.key === k;
  const button = (
    <button className="sort-head" onClick={() => setSort(!on ? { key: k, dir: 1 } : sort!.dir === 1 ? { key: k, dir: -1 } : null)}>
      {label}<span className="sort-mark">{on ? (sort!.dir === 1 ? ' ▲' : ' ▼') : ''}</span>
    </button>
  );
  if (columns && k !== 'name') return <ColumnHeader k={k as ColumnKey} columns={columns} title={title} onMenu={onMenu}>{button}</ColumnHeader>;
  return <th title={title} aria-sort={on ? (sort!.dir === 1 ? 'ascending' : 'descending') : 'none'} onContextMenu={onMenu}>{button}</th>;
}

/** Whether a file passes the status filter of the file list. */
function matchesStatus(f: FileEntry, filter: StatusFilter, favorites: Set<string>, unread: Set<string>): boolean {
  switch (filter) {
    case 'unread': return unread.has(f.path);
    case 'favorites': return favorites.has(f.path);
    case 'newer': return f.newerOnServer;
    case 'modified': return f.tracked && f.modified;
    case 'new': return !f.tracked;
    case 'others': return f.lockState === 'locked-by-other';
    default: return true;
  }
}

const STATUS_ORDER = { 'locked-by-me': 0, 'locked-by-other': 1, available: 2 } as const;

/** Sorts the file list by a column (0 when equal or not sorted). */
function compareFiles(a: FileEntry, b: FileEntry, sort: { key: SortKey; dir: 1 | -1 } | null, structure: StructureIndex | null): number {
  if (!sort) return 0;
  let c = 0;
  if (sort.key === 'name') c = basename(a.path).localeCompare(basename(b.path), undefined, { numeric: true });
  else if (sort.key === 'part') {
    const pa = partNumber(structure?.nodes[a.path]?.properties) ?? '';
    const pb = partNumber(structure?.nodes[b.path]?.properties) ?? '';
    c = pa && pb ? pa.localeCompare(pb, undefined, { numeric: true }) : pa ? -1 : pb ? 1 : 0;
  } else if (sort.key === 'status') c = STATUS_ORDER[a.lockState] - STATUS_ORDER[b.lockState];
  else c = (a.revision ?? '').localeCompare(b.revision ?? '') || (a.version ?? -1) - (b.version ?? -1);
  return c * sort.dir;
}

function BeforeOpenDialog({ info, viewOnly, online, name, onCancel, onOpen }: {
  info: BeforeOpen;
  viewOnly: boolean;
  online: boolean;
  name(login: string): string;
  onCancel(): void;
  onOpen(update: string[], lock: string[]): void;
}) {
  const { t } = useI18n();
  const [getNewer, setGetNewer] = useState(true);
  const available = info.notMine.filter((f) => f.lockState === 'available' && f.inWorkspace);
  const [lockToo, setLockToo] = useState(false);
  const [parts, setParts] = useState<Set<string>>(new Set());
  const [showParts, setShowParts] = useState(false);
  const title = info.paths.length === 1 ? t('open.title', { name: basename(info.paths[0]) }) : t('open.titleMany', { count: info.paths.length });
  const opened = new Set(info.paths);
  return (
    <Modal title={title} onClose={onCancel} wide
      footer={<>
        <button onClick={onCancel}>{t('common.cancel')}</button>
        <button className="primary" onClick={() => onOpen(getNewer ? info.newer : [], [...(lockToo ? available.map((f) => f.path) : []), ...info.parts.filter((p) => parts.has(p))])}>
          {getNewer && info.newer.length ? t('open.getAndOpen', { count: info.newer.length }) : t('open.open')}
        </button>
      </>}>
      {info.newer.length > 0 && <>
        <p>{t('open.newerText', { count: info.newer.length })}</p>
        <ul className="open-list">
          {info.newer.map((p) => (
            <li key={p}>
              <code>{basename(p)}</code>
              {dirname(p) && <span className="muted small"> {dirname(p)}</span>}
              {!opened.has(p) && <span className="tag">{t('open.usedFile')}</span>}
            </li>
          ))}
        </ul>
        <label className="row"><input type="checkbox" checked={getNewer} onChange={(e) => setGetNewer(e.target.checked)} /> {t('open.getNewer')}</label>
        <p className="muted small">{t('open.newerHint')}</p>
      </>}
      {info.notMine.length > 0 && (
        <div className="notebox">
          <b>{t(info.notMine.length === 1 ? 'open.notMineTitle' : 'open.notMineTitleMany', { count: info.notMine.length })}</b>
          <ul className="open-list">
            {info.notMine.map((f) => (
              <li key={f.path}>
                <code>{basename(f.path)}</code>{' '}
                {f.lockState === 'locked-by-other'
                  ? <span className="tag bad">{t('open.lockedBy', { owner: name(f.lock!.owner) })}</span>
                  : <span className="tag">{t('open.notCheckedOut')}</span>}
              </li>
            ))}
          </ul>
          <div className="small">{t('open.notMineText')}</div>
          {available.length > 0 && !viewOnly && online && (
            <label className="row" style={{ marginTop: 8 }}>
              <input type="checkbox" checked={lockToo} onChange={(e) => setLockToo(e.target.checked)} />
              {t('open.checkoutToo', { count: available.length })}
            </label>
          )}
        </div>
      )}
      {info.parts.length > 0 && (
        <div className="stack picker" style={{ gap: 6 }}>
          <div className="row">
            <button className="link" onClick={() => setShowParts(!showParts)} aria-expanded={showParts}>
              {showParts ? '▾' : '▸'} {t('open.partsToo', { count: info.parts.length })}{parts.size ? ` (${parts.size})` : ''}
            </button>
            <span className="grow" />
            {showParts && info.parts.length > 1 && <>
              <button className="link small" onClick={() => setParts(new Set(info.parts))}>{t('dlg.selectAll')}</button>
              <button className="link small" onClick={() => setParts(new Set())}>{t('dlg.selectNone')}</button>
            </>}
          </div>
          {showParts && (
            <ul className="pick-list">
              {info.parts.map((p) => (
                <li key={p}>
                  <label className="row">
                    <input type="checkbox" checked={parts.has(p)} onChange={(e) => {
                      const n = new Set(parts);
                      if (e.target.checked) n.add(p);
                      else n.delete(p);
                      setParts(n);
                    }} />
                    <code>{basename(p)}</code>
                    {dirname(p) && <span className="muted small">{dirname(p)}</span>}
                  </label>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </Modal>
  );
}

/** The right-click menu, kept inside the window. */
function ContextMenu<T extends { id: string; label: string; enabled: boolean; danger?: boolean; group: number }>({ x, y, title, items, onPick }: {
  x: number;
  y: number;
  title: string;
  items: T[];
  onPick(item: T): void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ left: x, top: y });
  // Placed again whenever the menu changes size or the window does: the first measurement can
  // be too early (the menu may still grow once fonts and its items are laid out), which left
  // the menu cut off at the bottom the first time it opened. offsetWidth/offsetHeight are used
  // because getBoundingClientRect() shrinks with the open animation's scale(0.97).
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const place = () => {
      const width = el.offsetWidth;
      const height = el.offsetHeight;
      const left = Math.max(4, Math.min(x, window.innerWidth - width - 4));
      const top = Math.max(4, Math.min(y, window.innerHeight - height - 4));
      setPos((p) => (p.left === left && p.top === top ? p : { left, top }));
    };
    place();
    const watch = new ResizeObserver(place);
    watch.observe(el);
    window.addEventListener('resize', place);
    return () => {
      watch.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [x, y]);
  // In <body>: a blurred or transformed parent would make `position: fixed` follow that parent
  // instead of the window, and the menu could end up partly outside it.
  return createPortal(
    <div ref={ref} className="menu ctx" role="menu" style={pos} onClick={(e) => e.stopPropagation()} onContextMenu={(e) => e.preventDefault()}>
      <div className="ctx-head muted small">{title}</div>
      {items.map((a, i) => (
        <button key={a.id} role="menuitem" disabled={!a.enabled} className={`${a.danger ? 'danger' : ''}${i > 0 && items[i - 1].group !== a.group ? ' sep' : ''}`}
          onClick={() => onPick(a)}>{a.label}</button>
      ))}
    </div>,
    document.body,
  );
}

/** A small ring that fills up with the storage used: green, orange from 60 %, red from 80 %. */
function StorageRing({ ratio }: { ratio: number }) {
  const r = 13;
  const c = 2 * Math.PI * r;
  const shown = Math.min(1, Math.max(ratio, ratio > 0 ? 0.03 : 0));
  const tone = ratio >= 0.8 ? 'bad' : ratio >= 0.6 ? 'warn' : 'ok';
  return (
    <svg className={`fig-ring ${tone}`} width="32" height="32" viewBox="0 0 32 32" aria-hidden="true">
      <circle className="track" cx="16" cy="16" r={r} />
      <circle className="fill" cx="16" cy="16" r={r} strokeDasharray={`${shown * c} ${c}`} transform="rotate(-90 16 16)" />
    </svg>
  );
}
