// Keeps the GitHub sign-in between app starts, without the macOS Keychain or Windows
// Credential Manager (they show system prompts that look alarming for an unsigned app).
//
// - "Remember me" on: the token is stored in MiniVault's own settings folder, readable only by
//   your user account (file mode 0600 on macOS; on Windows the AppData folder is private to
//   your account). This is the same approach as tools like the GitHub CLI or Git's credential
//   store when no key store is used.
// - "Remember me" off: the token is kept in memory only; you sign in again at the next start.
//
// Signing out deletes the file. The token can also be revoked at any time on GitHub under
// Settings → Applications → Authorized OAuth Apps.
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

const file = () => path.join(app.getPath('userData'), 'session.json');
// Files written by earlier versions (0.1.0). Removed without being read, so no key store prompt appears.
const legacy = () => [path.join(app.getPath('userData'), 'token.bin'), path.join(app.getPath('userData'), 'token.dev.txt')];

export function loadToken(): string | null {
  for (const f of legacy()) fs.rmSync(f, { force: true });
  try {
    const data = JSON.parse(fs.readFileSync(file(), 'utf8')) as { token?: unknown };
    return typeof data.token === 'string' && data.token ? data.token : null;
  } catch {
    return null;
  }
}

export function saveToken(token: string, remember: boolean): void {
  if (!remember) return deleteToken();
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = `${file()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ token }), { mode: 0o600 });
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
