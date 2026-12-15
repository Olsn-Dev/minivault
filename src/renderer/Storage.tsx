// Storage on GitHub and on this computer, intermediate versions (this computer only) and the team
// of a vault (who has access, invitations and protection of released revisions).
import { useEffect, useState } from 'react';
import type { FileEntry, Snapshot, StorageUsage } from '../core/vault.ts';
import type { TeamInfo } from '../core/github.ts';
import { formatBytes, sizeLevel } from '../core/limits.ts';
import type { ErrorInfo } from '../shared/api.ts';
import { mv } from './api.ts';
import { useI18n } from './i18n.tsx';
import { Modal, basename } from './ui.tsx';

const GB = 1024 ** 3;
export const DEFAULT_QUOTA_GB = 10;

/** Formats bytes with the decimal mark of the interface language. */
export function useBytes(): (n: number) => string {
  const { lang } = useI18n();
  return (n) => formatBytes(n, lang === 'sv' ? ',' : '.');
}

/** Quota in GB per vault owner (account or organization), kept on this computer. */
export function useQuota(owner: string): [number, (gb: number) => void] {
  const key = `minivault.quotaGB.${owner}`;
  const [gb, setGb] = useState(() => Number(localStorage.getItem(key)) || DEFAULT_QUOTA_GB);
  return [gb, (v) => {
    const n = Math.max(1, Math.round(v * 10) / 10);
    localStorage.setItem(key, String(n));
    setGb(n);
  }];
}

export const quotaBytes = (gb: number) => gb * GB;

/** A size note for a file, or null if its size is unremarkable. */
export function useSizeNote(): (f: Pick<FileEntry, 'size' | 'lockable'>) => { text: string; level: 'large' | 'plan' | 'tooLarge' } | null {
  const { t } = useI18n();
  const bytes = useBytes();
  return (f) => {
    if (f.size === undefined) return null;
    const level = sizeLevel(f.size, f.lockable);
    if (level === 'ok') return null;
    const size = bytes(f.size);
    return { level, text: level === 'large' ? t('size.large', { size }) : level === 'plan' ? t('size.plan', { size }) : size };
  };
}

function Bar({ used, total }: { used: number; total: number }) {
  const ratio = Math.min(1, used / total);
  return (
    <div className="meter" role="meter" aria-valuemin={0} aria-valuemax={total} aria-valuenow={used}>
      <div className={ratio >= 0.95 ? 'fill bad' : ratio >= 0.8 ? 'fill warn' : 'fill'} style={{ width: `${Math.max(1, ratio * 100)}%` }} />
    </div>
  );
}

export function StorageDialog({ usage, drive, quotaGb, setQuotaGb, onClose, onChanged, onError, onToast }: {
  usage: StorageUsage | null;
  /** The person's own Google storage, when the vault keeps its files in Google Drive. */
  drive?: { usage: number; limit?: number } | null;
  quotaGb: number;
  setQuotaGb(gb: number): void;
  onClose(): void;
  onChanged(): void;
  onError(e: ErrorInfo): void;
  onToast(text: string): void;
}) {
  const { t } = useI18n();
  const bytes = useBytes();
  const [working, setWorking] = useState(false);
  const [quotaText, setQuotaText] = useState(String(quotaGb));
  const total = quotaBytes(quotaGb);

  async function clean() {
    setWorking(true);
    const r = await mv.cleanLocal();
    setWorking(false);
    if (!r.ok) return onError(r.error);
    onToast(t('toast.cleaned', { size: bytes(r.value) }));
    onChanged();
  }

  async function deleteSnapshots() {
    if (!window.confirm(t('storage.deleteSnapshotsConfirm'))) return;
    const r = await mv.deleteSnapshots(null);
    if (!r.ok) return onError(r.error);
    onToast(t('toast.snapshotsDeleted'));
    onChanged();
  }

  return (
    <Modal title={t('storage.title')} onClose={onClose} wide footer={<button className="primary" onClick={onClose}>{t('common.close')}</button>}>
      {!usage ? <div className="empty"><span className="spinner" /></div> : (
        <>
          {drive?.limit ? (
            <>
              <p><b>{t('storage.driveUsed', { used: bytes(drive.usage), quota: bytes(drive.limit) })}</b> · <span className="muted">{t('storage.versions', { count: usage.versions })}</span></p>
              <Bar used={drive.usage} total={drive.limit} />
              <p className="muted small">{t('storage.driveExplain', { size: bytes(usage.lfsBytes) })}</p>
            </>
          ) : <>
          <p><b>{t('storage.used', { used: bytes(usage.lfsBytes), quota: bytes(total) })}</b> · <span className="muted">{t('storage.versions', { count: usage.versions })}</span></p>
          <Bar used={usage.lfsBytes} total={total} />
          <p className="muted small">{t('storage.estimate')}</p>
          <p><button onClick={() => void mv.openGithubBilling()} title={t('storage.billingHint')}>{t('storage.billing')}</button> <span className="muted small">{t('storage.billingHint')}</span></p>
          <label className="row" style={{ gap: 10 }}>
            <b>{t('storage.quota')}</b>
            <input type="number" min={1} step={1} value={quotaText} style={{ width: 90 }}
              onChange={(e) => setQuotaText(e.target.value)}
              onBlur={() => { const n = Number(quotaText.replace(',', '.')); if (n > 0) setQuotaGb(n); else setQuotaText(String(quotaGb)); }} />
            <span className="muted small">{t('storage.quotaHint')}</span>
          </label>
          </>}
          {usage.files.length > 0 && (
            <>
              <h4>{t('storage.largest')}</h4>
              <table className="compact">
                <tbody>
                  {usage.files.map((f) => (
                    <tr key={f.path}>
                      <td title={f.path}>{basename(f.path)}</td>
                      <td className="muted">{f.versions === 1 ? t('storage.fileVersion') : t('storage.fileVersions', { count: f.versions })}</td>
                      <td className="num">{bytes(f.bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
          <h4>{t('storage.whyTitle')}</h4>
          <p className="small">{t('storage.why')}</p>
          <hr />
          <h4>{t('storage.local')}</h4>
          <div className="row" style={{ gap: 10 }}>
            <span className="grow">{t('storage.localCache', { size: bytes(usage.localBytes) })}</span>
            <button disabled={working} onClick={clean}>{working ? <span className="spinner" /> : t('storage.cleanLocal')}</button>
          </div>
          <p className="muted small">{t('storage.cleanLocalHint')}</p>
          <div className="row" style={{ gap: 10 }}>
            <span className="grow">{t('storage.snapshots', { size: bytes(usage.snapshotBytes) })}</span>
            <button disabled={usage.snapshotBytes === 0} onClick={deleteSnapshots}>{t('storage.deleteSnapshots')}</button>
          </div>
        </>
      )}
    </Modal>
  );
}

export function SnapshotDialog({ paths, onClose, onSaved, onError }: {
  paths: string[];
  onClose(): void;
  onSaved(): void;
  onError(e: ErrorInfo): void;
}) {
  const { t } = useI18n();
  const [note, setNote] = useState('');
  async function save() {
    const r = await mv.saveSnapshot(paths, note);
    if (!r.ok) return onError(r.error);
    onSaved();
  }
  return (
    <Modal title={t('dlg.snapshotTitle')} onClose={onClose}
      footer={<><button onClick={onClose}>{t('common.cancel')}</button><button className="primary" onClick={save}>{t('dlg.snapshotSave')}</button></>}>
      <ul>{paths.map((p) => <li key={p}><code>{p}</code></li>)}</ul>
      <p>{t('dlg.snapshotText')}</p>
      <p className="warnbox small">{t('dlg.snapshotWarn')}</p>
      <label className="stack" style={{ gap: 6 }}>
        <b>{t('dlg.snapshotNote')}</b>
        <input type="text" autoFocus value={note} onChange={(e) => setNote(e.target.value)} placeholder={t('dlg.snapshotPlaceholder')}
          onKeyDown={(e) => e.key === 'Enter' && save()} />
      </label>
    </Modal>
  );
}

/** Intermediate versions of one file, shown in the history panel. */
export function SnapshotList({ path, mine, onRestored, onError, lang }: {
  path: string;
  /** The file is checked out by me (needed to restore). */
  mine: boolean;
  onRestored(backupDir: string): void;
  onError(e: ErrorInfo): void;
  lang: string;
}) {
  const { t } = useI18n();
  const bytes = useBytes();
  const [list, setList] = useState<Snapshot[]>([]);
  useEffect(() => {
    mv.snapshots().then((r) => r.ok && setList(r.value.filter((s) => s.files.some((f) => f.path === path))));
  }, [path]);
  if (!list.length) return null;
  async function restore(s: Snapshot) {
    const r = await mv.restoreSnapshot(s.id, path);
    if (!r.ok) return onError(r.error);
    onRestored(r.value.backupDir);
  }
  return (
    <div className="snapshots">
      <div className="hist-head">{t('history.snapshots')}</div>
      <div className="muted small" style={{ padding: '0 14px 6px' }}>{mine ? t('history.snapshotsHint') : t('history.restoreNeedsCheckout')}</div>
      {list.map((s) => (
        <div className="hist" key={s.id}>
          <div className="row">
            <b>{new Date(s.date).toLocaleString(lang === 'sv' ? 'sv-SE' : 'en-GB')}</b>
            <div className="spacer" />
            <button disabled={!mine} onClick={() => restore(s)}>{t('history.restore')}</button>
          </div>
          {s.note && <div className="msg">{s.note}</div>}
          <div className="muted small">{bytes(s.files.find((f) => f.path === path)?.size ?? 0)}</div>
        </div>
      ))}
      <div className="hist-head">{t('history.serverVersions')}</div>
    </div>
  );
}

export function TeamDialog({ owner, repo, me, onClose, onToast }: {
  owner: string;
  repo: string;
  me: string;
  onClose(): void;
  onToast(text: string): void;
}) {
  const { t, tErr } = useI18n();
  const [team, setTeam] = useState<TeamInfo | null>(null);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const [login, setLogin] = useState('');
  const [role, setRole] = useState<'write' | 'read'>('write');
  const [working, setWorking] = useState(false);

  async function load() {
    const r = await mv.team();
    if (r.ok) setTeam(r.value);
    else setError(r.error);
  }
  useEffect(() => void load(), []);

  async function act<T>(op: () => Promise<{ ok: true; value: T } | { ok: false; error: ErrorInfo }>, done: (v: T) => void) {
    setWorking(true);
    setError(null);
    const r = await op();
    setWorking(false);
    if (!r.ok) return setError(r.error);
    done(r.value);
    await load();
  }

  const invite = () => act(() => mv.invite(login, role), (v) => {
    onToast(t(v === 'member' ? 'toast.alreadyMember' : 'toast.invited', { login: login.trim().replace(/^@/, '') }));
    setLogin('');
  });

  return (
    <Modal title={t('team.title', { repo: `${owner}/${repo}` })} onClose={onClose} wide footer={<button className="primary" onClick={onClose}>{t('common.close')}</button>}>
      {error && <p className="warnbox" role="alert">{tErr(error)}</p>}
      {!team ? (!error && <div className="empty"><span className="spinner" /></div>) : (
        <>
          <h4>{t('team.members')}</h4>
          <table className="compact">
            <tbody>
              {team.members.map((m) => (
                <tr key={m.login}>
                  <td><b>{m.login}</b> {m.login === me && <span className="muted">{t('team.you')}</span>}</td>
                  <td className="muted">{t(`team.role.${m.role}`)}</td>
                  <td className="num">
                    {team.isAdmin && m.login !== me && m.login !== owner && (
                      <button className="small-btn" disabled={working} onClick={() => window.confirm(t('team.removeConfirm', { login: m.login })) &&
                        act(() => mv.removeMember(m.login), () => onToast(t('toast.removed', { login: m.login })))}>{t('team.remove')}</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {team.invitations.length > 0 && (
            <>
              <h4>{t('team.invitations')}</h4>
              <table className="compact">
                <tbody>
                  {team.invitations.map((i) => (
                    <tr key={i.id}>
                      <td><b>{i.login}</b></td>
                      <td className="muted">{t(`team.role.${i.role}`)}</td>
                      <td className="num">
                        <button className="small-btn" disabled={working} onClick={() => act(() => mv.cancelInvitation(i.id), () => undefined)}>{t('team.cancelInvite')}</button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
          {team.isAdmin ? (
            <>
              <div className="row" style={{ gap: 10, marginTop: 14 }}>
                <input type="text" className="grow" value={login} placeholder={t('team.loginPlaceholder')} onChange={(e) => setLogin(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && login.trim() && invite()} />
                <select value={role} onChange={(e) => setRole(e.target.value as 'write' | 'read')}>
                  <option value="write">{t('team.role.write')}</option>
                  <option value="read">{t('team.role.read')}</option>
                </select>
                <button className="primary" disabled={!login.trim() || working} onClick={invite}>{t('team.invite')}</button>
              </div>
              <p className="muted small">{t('team.inviteHint')}</p>
              <hr />
              <h4>{t('team.protectTitle')}</h4>
              {team.revisionsProtected ? (
                <p><span className="tag ok">✓</span> {t('team.protectedYes')}</p>
              ) : (
                <>
                  <p>{t('team.protectedNo')}</p>
                  {team.planRequired && <p className="warnbox small">{t('team.protectPlan')}</p>}
                  <button disabled={working || team.planRequired} onClick={() => act(() => mv.protectRevisions(owner, repo), () => onToast(t('toast.protected')))}>
                    {t('team.protectButton')}
                  </button>
                </>
              )}
            </>
          ) : <p className="muted small">{t('team.notAdmin')}</p>}
        </>
      )}
    </Modal>
  );
}
