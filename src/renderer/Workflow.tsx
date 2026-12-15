// Review before release, change orders (ECO), comparing two versions, file properties and
// the settings dialog.
import { useEffect, useState } from 'react';
import type { FileEntry, HistoryEntry } from '../core/vault.ts';
import type { BoardSettings, Change, ChangeStatus, Note } from '../core/notes.ts';
import { changeTarget } from '../shared/targets.ts';
import { formatBytes } from '../core/limits.ts';
import { reviewState, type Review } from '../core/workflow.ts';
import { description, partNumber, versionLabel } from '../core/labels.ts';
import type { ConnectionStep, ErrorInfo, PresenceMode, PropertyNames, VersionView } from '../shared/api.ts';
import { mv } from './api.ts';
import { DriveStorageSection, type StorageKnown } from './DriveStorage.tsx';
import { useI18n } from './i18n.tsx';
import { EmptyState, LanguagePicker, Modal, basename, dirname, Skeleton, StickyBar } from './ui.tsx';
import { Icon } from './icons.tsx';
import { BackdropPicker, DensityPicker, GlassPicker, LayoutPicker, ModulesPicker, ThemePicker } from './Prefs.tsx';
import { isBeta } from './beta.ts';
import { NoteList, PersonSelect, UnreadDot, WithMentions, useWhen, type NoteActions, type Person, type Unread } from './Notes.tsx';
import { BetaChoice } from './Update.tsx';

// ----- Review -----

export type ReviewInfo = ReturnType<typeof reviewState>;

/** The tag shown in the file list for a file's review state (nothing while it is in work). */
export function ReviewTag({ info }: { info: ReviewInfo }) {
  const { t } = useI18n();
  if (info.state === 'open') return <span className="tag info">{t('review.stateOpen')}</span>;
  if (info.state === 'approved') return <span className="tag ok">{t('review.stateApproved')}</span>;
  if (info.state === 'rejected') return <span className="tag bad">{t('review.stateRejected')}</span>;
  return null;
}

export interface ReviewActions {
  me: string;
  name(login: string): string;
  people: Person[];
  onRequest(path: string, message: string, reviewer?: string): Promise<boolean>;
  onDecide(id: string, approve: boolean, comment: string): Promise<boolean>;
  onWithdraw(id: string): void;
}

/** True when `me` may approve or reject this request. */
export function canDecide(r: Review, me: string): boolean {
  return r.state === 'open' && r.requestedBy !== me && (!r.reviewer || r.reviewer.toLowerCase() === me.toLowerCase());
}

/** Review section of the file panel: the state of the current version and what can be done. */
export function ReviewBox({ file, reviews, requireReview, actions }: {
  file: FileEntry;
  reviews: Review[];
  requireReview: boolean;
  actions: ReviewActions;
}) {
  const { t } = useI18n();
  const when = useWhen();
  const [asking, setAsking] = useState(false);
  const [message, setMessage] = useState('');
  const [reviewer, setReviewer] = useState('');
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  if (!file.tracked || !file.lockable) return null;
  const info = reviewState(reviews, file.path, file.blob);
  const r = info.review;
  const canAsk = !file.modified && !file.pendingUpload && !file.newerOnServer && info.state !== 'open' && info.state !== 'approved';
  const version = versionLabel(file.revision, file.version);

  async function ask() {
    setBusy(true);
    if (await actions.onRequest(file.path, message, reviewer || undefined)) {
      setAsking(false);
      setMessage('');
      setReviewer('');
    }
    setBusy(false);
  }
  async function decide(approve: boolean) {
    if (!r) return;
    setBusy(true);
    if (await actions.onDecide(r.id, approve, comment)) setComment('');
    setBusy(false);
  }

  return (
    <section className="notes-section">
      <div className="hist-head">{t('review.title')}</div>
      <div className="notes-pad stack" style={{ gap: 6 }}>
        <div className="row wrap">
          <span>{t('review.version', { version })}</span>
          {info.state === 'work' && <span className="tag">{t('review.stateWork')}</span>}
          <ReviewTag info={info} />
        </div>
        {r && info.state !== 'work' && (
          <div className="muted small">
            {t('review.requested', { name: actions.name(r.requestedBy), when: when(r.requestedAt) })}
            {r.reviewer ? ` · ${t('review.askedOf', { name: actions.name(r.reviewer) })}` : ''}
          </div>
        )}
        {r?.message && info.state !== 'work' && <div className="note-text"><WithMentions text={r.message} me={actions.me} /></div>}
        {r?.decidedBy && (info.state === 'approved' || info.state === 'rejected') && (
          <div className="small">
            {t(info.state === 'approved' ? 'review.approvedBy' : 'review.rejectedBy', { name: actions.name(r.decidedBy), when: when(r.decidedAt ?? r.requestedAt) })}
            {r.decision && <div className="note-text">{r.decision}</div>}
          </div>
        )}
        {r && info.state === 'open' && canDecide(r, actions.me) && (
          <div className="stack" style={{ gap: 6 }}>
            <textarea value={comment} onChange={(e) => setComment(e.target.value)} placeholder={t('review.commentPlaceholder')} maxLength={4000} />
            <div className="row">
              <button className="primary" disabled={busy} onClick={() => decide(true)}>{t('review.approve')}</button>
              <button className="danger" disabled={busy || !comment.trim()} title={t('review.rejectHint')} onClick={() => decide(false)}>{t('review.reject')}</button>
            </div>
          </div>
        )}
        {r && info.state === 'open' && r.requestedBy === actions.me && (
          <div><button className="link small" onClick={() => actions.onWithdraw(r.id)}>{t('review.withdraw')}</button></div>
        )}
        {r && info.state === 'open' && r.requestedBy !== actions.me && !canDecide(r, actions.me) && (
          <div className="muted small">{t('review.notYours')}</div>
        )}
        {!asking && canAsk && <div><button onClick={() => setAsking(true)}>{t('review.ask')}</button></div>}
        {!canAsk && info.state === 'work' && (file.modified || file.pendingUpload) && <div className="muted small">{t('review.checkInFirst')}</div>}
        {asking && (
          <div className="stack" style={{ gap: 6 }}>
            <label className="row small">{t('review.who')}
              <PersonSelect value={reviewer} people={actions.people.filter((p) => p.login !== actions.me)} label={t('review.who')} empty={t('review.anyone')} onChange={setReviewer} />
            </label>
            <textarea autoFocus value={message} onChange={(e) => setMessage(e.target.value)} placeholder={t('review.askPlaceholder')} maxLength={4000} />
            <div className="row">
              <button className="primary" disabled={busy} onClick={ask}>{t('review.send')}</button>
              <button onClick={() => setAsking(false)}>{t('common.cancel')}</button>
            </div>
          </div>
        )}
        {requireReview && <div className="muted small">{t('review.required')}</div>}
      </div>
    </section>
  );
}

/** Top of the To-do tab: requests waiting for me, and my own requests still open. */
export function ReviewQueue({ reviews, byPath, actions, onFile }: {
  reviews: Review[];
  byPath: Map<string, FileEntry>;
  actions: ReviewActions;
  onFile(path: string): void;
}) {
  const { t } = useI18n();
  const when = useWhen();
  const current = reviews.filter((r) => r.state === 'open' && byPath.get(r.path)?.blob === r.blob);
  const forMe = current.filter((r) => canDecide(r, actions.me));
  const mine = current.filter((r) => r.requestedBy === actions.me);
  if (!forMe.length && !mine.length) return null;
  const row = (r: Review) => (
    <div key={r.id} className="note todo">
      <div className="row note-head">
        <button className="link" onClick={() => onFile(r.path)}>{basename(r.path)}</button>
        <span className="muted small">{dirname(r.path)}</span>
        <span className="spacer" />
        <span className="muted small">{t('review.requested', { name: actions.name(r.requestedBy), when: when(r.requestedAt) })}</span>
      </div>
      {r.message && <div className="note-text"><WithMentions text={r.message} me={actions.me} /></div>}
    </div>
  );
  return (
    <div className="review-queue">
      {forMe.length > 0 && <>
        <div className="todo-file">{t('review.waitingForYou', { count: forMe.length })}</div>
        {forMe.map(row)}
      </>}
      {mine.length > 0 && <>
        <div className="todo-file">{t('review.yourRequests', { count: mine.length })}</div>
        {mine.map(row)}
      </>}
    </div>
  );
}

// ----- Change orders -----

export interface ChangeActions {
  onCreate(title: string, reason: string, files: string[]): Promise<boolean>;
  onUpdate(id: string, patch: { title?: string; reason?: string; files?: string[]; status?: ChangeStatus }): Promise<boolean>;
  onRelease(files: string[], change: Change): void;
  onShowFiles(files: string[]): void;
}

export const ecoName = (c: Change) => `ECO-${c.number}`;

/** The Changes tab: change orders, open ones first. */
export function ChangesTab({ changes, byPath, selected, reviews, offline, filter, name, actions, notes, noteActions, unread, focus }: {
  changes: Change[] | null;
  byPath: Map<string, FileEntry>;
  selected: string[];
  reviews: Review[];
  offline: boolean;
  filter: string;
  name(login: string): string;
  actions: ChangeActions;
  /** Comments on change orders (target changeTarget(id)). */
  notes: Note[] | null;
  noteActions: NoteActions;
  unread: Unread;
  /** A change order to show with its comments open (e.g. after a click on a notification); a new object each time. */
  focus?: { id: string } | null;
}) {
  const { t } = useI18n();
  const when = useWhen();
  const [show, setShow] = useState<'open' | 'closed'>('open');
  const [editing, setEditing] = useState<Change | 'new' | null>(null);
  const [talking, setTalking] = useState<Set<string>>(new Set());
  // Open comments count as read, also when new ones arrive while they are open.
  useEffect(() => {
    for (const id of talking) unread.markRead(changeTarget(id));
  }, [talking, notes]);
  useEffect(() => {
    if (!focus || !changes) return;
    const c = changes.find((x) => x.id === focus.id);
    if (!c) return;
    setShow(c.status === 'open' ? 'open' : 'closed');
    setTalking((s) => new Set([...s, c.id]));
    requestAnimationFrame(() => document.querySelector(`[data-change="${c.id}"]`)?.scrollIntoView({ block: 'nearest' }));
  }, [focus, Boolean(changes)]);
  if (!changes) return <Skeleton kind="list" rows={4} />;
  const commentCount = (id: string) => (notes ?? []).filter((n) => n.path === changeTarget(id)).length;
  const toggleTalk = (id: string) => setTalking((s) => {
    const next = new Set(s);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    return next;
  });
  const q = filter.trim().toLowerCase();
  const list = changes
    .filter((c) => (show === 'open' ? c.status === 'open' : c.status !== 'open'))
    .filter((c) => !q || ecoName(c).toLowerCase().includes(q) || c.title.toLowerCase().includes(q) || c.files.some((f) => f.toLowerCase().includes(q)))
    .sort((a, b) => b.number - a.number);
  const open = changes.filter((c) => c.status === 'open').length;

  return (
    <div className="todo-tab">
      <StickyBar>
        <div className="seg" role="radiogroup">
          {(['open', 'closed'] as const).map((k) => (
            <button key={k} role="radio" aria-checked={show === k} className={show === k ? 'on' : ''} onClick={() => setShow(k)}>{t(`eco.show.${k}`)}</button>
          ))}
        </div>
        <span className="spacer" />
        <span className="muted small">{t('eco.summary', { open, total: changes.length })}</span>
        <button className="primary" disabled={offline} onClick={() => setEditing('new')}>{t('eco.new')}</button>
      </StickyBar>
      {offline && <div className="muted small notes-pad">{t('notes.offline')}</div>}
      {list.length === 0 && <EmptyState icon="changes" text={t(changes.length ? 'eco.emptyShown' : 'eco.empty')} />}
      {list.map((c) => {
        const releasable = c.files.filter((p) => byPath.get(p)?.tracked);
        const allReleased = releasable.length > 0 && releasable.every((p) => {
          const f = byPath.get(p)!;
          return f.revision && !f.changedSinceRevision;
        });
        const addable = selected.filter((p) => !c.files.includes(p) && byPath.get(p));
        return (
          <div key={c.id} className={`eco ${c.status}`} data-change={c.id}>
            <div className="row eco-head">
              <b>{ecoName(c)}</b>
              <span className="eco-title">{c.title}</span>
              <span className={c.status === 'open' ? 'tag info' : c.status === 'done' ? 'tag ok' : 'tag'}>{t(`eco.status.${c.status}`)}</span>
              <span className="spacer" />
              <span className="muted small">{name(c.author)} · {when(c.createdAt)}</span>
            </div>
            {c.reason && <div className="note-text">{c.reason}</div>}
            {c.closedBy && <div className="muted small">{t(c.status === 'done' ? 'eco.closedBy' : 'eco.cancelledBy', { name: name(c.closedBy), when: when(c.closedAt ?? c.createdAt) })}</div>}
            <ul className="eco-files">
              {c.files.length === 0 && <li className="muted small">{t('eco.noFiles')}</li>}
              {c.files.map((p) => {
                const f = byPath.get(p);
                return (
                  <li key={p} className="row">
                    <code className="grow">{p}</code>
                    {f ? <>
                      {f.tracked && <span className="rev">{versionLabel(f.revision, f.version)}</span>}
                      {f.revision && !f.changedSinceRevision && <span className="tag ok">{t('tag.released')}</span>}
                      <ReviewTag info={reviewState(reviews, p, f.blob)} />
                      {f.lockState === 'locked-by-other' && <span className="tag">{t('state.lockedByOther', { owner: name(f.lock!.owner) })}</span>}
                      {f.modified && <span className="tag warn">{t('tag.modified')}</span>}
                    </> : <span className="muted small">({t('todo.fileGone')})</span>}
                    {c.status === 'open' && (
                      <button className="link small" onClick={() => actions.onUpdate(c.id, { files: c.files.filter((x) => x !== p) })}>{t('eco.removeFile')}</button>
                    )}
                  </li>
                );
              })}
            </ul>
            <div className="row wrap">
              <button className={talking.has(c.id) ? 'toggle on' : ''} aria-expanded={talking.has(c.id)} onClick={() => toggleTalk(c.id)}>
                {t('comments.button', { count: commentCount(c.id) })}
                <UnreadDot count={unread.count(changeTarget(c.id))} />
              </button>
              {c.files.length > 0 && <button onClick={() => actions.onShowFiles(c.files.filter((p) => byPath.has(p)))}>{t('eco.showFiles')}</button>}
              {c.status === 'open' && <>
                <button disabled={!addable.length || offline} title={addable.length ? '' : t('eco.addHint')}
                  onClick={() => actions.onUpdate(c.id, { files: [...c.files, ...addable] })}>{t('eco.addSelected', { count: addable.length })}</button>
                <button className="primary" disabled={!releasable.length || offline} onClick={() => actions.onRelease(releasable, c)}>{t('eco.release')}</button>
                <button disabled={offline} onClick={() => setEditing(c)}>{t('eco.edit')}</button>
                <span className="spacer" />
                <button className={allReleased ? 'primary' : ''} disabled={offline} onClick={() => actions.onUpdate(c.id, { status: 'done' })}>{t('eco.markDone')}</button>
                <button className="link small" disabled={offline} onClick={() => actions.onUpdate(c.id, { status: 'cancelled' })}>{t('eco.cancel')}</button>
              </>}
              {c.status !== 'open' && <button className="link small" disabled={offline} onClick={() => actions.onUpdate(c.id, { status: 'open' })}>{t('eco.reopen')}</button>}
            </div>
            {talking.has(c.id) && (
              <div className="inline-notes">
                <NoteList path={changeTarget(c.id)} notes={notes} offline={offline} actions={noteActions} />
              </div>
            )}
          </div>
        );
      })}
      {editing && (
        <ChangeDialog change={editing === 'new' ? null : editing} files={editing === 'new' ? selected.filter((p) => byPath.has(p)) : editing.files}
          onClose={() => setEditing(null)}
          onSave={async (title, reason) => {
            const ok = editing === 'new'
              ? await actions.onCreate(title, reason, selected.filter((p) => byPath.has(p)))
              : await actions.onUpdate(editing.id, { title, reason });
            if (ok) setEditing(null);
          }} />
      )}
    </div>
  );
}

function ChangeDialog({ change, files, onClose, onSave }: { change: Change | null; files: string[]; onClose(): void; onSave(title: string, reason: string): void }) {
  const { t } = useI18n();
  const [title, setTitle] = useState(change?.title ?? '');
  const [reason, setReason] = useState(change?.reason ?? '');
  return (
    <Modal title={change ? `${ecoName(change)}: ${t('eco.edit')}` : t('eco.newTitle')} onClose={onClose}
      footer={<><button onClick={onClose}>{t('common.cancel')}</button><button className="primary" disabled={!title.trim()} onClick={() => onSave(title, reason)}>{t('common.save')}</button></>}>
      <label className="stack" style={{ gap: 6 }}>
        <b>{t('eco.titleLabel')}</b>
        <input type="text" autoFocus value={title} maxLength={200} onChange={(e) => setTitle(e.target.value)} placeholder={t('eco.titlePlaceholder')} />
      </label>
      <label className="stack" style={{ gap: 6, marginTop: 10 }}>
        <b>{t('eco.reasonLabel')}</b>
        <textarea value={reason} maxLength={4000} onChange={(e) => setReason(e.target.value)} placeholder={t('eco.reasonPlaceholder')} />
      </label>
      {!change && (
        <div className="stack" style={{ gap: 6, marginTop: 10 }}>
          <b>{t('eco.files', { count: files.length })}</b>
          {files.length ? <ul>{files.map((p) => <li key={p}><code>{p}</code></li>)}</ul> : <p className="muted small">{t('eco.filesHint')}</p>}
        </div>
      )}
    </Modal>
  );
}

// ----- Properties -----

/** The custom properties read from a SolidWorks file. */
/** The file's custom properties, folded away until opened (the choice is remembered). */
export function PropertiesBox({ properties }: { properties?: Record<string, string> }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(() => localStorage.getItem('minivault.propsOpen') === '1');
  const entries = Object.entries(properties ?? {}).sort((a, b) => a[0].localeCompare(b[0]));
  if (!entries.length) return null;
  const toggle = () => {
    localStorage.setItem('minivault.propsOpen', open ? '0' : '1');
    setOpen(!open);
  };
  return (
    <section className="notes-section">
      <button className="hist-head fold" aria-expanded={open} onClick={toggle}><span className="chev" aria-hidden="true">▸</span> {t('props.title')} ({entries.length})</button>
      {open && (
        <table className="props fold-in">
          <tbody>{entries.map(([k, v]) => <tr key={k}><th>{k}</th><td>{v}</td></tr>)}</tbody>
        </table>
      )}
    </section>
  );
}

/** Part number and description for the file list. */
export function PartCell({ properties }: { properties?: Record<string, string> }) {
  const pn = partNumber(properties);
  const desc = description(properties);
  if (!pn && !desc) return <span className="muted">–</span>;
  return (
    <div className="part-cell">
      {pn && <b>{pn}</b>}
      {desc && <span className="muted small">{desc}</span>}
    </div>
  );
}

export function propertyText(properties?: Record<string, string>): string {
  return Object.values(properties ?? {}).join(' ').toLowerCase();
}

// ----- Comparing versions -----

/** Two versions of a file side by side: preview, size, properties and (assemblies, drawings) what they use. */
export function CompareDialog({ path, a, b, onClose }: { path: string; a: HistoryEntry; b: HistoryEntry; onClose(): void }) {
  const { t } = useI18n();
  const when = useWhen();
  const [older, newer] = Date.parse(a.date) <= Date.parse(b.date) ? [a, b] : [b, a];
  const [left, setLeft] = useState<VersionView | null>(null);
  const [right, setRight] = useState<VersionView | null>(null);
  const [error, setError] = useState<ErrorInfo | null>(null);
  const { tErr } = useI18n();

  useEffect(() => {
    let live = true;
    (async () => {
      const l = await mv.versionInfo(path, older.commit);
      if (!live) return;
      if (!l.ok) return setError(l.error);
      setLeft(l.value);
      const r = await mv.versionInfo(path, newer.commit);
      if (!live) return;
      if (!r.ok) return setError(r.error);
      setRight(r.value);
    })();
    return () => {
      live = false;
    };
  }, [path, older.commit, newer.commit]);

  const kb = (n: number) => `${Math.max(1, Math.round(n / 1024)).toLocaleString()} kB`;
  const propKeys = left && right ? [...new Set([...Object.keys(left.properties), ...Object.keys(right.properties)])].sort() : [];
  const refDiff = () => {
    if (!left || !right) return [];
    const m = new Map<string, { name: string; before: number | null; after: number | null }>();
    for (const r of left.references) m.set(r.name.toLowerCase(), { name: r.name, before: r.quantity, after: null });
    for (const r of right.references) {
      const k = r.name.toLowerCase();
      m.set(k, { name: r.name, before: m.get(k)?.before ?? null, after: r.quantity });
    }
    return [...m.values()].filter((x) => x.before !== x.after).sort((x, y) => x.name.localeCompare(y.name));
  };
  const diff = refDiff();
  const side = (e: HistoryEntry, v: VersionView | null) => (
    <div className="compare-side">
      <div className="row"><span className="rev">{e.label}</span><span className="muted small">{e.author} · {when(e.date)}</span></div>
      <div className="msg small">{e.message}</div>
      <div className="compare-img">
        {!v ? <span className="spinner" /> : v.preview ? <img src={v.preview} alt="" /> : <span className="muted small">{t('compare.noPreview')}</span>}
      </div>
      {v && <div className="muted small">{kb(v.size)}</div>}
    </div>
  );

  return (
    <Modal title={t('compare.title', { file: basename(path) })} onClose={onClose} wide footer={<button onClick={onClose}>{t('common.close')}</button>}>
      {error && <div className="warnbox" role="alert">{tErr(error)}</div>}
      <div className="compare">
        {side(older, left)}
        {side(newer, right)}
      </div>
      {left && right && (
        <div className="stack" style={{ gap: 8, marginTop: 12 }}>
          {propKeys.length > 0 && (
            <table className="props compare-props">
              <thead><tr><th>{t('props.title')}</th><th>{older.label}</th><th>{newer.label}</th></tr></thead>
              <tbody>
                {propKeys.map((k) => {
                  const x = left.properties[k] ?? '';
                  const y = right.properties[k] ?? '';
                  return <tr key={k} className={x !== y ? 'changed' : ''}><th>{k}</th><td>{x || '–'}</td><td>{y || '–'}</td></tr>;
                })}
              </tbody>
            </table>
          )}
          {(left.references.length > 0 || right.references.length > 0) && (
            <div className="stack" style={{ gap: 4 }}>
              <b>{t('compare.uses')}</b>
              {diff.length === 0 && <span className="muted small">{t('compare.sameRefs')}</span>}
              <ul className="compare-refs">
                {diff.map((d) => (
                  <li key={d.name}>
                    <code>{d.name}</code>{' '}
                    {d.before === null ? <span className="tag ok">{t('compare.added', { count: d.after ?? 0 })}</span>
                      : d.after === null ? <span className="tag bad">{t('compare.removed')}</span>
                        : <span className="tag warn">{t('compare.quantity', { before: d.before, after: d.after })}</span>}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {!left.readable && !right.readable && <p className="muted small">{t('compare.unreadable')}</p>}
        </div>
      )}
    </Modal>
  );
}

// ----- Settings -----

type SettingsTab = 'vault' | 'computer' | 'solidworks' | 'help';
let lastSettingsTab: SettingsTab = 'vault';

export function SettingsDialog({ board, offline, isWindows, viewOnly, sharing, onSharing, onClose, onBoard, onViewOnly, vaultKey, storageKnown, onToast }: {
  board: BoardSettings | null;
  /** Notifications and what is shared with the team, chosen at the first start and changed here. */
  sharing: { notifications?: boolean; presence?: PresenceMode } | null;
  onSharing(choice: { notifications?: boolean; presence?: PresenceMode }): Promise<void>;
  /** The open vault (for the File storage section's last known answers) and what is known already. */
  vaultKey: string;
  storageKnown: StorageKnown;
  onToast(text: string): void;
  offline: boolean;
  isWindows: boolean;
  viewOnly: boolean;
  onClose(): void;
  onBoard(patch: Partial<BoardSettings>): Promise<boolean>;
  onViewOnly(on: boolean): Promise<boolean>;
}) {
  const { t } = useI18n();
  const [sw, setSw] = useState<{ installed: boolean; on: boolean } | null>(null);
  const [saving, setSaving] = useState(false);
  // The last page stays chosen while the app runs.
  const [tab, setTabState] = useState<SettingsTab>(lastSettingsTab);
  const setTab = (x: SettingsTab) => { lastSettingsTab = x; setTabState(x); };
  useEffect(() => {
    void mv.appInfo().then((i) => setSw({ installed: i.solidWorks, on: i.writeProperties }));
  }, []);
  const tabs = [
    { id: 'vault', icon: 'files', label: t('settings.tab.vault') },
    { id: 'computer', icon: 'download', label: t('settings.tab.computer') },
    { id: 'solidworks', icon: 'structure', label: t('settings.tab.solidworks') },
    { id: 'help', icon: 'check', label: t('settings.tab.help') },
  ] as const;
  return (
    <Modal title={t('settings.title')} onClose={onClose} wide footer={<button className="primary" onClick={onClose}>{t('common.close')}</button>}>
      <div className="settings-tabs" role="tablist" aria-label={t('settings.title')}>
        {tabs.map((x) => (
          <button key={x.id} role="tab" aria-selected={tab === x.id} className={tab === x.id ? 'on' : ''} onClick={() => setTab(x.id)}>
            <Icon name={x.icon} />
            <span>{x.label}</span>
          </button>
        ))}
      </div>
      <div className="settings-page" role="tabpanel">
      {tab === 'vault' && <>
      <div className="stack" style={{ gap: 6 }}>
        <b>{t('settings.vault')}</b>
        <label className="row">
          <input type="checkbox" disabled={!board || offline || saving} checked={Boolean(board?.requireReview)} onChange={async (e) => {
            setSaving(true);
            await onBoard({ requireReview: e.target.checked });
            setSaving(false);
          }} />
          {t('settings.requireReview')}
        </label>
        <p className="muted small">{t('settings.requireReviewHint')}</p>
      </div>
      <hr />
      <DriveStorageSection offline={offline} vaultKey={vaultKey} known={storageKnown} />
      </>}
      {tab === 'computer' && (
      <div className="stack" style={{ gap: 6 }}>
        <b>{t('settings.thisComputer')}</b>
        <label className="row">
          <input type="checkbox" disabled={saving || offline || isBeta()} checked={viewOnly} onChange={async (e) => {
            setSaving(true);
            await onViewOnly(e.target.checked);
            setSaving(false);
          }} />
          {t('settings.viewOnly')}
        </label>
        <p className="muted small">{t(isBeta() ? 'beta.viewOnlyLocked' : viewOnly ? 'settings.viewOnlyOffHint' : 'settings.viewOnlyHint')}</p>
        <label className="row">
          <input type="checkbox" checked={Boolean(sharing?.notifications)} onChange={(e) => void onSharing({ notifications: e.target.checked })} />
          {t('settings.notifications')}
        </label>
        <p className="muted small">{t('sharing.notifyText')}</p>
        <label className="row">
          <span>{t('settings.presence')}</span>
          <select value={sharing?.presence ?? 'off'} onChange={(e) => void onSharing({ presence: e.target.value as PresenceMode })}>
            {(['off', 'online', 'activity'] as const).map((m) => <option key={m} value={m}>{t(`sharing.presence.${m}`)}</option>)}
          </select>
        </label>
        <p className="muted small">{t('settings.presenceHint')}</p>
        <hr />
        {/* Moved here from the bottom of the sidebar (wish 14). */}
        <b>{t('settings.appearance')}</b>
        <div className="row settings-prefs">
          <ThemePicker />
          <LanguagePicker />
        </div>
        <hr />
        <b>{t('layout.title')}</b>
        <LayoutPicker />
        <p className="muted small">{t('layout.hint')}</p>
        <hr />
        <b>{t('glass.title')}</b>
        <GlassPicker />
        <p className="muted small">{t('glass.hint')}</p>
        <hr />
        <b>{t('backdrop.title')}</b>
        <BackdropPicker />
        <p className="muted small">{t('backdrop.hint')}</p>
        <hr />
        <b>{t('density.title')}</b>
        <DensityPicker />
        <p className="muted small">{t('density.hint')}</p>
        <hr />
        <b>{t('modules.title')}</b>
        <ModulesPicker />
        <p className="muted small">{t('modules.hint')}</p>
        <hr />
        <BetaChoice />
      </div>
      )}
      {tab === 'solidworks' && (
      <div className="stack" style={{ gap: 6 }}>
        <b>{t('settings.solidworks')}</b>
        {!isWindows && <p className="muted small">{t('settings.swWindowsOnly')}</p>}
        {isWindows && sw && !sw.installed && <p className="muted small">{t('settings.swNotFound')}</p>}
        {isWindows && (
          <label className="row">
            <input type="checkbox" disabled={!sw?.installed} checked={Boolean(sw?.on)} onChange={async (e) => {
              const on = e.target.checked;
              await mv.setWriteProperties(on);
              setSw((s) => (s ? { ...s, on } : s));
            }} />
            {t('settings.writeProps')}
          </label>
        )}
        <p className="muted small">{t('settings.writePropsHint')}</p>
        <hr />
        <PropertyNamesSection />
      </div>
      )}
      {tab === 'help' && (
      <div className="stack" style={{ gap: 10 }}>
        <ConnectionTest />
        <hr />
        <div className="row">
          <span className="grow muted small">{t('settings.diagnosticsHint')}</span>
          <button onClick={async () => {
            await mv.diagnostics();
            onToast(t('settings.diagnosticsCopied'));
          }}>{t('settings.diagnostics')}</button>
        </div>
        <div className="row">
          <span className="grow muted small">{t('report.hint')}</span>
          <button onClick={() => void mv.reportIssue('bug')}>{t('report.bug')}</button>
          <button onClick={() => void mv.reportIssue('idea')}>{t('report.idea')}</button>
        </div>
      </div>
      )}
      </div>
    </Modal>
  );
}

/** "Test connection": what a check-out needs, step by step, and where it stops. Changes nothing. */
function ConnectionTest() {
  const { t, tErr } = useI18n();
  const [steps, setSteps] = useState<ConnectionStep[] | null>(null);
  const [running, setRunning] = useState(false);
  const [failed, setFailed] = useState<ErrorInfo | null>(null);
  const [fixing, setFixing] = useState<{ done: number; total: number } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  async function go() {
    setRunning(true);
    setSteps(null);
    setFailed(null);
    const r = await mv.testConnection();
    setRunning(false);
    if (r.ok) setSteps(r.value);
    else setFailed(r.error);
  }
  /** Sends the Drive versions this computer still has; then tests again. */
  async function fixDrive(count: number) {
    setNote(null);
    setFixing({ done: 0, total: count });
    const timer = setInterval(async () => {
      const p = await mv.driveProgress();
      if (p.running) setFixing({ done: p.done, total: p.total });
    }, 500);
    const r = await mv.fixDriveObjects();
    clearInterval(timer);
    setFixing(null);
    if (r.ok) setNote(t('settings.test.driveFixed', { sent: r.value.sent, still: r.value.stillMissing }));
    else setFailed(r.error);
    await go();
  }
  return (
    <div className="stack" style={{ gap: 6 }}>
      <div className="row">
        <span className="grow muted small">{t('settings.testHint')}</span>
        <button onClick={() => void go()} disabled={running || fixing !== null}>{running ? t('settings.testing') : t('settings.test')}</button>
      </div>
      {failed && <div className="warnbox" role="alert">{tErr(failed)}</div>}
      {note && <div className="muted small" role="status">{note}</div>}
      {steps && (
        <ul className="conn-steps">
          {steps.map((s) => {
            // Green: works. Yellow: something is missing that this computer can send again. Red: it fails.
            const level = s.ok ? 'ok' : s.detail && s.detail.fixable > 0 && s.detail.fixable === s.detail.missingCount ? 'warn' : 'bad';
            return (
            <li key={s.name} className={level}>
              <span className="conn-mark" aria-hidden>{level === 'ok' ? '✓' : level === 'warn' ? '!' : '✕'}</span>
              <span className="grow">{t(`settings.test.${s.name}`)}</span>
              <span className="muted small">{(s.ms / 1000).toFixed(1)} s</span>
              {s.error && <div className="conn-error small">{tErr(s.error)}</div>}
              {s.name === 'driveObjects' && s.detail && (
                <div className="conn-detail small">
                  <div>{t('settings.test.driveFound', { found: s.detail.found, total: s.detail.total })}</div>
                  {s.detail.missing.length > 0 && (
                    <>
                      <div className="muted">{t('settings.test.driveMissingTitle')}</div>
                      <ul>
                        {s.detail.missing.slice(0, 5).map((m) => (
                          <li key={m.oid}>{m.path} <span className="muted">({formatBytes(m.size)}{m.onThisComputer ? '' : `, ${t('settings.test.driveNotHere')}`})</span></li>
                        ))}
                      </ul>
                      {s.detail.missingCount > 5 && <div className="muted">{t('settings.test.driveMore', { count: s.detail.missingCount - 5 })}</div>}
                      <p className="muted">{t('settings.test.driveWhy')}</p>
                      {s.detail.fixable > 0 && (
                        <button onClick={() => void fixDrive(s.detail!.fixable)} disabled={fixing !== null || running}>
                          {fixing ? t('settings.test.driveFixing', { done: fixing.done, total: fixing.total }) : t('settings.test.driveFix', { count: s.detail.fixable })}
                        </button>
                      )}
                    </>
                  )}
                </div>
              )}
            </li>
            );
          })}
          {steps.every((s) => s.ok) && <li className="muted small">{t('settings.testAllOk')}</li>}
        </ul>
      )}
    </div>
  );
}

/**
 * Settings → SolidWorks: which custom property gets the version, the revision and who checked
 * the file in (wish 13, issue #12). Empty fields keep the defaults; "checked in by" is written only
 * when it has a name. Saved when a field is left.
 */
function PropertyNamesSection() {
  const { t } = useI18n();
  const [names, setNames] = useState<PropertyNames | null>(null);
  useEffect(() => {
    void mv.appInfo().then((i) => setNames(i.propertyNames ?? {}));
  }, []);
  if (!names) return null;
  const field = (k: keyof PropertyNames, placeholder: string) => (
    <label className="row prop-map">
      <span className="prop-map-label">{t(`propMap.${k}`)}</span>
      <input type="text" value={names[k] ?? ''} placeholder={placeholder} maxLength={64}
        onChange={(e) => setNames({ ...names, [k]: e.target.value })}
        onBlur={() => void mv.setPropertyNames(names)} />
    </label>
  );
  return (
    <div className="stack" style={{ gap: 6 }}>
      <b>{t('propMap.title')}</b>
      <p className="muted small">{t('propMap.hint')}</p>
      {field('version', 'Version')}
      {field('revision', 'Revision')}
      {field('checkedInBy', t('propMap.notWritten'))}
    </div>
  );
}
