import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import { LANGUAGES, isLang, type Lang } from '../i18n/index.ts';
import { I18nProvider, useI18n } from './i18n.tsx';

interface Versions {
  git: string;
  lfs: string;
  app: string;
}

declare global {
  interface Window {
    minivault: {
      versions(): Promise<Versions>;
      getSettings(): Promise<{ language: Lang }>;
      setLanguage(lang: Lang): Promise<{ language: Lang }>;
    };
  }
}

function LanguagePicker() {
  const { lang, setLang, t } = useI18n();
  return (
    <label className="lang">
      {t('settings.language')}{' '}
      <select value={lang} onChange={(e) => isLang(e.target.value) && setLang(e.target.value)}>
        {LANGUAGES.map((l) => (
          <option key={l.code} value={l.code}>
            {l.name}
          </option>
        ))}
      </select>
    </label>
  );
}

function App() {
  const { t } = useI18n();
  const [v, setV] = useState<Versions | null>(null);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => {
    window.minivault.versions().then(setV, (e) => setErr(String(e)));
  }, []);
  return (
    <div>
      <header>
        <h1>{t('app.name')}</h1>
        <LanguagePicker />
      </header>
      {err && <p className="error">{t('app.error', { message: err })}</p>}
      {!v && !err && <p>{t('app.starting')}</p>}
      {v && (
        <ul>
          <li>
            {t('app.version')}: <code>{v.app}</code>
          </li>
          <li>
            {t('app.bundledGit')}: <code>{v.git}</code>
          </li>
          <li>
            {t('app.bundledLfs')}: <code>{v.lfs}</code>
          </li>
        </ul>
      )}
    </div>
  );
}

createRoot(document.getElementById('root')!).render(
  <I18nProvider>
    <App />
  </I18nProvider>,
);
