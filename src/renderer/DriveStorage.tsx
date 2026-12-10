// Settings section for where a vault keeps its file contents: GitHub LFS, or Google Drive
// (2.0 prototype, see docs/drive-storage.md). Signs in to Google, lets an admin switch the vault
// to Drive (copying every version first) and share the folder with the team.
import { useEffect, useRef, useState } from 'react';
import type { DeviceStart, ErrorInfo, GoogleStatus } from '../shared/api.ts';
import type { StorageSetting } from '../core/drive.ts';
import { mv } from './api.ts';
import { useI18n } from './i18n.tsx';
import { useBytes } from './Storage.tsx';

/** What the vault view already knows when Settings opens, so the section can be drawn at once. */
export interface StorageKnown {
  google: GoogleStatus | null;
  storage: StorageSetting | null;
  isAdmin: boolean | null;
}

/**
 * The last answers, per vault: Settings opens with them while fresh ones are fetched, so the
 * section does not appear late or change size when it opens.
 */
const lastKnown = new Map<string, StorageKnown>();

export function DriveStorageSection({ offline, vaultKey, known }: { offline: boolean; vaultKey: string; known: StorageKnown }) {
  const { t, tErr } = useI18n();
  const bytes = useBytes();
  const start = lastKnown.get(vaultKey);
  const [status, setStatus] = useState<GoogleStatus | null>(known.google ?? start?.google ?? null);
  const [storage, setStorage] = useState<StorageSetting | null>(known.storage ?? start?.storage ?? null);
  const [isAdmin, setIsAdmin] = useState<boolean | null>(known.isAdmin ?? start?.isAdmin ?? null);
  const [device, setDevice] = useState<DeviceStart | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [confirmingBack, setConfirmingBack] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const alive = useRef(true);

  /** Fetches the three parts apart, so each shows as soon as it is there (Google is the slowest). */
  function load(): Promise<unknown> {
    const keep = (patch: Partial<StorageKnown>) => lastKnown.set(vaultKey, { google: null, storage: null, isAdmin: null, ...lastKnown.get(vaultKey), ...patch });
    return Promise.all([
      mv.googleStatus().then((s) => {
        if (!s.ok) return;
        keep({ google: s.value });
        if (alive.current) setStatus(s.value);
      }),
      mv.board().then((b) => {
        if (!b.ok) return;
        keep({ storage: b.value.storage });
        if (alive.current) setStorage(b.value.storage);
      }),
      mv.team().then((team) => {
        if (!team.ok) return;
        keep({ isAdmin: team.value.isAdmin });
        if (alive.current) setIsAdmin(team.value.isAdmin);
      }),
    ]);
  }

  useEffect(() => {
    alive.current = true;
    void load();
    return () => {
      alive.current = false;
      void mv.cancelGoogleSignIn();
    };
  }, []);

  async function signIn() {
    setError(null);
    const r = await mv.startGoogleSignIn();
    if (!r.ok) return setError(r.error);
    setDevice(r.value);
    await mv.openGoogleSignInPage();
    const w = await mv.waitGoogleSignIn();
    if (!alive.current) return;
    setDevice(null);
    if (!w.ok && !String(w.error.params.details ?? '').includes('cancel')) setError(w.error);
    await load();
  }

  async function switchNow() {
    setBusy(true);
    setError(null);
    setConfirming(false);
    const timer = setInterval(async () => {
      const p = await mv.driveProgress();
      if (alive.current && p.running) setProgress({ done: p.done, total: p.total });
    }, 500);
    const r = await mv.switchToDrive();
    clearInterval(timer);
    if (!alive.current) return;
    setProgress(null);
    setBusy(false);
    if (r.ok) setNote(t('drive.switched', { uploaded: r.value.uploaded }));
    else setError(r.error);
    await load();
  }

  async function switchBack() {
    setBusy(true);
    setError(null);
    setConfirmingBack(false);
    const r = await mv.switchToGitHub();
    if (!alive.current) return;
    setBusy(false);
    if (r.ok) setNote(t('drive.switchedBack', { count: r.value.objects }));
    else setError(r.error);
    await load();
  }

  async function share() {
    setBusy(true);
    setError(null);
    const address = email.trim();
    const r = await mv.shareDriveFolder(address);
    setBusy(false);
    if (r.ok) {
      setNote(t('drive.shared', { email: address }));
      setEmail('');
    } else setError(r.error);
  }

  const onDrive = storage?.kind === 'google-drive';
  const needsGoogle = onDrive || isAdmin === true;
  const account = status?.account ?? null;

  // Nothing known yet (the very first time on this computer): one line of the same height as the
  // text that replaces it, instead of a section that grows piece by piece.
  if (!storage || isAdmin === null) {
    return (
      <div className="stack" style={{ gap: 6 }}>
        <b>{t('settings.storage')}</b>
        <div className="row small muted storage-loading"><span className="spinner" /> {t('common.loading')}</div>
      </div>
    );
  }

  return (
    <div className="stack" style={{ gap: 6 }}>
      <b>{t('settings.storage')}</b>
      <p className="small">{t(onDrive ? 'settings.storageDrive' : 'settings.storageGitHub')}</p>
      {needsGoogle && (
        <div className="notebox small">
          <span className="tag warn">{t('drive.beta')}</span>
          {t('drive.betaWarning')}
        </div>
      )}

      {needsGoogle && !status && (
        <div className="row small muted account-row"><span className="spinner" /> {t('drive.checkingAccount')}</div>
      )}

      {needsGoogle && status && !status.configured && (
        <div className="infobox small">{t('drive.notConfigured', { dir: status.clientFolder })}</div>
      )}

      {needsGoogle && status?.configured && !device && (
        account ? (
          <div className="row account-row">
            <span className="grow small">
              {t('drive.signedInAs', { email: account.email || '?' })}
              {status.quota?.limit ? ` ${t('drive.quota', { used: bytes(status.quota.usage), limit: bytes(status.quota.limit) })}` : ''}
            </span>
            <button onClick={async () => {
              await mv.googleSignOut();
              await load();
            }}>{t('drive.signOut')}</button>
          </div>
        ) : (
          <div className="row account-row">
            {onDrive && <span className="grow small">{t('err.driveNotSignedIn')}</span>}
            <button className={onDrive ? 'primary' : ''} disabled={offline} onClick={signIn}>{t('drive.signIn')}</button>
          </div>
        )
      )}

      {device && (
        <div className="stack" style={{ gap: 6 }}>
          <b>{t('drive.codeTitle')}</b>
          <p className="small">{t('drive.codeText')}</p>
          <div className="code" aria-label={t('drive.codeTitle')}>{device.userCode}</div>
          <div className="row">
            <button onClick={() => mv.openGoogleSignInPage()}>{t('drive.openGoogle')}</button>
            <span className="spinner" />
            <span className="muted small">{t('signin.waiting')}</span>
            <div className="spacer" />
            <button onClick={async () => {
              await mv.cancelGoogleSignIn();
              setDevice(null);
            }}>{t('common.cancel')}</button>
          </div>
        </div>
      )}

      {!onDrive && isAdmin && (
        <>
          <p className="muted small">{t('settings.switchToDriveHint')}</p>
          {!confirming && !busy && (
            <div className="row">
              <button disabled={offline || !account} onClick={() => setConfirming(true)}>{t('settings.switchToDrive')}</button>
              <span className="tag warn">{t('drive.beta')}</span>
            </div>
          )}
          {confirming && (
            <div className="notebox small stack" style={{ gap: 6 }}>
              <b>{t('drive.betaConfirm')}</b>
              <span>{t('drive.switchConfirm')}</span>
              <div className="row">
                <button className="primary" onClick={switchNow}>{t('drive.switchNow')}</button>
                <button onClick={() => setConfirming(false)}>{t('common.cancel')}</button>
              </div>
            </div>
          )}
          {busy && (
            <div className="row">
              <span className="spinner" />
              <span className="small">{t('drive.copying', { done: progress?.done ?? 0, total: progress?.total ?? '…' })}</span>
            </div>
          )}
        </>
      )}

      {onDrive && isAdmin && account && (
        <>
          <p className="muted small">{t('drive.shareHint')}</p>
          <div className="row">
            <input className="grow" type="email" value={email} placeholder={t('drive.sharePlaceholder')} onChange={(e) => setEmail(e.target.value)}
              onKeyDown={(e) => e.key === 'Enter' && email.trim() && void share()} />
            <button disabled={busy || offline || !email.trim()} onClick={share}>{t('drive.share')}</button>
          </div>
          <div className="row">
            <button onClick={async () => {
              const r = await mv.openDriveFolder();
              if (!r.ok) setError(r.error);
            }}>{t('drive.openFolder')}</button>
            {!confirmingBack && !busy && <button disabled={offline} onClick={() => setConfirmingBack(true)}>{t('drive.switchBack')}</button>}
          </div>
          {confirmingBack && (
            <div className="notebox small stack" style={{ gap: 6 }}>
              <span>{t('drive.switchBackConfirm')}</span>
              <div className="row">
                <button className="primary" onClick={switchBack}>{t('drive.switchBackNow')}</button>
                <button onClick={() => setConfirmingBack(false)}>{t('common.cancel')}</button>
              </div>
            </div>
          )}
          {busy && (
            <div className="row">
              <span className="spinner" />
              <span className="small">{t('drive.copyingBack')}</span>
            </div>
          )}
        </>
      )}
      {onDrive && !isAdmin && <p className="muted small">{t('drive.memberHint')}</p>}

      {note && <div className="infobox small">{note}</div>}
      {error && <div className="warnbox small">{tErr(error)}</div>}
    </div>
  );
}
