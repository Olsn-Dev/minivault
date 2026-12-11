// Small JSON settings file in the user's app data folder.
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { detectLanguage, isLang, type Lang } from '../i18n/index.ts';
import type { PresenceMode, Theme, VaultRef } from '../shared/api.ts';

export interface Settings {
  language: Lang;
  vaults: VaultRef[];
  lastVault?: string;
  /** Light, dark, or follow the operating system. */
  theme: Theme;
  /** The getting-started guide has been shown once. */
  tutorialSeen: boolean;
  /** Write the version and revision into SolidWorks files (Windows, needs SolidWorks). */
  writeProperties: boolean;
  /** Notifications for mentions, to-dos and reviews (undefined: not chosen yet). */
  notifications?: boolean;
  /** What to share with the team (undefined: not chosen yet). */
  presence?: PresenceMode;
  /** Shown as away until changed back, whether the computer is in use or not. */
  away?: boolean;
  /** What was shared before the person hid themself, given back when they show themself again. */
  presenceBefore?: PresenceMode;
  /** Also offer beta versions (GitHub pre-releases) when looking for updates. */
  betaUpdates?: boolean;
}

const file = () => path.join(app.getPath('userData'), 'settings.json');

export function loadSettings(): Settings {
  let stored: Partial<Settings> = {};
  try {
    stored = JSON.parse(fs.readFileSync(file(), 'utf8'));
  } catch {
    // first start or unreadable file: use defaults
  }
  return {
    language: isLang(stored.language) ? stored.language : detectLanguage(app.getPreferredSystemLanguages()[0] ?? app.getLocale()),
    vaults: Array.isArray(stored.vaults) ? stored.vaults.filter((v) => v && typeof v.dir === 'string') : [],
    lastVault: typeof stored.lastVault === 'string' ? stored.lastVault : undefined,
    theme: stored.theme === 'light' || stored.theme === 'dark' ? stored.theme : 'system',
    tutorialSeen: stored.tutorialSeen === true,
    writeProperties: stored.writeProperties === true,
    notifications: typeof stored.notifications === 'boolean' ? stored.notifications : undefined,
    presence: isPresenceMode(stored.presence) ? stored.presence : undefined,
    away: stored.away === true,
    presenceBefore: isPresenceMode(stored.presenceBefore) ? stored.presenceBefore : undefined,
    betaUpdates: stored.betaUpdates === true,
  };
}

const isPresenceMode = (v: unknown): v is PresenceMode => v === 'off' || v === 'online' || v === 'activity';

export function saveSettings(settings: Settings): void {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = file() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
  fs.renameSync(tmp, file());
}
