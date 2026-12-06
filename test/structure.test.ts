// Tests for reading SolidWorks files and building the product structure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { readSolidWorks, sections } from '../src/core/solidworks.ts';
import { ancestors, billOfMaterials, buildStructure, descendants, drawingHomes, totals } from '../src/core/structure.ts';
import { PNG, swFile } from './sw-fixture.ts';
import { description, material, partNumber, versionLabel } from '../src/core/labels.ts';
import { mentions, reviewState } from '../src/core/workflow.ts';

test('reads references, quantities and the preview from a SolidWorks file', () => {
  const file = swFile('Top.SLDASM', 'ASSEMBLY', [
    { file: 'Bolt.SLDPRT', type: 'PART', count: 4, suppressed: 1 },
    { file: 'Sub.SLDASM', type: 'ASSEMBLY', count: 1 },
    { file: 'Sticker.SLDPRT', type: 'PART', count: 2, excluded: true },
    { file: 'Spare.SLDPRT', type: 'PART', suppressed: 1 },
  ], PNG);
  assert.equal(sections(file).length, 3, 'the junk record is skipped');
  const r = readSolidWorks(file, 'Assemblies/Top.SLDASM');
  assert.equal(r.readable, true);
  assert.deepEqual(r.references.map((x) => [x.name, x.kind, x.quantity, x.excludedFromBom]), [
    ['Bolt.SLDPRT', 'part', 4, false],
    ['Sub.SLDASM', 'assembly', 1, false],
    ['Sticker.SLDPRT', 'part', 2, true],
    ['Spare.SLDPRT', 'part', 0, false],
  ]);
  assert.equal(r.references[0].storedPath, 'C:\\Work\\Old & folder\\Bolt.SLDPRT');
  assert.deepEqual(r.preview, PNG);
  assert.deepEqual(readSolidWorks(Buffer.from('not a solidworks file'), 'x.sldprt'), { readable: false, references: [] });
});

test('a real SolidWorks assembly (set MINIVAULT_SW_SAMPLE to a .sldasm file)', { skip: !process.env.MINIVAULT_SW_SAMPLE }, () => {
  const r = readSolidWorks(fs.readFileSync(process.env.MINIVAULT_SW_SAMPLE!), process.env.MINIVAULT_SW_SAMPLE!);
  assert.equal(r.readable, true);
  assert.ok(r.references.length > 0);
  assert.ok(r.preview && r.preview.length > 1000);
});

test('structure: matching by name, broken references, used-in, drawings and the BOM', () => {
  const ref = (name: string, kind: 'part' | 'assembly', quantity: number) => ({ name, storedPath: `E:\\x\\${name}`, kind, quantity, excludedFromBom: false });
  const index = buildStructure([
    { path: 'Top.sldasm', read: { readable: true, references: [ref('Sub.SLDASM', 'assembly', 2), ref('bolt.sldprt', 'part', 4)] } },
    { path: 'Sub/Sub.sldasm', read: { readable: true, references: [ref('Bolt.SLDPRT', 'part', 3), ref('Gone.SLDPRT', 'part', 1)] } },
    { path: 'Sub/Bolt.sldprt', read: { readable: true, references: [] } },
    { path: 'Std/Bolt.sldprt', read: { readable: true, references: [] } },
    { path: 'Drawings/Bolt.slddrw', read: { readable: true, references: [{ ...ref('Bolt.SLDPRT', 'part', 0) }] } },
    { path: 'Fixture.sldasm' },
    { path: 'readme.txt' },
  ]);
  assert.deepEqual(index.roots, ['Fixture.sldasm', 'Top.sldasm']);
  assert.equal(index.nodes['Fixture.sldasm'].state, 'notDownloaded');
  const sub = index.nodes['Sub/Sub.sldasm'].children;
  assert.equal(sub[0].path, 'Sub/Bolt.sldprt', 'same folder first');
  assert.equal(sub[1].path, null, 'not in the vault');
  const top = index.nodes['Top.sldasm'].children;
  assert.equal(top[1].ambiguous, true);
  assert.deepEqual(index.usedIn['Sub/Bolt.sldprt'], ['Sub/Sub.sldasm']);
  assert.deepEqual(index.drawings['Std/Bolt.sldprt'], ['Drawings/Bolt.slddrw'], 'no closer match: the first by name');
  assert.deepEqual(descendants(index, 'Top.sldasm').sort(), ['Std/Bolt.sldprt', 'Sub/Bolt.sldprt', 'Sub/Sub.sldasm']);
  assert.deepEqual(ancestors(index, 'Sub/Bolt.sldprt').sort(), ['Sub/Sub.sldasm', 'Top.sldasm']);

  const bom = billOfMaterials(index, 'Top.sldasm');
  assert.deepEqual(bom.map((r) => [r.level, r.name, r.quantity, r.total]), [
    [1, 'bolt.sldprt', 4, 4],
    [1, 'Sub.SLDASM', 2, 2],
    [2, 'Bolt.SLDPRT', 3, 6],
    [2, 'Gone.SLDPRT', 1, 2],
  ]);
  assert.deepEqual(totals(bom).map((t) => [t.name, t.total]), [['bolt.sldprt', 4], ['Bolt.SLDPRT', 6], ['Gone.SLDPRT', 2], ['Sub.SLDASM', 2]]);
});

test('structure: an assembly that ends up inside itself does not loop forever', () => {
  const ref = (name: string) => ({ name, storedPath: name, kind: 'assembly' as const, quantity: 1, excludedFromBom: false });
  const index = buildStructure([
    { path: 'A.sldasm', read: { readable: true, references: [ref('B.sldasm')] } },
    { path: 'B.sldasm', read: { readable: true, references: [ref('A.sldasm')] } },
  ]);
  assert.deepEqual(descendants(index, 'A.sldasm').sort(), ['B.sldasm']);
  assert.equal(billOfMaterials(index, 'A.sldasm').length, 2);
});

test('reads custom properties: the file\'s own, overridden per configuration, with SolidWorks links resolved', () => {
  const file = swFile('Bracket.SLDPRT', 'PART', [], undefined, {
    info: { 'SW-Material': 'AISI 304', 'SW-File Name': 'Bracket' },
    custom: { 'Part Number': 'MV-1001', Description: 'Rear bracket & plate', Material: '"SW-Material@Bracket.SLDPRT"', Mass: '"SW-Mass@Bracket.SLDPRT"' },
    config: { Description: 'Rear bracket, 3 mm' },
  });
  const r = readSolidWorks(file, 'Bracket.SLDPRT');
  assert.deepEqual(r.properties, {
    'Part Number': 'MV-1001',
    Description: 'Rear bracket, 3 mm',
    Material: 'AISI 304',
    // The mass is only known to SolidWorks itself, so it is left out.
  });
  assert.equal(partNumber(r.properties), 'MV-1001');
  assert.equal(description(r.properties), 'Rear bracket, 3 mm');
  assert.equal(material(r.properties), 'AISI 304');
  assert.equal(partNumber({ ARTIKELNUMMER: 'A-7' }), 'A-7');
  const index = buildStructure([{ path: 'Bracket.SLDPRT', read: r }]);
  assert.equal(index.nodes['Bracket.SLDPRT'].properties?.['Part Number'], 'MV-1001');
  assert.equal(readSolidWorks(swFile('Plain.SLDPRT', 'PART', []), 'Plain.SLDPRT').properties, undefined);
});

test('version labels', () => {
  assert.equal(versionLabel(undefined, 3), '–.3');
  assert.equal(versionLabel('B', 0), 'B');
  assert.equal(versionLabel('B', 4), 'B.4');
  assert.equal(versionLabel('C', undefined), 'C');
  assert.equal(versionLabel(undefined, undefined), '–');
});

test('review state follows the version on the server, and mentions are found', () => {
  const base = { id: 'r1', path: 'a.sldprt', blob: 'b1', requestedBy: 'anna', requestedAt: '2026-01-01T00:00:00Z', message: '' };
  assert.equal(reviewState([], 'a.sldprt', 'b1').state, 'work');
  assert.equal(reviewState([{ ...base, state: 'open' }], 'a.sldprt', 'b1').state, 'open');
  assert.equal(reviewState([{ ...base, state: 'approved' }], 'a.sldprt', 'b1').state, 'approved');
  // A newer version on the server: the approval no longer counts.
  assert.equal(reviewState([{ ...base, state: 'approved' }], 'a.sldprt', 'b2').state, 'work');
  assert.equal(reviewState([{ ...base, state: 'approved' }, { ...base, id: 'r2', requestedAt: '2026-02-01T00:00:00Z', state: 'rejected' }], 'a.sldprt', 'b1').state, 'rejected');
  assert.deepEqual(mentions('Ask @Bertil and @anna-k. Not mail@example.com'), ['bertil', 'anna-k']);
});

test('a drawing of an assembly is shown once, under the highest model it shows', () => {
  const ref = (name: string, kind: 'part' | 'assembly' | 'drawing', quantity = 1) => ({ name, storedPath: name, kind, quantity, excludedFromBom: false });
  const read = (...references: ReturnType<typeof ref>[]) => ({ readable: true, references });
  const index = buildStructure([
    { path: 'Top.sldasm', read: read(ref('Sub.sldasm', 'assembly'), ref('Shaft.sldprt', 'part')) },
    { path: 'Sub.sldasm', read: read(ref('Nut.sldprt', 'part', 3)) },
    { path: 'Nut.sldprt', read: read() },
    { path: 'Shaft.sldprt', read: read() },
    // The assembly drawing lists every model in its views; the shaft has a drawing of its own too.
    { path: 'Top.slddrw', read: read(ref('Top.sldasm', 'assembly'), ref('Sub.sldasm', 'assembly'), ref('Nut.sldprt', 'part'), ref('Shaft.sldprt', 'part')) },
    { path: 'Shaft.slddrw', read: read(ref('Shaft.sldprt', 'part')) },
  ]);
  const homes = drawingHomes(index);
  assert.deepEqual([...homes.get('Top.slddrw')!], ['Top.sldasm']);
  assert.deepEqual([...homes.get('Shaft.slddrw')!], ['Shaft.sldprt']);
  assert.deepEqual(index.drawings['Nut.sldprt'], ['Top.slddrw'], 'still known, only not shown as its own row');
});
