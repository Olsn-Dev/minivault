// React glue for the shared i18n module.
import { createContext, useContext, type ReactNode } from 'react';
import { t as translate, type Lang, type MessageKey, type Params } from '../i18n/index.ts';
import type { ErrorInfo } from '../shared/api.ts';

export interface I18n {
  lang: Lang;
  setLang(lang: Lang): void;
  t(key: MessageKey, params?: Params): string;
  /** Translates an error from the main process. */
  tErr(error: ErrorInfo): string;
}

const Ctx = createContext<I18n | null>(null);

export function I18nProvider({ lang, setLang, children }: { lang: Lang; setLang(l: Lang): void; children: ReactNode }) {
  const t = (key: MessageKey, params?: Params) => translate(lang, key, params);
  const value: I18n = { lang, setLang, t, tErr: (e) => t(e.key, e.params) };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useI18n must be used inside I18nProvider');
  return ctx;
}
