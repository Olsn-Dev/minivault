// Fake Google Drive (the parts of the Drive v3 REST API MiniVault uses) for tests, in the style
// of fake-github.ts and lfs-server.ts. Files live in memory.
//
// Like the real Drive (a folder in "My Drive", not a shared drive):
// - a file is owned by the person who uploads it, and counts against THEIR quota
//   (15 GB each by default), even inside someone else's shared folder;
// - a user sees a file they own, or one in a folder shared with them (permissions);
// - with the drive.file scope (on by default, `driveFileScope`) an app sees only the files it
//   created for that user, plus folders the user picked for the app (Google Picker) and,
//   as ASSUMED here, everything inside them. That assumption is an open question, see
//   docs/drive-storage.md; `pickFolder` stands in for the Picker.
// Tokens: "Bearer gtok-<login>".
//
// Also a fake Google OAuth server (device flow and refresh) at the same address:
// POST /device/code, POST /token. Approve a pending code with drive.approve(userCode, login),
// or by hand on the page GET /device (for `npm run dev`).

import http from 'node:http';
import type { AddressInfo } from 'node:net';

export const GB = 1024 ** 3;
export const googleTokenFor = (login: string) => `gtok-${login}`;

export interface FakeDriveFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  owner: string;
  data: Buffer;
  trashed: boolean;
  appProperties?: Record<string, string>;
  /** login -> role */
  permissions: Map<string, 'reader' | 'writer' | 'owner'>;
}

interface UploadSession {
  id: string;
  owner: string;
  meta: { name: string; parents: string[]; mimeType?: string; appProperties?: Record<string, string> };
  size: number;
  received: Buffer[];
  bytes: number;
}

export interface FakeDrive {
  url: string;
  files: Map<string, FakeDriveFile>;
  /** Quota limit per login (bytes). */
  limits: Map<string, number>;
  /** Apply drive.file rules (see top of file). */
  driveFileScope: boolean;
  /** Every request as "METHOD path" (for asserting what was called). */
  log: string[];
  /** Drop the connection on the next upload chunk after this many chunks (once). */
  dropChunkAfter: number | null;
  /** The client secret the fake OAuth server accepts. */
  clientSecret: string;
  approve(userCode: string, login: string): void;
  deny(userCode: string): void;
  /** Makes every refresh token stop working (like a revoked sign-in). */
  revokeAll(): void;
  usage(login: string): number;
  /** The user picks this folder for MiniVault in Google Picker. */
  pickFolder(login: string, folderId: string): void;
  /** Objects (name = oid) in a folder. */
  objectsIn(folderId: string): FakeDriveFile[];
  close(): Promise<void>;
}

const FOLDER = 'application/vnd.google-apps.folder';

export async function startFakeDrive(opts: {
  users: { login: string; email: string; name?: string }[];
  limit?: number;
  clientId?: string;
  clientSecret?: string;
  /** Seconds between token polls the device flow asks for. */
  interval?: number;
}): Promise<FakeDrive> {
  const clientId = opts.clientId ?? 'fake-google-client';
  const clientSecret = opts.clientSecret ?? 'fake-google-secret';
  const pending: { deviceCode: string; userCode: string; login?: string; denied?: boolean }[] = [];
  /** refresh token -> login */
  const refreshTokens = new Map<string, string>();
  let codes = 0;
  const files = new Map<string, FakeDriveFile>();
  const sessions = new Map<string, UploadSession>();
  const limits = new Map(opts.users.map((u) => [u.login, opts.limit ?? 15 * GB]));
  /** login -> file ids the app may see for that user (drive.file). */
  const appGrants = new Map<string, Set<string>>();
  const log: string[] = [];
  const state = { driveFileScope: true, dropChunkAfter: null as number | null, chunks: 0 };
  let next = 1;
  const newId = (p: string) => `${p}${(next++).toString(36).padStart(6, '0')}`;

  const grant = (login: string, id: string) => {
    if (!appGrants.has(login)) appGrants.set(login, new Set());
    appGrants.get(login)!.add(id);
  };
  const usage = (login: string) => [...files.values()].filter((f) => f.owner === login && !f.trashed).reduce((n, f) => n + f.data.length, 0);
  const ancestors = (f: FakeDriveFile): FakeDriveFile[] => {
    const out: FakeDriveFile[] = [];
    let cur = f.parents.map((p) => files.get(p)).filter((x): x is FakeDriveFile => !!x);
    while (cur.length) {
      out.push(...cur);
      cur = cur.flatMap((c) => c.parents.map((p) => files.get(p)).filter((x): x is FakeDriveFile => !!x));
    }
    return out;
  };
  const role = (login: string, f: FakeDriveFile): 'reader' | 'writer' | 'owner' | null => {
    if (f.owner === login) return 'owner';
    for (const x of [f, ...ancestors(f)]) {
      const r = x.permissions.get(login);
      if (r) return r;
      if (x.owner === login) return 'writer'; // the folder's owner sees what others put in it
    }
    return null;
  };
  /** What the app can see for this user: Drive access, then drive.file on top. */
  const visible = (login: string, f: FakeDriveFile, need: 'read' | 'write' = 'read') => {
    const r = role(login, f);
    if (!r || (need === 'write' && r === 'reader')) return false;
    if (!state.driveFileScope) return true;
    const g = appGrants.get(login);
    return !!g && [f, ...ancestors(f)].some((x) => g.has(x.id));
  };
  const fileJson = (f: FakeDriveFile) => ({
    kind: 'drive#file', id: f.id, name: f.name, mimeType: f.mimeType, parents: f.parents, size: String(f.data.length),
    owners: [{ emailAddress: opts.users.find((u) => u.login === f.owner)?.email }],
  });

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url ?? '/', 'http://x');
    log.push(`${req.method} ${url.pathname}`);
    const json = (status: number, obj: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(obj));
    };
    const error = (status: number, reason: string, message: string) =>
      json(status, { error: { code: status, message, errors: [{ reason, message }] } });

    const finish = (s: UploadSession) => {
      sessions.delete(s.id);
      if (usage(s.owner) + s.size > limits.get(s.owner)!) return error(403, 'storageQuotaExceeded', 'The user\'s Drive storage quota has been exceeded.');
      const f: FakeDriveFile = {
        id: newId('f'), name: s.meta.name, mimeType: s.meta.mimeType ?? 'application/octet-stream', parents: s.meta.parents,
        owner: s.owner, data: Buffer.concat(s.received), trashed: false, appProperties: s.meta.appProperties, permissions: new Map(),
      };
      files.set(f.id, f);
      grant(s.owner, f.id);
      return json(200, fileJson(f));
    };

    // ----- OAuth (no bearer token) -----
    const form = () => Object.fromEntries(new URLSearchParams(body.toString()));
    if (req.method === 'POST' && url.pathname === '/device/code') {
      const f = form();
      if (f.client_id !== clientId) return json(401, { error: 'invalid_client', error_description: 'The OAuth client was not found.' });
      if (f.scope !== 'https://www.googleapis.com/auth/drive.file') return json(400, { error: 'invalid_scope' });
      codes++;
      const entry = { deviceCode: `gdev-${codes}`, userCode: `GGGG-${1000 + codes}` };
      pending.push(entry);
      return json(200, {
        device_code: entry.deviceCode, user_code: entry.userCode, verification_url: `http://${req.headers.host}/device`,
        expires_in: 1800, interval: opts.interval ?? 1,
      });
    }
    if (req.method === 'POST' && url.pathname === '/token') {
      const f = form();
      if (f.client_id !== clientId || f.client_secret !== clientSecret) return json(401, { error: 'invalid_client', error_description: 'Unauthorized' });
      const issue = (login: string, refresh?: string) => {
        const r = refresh ?? `grt-${login}-${++codes}`;
        refreshTokens.set(r, login);
        return json(200, {
          access_token: googleTokenFor(login), expires_in: 3599, token_type: 'Bearer',
          scope: 'https://www.googleapis.com/auth/drive.file', ...(refresh ? {} : { refresh_token: r }),
        });
      };
      if (f.grant_type === 'refresh_token') {
        const login = refreshTokens.get(f.refresh_token);
        if (!login) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' });
        return issue(login, f.refresh_token);
      }
      if (f.grant_type === 'urn:ietf:params:oauth:grant-type:device_code') {
        const entry = pending.find((p) => p.deviceCode === f.device_code);
        if (!entry) return json(400, { error: 'expired_token' });
        if (entry.denied) return json(403, { error: 'access_denied' });
        if (!entry.login) return json(428, { error: 'authorization_pending' });
        pending.splice(pending.indexOf(entry), 1);
        return issue(entry.login);
      }
      return json(400, { error: 'unsupported_grant_type' });
    }
    if (req.method === 'GET' && url.pathname === '/device') {
      const esc = (x: string) => x.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
      const forms = pending.filter((p) => !p.login && !p.denied).map((p) =>
        `<form method="post" action="/fake/approve"><input type="hidden" name="userCode" value="${esc(p.userCode)}"><b>${esc(p.userCode)}</b> &nbsp; ` +
        opts.users.map((u) => `<button name="login" value="${esc(u.login)}">Allow as ${esc(u.email)}</button> `).join('') + '</form>').join('<br>');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end(`<!doctype html><title>Fake Google</title><body style="font:16px system-ui;margin:40px"><h1>Fake Google device sign-in</h1>${forms || '<p>No pending codes.</p>'}`);
    }
    if (req.method === 'POST' && url.pathname === '/fake/approve') {
      const f = form();
      const entry = pending.find((p) => p.userCode === f.userCode);
      if (entry) entry.login = f.login;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      return res.end('<!doctype html><body style="font:16px system-ui;margin:40px"><h1>Allowed</h1><p>Go back to MiniVault.</p>');
    }

    const token = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const login = opts.users.find((u) => googleTokenFor(u.login) === token)?.login;
    if (!login) return error(401, 'authError', 'Invalid Credentials');

    try {
      // ----- about -----
      if (req.method === 'GET' && url.pathname === '/drive/v3/about') {
        const u = opts.users.find((x) => x.login === login)!;
        return json(200, {
          user: { emailAddress: u.email, displayName: u.name ?? login },
          storageQuota: { limit: String(limits.get(login)), usage: String(usage(login)) },
        });
      }

      // ----- resumable upload: start -----
      if (req.method === 'POST' && url.pathname === '/upload/drive/v3/files' && url.searchParams.get('uploadType') === 'resumable') {
        const meta = JSON.parse(body.toString() || '{}') as UploadSession['meta'];
        const size = Number(req.headers['x-upload-content-length'] ?? NaN);
        if (!meta.name || !Number.isFinite(size)) return error(400, 'badRequest', 'name and X-Upload-Content-Length are required');
        for (const p of meta.parents ?? []) {
          const parent = files.get(p);
          if (!parent || !visible(login, parent, 'write')) return error(404, 'notFound', `File not found: ${p}.`);
        }
        if (usage(login) + size > limits.get(login)!) {
          return error(403, 'storageQuotaExceeded', 'The user\'s Drive storage quota has been exceeded.');
        }
        const id = newId('up');
        sessions.set(id, { id, owner: login, meta: { ...meta, parents: meta.parents ?? [] }, size, received: [], bytes: 0 });
        res.writeHead(200, { Location: `http://${req.headers.host}/upload/drive/v3/files?uploadType=resumable&upload_id=${id}` });
        return res.end();
      }

      // ----- resumable upload: chunks -----
      if (req.method === 'PUT' && url.pathname === '/upload/drive/v3/files') {
        const s = sessions.get(url.searchParams.get('upload_id') ?? '');
        if (!s || s.owner !== login) return error(404, 'notFound', 'Upload session not found.');
        const range = String(req.headers['content-range'] ?? '');
        const status = () => {
          res.writeHead(308, s.bytes > 0 ? { Range: `bytes=0-${s.bytes - 1}` } : {});
          res.end();
        };
        const query = range.match(/^bytes \*\/(\d+)$/);
        if (query && body.length === 0) {
          if (s.size === 0 || s.bytes === s.size) return finish(s);
          return status();
        }
        const m = range.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
        if (!m) return error(400, 'badRequest', 'Bad Content-Range');
        const [start, end] = [Number(m[1]), Number(m[2])];
        if (start !== s.bytes || end - start + 1 !== body.length) return error(400, 'badRequest', 'Unexpected byte range');
        if (state.dropChunkAfter !== null && state.chunks++ >= state.dropChunkAfter) {
          // The chunk arrived, but the connection dies before the answer (a flaky network).
          state.dropChunkAfter = null;
          s.received.push(body);
          s.bytes += body.length;
          req.socket.destroy();
          return;
        }
        s.received.push(body);
        s.bytes += body.length;
        if (s.bytes < s.size) return status();
        return finish(s);
      }

      // ----- files.create (metadata only, e.g. a folder) -----
      if (req.method === 'POST' && url.pathname === '/drive/v3/files') {
        const meta = JSON.parse(body.toString() || '{}') as { name: string; mimeType?: string; parents?: string[] };
        const f: FakeDriveFile = {
          id: newId('d'), name: meta.name, mimeType: meta.mimeType ?? 'application/octet-stream', parents: meta.parents ?? [],
          owner: login, data: Buffer.alloc(0), trashed: false, permissions: new Map(),
        };
        files.set(f.id, f);
        grant(login, f.id);
        return json(200, fileJson(f));
      }

      // ----- files.list -----
      if (req.method === 'GET' && url.pathname === '/drive/v3/files') {
        const q = url.searchParams.get('q') ?? '';
        const parent = q.match(/'([^']+)' in parents/)?.[1];
        const name = q.match(/name = '([^']+)'/)?.[1];
        const notTrashed = /trashed = false/.test(q);
        const list = [...files.values()].filter((f) =>
          (!parent || f.parents.includes(parent)) && (!name || f.name === name) && (!notTrashed || !f.trashed) && visible(login, f));
        return json(200, { files: list.map(fileJson) });
      }

      // ----- permissions.create -----
      const perm = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)\/permissions$/);
      if (perm && req.method === 'POST') {
        const f = files.get(perm[1]);
        if (!f || !visible(login, f)) return error(404, 'notFound', `File not found: ${perm[1]}.`);
        if (role(login, f) !== 'owner' && role(login, f) !== 'writer') return error(403, 'insufficientFilePermissions', 'The user does not have sufficient permissions for this file.');
        const p = JSON.parse(body.toString()) as { type: string; role: 'reader' | 'writer'; emailAddress: string };
        const who = opts.users.find((u) => u.email === p.emailAddress);
        if (!who) return error(400, 'invalid', 'Unknown user');
        f.permissions.set(who.login, p.role);
        return json(200, { kind: 'drive#permission', type: p.type, role: p.role, emailAddress: p.emailAddress });
      }

      // ----- files.get (metadata or alt=media) -----
      const get = url.pathname.match(/^\/drive\/v3\/files\/([^/]+)$/);
      if (get && req.method === 'GET') {
        const f = files.get(get[1]);
        if (!f || !visible(login, f)) return error(404, 'notFound', `File not found: ${get[1]}.`);
        if (url.searchParams.get('alt') === 'media') {
          res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': String(f.data.length) });
          return res.end(f.data);
        }
        return json(200, fileJson(f));
      }

      error(404, 'notFound', `unknown route ${req.method} ${url.pathname}`);
    } catch (e) {
      error(500, 'backendError', String(e));
    }
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}`,
    files,
    limits,
    log,
    get driveFileScope() {
      return state.driveFileScope;
    },
    set driveFileScope(v) {
      state.driveFileScope = v;
    },
    get dropChunkAfter() {
      return state.dropChunkAfter;
    },
    set dropChunkAfter(v) {
      state.dropChunkAfter = v;
      state.chunks = 0;
    },
    clientSecret,
    approve: (userCode, login) => {
      const e = pending.find((p) => p.userCode === userCode);
      if (e) e.login = login;
    },
    deny: (userCode) => {
      const e = pending.find((p) => p.userCode === userCode);
      if (e) e.denied = true;
    },
    revokeAll: () => refreshTokens.clear(),
    usage,
    pickFolder: (l, id) => grant(l, id),
    objectsIn: (id) => [...files.values()].filter((f) => f.parents.includes(id) && f.mimeType !== FOLDER && !f.trashed),
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
}
