// Update notice: a bar at the top when a newer version exists, and a dialog that shows what
// is new and installs it.
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ErrorInfo, UpdateProgress, UpdateView } from '../shared/api.ts';
import { mv } from './api.ts';
import { useI18n } from './i18n.tsx';
import { Appear, Modal, Toast } from './ui.tsx';

const CHECK_EVERY_MS = 6 * 60 * 60 * 1000;

interface UpdateCtx {
  version: string;
  /** Manual check from the status bar: also reports "up to date". */
  checkNow(): void;
  /** Quiet check, e.g. after beta versions were turned on. */
  recheck(): void;
  /** The newer version, when there is one (null otherwise). */
  available: string | null;
  /** Opens "What's new" for the newer version. */
  openUpdate(): void;
  /**
   * A view that shows the update as a dot of its own (the vault view, wish 14) calls this while it
   * is on screen; the bar at the top is then left out.
   */
  useDot(): void;
}

const Ctx = createContext<UpdateCtx>({ version: '', checkNow: () => {}, recheck: () => {}, available: null, openUpdate: () => {}, useDot: () => {} });
export const useUpdate = () => useContext(Ctx);

/**
 * Copies everything this window keeps in localStorage to a file in the app's data folder
 * (see keepLocalData), so a later major version that cannot read this storage can take it over.
 */
export async function keepLocalData(): Promise<void> {
  const data: Record<string, string> = {};
  for (let i = 0; i < localStorage.length; i++) {
    const k = localStorage.key(i);
    const v = k === null ? null : localStorage.getItem(k);
    if (k !== null && v !== null) data[k] = v;
  }
  await mv.keepLocalData(data).catch(() => {});
}

/** The choice in Settings to also get beta versions. */
export function BetaChoice() {
  const { t } = useI18n();
  const { recheck } = useUpdate();
  const [on, setOn] = useState<boolean | null>(null);
  useEffect(() => {
    void mv.appInfo().then((i) => setOn(i.betaUpdates));
  }, []);
  return (
    <>
      <label className="row">
        <input type="checkbox" disabled={on === null} checked={Boolean(on)} onChange={async (e) => {
          const next = e.target.checked;
          setOn(next);
          await mv.setBetaUpdates(next);
          recheck();
        }} />
        {t('settings.beta')}
      </label>
      <p className="muted small">{t('settings.betaHint')}</p>
    </>
  );
}

export function UpdateProvider({ version, children }: { version: string; children: ReactNode }) {
  const { t } = useI18n();
  const [update, setUpdate] = useState<UpdateView | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const checking = useRef(false);

  async function check(manual: boolean) {
    if (checking.current) return;
    checking.current = true;
    if (manual) setToast(t('update.checking'));
    const r = await mv.checkUpdate();
    checking.current = false;
    if (!r.ok) {
      if (manual) setToast(t(r.error.key, r.error.params));
      return;
    }
    setUpdate(r.value);
    if (r.value && manual) {
      setDismissed(null);
      setOpen(true);
      setToast(null);
    } else if (manual) {
      setToast(t('update.upToDate', { version }));
    }
  }

  useEffect(() => {
    const first = setTimeout(() => {
      void keepLocalData();
      void check(false);
    }, 3000);
    const every = setInterval(() => check(false), CHECK_EVERY_MS);
    return () => {
      clearTimeout(first);
      clearInterval(every);
    };
  }, []);

  const [dots, setDots] = useState(0);
  const useDot = () => {
    useEffect(() => {
      setDots((n) => n + 1);
      return () => setDots((n) => n - 1);
    }, []);
  };
  const showBar = update && dismissed !== update.version && dots === 0;
  return (
    <Ctx.Provider value={{
      version, checkNow: () => check(true), recheck: () => check(false),
      available: update?.version ?? null, openUpdate: () => setOpen(true), useDot,
    }}>
      <div className="shell">
        {showBar && (
          <div className="update-bar" role="status">
            <b>{t(update.back ? 'update.backBanner' : 'update.bannerText', { version: update.version })}</b>
            <span className="spacer" />
            <button className="primary" onClick={() => setOpen(true)}>{t('update.whatsNew')}</button>
            <button onClick={() => setDismissed(update.version)}>{t('update.later')}</button>
          </div>
        )}
        <div className="shell-main">{children}</div>
      </div>
      {open && update && <UpdateDialog update={update} onClose={() => setOpen(false)} />}
      <Appear show={Boolean(toast)}>{() => <Toast text={toast!} onDone={() => setToast(null)} />}</Appear>
    </Ctx.Provider>
  );
}

function UpdateDialog({ update, onClose }: { update: UpdateView; onClose(): void }) {
  const { t, tErr, lang } = useI18n();
  const [progress, setProgress] = useState<UpdateProgress | null>(null);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const working = progress?.phase === 'downloading' || progress?.phase === 'installing';

  async function install() {
    setError(null);
    setProgress({ phase: 'downloading', received: 0, total: update.size });
    await keepLocalData();
    const poll = setInterval(async () => setProgress(await mv.updateProgress()), 250);
    const r = await mv.installUpdate();
    clearInterval(poll);
    if (!r.ok) {
      setProgress(null);
      setError(r.error);
    } else {
      setProgress({ phase: 'installing', received: 1, total: 1 });
    }
  }

  const percent = progress && progress.total > 0 ? Math.floor((progress.received / progress.total) * 100) : 0;
  const dateFmt = (d: string) => (d ? new Date(d).toLocaleDateString(lang === 'sv' ? 'sv-SE' : 'en-GB') : '');

  return (
    <Modal
      title={t(update.back ? 'update.backTitle' : 'update.title', { version: update.version })}
      wide
      onClose={working ? undefined : onClose}
      footer={
        <>
          <button onClick={onClose} disabled={working}>{t('common.cancel')}</button>
          {update.canInstall ? (
            <button className="primary" onClick={install} disabled={working}>{t(update.back ? 'update.backInstall' : 'update.install')}</button>
          ) : (
            <button className="primary" onClick={() => mv.openUpdatePage(update.pageUrl)}>{t('update.openPage')}</button>
          )}
        </>
      }
    >
      <p className="muted">{t(update.back ? 'update.backYouHave' : 'update.youHave', { current: update.current, version: update.version })}</p>
      <div className="notes">
        {update.releases.map((r) => (
          <section key={r.version}>
            <h3>
              {t('update.releaseHeading', { version: r.version })} <span className="muted small">{dateFmt(r.date)}</span>
            </h3>
            {r.notes.length === 0 && <p className="muted">{t('update.noNotes')}</p>}
            <Notes blocks={r.notes} />
          </section>
        ))}
      </div>
      {!update.canInstall && update.blocked && <div className="warnbox">{t(update.blocked)}</div>}
      {update.canInstall && !working && (
        <p className="muted small">
          {t('update.safeNote')} {update.size > 0 && t('update.size', { size: (update.size / 1048576).toFixed(0) })}
        </p>
      )}
      {working && (
        <div className="stack" style={{ gap: 8 }}>
          <div className="progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={progress?.phase === 'installing' ? 100 : percent}><div style={{ transform: `scaleX(${(progress?.phase === 'installing' ? 100 : percent) / 100})` }} /></div>
          <b>{progress?.phase === 'installing' ? t('update.installing') : t('update.downloading', { percent })}</b>
        </div>
      )}
      {error && <div className="warnbox" role="alert">{tErr(error)}</div>}
    </Modal>
  );
}

/** Renders parsed release notes as plain text (never as HTML). */
function Notes({ blocks }: { blocks: UpdateView['releases'][number]['notes'] }) {
  const out: ReactNode[] = [];
  let items: string[] = [];
  const flush = () => {
    if (items.length) out.push(<ul key={`ul${out.length}`}>{items.map((x, i) => <li key={i}>{x}</li>)}</ul>);
    items = [];
  };
  for (const b of blocks) {
    if (b.kind === 'item') {
      items.push(b.text);
      continue;
    }
    flush();
    out.push(b.kind === 'heading' ? <h4 key={out.length}>{b.text}</h4> : <p key={out.length}>{b.text}</p>);
  }
  flush();
  return <>{out}</>;
}
