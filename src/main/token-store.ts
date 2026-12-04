// Stores the GitHub token encrypted with the OS key store (Windows DPAPI / macOS Keychain)
// through Electron's safeStorage. The token is never written in plain text.
import { app, safeStorage } from 'electron';
import fs from 'node:fs';
import path from 'node:path';

const file = () => path.join(app.getPath('userData'), 'token.bin');

// The local dev server (npm run dev) hands out fake tokens. Those are kept in plain text
// so that no OS key store prompt appears. Never active against real GitHub.
const plainDev = () => Boolean(process.env.MINIVAULT_GITHUB_WEB) && process.env.MINIVAULT_PLAIN_TOKEN === '1';
const devFile = () => path.join(app.getPath('userData'), 'token.dev.txt');

export function loadToken(): string | null {
  try {
    if (plainDev()) return fs.readFileSync(devFile(), 'utf8');
    if (!safeStorage.isEncryptionAvailable()) return null;
    return safeStorage.decryptString(fs.readFileSync(file()));
  } catch {
    return null;
  }
}

/** Returns false if the OS key store is unavailable (the token is then kept in memory only). */
export function saveToken(token: string): boolean {
  if (plainDev()) {
    fs.mkdirSync(path.dirname(devFile()), { recursive: true });
    fs.writeFileSync(devFile(), token, { mode: 0o600 });
    return true;
  }
  if (!safeStorage.isEncryptionAvailable()) return false;
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), safeStorage.encryptString(token), { mode: 0o600 });
  return true;
}

export function deleteToken(): void {
  fs.rmSync(file(), { force: true });
  fs.rmSync(devFile(), { force: true });
}
