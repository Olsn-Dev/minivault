// The Google OAuth client secret of release builds (2.0, see docs/drive-storage.md).
//
// It is never in this repository. The release workflow passes the GitHub Actions secret
// GOOGLE_CLIENT_SECRET to scripts/build.mjs, which puts it into dist/main.mjs scrambled with
// a key made new for every build, so it is not in the app as plain text. This makes copying it
// harder, not impossible: an installed app must be able to read it, so anyone determined can.
// Google treats this secret as not confidential for installed apps. If it is misused, the owner
// replaces it in Google Cloud and releases a new version.
//
// It lives only in the main process: never in the window (renderer), never given to the Drive
// transfer agent, and only put together at the moment a request to Google needs it.

declare const __MV_GOOGLE_CLIENT__: string | undefined;

/** Undefined in development builds (they read the client file, see google-store.ts). */
export function embeddedGoogleSecret(): string | undefined {
  const blob = typeof __MV_GOOGLE_CLIENT__ === 'string' ? __MV_GOOGLE_CLIENT__ : '';
  if (!blob) return undefined;
  return unscramble(blob);
}

/** Inverse of scramble() in scripts/build.mjs. */
export function unscramble(blob: string): string {
  const [k, d] = blob.split('.').map((p) => Buffer.from(p.split('').reverse().join(''), 'base64'));
  const out = Buffer.alloc(d.length);
  for (let i = 0; i < d.length; i++) out[i] = d[i] ^ k[(i * 7 + 3) % k.length] ^ ((i * 31) & 0xff);
  return out.toString('utf8');
}
