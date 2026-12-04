// Tunn wrapper runt den inbyggda Git (dugite). All Git-körning i appen går härigenom.
//
// Inloggning skickas som http.extraHeader via miljövariabler (GIT_CONFIG_COUNT/KEY/VALUE),
// så tokenen syns aldrig i processlistan och inga credential helpers eller
// lösenordsfönster startas.

import { exec } from 'dugite';

export interface GitAuth {
  /** GitHub-token (eller testtoken). */
  token: string;
  /** URL-prefix som headern gäller för, t.ex. "https://github.com/". */
  urlPrefix: string;
}

export interface GitIdentity {
  name: string;
  email: string;
}

export interface GitContext {
  auth?: GitAuth;
  identity?: GitIdentity;
  /** Appens egen globala gitconfig, så att användarens eventuella ~/.gitconfig inte stör. */
  globalConfigPath?: string;
}

export class GitError extends Error {
  readonly exitCode: number;
  readonly stderr: string;
  readonly stdout: string;
  readonly args: string[];
  constructor(args: string[], exitCode: number, stdout: string, stderr: string) {
    super(`git ${args[0]} misslyckades (kod ${exitCode}): ${stderr.trim() || stdout.trim()}`);
    this.args = args;
    this.exitCode = exitCode;
    this.stderr = stderr;
    this.stdout = stdout;
  }
}

export interface RunOptions {
  /** Kasta inte fel vid exitkod != 0. */
  allowFail?: boolean;
  env?: Record<string, string>;
  encoding?: 'buffer';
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
  return { ...env, ...extra };
}

export async function git(args: string[], cwd: string, ctx: GitContext, opts: RunOptions = {}): Promise<RunResult> {
  const r = await exec(args, cwd, { env: buildEnv(ctx, opts.env) });
  const res = { stdout: r.stdout as string, stderr: r.stderr as string, exitCode: r.exitCode };
  if (res.exitCode !== 0 && !opts.allowFail) throw new GitError(args, res.exitCode, res.stdout, res.stderr);
  return res;
}

/** Felmeddelanden som tyder på nätverksproblem snarare än ett logiskt fel. */
export function looksLikeNetworkError(text: string): boolean {
  return /could not resolve host|failed to connect|connection (refused|reset|timed out)|timed out|network is unreachable|unable to access|EOF|bad gateway|service unavailable|50[0-4]|LFS: Client error|error: failed to push some refs.*\n.*pre-push|batch response|Fatal error: Server error/i.test(
    text,
  );
}
