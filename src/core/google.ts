// Google sign-in for vaults that keep their files in Google Drive (2.0, see docs/drive-storage.md).
//
// OAuth device flow ("TVs and Limited Input devices" client), like the GitHub sign-in: MiniVault
// shows a code, the person approves it at google.com/device. Only the drive.file scope is asked
// for, so Google's app verification stays free.
//
// Google's token endpoint wants the client secret even for this kind of client. Google treats it
// as not confidential for installed apps, but it is never stored in this repository: release
// builds carry it scrambled (src/main/embedded-secret.ts), development reads it from a file
// (src/main/google-store.ts).
// Uses plain fetch, no Electron imports, so it can be tested with plain Node.
import { DRIVE_SCOPE } from './drive.ts';
import type { DeviceCode, TokenSet } from './github.ts';

export interface GoogleEndpoints {
  /** e.g. https://oauth2.googleapis.com */
  oauthUrl: string;
  clientId: string;
  /** A function, so the secret is only put together when a request needs it. */
  clientSecret?: string | (() => string | undefined);
}

export const GOOGLE_OAUTH = 'https://oauth2.googleapis.com';

export type GoogleErrorCode = 'notConfigured' | 'expired' | 'denied' | 'unauthorized' | 'network' | 'unknown';

export class GoogleError extends Error {
  readonly code: GoogleErrorCode;
  constructor(code: GoogleErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

type Sleep = (ms: number, signal?: AbortSignal) => Promise<void>;
const defaultSleep: Sleep = (ms, signal) =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => {
      clearTimeout(t);
      reject(signal.reason ?? new Error('aborted'));
    }, { once: true });
  });

export class GoogleAuth {
  private readonly endpoints: GoogleEndpoints;

  constructor(endpoints: GoogleEndpoints) {
    this.endpoints = endpoints;
  }

  private clientSecret(): string | undefined {
    const s = this.endpoints.clientSecret;
    return typeof s === 'function' ? s() : s;
  }

  get configured(): boolean {
    return Boolean(this.endpoints.clientId && this.clientSecret());
  }

  private secret(): Record<string, string> {
    const secret = this.clientSecret();
    if (!this.endpoints.clientId || !secret) throw new GoogleError('notConfigured', 'No Google OAuth client configured on this computer.');
    return { client_id: this.endpoints.clientId, client_secret: secret };
  }

  private async form(path: string, params: Record<string, string>): Promise<Record<string, unknown>> {
    let res: Response;
    try {
      res = await fetch(`${this.endpoints.oauthUrl.replace(/\/+$/, '')}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: new URLSearchParams(params).toString(),
      });
    } catch (e) {
      throw new GoogleError('network', `Could not reach Google: ${(e as Error).message}`);
    }
    // Errors such as authorization_pending come back with a 4xx status and a JSON body.
    try {
      return (await res.json()) as Record<string, unknown>;
    } catch {
      throw new GoogleError(res.status >= 500 ? 'network' : 'unknown', `Unexpected answer from Google (HTTP ${res.status}).`);
    }
  }

  async requestDeviceCode(): Promise<DeviceCode> {
    if (!this.configured) throw new GoogleError('notConfigured', 'No Google OAuth client configured on this computer.');
    const body = await this.form('/device/code', { client_id: this.endpoints.clientId, scope: DRIVE_SCOPE });
    if (typeof body.device_code !== 'string') {
      throw new GoogleError('unknown', String(body.error_description ?? body.error ?? 'Unexpected answer from Google.'));
    }
    return {
      deviceCode: body.device_code,
      userCode: String(body.user_code),
      verificationUri: String(body.verification_url ?? body.verification_uri),
      interval: Number(body.interval ?? 5),
      expiresIn: Number(body.expires_in ?? 1800),
    };
  }

  /** Polls until the person has approved the code. Honors slow_down; rejects with expired / denied / abort. */
  async pollForToken(code: DeviceCode, signal?: AbortSignal, sleep: Sleep = defaultSleep): Promise<TokenSet> {
    let interval = code.interval;
    const deadline = Date.now() + code.expiresIn * 1000;
    while (Date.now() < deadline) {
      await sleep(interval * 1000, signal);
      const body = await this.form('/token', {
        ...this.secret(),
        device_code: code.deviceCode,
        grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      });
      if (typeof body.access_token === 'string') return tokenSet(body);
      switch (body.error) {
        case 'authorization_pending':
          continue;
        case 'slow_down':
          interval += 5;
          continue;
        case 'expired_token':
          throw new GoogleError('expired', 'The code expired.');
        case 'access_denied':
          throw new GoogleError('denied', 'Sign-in was cancelled.');
        default:
          throw new GoogleError('unknown', String(body.error_description ?? body.error ?? 'Unknown error'));
      }
    }
    throw new GoogleError('expired', 'The code expired.');
  }

  /**
   * A new access token from the refresh token. Google keeps the refresh token (it does not
   * rotate), so it is carried over. Rejects with 'unauthorized' when it no longer works:
   * revoked, or older than 7 days while the app is in "Testing" on Google Cloud.
   */
  async refresh(refreshToken: string): Promise<TokenSet> {
    const body = await this.form('/token', { ...this.secret(), grant_type: 'refresh_token', refresh_token: refreshToken });
    if (typeof body.access_token === 'string') return { ...tokenSet(body), refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : refreshToken };
    if (body.error === 'invalid_grant' || body.error === 'unauthorized_client' || body.error === 'invalid_client') {
      throw new GoogleError('unauthorized', String(body.error_description ?? body.error));
    }
    throw new GoogleError('unknown', String(body.error_description ?? body.error ?? 'Unknown error'));
  }
}

function tokenSet(body: Record<string, unknown>): TokenSet {
  return {
    token: String(body.access_token),
    refreshToken: typeof body.refresh_token === 'string' ? body.refresh_token : undefined,
    expiresAt: typeof body.expires_in === 'number' ? Date.now() + body.expires_in * 1000 : undefined,
  };
}

/** The client id and secret in the JSON file Google Cloud lets you download for an OAuth client. */
export function parseClientFile(text: string): { clientId: string; clientSecret: string } | null {
  try {
    const v = JSON.parse(text) as Record<string, { client_id?: unknown; client_secret?: unknown }>;
    const c = v.installed ?? v.web ?? (v as unknown as { client_id?: unknown; client_secret?: unknown });
    if (typeof c?.client_id === 'string' && typeof c.client_secret === 'string' && c.client_id && c.client_secret) {
      return { clientId: c.client_id, clientSecret: c.client_secret };
    }
  } catch {
    // not JSON
  }
  return null;
}
