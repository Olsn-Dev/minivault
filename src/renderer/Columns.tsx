// The optional columns of the file list: which are shown and how wide they are. Remembered on
// this computer. The name column is always shown and takes the space that is left.
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { useI18n } from './i18n.tsx';

export const OPTIONAL_COLUMNS = ['part', 'status', 'version', 'info'] as const;
export type ColumnKey = (typeof OPTIONAL_COLUMNS)[number];

const KEY = 'minivault.columns';
const MIN_WIDTH = 60;
const MAX_WIDTH = 600;

interface Saved {
  hidden: ColumnKey[];
  widths: Partial<Record<ColumnKey, number>>;
}

function load(): Saved {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Saved>;
    const hidden = Array.isArray(v.hidden) ? v.hidden.filter((k): k is ColumnKey => (OPTIONAL_COLUMNS as readonly string[]).includes(k)) : [];
    const widths: Saved['widths'] = {};
    for (const k of OPTIONAL_COLUMNS) {
      const w = v.widths?.[k];
      if (typeof w === 'number' && w >= MIN_WIDTH && w <= MAX_WIDTH) widths[k] = Math.round(w);
    }
    return { hidden, widths };
  } catch {
    return { hidden: [], widths: {} };
  }
}

export function useColumns() {
  const [saved, setSaved] = useState<Saved>(load);
  const update = (next: Saved) => {
    setSaved(next);
    if (!next.hidden.length && !Object.keys(next.widths).length) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify(next));
  };
  return {
    shown: (k: ColumnKey) => !saved.hidden.includes(k),
    /** Columns in the table: the check box, the name and the shown optional ones. */
    count: 2 + OPTIONAL_COLUMNS.filter((k) => !saved.hidden.includes(k)).length,
    width: (k: ColumnKey) => saved.widths[k],
    toggle: (k: ColumnKey) => update({ ...saved, hidden: saved.hidden.includes(k) ? saved.hidden.filter((x) => x !== k) : [...saved.hidden, k] }),
    setWidth: (k: ColumnKey, w: number) => update({ ...saved, widths: { ...saved.widths, [k]: Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, Math.round(w))) } }),
    changed: saved.hidden.length > 0 || Object.keys(saved.widths).length > 0,
    reset: () => update({ hidden: [], widths: {} }),
  };
}
export type Columns = ReturnType<typeof useColumns>;

/** A header cell of an optional column, with a handle on its left edge to drag its width. */
export function ColumnHeader({ k, columns, title, children, onMenu }: {
  k: ColumnKey;
  columns: Columns;
  title?: string;
  children: ReactNode;
  onMenu(e: React.MouseEvent): void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLTableCellElement>(null);
  const w = columns.width(k);
  function startDrag(e: React.PointerEvent) {
    e.preventDefault();
    e.stopPropagation();
    const th = ref.current;
    if (!th) return;
    const startX = e.clientX;
    const startW = th.getBoundingClientRect().width;
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    // The handle is on the left edge, so dragging left makes the column wider.
    const move = (ev: PointerEvent) => {
      th.style.width = `${Math.max(MIN_WIDTH, Math.min(MAX_WIDTH, startW - (ev.clientX - startX)))}px`;
    };
    const up = (ev: PointerEvent) => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      columns.setWidth(k, startW - (ev.clientX - startX));
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
  }
  return (
    <th ref={ref} title={title} style={w ? { width: w } : undefined} className="col-head" onContextMenu={onMenu}>
      <span className="col-resize" role="separator" aria-orientation="vertical" title={t('columns.resize')} onPointerDown={startDrag} onClick={(e) => e.stopPropagation()} />
      {children}
    </th>
  );
}

/** Which optional columns to show, from the button in the list's bar or a right-click on a header. */
export function ColumnsMenu({ columns, at, onClose }: { columns: Columns; at: { x: number; y: number }; onClose(): void }) {
  const { t } = useI18n();
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const away = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && onClose();
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('mousedown', away);
    window.addEventListener('keydown', key);
    window.addEventListener('blur', onClose);
    return () => {
      window.removeEventListener('mousedown', away);
      window.removeEventListener('keydown', key);
      window.removeEventListener('blur', onClose);
    };
  }, [onClose]);
  return (
    <div ref={ref} className="menu ctx columns-menu" role="menu" style={{ left: at.x, top: at.y }}>
      <div className="menu-note muted small">{t('columns.title')}</div>
      {OPTIONAL_COLUMNS.map((k) => (
        <label key={k} className="menu-check" role="menuitemcheckbox" aria-checked={columns.shown(k)}>
          <input type="checkbox" checked={columns.shown(k)} onChange={() => columns.toggle(k)} />
          {t(`col.${k}`)}
        </label>
      ))}
      <button className="sep" disabled={!columns.changed} onClick={() => { columns.reset(); onClose(); }}>{t('columns.reset')}</button>
    </div>
  );
}
