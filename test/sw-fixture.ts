// Builds small files in the SolidWorks 2015+ section format for tests (see src/core/solidworks.ts).
import zlib from 'node:zlib';

const MARKER = Buffer.from([0x14, 0x00, 0x06, 0x00, 0x08, 0x00]);

function section(name: string, data: Buffer): Buffer {
  const packed = zlib.deflateRawSync(data);
  const head = Buffer.alloc(20);
  head.writeUInt32LE(0x7dc1ffdf, 0);
  head.writeUInt32LE(0x12345678, 4);
  head.writeUInt32LE(packed.length, 8);
  head.writeUInt32LE(data.length, 12);
  head.writeUInt32LE(name.length, 16);
  return Buffer.concat([Buffer.from([1, 2, 3, 4]), MARKER, head, Buffer.from(name, 'latin1'), packed]);
}

/** A record that starts like a section but holds no compressed data (SolidWorks has those). */
function junkRecord(): Buffer {
  const head = Buffer.alloc(20);
  head.writeUInt32LE(0x7dc1ffdf, 0);
  head.writeUInt32LE(2352, 4);
  head.writeUInt32LE(588, 8);
  head.writeUInt32LE(1176, 12);
  head.writeUInt32LE(4, 16);
  return Buffer.concat([MARKER, head, Buffer.from('junk'), Buffer.from([0xff, 0xff, 0xff, 0xff, 0x00])]);
}

export interface FixtureRef {
  file: string;
  type: 'PART' | 'ASSEMBLY' | 'DRAWING';
  /** Number of components (assemblies). */
  count?: number;
  suppressed?: number;
  excluded?: boolean;
}

export interface FixtureProps {
  /** The file's own custom properties. */
  custom?: Record<string, string>;
  /** Properties of the first configuration (override the file's own). */
  config?: Record<string, string>;
  /** Values SolidWorks works out itself, e.g. { 'SW-Material': 'AISI 304' }. */
  info?: Record<string, string>;
}

const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;');

/** Property XML as SolidWorks stores it (Office custom-property format). */
function propertyXml(ns: string, root: string, props: Record<string, string>): Buffer {
  const items = Object.entries(props).map(([k, v], i) => `<property name="${esc(k)}" pid="${i + 2}"><vt:lpstr>${esc(v)}</vt:lpstr></property>`).join('');
  return Buffer.from(`<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n<${root} xmlns="${ns}" xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"><propertySection xmlns="" name="DocumentSummaryInformation" fmtid="{D5CDD502-2E9C-101B-9397-08002B2CF9AE}"><property name="" pid="1"><vt:i2>65001</vt:i2></property></propertySection><propertySection xmlns="" name="UserDefinedProperties" fmtid="{D5CDD505-2E9C-101B-9397-08002B2CF9AE}"><property name="" pid="1"><vt:i2>65001</vt:i2></property>${items}<propertyNameDictionaryElement name="" pid="0"></propertyNameDictionaryElement></propertySection></${root}>`, 'utf8');
}

/** A fake SolidWorks file named `self` that references `refs`, with an optional preview PNG and properties. */
export function swFile(self: string, type: FixtureRef['type'], refs: FixtureRef[], preview?: Buffer, props?: FixtureProps): Buffer {
  let id = 3;
  const files: string[] = [`<swFile id="${id}" swDocType="${type}" swPath="C:\\Work\\${self}"/>`];
  const models: string[] = [];
  const comps: string[] = [];
  for (const r of refs) {
    const fileId = ++id;
    const modelId = ++id;
    files.push(`<swFile id="${fileId}" swDocType="${r.type}" swCreationTime="1" swPath="${/^([A-Za-z]:\\|\/)/.test(r.file) ? r.file.replace(/&/g, '&amp;') : `C:\\Work\\Old &amp; folder\\${r.file}`}"/>`);
    models.push(`<swModel id="${modelId}" swName="${r.file}" swFileRef="${fileId}"/>`);
    for (let i = 0; i < (r.count ?? 0) + (r.suppressed ?? 0); i++) {
      const sup = i >= (r.count ?? 0) ? 'YES' : 'NO';
      comps.push(`<swReference id="${++id}" swIsVirtualComponent="NO" swSuppressed="${sup}" swExcludeFromBOM="${r.excluded ? 'YES' : 'NO'}" swModelRef="${modelId}"/>`);
    }
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?><swSolidWorks xmlns="http://www.solidworks.com/sw2003/schema"><swHeader>${files.join('')}</swHeader><swModelList>${models.join('')}${comps.join('')}</swModelList></swSolidWorks>`;
  const parts = [Buffer.from([0xa1, 0xfe, 0x69, 0xd4]), junkRecord(), section('Header', Buffer.alloc(300, 7)), section('Contents/Config', Buffer.from(`padding ${xml} padding`, 'utf8'))];
  if (preview) parts.push(section('PreviewPNG', Buffer.concat([Buffer.from('xx'), preview, Buffer.from('yy')])));
  if (props?.info) parts.push(section('docProps/SolidWorksInformation.xml', propertyXml('http://schemas.openxmlformats.org/officeDocument/2006/SolidworksInformation-properties', 'Properties', props.info)));
  if (props?.config) parts.push(section('docProps/Config-0-Properties.xml', propertyXml('http://www.solidworks.com/config-properties', 'ConfigProperties', props.config)));
  if (props?.custom) parts.push(section('docProps/custom.xml', propertyXml('http://schemas.openxmlformats.org/officeDocument/2006/custom-properties', 'Properties', props.custom)));
  return Buffer.concat(parts);
}

/** A tiny but valid PNG. */
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
