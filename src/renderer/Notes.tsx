// Comments and to-dos on files: the list in the file panel, and the To-do tab.
import { useState } from 'react';
import type { FileEntry } from '../core/vault.ts';
import type { Note } from '../core/notes.ts';
import { useI18n } from './i18n.tsx';
import { basename, dirname } from './ui.tsx';

export interface NoteActions {
  me: string;
  name(login: string): string;
  onAdd(path: string, text: string, todo: boolean): Promise<boolean>;
  onDone(id: string, done: boolean): void;
  onDelete(id: string): void;
}

function useWhen() {
  const { lang } = useI18n();
  const locale = lang === 'sv' ? 'sv-SE' : 'en-GB';
  return (iso: string) => new Date(iso).toLocaleString(locale, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

/** One comment, with its to-do box and delete button. */
function NoteItem({ note, actions, showFile }: { note: Note; actions: NoteActions; showFile?(path: string): void }) {
  const { t } = useI18n();
  const when = useWhen();
  return (
    <div className={`note${note.todo ? ' todo' : ''}${note.done ? ' done' : ''}`}>
      <div className="row note-head">
        {note.todo && (
          <input type="checkbox" checked={Boolean(note.done)} aria-label={t('notes.done')} title={t('notes.done')}
            onChange={(e) => actions.onDone(note.id, e.target.checked)} />
        )}
        <b>{actions.name(note.author)}</b>
        <span className="muted small">{when(note.createdAt)}</span>
        {note.todo && <span className={note.done ? 'tag ok' : 'tag info'}>{note.done ? t('notes.done') : t('notes.todo')}</span>}
        <span className="spacer" />
        {note.author === actions.me && (
          <button className="link small" onClick={() => actions.onDelete(note.id)}>{t('notes.delete')}</button>
        )}
      </div>
      {showFile && (
        <button className="link note-file" onClick={() => showFile(note.path)}>{basename(note.path)}</button>
      )}
      <div className="note-text">{note.text}</div>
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
  const [sending, setSending] = useState(false);
  const mine = (notes ?? []).filter((n) => n.path === path);

  async function send() {
    if (!text.trim() || sending) return;
    setSending(true);
    try {
      if (await actions.onAdd(path, text, todo)) {
        setText('');
        setTodo(false);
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
        <div className="row">
          <label className="row small"><input type="checkbox" checked={todo} onChange={(e) => setTodo(e.target.checked)} /> {t('notes.makeTodo')}</label>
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

/** The To-do tab: every to-do in the vault, grouped by file. */
export function TodoTab({ notes, offline, byPath, filter, actions, onFile }: {
  notes: Note[] | null;
  offline: boolean;
  byPath: Map<string, FileEntry>;
  filter: string;
  actions: NoteActions;
  onFile(path: string): void;
}) {
  const { t } = useI18n();
  const [show, setShow] = useState<Show>('open');
  const [mineOnly, setMineOnly] = useState(false);
  if (!notes) return <div className="empty"><span className="spinner" /></div>;

  const todos = notes.filter((n) => n.todo);
  const open = todos.filter((n) => !n.done).length;
  const q = filter.trim().toLowerCase();
  const list = todos
    .filter((n) => (show === 'all' ? true : show === 'open' ? !n.done : n.done))
    .filter((n) => !mineOnly || n.author === actions.me)
    .filter((n) => !q || n.path.toLowerCase().includes(q) || n.text.toLowerCase().includes(q));
  const groups = new Map<string, Note[]>();
  for (const n of list) groups.set(n.path, [...(groups.get(n.path) ?? []), n]);
  const paths = [...groups.keys()].sort((a, b) => a.localeCompare(b));

  return (
    <div className="todo-tab">
      <div className="structure-bar">
        <div className="seg" role="radiogroup">
          {(['open', 'done', 'all'] as const).map((k) => (
            <button key={k} role="radio" aria-checked={show === k} className={show === k ? 'on' : ''} onClick={() => setShow(k)}>{t(`todo.${k}`)}</button>
          ))}
        </div>
        <label className="row small"><input type="checkbox" checked={mineOnly} onChange={(e) => setMineOnly(e.target.checked)} /> {t('todo.mine')}</label>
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
