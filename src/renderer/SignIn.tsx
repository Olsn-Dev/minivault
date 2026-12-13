import { useEffect, useRef, useState } from 'react';
import type { GitHubUser } from '../core/github.ts';
import type { DeviceStart, ErrorInfo } from '../shared/api.ts';
import { mv } from './api.ts';
import { useI18n } from './i18n.tsx';
import { Brand } from './ui.tsx';

export function NotConfigured() {
  const { t } = useI18n();
  return (
    <div className="center">
      <div className="card stack">
        <Brand />
        <h2>{t('signin.notConfiguredTitle')}</h2>
        <p className="muted">{t('signin.notConfiguredText')}</p>
      </div>
    </div>
  );
}

export function SignIn({ onSignedIn, oldSignIn }: { onSignedIn(user: GitHubUser): void; oldSignIn?: boolean }) {
  const { t, tErr } = useI18n();
  const [device, setDevice] = useState<DeviceStart | null>(null);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const [starting, setStarting] = useState(false);
  const [remember, setRemember] = useState(true);
  const active = useRef(true);

  useEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      mv.cancelSignIn();
    };
  }, []);

  async function start() {
    setError(null);
    setStarting(true);
    const r = await mv.startSignIn();
    setStarting(false);
    if (!r.ok) return setError(r.error);
    setDevice(r.value);
    await mv.openSignInPage();
    const w = await mv.waitSignIn(remember);
    if (!active.current) return;
    if (w.ok) onSignedIn(w.value);
    else {
      setDevice(null);
      if (w.error.key !== 'err.unexpected' || !String(w.error.params.details).includes('cancel')) setError(w.error);
    }
  }

  async function cancel() {
    await mv.cancelSignIn();
    setDevice(null);
  }

  return (
    <div className="center">
      <div className="card stack">
        <Brand subtitle={t('signin.tagline')} />
        {!device && (
          <>
            <h2>{t('signin.title')}</h2>
            {oldSignIn && <div className="infobox">{t('signin.newApp')}</div>}
            <p className="muted">{t('signin.text')}</p>
            <p className="muted small">{t('signin.access')}</p>
            {error && <div className="warnbox" role="alert">{tErr(error)}</div>}
            <label className="row" style={{ alignItems: 'flex-start' }}>
              <input type="checkbox" checked={remember} onChange={(e) => setRemember(e.target.checked)} />
              <span>
                {t('signin.remember')}
                <span className="muted small" style={{ display: 'block', marginTop: 4 }}>{t('signin.rememberHint')}</span>
              </span>
            </label>
            <div className="row">
              <button className="primary" onClick={start} disabled={starting}>
                {starting ? <span className="spinner" /> : null} {t('signin.button')}
              </button>
            </div>
          </>
        )}
        {device && (
          <>
            <h2>{t('signin.codeTitle')}</h2>
            <p>{t('signin.codeText')}</p>
            <div className="code" aria-label={t('signin.codeTitle')}>{device.userCode}</div>
            <p className="muted small">{t('signin.codeCopied')}</p>
            <div className="row">
              <button className="primary" onClick={() => mv.openSignInPage()}>
                {t('signin.openGitHub')}
              </button>
              <span className="spinner" />
              <span className="muted">{t('signin.waiting')}</span>
              <div className="spacer" />
              <button onClick={cancel}>{t('common.cancel')}</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
