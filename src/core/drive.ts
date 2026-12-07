// Google Drive storage for file contents (MiniVault 2.0 prototype, see docs/drive-storage.md).
//
// Git LFS objects are stored in one Drive folder per vault, one Drive file per object, named
// by the object's SHA-256 (its LFS oid). GitHub keeps history, locks, the board and access;
// only the large file contents move to Drive, so they count against the free 15 GB of the
// person who uploads them instead of the GitHub LFS quota.
//
// Only the Drive v3 REST API is used, with plain fetch, so no Google library is bundled.
// No Electron imports here: the transfer agent (drive-agent.ts) runs this with plain Node or
// with Electron as Node.
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

export const DRIVE_API = 'https://www.googleapis.com';
/** Only files MiniVault creates itself (or that the user picks), so Google's app review stays free. */
export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
/** Upload chunks must be a multiple of 256 KiB. */
export const CHUNK_UNIT = 256 * 1024;
export const DEFAULT_CHUNK = 32 * CHUNK_UNIT; // 8 MiB
const FOLDER_MIME = 'application/vnd.google-apps.folder';
const OID = /^[0-9a-f]{64}$/;

/** The vault-wide choice of where file contents live (storage.json on the board branch). */
export interface StorageSetting {
  kind: 'github-lfs' | 'google-drive';
  /** Drive folder that holds the objects (kind google-drive). */
  folderId?: string;
  /** Who made the choice, and when. */
  setBy?: string;
  setAt?: string;
}

export function isStorageSetting(v: unknown): v is StorageSetting {
  const s = v as StorageSetting;
  if (!s || (s.kind !== 'github-lfs' && s.kind !== 'google-drive')) return false;
  return s.kind === 'github-lfs' || (typeof s.folderId === 'string' && /^[A-Za-z0-9_-]{1,200}$/.test(s.folderId));
}

/** What the transfer agent needs; written to .git/minivault-drive.json by the vault. */
export interface DriveAgentConfig {
  folderId: string;
  /** Tests point this at the fake Drive. */
  apiBase?: string;
  /**
   * File holding the Google access token as JSON {"accessToken": "...", "expiresAt": ms}.
   * The app keeps it fresh; the agent only reads it (and reads it again after a 401).
   */
  tokenFile: string;
  /** Bytes per upload request (a multiple of 256 KiB). */
  chunkSize?: number;
}

export type DriveErrorCode = 'unauthorized' | 'notFound' | 'quota' | 'forbidden' | 'network' | 'corrupt' | 'other';

export class DriveError extends Error {
  readonly code: DriveErrorCode;
  readonly status: number;
  constructor(code: DriveErrorCode, message: string, status = 0) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

export interface DriveFile {
  id: string;
  name: string;
  size?: string;
}

export interface DriveQuota {
  /** Bytes; absent for accounts without a limit. */
  limit?: number;
  usage: number;
}

export type Progress = (bytesSoFar: number, bytesSinceLast: number) => void;

/** Reads the access token from a file (see DriveAgentConfig.tokenFile). */
export function tokenFromFile(file: string): () => Promise<string> {
  return async () => {
    let t: { accessToken?: string };
    try {
      t = JSON.parse(await fsp.readFile(file, 'utf8')) as { accessToken?: string };
    } catch {
      throw new DriveError('unauthorized', 'Not signed in to Google (no token).');
    }
    if (!t.accessToken) throw new DriveError('unauthorized', 'Not signed in to Google (empty token).');
    return t.accessToken;
  };
}

export class DriveClient {
  private readonly base: string;
  private readonly getToken: () => Promise<string>;
  private readonly chunkSize: number;
  private token: string | null = null;

  constructor(opts: { apiBase?: string; token: () => Promise<string>; chunkSize?: number }) {
    this.base = (opts.apiBase ?? DRIVE_API).replace(/\/+$/, '');
    this.getToken = opts.token;
    const c = opts.chunkSize ?? DEFAULT_CHUNK;
    this.chunkSize = Math.max(CHUNK_UNIT, Math.floor(c / CHUNK_UNIT) * CHUNK_UNIT);
  }

  /** A request with the token; after a 401 the token is read once more (the app may have renewed it). */
  private async request(url: string, init: RequestInit = {}, retryAuth = true): Promise<Response> {
    this.token ??= await this.getToken();
    const headers = new Headers(init.headers);
    headers.set('Authorization', `Bearer ${this.token}`);
    let res: Response;
    try {
      res = await fetch(url.startsWith('http') ? url : this.base + url, { ...init, headers });
    } catch (e) {
      throw new DriveError('network', `Could not reach Google Drive: ${(e as Error).message}`);
    }
    if (res.status === 401 && retryAuth) {
      await res.body?.cancel();
      this.token = null;
      return this.request(url, init, false);
    }
    return res;
  }

  private async fail(res: Response, what: string): Promise<never> {
    let reason = '';
    let message = '';
    try {
      const body = (await res.json()) as { error?: { message?: string; errors?: { reason?: string }[] } };
      message = body.error?.message ?? '';
      reason = body.error?.errors?.[0]?.reason ?? '';
    } catch {
      // not JSON
    }
    const code: DriveErrorCode =
      res.status === 401 ? 'unauthorized'
      : res.status === 404 ? 'notFound'
      : /storageQuotaExceeded|quotaExceeded/.test(reason) ? 'quota'
      : res.status === 403 ? 'forbidden'
      : res.status >= 500 ? 'network'
      : 'other';
    throw new DriveError(code, `${what}: ${message || `HTTP ${res.status}`}`, res.status);
  }

  private async json<T>(res: Response, what: string): Promise<T> {
    if (!res.ok) await this.fail(res, what);
    return (await res.json()) as T;
  }

  // ----- Folders, quota, sharing -----

  async createFolder(name: string, parent?: string): Promise<DriveFile> {
    const res = await this.request('/drive/v3/files?fields=id,name', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: FOLDER_MIME, ...(parent ? { parents: [parent] } : {}) }),
    });
    return this.json(res, 'Could not create the Drive folder');
  }

  /** Gives a team member access to the folder (they can then add and read objects). */
  async share(folderId: string, email: string, role: 'writer' | 'reader' = 'writer'): Promise<void> {
    const res = await this.request(`/drive/v3/files/${encodeURIComponent(folderId)}/permissions?sendNotificationEmail=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'user', role, emailAddress: email }),
    });
    await this.json(res, 'Could not share the Drive folder');
  }

  /** The signed-in Google account (works with the drive.file scope). */
  async me(): Promise<{ email: string; name: string }> {
    const res = await this.request('/drive/v3/about?fields=user(emailAddress,displayName)');
    const body = await this.json<{ user: { emailAddress?: string; displayName?: string } }>(res, 'Could not read the Google account');
    return { email: body.user.emailAddress ?? '', name: body.user.displayName ?? '' };
  }

  async quota(): Promise<DriveQuota> {
    const res = await this.request('/drive/v3/about?fields=storageQuota');
    const body = await this.json<{ storageQuota: { limit?: string; usage?: string } }>(res, 'Could not read the Drive quota');
    const q = body.storageQuota;
    return { ...(q.limit ? { limit: Number(q.limit) } : {}), usage: Number(q.usage ?? 0) };
  }

  // ----- Objects -----

  /** The Drive file that holds this LFS object, or null. */
  async find(folderId: string, oid: string): Promise<DriveFile | null> {
    if (!OID.test(oid)) throw new DriveError('other', `Not an LFS object id: ${oid}`);
    const q = `'${folderId.replace(/['\\]/g, '')}' in parents and name = '${oid}' and trashed = false`;
    const res = await this.request(
      `/drive/v3/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent('files(id,name,size)')}&pageSize=10&supportsAllDrives=true&includeItemsFromAllDrives=true&spaces=drive`,
    );
    const body = await this.json<{ files: DriveFile[] }>(res, 'Could not search the Drive folder');
    return body.files[0] ?? null;
  }

  /** Every object in the folder (name = oid). */
  async listObjects(folderId: string): Promise<Map<string, DriveFile>> {
    const out = new Map<string, DriveFile>();
    let page = '';
    const q = `'${folderId.replace(/['\\]/g, '')}' in parents and trashed = false`;
    do {
      const res = await this.request(
        `/drive/v3/files?q=${encodeURIComponent(q)}&fields=${encodeURIComponent('nextPageToken,files(id,name,size)')}&pageSize=1000${page ? `&pageToken=${encodeURIComponent(page)}` : ''}`,
      );
      const body = await this.json<{ files: DriveFile[]; nextPageToken?: string }>(res, 'Could not list the Drive folder');
      for (const f of body.files) if (OID.test(f.name) && !out.has(f.name)) out.set(f.name, f);
      page = body.nextPageToken ?? '';
    } while (page);
    return out;
  }

  /**
   * Uploads a local file as object `oid` with a resumable upload, in chunks. Skipped when the
   * folder already has it (someone else uploaded the same content). Returns false when skipped.
   */
  async upload(folderId: string, oid: string, file: string, size: number, progress?: Progress): Promise<boolean> {
    if (await this.find(folderId, oid)) {
      progress?.(size, size);
      return false;
    }
    const start = await this.request('/upload/drive/v3/files?uploadType=resumable&fields=id,name,size&supportsAllDrives=true', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': 'application/octet-stream',
        'X-Upload-Content-Length': String(size),
      },
      body: JSON.stringify({ name: oid, parents: [folderId], mimeType: 'application/octet-stream', appProperties: { minivault: 'lfs-object' } }),
    });
    if (!start.ok) await this.fail(start, 'Could not start the upload to Google Drive');
    await start.body?.cancel();
    const session = start.headers.get('location');
    if (!session) throw new DriveError('other', 'Google Drive did not return an upload address.');

    if (size === 0) {
      const res = await this.request(session, { method: 'PUT', headers: { 'Content-Range': 'bytes */0' }, body: new Uint8Array(0) });
      await this.json(res, 'Upload to Google Drive failed');
      return true;
    }
    const fh = await fsp.open(file, 'r');
    try {
      let offset = 0;
      let failures = 0;
      while (offset < size) {
        const len = Math.min(this.chunkSize, size - offset);
        const buf = Buffer.alloc(len);
        await fh.read(buf, 0, len, offset);
        let res: Response;
        try {
          res = await this.request(session, {
            method: 'PUT',
            headers: { 'Content-Range': `bytes ${offset}-${offset + len - 1}/${size}` },
            body: buf,
          });
        } catch (e) {
          if (!(e instanceof DriveError) || e.code !== 'network' || ++failures > 3) throw e;
          offset = await this.resumeOffset(session, size); // ask Drive how much arrived, go on from there
          continue;
        }
        if (res.status === 308) {
          await res.body?.cancel();
          const next = rangeEnd(res.headers.get('range'));
          progress?.(next, next - offset);
          offset = next;
          continue;
        }
        if (res.status >= 500 && ++failures <= 3) {
          await res.body?.cancel();
          offset = await this.resumeOffset(session, size);
          continue;
        }
        await this.json(res, 'Upload to Google Drive failed');
        progress?.(size, size - offset);
        return true;
      }
      return true;
    } finally {
      await fh.close();
    }
  }

  /** How many bytes of an interrupted upload Drive has (after a dropped connection or a 5xx). */
  private async resumeOffset(session: string, size: number): Promise<number> {
    const res = await this.request(session, { method: 'PUT', headers: { 'Content-Range': `bytes */${size}` }, body: new Uint8Array(0) });
    await res.body?.cancel();
    if (res.status === 308) return rangeEnd(res.headers.get('range'));
    if (res.ok) return size;
    throw new DriveError(res.status === 404 ? 'notFound' : 'network', `The upload to Google Drive was lost (HTTP ${res.status}).`, res.status);
  }

  /**
   * Downloads object `oid` into `dest` and checks its SHA-256. Throws DriveError 'notFound'
   * when the folder does not have it, 'corrupt' when the content does not match.
   */
  async download(folderId: string, oid: string, dest: string, progress?: Progress): Promise<void> {
    const f = await this.find(folderId, oid);
    if (!f) {
      throw new DriveError(
        'notFound',
        `MiniVault: object ${oid} is not in the vault's Google Drive folder. The person who checked it in may not have finished uploading, or it was deleted from Drive.`,
        404,
      );
    }
    const res = await this.request(`/drive/v3/files/${encodeURIComponent(f.id)}?alt=media&supportsAllDrives=true`);
    if (!res.ok) await this.fail(res, `Could not download object ${oid} from Google Drive`);
    const hash = crypto.createHash('sha256');
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const out = fs.createWriteStream(dest);
    let total = 0;
    try {
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        hash.update(chunk);
        total += chunk.length;
        if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
        progress?.(total, chunk.length);
      }
    } finally {
      await new Promise<void>((r, j) => out.end((e?: Error | null) => (e ? j(e) : r())));
    }
    if (hash.digest('hex') !== oid) {
      await fsp.rm(dest, { force: true });
      throw new DriveError('corrupt', `MiniVault: object ${oid} in Google Drive is damaged (its content does not match).`);
    }
  }
}

/** Web address of a Drive folder, to open it in the browser. */
export const folderUrl = (folderId: string) => `https://drive.google.com/drive/folders/${encodeURIComponent(folderId)}`;

/**
 * Agent error texts that MiniVault turns into its own messages (see vault.ts). The agent
 * starts its error messages with these, and Git LFS passes them on in its output.
 */
export const AGENT_ERRORS = {
  missing: 'MiniVault: object ',
  notSignedIn: 'MiniVault: not signed in to Google',
  full: 'MiniVault: Google Drive is full',
} as const;

/** "bytes=0-1234" -> 1235; no header -> 0 (nothing arrived). */
function rangeEnd(range: string | null): number {
  const m = range?.match(/-(\d+)$/);
  return m ? Number(m[1]) + 1 : 0;
}

// ----- Migration -----

/** Every LFS object stored in this repository's .git/lfs/objects, with its size. */
export async function localObjects(gitDir: string): Promise<{ oid: string; file: string; size: number }[]> {
  const root = path.join(gitDir, 'lfs', 'objects');
  const entries = await fsp.readdir(root, { withFileTypes: true, recursive: true }).catch(() => []);
  const out: { oid: string; file: string; size: number }[] = [];
  for (const e of entries) {
    if (!e.isFile() || !OID.test(e.name)) continue;
    const file = path.join(e.parentPath, e.name);
    out.push({ oid: e.name, file, size: (await fsp.stat(file)).size });
  }
  return out;
}

/**
 * Copies LFS objects that are on this computer to the Drive folder (those already there are
 * skipped). The caller first downloads every object from GitHub LFS (git lfs fetch --all).
 */
export async function copyObjectsToDrive(
  client: DriveClient,
  folderId: string,
  objects: { oid: string; file: string; size: number }[],
  onProgress?: (done: number, total: number) => void,
): Promise<{ uploaded: number; skipped: number }> {
  const have = await client.listObjects(folderId);
  let uploaded = 0;
  let skipped = 0;
  let done = 0;
  for (const o of objects) {
    if (have.has(o.oid)) skipped++;
    else if (await client.upload(folderId, o.oid, o.file, o.size)) uploaded++;
    else skipped++;
    onProgress?.(++done, objects.length);
  }
  return { uploaded, skipped };
}

// ----- Running the agent -----

export const AGENT_NAME = 'minivault-drive';

/**
 * How Git LFS starts the transfer agent: the Node that runs MiniVault (Electron runs as Node
 * when ELECTRON_RUN_AS_NODE=1, which git.ts sets) with drive-agent.ts (tests, development) or
 * dist/drive-agent.mjs (the built app, next to main.mjs).
 */
export function driveAgentCommand(): { path: string; script: string } {
  const here = import.meta.url;
  const script = new URL(here.endsWith('.ts') ? './drive-agent.ts' : './drive-agent.mjs', here);
  let file = decodeURIComponent(script.pathname);
  if (/^\/[A-Za-z]:/.test(file)) file = file.slice(1); // Windows: /C:/... -> C:/...
  return { path: process.execPath, script: file };
}
