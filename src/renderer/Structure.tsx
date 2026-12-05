// The Structure tab: every top assembly as a tree of sub-assemblies, parts and drawings,
// read from the SolidWorks files themselves. Selection is shared with the Files tab, so
// the normal buttons (check out, check in, release …) work on what is selected here.
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { FileEntry } from '../core/vault.ts';
import type { StructureIndex, StructureChild } from '../core/structure.ts';
import { billOfMaterials, descendants } from '../core/structure.ts';
import { mv } from './api.ts';
import { useI18n } from './i18n.tsx';
import { basename } from './ui.tsx';

// ----- Preview pictures -----

const previews = new Map<string, Promise<string | null>>();
/** Pictures already loaded, so a row that is drawn again shows its picture at once. */
const loaded = new Map<string, string | null>();

/** Forget loaded pictures (after files have changed). */
export function clearPreviews(): void {
  previews.clear();
  loaded.clear();
}

function loadPreview(path: string, size: number): Promise<string | null> {
  const key = `${size}|${path}`;
  let p = previews.get(key);
  if (!p) {
    p = mv.preview(path, size).then((r) => (r.ok ? r.value : null)).catch(() => null);
    p.then((u) => loaded.set(key, u));
    previews.set(key, p);
  }
  return p;
}

/** A small preview of a SolidWorks file; click it to see it large. */
export function Thumb({ file, onShow }: { file: FileEntry | undefined; onShow?(path: string): void }) {
  const can = Boolean(file?.inWorkspace && /\.(sldprt|sldasm|slddrw)$/i.test(file.path));
  const [url, setUrl] = useState<string | null>(() => (file ? loaded.get(`96|${file.path}`) ?? null : null));
  useEffect(() => {
    if (!can || !file) return setUrl(null);
    let live = true;
    loadPreview(file.path, 96).then((u) => live && setUrl(u));
    return () => {
      live = false;
    };
  }, [file?.path, file?.modified, file?.newerOnServer, can]);
  if (!url) return <span className="thumb none" aria-hidden="true" />;
  return (
    <img className="thumb" src={url} alt="" onClick={(e) => { e.stopPropagation(); onShow?.(file!.path); }} />
  );
}

/** The large preview shown in a dialog. */
export function BigPreview({ path }: { path: string }) {
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    loadPreview(path, 720).then(setUrl);
  }, [path]);
  if (url === undefined) return <div className="empty"><span className="spinner" /></div>;
  return url ? <img className="big-preview" src={url} alt={basename(path)} /> : null;
}

// ----- The tree -----

const TYPE: Record<string, string> = { assembly: 'ASM', part: 'PRT', drawing: 'DRW' };

interface Props {
  index: StructureIndex | null;
  byPath: Map<string, FileEntry>;
  selected: Set<string>;
  filter: string;
  onToggle(path: string, additive: boolean): void;
  onSelectMany(paths: string[]): void;
  onOpen(path: string): void;
  onOpenMany(paths: string[]): void;
  onBom(root: string): void;
  onPreview(path: string): void;
  status(f: FileEntry): ReactNode;
}

export function StructureTab(props: Props) {
  const { t } = useI18n();
  const { index, byPath, selected, filter } = props;
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [looseOpen, setLooseOpen] = useState(false);

  const q = filter.trim().toLowerCase();
  /** Does this file, or anything below it, match the filter? */
  const matches = useMemo(() => {
    const memo = new Map<string, boolean>();
    const test = (p: string, seen: Set<string>): boolean => {
      if (!q) return true;
      if (memo.has(p)) return memo.get(p)!;
      const node = index?.nodes[p];
      const own = basename(p).toLowerCase().includes(q);
      const below = (node?.children ?? []).some((c) =>
        c.path ? !seen.has(c.path) && test(c.path, new Set([...seen, c.path])) : c.name.toLowerCase().includes(q),
      ) || (index?.drawings[p] ?? []).some((d) => basename(d).toLowerCase().includes(q));
      memo.set(p, own || below);
      return own || below;
    };
    return (p: string) => test(p, new Set([p]));
  }, [index, q]);

  if (!index) return <div className="empty"><span className="spinner" /> {t('structure.loading')}</div>;

  const single = selected.size === 1 ? [...selected][0] : null;
  const singleNode = single ? index.nodes[single] : undefined;
  const loose = Object.values(index.nodes)
    .filter((n) => n.kind === 'part' && !index.usedIn[n.path]?.length)
    .map((n) => n.path)
    .filter(matches)
    .sort((a, b) => basename(a).localeCompare(basename(b)));
  const roots = index.roots.filter(matches);

  const toggleOpen = (key: string) =>
    setCollapsed((s) => {
      const n = new Set(s);
      if (n.has(key)) n.delete(key);
      else n.add(key);
      return n;
    });
  const allKeys = () => {
    const keys = new Set<string>();
    const walk = (p: string, key: string, seen: Set<string>) => {
      const node = index.nodes[p];
      if (!node || (!node.children.length && !(index.drawings[p] ?? []).length)) return;
      keys.add(key);
      node.children.forEach((c, i) => c.path && !seen.has(c.path) && walk(c.path, `${key}/${i}`, new Set([...seen, c.path])));
    };
    for (const r of index.roots) walk(r, r, new Set([r]));
    return keys;
  };

  function row({ child, path, depth, rowKey, seen }: { child?: StructureChild; path: string | null; depth: number; rowKey: string; seen: Set<string> }): ReactNode {
    const f = path ? byPath.get(path) : undefined;
    const node = path ? index!.nodes[path] : undefined;
    const kind = node?.kind ?? child?.kind ?? 'part';
    const drawings = path && kind !== 'drawing' ? (index!.drawings[path] ?? []).filter((d) => !q || matches(d) || matches(path)) : [];
    const kids = (node?.children ?? []).filter((c) => kind === 'assembly' && (c.path ? !seen.has(c.path) && matches(c.path) : !q || c.name.toLowerCase().includes(q)));
    const hasKids = kids.length > 0 || drawings.length > 0;
    const open = !collapsed.has(rowKey) || Boolean(q);
    const stale = path ? index!.staleDrawings[path] : undefined;
    const isSel = path ? selected.has(path) : false;
    return (
      <Fragment key={rowKey}>
        <tr
          className={`file ${isSel ? 'selected' : ''} ${!path ? 'missing' : ''}`}
          onClick={(e) => path && props.onToggle(path, e.ctrlKey || e.metaKey || e.shiftKey)}
          onDoubleClick={() => f?.inWorkspace && props.onOpen(f.path)}
        >
          <td className="check" onClick={(e) => e.stopPropagation()}>
            {path && <input type="checkbox" checked={isSel} onChange={() => props.onToggle(path, true)} aria-label={path} />}
          </td>
          <td>
            <div className="tree-name" style={{ paddingLeft: depth * 22 }}>
              {hasKids
                ? <button className="twisty" onClick={(e) => { e.stopPropagation(); toggleOpen(rowKey); }} aria-label={open ? t('structure.collapseAll') : t('structure.expandAll')}>{open ? '▾' : '▸'}</button>
                : <span className="twisty" />}
              <Thumb file={f} onShow={props.onPreview} />
              <span className="type">{TYPE[kind]}</span>
              <span className="name" title={path ?? child?.name}>{path ? basename(path) : child?.name}</span>
              {child && child.quantity > 1 && <span className="qty">×{child.quantity}</span>}
            </div>
          </td>
          <td>{f ? props.status(f) : null}</td>
          <td>{f?.revision ? <span className="rev">{f.revision}</span> : <span className="muted">–</span>}</td>
          <td>
            {!path && <span className="tag bad">{t('structure.missing')}</span>}
            {node?.state === 'notDownloaded' && kind === 'assembly' && <span className="tag">{t('structure.notDownloaded')}</span>}
            {node?.state === 'unreadable' && kind !== 'part' && <span className="tag">{t('structure.unreadable')}</span>}
            {child?.ambiguous && <span className="tag info" title={child.name}>{t('structure.ambiguous')}</span>}
            {f?.revision && f.changedSinceRevision && <span className="tag warn">{t('tag.changedSinceRev', { revision: f.revision })}</span>}
            {stale && <span className="tag warn" title={stale.join('\n')}>{t('structure.drawingStale')}</span>}
            {f?.inWorkspace && <button className="small-btn" onClick={(e) => { e.stopPropagation(); props.onOpen(f.path); }}>{t('structure.open')}</button>}
          </td>
        </tr>
        {open && kids.map((c, i) => row({ child: c, path: c.path, depth: depth + 1, rowKey: `${rowKey}/${i}`, seen: c.path ? new Set([...seen, c.path]) : seen }))}
        {open && drawings.map((d) => row({ path: d, depth: depth + 1, rowKey: `${rowKey}/drw/${d}`, seen }))}
      </Fragment>
    );
  }

  const asm = singleNode?.kind === 'assembly' ? single! : null;
  const below = asm ? descendants(index, asm) : [];
  const bom = asm ? billOfMaterials(index, asm) : [];
  const missing = asm ? new Set(bom.filter((r) => !r.path).map((r) => r.name.toLowerCase())).size : 0;
  const parents = single ? index.usedIn[single] ?? [] : [];

  return (
    <div className="structure">
      <div className="structure-bar">
        {single ? (
          <span className="grow small">
            <b>{basename(single)}</b>
            {asm && <> · {t('structure.summary', { files: below.length, total: bom.filter((r) => r.kind === 'part').reduce((s, r) => s + r.total, 0) })}</>}
            {missing > 0 && <span className="danger-text"> · {t('structure.missingCount', { count: missing })}</span>}
            {singleNode && singleNode.kind !== 'drawing' && (
              <span className="muted">
                {' · '}
                {parents.length ? <>{t('structure.usedIn')} {parents.map((p, i) => (
                  <Fragment key={p}>{i > 0 && ', '}<button className="link" onClick={() => props.onToggle(p, false)}>{basename(p)}</button></Fragment>
                ))}</> : t('structure.usedInNone')}
              </span>
            )}
          </span>
        ) : <span className="grow muted small">{t('structure.hint')}</span>}
        {asm && <button onClick={() => props.onOpenMany([asm, ...below].filter((p) => byPath.get(p)?.inWorkspace))}>{t('structure.openAll')}</button>}
        {asm && <button onClick={() => props.onSelectMany([asm, ...below].filter((p) => byPath.has(p)))}>{t('structure.selectAll')}</button>}
        {asm && <button onClick={() => props.onBom(asm)}>{t('structure.bom')}</button>}
        <button onClick={() => setCollapsed(collapsed.size ? new Set() : allKeys())}>{collapsed.size ? t('structure.expandAll') : t('structure.collapseAll')}</button>
      </div>
      {roots.length === 0 && loose.length === 0 ? (
        <div className="empty">{t('structure.empty')}</div>
      ) : (
        <table>
          <tbody>
            {roots.length > 0 && <tr className="folder"><td colSpan={5}><div className="row"><span>{t('structure.roots')}</span></div></td></tr>}
            {roots.map((r) => row({ path: r, depth: 0, rowKey: r, seen: new Set([r]) }))}
            {loose.length > 0 && (
              <tr className="folder clickable" onClick={() => setLooseOpen(!looseOpen)}>
                <td colSpan={5}><div className="row"><span>{looseOpen || q ? '▾' : '▸'} {t('structure.loose')} ({loose.length})</span></div></td>
              </tr>
            )}
            {(looseOpen || q) && loose.map((p) => row({ path: p, depth: 0, rowKey: `loose/${p}`, seen: new Set([p]) }))}
          </tbody>
        </table>
      )}
    </div>
  );
}
