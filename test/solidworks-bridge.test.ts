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

test('the bridge calls COM objects by name, also with arguments and properties', { skip: process.platform !== 'win32' }, () => {
  // The helpers from the script, run against a COM object every Windows has (no SolidWorks needed).
  const helpers = BRIDGE_SCRIPT.slice(BRIDGE_SCRIPT.indexOf('$Invoke ='), BRIDGE_SCRIPT.indexOf('function Get-DocType'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minivault-ps-'));
  try {
    const file = path.join(dir, 'helpers.ps1');
    fs.writeFileSync(file, '﻿' + helpers + `
$ErrorActionPreference = 'Stop'
$d = New-Object -ComObject Scripting.Dictionary
Set-Prop $d 'CompareMode' 1
[void](Call $d 'Add' 'a' 7)
[void](Call $d 'Add' 'b' $false)
"compare=" + (Prop $d 'CompareMode')
"count=" + (Prop $d 'Count')
"a=" + (Prop $d 'Item' 'a')
"b=" + (Prop $d 'Item' 'b')
"exists=" + (Call $d 'Exists' 'a')
"nothing=" + ($NoObject -is [Runtime.InteropServices.DispatchWrapper])
`);
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
    assert.match(out, /compare=1/);
    assert.match(out, /count=2/);
    assert.match(out, /a=7/);
    assert.match(out, /b=False/);
    assert.match(out, /exists=True/);
    assert.match(out, /nothing=True/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the whole script reads its job and answers for every file', { skip: process.platform !== 'win32' }, () => {
  // Runs the script exactly as the app does. Without SolidWorks on the CI machine: making files
  // writable has nothing to do (no error), and writing properties says SolidWorks cannot start.
  // Either way every file must get an answer: an empty answer means the job was not read.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minivault-ps-'));
  const run = (job: object) => {
    const script = path.join(dir, 'bridge.ps1');
    const jobFile = path.join(dir, 'job.json');
    const out = path.join(dir, 'result.json');
    fs.writeFileSync(script, '﻿' + BRIDGE_SCRIPT);
    fs.writeFileSync(jobFile, JSON.stringify(job));
    fs.rmSync(out, { force: true });
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Job', jobFile, '-Out', out], { stdio: 'pipe', timeout: 120_000 });
    type Answer = { file: string; error?: string; changed?: boolean };
    const v = JSON.parse(fs.readFileSync(out, 'utf8').replace(/^﻿/, '')) as Answer[] | Answer;
    return Array.isArray(v) ? v : [v];
  };
  try {
    const a = path.join(dir, 'a ÅÄÖ.sldprt');
    const b = path.join(dir, 'b.slddrw');
    const writable = run({ kind: 'writable', items: [{ file: a }, { file: b }] });
    assert.deepEqual(writable.map((r) => r.file), [a, b]);
    assert.ok(writable.every((r) => !r.changed), 'nothing was open in SolidWorks');
    const props = run({ kind: 'properties', items: [{ file: a, properties: { Version: '–.1' } }] });
    assert.equal(props.length, 1);
    assert.equal(props[0].file, a);
    assert.ok(props[0].error, 'without SolidWorks the file gets an error, not silence');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
