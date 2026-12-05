// Keeps the GitHub sign-in between app starts, without the macOS Keychain or Windows
// Credential Manager (they show system prompts that look alarming for an unsigned app).
//
// - "Remember me" on: the tokens are stored in MiniVault's own settings folder, readable only by
//   your user account (file mode 0600 on macOS; on Windows the AppData folder is private to
//   your account). This is the same approach as tools like the GitHub CLI or Git's credential
//   store when no key store is used.
// - "Remember me" off: the tokens are kept in memory only; you sign in again at the next start.
//
// The token reaches only the repositories you chose for MiniVault on GitHub, and expires after
// 8 hours; the refresh token (valid for 6 months) renews it. Signing out deletes the file.
// Access can also be removed at any time on GitHub under Settings → Applications.
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import type { TokenSet } from '../core/github.ts';

const file = () => path.join(app.getPath('userData'), 'session.json');
// Files written by earlier versions (0.1.0). Removed without being read, so no key store prompt appears.
const legacy = () => [path.join(app.getPath('userData'), 'token.bin'), path.join(app.getPath('userData'), 'token.dev.txt')];

/** Marks sessions of the GitHub App (0.3.0 and later); older files hold an OAuth app token. */
const KIND = 'github-app';

export type StoredSession = { kind: 'session'; tokens: TokenSet } | { kind: 'oldSignIn' } | { kind: 'none' };

export function loadSession(): StoredSession {
  for (const f of legacy()) fs.rmSync(f, { force: true });
  let data: { kind?: unknown; token?: unknown; refreshToken?: unknown; expiresAt?: unknown; refreshExpiresAt?: unknown };
  try {
    data = JSON.parse(fs.readFileSync(file(), 'utf8'));
  } catch {
    return { kind: 'none' };
  }
  if (typeof data.token !== 'string' || !data.token) return { kind: 'none' };
  // A token of the old OAuth app reaches every repository. Drop it, so the user signs in
  // again and chooses which repositories MiniVault may use.
  if (data.kind !== KIND) {
    deleteToken();
    return { kind: 'oldSignIn' };
  }
  const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
  return {
    kind: 'session',
    tokens: {
      token: data.token,
      refreshToken: typeof data.refreshToken === 'string' ? data.refreshToken : undefined,
      expiresAt: num(data.expiresAt),
      refreshExpiresAt: num(data.refreshExpiresAt),
    },
  };
}

export function saveSession(tokens: TokenSet, remember: boolean): void {
  if (!remember) return deleteToken();
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ kind: KIND, ...tokens }), { mode: 0o600 });
  fs.renameSync(tmp, file());
  try {
    fs.chmodSync(file(), 0o600);
  } catch {
    // Not supported on every file system; the folder is private to the user anyway.
  }
}

export function deleteToken(): void {
  fs.rmSync(file(), { force: true });
}
