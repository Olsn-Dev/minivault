// Where MiniVault talks to. Defaults to github.com; every value can be overridden with
// environment variables, which is how the local dev server (npm run dev) is used.

/**
 * Client ID of the MiniVault OAuth app on GitHub. It is public by design (device flow
 * needs no client secret). See docs/setup.md for how to register your own.
 */
export const DEFAULT_CLIENT_ID = 'Ov23lieo0g3A101CEKND';

export interface Endpoints {
  clientId: string;
  webUrl: string;
  apiUrl: string;
  /** Clone URL template with {owner} and {repo}. */
  remoteTemplate: string;
  /** Explicit LFS URL template (only for the dev server; GitHub derives it). */
  lfsTemplate?: string;
  /** URL prefix the token is sent to by Git and Git LFS. */
  authPrefix: string;
  dev: boolean;
}

export function loadEndpoints(env: NodeJS.ProcessEnv = process.env): Endpoints {
  const dev = Boolean(env.MINIVAULT_GITHUB_WEB);
  return {
    clientId: env.MINIVAULT_CLIENT_ID ?? DEFAULT_CLIENT_ID,
    webUrl: env.MINIVAULT_GITHUB_WEB ?? 'https://github.com',
    apiUrl: env.MINIVAULT_GITHUB_API ?? 'https://api.github.com',
    remoteTemplate: env.MINIVAULT_GIT_REMOTE ?? 'https://github.com/{owner}/{repo}.git',
    lfsTemplate: env.MINIVAULT_LFS_URL,
    authPrefix: env.MINIVAULT_AUTH_PREFIX ?? 'https://github.com/',
    dev,
  };
}

export function fill(template: string, owner: string, repo: string): string {
  return template.replaceAll('{owner}', owner).replaceAll('{repo}', repo);
}
