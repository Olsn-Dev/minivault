// Things about the team and the vault as a whole: the choices made at the first start
// (notifications, what to share), who is online, and the vault check.
import { useEffect, useState, type CSSProperties } from 'react';
import { createPortal } from 'react-dom';
import type { FileEntry } from '../core/vault.ts';
import type { StructureChild, StructureIndex } from '../core/structure.ts';
import { caseOnlyGroups, nameProblems } from '../core/names.ts';
import type { DismissedIssue, Note, Presence } from '../core/notes.ts';
import { checkTarget } from '../shared/targets.ts';
import type { MyStatus, MyStatusChoice, PresenceMode } from '../shared/api.ts';
import { useI18n } from './i18n.tsx';
import { EmptyState, Modal, basename, dirname } from './ui.tsx';
import { NoteList, UnreadDot, useWhen, type NoteActions, type Unread } from './Notes.tsx';
import { useSizeNote } from './Storage.tsx';

/** A person counts as online when they said so within this time. */
const ONLINE_FOR = 5 * 60_000;
/** A check-out older than this is reminded about and listed in the vault check. */
export const OLD_CHECKOUT_DAYS = 3;

export const isOnline = (p: Presence | undefined, now = Date.now()) => Boolean(p?.online && now - Date.parse(p.at) < ONLINE_FOR);

/** Whole days since an ISO time. */
export const daysSince = (iso: string | undefined, now = Date.now()) => (iso ? Math.floor((now - Date.parse(iso)) / 86_400_000) : 0);

export const initials = (name: string) => name.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => w[0]!.toUpperCase()).join('') || '?';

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
        const away = on && p.away === true;
        const lines = [`${o.name} · ${away ? t('presence.away') : on ? t('presence.online') : t('presence.lastSeen', { time: time(p.at) })}`];
        if (on && p.file) lines.push(t('presence.workingOn', { file: basename(p.file) }));
        if (on && p.checkedOut) lines.push(t('presence.checkedOut', { count: p.checkedOut }));
        return (
          <span key={o.login} className={`avatar${on ? ' on' : ''}${away ? ' away' : ''}`} title={lines.join('\n')} aria-label={lines.join(', ')}>
            {initials(o.name)}<span className="dot" />
          </span>
        );
      })}
    </div>
  );
}

/** The current choice, as the menu shows it. */
export function statusChoice(s: MyStatus | null): MyStatusChoice | null {
  if (!s?.mode) return null;
  if (s.mode === 'off') return 'hidden';
  return s.manualAway ? 'away' : 'online';
}

/**
 * Me, at the bottom of the sidebar: my picture with how the team sees me (online, away or
 * hidden). A click opens a menu to change it; a problem telling the team shows here too.
 */
export function MyStatusButton({ name, status, onChoose, onSettings, more, down }: {
  name: string;
  status: MyStatus | null;
  onChoose(choice: MyStatusChoice): void;
  onSettings(): void;
  /** Opens below the button, aligned to its right edge (a button in a bar at the top). */
  down?: boolean;
  /** More places, under the status choices (Team, Guide, Switch vault; wish 14). */
  more?: { label: string; run(): void }[];
}) {
  const { t, tErr } = useI18n();
  const [open, setOpen] = useState(false);
  // The menu is put on the page itself (a portal) and placed over the button, so the sidebar's
  // edge and scrolling never cut it off.
  const [at, setAt] = useState<CSSProperties>({});
  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close();
    window.addEventListener('click', close);
    window.addEventListener('keydown', onKey);
    return () => {
      window.removeEventListener('click', close);
      window.removeEventListener('keydown', onKey);
    };
  }, [open]);
  const choice = statusChoice(status);
  const away = choice === 'away' || (choice === 'online' && status?.autoAway);
  const label = status?.error ? t('status.failed')
    : choice === 'hidden' ? t('status.hidden')
      : choice === 'away' ? t('status.away')
        : choice === 'online' ? (status?.autoAway ? t('status.autoAway') : t('status.online'))
          : t('status.notChosen');
  const tone = status?.error ? ' error' : choice === 'online' && !away ? ' on' : away ? ' away' : '';
  return (
    <div className="menu-wrap my-status">
      <button className="my-status-btn" aria-haspopup="menu" aria-expanded={open} title={t('status.change')}
        onClick={(e) => {
          e.stopPropagation();
          const r = e.currentTarget.getBoundingClientRect();
          const width = Math.max(260, r.width);
          setAt(down
            ? { left: Math.max(8, Math.min(r.right - width, window.innerWidth - width - 8)), top: r.bottom + 8, bottom: 'auto', width, maxHeight: window.innerHeight - r.bottom - 16 }
            : { left: Math.max(8, Math.min(r.left, window.innerWidth - width - 8)), bottom: window.innerHeight - r.top + 8, width, maxHeight: r.top - 16 });
          setOpen(!open);
        }}>
        <span className={`avatar${tone}`} aria-hidden="true">{initials(name)}<span className="dot" /></span>
        <span className="my-status-text">
          <span className="me-name">{name}</span>
          <span className="my-status-label">{label}</span>
        </span>
      </button>
      {open && createPortal(
        <div className="menu my-status-menu" role="menu" style={at} onClick={(e) => e.stopPropagation()}>
          <div className="ctx-head">{t('status.title')}</div>
          {(['online', 'away', 'hidden'] as const).map((c) => (
            <button key={c} role="menuitemradio" aria-checked={choice === c} className={choice === c ? 'on' : ''}
              onClick={() => { setOpen(false); onChoose(c); }}>
              <span className={`status-swatch ${c}`} aria-hidden="true" />
              <span className="grow">{t(`status.choice.${c}`)}</span>
              {choice === c && <span aria-hidden="true">✓</span>}
            </button>
          ))}
          {choice === 'online' && status?.autoAway && <div className="muted small menu-note">{t('status.autoAwayHint')}</div>}
          {status?.error && <div className="warnbox small menu-note">{t('status.failedText', { error: tErr(status.error) })}</div>}
          <button className="sep" onClick={() => { setOpen(false); onSettings(); }}>{t('status.settings')}</button>
          {more?.map((m, i) => (
            <button key={m.label} role="menuitem" className={i === 0 ? 'sep' : undefined} onClick={() => { setOpen(false); m.run(); }}>{m.label}</button>
          ))}
        </div>,
        document.body,
      )}
    </div>
  );
}

// ----- Vault check -----

export type Issue = { kind: 'missing' | 'outdated' | 'unused' | 'name' | 'duplicate' | 'stale' | 'oldCheckout' | 'large'; key: string; path: string; text: string; tab: 'files' | 'structure' };

/**
 * What identifies an issue between checks and computers, for comments and for hiding it: its kind
 * and file. A long check-out also has its start, so the next check-out of the file is a new issue.
 */
export const issueKey = (kind: Issue['kind'], path: string, extra?: string) => `${kind}:${path}${extra ? `@${extra}` : ''}`;

/** Everything that may need attention, in one list. */
export function useIssues(files: FileEntry[], structure: StructureIndex | null, name: (login: string) => string): Issue[] {
  const { t } = useI18n();
  const sizeNote = useSizeNote();
  const out: Issue[] = [];
  if (structure) {
    for (const node of Object.values(structure.nodes)) {
      const named = (c: StructureChild) => c.suggestion ? `${c.name} (${t('structure.probably', { name: basename(c.suggestion) })})` : c.name;
      const missing = node.children.filter((c) => !c.path && !c.outdated).map(named);
      if (missing.length) out.push({ kind: 'missing', key: issueKey('missing', node.path), path: node.path, tab: 'structure', text: t('check.missing', { file: basename(node.path), missing: missing.join(', ') }) });
      const old = node.children.filter((c) => !c.path && c.outdated).map((c) => c.name);
      if (old.length) out.push({ kind: 'outdated', key: issueKey('outdated', node.path), path: node.path, tab: 'structure', text: t('check.outdated', { file: basename(node.path), missing: old.join(', ') }) });
    }
    // Parts not used in any assembly or drawing. Only when every assembly and drawing could be
    // read, or a part used by one that could not would be counted wrongly.
    const complete = Object.values(structure.nodes).every((n) => n.kind === 'part' || n.state === 'ok');
    if (complete) {
      for (const node of Object.values(structure.nodes)) {
        if (node.kind !== 'part' || structure.usedIn[node.path]?.length || structure.drawings[node.path]?.length) continue;
        out.push({ kind: 'unused', key: issueKey('unused', node.path), path: node.path, tab: 'files', text: t('check.unused', { file: basename(node.path), folder: `/${dirname(node.path) || ''}` }) });
      }
    }
    for (const [drawing, models] of Object.entries(structure.staleDrawings)) {
      out.push({ kind: 'stale', key: issueKey('stale', drawing), path: drawing, tab: 'files', text: t('check.stale', { file: basename(drawing), models: models.map(basename).join(', ') }) });
    }
  }
  for (const f of files) {
    const problems = nameProblems(f.path);
    if (problems.length) out.push({ kind: 'name', key: issueKey('name', f.path), path: f.path, tab: 'files', text: t('check.name', { file: f.path, problems: problems.map((x) => t(`check.name.${x}`)).join(' · ') }) });
  }
  for (const group of caseOnlyGroups(files.map((f) => f.path))) {
    out.push({ kind: 'name', key: issueKey('name', group[0].toLowerCase()), path: group[0], tab: 'files', text: t('check.name', { file: group.join(', '), problems: t('check.name.caseOnly') }) });
  }
  for (const [lower, paths] of duplicateNames(files)) {
    out.push({ kind: 'duplicate', key: issueKey('duplicate', lower), path: paths[0], tab: 'files', text: t('check.duplicate', { name: basename(paths[0]), folders: paths.map((p) => `/${dirname(p) || ''}`).join(', ') }) });
  }
  for (const f of files) {
    const days = daysSince(f.lock?.lockedAt);
    if (f.lock && days >= OLD_CHECKOUT_DAYS) out.push({ kind: 'oldCheckout', key: issueKey('oldCheckout', f.path, f.lock.lockedAt), path: f.path, tab: 'files', text: t('check.oldCheckout', { file: basename(f.path), owner: name(f.lock.owner), days }) });
    const n = sizeNote(f);
    if (n && n.level !== 'large') out.push({ kind: 'large', key: issueKey('large', f.path), path: f.path, tab: 'files', text: t('check.large', { file: basename(f.path), size: n.text }) });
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

const ICON: Record<Issue['kind'], string> = { missing: '⚠', outdated: '↻', unused: '○', name: 'Aa', duplicate: '⚠', stale: '⚠', oldCheckout: '⏱', large: '▣' };
const ORDER: Issue['kind'][] = ['missing', 'outdated', 'name', 'duplicate', 'unused', 'stale', 'oldCheckout', 'large'];

/** The vault check: issues to look at, each with comments and a way to hide it (with a reason). */
export function CheckTab({ issues, dismissed, notes, noteActions, unread, offline, onShow, onDismiss, onUndismiss, focus }: {
  issues: Issue[];
  dismissed: DismissedIssue[];
  notes: Note[] | null;
  noteActions: NoteActions;
  unread: Unread;
  offline: boolean;
  onShow(path: string, tab: 'files' | 'structure'): void;
  onDismiss(key: string, reason: string): Promise<boolean>;
  onUndismiss(id: string): void;
  /** An issue to show with its comments open (e.g. after a click on a notification); a new object each time. */
  focus?: { key: string } | null;
}) {
  const { t } = useI18n();
  const when = useWhen();
  const [talking, setTalking] = useState<Set<string>>(new Set());
  const [hiding, setHiding] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [showHidden, setShowHidden] = useState(false);
  useEffect(() => {
    for (const k of talking) unread.markRead(checkTarget(k));
  }, [talking, notes]);
  const hiddenBy = new Map(dismissed.map((d) => [d.key, d]));
  const open = issues.filter((i) => !hiddenBy.has(i.key));
  const hidden = issues.filter((i) => hiddenBy.has(i.key));
  useEffect(() => {
    if (!focus) return;
    if (hiddenBy.has(focus.key)) setShowHidden(true);
    setTalking((s) => new Set([...s, focus.key]));
    requestAnimationFrame(() => document.querySelector(`[data-issue="${CSS.escape(focus.key)}"]`)?.scrollIntoView({ block: 'nearest' }));
  }, [focus]);
  const toggleTalk = (k: string) => setTalking((s) => {
    const next = new Set(s);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    return next;
  });
  const count = (k: string) => (notes ?? []).filter((n) => n.path === checkTarget(k)).length;

  async function hide(key: string) {
    setBusy(true);
    if (await onDismiss(key, reason)) {
      setHiding(null);
      setReason('');
    }
    setBusy(false);
  }

  const row = (i: Issue) => {
    const d = hiddenBy.get(i.key);
    return (
      <div key={i.key} className={`check-item${d ? ' hidden' : ''}`} data-issue={i.key}>
        <div className="check-row">
          <button className="check-main" onClick={() => onShow(i.path, i.tab)}>
            <span className="check-icon" aria-hidden="true">{ICON[i.kind]}</span>
            <span className="grow">{i.text}</span>
            <span className="muted small">{t('check.show')} →</span>
          </button>
          <button className={`small${talking.has(i.key) ? ' toggle on' : ''}`} aria-expanded={talking.has(i.key)} onClick={() => toggleTalk(i.key)}>
            {t('comments.button', { count: count(i.key) })}
            <UnreadDot count={unread.count(checkTarget(i.key))} />
          </button>
          {d
            ? <button className="small" disabled={offline} onClick={() => onUndismiss(d.id)}>{t('check.undismiss')}</button>
            : <button className="small" disabled={offline} onClick={() => { setHiding(hiding === i.key ? null : i.key); setReason(''); }}>{t('check.dismiss')}</button>}
        </div>
        {d && <div className="muted small check-reason">{t('check.dismissedBy', { name: noteActions.name(d.author), when: when(d.createdAt) })} <span className="note-text">{d.reason}</span></div>}
        {hiding === i.key && (
          <div className="check-hide stack">
            <span className="small">{t('check.dismissText')}</span>
            <textarea autoFocus value={reason} maxLength={1000} placeholder={t('check.dismissPlaceholder')} onChange={(e) => setReason(e.target.value)} />
            <div className="row">
              <button className="primary" disabled={busy || !reason.trim()} onClick={() => hide(i.key)}>{busy ? <span className="spinner" /> : t('check.dismissNow')}</button>
              <button onClick={() => setHiding(null)}>{t('common.cancel')}</button>
            </div>
          </div>
        )}
        {talking.has(i.key) && (
          <div className="inline-notes">
            <NoteList path={checkTarget(i.key)} notes={notes} offline={offline} actions={noteActions} />
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="check-tab">
      {open.length === 0
        ? <EmptyState icon="check" tone="ok" text={hidden.length ? t('check.allGoodHidden', { count: hidden.length }) : t('check.allGood')} />
        : <div className="notes-pad muted small">{t('check.intro')}</div>}
      {ORDER.map((k) => {
        const list = open.filter((i) => i.kind === k);
        if (!list.length) return null;
        return (
          <section key={k} className="check-group">
            <div className="hist-head">{t(`check.title.${k}`)} ({list.length})</div>
            {list.map(row)}
          </section>
        );
      })}
      {hidden.length > 0 && (
        <section className="check-group">
          <button className="hist-head check-hidden-head" aria-expanded={showHidden} onClick={() => setShowHidden(!showHidden)}>
            <span className="chev" aria-hidden="true">▸</span> {t('check.hiddenTitle', { count: hidden.length })}
          </button>
          {showHidden && <div className="fold-in">{hidden.map(row)}</div>}
        </section>
      )}
    </div>
  );
}
