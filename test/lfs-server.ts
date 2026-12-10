// Minimal Git LFS server (batch and locking API) for automated tests.
// Behaves like GitHub in the parts MiniVault uses, and can simulate network failures.

import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash } from 'node:crypto';

interface Lock {
  id: string;
  path: string;
  owner: { name: string };
  locked_at: string;
}

export interface LfsTestServer {
  url: string;
  close(): Promise<void>;
  /** Every upload (PUT) responds 500. */
  failUploads: boolean;
  /** Every unlock responds 503. */
  failUnlock: boolean;
  /** Refuse forced unlocks as GitHub does for the App's token (#5). */
  refuseForce: boolean;
  /** Every request responds 503. */
  offline: boolean;
  /**
   * The next this many lock requests drop the connection without an answer, like GitHub's
   * REFUSED_STREAM. With dropAfterLocking the lock is made first (the request reached the server).
   */
  dropLocks: number;
  dropAfterLocking: boolean;
  locks: Map<string, Lock>;
  objects: Map<string, Buffer>;
  /** How many batch (upload/download) requests arrived. */
  batchRequests: number;
}

const JSON_TYPE = 'application/vnd.git-lfs+json';

export async function startLfsServer(tokens: Record<string, string>): Promise<LfsTestServer> {
  const locks = new Map<string, Lock>(); // key = path
  const objects = new Map<string, Buffer>();
  let nextId = 1;

  const state = { failUploads: false, failUnlock: false, refuseForce: false, offline: false, batchRequests: 0, dropLocks: 0, dropAfterLocking: false };

  const server = http.createServer(async (req, res) => {
    const body = await readBody(req);
    const send = (status: number, obj?: unknown) => {
      res.writeHead(status, { 'Content-Type': JSON_TYPE });
      res.end(obj === undefined ? '' : JSON.stringify(obj));
    };

    if (state.offline) return send(503, { message: 'offline (test)' });

    const user = authUser(req.headers.authorization, tokens);
    if (!user) {
      res.writeHead(401, { 'Content-Type': JSON_TYPE, 'LFS-Authenticate': 'Basic realm="test"' });
      return res.end(JSON.stringify({ message: 'Authentication required' }));
    }

    const url = new URL(req.url ?? '/', 'http://x');
    const p = url.pathname.replace(/^.*\/info\/lfs/, '');

    try {
      if (req.method === 'POST' && p === '/objects/batch') {
        state.batchRequests++;
        const { operation, objects: objs } = JSON.parse(body.toString());
        const base = `http://${req.headers.host}${url.pathname.replace(/\/objects\/batch$/, '')}`;
        const out = objs.map((o: { oid: string; size: number }) => {
          if (operation === 'upload') {
            if (objects.has(o.oid)) return { oid: o.oid, size: o.size };
            return { oid: o.oid, size: o.size, actions: { upload: { href: `${base}/objects/${o.oid}` } } };
          }
          if (!objects.has(o.oid)) return { oid: o.oid, size: o.size, error: { code: 404, message: 'Not found' } };
          return { oid: o.oid, size: o.size, actions: { download: { href: `${base}/objects/${o.oid}` } } };
        });
        return send(200, { transfer: 'basic', objects: out });
      }

      const objMatch = p.match(/^\/objects\/([0-9a-f]{64})$/);
      if (objMatch) {
        const oid = objMatch[1];
        if (req.method === 'PUT') {
          if (state.failUploads) return send(500, { message: 'upload failed (test)' });
          if (createHash('sha256').update(body).digest('hex') !== oid) return send(422, { message: 'hash mismatch' });
          objects.set(oid, body);
          res.writeHead(200);
          return res.end();
        }
        if (req.method === 'GET') {
          const data = objects.get(oid);
          if (!data) return send(404, { message: 'Not found' });
          res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
          return res.end(data);
        }
      }

      if (p === '/locks' && req.method === 'POST') {
        const { path } = JSON.parse(body.toString());
        const existing = locks.get(path);
        if (state.dropLocks > 0) {
          state.dropLocks--;
          if (state.dropAfterLocking && !existing) locks.set(path, { id: String(nextId++), path, owner: { name: user }, locked_at: new Date().toISOString() });
          return req.socket.destroy();
        }
        if (existing) return send(409, { lock: existing, message: 'already created lock' });
        const lock: Lock = { id: String(nextId++), path, owner: { name: user }, locked_at: new Date().toISOString() };
        locks.set(path, lock);
        return send(201, { lock });
      }

      if (p === '/locks' && req.method === 'GET') {
        let list = [...locks.values()];
        const fp = url.searchParams.get('path');
        const id = url.searchParams.get('id');
        if (fp) list = list.filter((l) => l.path === fp);
        if (id) list = list.filter((l) => l.id === id);
        return send(200, { locks: list });
      }

      if (p === '/locks/verify' && req.method === 'POST') {
        const all = [...locks.values()];
        return send(200, {
          ours: all.filter((l) => l.owner.name === user),
          theirs: all.filter((l) => l.owner.name !== user),
        });
      }

      const unlockMatch = p.match(/^\/locks\/([^/]+)\/unlock$/);
      if (unlockMatch && req.method === 'POST') {
        if (state.failUnlock) return send(503, { message: 'unlock failed (test)' });
        const { force } = JSON.parse(body.toString() || '{}');
        const lock = [...locks.values()].find((l) => l.id === unlockMatch[1]);
        if (!lock) return send(404, { message: 'Lock not found' });
        if (lock.owner.name !== user && !force) return send(403, { message: `Locked by ${lock.owner.name}` });
        if (lock.owner.name !== user && state.refuseForce) return send(403, { message: 'You must have admin access to force delete a lock' });
        locks.delete(lock.path);
        return send(200, { lock });
      }

      send(404, { message: `unknown route ${req.method} ${p}` });
    } catch (e) {
      send(500, { message: String(e) });
    }
  });

  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/`,
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
    get failUploads() {
      return state.failUploads;
    },
    set failUploads(v) {
      state.failUploads = v;
    },
    get failUnlock() {
      return state.failUnlock;
    },
    set failUnlock(v) {
      state.failUnlock = v;
    },
    get refuseForce() {
      return state.refuseForce;
    },
    set refuseForce(v) {
      state.refuseForce = v;
    },
    get offline() {
      return state.offline;
    },
    set offline(v) {
      state.offline = v;
    },
    get dropLocks() {
      return state.dropLocks;
    },
    set dropLocks(v) {
      state.dropLocks = v;
    },
    get dropAfterLocking() {
      return state.dropAfterLocking;
    },
    set dropAfterLocking(v) {
      state.dropAfterLocking = v;
    },
    get batchRequests() {
      return state.batchRequests;
    },
    set batchRequests(v) {
      state.batchRequests = v;
    },
    locks,
    objects,
  };
}

function authUser(header: string | undefined, tokens: Record<string, string>): string | null {
  if (!header?.startsWith('Basic ')) return null;
  const decoded = Buffer.from(header.slice(6), 'base64').toString();
  const token = decoded.slice(decoded.indexOf(':') + 1);
  return tokens[token] ?? null;
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
