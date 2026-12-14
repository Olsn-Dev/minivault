// The team board: comments and to-dos on files, review requests, change orders and a few
// vault-wide settings, shared with everyone who has the vault.
//
// They live on a separate branch (minivault-notes) as one small JSON file per item, so:
// - they never show up among the files, and never mix with check-ins or revisions;
// - two people writing at the same time never conflict (each writes its own file);
// - they work in vaults that download only some folders.
// The branch is written with Git plumbing and a temporary index, so the working folder and
// the vault's own index are never touched. No Electron imports here.
//
// Layout of the branch:
//   notes/<id>.json     a comment or to-do (Note)
//   reviews/<id>.json   a request to review one version of a file (Review)
//   changes/<id>.json   a change order that groups files (Change)
//   settings.json       vault-wide settings (BoardSettings)
//   storage.json        where file contents live: GitHub LFS (no file) or a Google Drive folder
//                       (StorageSetting, see drive.ts). The admin's choice, followed by everyone.
//   links/<id>.json     a file added to an assembly in MiniVault only (StructureLink)
//   ignores/<id>.json   a missing reference of an assembly the team chose to ignore (IgnoredReference)
//   dismissed/<id>.json an issue of the vault check the team chose to hide, with why (DismissedIssue)
//   requests/<id>.json  someone asks the person who has a file checked out for it (FileRequest)
//   images/<id>.json    a picture pasted into a comment (CommentImage), read only when shown
//   summaries/<blob>.json  what a SolidWorks file version holds (FileSummary), keyed by its Git
//                       blob, so computers that do not download the files can still show the
//                       structure, properties and previews. A version never changes, so neither
//                       does its summary.
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { MAX_IMAGE_BASE64, MAX_IMAGES } from './limits.ts';
import { retryRefRace, type RunOptions, type RunResult } from './git.ts';
import type { Review } from './workflow.ts';
import type { SwReference } from './solidworks.ts';
import type { SwKind } from './structure.ts';
import { isStorageSetting, type StorageSetting } from './drive.ts';

export { latestReview, mentions, reviewState } from './workflow.ts';
export { changeTarget, checkTarget, isFileTarget } from '../shared/targets.ts';

export const NOTES_BRANCH = 'minivault-notes';
const PRESENCE_REFS = 'refs/minivault/presence/';
const PRESENCE_LOCAL = 'refs/minivault-presence/';
const REMOTE_REF = `refs/remotes/origin/${NOTES_BRANCH}`;
const SETTINGS_FILE = 'settings.json';
const STORAGE_FILE = 'storage.json';
export const DEFAULT_STORAGE: StorageSetting = { kind: 'github-lfs' };

export interface Note {
  id: string;
  /**
   * What the comment is about: the vault path of a file, or a change order or check issue
   * (see src/shared/targets.ts).
   */
  path: string;
  author: string;
  createdAt: string;
  text: string;
  /** A to-do: shows in the To-do tab until it is marked done. */
  todo: boolean;
  done?: boolean;
  doneBy?: string;
  doneAt?: string;
  /** GitHub login of the person the to-do is for (the first one, when it is for several). */
  assignee?: string;
  /** Everyone the to-do is for, when more than one (v2, wish 2); see assigneesOf(). */
  assignees?: string[];
  /** Due date, YYYY-MM-DD. */
  due?: string;
  /** Pictures pasted into the comment (ids of images/<id>.json). */
  images?: string[];
}

/** A picture in a comment, stored apart so the board stays quick to read. */
export interface CommentImage {
  id: string;
  type: 'image/jpeg' | 'image/png';
  /** base64 */
  data: string;
}

/** Someone asks the person who has a file checked out to check it in. */
export interface FileRequest {
  id: string;
  path: string;
  /** Who asks. */
  from: string;
  /** Who had the file checked out when asked. */
  to: string;
  createdAt: string;
  message?: string;
  /**
   * An admin asks the owner's MiniVault to release the check-out by itself (GitHub does not let
   * MiniVault force-unlock someone else's lock). Only done for a file the owner has not changed.
   */
  release?: boolean;
}

/** What a person shares about themself while MiniVault runs (see Notes.setPresence). */
export interface Presence {
  login: string;
  /** Their display name on GitHub, for people the vault's member list does not show. */
  name?: string;
  /** When this was written (ISO time). Older than a few minutes = not online. */
  at: string;
  /** False when MiniVault was closed. */
  online: boolean;
  /** Online, but away from the computer (set by hand, or after a while without use). */
  away?: boolean;
  /** The file last opened through MiniVault (only when they share what they work on). */
  file?: string;
  /** How many files they have checked out (only when they share what they work on). */
  checkedOut?: number;
}

export { MAX_IMAGE_BASE64, MAX_IMAGES };

export type { Review, ReviewState } from './workflow.ts';

export type ChangeStatus = 'open' | 'done' | 'cancelled';

/** A change order (ECO): why something changes, and which files it covers. */
export interface Change {
  id: string;
  /** Shown as ECO-1, ECO-2 … */
  number: number;
  title: string;
  reason: string;
  files: string[];
  author: string;
  createdAt: string;
  status: ChangeStatus;
  closedBy?: string;
  closedAt?: string;
}

/** A file shown under an assembly in MiniVault, without changing the assembly itself. */
export interface StructureLink {
  id: string;
  assembly: string;
  path: string;
  quantity: number;
  author: string;
  createdAt: string;
}

/** A reference of an assembly to a missing file that should not be reported as missing. */
export interface IgnoredReference {
  id: string;
  assembly: string;
  /** File name as the assembly stores it, e.g. "Bracket.SLDPRT". */
  name: string;
  author: string;
  createdAt: string;
}

/** An issue of the vault check that the team hid, and why. */
export interface DismissedIssue {
  id: string;
  /** The issue's key, see issueKey in the renderer (kind and file, e.g. "duplicate:parts/a.sldprt"). */
  key: string;
  reason: string;
  author: string;
  createdAt: string;
}

export interface BoardSettings {
  /** Files must be approved by someone else before a revision can be released. */
  requireReview: boolean;
}

export interface Board {
  notes: Note[];
  reviews: Review[];
  changes: Change[];
  links: StructureLink[];
  ignores: IgnoredReference[];
  dismissed: DismissedIssue[];
  requests: FileRequest[];
  settings: BoardSettings;
  /** Where file contents live. A vault without storage.json uses GitHub LFS, as before 2.0. */
  storage: StorageSetting;
  /** True when the server could not be reached and this is the copy from the last download. */
  offline: boolean;
}

/** What one version of a SolidWorks file holds, read by a computer that has the file. */
export interface FileSummary {
  kind: SwKind;
  readable: boolean;
  references: SwReference[];
  properties?: Record<string, string>;
  /** Small preview picture, PNG or JPEG as base64. */
  preview?: string;
  /** 2: an assembly lists only its own components (before, also those of its sub-assemblies). */
  v?: number;
}

export const SUMMARY_VERSION = 2;

const BLOB = /^[0-9a-f]{40,64}$/;

export function isSummary(v: unknown): v is FileSummary {
  const s = v as FileSummary;
  return !!s && ['part', 'assembly', 'drawing'].includes(s.kind) && typeof s.readable === 'boolean' && Array.isArray(s.references) &&
    s.references.every((r) => r && typeof r.name === 'string' && typeof r.quantity === 'number') &&
    (s.preview === undefined || typeof s.preview === 'string') && (s.properties === undefined || typeof s.properties === 'object');
}

export const DEFAULT_BOARD_SETTINGS: BoardSettings = { requireReview: false };

export class NotesError extends Error {
  readonly key: 'notFound' | 'notYours' | 'empty' | 'conflict' | 'ownReview' | 'reviewClosed' | 'notReviewer';
  constructor(key: NotesError['key']) {
    super(`notes: ${key}`);
    this.key = key;
  }
}

type Run = (args: string[], opts?: RunOptions) => Promise<RunResult>;
type Item = { file: string; data: unknown };
type Change_ = { put: Item[]; remove: string[] };

const ID = /^[a-z0-9-]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

export function isNote(v: unknown): v is Note {
  const n = v as Note;
  return !!n && typeof n.id === 'string' && ID.test(n.id) && typeof n.path === 'string' && typeof n.author === 'string' &&
    typeof n.createdAt === 'string' && typeof n.text === 'string' && typeof n.todo === 'boolean';
}

export function isReview(v: unknown): v is Review {
  const r = v as Review;
  return !!r && typeof r.id === 'string' && ID.test(r.id) && typeof r.path === 'string' && typeof r.blob === 'string' &&
    typeof r.requestedBy === 'string' && typeof r.requestedAt === 'string' && typeof r.message === 'string' &&
    ['open', 'approved', 'rejected', 'withdrawn'].includes(r.state);
}

export function isLink(v: unknown): v is StructureLink {
  const l = v as StructureLink;
  return !!l && typeof l.id === 'string' && ID.test(l.id) && typeof l.assembly === 'string' && typeof l.path === 'string' &&
    typeof l.quantity === 'number' && l.quantity > 0 && typeof l.author === 'string' && typeof l.createdAt === 'string';
}

export function isIgnore(v: unknown): v is IgnoredReference {
  const g = v as IgnoredReference;
  return !!g && typeof g.id === 'string' && ID.test(g.id) && typeof g.assembly === 'string' && typeof g.name === 'string' &&
    typeof g.author === 'string' && typeof g.createdAt === 'string';
}

export function isDismissed(v: unknown): v is DismissedIssue {
  const d = v as DismissedIssue;
  return !!d && typeof d.id === 'string' && ID.test(d.id) && typeof d.key === 'string' && typeof d.reason === 'string' &&
    typeof d.author === 'string' && typeof d.createdAt === 'string';
}

export function isRequest(v: unknown): v is FileRequest {
  const r = v as FileRequest;
  return !!r && typeof r.id === 'string' && ID.test(r.id) && typeof r.path === 'string' && typeof r.from === 'string' &&
    typeof r.to === 'string' && typeof r.createdAt === 'string' && (r.release === undefined || typeof r.release === 'boolean');
}

export function isPresence(v: unknown): v is Presence {
  const p = v as Presence;
  return !!p && typeof p.login === 'string' && typeof p.at === 'string' && typeof p.online === 'boolean' &&
    (p.file === undefined || typeof p.file === 'string') && (p.away === undefined || typeof p.away === 'boolean') && (p.checkedOut === undefined || typeof p.checkedOut === 'number') && (p.name === undefined || typeof p.name === 'string');
}

export function isChange(v: unknown): v is Change {
  const c = v as Change;
  return !!c && typeof c.id === 'string' && ID.test(c.id) && typeof c.number === 'number' && typeof c.title === 'string' &&
    typeof c.reason === 'string' && Array.isArray(c.files) && c.files.every((f) => typeof f === 'string') &&
    typeof c.author === 'string' && typeof c.createdAt === 'string' && ['open', 'done', 'cancelled'].includes(c.status);
}

/** Parses the output of `git cat-file --batch`. Sizes are in bytes. */
export function parseBatch(out: string): string[] {
  const buf = Buffer.from(out, 'utf8');
  const result: string[] = [];
  let i = 0;
  while (i < buf.length) {
    const nl = buf.indexOf(10, i);
    if (nl < 0) break;
    const header = buf.subarray(i, nl).toString('utf8').split(' ');
    i = nl + 1;
    if (header[1] !== 'blob') continue; // "missing"
    const size = Number(header[2]);
    result.push(buf.subarray(i, i + size).toString('utf8'));
    i += size + 1;
  }
  return result;
}

const newId = () => `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
const cleanLogin = (s: string | null | undefined) => (s && /^[A-Za-z0-9-]{1,39}$/.test(s.trim()) ? s.trim() : undefined);
const cleanDate = (s: string | null | undefined) => (s && DATE.test(s) ? s : undefined);

export class Notes {
  private readonly run: Run;
  private readonly gitDir: string;
  private readonly me: string;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(run: Run, gitDir: string, me: string) {
    this.run = run;
    this.gitDir = gitDir;
    this.me = me;
  }

  /** Downloads the newest board. False when there is none on the server yet. */
  private async fetch(): Promise<boolean> {
    const r = await retryRefRace(() => this.run(['fetch', '--no-tags', 'origin', `+refs/heads/${NOTES_BRANCH}:${REMOTE_REF}`], { allowFail: true }));
    if (r.exitCode === 0) return true;
    if (/couldn't find remote ref|could not find remote ref/i.test(r.stderr)) {
      await this.run(['update-ref', '-d', REMOTE_REF], { allowFail: true });
      return false;
    }
    throw new Error(r.stderr.trim() || 'git fetch failed');
  }

  private async head(): Promise<string | null> {
    const r = await this.run(['rev-parse', '--verify', '--quiet', `${REMOTE_REF}^{commit}`], { allowFail: true });
    return r.exitCode === 0 ? r.stdout.trim() : null;
  }

  private async read(commit: string | null): Promise<Omit<Board, 'offline'>> {
    const board: Omit<Board, 'offline'> = { notes: [], reviews: [], changes: [], links: [], ignores: [], dismissed: [], requests: [], settings: { ...DEFAULT_BOARD_SETTINGS }, storage: { ...DEFAULT_STORAGE } };
    if (!commit) return board;
    const ls = await this.run(['ls-tree', '-r', '--name-only', commit]);
    const files = ls.stdout.split('\n').filter((f) => f === SETTINGS_FILE || f === STORAGE_FILE || /^(notes|reviews|changes|links|ignores|dismissed|requests)\/[^/]+\.json$/.test(f));
    if (files.length === 0) return board;
    const out = await this.run(['cat-file', '--batch'], { input: files.map((f) => `${commit}:${f}`).join('\n') + '\n' });
    const texts = parseBatch(out.stdout);
    files.forEach((f, i) => {
      let v: unknown;
      try {
        v = JSON.parse(texts[i] ?? '');
      } catch {
        return; // A damaged item is skipped, the others still show.
      }
      if (f === SETTINGS_FILE) {
        const s = v as Partial<BoardSettings>;
        board.settings = { requireReview: s?.requireReview === true };
      } else if (f === STORAGE_FILE) {
        if (isStorageSetting(v)) board.storage = v;
      } else if (f.startsWith('notes/') && isNote(v)) board.notes.push(v);
      else if (f.startsWith('reviews/') && isReview(v)) board.reviews.push(v);
      else if (f.startsWith('changes/') && isChange(v)) board.changes.push(v);
      else if (f.startsWith('links/') && isLink(v)) board.links.push(v);
      else if (f.startsWith('ignores/') && isIgnore(v)) board.ignores.push(v);
      else if (f.startsWith('requests/') && isRequest(v)) board.requests.push(v);
      else if (f.startsWith('dismissed/') && isDismissed(v)) board.dismissed.push(v);
    });
    board.notes.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    board.reviews.sort((a, b) => a.requestedAt.localeCompare(b.requestedAt));
    board.changes.sort((a, b) => a.number - b.number);
    return board;
  }

  /**
   * The whole board, newest from the server. When the server cannot be reached, the copy from
   * the last time is returned with offline: true.
   */
  async board(): Promise<Board> {
    let offline = false;
    try {
      await this.fetch();
    } catch {
      offline = true;
    }
    return { ...(await this.read(await this.head())), offline };
  }

  /** The board from the last download, without contacting the server. */
  async cached(): Promise<Omit<Board, 'offline'>> {
    return this.read(await this.head());
  }

  /** Comments only (kept for callers that need nothing else). */
  async list(): Promise<{ notes: Note[]; offline: boolean }> {
    const b = await this.board();
    return { notes: b.notes, offline: b.offline };
  }

  // ----- Comments and to-dos -----

  add(filePath: string, text: string, todo: boolean, extra: { assignee?: string; due?: string; images?: Omit<CommentImage, 'id'>[] } = {}): Promise<Note> {
    const clean = text.trim();
    const pics = (extra.images ?? []).filter((i) => (i.type === 'image/jpeg' || i.type === 'image/png') && typeof i.data === 'string' &&
      i.data.length > 0 && i.data.length <= MAX_IMAGE_BASE64 && /^[A-Za-z0-9+/=]+$/.test(i.data)).slice(0, MAX_IMAGES);
    if (!clean && !pics.length) return Promise.reject(new NotesError('empty'));
    const note: Note = {
      id: newId(),
      path: filePath,
      author: this.me,
      createdAt: new Date().toISOString(),
      text: clean.slice(0, 4000),
      todo,
    };
    const assignee = cleanLogin(extra.assignee);
    const due = cleanDate(extra.due);
    if (todo && assignee) note.assignee = assignee;
    if (todo && due) note.due = due;
    const images: CommentImage[] = pics.map((i) => ({ id: newId(), type: i.type, data: i.data }));
    if (images.length) note.images = images.map((i) => i.id);
    return this.write(`Comment on ${filePath}`, () => ({
      put: [noteItem(note), ...images.map((i) => ({ file: `images/${i.id}.json`, data: i }))],
      remove: [],
    })).then(() => note);
  }

  /** Marks a to-do as done or not done. Anyone with the vault may do this. */
  setDone(id: string, done: boolean): Promise<void> {
    return this.write(done ? 'Mark to-do done' : 'Reopen to-do', (b) => {
      const n = b.notes.find((x) => x.id === id);
      if (!n) throw new NotesError('notFound');
      const next: Note = { ...n, todo: true, done };
      if (done) Object.assign(next, { doneBy: this.me, doneAt: new Date().toISOString() });
      else {
        delete next.doneBy;
        delete next.doneAt;
      }
      return { put: [noteItem(next)], remove: [] };
    });
  }

  /** Changes who a to-do is for and when it is due. Anyone with the vault may do this. null clears it. */
  updateTodo(id: string, patch: { assignee?: string | null; due?: string | null }): Promise<void> {
    return this.write('Update to-do', (b) => {
      const n = b.notes.find((x) => x.id === id);
      if (!n) throw new NotesError('notFound');
      const next: Note = { ...n, todo: true };
      if (patch.assignee !== undefined) {
        const a = cleanLogin(patch.assignee);
        if (a) next.assignee = a;
        else delete next.assignee;
      }
      if (patch.due !== undefined) {
        const d = cleanDate(patch.due);
        if (d) next.due = d;
        else delete next.due;
      }
      return { put: [noteItem(next)], remove: [] };
    });
  }

  /** Deletes a comment. Only the person who wrote it can delete it. */
  remove(id: string): Promise<void> {
    return this.write('Delete comment', (b) => {
      const n = b.notes.find((x) => x.id === id);
      if (!n) return { put: [], remove: [] };
      if (n.author !== this.me) throw new NotesError('notYours');
      return { put: [], remove: [`notes/${id}.json`, ...(n.images ?? []).filter((i) => ID.test(i)).map((i) => `images/${i}.json`)] };
    });
  }

  /** A picture of a comment (from the last download of the board). */
  async image(id: string): Promise<CommentImage | null> {
    const head = await this.head();
    if (!head || !ID.test(id)) return null;
    const r = await this.run(['cat-file', 'blob', `${head}:images/${id}.json`], { allowFail: true });
    if (r.exitCode !== 0) return null;
    try {
      const v = JSON.parse(r.stdout) as CommentImage;
      return v && (v.type === 'image/jpeg' || v.type === 'image/png') && typeof v.data === 'string' ? v : null;
    } catch {
      return null;
    }
  }

  // ----- Asking for a checked-out file -----

  /** Asks `to`, who has the file checked out, to check it in. One open request per person and file. */
  requestFile(filePath: string, to: string, message = '', release = false): Promise<FileRequest> {
    const req: FileRequest = { id: newId(), path: filePath, from: this.me, to, createdAt: new Date().toISOString() };
    if (message.trim()) req.message = message.trim().slice(0, 1000);
    if (release) req.release = true;
    return this.write(release ? `Ask to release ${filePath}` : `Ask for ${filePath}`, (b) => ({
      put: [{ file: `requests/${req.id}.json`, data: req }],
      remove: b.requests.filter((r) => r.path === filePath && r.from === this.me).map((r) => `requests/${r.id}.json`),
    })).then(() => req);
  }

  /** Closes a request (the file is free again, or it was taken back). */
  closeRequest(id: string): Promise<void> {
    return this.write('Close a file request', (b) => ({ put: [], remove: b.requests.some((r) => r.id === id) ? [`requests/${id}.json`] : [] }));
  }

  // ----- Who is online -----

  /**
   * Shares what this person is up to. Each person has their own ref, replaced every time by a
   * commit without parents, so it never builds up history and never conflicts with anyone.
   */
  async setPresence(p: Omit<Presence, 'login' | 'at'>): Promise<void> {
    const data: Presence = { login: this.me, at: new Date().toISOString(), ...p };
    const blob = (await this.run(['hash-object', '-w', '--stdin'], { input: JSON.stringify(data) + '\n' })).stdout.trim();
    const tree = (await this.run(['mktree'], { input: `100644 blob ${blob}\tpresence.json\n` })).stdout.trim();
    const commit = (await this.run(['commit-tree', tree, '-m', 'Presence'])).stdout.trim();
    const r = await this.run(['push', '--no-verify', '--force', 'origin', `${commit}:${PRESENCE_REFS}${this.me}`], { allowFail: true });
    if (r.exitCode !== 0) throw new Error(r.stderr.trim() || 'git push failed');
  }

  /** What everyone shares, newest from the server. */
  async presence(): Promise<Presence[]> {
    const f = await this.run(['fetch', '--no-tags', '--prune', 'origin', `+${PRESENCE_REFS}*:${PRESENCE_LOCAL}*`], { allowFail: true });
    if (f.exitCode !== 0 && !/couldn't find remote ref|could not find remote ref/i.test(f.stderr)) throw new Error(f.stderr.trim() || 'git fetch failed');
    const refs = (await this.run(['for-each-ref', '--format=%(refname)', PRESENCE_LOCAL])).stdout.split('\n').filter(Boolean);
    if (!refs.length) return [];
    const out = await this.run(['cat-file', '--batch'], { input: refs.map((r) => `${r}:presence.json`).join('\n') + '\n' });
    const list: Presence[] = [];
    for (const text of parseBatch(out.stdout)) {
      try {
        const v = JSON.parse(text) as unknown;
        if (isPresence(v)) list.push(v);
      } catch {
        // skipped
      }
    }
    return list;
  }

  // ----- Reviews -----

  /** Asks for a review of the version `blob` of a file. Earlier open requests for the file are withdrawn. */
  requestReview(filePath: string, blob: string, message: string, reviewer?: string): Promise<Review> {
    const review: Review = {
      id: newId(),
      path: filePath,
      blob,
      requestedBy: this.me,
      requestedAt: new Date().toISOString(),
      message: message.trim().slice(0, 4000),
      state: 'open',
    };
    const who = cleanLogin(reviewer);
    if (who && who !== this.me) review.reviewer = who;
    return this.write(`Ask for review of ${filePath}`, (b) => {
      const older = b.reviews.filter((r) => r.path === filePath && r.state === 'open');
      return { put: [reviewItem(review), ...older.map((r) => reviewItem({ ...r, state: 'withdrawn' as const }))], remove: [] };
    }).then(() => review);
  }

  /** Approves or rejects. Nobody can approve their own request; a named reviewer must decide it. */
  decideReview(id: string, approve: boolean, comment: string): Promise<void> {
    return this.write(approve ? 'Approve' : 'Reject', (b) => {
      const r = b.reviews.find((x) => x.id === id);
      if (!r) throw new NotesError('notFound');
      if (r.state !== 'open') throw new NotesError('reviewClosed');
      if (r.requestedBy === this.me) throw new NotesError('ownReview');
      if (r.reviewer && r.reviewer.toLowerCase() !== this.me.toLowerCase()) throw new NotesError('notReviewer');
      const next: Review = { ...r, state: approve ? 'approved' : 'rejected', decidedBy: this.me, decidedAt: new Date().toISOString() };
      if (comment.trim()) next.decision = comment.trim().slice(0, 4000);
      return { put: [reviewItem(next)], remove: [] };
    });
  }

  /** Takes back an open request. Only the person who asked can do this. */
  withdrawReview(id: string): Promise<void> {
    return this.write('Withdraw review request', (b) => {
      const r = b.reviews.find((x) => x.id === id);
      if (!r) throw new NotesError('notFound');
      if (r.requestedBy !== this.me) throw new NotesError('notYours');
      if (r.state !== 'open') throw new NotesError('reviewClosed');
      return { put: [reviewItem({ ...r, state: 'withdrawn' })], remove: [] };
    });
  }

  // ----- Change orders -----

  addChange(title: string, reason: string, files: string[]): Promise<Change> {
    const t = title.trim();
    if (!t) return Promise.reject(new NotesError('empty'));
    let made: Change | undefined;
    return this.write('New change order', (b) => {
      made = {
        id: newId(),
        number: Math.max(0, ...b.changes.map((c) => c.number)) + 1,
        title: t.slice(0, 200),
        reason: reason.trim().slice(0, 4000),
        files: [...new Set(files)],
        author: this.me,
        createdAt: new Date().toISOString(),
        status: 'open',
      };
      return { put: [changeItem(made)], remove: [] };
    }).then(() => made!);
  }

  /** Edits a change order. Anyone with the vault may do this. */
  updateChange(id: string, patch: { title?: string; reason?: string; files?: string[]; status?: ChangeStatus }): Promise<void> {
    return this.write('Update change order', (b) => {
      const c = b.changes.find((x) => x.id === id);
      if (!c) throw new NotesError('notFound');
      const next: Change = { ...c };
      if (patch.title !== undefined) {
        if (!patch.title.trim()) throw new NotesError('empty');
        next.title = patch.title.trim().slice(0, 200);
      }
      if (patch.reason !== undefined) next.reason = patch.reason.trim().slice(0, 4000);
      if (patch.files !== undefined) next.files = [...new Set(patch.files)];
      if (patch.status !== undefined && patch.status !== c.status) {
        next.status = patch.status;
        if (patch.status === 'open') {
          delete next.closedBy;
          delete next.closedAt;
        } else Object.assign(next, { closedBy: this.me, closedAt: new Date().toISOString() });
      }
      return { put: [changeItem(next)], remove: [] };
    });
  }

  // ----- Structure: added files and ignored references -----

  /** Shows `filePath` under `assembly` (quantity times) in MiniVault. Replaces an earlier link of the same pair. */
  addLink(assembly: string, filePath: string, quantity: number): Promise<StructureLink> {
    const link: StructureLink = {
      id: newId(), assembly, path: filePath, quantity: Math.max(1, Math.min(9999, Math.round(quantity) || 1)),
      author: this.me, createdAt: new Date().toISOString(),
    };
    return this.write(`Add ${filePath} to ${assembly}`, (b) => ({
      put: [linkItem(link)],
      remove: b.links.filter((l) => l.assembly === assembly && l.path === filePath).map((l) => `links/${l.id}.json`),
    })).then(() => link);
  }

  removeLink(id: string): Promise<void> {
    return this.write('Remove an added file', (b) => ({ put: [], remove: b.links.some((l) => l.id === id) ? [`links/${id}.json`] : [] }));
  }

  /** Stops reporting the missing file `name` in `assembly`. */
  ignoreReference(assembly: string, name: string): Promise<void> {
    const item: IgnoredReference = { id: newId(), assembly, name, author: this.me, createdAt: new Date().toISOString() };
    return this.write(`Ignore missing ${name} in ${assembly}`, (b) =>
      b.ignores.some((g) => g.assembly === assembly && g.name.toLowerCase() === name.toLowerCase())
        ? { put: [], remove: [] }
        : { put: [{ file: `ignores/${item.id}.json`, data: item }], remove: [] });
  }

  unignoreReference(id: string): Promise<void> {
    return this.write('Report a missing file again', (b) => ({ put: [], remove: b.ignores.some((g) => g.id === id) ? [`ignores/${id}.json`] : [] }));
  }

  // ----- Vault check: hidden issues -----

  /** Hides an issue of the vault check for everyone, with a reason. Replaces an earlier one for the same issue. */
  dismissIssue(key: string, reason: string): Promise<DismissedIssue> {
    const k = key.trim();
    const why = reason.trim();
    if (!k || !why) return Promise.reject(new NotesError('empty'));
    const item: DismissedIssue = { id: newId(), key: k.slice(0, 1000), reason: why.slice(0, 1000), author: this.me, createdAt: new Date().toISOString() };
    return this.write('Hide an issue of the vault check', (b) => ({
      put: [{ file: `dismissed/${item.id}.json`, data: item }],
      remove: b.dismissed.filter((d) => d.key === item.key).map((d) => `dismissed/${d.id}.json`),
    })).then(() => item);
  }

  /** Shows a hidden issue again. Anyone with the vault may do this. */
  undismissIssue(id: string): Promise<void> {
    return this.write('Show an issue of the vault check again', (b) => ({ put: [], remove: b.dismissed.some((d) => d.id === id) ? [`dismissed/${id}.json`] : [] }));
  }

  // ----- File summaries -----

  /** Blobs that have a summary on the server. `refresh` = download the newest board first. */
  async summaryBlobs(refresh = true): Promise<Set<string>> {
    if (refresh) {
      try {
        await this.fetch();
      } catch {
        // Offline: use the last download.
      }
    }
    const head = await this.head();
    if (!head) return new Set();
    const r = await this.run(['ls-tree', '--name-only', head, 'summaries/'], { allowFail: true });
    const out = new Set<string>();
    for (const f of r.stdout.split('\n')) {
      const m = f.match(/^summaries\/([0-9a-f]+)\.json$/);
      if (m) out.add(m[1]);
    }
    return out;
  }

  /** The summaries of these blobs that exist (from the last download; see summaryBlobs). */
  async readSummaries(blobs: string[]): Promise<Map<string, FileSummary>> {
    const out = new Map<string, FileSummary>();
    const head = await this.head();
    const list = blobs.filter((b) => BLOB.test(b));
    if (!head || !list.length) return out;
    const r = await this.run(['cat-file', '--batch'], { input: list.map((b) => `${head}:summaries/${b}.json`).join('\n') + '\n' });
    // parseBatch skips missing ones, so match them up by reading the headers again.
    const buf = Buffer.from(r.stdout, 'utf8');
    let i = 0;
    for (const b of list) {
      const nl = buf.indexOf(10, i);
      if (nl < 0) break;
      const header = buf.subarray(i, nl).toString('utf8').split(' ');
      i = nl + 1;
      if (header[1] !== 'blob') continue;
      const size = Number(header[2]);
      const text = buf.subarray(i, i + size).toString('utf8');
      i += size + 1;
      try {
        const v = JSON.parse(text) as unknown;
        if (isSummary(v)) out.set(b, v);
      } catch {
        // A damaged summary is skipped.
      }
    }
    return out;
  }

  /**
   * Uploads summaries. Ones already on the server are left as they are, except assemblies, which
   * are only sent to replace a summary from an older version (see `SUMMARY_VERSION`).
   */
  putSummaries(items: Map<string, FileSummary>): Promise<void> {
    const list = [...items].filter(([b]) => BLOB.test(b));
    if (!list.length) return Promise.resolve();
    return this.write(`Add file summaries (${list.length})`, () => ({
      put: list.map(([b, data]) => ({ file: `summaries/${b}.json`, data })),
      remove: [],
    }), async (parent) => {
      if (!parent) return list.length;
      const have = await this.summaryBlobs(false);
      return list.filter(([b, d]) => !have.has(b) || d.kind === 'assembly').length;
    });
  }

  // ----- Settings -----

  setSettings(patch: Partial<BoardSettings>): Promise<void> {
    return this.write('Change vault settings', (b) => ({
      put: [{ file: SETTINGS_FILE, data: { ...b.settings, ...patch } }],
      remove: [],
    }));
  }

  /**
   * Chooses where the vault's file contents live, for everyone (only admins should be offered
   * this). Copy the existing objects to Drive before switching (see copyObjectsToDrive).
   */
  setStorage(storage: StorageSetting): Promise<void> {
    if (!isStorageSetting(storage)) return Promise.reject(new NotesError('empty'));
    const data: StorageSetting = { ...storage, setBy: this.me, setAt: new Date().toISOString() };
    return this.write(storage.kind === 'google-drive' ? 'Store files in Google Drive' : 'Store files with GitHub LFS', () => ({
      put: [{ file: STORAGE_FILE, data }],
      remove: [],
    }));
  }

  /** Applies a change on top of the newest board and uploads it; retries if someone was faster. */
  private write(message: string, change: (current: Omit<Board, 'offline'>) => Change_, needed?: (parent: string | null) => Promise<number>): Promise<void> {
    const job = this.queue.then(async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await this.fetch();
        const parent = await this.head();
        if (needed && (await needed(parent)) === 0) return;
        const { put, remove } = change(await this.read(parent));
        if (put.length === 0 && remove.length === 0) return;
        const commit = await this.commit(parent, put, remove, message);
        const r = await this.run(['push', '--no-verify', 'origin', `${commit}:refs/heads/${NOTES_BRANCH}`], { allowFail: true });
        if (r.exitCode === 0) {
          await this.run(['update-ref', REMOTE_REF, commit]);
          return;
        }
        if (!/non-fast-forward|fetch first|rejected|stale info/i.test(r.stderr)) throw new Error(r.stderr.trim() || 'git push failed');
      }
      throw new NotesError('conflict');
    });
    this.queue = job.catch(() => undefined);
    return job;
  }

  private async commit(parent: string | null, put: Item[], remove: string[], message: string): Promise<string> {
    const index = path.join(this.gitDir, `minivault-notes-index-${crypto.randomBytes(4).toString('hex')}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      await this.run(parent ? ['read-tree', parent] : ['read-tree', '--empty'], { env });
      for (const item of put) {
        const sha = (await this.run(['hash-object', '-w', '--stdin'], { input: JSON.stringify(item.data, null, 2) + '\n' })).stdout.trim();
        await this.run(['update-index', '--add', '--cacheinfo', `100644,${sha},${item.file}`], { env });
      }
      for (const file of remove) await this.run(['update-index', '--force-remove', '--', file], { env });
      const tree = (await this.run(['write-tree'], { env })).stdout.trim();
      const args = ['commit-tree', tree, '-m', message];
      if (parent) args.push('-p', parent);
      return (await this.run(args)).stdout.trim();
    } finally {
      await fsp.rm(index, { force: true });
    }
  }
}

const noteItem = (n: Note): Item => ({ file: `notes/${n.id}.json`, data: n });
const reviewItem = (r: Review): Item => ({ file: `reviews/${r.id}.json`, data: r });
const changeItem = (c: Change): Item => ({ file: `changes/${c.id}.json`, data: c });
const linkItem = (l: StructureLink): Item => ({ file: `links/${l.id}.json`, data: l });
