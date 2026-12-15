// The Structure tab: every top assembly as a tree of sub-assemblies, parts and drawings,
// read from the SolidWorks files themselves. Selection is shared with the Files tab, so
// the normal buttons (check out, check in, release …) work on what is selected here.
//
// Order under an assembly: its drawings, then sub-assemblies, then parts. A drawing is shown
// once, under the highest model it shows (a drawing of an assembly also shows its parts; those
// only get a small DRW tag). Only the top level is open at first; what you open is remembered.
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import type { FileEntry } from '../core/vault.ts';
import type { StructureIndex, StructureChild } from '../core/structure.ts';
import { billOfMaterials, descendants, drawingHomes } from '../core/structure.ts';
import { description, partNumber, versionLabel } from '../core/labels.ts';
import { mv } from './api.ts';
import { useI18n } from './i18n.tsx';
import { EmptyState, Modal, Skeleton, StickyBar, basename } from './ui.tsx';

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
/** A short kind for a file without a picture: ASM, PRT, DRW, STEP, DXF and so on. */
export function fileKind(path: string): string {
  const ext = path.toLowerCase().match(/\.([a-z0-9]{1,6})$/)?.[1];
  if (!ext) return '';
  const named: Record<string, string> = { sldasm: 'ASM', sldprt: 'PRT', slddrw: 'DRW', stp: 'STEP', step: 'STEP', igs: 'IGES', iges: 'IGES', x_t: 'X_T', jpeg: 'JPG' };
  return named[ext] ?? ext.slice(0, 4).toUpperCase();
}

export function Thumb({ file, onShow }: { file: FileEntry | undefined; onShow?(path: string): void }) {
  // Files that are not downloaded may still have a shared summary with a picture.
  const can = Boolean(file && (file.inWorkspace || file.tracked) && /\.(sldprt|sldasm|slddrw)$/i.test(file.path));
  const [url, setUrl] = useState<string | null>(() => (file ? loaded.get(`96|${file.path}`) ?? null : null));
  useEffect(() => {
    if (!can || !file) return setUrl(null);
    let live = true;
    loadPreview(file.path, 96).then((u) => live && setUrl(u));
    return () => {
      live = false;
    };
  }, [file?.path, file?.modified, file?.newerOnServer, can]);
  // Resting the pointer on the picture shows it larger beside it, after a short pause so that
  // moving across the list does not flash pictures.
  const [peek, setPeek] = useState<{ url: string; x: number; y: number; below: boolean } | null>(null);
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);
  if (!url) {
    const k = fileKind(file?.path ?? '');
    return k ? <span className="thumb kind-tile" data-kind={k.toLowerCase()} aria-hidden="true">{k}</span> : <span className="thumb none" aria-hidden="true" />;
  }
  const enter = (e: React.MouseEvent<HTMLImageElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    window.clearTimeout(timer.current);
    timer.current = window.setTimeout(async () => {
      const big = (await loadPreview(file!.path, PEEK)) ?? url;
      const below = r.top < PEEK * 0.75 + 16; // near the top: show it under the picture instead
      const x = Math.min(r.right + 10, window.innerWidth - PEEK - 12);
      const y = below ? r.bottom + 8 : Math.max(8, Math.min(r.top + r.height / 2 - (PEEK * 0.75) / 2, window.innerHeight - PEEK * 0.75 - 8));
      setPeek({ url: big, x: below ? Math.min(r.left, window.innerWidth - PEEK - 12) : x, y, below });
    }, 350);
  };
  const leave = () => {
    window.clearTimeout(timer.current);
    setPeek(null);
  };
  return (
    <>
      <img className="thumb" src={url} alt="" onMouseEnter={enter} onMouseLeave={leave}
        onClick={(e) => { e.stopPropagation(); leave(); onShow?.(file!.path); }} />
      {peek && createPortal(<img className="thumb-peek" src={peek.url} alt="" style={{ left: peek.x, top: peek.y }} />, document.body)}
    </>
  );
}

/** Width of the larger picture shown when the pointer rests on a small one. */
const PEEK = 280;

/** The large preview shown in a dialog. */
/**
 * A PDF in the vault, shown by the window's own PDF viewer (wish 4). The file comes as base64 and
 * is shown from a blob address, so nothing is written anywhere.
 */
export function PdfPreview({ path }: { path: string }) {
  const { t } = useI18n();
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let live = true;
    let made: string | null = null;
    // v2: the window loads the PDF straight from the core (no base64 through the API).
    if (window.minivaultPdf) {
      setUrl(window.minivaultPdf.url(path));
      return;
    }
    setUrl(undefined);
    void mv.pdfData(path).then((r) => {
      if (!live) return;
      if (!r.ok || !r.value) return setUrl(null);
      const bin = atob(r.value);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      made = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
      setUrl(made);
    });
    return () => {
      live = false;
      if (made) URL.revokeObjectURL(made);
    };
  }, [path]);
  if (url === undefined) return <div className="pdf-frame loading"><span className="spinner" /></div>;
  if (!url) return <EmptyState icon="file" text={t('pdf.cannotShow')} />;
  return <iframe className="pdf-frame" src={url} title={basename(path)} />;
}

export function BigPreview({ path }: { path: string }) {
  const [url, setUrl] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    loadPreview(path, 720).then(setUrl);
  }, [path]);
  if (url === undefined) return <div className="empty"><span className="spinner" /></div>;
  return url ? <img className="big-preview" src={url} alt={basename(path)} /> : null;
}

// ----- The tree -----

type View = 'list' | 'columns' | 'map';
const TYPE: Record<string, string> = { assembly: 'ASM', part: 'PRT', drawing: 'DRW' };
const ORDER: Record<string, number> = { drawing: 0, assembly: 1, part: 2 };

function readOpen(key: string): Record<string, boolean> {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? '{}') as unknown;
    return v && typeof v === 'object' ? (v as Record<string, boolean>) : {};
  } catch {
    return {};
  }
}

interface Props {
  index: StructureIndex | null;
  byPath: Map<string, FileEntry>;
  selected: Set<string>;
  filter: string;
  onToggle(path: string, additive: boolean): void;
  /** Right-click on a file. */
  onContext?(path: string, e: React.MouseEvent): void;
  onSelectMany(paths: string[]): void;
  onOpen(path: string): void;
  onOpenMany(paths: string[]): void;
  onBom(root: string): void;
  onPreview(path: string): void;
  status(f: FileEntry): ReactNode;
  /** Where to remember which rows are open (one per vault). */
  storageKey: string;
  /** Shows a file under an assembly in MiniVault only. Resolves to true when it worked. */
  onLink(assembly: string, path: string, quantity: number): Promise<boolean>;
  onUnlink(id: string): void;
  onIgnore(assembly: string, name: string): void;
  onUnignore(id: string): void;
  /** "Did you mean …?": shows `path` in place of the missing `name` in the assembly. */
  onUseSuggestion(assembly: string, name: string, path: string, quantity: number): void;
  /** Gets the latest version of these files (left out when that is not possible). */
  onGetLatest?(paths: string[]): void;
  /** Starred files: shown first among the top assemblies, with a star. */
  favorites?: Set<string>;
}

/** Picks the assembly to show a file under, and how many. */
function AddToDialog({ index, path, onClose, onAdd }: { index: StructureIndex; path: string; onClose(): void; onAdd(assembly: string, qty: number): Promise<boolean> }) {
  const { t } = useI18n();
  // Not the file itself, and nothing inside it (that would make a loop).
  const inside = new Set(descendants(index, path));
  const choices = Object.values(index.nodes)
    .filter((n) => n.kind === 'assembly' && n.path !== path && !inside.has(n.path))
    .map((n) => n.path)
    .sort((a, b) => basename(a).localeCompare(basename(b), undefined, { numeric: true }));
  const [assembly, setAssembly] = useState(choices[0] ?? '');
  const [qty, setQty] = useState(1);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title={t('structure.addToTitle', { name: basename(path) })} onClose={onClose}
      footer={<>
        <button onClick={onClose}>{t('common.cancel')}</button>
        <button className="primary" disabled={!assembly || busy || qty < 1} onClick={async () => {
          setBusy(true);
          if (await onAdd(assembly, qty)) onClose();
          setBusy(false);
        }}>{busy ? <span className="spinner" /> : t('structure.addToButton')}</button>
      </>}>
      <p className="muted small">{t('structure.addToText')}</p>
      <div className="stack" style={{ gap: 8 }}>
        <label className="stack" style={{ gap: 4 }}>
          <span className="small">{t('structure.addToAssembly')}</span>
          <select value={assembly} onChange={(e) => setAssembly(e.target.value)}>
            {choices.map((c) => <option key={c} value={c}>{basename(c)}{c.includes('/') ? `  (${c.slice(0, c.lastIndexOf('/'))})` : ''}</option>)}
          </select>
        </label>
        <label className="stack" style={{ gap: 4 }}>
          <span className="small">{t('structure.addToQty')}</span>
          <input type="number" min={1} max={9999} value={qty} onChange={(e) => setQty(Math.max(1, Number(e.target.value) || 1))} style={{ width: 100 }} />
        </label>
      </div>
    </Modal>
  );
}

export function StructureTab(props: Props) {
  const { t } = useI18n();
  const { index, byPath, selected, filter } = props;
  const openKey = `minivault.structureOpen.${props.storageKey}`;
  const [openRows, setOpenRows] = useState<Record<string, boolean>>(() => readOpen(openKey));
  useEffect(() => setOpenRows(readOpen(openKey)), [openKey]);
  const saveOpen = (next: Record<string, boolean>) => {
    setOpenRows(next);
    try {
      localStorage.setItem(openKey, JSON.stringify(next));
    } catch {
      // full: not remembered then
    }
  };
  const homes = useMemo(() => (index ? drawingHomes(index) : new Map<string, Set<string>>()), [index]);
  const [looseOpen, setLooseOpen] = useState(false);
  const [showIgnored, setShowIgnored] = useState(false);
  const [addFor, setAddFor] = useState<string | null>(null);
  // List (the table), Columns (Miller columns as in Finder, wish 20) or Map (a mind map of each
  // top assembly, wish 5); remembered.
  const [view, setViewState] = useState<View>(() => {
    const v = localStorage.getItem('minivault.structureView');
    return v === 'map' || v === 'columns' ? v : 'list';
  });
  // The path chosen in each column (Columns view): trail[0] in the first column, and so on.
  const [trail, setTrail] = useState<string[]>([]);
  const colsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Keep the newest column in sight.
    const el = colsRef.current;
    if (el) el.scrollTo({ left: el.scrollWidth, behavior: 'smooth' });
  }, [trail.length]);
  const setView = (v: View) => {
    setViewState(v);
    try { localStorage.setItem('minivault.structureView', v); } catch { /* not remembered */ }
  };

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

  if (!index) return <><p className="sk-caption muted small">{t('structure.loading')}</p><Skeleton rows={8} /></>;

  const single = selected.size === 1 ? [...selected][0] : null;
  const singleNode = single ? index.nodes[single] : undefined;
  const loose = Object.values(index.nodes)
    .filter((n) => n.kind === 'part' && !index.usedIn[n.path]?.length)
    .map((n) => n.path)
    .filter(matches)
    .sort((a, b) => basename(a).localeCompare(basename(b)));
  const fav = props.favorites ?? new Set<string>();
  // Starred top assemblies first, the rest in their usual order.
  const roots = index.roots.filter(matches).sort((a, b) => Number(fav.has(b)) - Number(fav.has(a)));

  const isOpen = (key: string, depth: number) => openRows[key] ?? depth === 0;
  const toggleOpen = (key: string, depth: number) => saveOpen({ ...openRows, [key]: !isOpen(key, depth) });
  /** Drawings shown under this model, and the other drawings it appears in (shown as a tag). */
  const drawingsOf = (p: string) => {
    const all = index.drawings[p] ?? [];
    return { here: all.filter((d) => homes.get(d)?.has(p)), elsewhere: all.filter((d) => !homes.get(d)?.has(p)) };
  };
  const sortedKids = (p: string) =>
    [...(index.nodes[p]?.children ?? [])].sort((a, b) =>
      (ORDER[a.kind] ?? 3) - (ORDER[b.kind] ?? 3) || basename(a.path ?? a.name).localeCompare(basename(b.path ?? b.name), undefined, { numeric: true }));
  const allKeys = () => {
    const keys: string[] = [];
    const walk = (p: string, key: string, seen: Set<string>) => {
      const node = index.nodes[p];
      if (!node || node.kind === 'drawing') return;
      const kids = node.kind === 'assembly' ? sortedKids(p).filter((c) => c.kind !== 'drawing') : [];
      if (!kids.length && !drawingsOf(p).here.length) return;
      keys.push(key);
      for (const c of kids) if (c.path && !seen.has(c.path)) walk(c.path, `${key}/${c.path}`, new Set([...seen, c.path]));
    };
    for (const r of index.roots) walk(r, r, new Set([r]));
    return keys;
  };
  const keysNow = allKeys();
  const everythingOpen = keysNow.length > 0 && keysNow.every((k) => isOpen(k, k.includes('/') ? 1 : 0));

  /**
   * One row and, when open, the rows below it. `guides` says for each level above whether its
   * tree line continues past this row; `last` = the last row under its parent.
   */
  const indent = (depth: number, guides: boolean[], last: boolean) => <>
    {guides.map((g, i) => <span key={i} className={g ? 'tg cont' : 'tg'} aria-hidden="true" />)}
    {depth > 0 && <span className={last ? 'tg elbow end' : 'tg elbow'} aria-hidden="true" />}
  </>;

  /** A missing file the team chose to ignore (shown only with "Show ignored"). */
  function ignoredRow(g: { id: string; name: string }, depth: number, rowKey: string, guides: boolean[], last: boolean): ReactNode {
    return (
      <tr key={rowKey} className="file ignored">
        <td className="check" />
        <td className="tree">
          <div className="tree-name">
            {indent(depth, guides, last)}
            <span className="twisty" />
            <span className="thumb none" aria-hidden="true" />
            <span className="type">{TYPE[g.name.toLowerCase().endsWith('.sldasm') ? 'assembly' : 'part']}</span>
            <span className="name">{g.name}</span>
          </div>
        </td>
        <td colSpan={5} />
        <td>
          <span className="tag">{t('structure.ignored')}</span>
          <button className="small-btn" onClick={(e) => { e.stopPropagation(); props.onUnignore(g.id); }}>{t('structure.unignore')}</button>
        </td>
      </tr>
    );
  }

  function row({ child, path, depth, rowKey, seen, guides = [], last = true, parent }: {
    child?: StructureChild; path: string | null; depth: number; rowKey: string; seen: Set<string>; guides?: boolean[]; last?: boolean; parent?: string;
  }): ReactNode {
    const f = path ? byPath.get(path) : undefined;
    const node = path ? index!.nodes[path] : undefined;
    const kind = node?.kind ?? child?.kind ?? 'part';
    const dw = path && kind !== 'drawing' ? drawingsOf(path) : { here: [], elsewhere: [] };
    const drawings = dw.here.filter((d) => !q || matches(d) || matches(path!));
    const kids = (path && kind === 'assembly' ? sortedKids(path) : [])
      .filter((c) => c.kind !== 'drawing' && (c.path ? !seen.has(c.path) && matches(c.path) : !q || c.name.toLowerCase().includes(q)));
    const hasKids = kids.length > 0 || drawings.length > 0;
    const open = isOpen(rowKey, depth) || Boolean(q);
    const stale = path ? index!.staleDrawings[path] : undefined;
    const isSel = path ? selected.has(path) : false;
    const props_ = node?.properties;
    const ignoredHere = showIgnored && path && kind === 'assembly' ? node?.ignored ?? [] : [];
    const below = [
      ...drawings.map((d) => ({ path: d as string | null, child: undefined as StructureChild | undefined, key: `${rowKey}/drw/${d}`, seen, ignored: undefined as { id: string; name: string } | undefined })),
      ...kids.map((c) => ({ path: c.path, child: c as StructureChild | undefined, key: `${rowKey}/${c.path ?? c.name}`, seen: c.path ? new Set([...seen, c.path]) : seen, ignored: undefined })),
      ...ignoredHere.map((g) => ({ path: null, child: undefined, key: `${rowKey}/ignored/${g.id}`, seen, ignored: g })),
    ];
    const hasBelow = hasKids || ignoredHere.length > 0;
    const childGuides = depth === 0 ? [] : [...guides, !last];
    // What a closed assembly holds, e.g. "2 ASM · 9 PRT · 1 DRW".
    const count = (k: string) => kids.filter((c) => c.kind === k).length;
    const summary = [[count('assembly'), 'ASM'], [count('part'), 'PRT'], [drawings.length, 'DRW']]
      .filter(([n]) => (n as number) > 0).map(([n, k]) => `${n} ${k}`).join(' · ');
    return (
      <Fragment key={rowKey}>
        <tr
          className={`file ${isSel ? 'selected' : ''} ${!path ? 'missing' : ''}`}
          onClick={(e) => path && props.onToggle(path, e.ctrlKey || e.metaKey || e.shiftKey)}
          onDoubleClick={() => f?.inWorkspace && props.onOpen(f.path)}
          onContextMenu={(e) => { if (path && f) props.onContext?.(path, e); }}
        >
          <td className="check" onClick={(e) => e.stopPropagation()}>
            {path && <input type="checkbox" checked={isSel} onChange={() => props.onToggle(path, true)} aria-label={path} />}
          </td>
          <td className="tree">
            <div className="tree-name">
              {indent(depth, guides, last)}
              {hasBelow
                ? <button className="twisty" onClick={(e) => { e.stopPropagation(); toggleOpen(rowKey, depth); }} aria-label={open ? t('structure.collapseAll') : t('structure.expandAll')}>{open ? '▾' : '▸'}</button>
                : <span className="twisty" />}
              <Thumb file={f} onShow={props.onPreview} />
              <span className="type">{TYPE[kind]}</span>
              {path && fav.has(path) && <span className="star on" aria-label={t('fav.title')}>★</span>}
              <span className="name" title={path ?? child?.name}>{path ? basename(path) : child?.name}</span>
              {hasKids && !open && summary && <span className="tree-count">{summary}</span>}
              {dw.elsewhere.length > 0 && (
                <button className="drw-tag" title={`${t('structure.inDrawing')}\n${dw.elsewhere.map(basename).join('\n')}`}
                  onClick={(e) => { e.stopPropagation(); props.onToggle(dw.elsewhere[0], false); }}>DRW</button>
              )}
            </div>
          </td>
          <td className="part-no">{partNumber(props_) ?? ''}</td>
          <td className="desc" title={description(props_) ?? ''}>{description(props_) ?? ''}</td>
          <td className="num">{child && kind !== 'drawing' ? child.quantity : ''}</td>
          <td>{f ? props.status(f) : null}</td>
          <td>{f?.tracked && f.version !== undefined
            ? <span className={f.revision && f.version === 0 ? 'rev' : 'rev work'}>{versionLabel(f.revision, f.version)}</span>
            : f?.revision ? <span className="rev">{f.revision}</span> : <span className="muted">–</span>}</td>
          <td>
            {!path && (child?.outdated
              ? <span className="tag warn" title={t('structure.outdatedHint')}>{t('structure.outdated')}</span>
              : <span className="tag bad">{t('structure.missing')}</span>)}
            {!path && child?.suggestion && (
              parent && index!.nodes[parent]?.kind === 'assembly'
                ? <button className="small-btn" title={child.suggestion} onClick={(e) => { e.stopPropagation(); props.onUseSuggestion(parent, child.name, child.suggestion!, child.quantity); }}>
                    {t('structure.didYouMean', { name: basename(child.suggestion) })}
                  </button>
                : <span className="small muted" title={child.suggestion}>{t('structure.probably', { name: basename(child.suggestion) })}</span>
            )}
            {!path && parent && child && index!.nodes[parent]?.kind === 'assembly' && (
              <button className="small-btn" title={t('structure.ignoreHint')} onClick={(e) => { e.stopPropagation(); props.onIgnore(parent, child.name); }}>{t('structure.ignore')}</button>
            )}
            {child?.link && <>
              <span className="tag info" title={t('structure.addedHint')}>{t('structure.added')}</span>
              <button className="small-btn" onClick={(e) => { e.stopPropagation(); props.onUnlink(child.link!); }}>{t('structure.removeLink')}</button>
            </>}
            {node?.state === 'notDownloaded' && kind === 'assembly' && <span className="tag">{t('structure.notDownloaded')}</span>}
            {node?.state === 'unreadable' && kind !== 'part' && <span className="tag">{t('structure.unreadable')}</span>}
            {child?.ambiguous && <span className="tag info" title={child.name}>{t('structure.ambiguous')}</span>}
            {f?.revision && f.changedSinceRevision && <span className="tag warn">{t('tag.changedSinceRev', { revision: f.revision })}</span>}
            {stale && <span className="tag warn" title={stale.join('\n')}>{t('structure.drawingStale')}</span>}
            {f?.inWorkspace && <button className="small-btn" onClick={(e) => { e.stopPropagation(); props.onOpen(f.path); }}>{t('structure.open')}</button>}
          </td>
        </tr>
        {open && below.map((b, i) => (b.ignored
          ? ignoredRow(b.ignored, depth + 1, b.key, childGuides, i === below.length - 1)
          : row({ child: b.child, path: b.path, depth: depth + 1, rowKey: b.key, seen: b.seen, guides: childGuides, last: i === below.length - 1, parent: path ?? undefined })))}
      </Fragment>
    );
  }

  /** The colour of a file's state on a map card: the same colours as the state pills. */
  const tone = (f: FileEntry | undefined) => !f ? 'missing'
    : f.lockState === 'locked-by-me' ? 'mine'
    : f.lockState === 'locked-by-other' ? 'other'
    : f.newerOnServer ? 'newer'
    : f.tracked ? 'fine' : 'local';

  /** One card on the map and, when open, the cards it holds to its right. */
  function mapNode({ child, path, depth, key, seen }: { child?: StructureChild; path: string | null; depth: number; key: string; seen: Set<string> }): ReactNode {
    const f = path ? byPath.get(path) : undefined;
    const node = path ? index!.nodes[path] : undefined;
    const kind = node?.kind ?? child?.kind ?? 'part';
    const kids = (path && kind === 'assembly' ? sortedKids(path) : [])
      .filter((c) => c.kind !== 'drawing' && (c.path ? !seen.has(c.path) && matches(c.path) : !q || c.name.toLowerCase().includes(q)));
    const drawings = path && kind !== 'drawing' ? drawingsOf(path).here : [];
    const open = kids.length > 0 && (isOpen(key, depth) || Boolean(q));
    const isSel = path ? selected.has(path) : false;
    const name = path ? basename(path) : child?.name ?? '';
    const state = tone(f);
    return (
      <div className="mm-branch" key={key}>
        <div className="mm-row">
          <div role="button" tabIndex={0} aria-pressed={isSel}
            className={`mm-card ${kind}${isSel ? ' selected' : ''}${!path ? ' missing' : ''}`}
            title={path ?? child?.name}
            onClick={(e) => path && props.onToggle(path, e.ctrlKey || e.metaKey || e.shiftKey)}
            onKeyDown={(e) => { if ((e.key === 'Enter' || e.key === ' ') && path) { e.preventDefault(); props.onToggle(path, false); } }}
            onDoubleClick={() => f?.inWorkspace && props.onOpen(f.path)}
            onContextMenu={(e) => { if (path && f) props.onContext?.(path, e); }}>
            <Thumb file={f} onShow={props.onPreview} />
            <span className="mm-text">
              <span className="mm-name">{path && fav.has(path) && <span className="star on" aria-hidden="true">★ </span>}{name}</span>
              <span className="mm-meta">
                <span className="type">{TYPE[kind]}</span>
                {partNumber(node?.properties) && <span>{partNumber(node?.properties)}</span>}
                {drawings.length > 0 && <span className="drw-tag" title={drawings.map(basename).join('\n')}>DRW</span>}
              </span>
            </span>
            {child && child.quantity > 1 && <span className="mm-qty">×{child.quantity}</span>}
            <span className={`mm-state ${state}`} title={!path ? t('structure.missing') : undefined} aria-hidden="true" />
          </div>
          {kids.length > 0 && (
            <button className="mm-toggle" onClick={() => toggleOpen(key, depth)}
              aria-expanded={open} aria-label={open ? t('structure.collapseAll') : t('structure.expandAll')}>
              {open ? '−' : kids.length}
            </button>
          )}
        </div>
        {open && (
          <div className="mm-kids">
            {kids.map((c) => mapNode({ child: c, path: c.path, depth: depth + 1, key: `${key}/${c.path ?? c.name}`, seen: c.path ? new Set([...seen, c.path]) : seen }))}
          </div>
        )}
      </div>
    );
  }

  /** What a column under `p` holds: its drawings first, then sub-assemblies and parts. */
  type ColItem = { path: string | null; child?: StructureChild; key: string };
  const columnOf = (p: string, seen: Set<string>): ColItem[] => {
    const node = index!.nodes[p];
    if (!node || node.kind === 'drawing') return [];
    const drawings = drawingsOf(p).here.filter((d) => !q || matches(d) || matches(p));
    const kids = node.kind === 'assembly' ? sortedKids(p).filter((c) => c.kind !== 'drawing' && (c.path ? !seen.has(c.path) && matches(c.path) : !q || c.name.toLowerCase().includes(q))) : [];
    return [
      ...drawings.map((d) => ({ path: d, key: `drw/${d}` })),
      ...kids.map((c) => ({ path: c.path, child: c, key: c.path ?? `missing/${c.name}` })),
    ];
  };

  /** Miller columns: the top assemblies (and loose parts), then what the chosen one holds, and so on. */
  function columns(): ReactNode {
    const cols: { items: ColItem[]; chosen: string | undefined }[] = [];
    const first: ColItem[] = [...roots.map((r) => ({ path: r, key: r })), ...loose.map((p) => ({ path: p, key: `loose/${p}` }))];
    cols.push({ items: first, chosen: trail[0] });
    const seen = new Set<string>();
    let last: string | undefined;
    for (let i = 0; i < trail.length; i++) {
      const p = trail[i];
      if (!cols[i].items.some((it) => it.path === p)) break;
      last = p;
      seen.add(p);
      const next = columnOf(p, seen);
      if (!next.length) break;
      cols.push({ items: next, chosen: trail[i + 1] });
    }
    const choose = (col: number, p: string) => {
      setTrail([...trail.slice(0, col), p]);
      props.onToggle(p, false);
    };
    const move = (col: number, items: ColItem[], e: React.KeyboardEvent) => {
      const at = items.findIndex((it) => it.path === cols[col].chosen);
      const go = (i: number) => { const p = items[i]?.path; if (p) { e.preventDefault(); choose(col, p); } };
      if (e.key === 'ArrowDown') go(Math.min(at + 1, items.length - 1));
      else if (e.key === 'ArrowUp') go(Math.max(at - 1, 0));
      else if (e.key === 'ArrowRight' && cols[col + 1]) {
        const p = cols[col + 1].items.find((it) => it.path)?.path;
        if (p) { e.preventDefault(); choose(col + 1, p); colsRef.current?.querySelectorAll<HTMLElement>('.mc-col')[col + 1]?.focus(); }
      } else if (e.key === 'ArrowLeft' && col > 0) {
        e.preventDefault();
        setTrail(trail.slice(0, col));
        props.onToggle(trail[col - 1], false);
        colsRef.current?.querySelectorAll<HTMLElement>('.mc-col')[col - 1]?.focus();
      } else if (e.key === 'Enter' && cols[col].chosen) {
        const f = byPath.get(cols[col].chosen!);
        if (f?.inWorkspace) { e.preventDefault(); props.onOpen(f.path); }
      }
    };
    const f = last ? byPath.get(last) : undefined;
    const node = last ? index!.nodes[last] : undefined;
    const usedIn = last ? index!.usedIn[last] ?? [] : [];
    return (
      <div className="miller fade-in" ref={colsRef}>
        {cols.map((c, ci) => (
          <div key={ci} className="mc-col" role="listbox" tabIndex={0} aria-label={ci === 0 ? t('structure.roots') : basename(trail[ci - 1])}
            onKeyDown={(e) => move(ci, c.items, e)}>
            {c.items.map((it) => {
              const file = it.path ? byPath.get(it.path) : undefined;
              const kind = (it.path ? index!.nodes[it.path]?.kind : undefined) ?? it.child?.kind ?? (it.key.startsWith('drw/') ? 'drawing' : 'part');
              const more = it.path ? columnOf(it.path, new Set([...seen, it.path])).length > 0 : false;
              const on = it.path !== null && it.path === c.chosen;
              return (
                <div key={it.key} role="option" aria-selected={on}
                  className={`mc-item${on ? ' on' : ''}${!it.path ? ' missing' : ''}${it.key.startsWith('loose/') && ci === 0 && it.path === loose[0] ? ' first-loose' : ''}`}
                  title={it.path ?? it.child?.name}
                  onClick={() => it.path && choose(ci, it.path)}
                  onDoubleClick={() => file?.inWorkspace && props.onOpen(file.path)}
                  onContextMenu={(e) => { if (it.path && file) props.onContext?.(it.path, e); }}>
                  <Thumb file={file} onShow={props.onPreview} />
                  <span className="mc-text">
                    <span className="mc-name">{it.path && fav.has(it.path) && <span className="star on" aria-hidden="true">★ </span>}{it.path ? basename(it.path) : it.child?.name}</span>
                    <span className="mc-meta"><span className="type">{TYPE[kind]}</span>{partNumber(it.path ? index!.nodes[it.path]?.properties : undefined) && <span>{partNumber(index!.nodes[it.path!]?.properties)}</span>}{!it.path && <span className="danger-text">{t('structure.missing')}</span>}</span>
                  </span>
                  {it.child && it.child.quantity > 1 && <span className="mc-qty">×{it.child.quantity}</span>}
                  <span className={`mm-state ${tone(file)}`} aria-hidden="true" />
                  {more && <span className="mc-more" aria-hidden="true">›</span>}
                </div>
              );
            })}
            {ci === 0 && c.items.length === 0 && <p className="muted small mc-empty">{t('structure.mapNoRoots')}</p>}
          </div>
        ))}
        <div className="mc-detail">
          {last && f ? <>
            <div className="mc-pic"><Thumb file={f} onShow={props.onPreview} /></div>
            <h3 className="mc-title">{basename(last)}</h3>
            <div className="muted small">{last.includes('/') ? last.slice(0, last.lastIndexOf('/')) : '/'}</div>
            <dl className="mc-facts">
              <dt>{t('col.part')}</dt><dd>{partNumber(node?.properties) ?? '–'}</dd>
              <dt>{t('col.description')}</dt><dd>{description(node?.properties) ?? '–'}</dd>
              <dt>{t('col.status')}</dt><dd>{props.status(f)}</dd>
              <dt>{t('col.version')}</dt><dd>{f.tracked && f.version !== undefined ? versionLabel(f.revision, f.version) : f.revision ?? '–'}</dd>
              {node?.kind !== 'drawing' && <><dt>{t('structure.usedIn')}</dt><dd>{usedIn.length ? usedIn.map((p, i) => <Fragment key={p}>{i > 0 && ', '}<button className="link" onClick={() => props.onToggle(p, false)}>{basename(p)}</button></Fragment>) : t('structure.usedInNone')}</dd></>}
            </dl>
            <div className="row wrap">
              {f.inWorkspace && <button className="primary" onClick={() => props.onOpen(f.path)}>{t('structure.open')}</button>}
              <button onClick={() => props.onPreview(f.path)}>{t('structure.preview')}</button>
            </div>
          </> : <p className="muted small">{t('structure.columnsHint')}</p>}
        </div>
      </div>
    );
  }

  const ignoredCount = Object.values(index.nodes).reduce((n, x) => n + (x.ignored?.length ?? 0), 0);
  const asm = singleNode?.kind === 'assembly' ? single! : null;
  const below = asm ? descendants(index, asm) : [];
  const bom = asm ? billOfMaterials(index, asm) : [];
  const missing = asm ? new Set(bom.filter((r) => !r.path).map((r) => r.name.toLowerCase())).size : 0;
  const parents = single ? index.usedIn[single] ?? [] : [];

  return (
    <div className="structure">
      {addFor && <AddToDialog index={index} path={addFor} onClose={() => setAddFor(null)} onAdd={(a, n) => props.onLink(a, addFor, n)} />}
      <StickyBar>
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
        {asm && props.onGetLatest && [asm, ...below].some((p) => byPath.get(p)?.newerOnServer) && (
          <button onClick={() => props.onGetLatest!([asm, ...below].filter((p) => byPath.has(p)))}>{t('structure.getLatest')}</button>
        )}
        {asm && <button onClick={() => props.onSelectMany([asm, ...below].filter((p) => byPath.has(p)))}>{t('structure.selectAll')}</button>}
        {asm && <button onClick={() => props.onBom(asm)}>{t('structure.bom')}</button>}
        {singleNode && singleNode.kind !== 'drawing' && <button onClick={() => setAddFor(single)}>{t('structure.addTo')}</button>}
        {ignoredCount > 0 && <button onClick={() => setShowIgnored(!showIgnored)}>{showIgnored ? t('structure.hideIgnored') : t('structure.showIgnored', { count: ignoredCount })}</button>}
        {view !== 'columns' && <button onClick={() => saveOpen(Object.fromEntries(keysNow.map((k) => [k, !everythingOpen])))}>{everythingOpen ? t('structure.collapseAll') : t('structure.expandAll')}</button>}
        <div className="seg" role="radiogroup" aria-label={t('structure.view')}>
          {(['list', 'columns', 'map'] as const).map((v) => (
            <button key={v} role="radio" aria-checked={view === v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>{t(`structure.view.${v}`)}</button>
          ))}
        </div>
      </StickyBar>
      {roots.length === 0 && loose.length === 0 ? (
        <EmptyState icon="structure" text={t('structure.empty')} />
      ) : view === 'columns' ? columns() : view === 'map' ? (
        <div className="mind-map fade-in">
          {roots.length === 0 && <p className="muted small">{t('structure.mapNoRoots')}</p>}
          {roots.map((r) => <div className="mm-tree" key={r}>{mapNode({ path: r, depth: 0, key: r, seen: new Set([r]) })}</div>)}
          {loose.length > 0 && <p className="muted small mm-loose">{t('structure.mapLoose', { count: loose.length })}</p>}
        </div>
      ) : (
        <table className="tree-table">
          <thead>
            <tr>
              <th className="check" />
              <th>{t('col.name')}</th>
              <th className="part-no">{t('col.part')}</th>
              <th className="desc">{t('col.description')}</th>
              <th className="num">{t('col.qty')}</th>
              <th>{t('col.status')}</th>
              <th title={t('col.versionHint')}>{t('col.version')}</th>
              <th>{t('col.info')}</th>
            </tr>
          </thead>
          <tbody>
            {roots.length > 0 && <tr className="folder"><td colSpan={8}><div className="row"><span>{t('structure.roots')}</span></div></td></tr>}
            {roots.map((r) => row({ path: r, depth: 0, rowKey: r, seen: new Set([r]) }))}
            {loose.length > 0 && (
              <tr className="folder clickable" onClick={() => setLooseOpen(!looseOpen)}>
                <td colSpan={8}>
                  <button type="button" className="row link-button" aria-expanded={looseOpen || !!q} onClick={(e) => { e.stopPropagation(); setLooseOpen(!looseOpen); }}>
                    <span>{looseOpen || q ? '▾' : '▸'} {t('structure.loose')} ({loose.length})</span>
                  </button>
                </td>
              </tr>
            )}
            {(looseOpen || q) && loose.map((p) => row({ path: p, depth: 0, rowKey: `loose/${p}`, seen: new Set([p]) }))}
          </tbody>
        </table>
      )}
    </div>
  );
}
