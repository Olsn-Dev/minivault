// Things about the team and the vault as a whole: the choices made at the first start
// (notifications, what to share), who is online, and the vault check.
import { useState } from 'react';
import type { FileEntry } from '../core/vault.ts';
import type { StructureIndex } from '../core/structure.ts';
import type { Presence } from '../core/notes.ts';
import type { PresenceMode } from '../shared/api.ts';
import { useI18n } from './i18n.tsx';
import { Modal, basename, dirname } from './ui.tsx';
import { useSizeNote } from './Storage.tsx';

/** A person counts as online when they said so within this time. */
const ONLINE_FOR = 5 * 60_000;
/** A check-out older than this is reminded about and listed in the vault check. */
export const OLD_CHECKOUT_DAYS = 3;

export const isOnline = (p: Presence | undefined, now = Date.now()) => Boolean(p?.online && now - Date.parse(p.at) < ONLINE_FOR);

/** Whole days since an ISO time. */
export const daysSince = (iso: string | undefined, now = Date.now()) => (iso ? Math.floor((now - Date.parse(iso)) / 86_400_000) : 0);

const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';

// ----- First start -----

/** Asked once on every computer: notifications, and what to share with the team. */
export function SharingDialog({ initial, onSave, onClose }: {
  initial: { notifications?: boolean; presence?: PresenceMode };
  onSave(choice: { notifications: boolean; presence: PresenceMode }): void;
  /** Only when changing it later (at the first start a choice must be made). */
  onClose?(): void;
}) {
  const { t } = useI18n();
  const [notifications, setNotifications] = useState<boolean | undefined>(initial.notifications);
  const [presence, setPresence] = useState<PresenceMode | undefined>(initial.presence);
  const ready = notifications !== undefined && presence !== undefined;
  return (
    <Modal title={t('sharing.title')} onClose={onClose} wide
      footer={<>
        {onClose && <button onClick={onClose}>{t('common.cancel')}</button>}
        <button className="primary" disabled={!ready} onClick={() => ready && onSave({ notifications, presence })}>{t('sharing.save')}</button>
      </>}>
      <p>{t('sharing.intro')}</p>
      <fieldset className="choice">
        <legend>{t('sharing.notifyTitle')}</legend>
        <p className="muted small">{t('sharing.notifyText')}</p>
        <label className="row"><input type="radio" name="notify" checked={notifications === true} onChange={() => setNotifications(true)} /> {t('sharing.notifyYes')}</label>
        <label className="row"><input type="radio" name="notify" checked={notifications === false} onChange={() => setNotifications(false)} /> {t('sharing.notifyNo')}</label>
      </fieldset>
      <fieldset className="choice">
        <legend>{t('sharing.presenceTitle')}</legend>
        <p className="muted small">{t('sharing.presenceText')}</p>
        {(['off', 'online', 'activity'] as const).map((m) => (
          <label key={m} className="row"><input type="radio" name="presence" checked={presence === m} onChange={() => setPresence(m)} /> {t(`sharing.presence.${m}`)}</label>
        ))}
      </fieldset>
      <p className="muted small">{t('sharing.later')}</p>
    </Modal>
  );
}

// ----- Who is online -----

/** Small round badges for the team in the top bar: green when online. */
export function PresenceStrip({ people, presence, me, name }: {
  people: { login: string; name: string }[];
  presence: Presence[];
  me: string;
  name(login: string): string;
}) {
  const { t, lang } = useI18n();
  const byLogin = new Map(presence.map((p) => [p.login.toLowerCase(), p]));
  const now = Date.now();
  const others = people.filter((p) => p.login !== me && byLogin.has(p.login.toLowerCase()));
  // People who share but are not in the member list (e.g. through an organization team).
  for (const p of presence) if (p.login !== me && !others.some((o) => o.login.toLowerCase() === p.login.toLowerCase())) others.push({ login: p.login, name: p.name || name(p.login) });
  if (!others.length) return null;
  others.sort((a, b) => Number(isOnline(byLogin.get(b.login.toLowerCase()), now)) - Number(isOnline(byLogin.get(a.login.toLowerCase()), now)) || a.name.localeCompare(b.name));
  const time = (iso: string) => new Date(iso).toLocaleString(lang === 'sv' ? 'sv-SE' : 'en-GB', { weekday: 'short', hour: '2-digit', minute: '2-digit' });
  return (
    <div className="presence-strip" aria-label={t('presence.team')}>
      {others.slice(0, 8).map((o) => {
        const p = byLogin.get(o.login.toLowerCase())!;
        const on = isOnline(p, now);
        const lines = [`${o.name} · ${on ? t('presence.online') : t('presence.lastSeen', { time: time(p.at) })}`];
        if (on && p.file) lines.push(t('presence.workingOn', { file: basename(p.file) }));
        if (on && p.checkedOut) lines.push(t('presence.checkedOut', { count: p.checkedOut }));
        return (
          <span key={o.login} className={`avatar${on ? ' on' : ''}`} title={lines.join('\n')} aria-label={lines.join(', ')}>
            {initials(o.name)}<span className="dot" />
          </span>
        );
      })}
    </div>
  );
}

// ----- Vault check -----

type Issue = { kind: 'missing' | 'duplicate' | 'stale' | 'oldCheckout' | 'large'; path: string; text: string; tab: 'files' | 'structure' };

/** Everything that may need attention, in one list. */
export function useIssues(files: FileEntry[], structure: StructureIndex | null, name: (login: string) => string): Issue[] {
  const { t } = useI18n();
  const sizeNote = useSizeNote();
  const out: Issue[] = [];
  if (structure) {
    for (const node of Object.values(structure.nodes)) {
      const missing = node.children.filter((c) => !c.path).map((c) => c.name);
      if (missing.length) out.push({ kind: 'missing', path: node.path, tab: 'structure', text: t('check.missing', { file: basename(node.path), missing: missing.join(', ') }) });
    }
    for (const [drawing, models] of Object.entries(structure.staleDrawings)) {
      out.push({ kind: 'stale', path: drawing, tab: 'files', text: t('check.stale', { file: basename(drawing), models: models.map(basename).join(', ') }) });
    }
  }
  for (const [, paths] of duplicateNames(files)) {
    out.push({ kind: 'duplicate', path: paths[0], tab: 'files', text: t('check.duplicate', { name: basename(paths[0]), folders: paths.map((p) => `/${dirname(p) || ''}`).join(', ') }) });
  }
  for (const f of files) {
    const days = daysSince(f.lock?.lockedAt);
    if (f.lock && days >= OLD_CHECKOUT_DAYS) out.push({ kind: 'oldCheckout', path: f.path, tab: 'files', text: t('check.oldCheckout', { file: basename(f.path), owner: name(f.lock.owner), days }) });
    const n = sizeNote(f);
    if (n && n.level !== 'large') out.push({ kind: 'large', path: f.path, tab: 'files', text: t('check.large', { file: basename(f.path), size: n.text }) });
  }
  return out;
}

/** SolidWorks file names used in more than one folder (lower case name -> paths). SolidWorks finds references by name. */
export function duplicateNames(files: Pick<FileEntry, 'path'>[]): Map<string, string[]> {
  const by = new Map<string, string[]>();
  for (const f of files) {
    if (!/\.(sldprt|sldasm|slddrw)$/i.test(f.path)) continue;
    const k = basename(f.path).toLowerCase();
    by.set(k, [...(by.get(k) ?? []), f.path]);
  }
  return new Map([...by].filter(([, ps]) => ps.length > 1));
}

const ICON: Record<Issue['kind'], string> = { missing: '⚠', duplicate: '⚠', stale: '⚠', oldCheckout: '⏱', large: '▣' };
const ORDER: Issue['kind'][] = ['missing', 'duplicate', 'stale', 'oldCheckout', 'large'];

export function CheckTab({ issues, onShow }: { issues: Issue[]; onShow(path: string, tab: 'files' | 'structure'): void }) {
  const { t } = useI18n();
  if (!issues.length) return <div className="empty">{t('check.allGood')}</div>;
  return (
    <div className="check-tab">
      <div className="notes-pad muted small">{t('check.intro')}</div>
      {ORDER.map((k) => {
        const list = issues.filter((i) => i.kind === k);
        if (!list.length) return null;
        return (
          <section key={k} className="check-group">
            <div className="hist-head">{t(`check.title.${k}`)} ({list.length})</div>
            {list.map((i, n) => (
              <button key={`${i.path}-${n}`} className="check-row" onClick={() => onShow(i.path, i.tab)}>
                <span className="check-icon" aria-hidden="true">{ICON[k]}</span>
                <span className="grow">{i.text}</span>
                <span className="muted small">{t('check.show')} →</span>
              </button>
            ))}
          </section>
        );
      })}
    </div>
  );
}
