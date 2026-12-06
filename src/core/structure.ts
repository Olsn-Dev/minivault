// The product structure: which files each assembly and drawing uses, matched to the files in
// the vault, what each file is used in, and a bill of materials. No file access here.

// Kept free of Node modules: the interface uses it too.
import type { SwReference } from './solidworks.ts';

export type SwKind = 'assembly' | 'part' | 'drawing';

export function kindOf(name: string): SwKind | null {
  const ext = name.toLowerCase().split('.').pop();
  return ext === 'sldasm' ? 'assembly' : ext === 'sldprt' ? 'part' : ext === 'slddrw' ? 'drawing' : null;
}

export interface StructureInput {
  path: string;
  /** undefined = not downloaded to this computer, so it could not be read. */
  read?: { readable: boolean; references: SwReference[]; properties?: Record<string, string> };
}

export interface StructureChild {
  /** The matching file in the vault; null = not in the vault (a broken reference). */
  path: string | null;
  name: string;
  kind: SwKind;
  quantity: number;
  excludedFromBom: boolean;
  /** Several files in the vault have this name; the closest one was chosen. */
  ambiguous?: boolean;
}

export interface StructureNode {
  path: string;
  kind: SwKind;
  state: 'ok' | 'unreadable' | 'notDownloaded';
  /** Assemblies: components. Drawings: the models shown. Parts: none. */
  children: StructureChild[];
  /** Custom properties read from the file (part number, description …). */
  properties?: Record<string, string>;
}

export interface StructureIndex {
  nodes: Record<string, StructureNode>;
  /** File -> the assemblies that use it directly. */
  usedIn: Record<string, string[]>;
  /** Model -> the drawings that show it. */
  drawings: Record<string, string[]>;
  /** Assemblies that are not used in any other assembly. */
  roots: string[];
  /** Drawing -> models changed since the drawing's latest revision was released. */
  staleDrawings: Record<string, string[]>;
}

const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const nameOf = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/**
 * Matches a stored reference to a vault file by name, like SolidWorks does when the original
 * folder does not exist: the same folder as the file that uses it first, then anywhere.
 */
function resolve(name: string, from: string, byName: Map<string, string[]>): { path: string | null; ambiguous?: boolean } {
  const list = byName.get(name.toLowerCase()) ?? [];
  if (list.length === 0) return { path: null };
  if (list.length === 1) return { path: list[0] };
  const near = list.find((p) => dirOf(p) === dirOf(from));
  if (near) return { path: near };
  // Prefer the candidate that shares the longest folder prefix.
  const score = (p: string) => {
    const a = dirOf(p).split('/');
    const b = dirOf(from).split('/');
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return i;
  };
  const best = [...list].sort((x, y) => score(y) - score(x) || x.localeCompare(y))[0];
  return { path: best, ambiguous: true };
}

export function buildStructure(files: StructureInput[]): StructureIndex {
  const byName = new Map<string, string[]>();
  for (const f of files) {
    if (!kindOf(f.path)) continue;
    const k = nameOf(f.path).toLowerCase();
    byName.set(k, [...(byName.get(k) ?? []), f.path]);
  }
  const nodes: Record<string, StructureNode> = {};
  const usedIn: Record<string, string[]> = {};
  const drawings: Record<string, string[]> = {};
  for (const f of files) {
    const kind = kindOf(f.path);
    if (!kind) continue;
    const state = !f.read ? 'notDownloaded' : f.read.readable ? 'ok' : 'unreadable';
    const refs = kind === 'part' ? [] : (f.read?.references ?? []);
    const children: StructureChild[] = refs
      .filter((r) => r.kind !== 'drawing')
      .map((r) => ({ ...resolve(r.name, f.path, byName), name: r.name, kind: r.kind, quantity: r.quantity, excludedFromBom: r.excludedFromBom }));
    nodes[f.path] = { path: f.path, kind, state, children };
    if (f.read?.properties && Object.keys(f.read.properties).length) nodes[f.path].properties = f.read.properties;
    for (const c of children) {
      if (!c.path || c.path === f.path) continue;
      const map = kind === 'drawing' ? drawings : usedIn;
      if (!(map[c.path] ??= []).includes(f.path)) map[c.path].push(f.path);
    }
  }
  for (const list of [...Object.values(usedIn), ...Object.values(drawings)]) list.sort((a, b) => a.localeCompare(b));
  const roots = Object.values(nodes)
    .filter((n) => n.kind === 'assembly' && !usedIn[n.path]?.length)
    .map((n) => n.path)
    .sort((a, b) => nameOf(a).localeCompare(nameOf(b)) || a.localeCompare(b));
  return { nodes, usedIn, drawings, roots, staleDrawings: {} };
}

/** Every file below `root` (components of components …), without `root` itself. */
export function descendants(index: StructureIndex, root: string): string[] {
  const out = new Set<string>();
  const walk = (p: string, path: Set<string>) => {
    for (const c of index.nodes[p]?.children ?? []) {
      if (!c.path || path.has(c.path)) continue;
      out.add(c.path);
      walk(c.path, new Set([...path, c.path]));
    }
  };
  if (index.nodes[root]?.kind === 'assembly') walk(root, new Set([root]));
  return [...out];
}

/** Every assembly above `p`, all the way to the top. */
export function ancestors(index: StructureIndex, p: string): string[] {
  const out = new Set<string>();
  const walk = (x: string) => {
    for (const parent of index.usedIn[x] ?? []) {
      if (out.has(parent)) continue;
      out.add(parent);
      walk(parent);
    }
  };
  walk(p);
  return [...out];
}

export interface BomRow {
  level: number;
  path: string | null;
  name: string;
  kind: SwKind;
  /** Per parent. */
  quantity: number;
  /** In the whole top assembly (quantity times the parents' totals). */
  total: number;
}

/** Indented bill of materials for an assembly. Components excluded from the BOM are left out. */
export function billOfMaterials(index: StructureIndex, root: string): BomRow[] {
  const rows: BomRow[] = [];
  const walk = (p: string, level: number, factor: number, path: Set<string>) => {
    const children = [...(index.nodes[p]?.children ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    for (const c of children) {
      if (c.excludedFromBom || c.quantity === 0) continue;
      const total = factor * c.quantity;
      rows.push({ level, path: c.path, name: c.name, kind: c.kind, quantity: c.quantity, total });
      if (c.path && c.kind === 'assembly' && !path.has(c.path)) walk(c.path, level + 1, total, new Set([...path, c.path]));
    }
  };
  walk(root, 1, 1, new Set([root]));
  return rows;
}

/** Total quantity of each file in the whole structure (for purchasing). */
export function totals(rows: BomRow[]): { path: string | null; name: string; kind: SwKind; total: number }[] {
  const map = new Map<string, { path: string | null; name: string; kind: SwKind; total: number }>();
  for (const r of rows) {
    const key = r.path ?? `?${r.name.toLowerCase()}`;
    const e = map.get(key) ?? { path: r.path, name: r.name, kind: r.kind, total: 0 };
    e.total += r.total;
    map.set(key, e);
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/** For each drawing, the models it is shown under: the ones not inside another model it shows. */
export function drawingHomes(index: StructureIndex): Map<string, Set<string>> {
  const below = new Map<string, Set<string>>();
  const under = (p: string) => {
    let set = below.get(p);
    if (!set) below.set(p, (set = new Set(descendants(index, p))));
    return set;
  };
  const out = new Map<string, Set<string>>();
  for (const node of Object.values(index.nodes)) {
    if (node.kind !== 'drawing') continue;
    const models = [...new Set(node.children.map((c) => c.path).filter((p): p is string => Boolean(p) && p !== node.path))];
    out.set(node.path, new Set(models.filter((m) => !models.some((o) => o !== m && under(o).has(m)))));
  }
  return out;
}
