// The SolidWorks bridge needs SolidWorks to really run, which CI does not have. These tests check
// what can be checked without it: the PowerShell script parses, and the export file names.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BRIDGE_SCRIPT, exportTarget, solidWorksAvailable, writeProperties } from '../src/main/solidworks-bridge.ts';

test('export copies: drawings as PDF, models as STEP', () => {
  assert.equal(exportTarget(path.join('x', 'Bracket.SLDDRW')), path.join('x', 'Bracket.pdf'));
  assert.equal(exportTarget('a/Bracket.sldprt'), 'a/Bracket.step');
  assert.equal(exportTarget('a/Top.SLDASM'), 'a/Top.step');
  assert.equal(exportTarget('a/notes.pdf'), null);
});

test('the PowerShell script has no syntax errors', { skip: process.platform !== 'win32' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minivault-ps-'));
  try {
    const file = path.join(dir, 'bridge.ps1');
    fs.writeFileSync(file, '﻿' + BRIDGE_SCRIPT);
    const check = `$e = $null; [void][System.Management.Automation.Language.Parser]::ParseFile('${file.replace(/'/g, "''")}', [ref]$null, [ref]$e); if ($e.Count) { $e | ForEach-Object { $_.ToString() }; exit 1 }`;
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', check], { stdio: 'pipe' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('without SolidWorks every file gets an error instead of a crash', async () => {
  if (await solidWorksAvailable()) return; // a developer machine with SolidWorks
  const r = await writeProperties([{ file: path.join(os.tmpdir(), 'none.sldprt'), properties: { Version: '–.1' } }]);
  assert.equal(r.length, 1);
  assert.ok(r[0].error);
});
