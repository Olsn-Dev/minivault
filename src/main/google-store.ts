// The Google sign-in for Drive storage (2.0), kept like the GitHub one (see token-store.ts):
// files in MiniVault's own settings folder, readable only by your user account. Never the macOS
// Keychain, Windows Credential Manager or Electron's safeStorage.
//
// - google-session.json: the refresh token, only with "Remember me".
// - google-access.json: the current access token (valid for one hour) and nothing else. Git LFS
//   starts MiniVault's Drive transfer agent as a separate program, which reads it from here.
//   Removed when MiniVault quits without "Remember me", and at sign-out.
// - The OAuth client: Google wants its secret even for this kind of client. It is not part of
//   MiniVault's source. Release builds carry it scrambled (embedded-secret.ts); otherwise
//   MiniVault reads the JSON file downloaded from Google Cloud (see clientFileCandidates).
import { app } from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TokenSet } from '../core/github.ts';
import { parseClientFile } from '../core/google.ts';

const dir = () => app.getPath('userData');
const sessionFile = () => path.join(dir(), 'google-session.json');
export const accessTokenFile = () => path.join(dir(), 'google-access.json');

function writePrivate(file: string, data: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(tmp, file);
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // Not supported on every file system; the folder is private to the user anyway.
  }
}

export function loadGoogleSession(): TokenSet | null {
  try {
    const v = JSON.parse(fs.readFileSync(sessionFile(), 'utf8')) as Partial<TokenSet>;
    return typeof v.refreshToken === 'string' && v.refreshToken ? { token: String(v.token ?? ''), refreshToken: v.refreshToken, expiresAt: v.expiresAt } : null;
  } catch {
    return null;
  }
}

/** Saves the session (with "Remember me") and always the access token for the agent. */
export function saveGoogleSession(t: TokenSet, remember: boolean): void {
  if (remember) writePrivate(sessionFile(), t);
  else fs.rmSync(sessionFile(), { force: true });
  writePrivate(accessTokenFile(), { accessToken: t.token, expiresAt: t.expiresAt });
}

export function deleteGoogleSession(keepRefresh = false): void {
  if (!keepRefresh) fs.rmSync(sessionFile(), { force: true });
  fs.rmSync(accessTokenFile(), { force: true });
}

/**
 * Where MiniVault looks for the OAuth client file from Google Cloud, in this order:
 * MINIVAULT_GOOGLE_CLIENT_FILE, google-client.json in MiniVault's settings folder, then any
 * client_secret*.json in ~/MiniVault-google/.
 */
function clientFileCandidates(): string[] {
  const out: string[] = [];
  if (process.env.MINIVAULT_GOOGLE_CLIENT_FILE) out.push(process.env.MINIVAULT_GOOGLE_CLIENT_FILE);
  out.push(path.join(dir(), 'google-client.json'));
  const home = path.join(os.homedir(), 'MiniVault-google');
  try {
    for (const f of fs.readdirSync(home).sort()) if (/^client_secret.*\.json$/i.test(f)) out.push(path.join(home, f));
  } catch {
    // no such folder
  }
  return out;
}

/** The client secret for `clientId`, read from the first matching client file. */
export function loadGoogleClientSecret(clientId: string): string | undefined {
  for (const f of clientFileCandidates()) {
    let text: string;
    try {
      text = fs.readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    const c = parseClientFile(text);
    if (c && c.clientId === clientId) return c.clientSecret;
  }
  return undefined;
}

/** Where to put the client file, for the message shown when it is missing. */
export const clientFileHint = () => path.join(os.homedir(), 'MiniVault-google');
