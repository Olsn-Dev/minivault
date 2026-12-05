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

/** A fake SolidWorks file named `self` that references `refs`, with an optional preview PNG. */
export function swFile(self: string, type: FixtureRef['type'], refs: FixtureRef[], preview?: Buffer): Buffer {
  let id = 3;
  const files: string[] = [`<swFile id="${id}" swDocType="${type}" swPath="C:\\Work\\${self}"/>`];
  const models: string[] = [];
  const comps: string[] = [];
  for (const r of refs) {
    const fileId = ++id;
    const modelId = ++id;
    files.push(`<swFile id="${fileId}" swDocType="${r.type}" swCreationTime="1" swPath="C:\\Work\\Old &amp; folder\\${r.file}"/>`);
    models.push(`<swModel id="${modelId}" swName="${r.file}" swFileRef="${fileId}"/>`);
    for (let i = 0; i < (r.count ?? 0) + (r.suppressed ?? 0); i++) {
      const sup = i >= (r.count ?? 0) ? 'YES' : 'NO';
      comps.push(`<swReference id="${++id}" swIsVirtualComponent="NO" swSuppressed="${sup}" swExcludeFromBOM="${r.excluded ? 'YES' : 'NO'}" swModelRef="${modelId}"/>`);
    }
  }
  const xml = `<?xml version="1.0" encoding="UTF-8"?><swSolidWorks xmlns="http://www.solidworks.com/sw2003/schema"><swHeader>${files.join('')}</swHeader><swModelList>${models.join('')}${comps.join('')}</swModelList></swSolidWorks>`;
  const parts = [Buffer.from([0xa1, 0xfe, 0x69, 0xd4]), junkRecord(), section('Header', Buffer.alloc(300, 7)), section('Contents/Config', Buffer.from(`padding ${xml} padding`, 'utf8'))];
  if (preview) parts.push(section('PreviewPNG', Buffer.concat([Buffer.from('xx'), preview, Buffer.from('yy')])));
  return Buffer.concat(parts);
}

/** A tiny but valid PNG. */
export const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  'base64',
);
