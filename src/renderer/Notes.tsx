// Comments and to-dos on files: the list in the file panel, and the To-do tab.
import { Fragment, useState, type ReactNode } from 'react';
import type { FileEntry } from '../core/vault.ts';
import type { Note } from '../core/notes.ts';
import { useI18n } from './i18n.tsx';
import { basename, dirname } from './ui.tsx';

export interface Person {
  login: string;
  name: string;
}

export interface NoteActions {
  me: string;
  name(login: string): string;
  /** People who can be given a to-do (the vault's members). */
  people: Person[];
  onAdd(path: string, text: string, todo: boolean, assignee?: string, due?: string): Promise<boolean>;
  onDone(id: string, done: boolean): void;
  onUpdate(id: string, patch: { assignee?: string | null; due?: string | null }): void;
  onDelete(id: string): void;
}

export function useWhen() {
  const { lang } = useI18n();
  const locale = lang === 'sv' ? 'sv-SE' : 'en-GB';
  return (iso: string) => new Date(iso).toLocaleString(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** Today as YYYY-MM-DD in local time. */
export function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** The text with @mentions highlighted. */
export function WithMentions({ text, me }: { text: string; me: string }) {
  const parts = text.split(/(@[A-Za-z0-9][A-Za-z0-9-]{0,38})/g);
  return (
    <>
      {parts.map((p, i) => (p.startsWith('@') && i % 2 === 1
        ? <span key={i} className={p.slice(1).toLowerCase() === me.toLowerCase() ? 'mention me' : 'mention'}>{p}</span>
        : <Fragment key={i}>{p}</Fragment>))}
    </>
  );
}

/** A select of the vault's members, with an empty choice. */
export function PersonSelect({ value, people, onChange, empty, label }: { value: string; people: Person[]; onChange(v: string): void; empty: string; label: string }) {
  const known = people.some((p) => p.login === value);
  return (
    <select aria-label={label} title={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{empty}</option>
      {!known && value && <option value={value}>{value}</option>}
      {people.map((p) => <option key={p.login} value={p.login}>{p.name}</option>)}
    </select>
  );
}

function DueTag({ due }: { due: string }) {
  const { t, lang } = useI18n();
  const late = due < today();
  const label = new Date(`${due}T12:00:00`).toLocaleDateString(lang === 'sv' ? 'sv-SE' : 'en-GB', { day: 'numeric', month: 'short' });
  return <span className={late ? 'tag bad' : due === today() ? 'tag warn' : 'tag'}>{t(late ? 'todo.overdue' : 'todo.due', { date: label })}</span>;
}

/** One comment, with its to-do box and delete button. */
function NoteItem({ note, actions, extra }: { note: Note; actions: NoteActions; extra?: ReactNode }) {
  const { t } = useI18n();
  const when = useWhen();
  const [editing, setEditing] = useState(false);
  return (
    <div className={`note${note.todo ? ' todo' : ''}${note.done ? ' done' : ''}${note.todo && !note.done && note.assignee === actions.me ? ' forme' : ''}`}>
      <div className="row note-head">
        {note.todo && (
          <input type="checkbox" checked={Boolean(note.done)} aria-label={t('notes.done')} title={t('notes.done')}
            onChange={(e) => actions.onDone(note.id, e.target.checked)} />
        )}
        <b>{actions.name(note.author)}</b>
        <span className="muted small">{when(note.createdAt)}</span>
        {note.todo && <span className={note.done ? 'tag ok' : 'tag info'}>{note.done ? t('notes.done') : t('notes.todo')}</span>}
        {note.todo && note.assignee && <span className="tag">→ {note.assignee === actions.me ? t('todo.you') : actions.name(note.assignee)}</span>}
        {note.todo && !note.done && note.due && <DueTag due={note.due} />}
        <span className="spacer" />
        {note.todo && !note.done && <button className="link small" onClick={() => setEditing(!editing)}>{t('todo.change')}</button>}
        {note.author === actions.me && (
          <button className="link small" onClick={() => actions.onDelete(note.id)}>{t('notes.delete')}</button>
        )}
      </div>
      {extra}
      <div className="note-text"><WithMentions text={note.text} me={actions.me} /></div>
      {editing && (
        <div className="row note-edit">
          <PersonSelect value={note.assignee ?? ''} people={actions.people} label={t('todo.assignee')} empty={t('todo.nobody')}
            onChange={(v) => actions.onUpdate(note.id, { assignee: v || null })} />
          <input type="date" aria-label={t('todo.dueLabel')} title={t('todo.dueLabel')} value={note.due ?? ''}
            onChange={(e) => actions.onUpdate(note.id, { due: e.target.value || null })} />
          <button className="link small" onClick={() => setEditing(false)}>{t('common.close')}</button>
        </div>
      )}
      {note.done && note.doneBy && (
        <div className="muted small">{t('notes.doneBy', { name: actions.name(note.doneBy), when: when(note.doneAt ?? note.createdAt) })}</div>
      )}
    </div>
  );
}

/** Comments of one file, newest last, with a box to write a new one. Shown in the file panel. */
export function NoteList({ path, notes, offline, actions }: { path: string; notes: Note[] | null; offline: boolean; actions: NoteActions }) {
  const { t } = useI18n();
  const [text, setText] = useState('');
  const [todo, setTodo] = useState(false);
  const [assignee, setAssignee] = useState('');
  const [due, setDue] = useState('');
  const [sending, setSending] = useState(false);
  const mine = (notes ?? []).filter((n) => n.path === path);

  async function send() {
    if (!text.trim() || sending) return;
    setSending(true);
    try {
      if (await actions.onAdd(path, text, todo, todo && assignee ? assignee : undefined, todo && due ? due : undefined)) {
        setText('');
        setTodo(false);
        setAssignee('');
        setDue('');
      }
    } finally {
      setSending(false);
    }
  }

  return (
    <section className="notes-section">
      <div className="hist-head">{t('notes.title')}{mine.length > 0 ? ` (${mine.length})` : ''}</div>
      {offline && <div className="muted small notes-pad">{t('notes.offline')}</div>}
      {notes === null && <div className="notes-pad"><span className="spinner" /></div>}
      {notes !== null && mine.length === 0 && <div className="muted small notes-pad">{t('notes.empty')}</div>}
      {mine.map((n) => <NoteItem key={n.id} note={n} actions={actions} />)}
      <div className="note-compose">
        <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder={t('notes.placeholder')} maxLength={4000}
          onKeyDown={(e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) void send(); }} />
        <div className="row wrap">
          <label className="row small"><input type="checkbox" checked={todo} onChange={(e) => setTodo(e.target.checked)} /> {t('notes.makeTodo')}</label>
          {todo && <>
            <PersonSelect value={assignee} people={actions.people} label={t('todo.assignee')} empty={t('todo.nobody')} onChange={setAssignee} />
            <input type="date" aria-label={t('todo.dueLabel')} title={t('todo.dueLabel')} value={due} onChange={(e) => setDue(e.target.value)} />
          </>}
          <span className="spacer" />
          <button className="primary" disabled={!text.trim() || sending || offline} onClick={send}>
            {sending ? <span className="spinner" /> : t('notes.add')}
          </button>
        </div>
        <div className="muted small">{t('notes.shared')}</div>
      </div>
    </section>
  );
}

type Show = 'open' | 'done' | 'all';
type Whose = 'all' | 'forMe' | 'byMe';

/** The To-do tab: every to-do in the vault, grouped by file. `top` is shown above (reviews waiting). */
export function TodoTab({ notes, offline, byPath, filter, actions, onFile, top }: {
  notes: Note[] | null;
  offline: boolean;
  byPath: Map<string, FileEntry>;
  filter: string;
  actions: NoteActions;
  onFile(path: string): void;
  top?: ReactNode;
}) {
  const { t } = useI18n();
  const [show, setShow] = useState<Show>('open');
  const [whose, setWhose] = useState<Whose>('all');
  if (!notes) return <div className="empty"><span className="spinner" /></div>;

  const todos = notes.filter((n) => n.todo);
  const open = todos.filter((n) => !n.done).length;
  const forMe = todos.filter((n) => !n.done && n.assignee === actions.me).length;
  const q = filter.trim().toLowerCase();
  const list = todos
    .filter((n) => (show === 'all' ? true : show === 'open' ? !n.done : n.done))
    .filter((n) => whose === 'all' || (whose === 'forMe' ? n.assignee === actions.me : n.author === actions.me))
    .filter((n) => !q || n.path.toLowerCase().includes(q) || n.text.toLowerCase().includes(q));
  const groups = new Map<string, Note[]>();
  for (const n of list) groups.set(n.path, [...(groups.get(n.path) ?? []), n]);
  // Files with the earliest due date first, then by name.
  const firstDue = (p: string) => groups.get(p)!.filter((n) => !n.done && n.due).map((n) => n.due!).sort()[0] ?? '9999';
  const paths = [...groups.keys()].sort((a, b) => firstDue(a).localeCompare(firstDue(b)) || a.localeCompare(b));

  return (
    <div className="todo-tab">
      {top}
      <div className="structure-bar">
        <div className="seg" role="radiogroup">
          {(['open', 'done', 'all'] as const).map((k) => (
            <button key={k} role="radio" aria-checked={show === k} className={show === k ? 'on' : ''} onClick={() => setShow(k)}>{t(`todo.${k}`)}</button>
          ))}
        </div>
        <div className="seg" role="radiogroup">
          {(['all', 'forMe', 'byMe'] as const).map((k) => (
            <button key={k} role="radio" aria-checked={whose === k} className={whose === k ? 'on' : ''} onClick={() => setWhose(k)}>
              {k === 'all' ? t('todo.everyone') : k === 'forMe' ? `${t('todo.forMe')}${forMe ? ` (${forMe})` : ''}` : t('todo.mine')}
            </button>
          ))}
        </div>
        <span className="spacer" />
        <span className="muted small">{t('todo.summary', { open, done: todos.length - open })}</span>
      </div>
      {offline && <div className="muted small notes-pad">{t('notes.offline')}</div>}
      {paths.length === 0 && <div className="empty">{t(todos.length === 0 ? 'todo.emptyAll' : show === 'done' ? 'todo.emptyDone' : 'todo.empty')}</div>}
      {paths.map((p) => (
        <div key={p} className="todo-group">
          <div className="todo-file">
            {byPath.has(p)
              ? <button className="link" onClick={() => onFile(p)}>{basename(p)}</button>
              : <span>{basename(p)} <span className="muted small">({t('todo.fileGone')})</span></span>}
            {dirname(p) && <span className="muted small"> / {dirname(p)}</span>}
          </div>
          {groups.get(p)!.map((n) => <NoteItem key={n.id} note={n} actions={actions} />)}
        </div>
      ))}
    </div>
  );
}
