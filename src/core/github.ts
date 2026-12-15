// Minimal GitHub client: device-flow sign-in, user info and repositories.
// Uses plain fetch so it runs both in Electron's main process and in tests.
//
// MiniVault signs in as a GitHub App (not an OAuth app): each person chooses on GitHub which
// repositories MiniVault may use, and the token only reaches those. Tokens expire after
// 8 hours and are renewed with a refresh token; neither step needs a client secret, because
// the token comes from the device flow.

export interface GitHubEndpoints {
  /** e.g. https://github.com */
  webUrl: string;
  /** e.g. https://api.github.com */
  apiUrl: string;
  clientId: string;
}

export interface DeviceCode {
  deviceCode: string;
  userCode: string;
  verificationUri: string;
  /** Seconds between polls. */
  interval: number;
  /** Seconds until the code expires. */
  expiresIn: number;
}

/** What a sign-in or a refresh gives back. */
export interface TokenSet {
  token: string;
  /** Missing when the app does not use expiring tokens. */
  refreshToken?: string;
  /** Milliseconds since 1970 when `token` stops working. */
  expiresAt?: number;
  /** Milliseconds since 1970 when `refreshToken` stops working. */
  refreshExpiresAt?: number;
}

/** An account (personal or organization) where MiniVault is installed. */
export interface GitHubInstallation {
  id: number;
  account: string;
  isOrg: boolean;
  /** True when the account chose "All repositories". */
  allRepos: boolean;
}

export interface GitHubUser {
  id: number;
  login: string;
  name: string | null;
  avatarUrl: string;
}

export interface GitHubRepo {
  owner: string;
  /** True when the owner is an organization (not a personal account). */
  ownerIsOrg: boolean;
  name: string;
  fullName: string;
  private: boolean;
  description: string | null;
  updatedAt: string;
  canPush: boolean;
}

/** What a person may do in a vault. */
export type TeamRole = 'admin' | 'write' | 'read';

export interface TeamMember {
  login: string;
  role: TeamRole;
}

export interface TeamInvitation {
  id: number;
  login: string;
  role: TeamRole;
}

export interface TeamInfo {
  /** The signed-in user may invite people and change settings. */
  isAdmin: boolean;
  members: TeamMember[];
  invitations: TeamInvitation[];
  /**
   * Released revisions are protected by a tag ruleset. null = could not be checked (no admin
   * rights, or rulesets are not available for this repository on its GitHub plan).
   */
  revisionsProtected: boolean | null;
  /** Rulesets are not available: a private repository on GitHub Free. */
  planRequired?: boolean;
}

/** Name of the tag ruleset MiniVault creates. */
export const RULESET_NAME = 'Released revisions (MiniVault)';
const REV_TAGS = 'refs/tags/rev/**';

function roleOf(name: string | undefined, perms?: { admin?: boolean; maintain?: boolean; push?: boolean }): TeamRole {
  if (name === 'admin' || name === 'maintain' || perms?.admin || perms?.maintain) return 'admin';
  if (name === 'write' || perms?.push) return 'write';
  return 'read';
}

export interface GitHubOrg {
  login: string;
  avatarUrl: string;
}


export type GitHubErrorCode =
  | 'expired'
  | 'denied'
  | 'unauthorized'
  | 'network'
  | 'notConfigured'
  | 'nameTaken'
  | 'forbidden'
  | 'notFound'
  | 'planRequired'
  | 'unknown';

export class GitHubError extends Error {
  readonly code: GitHubErrorCode;
  readonly status?: number;
  constructor(code: GitHubErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'GitHubError';
    this.code = code;
    this.status = status;
  }
}

export class GitHubClient {
  readonly endpoints: GitHubEndpoints;

  constructor(endpoints: GitHubEndpoints) {
    this.endpoints = endpoints;
  }

  // ----- Device flow -----

  async requestDeviceCode(): Promise<DeviceCode> {
    if (!this.endpoints.clientId) throw new GitHubError('notConfigured', 'No GitHub App client ID configured.');
    const body = await this.form(`${this.endpoints.webUrl}/login/device/code`, {
      client_id: this.endpoints.clientId,
    });
    if (typeof body.device_code !== 'string') {
      throw new GitHubError('unknown', `Unexpected response: ${JSON.stringify(body)}`);
    }
    return {
      deviceCode: body.device_code,
      userCode: String(body.user_code),
      verificationUri: String(body.verification_uri),
      interval: Number(body.interval ?? 5),
      expiresIn: Number(body.expires_in ?? 900),
    };
  }

  /**
   * Polls until the user has approved the code in the browser. Resolves with the tokens.
   * Honors `slow_down`, and rejects with 'expired' / 'denied' / abort.
   */
  async pollForToken(code: DeviceCode, signal?: AbortSignal, sleep = defaultSleep): Promise<TokenSet> {
    let interval = code.interval;
    const deadline = Date.now() + code.expiresIn * 1000;
    while (Date.now() < deadline) {
      await sleep(interval * 1000, signal);
      const body = await this.form(`${this.endpoints.webUrl}/login/oauth/access_token`, {
        client_id: this.endpoints.clientId,
        device_code: code.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
      if (typeof body.access_token === 'string') return tokenSet(body);
      switch (body.error) {
        case 'authorization_pending':
          continue;
        case 'slow_down':
          interval = Number(body.interval ?? interval + 5);
          continue;
        case 'expired_token':
          throw new GitHubError('expired', 'The code expired.');
        case 'access_denied':
          throw new GitHubError('denied', 'Sign-in was cancelled.');
        default:
          throw new GitHubError('unknown', String(body.error_description ?? body.error ?? 'Unknown error'));
      }
    }
    throw new GitHubError('expired', 'The code expired.');
  }

  /**
   * Gets a new token with the refresh token. The old token and refresh token stop working.
   * Rejects with 'unauthorized' when the refresh token is no longer valid (sign in again).
   */
  async refresh(refreshToken: string): Promise<TokenSet> {
    const body = await this.form(`${this.endpoints.webUrl}/login/oauth/access_token`, {
      client_id: this.endpoints.clientId,
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
    });
    if (typeof body.access_token === 'string') return tokenSet(body);
    if (body.error === 'bad_refresh_token' || body.error === 'unauthorized_client' || body.error === 'incorrect_client_credentials') {
      throw new GitHubError('unauthorized', String(body.error_description ?? body.error));
    }
    throw new GitHubError('unknown', String(body.error_description ?? body.error ?? 'Unknown error'));
  }

  /** Page on GitHub where people install MiniVault and choose its repositories. */
  installUrl(slug: string): string {
    return `${this.endpoints.webUrl}/apps/${encodeURIComponent(slug)}/installations/new`;
  }

  // ----- REST API -----

  async getUser(token: string): Promise<GitHubUser> {
    const u = await this.api<{ id: number; login: string; name: string | null; avatar_url: string }>(token, '/user');
    return { id: u.id, login: u.login, name: u.name, avatarUrl: u.avatar_url };
  }

  /** Display name for a login (falls back to the login). */
  async getDisplayName(token: string, login: string): Promise<string> {
    try {
      const u = await this.api<{ name: string | null }>(token, `/users/${encodeURIComponent(login)}`);
      return u.name || login;
    } catch {
      return login;
    }
  }

  /** Accounts where MiniVault is installed and the user has access. */
  async installations(token: string): Promise<GitHubInstallation[]> {
    const out: GitHubInstallation[] = [];
    for (let page = 1; page <= 10; page++) {
      const body = await this.api<{ installations: { id: number; account: { login: string; type?: string }; repository_selection?: string }[] }>(
        token, `/user/installations?per_page=100&page=${page}`,
      );
      out.push(...body.installations.map((i) => ({
        id: i.id, account: i.account.login, isOrg: i.account.type === 'Organization', allRepos: i.repository_selection === 'all',
      })));
      if (body.installations.length < 100) break;
    }
    return out;
  }

  /**
   * Repositories MiniVault may use, most recently updated first: those of its installations,
   * not every repository the user can see (public repositories elsewhere are left out).
   */
  async listRepos(token: string): Promise<GitHubRepo[]> {
    const seen = new Map<string, GitHubRepo>();
    for (const inst of await this.installations(token)) {
      for (let page = 1; page <= 20; page++) {
        const body = await this.api<{ repositories: RawRepo[] }>(token, `/user/installations/${inst.id}/repositories?per_page=100&page=${page}`);
        for (const r of body.repositories) seen.set(r.full_name.toLowerCase(), mapRepo(r));
        if (body.repositories.length < 100) break;
      }
    }
    return [...seen.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** Organizations where MiniVault is installed, so a vault can be created there. */
  async listOrgs(token: string): Promise<GitHubOrg[]> {
    return (await this.installations(token))
      .filter((i) => i.isOrg)
      .map((i) => ({ login: i.account, avatarUrl: '' }))
      .sort((a, b) => a.login.localeCompare(b.login));
  }

  /** Creates a private repository for the user (org = null) or in an organization. */
  async createRepo(token: string, org: string | null, name: string, description: string): Promise<GitHubRepo> {
    const path = org ? `/orgs/${encodeURIComponent(org)}/repos` : '/user/repos';
    const repo = await this.api<RawRepo>(token, path, {
      method: 'POST',
      body: JSON.stringify({ name, description, private: true, auto_init: false, has_wiki: false }),
    });
    return mapRepo(repo);
  }

  // ----- Team -----

  /** People with access to the repository, open invitations and whether revisions are protected. */
  /** Whether the repository's owner is an organization (a personal account has another billing page). */
  async ownerIsOrg(token: string, owner: string, repo: string): Promise<boolean> {
    const info = await this.api<{ owner?: { type?: string } }>(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
    return info.owner?.type === 'Organization';
  }

  async team(token: string, owner: string, repo: string): Promise<TeamInfo> {
    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    const info = await this.api<{ permissions?: { admin?: boolean } }>(token, base);
    const isAdmin = Boolean(info.permissions?.admin);
    const raw = await this.api<{ login: string; role_name?: string; permissions?: { admin?: boolean; maintain?: boolean; push?: boolean } }[]>(
      token, `${base}/collaborators?affiliation=all&per_page=100`,
    ).catch(() => []);
    const members = raw.map((m) => ({ login: m.login, role: roleOf(m.role_name, m.permissions) }))
      .sort((a, b) => a.login.localeCompare(b.login));
    let invitations: TeamInvitation[] = [];
    let revisionsProtected: boolean | null = null;
    let planRequired = false;
    if (isAdmin) {
      const inv = await this.api<{ id: number; invitee: { login: string } | null; permissions: string }[]>(token, `${base}/invitations?per_page=100`).catch(() => []);
      invitations = inv.filter((i) => i.invitee).map((i) => ({ id: i.id, login: i.invitee!.login, role: roleOf(i.permissions) }));
      try {
        revisionsProtected = await this.revisionsProtected(token, base);
      } catch (e) {
        planRequired = e instanceof GitHubError && e.code === 'planRequired';
      }
    }
    return { isAdmin, members, invitations, revisionsProtected, planRequired };
  }

  private async revisionsProtected(token: string, base: string): Promise<boolean> {
    const list = await this.api<{ id: number; target: string; enforcement: string }[]>(token, `${base}/rulesets?per_page=100`);
    for (const r of list.filter((x) => x.target === 'tag' && x.enforcement === 'active')) {
      const full = await this.api<{ conditions?: { ref_name?: { include?: string[] } }; rules?: { type: string }[] }>(token, `${base}/rulesets/${r.id}`);
      const include = full.conditions?.ref_name?.include ?? [];
      const types = new Set((full.rules ?? []).map((x) => x.type));
      if ((include.includes(REV_TAGS) || include.includes('~ALL')) && types.has('update') && types.has('deletion')) return true;
    }
    return false;
  }

  /** Invites a GitHub user. `role`: may change files (write) or only read them. */
  async invite(token: string, owner: string, repo: string, login: string, role: 'write' | 'read'): Promise<'invited' | 'member'> {
    const r = await this.api<unknown>(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(login)}`,
      { method: 'PUT', body: JSON.stringify({ permission: role === 'write' ? 'push' : 'pull' }) },
    );
    // 201 with an invitation; 204 (no body) if the person already had access.
    return r === undefined ? 'member' : 'invited';
  }

  async removeMember(token: string, owner: string, repo: string, login: string): Promise<void> {
    await this.api(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/collaborators/${encodeURIComponent(login)}`, { method: 'DELETE' });
  }

  async cancelInvitation(token: string, owner: string, repo: string, id: number): Promise<void> {
    await this.api(token, `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/invitations/${id}`, { method: 'DELETE' });
  }

  /**
   * Creates a tag ruleset so released revisions (tags rev/**) cannot be changed or deleted on the
   * server. Needs admin rights; private repositories need GitHub Pro, Team or Enterprise.
   */
  async protectRevisions(token: string, owner: string, repo: string): Promise<void> {
    const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
    if (await this.revisionsProtected(token, base)) return;
    await this.api(token, `${base}/rulesets`, {
      method: 'POST',
      body: JSON.stringify({
        name: RULESET_NAME,
        target: 'tag',
        enforcement: 'active',
        conditions: { ref_name: { include: [REV_TAGS], exclude: [] } },
        rules: [{ type: 'update' }, { type: 'deletion' }],
        bypass_actors: [],
      }),
    });
  }

  // ----- Helpers -----

  private async form(url: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(params).toString(),
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new GitHubError('network', (e as Error).message);
    }
    if (res.status === 404) throw new GitHubError('notConfigured', 'Unknown GitHub App client ID.', 404);
    return (await res.json().catch(() => ({}))) as Record<string, unknown>;
  }

  private async api<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(`${this.endpoints.apiUrl}${path}`, {
        ...init,
        headers: {
          Accept: 'application/vnd.github+json',
          Authorization: `Bearer ${token}`,
          'X-GitHub-Api-Version': '2022-11-28',
          ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        },
        signal: AbortSignal.timeout(20_000),
      });
    } catch (e) {
      throw new GitHubError('network', (e as Error).message);
    }
    if (res.ok) {
      const text = await res.text();
      return (text ? JSON.parse(text) : undefined) as T;
    }
    const body = (await res.json().catch(() => ({}))) as { message?: string; errors?: { message?: string }[] };
    const message = body.message ?? `HTTP ${res.status}`;
    // Rulesets in a private repository on GitHub Free: "Upgrade to GitHub Pro or make this repository public …"
    if (res.status === 403 && /upgrade/i.test(message)) throw new GitHubError('planRequired', message, 403);
    if (res.status === 401) throw new GitHubError('unauthorized', message, 401);
    if (res.status === 422 && JSON.stringify(body.errors ?? '').includes('already exists')) {
      throw new GitHubError('nameTaken', message, 422);
    }
    if (res.status === 404 && init.method === 'PUT') throw new GitHubError('notFound', message, 404);
    if (res.status === 403 || res.status === 404) throw new GitHubError('forbidden', message, res.status);
    throw new GitHubError('unknown', message, res.status);
  }
}

interface RawRepo {
  name: string;
  full_name: string;
  owner: { login: string; type?: string };
  private: boolean;
  description: string | null;
  updated_at: string;
  permissions?: { push?: boolean };
}

function tokenSet(body: Record<string, unknown>): TokenSet {
  const now = Date.now();
  const secs = (v: unknown) => (typeof v === 'number' && v > 0 ? now + v * 1000 : undefined);
  return {
    token: String(body.access_token),
    refreshToken: typeof body.refresh_token === 'string' && body.refresh_token ? body.refresh_token : undefined,
    expiresAt: secs(body.expires_in),
    refreshExpiresAt: secs(body.refresh_token_expires_in),
  };
}

function mapRepo(r: RawRepo): GitHubRepo {
  return {
    owner: r.owner.login,
    ownerIsOrg: r.owner.type === 'Organization',
    name: r.name,
    fullName: r.full_name,
    private: r.private,
    description: r.description,
    updatedAt: r.updated_at,
    canPush: r.permissions?.push ?? true,
  };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(t);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

/** Commit e-mail that keeps the user's real address private. */
export function noreplyEmail(user: Pick<GitHubUser, 'id' | 'login'>): string {
  return `${user.id}+${user.login}@users.noreply.github.com`;
}

/** Valid GitHub repository name. */
export function isValidRepoName(name: string): boolean {
  return /^[A-Za-z0-9._-]{1,100}$/.test(name) && name !== '.' && name !== '..';
}
