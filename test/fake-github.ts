// Fake GitHub (device flow + the few REST endpoints MiniVault uses) for tests and
// for running the app locally without a real GitHub App. Repositories are bare Git
// repositories on disk. Like the real MiniVault GitHub App, sign-in gives an expiring token
// with a refresh token, and MiniVault is "installed" on every account that owns a repository
// (see `uninstalled` and `hidden` to take that away).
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
  /** Rulesets need a paid plan (like a private repository on GitHub Free). */
  rulesetsNeedPlan: boolean;
  /** Accounts where MiniVault is not installed. */
  uninstalled: Set<string>;
  /** Repositories (owner/name) left out of MiniVault's installation. */
  hidden: Set<string>;
  /** Refresh tokens handed out and not yet used. */
  refreshTokens(): string[];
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
  /** login -> role (the owner is always admin). */
  collaborators?: Map<string, 'admin' | 'write' | 'read'>;
  invitations?: { id: number; login: string; role: 'write' | 'read' }[];
  rulesets?: { id: number; name: string; target: string; enforcement: string; conditions: unknown; rules: { type: string }[] }[];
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
  const state = { slowDownOnce: false, rulesetsNeedPlan: false };
  let nextId = 100;
  let counter = 0;
  const uninstalled = new Set<string>();
  const hidden = new Set<string>();
  /** refresh token -> login */
  const refresh = new Map<string, string>();
  const tokens = (login: string) => {
    const r = `ghr-${login}-${++counter}`;
    refresh.set(r, login);
    return { access_token: tokenFor(login), token_type: 'bearer', scope: '', expires_in: 28800, refresh_token: r, refresh_token_expires_in: 15897600 };
  };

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
        if (p.grant_type === 'refresh_token') {
          const login = refresh.get(p.refresh_token);
          if (!login || p.client_id !== clientId) return json(200, { error: 'bad_refresh_token', error_description: 'The refresh token passed is incorrect or expired.' });
          refresh.delete(p.refresh_token);
          return json(200, tokens(login));
        }
        const entry = pending.find((e) => e.deviceCode === p.device_code);
        if (!entry) return json(200, { error: 'expired_token' });
        if (state.slowDownOnce) {
          state.slowDownOnce = false;
          return json(200, { error: 'slow_down', interval: (opts.interval ?? 1) + 0 });
        }
        if (entry.denied) return json(200, { error: 'access_denied' });
        if (!entry.approvedFor) return json(200, { error: 'authorization_pending' });
        pending.splice(pending.indexOf(entry), 1);
        return json(200, tokens(entry.approvedFor));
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
      if (req.method === 'GET' && /^\/apps\/[^/]+\/installations\/new$/.test(url.pathname)) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end('<!doctype html><title>Fake GitHub</title><body style="font:16px system-ui;margin:40px"><h1>Install MiniVault</h1>' +
          '<p>In the fake GitHub, MiniVault is installed on every account and repository. Go back to MiniVault.</p>');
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
      // Accept every pending invitation of a user:  POST /fake/accept  {"login": "bertil"}
      if (req.method === 'POST' && url.pathname === '/fake/accept') {
        const login = String(params().login ?? '');
        let accepted = 0;
        for (const r of repos) {
          for (const inv of r.invitations ?? []) {
            if (inv.login !== login) continue;
            (r.collaborators ??= new Map()).set(login, inv.role);
            accepted++;
          }
          r.invitations = (r.invitations ?? []).filter((i) => i.login !== login);
        }
        return json(200, { ok: true, accepted });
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
      // Installations: one per account that owns a repository, plus the user's own account and
      // the organizations (simplification: every fake user is a collaborator on every repository).
      const accounts = () => [...new Set([u.login, ...orgs, ...repos.map((r) => r.owner)])].filter((a) => !uninstalled.has(a));
      const installId = (account: string) => 1 + [...new Set([...opts.users.map((x) => x.login), ...orgs, ...repos.map((r) => r.owner)])].indexOf(account);
      if (req.method === 'GET' && url.pathname === '/user/installations') {
        const page = Number(url.searchParams.get('page') ?? 1);
        const list = accounts().map((a) => ({
          id: installId(a), account: { login: a, type: orgs.includes(a) ? 'Organization' : 'User' }, repository_selection: 'selected',
        }));
        return json(200, { total_count: list.length, installations: page === 1 ? list : [] });
      }
      const instRepos = url.pathname.match(/^\/user\/installations\/(\d+)\/repositories$/);
      if (req.method === 'GET' && instRepos) {
        const account = accounts().find((a) => installId(a) === Number(instRepos[1]));
        if (!account) return json(404, { message: 'Not Found' });
        const page = Number(url.searchParams.get('page') ?? 1);
        const list = repos.filter((r) => r.owner === account && !hidden.has(`${r.owner}/${r.name}`)).map(repoJson);
        return json(200, { total_count: list.length, repositories: page === 1 ? list : [] });
      }
      const orgMatch = url.pathname.match(/^\/orgs\/([^/]+)\/repos$/);
      if (req.method === 'POST' && (url.pathname === '/user/repos' || orgMatch)) {
        const p = params() as unknown as { name: string; description?: string };
        const owner = orgMatch ? decodeURIComponent(orgMatch[1]) : u.login;
        if (orgMatch && !orgs.includes(owner)) return json(404, { message: 'Not Found' });
        if (uninstalled.has(owner)) return json(403, { message: 'Resource not accessible by integration' });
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
      // ----- Team and rulesets -----
      const repoMatch = url.pathname.match(/^\/repos\/([^/]+)\/([^/]+)(\/.*)?$/);
      const repo = repoMatch && repos.find((r) => r.owner === decodeURIComponent(repoMatch[1]) && r.name === decodeURIComponent(repoMatch[2]));
      if (repoMatch && repo) {
        const rest = repoMatch[3] ?? '';
        repo.collaborators ??= new Map();
        repo.invitations ??= [];
        repo.rulesets ??= [];
        const role = (login: string) => (login === repo.owner || orgs.includes(repo.owner) ? 'admin' : repo.collaborators!.get(login) ?? 'write');
        const isAdmin = role(u.login) === 'admin';
        const perms = (r: string) => ({ admin: r === 'admin', maintain: false, push: r !== 'read', pull: true });
        if (req.method === 'GET' && rest === '') return json(200, { ...repoJson(repo), permissions: perms(role(u.login)) });
        if (req.method === 'GET' && rest === '/collaborators') {
          const list = [[repo.owner, 'admin'] as const, ...[...repo.collaborators].filter(([l]) => l !== repo.owner)];
          return json(200, list.map(([login, r]) => ({ login, role_name: r, permissions: perms(r) })));
        }
        if (!isAdmin && rest !== '/collaborators') return json(403, { message: 'Must have admin rights to Repository.' });
        const collab = rest.match(/^\/collaborators\/([^/]+)$/);
        if (collab && req.method === 'PUT') {
          const login = decodeURIComponent(collab[1]);
          if (!opts.users.some((x) => x.login === login)) return json(404, { message: 'Not Found' });
          if (repo.collaborators.has(login) || login === repo.owner) {
            res.writeHead(204);
            return res.end();
          }
          const p = params() as { permission?: string };
          const inv = { id: nextId++, login, role: p.permission === 'pull' ? ('read' as const) : ('write' as const) };
          repo.invitations.push(inv);
          return json(201, { id: inv.id, invitee: { login }, permissions: inv.role });
        }
        if (collab && req.method === 'DELETE') {
          repo.collaborators.delete(decodeURIComponent(collab[1]));
          res.writeHead(204);
          return res.end();
        }
        if (req.method === 'GET' && rest === '/invitations') {
          return json(200, repo.invitations.map((i) => ({ id: i.id, invitee: { login: i.login }, permissions: i.role })));
        }
        const invMatch = rest.match(/^\/invitations\/(\d+)$/);
        if (invMatch && req.method === 'DELETE') {
          repo.invitations = repo.invitations.filter((i) => i.id !== Number(invMatch[1]));
          res.writeHead(204);
          return res.end();
        }
        if (rest.startsWith('/rulesets') && state.rulesetsNeedPlan) {
          return json(403, { message: 'Upgrade to GitHub Pro or make this repository public to enable this feature.' });
        }
        if (req.method === 'GET' && rest === '/rulesets') {
          return json(200, repo.rulesets.map(({ id, name, target, enforcement }) => ({ id, name, target, enforcement })));
        }
        const rsMatch = rest.match(/^\/rulesets\/(\d+)$/);
        if (req.method === 'GET' && rsMatch) {
          const r = repo.rulesets.find((x) => x.id === Number(rsMatch[1]));
          return r ? json(200, r) : json(404, { message: 'Not Found' });
        }
        if (req.method === 'POST' && rest === '/rulesets') {
          const p = params() as unknown as { name: string; target: string; enforcement: string; conditions: unknown; rules: { type: string }[] };
          const r = { id: nextId++, ...p };
          repo.rulesets.push(r);
          return json(201, r);
        }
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
    get rulesetsNeedPlan() {
      return state.rulesetsNeedPlan;
    },
    set rulesetsNeedPlan(v) {
      state.rulesetsNeedPlan = v;
    },
    uninstalled,
    hidden,
    refreshTokens: () => [...refresh.keys()],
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
