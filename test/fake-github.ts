// Fake GitHub (device flow + the few REST endpoints MiniVault uses) for tests and
// for running the app locally without a real OAuth app. Repositories are bare Git
// repositories on disk.
//
// Approve a pending sign-in with:  POST /fake/approve  {"userCode": "...", "login": "anna"}

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { git } from '../src/core/git.ts';

export interface FakeUser {
  id: number;
  login: string;
  name: string;
}

export interface FakeGitHub {
  url: string;
  reposDir: string;
  users: FakeUser[];
  /** Respond with slow_down on the next token poll. */
  slowDownOnce: boolean;
  approve(userCode: string, login: string): void;
  deny(userCode: string): void;
  pendingCodes(): string[];
  close(): Promise<void>;
}

interface Pending {
  deviceCode: string;
  userCode: string;
  approvedFor?: string;
  denied?: boolean;
}

interface Repo {
  owner: string;
  name: string;
  description: string;
  updatedAt: string;
}

export const tokenFor = (login: string) => `tok-${login}`;

export async function startFakeGitHub(opts: {
  reposDir: string;
  users: FakeUser[];
  orgs?: string[];
  clientId?: string;
  interval?: number;
  port?: number;
}): Promise<FakeGitHub> {
  const clientId = opts.clientId ?? 'fake-client-id';
  const pending: Pending[] = [];
  const repos: Repo[] = [];
  const orgs = opts.orgs ?? [];
  const state = { slowDownOnce: false };
  let counter = 0;

  // Pick up repositories that already exist on disk (when restarting the dev server).
  if (fs.existsSync(opts.reposDir)) {
    for (const owner of fs.readdirSync(opts.reposDir)) {
      const dir = path.join(opts.reposDir, owner);
      if (!fs.statSync(dir).isDirectory()) continue;
      for (const r of fs.readdirSync(dir)) {
        if (r.endsWith('.git')) repos.push({ owner, name: r.slice(0, -4), description: '', updatedAt: new Date().toISOString() });
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks).toString();
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const params = (): Record<string, string> =>
      (req.headers['content-type'] ?? '').includes('json') ? JSON.parse(raw || '{}') : Object.fromEntries(new URLSearchParams(raw));
    const user = (): FakeUser | undefined => {
      const token = (req.headers.authorization ?? '').replace(/^(Bearer|token)\s+/i, '');
      return opts.users.find((u) => tokenFor(u.login) === token);
    };
    const repoJson = (r: Repo) => ({
      name: r.name,
      full_name: `${r.owner}/${r.name}`,
      owner: { login: r.owner, type: orgs.includes(r.owner) ? 'Organization' : 'User' },
      private: true,
      description: r.description,
      updated_at: r.updatedAt,
      permissions: { push: true },
    });

    try {
      // ----- Device flow -----
      if (req.method === 'POST' && url.pathname === '/login/device/code') {
        const p = params();
        if (p.client_id !== clientId) return json(404, { error: 'Not Found' });
        counter++;
        const entry: Pending = {
          deviceCode: `device-${counter}`,
          userCode: `ABCD-${String(1000 + counter)}`,
        };
        pending.push(entry);
        return json(200, {
          device_code: entry.deviceCode,
          user_code: entry.userCode,
          verification_uri: `http://${req.headers.host}/login/device`,
          interval: opts.interval ?? 1,
          expires_in: 900,
        });
      }
      if (req.method === 'POST' && url.pathname === '/login/oauth/access_token') {
        const p = params();
        const entry = pending.find((e) => e.deviceCode === p.device_code);
        if (!entry) return json(200, { error: 'expired_token' });
        if (state.slowDownOnce) {
          state.slowDownOnce = false;
          return json(200, { error: 'slow_down', interval: (opts.interval ?? 1) + 0 });
        }
        if (entry.denied) return json(200, { error: 'access_denied' });
        if (!entry.approvedFor) return json(200, { error: 'authorization_pending' });
        pending.splice(pending.indexOf(entry), 1);
        return json(200, { access_token: tokenFor(entry.approvedFor), token_type: 'bearer', scope: 'repo' });
      }
      if (req.method === 'GET' && url.pathname === '/login/device') {
        // A tiny approval page so the dev setup can be used by hand.
        const esc = (x: string) => x.replace(/[&<>"]/g, (c) => `&#${c.charCodeAt(0)};`);
        const codes = pending.filter((p) => !p.approvedFor).map((p) => p.userCode);
        const forms = codes
          .map(
            (c) =>
              `<form method="post" action="/fake/approve"><input type="hidden" name="userCode" value="${esc(c)}">` +
              `<b>${esc(c)}</b> &nbsp; ` +
              opts.users.map((u) => `<button name="login" value="${esc(u.login)}">Approve as ${esc(u.login)}</button> `).join('') +
              `</form>`,
          )
          .join('<br>');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(
          `<!doctype html><title>Fake GitHub</title><body style="font:16px system-ui;margin:40px">` +
            `<h1>Fake GitHub device login</h1>${forms || '<p>No pending codes. Click "Sign in" in MiniVault, then reload.</p>'}`,
        );
      }
      if (req.method === 'POST' && url.pathname === '/fake/approve') {
        const p = params();
        api.approve(p.userCode, p.login);
        if (!(req.headers['content-type'] ?? '').includes('json')) {
          res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
          return res.end('<!doctype html><body style="font:16px system-ui;margin:40px"><h1>Approved</h1><p>Go back to MiniVault.</p>');
        }
        return json(200, { ok: true });
      }

      // ----- REST -----
      const u = user();
      if (!u) return json(401, { message: 'Bad credentials' });

      if (req.method === 'GET' && url.pathname === '/user') {
        return json(200, { id: u.id, login: u.login, name: u.name, avatar_url: '' });
      }
      const userMatch = url.pathname.match(/^\/users\/([^/]+)$/);
      if (req.method === 'GET' && userMatch) {
        const other = opts.users.find((x) => x.login === decodeURIComponent(userMatch[1]));
        return other ? json(200, { login: other.login, name: other.name }) : json(404, { message: 'Not Found' });
      }
      if (req.method === 'GET' && url.pathname === '/user/orgs') {
        return json(200, orgs.map((login) => ({ login, avatar_url: '' })));
      }
      if (req.method === 'GET' && url.pathname === '/user/repos') {
        // Simplification: every fake user is a collaborator on every repository.
        const page = Number(url.searchParams.get('page') ?? 1);
        return json(200, page === 1 ? repos.map(repoJson) : []);
      }
      const orgMatch = url.pathname.match(/^\/orgs\/([^/]+)\/repos$/);
      if (req.method === 'POST' && (url.pathname === '/user/repos' || orgMatch)) {
        const p = params() as unknown as { name: string; description?: string };
        const owner = orgMatch ? decodeURIComponent(orgMatch[1]) : u.login;
        if (orgMatch && !orgs.includes(owner)) return json(404, { message: 'Not Found' });
        if (repos.some((r) => r.owner === owner && r.name.toLowerCase() === p.name.toLowerCase())) {
          return json(422, { message: 'Repository creation failed.', errors: [{ message: 'name already exists on this account' }] });
        }
        const dir = path.join(opts.reposDir, owner, `${p.name}.git`);
        fs.mkdirSync(path.dirname(dir), { recursive: true });
        await git(['init', '--bare', '-b', 'main', dir], opts.reposDir, {});
        const r: Repo = { owner, name: p.name, description: p.description ?? '', updatedAt: new Date().toISOString() };
        repos.unshift(r);
        return json(201, repoJson(r));
      }
      json(404, { message: `Not Found: ${req.method} ${url.pathname}` });
    } catch (e) {
      json(500, { message: String(e) });
    }
  });

  await new Promise<void>((r) => server.listen(opts.port ?? 0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;

  const api: FakeGitHub = {
    url: `http://127.0.0.1:${port}`,
    reposDir: opts.reposDir,
    users: opts.users,
    get slowDownOnce() {
      return state.slowDownOnce;
    },
    set slowDownOnce(v) {
      state.slowDownOnce = v;
    },
    approve(userCode, login) {
      const e = pending.find((x) => x.userCode === userCode);
      if (!e) throw new Error(`Unknown user code ${userCode}`);
      if (!opts.users.some((u) => u.login === login)) throw new Error(`Unknown user ${login}`);
      e.approvedFor = login;
    },
    deny(userCode) {
      const e = pending.find((x) => x.userCode === userCode);
      if (e) e.denied = true;
    },
    pendingCodes: () => pending.filter((p) => !p.approvedFor).map((p) => p.userCode),
    close: () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  };
  return api;
}
