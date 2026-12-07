// Scrambles the Google client secret for release builds (see src/main/embedded-secret.ts,
// which has the inverse). Not encryption: the app must be able to read it, so this only keeps
// it from being found as plain text in the app's files.
import { randomBytes } from 'node:crypto';

export function scramble(secret) {
  const d = Buffer.from(secret, 'utf8');
  const k = randomBytes(32);
  const out = Buffer.alloc(d.length);
  for (let i = 0; i < d.length; i++) out[i] = d[i] ^ k[(i * 7 + 3) % k.length] ^ ((i * 31) & 0xff);
  const enc = (b) => b.toString('base64').split('').reverse().join('');
  return `${enc(k)}.${enc(out)}`;
}
