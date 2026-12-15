import { useEffect, useMemo, useState } from 'react';
import type { GitHubOrg, GitHubRepo, GitHubUser } from '../core/github.ts';
import type { ErrorInfo, VaultRef, VaultTarget } from '../shared/api.ts';
import { mv } from './api.ts';
import { useI18n } from './i18n.tsx';
import { Brand, Busy, EmptyState, Skeleton } from './ui.tsx';
import { isBeta } from './beta.ts';

const REPO_NAME = /^[A-Za-z0-9._-]{1,100}$/;

export function VaultPicker({ user, onOpened, onSignOut }: { user: GitHubUser; onOpened(v: VaultRef): void; onSignOut(): void }) {
  const { t, tErr } = useI18n();
  const [known, setKnown] = useState<VaultRef[]>([]);
  const [tab, setTab] = useState<'connect' | 'create'>('connect');
  const [repos, setRepos] = useState<GitHubRepo[] | null>(null);
  const [orgs, setOrgs] = useState<GitHubOrg[]>([]);
  const [filter, setFilter] = useState('');
  const [selected, setSelected] = useState<GitHubRepo | null>(null);
  const [newOwner, setNewOwner] = useState<string>(''); // '' = me
  const [newName, setNewName] = useState('');
  // The Beta clones into a folder of its own (the core decides where), so no folder is chosen.
  const [parent, setParent] = useState<string | null>(isBeta() ? '~/MiniVault Beta' : null);
  const [warning, setWarning] = useState<'cloud' | 'notEmpty' | null>(null);
  const [selective, setSelective] = useState(false);
  const [viewOnly, setViewOnly] = useState(isBeta());
  const [protect, setProtect] = useState(true);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  function loadRepos() {
    setRepos(null);
    mv.listRepos().then((r) => (r.ok ? setRepos(r.value) : setError(r.error)));
  }

  useEffect(() => {
    mv.knownVaults().then(setKnown);
    loadRepos();
    mv.listOrgs().then((r) => r.ok && setOrgs(r.value));
    // Pick up invitations accepted while this screen is open.
    window.addEventListener('focus', loadRepos);
    return () => window.removeEventListener('focus', loadRepos);
  }, []);

  const repoName = tab === 'connect' ? selected?.name : newName.trim();
  const repoOwner = tab === 'connect' ? selected?.owner : newOwner || user.login;
  // The folder the vault ends up in: an existing copy of it is reused as it is, and it is never
  // put inside another vault (the core decides; shown before connecting).
  const [resolved, setResolved] = useState<VaultTarget | null>(null);
  const target = resolved?.dir ?? (parent && repoName ? joinPath(parent, repoName) : null);

  useEffect(() => {
    let live = true;
    setResolved(null);
    if (parent && repoName && repoOwner) mv.vaultTarget(parent, repoOwner, repoName).then((r) => live && setResolved(r));
    return () => {
      live = false;
    };
  }, [parent, repoName, repoOwner]);

  useEffect(() => {
    if (target) mv.folderWarning(target).then(setWarning);
    else setWarning(null);
  }, [target]);

  const shown = useMemo(() => {
    const f = filter.trim().toLowerCase();
    return (repos ?? []).filter((r) => !f || r.fullName.toLowerCase().includes(f));
  }, [repos, filter]);

  async function open(dir: string) {
    setBusy(t('picker.opening'));
    const r = await mv.openVault(dir);
    setBusy(null);
    if (r.ok) onOpened(r.value);
    else setError(r.error);
  }

  async function chooseFolder() {
    const dir = await mv.chooseFolder();
    if (dir) setParent(dir);
  }

  async function connect() {
    if (!parent) return;
    setError(null);
    let owner: string;
    let name: string;
    if (tab === 'create') {
      if (!REPO_NAME.test(newName.trim())) return setError({ key: 'err.invalidRepoName', params: {} });
      setBusy(t('picker.creating'));
      const c = await mv.createRepo(newOwner || null, newName.trim());
      if (!c.ok) {
        setBusy(null);
        return setError(c.error);
      }
      owner = c.value.owner;
      name = c.value.name;
      // Not available on every GitHub plan: a failure does not stop the setup, and the Team
      // dialog shows whether revisions are protected.
      if (protect) await mv.protectRevisions(owner, name);
    } else {
      if (!selected) return;
      owner = selected.owner;
      name = selected.name;
    }
    setBusy(t('picker.downloading'));
    const r = await mv.setupVault(owner, name, parent, selective && !viewOnly, viewOnly);
    setBusy(null);
    if (r.ok) onOpened(r.value);
    else setError(r.error);
  }

  const canGo = Boolean(parent && (tab === 'connect' ? selected : REPO_NAME.test(newName.trim())) && warning !== 'notEmpty' && !resolved?.problem);

  return (
    <div className="center">
      <div className="card wide stack">
        <Brand subtitle={t('picker.signedInAs', { name: user.name || user.login })} />

        {known.length > 0 && (
          <section className="stack">
            <h3>{t('picker.yourVaults')}</h3>
            <div className="list">
              {known.map((v) => (
                <div className="list-item" key={v.dir} onDoubleClick={() => open(v.dir)}>
                  <div className="grow">
                    <div><b>{v.owner}/{v.repo}</b></div>
                    <div className="muted small">{v.dir}</div>
                  </div>
                  <button className="primary" onClick={() => open(v.dir)}>{t('picker.open')}</button>
                </div>
              ))}
            </div>
          </section>
        )}

        <section className="stack">
          <div className="tabs" role="tablist">
            <button role="tab" aria-selected={tab === 'connect'} className={tab === 'connect' ? 'active' : ''} onClick={() => setTab('connect')}>{t('picker.connectTab')}</button>
            {!isBeta() && <button role="tab" aria-selected={tab === 'create'} className={tab === 'create' ? 'active' : ''} onClick={() => setTab('create')}>{t('picker.createTab')}</button>}
          </div>

          {tab === 'connect' && (
            <>
              <div className="row">
                <input type="search" placeholder={t('picker.search')} value={filter} onChange={(e) => setFilter(e.target.value)} />
                <button className="icon" title={t('action.refresh')} aria-label={t('action.refresh')} onClick={loadRepos}>⟳</button>
              </div>
              <div className="list">
                {repos === null && <Skeleton kind="list" rows={4} />}
                {repos !== null && shown.length === 0 && <EmptyState icon="files" text={t('picker.noRepos')} />}
                {shown.map((r) => (
                  <label key={r.fullName} className={`list-item ${selected?.fullName === r.fullName ? 'selected' : ''}`}>
                    <input type="radio" name="repo" checked={selected?.fullName === r.fullName} onChange={() => setSelected(r)} aria-label={r.fullName} />
                    <div className="grow">
                      <div><b>{r.fullName}</b> {!r.private && <span className="tag warn">{t('picker.public')}</span>}</div>
                      {r.description && <div className="muted small">{r.description}</div>}
                    </div>
                  </label>
                ))}
              </div>
              {selected && !selected.private && <div className="warnbox">{t('picker.publicWarning')}</div>}
              <div className="row small">
                <span className="muted grow">{t('picker.accessHint')}</span>
                <button onClick={() => mv.openInstallPage()}>{t('picker.chooseRepos')}</button>
              </div>
            </>
          )}

          {tab === 'create' && (
            <div className="stack">
              <p className="muted">{t('picker.createText')}</p>
              <p className="muted small">
                {t('picker.orgHint')}{' '}
                <button className="link" onClick={() => mv.openInstallPage()}>{t('picker.chooseRepos')}</button>
              </p>
              <div className="row">
                <select value={newOwner} onChange={(e) => setNewOwner(e.target.value)} aria-label={t('picker.owner')}>
                  <option value="">{user.login}</option>
                  {orgs.map((o) => (
                    <option key={o.login} value={o.login}>{o.login}</option>
                  ))}
                </select>
                <span>/</span>
                <input className="grow" type="text" placeholder={t('picker.namePlaceholder')} value={newName} onChange={(e) => setNewName(e.target.value)} aria-label={t('picker.name')} />
              </div>
              {newName && !REPO_NAME.test(newName.trim()) && <div className="small" style={{ color: 'var(--red)' }}>{t('err.invalidRepoName')}</div>}
              <label className="row small" style={{ gap: 8 }}>
                <input type="checkbox" checked={protect} onChange={(e) => setProtect(e.target.checked)} />
                <span>{t('picker.protect')}</span>
              </label>
            </div>
          )}

          {isBeta() ? (
            <div className="stack">
              <h3>{t('picker.whereTitle')}</h3>
              <div className="infobox">{t('beta.pickerNote', { dir: target ?? '~/MiniVault Beta' })}</div>
            </div>
          ) : <div className="stack">
            <h3>{t('picker.whereTitle')}</h3>
            <div className="row">
              <button onClick={chooseFolder}>{t('picker.chooseFolder')}</button>
              <span className="muted grow" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }} title={target ?? undefined}>
                {target ? t(resolved?.reuse ? 'picker.reusesFolder' : 'picker.opensIn', { dir: target }) : t('picker.noFolder')}
              </span>
            </div>
            {resolved?.reuse && <div className="infobox">{t('picker.reuseNote')}</div>}
            {resolved?.problem === 'insideVault' && <div className="warnbox">{t('picker.insideVault', { dir: resolved.outer ?? '' })}</div>}
            {resolved?.problem === 'otherRepo' && <div className="warnbox">{t('picker.otherRepo', { dir: resolved.dir })}</div>}
            {warning === 'cloud' && <div className="warnbox">{t('picker.cloudWarning')}</div>}
            {warning === 'notEmpty' && <div className="warnbox">{t('picker.notEmptyWarning')}</div>}
            <label className="row">
              <input type="checkbox" checked={selective && !viewOnly} disabled={viewOnly} onChange={(e) => setSelective(e.target.checked)} />
              {t('picker.selective')}
            </label>
            <label className="row">
              <input type="checkbox" checked={viewOnly} onChange={(e) => setViewOnly(e.target.checked)} />
              {t('picker.viewOnly')}
            </label>
          </div>}

          {error && <div className="warnbox" role="alert">{tErr(error)}</div>}

          <div className="row">
            <button className="link" onClick={onSignOut}>{t('common.signOut')}</button>
            <div className="spacer" />
            <button className="primary" disabled={!canGo} onClick={connect}>
              {tab === 'connect' ? t('picker.connectButton') : t('picker.createButton')}
            </button>
          </div>
        </section>
      </div>
      {busy && <Busy text={busy} />}
    </div>
  );
}

function joinPath(parent: string, name: string): string {
  const sep = parent.includes('\\') ? '\\' : '/';
  return parent.endsWith(sep) ? parent + name : parent + sep + name;
}
