// Comments and to-dos on files, shared with everyone who has the vault.
//
// They live on a separate branch (minivault-notes) as one small JSON file per comment, so:
// - they never show up among the files, and never mix with check-ins or revisions;
// - two people commenting at the same time never conflict (each writes its own file);
// - they work in vaults that download only some folders.
// The branch is written with Git plumbing and a temporary index, so the working folder and
// the vault's own index are never touched. No Electron imports here.
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import type { RunOptions, RunResult } from './git.ts';

export const NOTES_BRANCH = 'minivault-notes';
const REMOTE_REF = `refs/remotes/origin/${NOTES_BRANCH}`;
const DIR = 'notes';

export interface Note {
  id: string;
  /** Vault path of the file the comment is about. */
  path: string;
  author: string;
  createdAt: string;
  text: string;
  /** A to-do: shows in the To-do tab until it is marked done. */
  todo: boolean;
  done?: boolean;
  doneBy?: string;
  doneAt?: string;
}

export class NotesError extends Error {
  readonly key: 'notFound' | 'notYours' | 'empty' | 'conflict';
  constructor(key: NotesError['key']) {
    super(`notes: ${key}`);
    this.key = key;
  }
}

type Run = (args: string[], opts?: RunOptions) => Promise<RunResult>;
type Change = { put: Note[]; remove: string[] };

export function isNote(v: unknown): v is Note {
  const n = v as Note;
  return !!n && typeof n.id === 'string' && /^[a-z0-9-]+$/.test(n.id) && typeof n.path === 'string' && typeof n.author === 'string' &&
    typeof n.createdAt === 'string' && typeof n.text === 'string' && typeof n.todo === 'boolean';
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

  /** Downloads the newest comments. False when there are none on the server yet. */
  private async fetch(): Promise<boolean> {
    const r = await this.run(['fetch', '--no-tags', 'origin', `+refs/heads/${NOTES_BRANCH}:${REMOTE_REF}`], { allowFail: true });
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

  private async read(commit: string | null): Promise<Note[]> {
    if (!commit) return [];
    const ls = await this.run(['ls-tree', '-r', '--name-only', commit, '--', `${DIR}/`]);
    const files = ls.stdout.split('\n').filter((f) => f.endsWith('.json'));
    if (files.length === 0) return [];
    const out = await this.run(['cat-file', '--batch'], { input: files.map((f) => `${commit}:${f}`).join('\n') + '\n' });
    const notes: Note[] = [];
    for (const text of parseBatch(out.stdout)) {
      try {
        const n: unknown = JSON.parse(text);
        if (isNote(n)) notes.push(n);
      } catch {
        // A damaged comment is skipped, the others still show.
      }
    }
    return notes.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  /**
   * All comments, newest from the server. When the server cannot be reached, the copy from
   * the last time is returned with offline: true.
   */
  async list(): Promise<{ notes: Note[]; offline: boolean }> {
    let offline = false;
    try {
      await this.fetch();
    } catch {
      offline = true;
    }
    return { notes: await this.read(await this.head()), offline };
  }

  add(filePath: string, text: string, todo: boolean): Promise<Note> {
    const clean = text.trim();
    if (!clean) return Promise.reject(new NotesError('empty'));
    const note: Note = {
      id: `${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
      path: filePath,
      author: this.me,
      createdAt: new Date().toISOString(),
      text: clean.slice(0, 4000),
      todo,
    };
    return this.write(`Comment on ${filePath}`, () => ({ put: [note], remove: [] })).then(() => note);
  }

  /** Marks a to-do as done or not done. Anyone with the vault may do this. */
  setDone(id: string, done: boolean): Promise<void> {
    return this.write(done ? 'Mark to-do done' : 'Reopen to-do', (notes) => {
      const n = notes.find((x) => x.id === id);
      if (!n) throw new NotesError('notFound');
      const next: Note = { ...n, todo: true, done };
      if (done) Object.assign(next, { doneBy: this.me, doneAt: new Date().toISOString() });
      else {
        delete next.doneBy;
        delete next.doneAt;
      }
      return { put: [next], remove: [] };
    });
  }

  /** Deletes a comment. Only the person who wrote it can delete it. */
  remove(id: string): Promise<void> {
    return this.write('Delete comment', (notes) => {
      const n = notes.find((x) => x.id === id);
      if (!n) return { put: [], remove: [] };
      if (n.author !== this.me) throw new NotesError('notYours');
      return { put: [], remove: [id] };
    });
  }

  /** Applies a change on top of the newest comments and uploads it; retries if someone was faster. */
  private write(message: string, change: (current: Note[]) => Change): Promise<void> {
    const job = this.queue.then(async () => {
      for (let attempt = 0; attempt < 5; attempt++) {
        await this.fetch();
        const parent = await this.head();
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

  private async commit(parent: string | null, put: Note[], remove: string[], message: string): Promise<string> {
    const index = path.join(this.gitDir, `minivault-notes-index-${crypto.randomBytes(4).toString('hex')}`);
    const env = { GIT_INDEX_FILE: index };
    try {
      await this.run(parent ? ['read-tree', parent] : ['read-tree', '--empty'], { env });
      for (const n of put) {
        const sha = (await this.run(['hash-object', '-w', '--stdin'], { input: JSON.stringify(n, null, 2) + '\n' })).stdout.trim();
        await this.run(['update-index', '--add', '--cacheinfo', `100644,${sha},${DIR}/${n.id}.json`], { env });
      }
      for (const id of remove) await this.run(['update-index', '--force-remove', '--', `${DIR}/${id}.json`], { env });
      const tree = (await this.run(['write-tree'], { env })).stdout.trim();
      const args = ['commit-tree', tree, '-m', message];
      if (parent) args.push('-p', parent);
      return (await this.run(args)).stdout.trim();
    } finally {
      await fsp.rm(index, { force: true });
    }
  }
}
