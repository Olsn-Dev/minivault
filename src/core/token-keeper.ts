// Keeps a token fresh (the GitHub App's, and Google's for Drive storage). A token lasts 8 hours; shortly before it runs out it is
// renewed with the refresh token (no client secret needed, see github.ts). Only one renewal
// runs at a time: a refresh token works once, so two at once would sign the user out.
// No Electron imports here, so it can be tested with plain Node.
import type { TokenSet } from './github.ts';

/** Anything that renews tokens; it rejects with an error whose code is 'unauthorized' when the refresh token is dead. */
export interface Refresher {
  refresh(refreshToken: string): Promise<TokenSet>;
}

/** Renew when the token expires within this time. */
export const REFRESH_MARGIN_MS = 10 * 60_000;

export class TokenKeeper {
  private current: TokenSet | null = null;
  private running: Promise<void> | null = null;

  /**
   * `onChange` is called with the new tokens after a renewal (to save them and hand them to
   * Git), and with null when the refresh token is no longer valid (the user must sign in).
   */
  private readonly client: Refresher;
  private readonly onChange: (tokens: TokenSet | null) => void;
  private readonly now: () => number;

  constructor(client: Refresher, onChange: (tokens: TokenSet | null) => void, now: () => number = Date.now) {
    this.client = client;
    this.onChange = onChange;
    this.now = now;
  }

  get tokens(): TokenSet | null {
    return this.current;
  }

  set(tokens: TokenSet | null): void {
    this.current = tokens;
  }

  /** Renews the token if it expires soon. Network errors are left for the next try. */
  async ensureFresh(): Promise<void> {
    const t = this.current;
    if (!t?.refreshToken || !t.expiresAt || t.expiresAt - this.now() > REFRESH_MARGIN_MS) return;
    this.running ??= (async () => {
      try {
        const fresh = await this.client.refresh(t.refreshToken!);
        if (this.current !== t) return; // signed out or in again meanwhile
        this.current = fresh;
        this.onChange(fresh);
      } catch (e) {
        if ((e as { code?: unknown } | null)?.code === 'unauthorized') {
          if (this.current === t) {
            this.current = null;
            this.onChange(null);
          }
        } else {
          console.error('token refresh failed', e);
        }
      } finally {
        this.running = null;
      }
    })();
    await this.running;
  }
}
