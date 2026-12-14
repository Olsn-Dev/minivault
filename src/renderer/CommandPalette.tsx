// Command palette (v2): Cmd+K / Ctrl+K opens a search box for going to a tab, running an action,
// or jumping to a file. Everything it does is also available elsewhere in the window.
import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from './i18n.tsx';
import { basename, useDialogFocus } from './ui.tsx';

export interface PaletteCommand {
  id: string;
  label: string;
  group: string;
  /** Shown dimmed on the right, e.g. the selection it acts on. */
  hint?: string;
  run(): void;
}

/** Score of `text` for `query`: lower is better, null = no match. Words may come in any order. */
function score(text: string, query: string): number | null {
  const t = text.toLowerCase();
  let total = 0;
  for (const w of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const i = t.indexOf(w);
    if (i < 0) return null;
    total += i === 0 || t[i - 1] === ' ' || t[i - 1] === '/' ? i / 100 : i + 10;
  }
  return total;
}

export function CommandPalette({ commands, files, recent = [], onFile, onClose }: {
  commands: PaletteCommand[];
  /** Recently opened files, shown first before anything is typed (wish 19). */
  recent?: string[];
  /** Vault paths that can be jumped to. */
  files: string[];
  onFile(path: string): void;
  onClose(): void;
}) {
  const { t } = useI18n();
  const [q, setQ] = useState('');
  const [at, setAt] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const box = useRef<HTMLDivElement>(null);
  const onKeyDown = useDialogFocus(box);

  const results = useMemo(() => {
    const query = q.trim();
    const asFile = (p: string, group: string): PaletteCommand => ({ id: `${group}:${p}`, label: basename(p), hint: p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '', group, run: () => onFile(p) });
    if (!query) return [...recent.slice(0, 5).map((p) => asFile(p, t('palette.recent'))), ...commands];
    const cmd = commands
      .map((c) => ({ c, s: score(`${c.label} ${c.group}`, query) }))
      .filter((x): x is { c: PaletteCommand; s: number } => x.s !== null)
      .sort((a, b) => a.s - b.s)
      .map((x) => x.c);
    const found = files
      .map((p) => ({ p, s: score(basename(p), query) ?? (score(p, query) === null ? null : 1000) }))
      .filter((x): x is { p: string; s: number } => x.s !== null)
      .sort((a, b) => a.s - b.s || a.p.localeCompare(b.p))
      .slice(0, 30)
      .map(({ p }) => asFile(p, t('palette.files')));
    return [...cmd, ...found];
  }, [q, commands, files, recent]);

  useEffect(() => setAt(0), [q]);
  useEffect(() => {
    list.current?.querySelector<HTMLElement>(`[data-i="${at}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [at]);

  const pick = (c: PaletteCommand | undefined) => {
    if (!c) return;
    onClose();
    c.run();
  };

  let lastGroup = '';
  return (
    <div className="overlay palette-overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="palette" ref={box} tabIndex={-1} onKeyDown={onKeyDown} role="dialog" aria-modal="true" aria-label={t('palette.title')}>
        <input autoFocus type="search" value={q} placeholder={t('palette.placeholder')} aria-label={t('palette.title')}
          role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={results[at] ? `pal-${at}` : undefined}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { e.preventDefault(); setAt((i) => Math.min(i + 1, results.length - 1)); }
            else if (e.key === 'ArrowUp') { e.preventDefault(); setAt((i) => Math.max(i - 1, 0)); }
            else if (e.key === 'Enter') { e.preventDefault(); pick(results[at]); }
            else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
          }} />
        <ul className="palette-list" id="palette-list" role="listbox" ref={list}>
          {results.length === 0 && <li className="palette-empty muted small">{t('palette.nothing')}</li>}
          {results.map((c, i) => {
            const head = c.group !== lastGroup ? <li className="palette-group" role="presentation">{c.group}</li> : null;
            lastGroup = c.group;
            return [
              head,
              <li key={c.id} id={`pal-${i}`} data-i={i} role="option" aria-selected={i === at}
                className={i === at ? 'palette-item on' : 'palette-item'}
                onMouseMove={() => setAt(i)} onClick={() => pick(c)}>
                <span className="grow ellipsis">{c.label}</span>
                {c.hint && <span className="muted small ellipsis palette-hint">{c.hint}</span>}
              </li>,
            ];
          })}
        </ul>
        <div className="palette-foot muted small">{t('palette.keys')}</div>
      </div>
    </div>
  );
}
