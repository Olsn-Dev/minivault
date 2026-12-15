import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import type { Lang } from '../i18n/index.ts';
import type { GitHubUser } from '../core/github.ts';
import type { AppInfo, ErrorInfo, FileLink, VaultRef } from '../shared/api.ts';
import { mv, onLink } from './api.ts';
import { I18nProvider, useI18n } from './i18n.tsx';
import { NotConfigured, SignIn } from './SignIn.tsx';
import { VaultPicker } from './VaultPicker.tsx';
import { VaultView } from './VaultView.tsx';
import { Appear, Brand, Toast } from './ui.tsx';
import { UpdateProvider } from './Update.tsx';
import { setBeta } from './beta.ts';
import { setUpScrollbars } from './scrollbars.ts';
import { PrefsProvider, applyBackdrop, applyDensity, applyGlass, applyLayout, applyModules, loadBackdrop, loadDensity, loadGlass, loadLayout, loadModules } from './Prefs.tsx';

applyGlass(loadGlass());
applyDensity(loadDensity());
applyModules(loadModules());
applyBackdrop(loadBackdrop());
applyLayout(loadLayout());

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
  const screenRef = useRef(screen);
  screenRef.current = screen;
  /** A minivault:// link to show in the open vault (a new object each time, so the same link works twice). */
  const [link, setLink] = useState<FileLink | null>(null);
  const [toast, setToast] = useState<string | null>(null);

  const sameVault = (v: VaultRef, l: FileLink) => v.owner.toLowerCase() === l.owner.toLowerCase() && v.repo.toLowerCase() === l.repo.toLowerCase();

  /** Shows a clicked link: in the open vault, or by opening the vault it points to. */
  async function followLink(user?: GitHubUser): Promise<boolean> {
    const s = screenRef.current;
    const who = user ?? (s.kind === 'vault' || s.kind === 'picker' ? s.user : undefined);
    if (!who) return false; // not signed in yet: kept until after sign-in
    const l = await mv.takeLink();
    if (!l) return false;
    void mv.focusWindow();
    if (s.kind === 'vault' && sameVault(s.vault, l)) {
      setLink({ ...l });
      return true;
    }
    const known = (await mv.knownVaults()).find((v) => sameVault(v, l));
    if (!known) {
      setToast(t('link.noVault', { vault: `${l.owner}/${l.repo}` }));
      return false;
    }
    if (s.kind === 'vault') await mv.closeVault();
    const o = await mv.openVault(known.dir);
    if (!o.ok) return false;
    setScreen({ kind: 'vault', user: who, vault: o.value });
    setLink({ ...l });
    return true;
  }

  useEffect(() => onLink(() => void followLink()), []);

  async function boot() {
    setScreen({ kind: 'loading' });
    const r = await mv.currentUser();
    if (!r.ok) return setScreen({ kind: 'startError', error: r.error });
    const { user, configured, oldSignIn } = r.value;
    if (!user) return setScreen(configured ? { kind: 'signIn', oldSignIn } : { kind: 'notConfigured' });
    await afterSignIn(user);
  }

  async function afterSignIn(user: GitHubUser) {
    // Started by clicking a link: open that vault instead.
    if (await followLink(user)) return;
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

  return <>
    {view()}
    <Appear show={Boolean(toast)}>{() => <Toast text={toast!} onDone={() => setToast(null)} />}</Appear>
  </>;

  function view() {
  switch (screen.kind) {
    case 'loading':
      return <div className="center"><span className="spinner" /></div>;
    case 'startError':
      return (
        <div className="center">
          <div className="card stack">
            <Brand />
            <div className="warnbox" role="alert">{tErr(screen.error)}</div>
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
          link={link}
        />
      );
  }
  }
}

function Root() {
  const [info, setInfo] = useState<AppInfo | null>(null);
  const [lang, setLang] = useState<Lang>('en');
  useEffect(() => {
    mv.appInfo().then((i) => {
      setBeta(i.betaReadOnly === true);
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

setUpScrollbars();
createRoot(document.getElementById('root')!).render(<Root />);
