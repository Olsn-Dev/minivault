// Recently opened files (v2, wish 19): the last files this person opened or jumped to in this
// vault, kept only on this computer (localStorage, one list per vault folder).
import { useEffect, useState } from 'react';
import type { FileEntry } from '../core/vault.ts';
import { useI18n } from './i18n.tsx';
import { useWhen } from './Notes.tsx';
import { Thumb } from './Structure.tsx';
import { basename } from './ui.tsx';

export interface RecentFile { path: string; at: string }

const MAX = 12;
const EVENT = 'minivault-recent';
const key = (dir: string) => `minivault.recent.${dir}`;

export function loadRecent(dir: string): RecentFile[] {
  try {
    const v = JSON.parse(localStorage.getItem(key(dir)) ?? '[]');
    return Array.isArray(v) ? v.filter((x) => x && typeof x.path === 'string' && typeof x.at === 'string').slice(0, MAX) : [];
  } catch {
    return [];
  }
}

/** Puts a file first in the list (moving it there when it is already in it). */
export function addRecent(dir: string, path: string): void {
  const list = [{ path, at: new Date().toISOString() }, ...loadRecent(dir).filter((r) => r.path !== path)].slice(0, MAX);
  try {
    localStorage.setItem(key(dir), JSON.stringify(list));
  } catch {
    // Storage full or blocked: the list is only a convenience.
  }
  window.dispatchEvent(new CustomEvent(EVENT, { detail: dir }));
}

/** The vault's recent files that still exist, newest first; updates when one is added. */
export function useRecent(dir: string, byPath: Map<string, FileEntry>): RecentFile[] {
  const [list, setList] = useState(() => loadRecent(dir));
  useEffect(() => {
    setList(loadRecent(dir));
    const on = (e: Event) => (e as CustomEvent<string>).detail === dir && setList(loadRecent(dir));
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, [dir]);
  return byPath.size ? list.filter((r) => byPath.has(r.path)) : list;
}

const folderOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** Preview cards at the top of Overview. */
export function RecentCards({ recent, byPath, onShow, onOpen }: {
  recent: RecentFile[];
  byPath: Map<string, FileEntry>;
  onShow(path: string): void;
  onOpen(path: string): void;
}) {
  const { t } = useI18n();
  const when = useWhen();
  if (!recent.length) return null;
  return (
    <section className="recent-cards" aria-label={t('recent.title')}>
      <h3 className="recent-title">{t('recent.title')}</h3>
      <div className="recent-row">
        {recent.slice(0, 6).map((r) => (
          <div key={r.path} className="recent-card">
            <button className="recent-pic" onClick={() => onShow(r.path)} onDoubleClick={() => onOpen(r.path)} title={t('recent.showHint')}>
              <Thumb file={byPath.get(r.path)} />
            </button>
            <button className="recent-name" onClick={() => onShow(r.path)} title={r.path}>
              <b className="ellipsis">{basename(r.path)}</b>
              <span className="muted small ellipsis">{folderOf(r.path) || '/'}</span>
              <span className="faint small ellipsis">{when(r.at)}</span>
            </button>
          </div>
        ))}
      </div>
    </section>
  );
}

/** A small foldable list in the sidebar. */
export function RecentSide({ recent, onShow }: { recent: RecentFile[]; onShow(path: string): void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(() => localStorage.getItem('minivault.recentSide') !== 'closed');
  if (!recent.length) return null;
  const toggle = () => {
    localStorage.setItem('minivault.recentSide', open ? 'closed' : 'open');
    setOpen(!open);
  };
  return (
    <div className="recent-side">
      <button className="recent-side-head" aria-expanded={open} onClick={toggle}>
        <span className="chev" aria-hidden="true">▸</span> {t('recent.title')}
      </button>
      {open && (
        <ul>
          {recent.slice(0, 5).map((r) => (
            <li key={r.path}>
              <button className="recent-side-item" onClick={() => onShow(r.path)} title={r.path}>
                <span className="ellipsis">{basename(r.path)}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
