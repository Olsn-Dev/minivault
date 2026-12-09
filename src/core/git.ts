// Thin wrapper around the bundled Git (dugite). Every Git call in the app goes through here.
//
// Credentials are passed as http.extraHeader via environment variables
// (GIT_CONFIG_COUNT/KEY/VALUE), so the token never shows up in the process list and
// no credential helpers or password prompts are started.

import { exec } from 'dugite';

export interface GitAuth {
  /** GitHub token (or a test token). */
  token: string;
  /** URL prefix the header applies to, e.g. "https://github.com/". */
  urlPrefix: string;
}

export interface GitIdentity {
  name: string;
  email: string;
}

export interface GitContext {
  auth?: GitAuth;
  identity?: GitIdentity;
  /** The app's own global gitconfig, so that a user's ~/.gitconfig cannot interfere. */
  globalConfigPath?: string;
}

/**
 * Two fetches at once (the vault's and the board's) may both update the same remote-tracking
 * ref; the second then fails to lock it. Harmless: running it again a moment later works.
 */
export const REF_LOCK_RACE = /cannot lock ref|unable to update local ref|but expected [0-9a-f]{7,}/i;

/** Runs a fetch again (up to 3 times) when it only lost a ref-lock race with another fetch. */
export async function retryRefRace(run: () => Promise<RunResult>): Promise<RunResult> {
  for (let i = 0; ; i++) {
    const r = await run();
    if (r.exitCode === 0 || i >= 3 || !REF_LOCK_RACE.test(r.stderr)) return r;
    await new Promise((ok) => setTimeout(ok, 200 * (i + 1)));
  }
}

export class GitError extends Error {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
  readonly args: string[];
  constructor(args: string[], exitCode: number, stdout: string, stderr: string) {
    super(`git ${args[0]} failed (exit ${exitCode}): ${stderr.trim() || stdout.trim()}`);
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.stdout = stdout;
  }
}

export interface RunOptions {
  /** Do not throw on a non-zero exit code. */
  allowFail?: boolean;
  env?: Record<string, string>;
  encoding?: 'buffer';
  /** Written to Git's standard input. */
  input?: string;
}

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

function buildEnv(ctx: GitContext, extra?: Record<string, string>): Record<string, string> {
  const cfg: [string, string][] = [
    ['credential.helper', ''],
    ['core.longpaths', 'true'],
    ['core.autocrlf', 'false'],
    ['core.quotepath', 'false'],
    ['advice.detachedHead', 'false'],
    ['init.defaultBranch', 'main'],
  ];
  if (ctx.identity) {
    cfg.push(['user.name', ctx.identity.name], ['user.email', ctx.identity.email]);
  }
  if (ctx.auth) {
    const basic = Buffer.from(`x-access-token:${ctx.auth.token}`).toString('base64');
    cfg.push([`http.${ctx.auth.urlPrefix}.extraHeader`, `Authorization: Basic ${basic}`]);
  }
  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '',
    SSH_ASKPASS: '',
    LANG: 'C',
    LC_ALL: 'C',
    GIT_CONFIG_COUNT: String(cfg.length),
  };
  cfg.forEach(([k, v], i) => {
    env[`GIT_CONFIG_KEY_${i}`] = k;
    env[`GIT_CONFIG_VALUE_${i}`] = v;
  });
  if (ctx.globalConfigPath) env.GIT_CONFIG_GLOBAL = ctx.globalConfigPath;
  // Git LFS may start MiniVault's Drive transfer agent with the app's own executable (see
  // drive.ts); in Electron that only runs as plain Node with this set. Git itself ignores it.
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1';
  return { ...env, ...extra };
}

export async function git(args: string[], cwd: string, ctx: GitContext, opts: RunOptions = {}): Promise<RunResult> {
  const r = await exec(args, cwd, { env: buildEnv(ctx, opts.env), ...(opts.input !== undefined ? { stdin: opts.input } : {}) });
  const res = { stdout: r.stdout as string, stderr: r.stderr as string, exitCode: r.exitCode };
  if (res.exitCode !== 0 && !opts.allowFail) throw new GitError(args, res.exitCode, res.stdout, res.stderr);
  return res;
}

/**
 * A short network hiccup that is worth trying again at once, e.g. GitHub's HTTP/2 server refusing
 * a request (REFUSED_STREAM, GOAWAY), a dropped connection or a busy server.
 */
export function isTransientError(text: string): boolean {
  return /REFUSED_STREAM|GOAWAY|stream error|http2: |connection reset|broken pipe|unexpected EOF|": EOF\b|i\/o timeout|TLS handshake timeout|\b(502|503|504|429)\b|bad gateway|service unavailable|too many requests/i.test(text);
}

/**
 * Runs a Git LFS lock or unlock again, up to `tries` times in all, while it fails with a
 * transient network error. A lock that did reach the server before the error is reported as
 * "already locked" on the next try; callers check the owner for that.
 */
export async function retryTransient(run: () => Promise<RunResult>, tries = 3, delayMs = 500): Promise<RunResult> {
  let r = await run();
  for (let i = 1; i < tries && r.exitCode !== 0 && isTransientError(r.stderr); i++) {
    await new Promise((ok) => setTimeout(ok, delayMs * i));
    r = await run();
  }
  return r;
}

/** Error output that suggests a network problem rather than a logical error. */
export function looksLikeNetworkError(text: string): boolean {
  if (isTransientError(text)) return true;
  return /could not resolve host|failed to connect|connection (refused|reset|timed out)|timed out|network is unreachable|unable to access|EOF|bad gateway|service unavailable|50[0-4]|LFS: Client error|error: failed to push some refs.*\n.*pre-push|batch response|Fatal error: Server error/i.test(
    text,
  );
}
