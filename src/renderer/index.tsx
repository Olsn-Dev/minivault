import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import type { Lang } from '../i18n/index.ts';
import type { GitHubUser } from '../core/github.ts';
import type { AppInfo, ErrorInfo, VaultRef } from '../shared/api.ts';
import { mv } from './api.ts';
import { I18nProvider, useI18n } from './i18n.tsx';
import { NotConfigured, SignIn } from './SignIn.tsx';
import { VaultPicker } from './VaultPicker.tsx';
import { VaultView } from './VaultView.tsx';
import { Brand } from './ui.tsx';
import { UpdateProvider } from './Update.tsx';
import { PrefsProvider } from './Prefs.tsx';

type Screen =
  | { kind: 'loading' }
  | { kind: 'startError'; error: ErrorInfo }
  | { kind: 'notConfigured' }
  | { kind: 'signIn'; oldSignIn?: boolean }
  | { kind: 'picker'; user: GitHubUser }
  | { kind: 'vault'; user: GitHubUser; vault: VaultRef };

function App({ info }: { info: AppInfo }) {
  const { t, tErr } = useI18n();
  const [screen, setScreen] = useState<Screen>({ kind: 'loading' });

  async function boot() {
    setScreen({ kind: 'loading' });
    const r = await mv.currentUser();
    if (!r.ok) return setScreen({ kind: 'startError', error: r.error });
    const { user, configured, oldSignIn } = r.value;
    if (!user) return setScreen(configured ? { kind: 'signIn', oldSignIn } : { kind: 'notConfigured' });
    await afterSignIn(user);
  }

  async function afterSignIn(user: GitHubUser) {
    // Re-open the vault used last time, if any.
    const known = await mv.knownVaults();
    if (known.length > 0) {
      const last = known[0];
      const o = await mv.openVault(last.dir);
      if (o.ok) return setScreen({ kind: 'vault', user, vault: o.value });
    }
    setScreen({ kind: 'picker', user });
  }

  async function signOut() {
    await mv.signOut();
    setScreen({ kind: 'signIn' });
  }

  useEffect(() => {
    boot();
  }, []);

  switch (screen.kind) {
    case 'loading':
      return <div className="center"><span className="spinner" /></div>;
    case 'startError':
      return (
        <div className="center">
          <div className="card stack">
            <Brand />
            <div className="warnbox">{tErr(screen.error)}</div>
            <div className="row"><button className="primary" onClick={boot}>{t('common.retry')}</button></div>
          </div>
        </div>
      );
    case 'notConfigured':
      return <NotConfigured />;
    case 'signIn':
      return <SignIn onSignedIn={afterSignIn} oldSignIn={screen.oldSignIn} />;
    case 'picker':
      return <VaultPicker user={screen.user} onOpened={(vault) => setScreen({ kind: 'vault', user: screen.user, vault })} onSignOut={signOut} />;
    case 'vault':
      return (
        <VaultView
          key={screen.vault.dir}
          vault={screen.vault}
          user={screen.user}
          platform={info.platform}
          onClose={async () => {
            await mv.closeVault();
            setScreen({ kind: 'picker', user: screen.user });
          }}
          onSignOut={signOut}
        />
      );
  }
}

function Root() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [lang, setLang] = useState<Lang>('en');
  useEffect(() => {
    mv.appInfo().then((i) => {
      setInfo(i);
      setLang(i.language);
    });
  }, []);
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  if (!info) return null;
  return (
    <I18nProvider lang={lang} setLang={(l) => { setLang(l); mv.setLanguage(l); }}>
      <PrefsProvider initialTheme={info.theme} showGuide={!info.tutorialSeen}>
        <UpdateProvider version={info.version}>
          <App info={info} />
        </UpdateProvider>
      </PrefsProvider>
    </I18nProvider>
  );
}

createRoot(document.getElementById('root')!).render(<Root />);
