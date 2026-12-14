// The calendar (v2, wish 21): MiniVault's own to-dos on the day they are due, in month, week and
// day views. Only the vault's to-dos: no Google or Outlook (decided by the user). Dragging a to-do
// to another day changes its due date; overdue ones are red.
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from 'react';
import type { Note } from '../core/notes.ts';
import { assigneesOf } from '../core/workflow.ts';
import { useI18n } from './i18n.tsx';
import { today, type NoteActions, type TargetLabel } from './Notes.tsx';
import { EmptyState, Skeleton, StickyBar, basename } from './ui.tsx';

type CalView = 'month' | 'week' | 'day';
const VIEW_KEY = 'minivault.calendarView';

/** YYYY-MM-DD of a local date. */
export const ymd = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const parse = (s: string) => {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
};
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
/** The Monday on or before this day (weeks start on Monday). */
const monday = (d: Date) => addDays(d, -((d.getDay() + 6) % 7));

/** Open to-dos with a due date, by day. */
export function dueByDay(notes: Note[]): Map<string, Note[]> {
  const m = new Map<string, Note[]>();
  for (const n of notes) if (n.todo && !n.done && n.due) m.set(n.due, [...(m.get(n.due) ?? []), n]);
  return m;
}

/** What a to-do is about, short: the file name or the change order. */
function about(n: Note, targets: TargetLabel): string {
  return n.path.includes('/') || n.path.includes('.') ? basename(n.path) : targets.label(n.path);
}

export function CalendarTab({ notes, offline, actions, targets }: {
  notes: Note[] | null;
  offline: boolean;
  actions: NoteActions;
  targets: TargetLabel;
}) {
  const { t, lang } = useI18n();
  const locale = lang === 'sv' ? 'sv-SE' : 'en-GB';
  const [view, setViewState] = useState<CalView>(() => {
    const v = localStorage.getItem(VIEW_KEY);
    return v === 'week' || v === 'day' ? v : 'month';
  });
  const setView = (v: CalView) => {
    setViewState(v);
    try { localStorage.setItem(VIEW_KEY, v); } catch { /* not remembered */ }
  };
  const [at, setAt] = useState(() => new Date());
  const [mineOnly, setMineOnly] = useState(false);
  const [over, setOver] = useState<string | null>(null);
  // Dragging with pointer events, not HTML drag and drop: the window takes dropped files (Tauri's
  // drag-drop handler), which stops HTML drag and drop inside the page on Windows.
  const drag = useRef<{ id: string; x: number; y: number; moved: boolean } | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  /** The click that ends a drag must not also open the to-do. */
  const justDragged = useRef(false);
  const onUpdate = useRef(actions.onUpdate);
  onUpdate.current = actions.onUpdate;
  const dueOf = useRef(new Map<string, string | undefined>());
  dueOf.current = new Map((notes ?? []).map((n) => [n.id, n.due]));
  useEffect(() => {
    const dayAt = (x: number, y: number) => (document.elementFromPoint(x, y) as HTMLElement | null)?.closest<HTMLElement>('[data-day]')?.dataset.day ?? null;
    const move = (e: PointerEvent) => {
      const d = drag.current;
      if (!d) return;
      if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) < 5) return;
      if (!d.moved) { d.moved = true; setDragging(d.id); }
      setOver(dayAt(e.clientX, e.clientY));
    };
    const up = (e: PointerEvent) => {
      const d = drag.current;
      drag.current = null;
      if (!d?.moved) return;
      justDragged.current = true;
      window.setTimeout(() => { justDragged.current = false; }, 0);
      const day = dayAt(e.clientX, e.clientY);
      setDragging(null);
      setOver(null);
      if (day && dueOf.current.get(d.id) !== day) onUpdate.current(d.id, { due: day });
    };
    const cancel = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && drag.current) { drag.current = null; setDragging(null); setOver(null); }
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up);
    window.addEventListener('keydown', cancel);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('keydown', cancel);
    };
  }, []);
  if (!notes) return <Skeleton kind="list" rows={6} />;

  const now = today();
  const todos = notes.filter((n) => n.todo && (!mineOnly || assigneesOf(n).includes(actions.me)));
  const byDay = dueByDay(todos);
  const noDate = todos.filter((n) => !n.done && !n.due).length;
  const anyDue = todos.some((n) => !n.done && n.due);

  const step = (dir: number) => setAt(view === 'month' ? new Date(at.getFullYear(), at.getMonth() + dir, 1) : addDays(at, dir * (view === 'week' ? 7 : 1)));
  const title = view === 'month'
    ? at.toLocaleDateString(locale, { month: 'long', year: 'numeric' })
    : view === 'week'
      ? `${t('calendar.weekNo', { n: weekNumber(at) })} · ${monday(at).toLocaleDateString(locale, { day: 'numeric', month: 'short' })} – ${addDays(monday(at), 6).toLocaleDateString(locale, { day: 'numeric', month: 'short', year: 'numeric' })}`
      : at.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
  const weekdays = Array.from({ length: 7 }, (_, i) => addDays(monday(new Date(2026, 0, 5)), i).toLocaleDateString(locale, { weekday: 'short' }));

  // ----- Dragging a to-do to another day -----
  const canMove = (n: Note) => !offline && !n.done;
  const onPointerDown = (n: Note) => (e: ReactPointerEvent) => {
    if (e.button !== 0 || !canMove(n)) return;
    drag.current = { id: n.id, x: e.clientX, y: e.clientY, moved: false };
  };
  const dropOn = (day: string) => ({ 'data-day': day });

  const chip = (n: Note, big = false): ReactNode => {
    const late = n.due! < now;
    const mine = assigneesOf(n).includes(actions.me);
    const who = assigneesOf(n).map(actions.name).join(', ');
    return (
      <button key={n.id} className={`cal-todo${late ? ' late' : n.due === now ? ' today' : ''}${mine ? ' mine' : ''}${big ? ' big' : ''}${dragging === n.id ? ' dragging' : ''}`}
        data-movable={canMove(n) || undefined} onPointerDown={onPointerDown(n)}
        onClick={(e) => { if (justDragged.current) { e.preventDefault(); return; } targets.open(n.path); }}
        title={`${about(n, targets)}: ${n.text}${who ? `\n→ ${who}` : ''}${canMove(n) ? `\n${t('calendar.dragHint')}` : ''}`}>
        <span className="cal-todo-file">{about(n, targets)}</span>
        <span className="cal-todo-text">{n.text}</span>
        {big && <span className="cal-todo-who">{late ? t('todo.overdue', { date: n.due! }) : who ? `→ ${who}` : actions.name(n.author)}</span>}
      </button>
    );
  };

  const dayHead = (d: Date) => {
    const k = ymd(d);
    return (
      <span className={`cal-date${k === now ? ' now' : ''}`}>{d.getDate()}</span>
    );
  };

  function month(): ReactNode {
    const first = new Date(at.getFullYear(), at.getMonth(), 1);
    const start = monday(first);
    const days = Array.from({ length: 42 }, (_, i) => addDays(start, i));
    return (
      <div className="cal-month">
        {weekdays.map((w) => <div key={w} className="cal-wd">{w}</div>)}
        {days.map((d) => {
          const k = ymd(d);
          const list = byDay.get(k) ?? [];
          return (
            <div key={k} className={`cal-cell${d.getMonth() !== at.getMonth() ? ' other' : ''}${k === now ? ' is-today' : ''}${over === k ? ' over' : ''}`}
              {...dropOn(k)} onDoubleClick={() => { setAt(d); setView('day'); }}>
              {dayHead(d)}
              {list.slice(0, 3).map((n) => chip(n))}
              {list.length > 3 && <button className="cal-more link" onClick={() => { setAt(d); setView('day'); }}>{t('calendar.more', { count: list.length - 3 })}</button>}
            </div>
          );
        })}
      </div>
    );
  }

  function week(): ReactNode {
    const start = monday(at);
    const days = Array.from({ length: 7 }, (_, i) => addDays(start, i));
    return (
      <div className="cal-week">
        {days.map((d) => {
          const k = ymd(d);
          const list = byDay.get(k) ?? [];
          return (
            <div key={k} className={`cal-col${k === now ? ' is-today' : ''}${over === k ? ' over' : ''}`} {...dropOn(k)}>
              <button className="cal-col-head" onClick={() => { setAt(d); setView('day'); }}>
                <span className="cal-wd">{d.toLocaleDateString(locale, { weekday: 'short' })}</span>
                <span className={`cal-big${k === now ? ' now' : ''}`}>{d.getDate()}</span>
              </button>
              <div className="cal-col-body">{list.map((n) => chip(n, true))}</div>
            </div>
          );
        })}
      </div>
    );
  }

  function day(): ReactNode {
    const k = ymd(at);
    const list = byDay.get(k) ?? [];
    const late = k === now ? [...byDay.entries()].filter(([d]) => d < now).flatMap(([, l]) => l) : [];
    return (
      <div className={`cal-day${over === k ? ' over' : ''}`} {...dropOn(k)}>
        {late.length > 0 && <>
          <h4 className="cal-section late">{t('calendar.overdue', { count: late.length })}</h4>
          {late.map((n) => chip(n, true))}
        </>}
        <h4 className="cal-section">{k === now ? t('calendar.dueToday') : t('calendar.dueOn', { date: at.toLocaleDateString(locale, { day: 'numeric', month: 'long' }) })}</h4>
        {list.length ? list.map((n) => chip(n, true)) : <p className="muted small">{t('calendar.nothingThatDay')}</p>}
      </div>
    );
  }

  /** The small month beside the big view: a day with to-dos has a dot; click a day to go there. */
  function mini(): ReactNode {
    const first = new Date(at.getFullYear(), at.getMonth(), 1);
    const start = monday(first);
    const days = Array.from({ length: 42 }, (_, i) => addDays(start, i));
    const sel = ymd(at);
    return (
      <div className="cal-mini">
        <div className="cal-mini-head">{at.toLocaleDateString(locale, { month: 'long', year: 'numeric' })}</div>
        <div className="cal-mini-grid">
          {weekdays.map((w) => <span key={w} className="cal-mini-wd">{w.slice(0, 2)}</span>)}
          {days.map((d) => {
            const k = ymd(d);
            const list = byDay.get(k) ?? [];
            return (
              <button key={k} className={`cal-mini-day${d.getMonth() !== at.getMonth() ? ' other' : ''}${k === now ? ' now' : ''}${k === sel ? ' sel' : ''}`}
                onClick={() => { setAt(d); if (view === 'month') setView('day'); }} aria-label={d.toLocaleDateString(locale, { day: 'numeric', month: 'long' })}>
                {d.getDate()}
                {list.length > 0 && <i className={list.some((n) => k < now) ? 'late' : ''} />}
              </button>
            );
          })}
        </div>
        <div className="cal-legend small">
          <span><i className="late" />{t('calendar.legendLate')}</span>
          <span><i className="today" />{t('calendar.legendToday')}</span>
          <span><i className="mine" />{t('calendar.legendMine')}</span>
        </div>
        {noDate > 0 && <p className="muted small">{t('calendar.noDate', { count: noDate })}</p>}
      </div>
    );
  }

  return (
    <div className={dragging ? 'calendar is-dragging' : 'calendar'}>
      <StickyBar>
        <div className="row cal-nav">
          <button onClick={() => step(-1)} aria-label={t('calendar.prev')}>‹</button>
          <button onClick={() => setAt(new Date())}>{t('calendar.today')}</button>
          <button onClick={() => step(1)} aria-label={t('calendar.next')}>›</button>
        </div>
        <h3 className="cal-title">{title}</h3>
        <span className="spacer" />
        <div className="seg" role="radiogroup">
          {([false, true] as const).map((m) => (
            <button key={String(m)} role="radio" aria-checked={mineOnly === m} className={mineOnly === m ? 'on' : ''} onClick={() => setMineOnly(m)}>{t(m ? 'todo.forMe' : 'todo.everyone')}</button>
          ))}
        </div>
        <div className="seg" role="radiogroup" aria-label={t('calendar.view')}>
          {(['month', 'week', 'day'] as const).map((v) => (
            <button key={v} role="radio" aria-checked={view === v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>{t(`calendar.${v}`)}</button>
          ))}
        </div>
      </StickyBar>
      {offline && <div className="muted small notes-pad">{t('notes.offline')}</div>}
      <div className="cal-body">
        {mini()}
        <div className="cal-main fade-in" key={view}>
          {!anyDue && <EmptyState icon="calendar" text={t('calendar.empty')} />}
          {anyDue && (view === 'month' ? month() : view === 'week' ? week() : day())}
        </div>
      </div>
    </div>
  );
}

/** ISO week number (weeks start on Monday; week 1 holds the year's first Thursday). */
function weekNumber(d: Date): number {
  const x = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
  const dayNum = (x.getUTCDay() + 6) % 7;
  x.setUTCDate(x.getUTCDate() - dayNum + 3);
  const firstThursday = new Date(Date.UTC(x.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((x.getTime() - firstThursday.getTime()) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
}

/** The Overview card: what is due today and what is overdue, for the whole team (mine marked). */
export function DueTodayList({ notes, me, name, targets, onCalendar }: {
  notes: Note[] | null;
  me: string;
  name(login: string): string;
  targets: TargetLabel;
  onCalendar(): void;
}) {
  const { t } = useI18n();
  const now = today();
  const due = (notes ?? []).filter((n) => n.todo && !n.done && n.due && n.due <= now)
    .sort((a, b) => Number(assigneesOf(b).includes(me)) - Number(assigneesOf(a).includes(me)) || a.due!.localeCompare(b.due!));
  return (
    <section className="ov-card ov-due">
      <header>
        <h3>{t('calendar.dueTodayCard')}</h3>
        <button className="link" onClick={onCalendar}>{t('calendar.open')}</button>
      </header>
      {due.length === 0 ? <p className="muted small">{t('calendar.nothingDue')}</p> : (
        <ul className="ov-list">
          {due.slice(0, 6).map((n) => {
            const late = n.due! < now;
            const who = assigneesOf(n);
            return (
              <li key={n.id}>
                <button className="ov-row" onClick={() => targets.open(n.path)}>
                  <span className={`ov-chip ${late ? 'late' : 'due-today'}`}>{late ? t('calendar.lateChip') : t('calendar.todayChip')}</span>
                  <span className="grow ellipsis"><b>{about(n, targets)}</b> <span className="muted">{n.text}</span></span>
                  <span className="muted small">{who.includes(me) ? t('calendar.you') : who.length ? who.map(name).join(', ') : name(n.author)}</span>
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {due.length > 6 && <p className="muted small">{t('calendar.moreDue', { count: due.length - 6 })}</p>}
    </section>
  );
}
