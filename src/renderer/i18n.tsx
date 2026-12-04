// React glue for the shared i18n module.
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import { t as translate, type Lang, type MessageKey, type Params } from '../i18n/index.ts';

interface I18n {
  lang: Lang;
  setLang(lang: Lang): void;
  t(key: MessageKey, params?: Params): string;
}

const Ctx = createContext<I18n | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Lang | null>(null);

  useEffect(() => {
    window.minivault.getSettings().then((s) => setLangState(s.language));
  }, []);

  useEffect(() => {
    if (lang) document.documentElement.lang = lang;
  }, [lang]);

  if (!lang) return null;

  const value: I18n = {
    lang,
    setLang: (l) => {
      setLangState(l);
      window.minivault.setLanguage(l);
    },
    t: (key, params) => translate(lang, key, params),
  };
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>;
}

export function useI18n(): I18n {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useI18n must be used inside I18nProvider');
  return ctx;
}
