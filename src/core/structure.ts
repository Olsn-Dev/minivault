// The product structure: which files each assembly and drawing uses, matched to the files in
// the vault, what each file is used in, and a bill of materials. No file access here.

// Kept free of Node modules: the interface uses it too.
import type { SwReference } from './solidworks.ts';

export type SwKind = 'assembly' | 'part' | 'drawing';

export function kindOf(name: string): SwKind | null {
  const ext = name.toLowerCase().split('.').pop();
  return ext === 'sldasm' ? 'assembly' : ext === 'sldprt' ? 'part' : ext === 'slddrw' ? 'drawing' : null;
}

/** Other CAD formats SolidWorks can place in an assembly as they are, without converting them (3D Interconnect). */
const FOREIGN_MODEL = /\.(step|stp|x_t|x_b|igs|iges|sat|sab|jt|ipt|iam|catpart|catproduct|3dxml|par|psm|prt|asm)$/i;

/**
 * The placed file a 3D Interconnect reference means. SolidWorks stores a STEP file (or another
 * CAD format) placed in an assembly as "<file name>.SLDPRT" in a temporary folder; the file
 * itself is what is in the vault. null for an ordinary SolidWorks reference.
 */
export function interconnectSource(name: string): string | null {
  const m = /^(.+)\.(sldprt|sldasm)$/i.exec(name);
  return m && FOREIGN_MODEL.test(m[1]) ? m[1] : null;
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
  /** Added in MiniVault only (the id of the link); the assembly file itself does not use it. */
  link?: string;
  /**
   * Missing, but probably only an old reference: a drawing that also shows an assembly found in
   * the vault keeps names of parts that were renamed or replaced since, until it is saved again.
   */
  outdated?: boolean;
  /** Missing: a vault file with nearly the same name ("Did you mean …?"). */
  suggestion?: string;
}

/** Changes the team made to the structure in MiniVault (stored on the board, see notes.ts). */
export interface StructureExtras {
  links?: { id: string; assembly: string; path: string; quantity: number }[];
  ignores?: { id: string; assembly: string; name: string }[];
}

export interface StructureNode {
  path: string;
  kind: SwKind;
  state: 'ok' | 'unreadable' | 'notDownloaded';
  /** Assemblies: components. Drawings: the models shown. Parts: none. */
  children: StructureChild[];
  /** Custom properties read from the file (part number, description …). */
  properties?: Record<string, string>;
  /** Missing references the team chose to ignore: not in `children`, kept here to show them again. */
  ignored?: { id: string; name: string }[];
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

/** A name reduced to what people mean by it: no extension, case, spaces, dashes or underscores. */
const core = (name: string) => name.toLowerCase().replace(/\.(sldprt|sldasm|slddrw)$/, '').replace(/[\s_\-.]+/g, '');
/** Without a trailing version or copy number: "enclosure_v2" and "enclosure_v3" -> "enclosure". */
const family = (c: string) => c.replace(/(v|rev|ver)?\d+$/, '');
const numberOf = (c: string) => Number(/(\d+)$/.exec(c)?.[1] ?? -1);

function distance(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/**
 * The vault file a missing reference most likely means: the same name written differently
 * ("Skal.SLDPRT" -> "Skal .SLDPRT"), a newer number of it ("enclosure_v2" -> "enclosure_v3"),
 * or a small typo. Only files of the same kind; the nearest folder wins a tie.
 */
export function suggestFor(name: string, kind: SwKind, from: string, candidates: string[]): string | undefined {
  const want = core(name);
  if (want.length < 2) return undefined;
  const same = candidates.filter((p) => kindOf(p) === kind);
  const near = (list: string[]) => [...list].sort((a, b) => Number(dirOf(b) === dirOf(from)) - Number(dirOf(a) === dirOf(from)) || a.localeCompare(b))[0];
  const exact = same.filter((p) => core(nameOf(p)) === want);
  if (exact.length) return near(exact);
  const fam = family(want);
  if (fam.length >= 3 && fam !== want) {
    const kin = same.filter((p) => family(core(nameOf(p))) === fam);
    if (kin.length) {
      const top = Math.max(...kin.map((p) => numberOf(core(nameOf(p)))));
      return near(kin.filter((p) => numberOf(core(nameOf(p))) === top));
    }
  }
  if (want.length < 5) return undefined;
  const max = want.length < 10 ? 1 : 2;
  const close = same.filter((p) => distance(core(nameOf(p)), want, max) <= max);
  return close.length ? near(close) : undefined;
}

export function buildStructure(files: StructureInput[], extras: StructureExtras = {}): StructureIndex {
  const byName = new Map<string, string[]>();
  for (const f of files) {
    if (!kindOf(f.path) && !FOREIGN_MODEL.test(f.path)) continue;
    const k = nameOf(f.path).toLowerCase();
    byName.set(k, [...(byName.get(k) ?? []), f.path]);
  }
  const allPaths = new Set(files.map((f) => f.path));
  const nodes: Record<string, StructureNode> = {};
  const usedIn: Record<string, string[]> = {};
  const drawings: Record<string, string[]> = {};
  for (const f of files) {
    const kind = kindOf(f.path);
    if (!kind) continue;
    const state = !f.read ? 'notDownloaded' : f.read.readable ? 'ok' : 'unreadable';
    const refs = kind === 'part' ? [] : (f.read?.references ?? []);
    let children: StructureChild[] = refs
      .filter((r) => r.kind !== 'drawing')
      .map((r) => {
        const name = interconnectSource(r.name) ?? r.name;
        return { ...resolve(name, f.path, byName), name, kind: r.kind, quantity: r.quantity, excludedFromBom: r.excludedFromBom };
      });
    const ignored: { id: string; name: string }[] = [];
    if (kind === 'assembly') {
      // Missing files the team chose to ignore.
      for (const g of extras.ignores ?? []) {
        if (g.assembly !== f.path) continue;
        const before = children.length;
        children = children.filter((c) => c.path || c.name.toLowerCase() !== g.name.toLowerCase());
        if (children.length < before) ignored.push({ id: g.id, name: g.name });
      }
      // Files added in MiniVault (the assembly itself does not use them).
      for (const l of extras.links ?? []) {
        const lk = kindOf(l.path);
        if (l.assembly !== f.path || !lk || lk === 'drawing' || l.path === f.path || !allPaths.has(l.path) || children.some((c) => c.path === l.path)) continue;
        children.push({ path: l.path, name: nameOf(l.path), kind: lk, quantity: l.quantity, excludedFromBom: false, link: l.id });
      }
    }
    // Missing references: the likely meant file, and old names kept in drawings.
    if (children.some((c) => !c.path)) {
      const swFiles = files.map((x) => x.path).filter((x) => kindOf(x) && x !== f.path);
      const showsAssembly = kind === 'drawing' && children.some((c) => c.path && c.kind === 'assembly');
      children = children.map((c) => {
        if (c.path) return c;
        const suggestion = suggestFor(c.name, c.kind, f.path, swFiles);
        return { ...c, ...(suggestion ? { suggestion } : {}), ...(showsAssembly && c.kind === 'part' ? { outdated: true } : {}) };
      });
    }
    nodes[f.path] = { path: f.path, kind, state, children };
    if (ignored.length) nodes[f.path].ignored = ignored;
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

/** A group of files in the "by assembly" view of the file list (virtual folders: nothing moves). */
export interface FileGroup {
  kind: 'assembly' | 'shared' | 'loose' | 'other';
  /** For kind 'assembly': the assembly, and the assemblies above it (top first). */
  trail: string[];
  files: string[];
}

/**
 * Groups files as if each assembly had a folder of its own: the assembly first, then the parts
 * only it uses, then their drawings. Sub-assemblies get a group of their own right after their
 * parent's. Parts used by more than one assembly go to 'shared', SolidWorks files no assembly
 * uses to 'loose', and everything else to 'other'. Every file in `files` lands in exactly one group.
 */
export function groupByAssembly(index: StructureIndex, files: string[]): FileGroup[] {
  const wanted = new Set(files);
  const placed = new Set<string>();
  const groups: FileGroup[] = [];
  const homes = drawingHomes(index);
  const byName = (a: string, b: string) => nameOf(a).localeCompare(nameOf(b), undefined, { numeric: true }) || a.localeCompare(b);
  const parentsOf = (p: string) => (index.usedIn[p] ?? []).filter((a) => index.nodes[a]?.kind === 'assembly');
  // The model a drawing belongs with: its first home.
  const drawingsOf = new Map<string, string[]>();
  for (const [d, models] of homes) {
    const home = [...models].sort(byName)[0];
    if (home) drawingsOf.set(home, [...(drawingsOf.get(home) ?? []), d]);
  }
  const take = (list: string[], p: string) => {
    if (placed.has(p)) return;
    placed.add(p);
    if (wanted.has(p)) list.push(p);
  };
  const withDrawings = (list: string[], p: string) => {
    take(list, p);
    for (const d of (drawingsOf.get(p) ?? []).sort(byName)) take(list, d);
  };

  const visit = (asm: string, trail: string[]) => {
    if (placed.has(asm) || trail.includes(asm)) return;
    const here = [...trail, asm];
    const group: FileGroup = { kind: 'assembly', trail: here, files: [] };
    groups.push(group);
    withDrawings(group.files, asm);
    const kids = [...new Set((index.nodes[asm]?.children ?? []).map((c) => c.path).filter((p): p is string => Boolean(p)))].sort(byName);
    for (const k of kids) {
      const node = index.nodes[k];
      if (node?.kind === 'part' && parentsOf(k).length <= 1) withDrawings(group.files, k);
    }
    for (const k of kids) if (index.nodes[k]?.kind === 'assembly') visit(k, here);
  };
  for (const r of [...index.roots].sort(byName)) visit(r, []);

  const shared: FileGroup = { kind: 'shared', trail: [], files: [] };
  const loose: FileGroup = { kind: 'loose', trail: [], files: [] };
  const other: FileGroup = { kind: 'other', trail: [], files: [] };
  for (const p of [...files].sort(byName)) {
    const node = index.nodes[p];
    if (!node) take(other.files, p);
    else if (node.kind === 'drawing') continue; // placed with its model below, or loose
    else if (parentsOf(p).length > 1) withDrawings(shared.files, p);
    else withDrawings(loose.files, p);
  }
  for (const p of [...files].sort(byName)) if (!placed.has(p)) take(index.nodes[p] ? loose.files : other.files, p);
  // Drop assembly groups whose files were all filtered away.
  return [...groups, shared, loose, other].filter((g) => g.files.length > 0);
}
