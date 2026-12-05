// Where MiniVault talks to. Defaults to github.com; every value can be overridden with
// environment variables, which is how the local dev server (npm run dev) is used.

/**
 * Client ID of the MiniVault GitHub App. It is public by design: the device flow, and
 * renewing its tokens, need no client secret. See docs/setup.md for how to register your own.
 */
export const DEFAULT_CLIENT_ID = 'Iv23liP0JFyRmn608DTy';
/** The app's name in GitHub URLs (github.com/apps/<slug>), where people install it. */
export const DEFAULT_APP_SLUG = 'minivault-plm';

export interface Endpoints {
  clientId: string;
  appSlug: string;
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
    appSlug: env.MINIVAULT_APP_SLUG ?? DEFAULT_APP_SLUG,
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
