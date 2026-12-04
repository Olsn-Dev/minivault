// Small JSON settings file in the user's app data folder.
import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { detectLanguage, isLang, type Lang } from '../i18n/index.ts';
import type { VaultRef } from '../shared/api.ts';

export interface Settings {
  language: Lang;
  vaults: VaultRef[];
  lastVault?: string;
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
  };
}

export function saveSettings(settings: Settings): void {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  const tmp = file() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(settings, null, 2));
  fs.renameSync(tmp, file());
}
