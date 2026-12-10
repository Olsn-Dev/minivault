// Reads what MiniVault needs from SolidWorks files, without SolidWorks: which files an
// assembly or drawing uses (and how many of each), the preview picture, and the custom
// properties (part number, description, material …).
//
// SolidWorks 2015 and later store a file as a series of sections. Each section starts with
// the bytes 14 00 06 00 08 00, followed by five 32-bit little-endian numbers (two that are not
// used here, the compressed size, the uncompressed size and the length of the section name), the name, and
// then the data compressed with raw deflate. One section holds an XML list of the referenced
// files and components; another holds the preview as a PNG; others hold the custom properties
// as Office-style property XML (one for the file, one per configuration). Sections that do not unpack
// cleanly are skipped. Older files (before 2015) use another format and give no result.

import zlib from 'node:zlib';

import { kindOf, type SwKind } from './structure.ts';

export { kindOf, type SwKind };

export interface SwReference {
  /** File name as stored in the file, e.g. "Bolt.SLDPRT" (the folder is the author's own). */
  name: string;
  /** The full path as stored, e.g. "E:\\Project\\Bolt.SLDPRT". */
  storedPath: string;
  kind: SwKind;
  /** Number of components that use it (assemblies only; suppressed ones are not counted). */
  quantity: number;
  /** Every component that uses it is excluded from the bill of materials. */
  excludedFromBom: boolean;
}

export interface SwInfo {
  /** False if the file could not be read (e.g. an older SolidWorks format). */
  readable: boolean;
  references: SwReference[];
  /** The preview picture stored in the file, if any. */
  preview?: Buffer;
  /** Custom properties: the file's own, overridden by those of the first configuration. */
  properties?: Record<string, string>;
}

const MARKER = Buffer.from([0x14, 0x00, 0x06, 0x00, 0x08, 0x00]);
const PNG_START = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_END = Buffer.from('IEND');
/** Sections larger than this are not unpacked (protects against broken or hostile files). */
const MAX_SECTION = 256 * 1024 * 1024;

/** Unpacks every section that can be unpacked. */
export function sections(file: Buffer): Buffer[] {
  const out: Buffer[] = [];
  for (let m = file.indexOf(MARKER); m >= 0; m = file.indexOf(MARKER, m + 1)) {
    if (m + 26 > file.length) break;
    const compressed = file.readUInt32LE(m + 14);
    const size = file.readUInt32LE(m + 18);
    const nameLength = file.readUInt32LE(m + 22);
    const start = m + 26 + nameLength;
    if (nameLength > 1024 || compressed === 0 || size === 0 || size > MAX_SECTION || start + compressed > file.length) continue;
    try {
      const data = zlib.inflateRawSync(file.subarray(start, start + compressed), { maxOutputLength: size });
      if (data.length === size) {
        out.push(data);
        m = start + compressed - 1;
      }
    } catch {
      // Not a compressed section (SolidWorks has other record types with the same start).
    }
  }
  return out;
}

function attrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/(\w+)="([^"]*)"/g)) out[m[1]] = decodeXml(m[2]);
  return out;
}

function decodeXml(s: string): string {
  return s.replace(/&(lt|gt|quot|apos|amp|#\d+|#x[0-9a-f]+);/gi, (_, e: string) => {
    const l = e.toLowerCase();
    if (l === 'lt') return '<';
    if (l === 'gt') return '>';
    if (l === 'quot') return '"';
    if (l === 'apos') return "'";
    if (l === 'amp') return '&';
    return String.fromCodePoint(l.startsWith('#x') ? parseInt(l.slice(2), 16) : parseInt(l.slice(1), 10));
  });
}

const baseName = (p: string) => p.split(/[\\/]/).pop() ?? p;

/**
 * Reads the reference list from the XML section. `self` = this file's own name, which the list
 * includes. The list names every file the assembly needs, also those inside its sub-assemblies;
 * each component sits inside the model it is placed in. Only the components placed in this file
 * itself are counted and listed, so parts of a sub-assembly appear under it and not again here.
 */
export function parseReferenceXml(xml: string, self: string): SwReference[] {
  const files = new Map<string, { path: string; kind: SwKind | null }>();
  for (const m of xml.matchAll(/<swFile\b[^>]*>/g)) {
    const a = attrs(m[0]);
    if (!a.id || !a.swPath) continue;
    const kind = a.swDocType === 'ASSEMBLY' ? 'assembly' : a.swDocType === 'PART' ? 'part' : a.swDocType === 'DRAWING' ? 'drawing' : kindOf(a.swPath);
    files.set(a.id, { path: a.swPath, kind });
  }
  const selfLower = self.toLowerCase();
  const modelFile = new Map<string, string>();
  const placed = new Map<string, string[]>(); // model id -> the components placed in it
  for (const m of xml.matchAll(/<swModel\b([^>]*?)(?:\/>|>([\s\S]*?)<\/swModel>)/g)) {
    const a = attrs(m[1]);
    if (!a.id || !a.swFileRef) continue;
    modelFile.set(a.id, a.swFileRef);
    placed.set(a.id, [...(m[2] ?? '').matchAll(/<swReference\b[^>]*>/g)].map((r) => r[0]));
  }
  // This file's own model: by its name, or else the only model with components that no
  // component points to (the file may have been renamed outside SolidWorks).
  // Drawings keep the whole list: they show the parts of the assemblies in their views too.
  let root = [...modelFile].find(([, f]) => baseName(files.get(f)?.path ?? '').toLowerCase() === selfLower)?.[0];
  if (kindOf(self) !== 'assembly') root = undefined;
  else if (!root || !placed.get(root)?.length) {
    const used = new Set([...xml.matchAll(/<swReference\b[^>]*>/g)].map((r) => attrs(r[0]).swModelRef));
    const tops = [...placed].filter(([id, refs]) => refs.length && !used.has(id));
    root = tops.length === 1 ? tops[0][0] : undefined;
  }
  const components = root ? placed.get(root)! : [...xml.matchAll(/<swReference\b[^>]*>/g)].map((r) => r[0]);
  const count = new Map<string, { quantity: number; inBom: number }>();
  for (const tag of components) {
    const a = attrs(tag);
    if (a.swIsVirtualComponent === 'YES') continue;
    const fileId = modelFile.get(a.swModelRef ?? '');
    if (!fileId) continue;
    const c = count.get(fileId) ?? { quantity: 0, inBom: 0 };
    if (a.swSuppressed !== 'YES') {
      c.quantity++;
      if (a.swExcludeFromBOM !== 'YES') c.inBom++;
    }
    count.set(fileId, c);
  }
  const out: SwReference[] = [];
  const seen = new Set<string>();
  for (const [id, f] of files) {
    const name = baseName(f.path);
    if (root && !count.has(id)) continue; // inside a sub-assembly
    if (!f.kind || name.toLowerCase() === selfLower || seen.has(name.toLowerCase())) continue;
    seen.add(name.toLowerCase());
    const c = count.get(id);
    out.push({ name, storedPath: f.path, kind: f.kind, quantity: c?.quantity ?? 0, excludedFromBom: Boolean(c && c.quantity > 0 && c.inBom === 0) });
  }
  return out;
}

function findPreview(data: Buffer[]): Buffer | undefined {
  let best: Buffer | undefined;
  for (const d of data) {
    for (let i = d.indexOf(PNG_START); i >= 0; i = d.indexOf(PNG_START, i + 1)) {
      const end = d.indexOf(PNG_END, i);
      if (end < 0) break;
      const png = d.subarray(i, end + 8);
      if (!best || png.length > best.length) best = png;
    }
  }
  return best ? Buffer.from(best) : undefined;
}

const NS_CUSTOM = 'officeDocument/2006/custom-properties';
const NS_CONFIG = 'solidworks.com/config-properties';
const NS_INFO = 'SolidworksInformation-properties';

/** The named properties of one property XML document: name -> value as text. */
export function parsePropertyXml(xml: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const sec of xml.matchAll(/<propertySection\b([^>]*)>([\s\S]*?)<\/propertySection>/g)) {
    if (!/name="UserDefinedProperties"/.test(sec[1])) continue;
    for (const m of sec[2].matchAll(/<property\b([^>]*)>\s*<vt:(\w+)>([\s\S]*?)<\/vt:\2>\s*<\/property>/g)) {
      const name = attrs(m[1]).name?.trim();
      if (!name) continue;
      out[name] = decodeXml(m[3]).trim();
    }
  }
  return out;
}

/**
 * Custom properties of a file. A value that is a link to a SolidWorks value (e.g.
 * "SW-Material@Part.SLDPRT") is replaced by that value when the file stores it, and left out
 * otherwise (it can only be worked out by SolidWorks).
 */
export function readProperties(xmls: string[]): Record<string, string> | undefined {
  const custom: Record<string, string>[] = [];
  let config: Record<string, string> | undefined;
  let info: Record<string, string> = {};
  for (const xml of xmls) {
    const head = xml.slice(0, 600);
    if (head.includes(NS_CUSTOM)) custom.push(parsePropertyXml(xml));
    else if (head.includes(NS_CONFIG)) config ??= parsePropertyXml(xml);
    else if (head.includes(NS_INFO)) info = parsePropertyXml(xml);
  }
  if (!custom.length && !config) return undefined;
  const merged: Record<string, string> = Object.assign({}, ...custom, config ?? {});
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(merged)) {
    const link = v.match(/^"?(SW-[^@"]+)@[^"]*"?$/);
    const value = link ? info[link[1]] : v.replace(/^"(.*)"$/, '$1');
    if (value) out[k] = value;
  }
  return out;
}

/** Reads references and the preview from the contents of a SolidWorks file named `name`. */
export function readSolidWorks(file: Buffer, name: string): SwInfo {
  const data = sections(file);
  if (!data.length) return { readable: false, references: [] };
  let references: SwReference[] | null = null;
  const propertyXml: string[] = [];
  for (const d of data) {
    const text = d.toString('latin1');
    if (references === null) {
      const start = text.indexOf('<swSolidWorks');
      if (start >= 0) {
        const end = text.indexOf('</swSolidWorks>', start);
        const xml = Buffer.from(text.slice(start, end < 0 ? undefined : end + 15), 'latin1').toString('utf8');
        references = parseReferenceXml(xml, baseName(name));
        continue;
      }
    }
    if (d.length < 4 * 1024 * 1024 && text.slice(0, 200).includes('<?xml') && text.includes('<propertySection')) propertyXml.push(d.toString('utf8'));
  }
  return { readable: true, references: references ?? [], preview: findPreview(data), properties: readProperties(propertyXml) };
}
