// Tests for the CSV exports (file list and package manifest).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { csvSeparator, toCsv } from '../src/core/export.ts';

test('CSV: Excel separator per locale, quoting and a byte order mark', () => {
  assert.equal(csvSeparator('sv-SE'), ';');
  assert.equal(csvSeparator('de-DE'), ';');
  assert.equal(csvSeparator('en-US'), ',');
  const csv = toCsv(['File', 'Comment'], [['Parts/Å.sldprt', 'Two; parts, "quoted"\nline'], ['b', undefined]], ';');
  assert.ok(csv.startsWith('﻿'));
  assert.equal(csv.slice(1), 'File;Comment\r\nParts/Å.sldprt;"Two; parts, ""quoted""\nline"\r\nb;\r\n');
  assert.equal(toCsv(['a'], [['x,y']], ','), '﻿a\r\n"x,y"\r\n');
});
