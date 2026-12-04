// Tiny i18n layer shared by the core, the main process and the UI.
import { en } from './en.ts';
import { sv } from './sv.ts';

export type Lang = 'en' | 'sv';
export type MessageKey = keyof typeof en;
export type Params = Record<string, string | number>;

export const LANGUAGES: { code: Lang; name: string }[] = [
  { code: 'en', name: 'English' },
  { code: 'sv', name: 'Svenska' },
];

const dictionaries: Record<Lang, Record<MessageKey, string>> = { en, sv };

export function t(lang: Lang, key: MessageKey, params: Params = {}): string {
  const template = dictionaries[lang]?.[key] ?? en[key] ?? key;
  return template.replace(/\{(\w+)\}/g, (_, name: string) => (name in params ? String(params[name]) : `{${name}}`));
}

/** Swedish for Swedish system locales, English for everything else. */
export function detectLanguage(locale: string | undefined): Lang {
  return locale?.toLowerCase().startsWith('sv') ? 'sv' : 'en';
}

export function isLang(value: unknown): value is Lang {
  return value === 'en' || value === 'sv';
}
