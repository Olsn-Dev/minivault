// The Overview tab (v2): what needs me, how work flows, and what happened lately. Built only
// from what the vault view has already loaded (status, board, presence, activity, checks).
import type { ReactNode } from 'react';
import type { ActivityEntry, FileEntry } from '../core/vault.ts';
import type { Change, FileRequest, Note, Presence } from '../core/notes.ts';
import { assigneesOf, mentions, type Review } from '../core/workflow.ts';
import { Icon, type IconName } from './icons.tsx';
import { useI18n } from './i18n.tsx';
import { useWhen } from './Notes.tsx';
import { daysSince, initials, isOnline } from './Team.tsx';
import { canDecide } from './Workflow.tsx';
import { basename } from './ui.tsx';

export type OverviewGo =
  | { kind: 'mine' } | { kind: 'newer' } | { kind: 'tab'; tab: 'todo' | 'changes' | 'check' | 'activity' }
  | { kind: 'target'; target: string };

interface QueueItem {
  key: string;
  at: string;
  kind: 'todo' | 'review' | 'request' | 'mention';
  title: string;
  by: string;
  target: string;
}

export function Overview({ top, due, me, files, notes, reviews, changes, requests, presence, people, activity, issues, checkedAt, label, name, onGo }: {
  /** Shown first, above the figures (the recently opened files). */
  top?: ReactNode;
  /** The "Due today" card (the calendar's), first among the cards. */
  due?: ReactNode;
  me: string;
  files: FileEntry[];
  notes: Note[] | null;
  reviews: Review[];
  changes: Change[] | null;
  requests: FileRequest[];
  presence: Presence[];
  people: { login: string; name: string }[];
  activity: ActivityEntry[] | null;
  issues: number;
  checkedAt?: string;
  /** What a comment's target is called (a file name, ECO-3, a check). */
  label: (target: string) => string;
  name: (login: string) => string;
  onGo: (where: OverviewGo) => void;
}) {
  const { t } = useI18n();
  const when = useWhen();
  const now = Date.now();
  const meLower = me.toLowerCase();
  const blobOf = new Map(files.map((f) => [f.path, f.blob]));

  // ----- What needs me -----
  const queue: QueueItem[] = [];
  for (const n of notes ?? []) {
    if (n.todo && !n.done && assigneesOf(n).includes(me)) {
      queue.push({ key: `t${n.id}`, at: n.createdAt, kind: 'todo', title: n.text, by: n.author, target: n.path });
    } else if (n.author !== me && !n.todo && mentions(n.text).includes(meLower) && daysSince(n.createdAt, now) <= 14) {
      queue.push({ key: `m${n.id}`, at: n.createdAt, kind: 'mention', title: n.text, by: n.author, target: n.path });
    }
  }
  for (const r of reviews) {
    if (canDecide(r, me) && blobOf.get(r.path) === r.blob) {
      queue.push({ key: `r${r.id}`, at: r.requestedAt, kind: 'review', title: r.message || basename(r.path), by: r.requestedBy, target: r.path });
    }
  }
  for (const q of requests) {
    if (q.to === me) queue.push({ key: `q${q.id}`, at: q.createdAt, kind: 'request', title: q.message || basename(q.path), by: q.from, target: q.path });
  }
  queue.sort((a, b) => b.at.localeCompare(a.at));
  const needsMe = queue.filter((q) => q.kind !== 'mention').length;

  // ----- Figures -----
  const mineFiles = files.filter((f) => f.lockState === 'locked-by-me');
  const oldest = mineFiles.reduce<string | undefined>((o, f) => (f.lock && (!o || f.lock.lockedAt < o) ? f.lock.lockedAt : o), undefined);
  const newer = files.filter((f) => f.newerOnServer).length;
  const openChanges = (changes ?? []).filter((c) => c.status === 'open').length;

  // ----- Flow -----
  const latest = new Map<string, Review>();
  for (const r of reviews) {
    const cur = latest.get(r.path);
    if (!cur || r.requestedAt > cur.requestedAt) latest.set(r.path, r);
  }
  const reviewCounts = { open: 0, approved: 0, rejected: 0 };
  for (const r of latest.values()) {
    if (r.state === 'withdrawn' || blobOf.get(r.path) !== r.blob) continue;
    reviewCounts[r.state]++;
  }
  const changeCounts = { open: 0, done: 0, cancelled: 0 };
  for (const c of changes ?? []) changeCounts[c.status]++;

  // ----- The team -----
  const byLogin = new Map(presence.map((p) => [p.login.toLowerCase(), p]));
  const online = people.filter((p) => p.login !== me && isOnline(byLogin.get(p.login.toLowerCase()), now));
  const holders = new Map<string, number>();
  for (const f of files) if (f.lock) holders.set(f.lock.owner, (holders.get(f.lock.owner) ?? 0) + 1);
  const topHolders = [...holders.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4);

  const recent = (activity ?? []).slice(0, 8);

  const kindLabel = (k: QueueItem['kind']) => t(`overview.kind.${k}`);

  return (
    <div className="overview">
      {top}
      <div className="ov-tiles">
        <Tile icon="todo" tone={needsMe ? 'yellow' : 'green'} value={needsMe} label={t('overview.needsMe')}
          hint={needsMe ? undefined : t('overview.nothingForMe')} onClick={() => document.getElementById('ov-queue')?.scrollIntoView({ behavior: 'smooth' })} />
        <Tile icon="lock" tone={mineFiles.length ? 'yellow' : undefined} value={mineFiles.length} label={t('figure.mine')}
          hint={oldest ? t('overview.oldest', { days: daysSince(oldest, now) }) : undefined} onClick={() => onGo({ kind: 'mine' })} />
        <Tile icon="download" tone={newer ? 'orange' : 'green'} value={newer} label={t('figure.newer')} onClick={() => onGo({ kind: 'newer' })} />
        <Tile icon="check" tone={issues ? 'orange' : 'green'} value={issues} label={t('overview.checkIssues')} onClick={() => onGo({ kind: 'tab', tab: 'check' })} />
        <Tile icon="changes" tone={openChanges ? 'blue' : undefined} value={openChanges} label={t('overview.openChanges')} onClick={() => onGo({ kind: 'tab', tab: 'changes' })} />
      </div>

      <div className="ov-grid">
        {due}
        <Card title={t('overview.reviews')} action={<button className="link" onClick={() => onGo({ kind: 'tab', tab: 'todo' })}>{t('overview.show')}</button>}>
          <Bar parts={[
            { n: reviewCounts.open, tone: 'yellow', label: t('overview.review.open') },
            { n: reviewCounts.approved, tone: 'green', label: t('overview.review.approved') },
            { n: reviewCounts.rejected, tone: 'red', label: t('overview.review.rejected') },
          ]} empty={t('overview.noReviews')} />
        </Card>
        <Card title={t('overview.changes')} action={<button className="link" onClick={() => onGo({ kind: 'tab', tab: 'changes' })}>{t('overview.show')}</button>}>
          <Bar parts={[
            { n: changeCounts.open, tone: 'blue', label: t('overview.change.open') },
            { n: changeCounts.done, tone: 'green', label: t('overview.change.done') },
            { n: changeCounts.cancelled, tone: 'grey', label: t('overview.change.cancelled') },
          ]} empty={t('overview.noChanges')} />
        </Card>
        <Card title={t('overview.team')}>
          {online.length === 0 ? <p className="muted small">{t('overview.nobodyOnline')}</p> : (
            <ul className="ov-people">
              {online.slice(0, 5).map((p) => {
                const pr = byLogin.get(p.login.toLowerCase());
                return (
                  <li key={p.login}>
                    <span className={`avatar ${pr?.away ? 'away' : 'on'}`}>{initials(p.name)}<span className="dot" /></span>
                    <span className="grow ellipsis"><b>{p.name}</b>{pr?.file ? <span className="muted"> · {basename(pr.file)}</span> : null}</span>
                  </li>
                );
              })}
            </ul>
          )}
          {topHolders.length > 0 && (
            <div className="ov-holders">
              <span className="muted small">{t('overview.holders')}</span>
              {topHolders.map(([login, n]) => <span key={login} className="ov-chip">{name(login)} · {n}</span>)}
            </div>
          )}
        </Card>
      </div>

      <div className="ov-grid two">
        <Card title={t('overview.queue')} id="ov-queue">
          {queue.length === 0 ? <p className="muted small">{t('overview.queueEmpty')}</p> : (
            <ul className="ov-list">
              {queue.slice(0, 12).map((q) => (
                <li key={q.key}>
                  <button className="ov-row" onClick={() => onGo({ kind: 'target', target: q.target })}>
                    <span className={`ov-chip ${q.kind}`}>{kindLabel(q.kind)}</span>
                    <span className="grow ellipsis"><b>{label(q.target)}</b> <span className="muted">{q.title}</span></span>
                    <span className="muted small">{name(q.by)} · {when(q.at)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
        <Card title={t('overview.recent')} action={<button className="link" onClick={() => onGo({ kind: 'tab', tab: 'activity' })}>{t('overview.show')}</button>}>
          {recent.length === 0 ? <p className="muted small">{t('overview.noActivity')}</p> : (
            <ul className="ov-list">
              {recent.map((e) => (
                <li key={e.commit + (e.files[0]?.path ?? '')}>
                  <button className="ov-row" onClick={() => e.files[0] && onGo({ kind: 'target', target: e.files[0].path })}>
                    <span className={`ov-chip${e.kind === 'release' ? ' ok' : ''}`}>{e.kind === 'release' ? e.revision ?? '–' : e.files.length}</span>
                    <span className="grow ellipsis">{e.kind === 'release' && e.files[0] ? <><b>{basename(e.files[0].path)}</b> <span className="muted">{e.message}</span></> : e.message}</span>
                    <span className="muted small">{name(e.author)} · {when(e.date)}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </Card>
      </div>
      {checkedAt && <p className="muted small ov-updated">{t('overview.updated', { time: when(checkedAt) })}</p>}
    </div>
  );
}

function Tile({ icon, tone, value, label, hint, onClick }: {
  icon: IconName; tone?: 'yellow' | 'green' | 'orange' | 'blue'; value: number; label: string; hint?: string; onClick: () => void;
}) {
  return (
    <button className={`figure ov-tile${value === 0 ? ' zero' : ''}`} onClick={onClick}>
      <span className={`fig-icon${tone ? ` tone-${tone}` : ''}`} aria-hidden="true"><Icon name={icon} size={18} /></span>
      <div className="fig-text"><b>{value}</b><span>{label}</span>{hint && <span className="ov-hint">{hint}</span>}</div>
    </button>
  );
}

function Card({ title, action, id, children }: { title: string; action?: ReactNode; id?: string; children: ReactNode }) {
  return (
    <section className="ov-card" id={id}>
      <header><h3>{title}</h3>{action}</header>
      {children}
    </section>
  );
}

function Bar({ parts, empty }: { parts: { n: number; tone: string; label: string }[]; empty: string }) {
  const total = parts.reduce((s, p) => s + p.n, 0);
  if (!total) return <p className="muted small">{empty}</p>;
  return (
    <>
      <div className="ov-bar" role="img" aria-label={parts.map((p) => `${p.label}: ${p.n}`).join(', ')}>
        {parts.filter((p) => p.n).map((p) => <span key={p.label} className={`tone-${p.tone}`} style={{ flexGrow: p.n }} />)}
      </div>
      <div className="ov-legend">
        {parts.map((p) => <span key={p.label}><i className={`tone-${p.tone}`} />{p.label} <b>{p.n}</b></span>)}
      </div>
    </>
  );
}
