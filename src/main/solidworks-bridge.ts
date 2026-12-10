// Talks to SolidWorks on Windows through its own programming interface (COM), run from a
// small PowerShell script. Used for what MiniVault cannot safely do to the files itself:
// writing custom properties (version and revision) and saving drawings as PDF and models as
// STEP. SolidWorks must be installed; an open SolidWorks is used if there is one, otherwise one
// is started in the background and closed again afterwards.
//
// Safety: a file that is open in SolidWorks with unsaved changes is never saved by MiniVault
// (that would check in changes the user has not saved). It is reported instead.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface BridgeResult {
  file: string;
  error?: string;
  /** 'writable': the file was open read-only in SolidWorks and is writable there now. */
  changed?: boolean;
}

/** The PowerShell script. Reads a job file, writes a result file (both JSON, UTF-8). */
export const BRIDGE_SCRIPT = String.raw`
param([Parameter(Mandatory = $true)][string]$Job, [Parameter(Mandatory = $true)][string]$Out)
$ErrorActionPreference = 'Stop'
$work = [IO.File]::ReadAllText($Job, [Text.Encoding]::UTF8) | ConvertFrom-Json
$results = New-Object System.Collections.ArrayList

function Save-Results {
  $json = ConvertTo-Json -InputObject @($results) -Depth 4
  [IO.File]::WriteAllText($Out, $json, (New-Object Text.UTF8Encoding $false))
}

# SolidWorks is called through IDispatch by name (InvokeMember), not through PowerShell's COM
# adapter: the adapter needs SolidWorks' type library, and on some computers looking it up fails
# with TYPE_E_ELEMENTNOTFOUND (0x8002802B) for every call.
$Invoke = [Reflection.BindingFlags]::InvokeMethod
$Get = [Reflection.BindingFlags]::GetProperty
$Set = [Reflection.BindingFlags]::SetProperty
function Call($o, [string]$name) {
  [object[]]$a = $args
  if ($a.Count -eq 0) { $a = $null }
  return [System.__ComObject].InvokeMember($name, $Invoke, $null, $o, $a)
}
function Prop($o, [string]$name) {
  [object[]]$a = $args
  if ($a.Count -eq 0) { $a = $null }
  return [System.__ComObject].InvokeMember($name, $Get, $null, $o, $a)
}
function Set-Prop($o, [string]$name, $value) {
  [void][System.__ComObject].InvokeMember($name, $Set, $null, $o, [object[]]@($value))
}
# A call whose last two arguments are returned by reference (errors and warnings).
function Call-Ref($o, [string]$name, [object[]]$a) {
  $mod = New-Object Reflection.ParameterModifier $a.Count
  $mod[$a.Count - 2] = $true
  $mod[$a.Count - 1] = $true
  $r = [System.__ComObject].InvokeMember($name, $Invoke, $null, $o, $a, [Reflection.ParameterModifier[]]@($mod), $null, $null)
  return @{ value = $r; errors = $a[$a.Count - 2]; warnings = $a[$a.Count - 1] }
}
# "Nothing" for an object argument.
$NoObject = New-Object Runtime.InteropServices.DispatchWrapper -ArgumentList @($null)

function Get-DocType([string]$file) {
  switch -regex ($file.ToLowerInvariant()) {
    '\.sldprt$' { return 1 }
    '\.sldasm$' { return 2 }
    '\.slddrw$' { return 3 }
    default { return 0 }
  }
}

$sw = $null
$started = $false
try { $sw = [Runtime.InteropServices.Marshal]::GetActiveObject('SldWorks.Application') } catch { $sw = $null }
if ($work.kind -eq 'writable') {
  # Files just checked out that are open read-only in a running SolidWorks: make them writable
  # there, so they can be saved without closing and opening them again. Never opens anything.
  foreach ($item in $work.items) {
    try {
      $doc = $null
      if ($null -ne $sw) { $doc = Call $sw 'GetOpenDocumentByName' ([string]$item.file) }
      if ($null -ne $doc -and (Call $doc 'IsOpenedReadOnly')) {
        if (-not (Call $doc 'SetReadOnlyState' $false)) { throw 'SolidWorks kept the file read-only.' }
        [void]$results.Add(@{ file = $item.file; changed = $true })
      } else {
        [void]$results.Add(@{ file = $item.file })
      }
    } catch {
      [void]$results.Add(@{ file = $item.file; error = $_.Exception.Message })
    }
  }
  Save-Results
  exit 0
}
if ($null -eq $sw) {
  try {
    $sw = New-Object -ComObject SldWorks.Application
    $started = $true
    Set-Prop $sw 'Visible' $false
  } catch {
    foreach ($item in $work.items) { [void]$results.Add(@{ file = $item.file; error = 'SolidWorks could not be started: ' + $_.Exception.Message }) }
    Save-Results
    exit 0
  }
}

function Open-Doc([string]$file) {
  $doc = Call $sw 'GetOpenDocumentByName' $file
  $wasOpen = $null -ne $doc
  if (-not $wasOpen) {
    $r = Call-Ref $sw 'OpenDoc6' @($file, (Get-DocType $file), 1, '', 0, 0)
    $doc = $r.value
    if ($null -eq $doc) { throw "SolidWorks could not open the file (error $($r.errors))." }
  }
  return @{ doc = $doc; wasOpen = $wasOpen }
}

function Close-Doc($o) {
  if (-not $o.wasOpen) { try { [void](Call $sw 'CloseDoc' (Call $o.doc 'GetPathName')) } catch { } }
}

foreach ($item in $work.items) {
  $o = $null
  try {
    $o = Open-Doc $item.file
    $doc = $o.doc
    if ($work.kind -eq 'properties') {
      if ($o.wasOpen -and (Call $doc 'GetSaveFlag')) { throw 'The file has unsaved changes in SolidWorks. Save it there first.' }
      if (Call $doc 'IsOpenedReadOnly') { [void](Call $doc 'SetReadOnlyState' $false) }
      $mgr = Prop (Prop $doc 'Extension') 'CustomPropertyManager' ''
      foreach ($p in $item.properties.PSObject.Properties) {
        # 30 = text, 2 = replace the value if the property exists
        [void](Call $mgr 'Add3' ([string]$p.Name) 30 ([string]$p.Value) 2)
      }
      $r = Call-Ref $doc 'Save3' @(1, 0, 0)
      if (-not $r.value) { throw "SolidWorks could not save the file (error $($r.errors))." }
    } else {
      $data = $NoObject
      if ((Get-DocType $item.file) -eq 3 -and $item.target.ToLowerInvariant().EndsWith('.pdf')) {
        # Every sheet of the drawing, not only the active one.
        $pdf = Call $sw 'GetExportFileData' 1
        if ($null -ne $pdf) { [void](Call $pdf 'SetSheets' 1 $null); $data = $pdf }
      }
      $r = Call-Ref (Prop $doc 'Extension') 'SaveAs' @([string]$item.target, 0, 1, $data, 0, 0)
      if (-not $r.value) { throw "SolidWorks could not save $($item.target) (error $($r.errors))." }
    }
    [void]$results.Add(@{ file = $item.file })
  } catch {
    [void]$results.Add(@{ file = $item.file; error = $_.Exception.Message })
  } finally {
    if ($null -ne $o) { Close-Doc $o }
  }
}

if ($started) { try { [void](Call $sw 'ExitApp') } catch { } }
Save-Results
`;

let cachedAvailable: boolean | null = null;

/** True when SolidWorks is installed on this (Windows) computer. */
export function solidWorksAvailable(): Promise<boolean> {
  if (process.platform !== 'win32') return Promise.resolve(false);
  if (cachedAvailable !== null) return Promise.resolve(cachedAvailable);
  return new Promise((resolve) => {
    execFile('reg', ['query', 'HKCR\\SldWorks.Application\\CLSID'], { windowsHide: true, timeout: 15_000 }, (err) => {
      cachedAvailable = !err;
      resolve(cachedAvailable);
    });
  });
}

/** Runs one job through the script. Every item gets a result, also when the script fails as a whole. */
async function runJob(kind: 'properties' | 'export' | 'writable', items: object[], files: string[]): Promise<BridgeResult[]> {
  if (!items.length) return [];
  if (!(await solidWorksAvailable())) return files.map((file) => ({ file, error: 'SolidWorks is not installed on this computer.' }));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'minivault-sw-'));
  const script = path.join(dir, 'bridge.ps1');
  const job = path.join(dir, 'job.json');
  const out = path.join(dir, 'result.json');
  try {
    // A byte order mark makes Windows PowerShell read the script as UTF-8.
    fs.writeFileSync(script, '﻿' + BRIDGE_SCRIPT);
    fs.writeFileSync(job, JSON.stringify({ kind, items }));
    const stderr = await new Promise<string>((resolve, reject) => {
      const child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-Job', job, '-Out', out], {
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      let err = '';
      child.stderr.on('data', (d) => (err += String(d)));
      // Opening big assemblies can take a while; give up after 20 minutes.
      const timer = setTimeout(() => child.kill(), 20 * 60_000);
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      child.on('close', () => {
        clearTimeout(timer);
        resolve(err);
      });
    });
    let parsed: BridgeResult[] = [];
    try {
      const raw = fs.readFileSync(out, 'utf8').replace(/^﻿/, '');
      const v = JSON.parse(raw) as BridgeResult[] | BridgeResult;
      parsed = Array.isArray(v) ? v : [v];
    } catch {
      const why = stderr.trim().split('\n').slice(-3).join(' ').trim() || 'SolidWorks did not answer.';
      return files.map((file) => ({ file, error: why }));
    }
    const byFile = new Map(parsed.map((r) => [path.resolve(r.file).toLowerCase(), r]));
    return files.map((file) => {
      const r = byFile.get(path.resolve(file).toLowerCase());
      if (!r) return { file, error: 'SolidWorks did not answer.' };
      return { file, ...(r.error ? { error: r.error } : {}), ...(r.changed ? { changed: true } : {}) };
    });
  } catch (e) {
    return files.map((file) => ({ file, error: (e as Error).message }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Writes custom properties into SolidWorks files and saves them in place. */
export function writeProperties(files: { file: string; properties: Record<string, string> }[]): Promise<BridgeResult[]> {
  return runJob('properties', files, files.map((f) => f.file));
}

/**
 * After a check-out: files that are open read-only in a running SolidWorks become writable there.
 * Does nothing (and starts nothing) when SolidWorks is not running.
 */
export function makeWritableInSolidWorks(files: string[]): Promise<BridgeResult[]> {
  return runJob('writable', files.map((file) => ({ file })), files);
}

/** Saves copies in another format: drawings as PDF, parts and assemblies as STEP. */
export function exportFiles(files: { file: string; target: string }[]): Promise<BridgeResult[]> {
  return runJob('export', files, files.map((f) => f.file));
}

/** The copy to make of a SolidWorks file when exporting, or null for other files. */
export function exportTarget(file: string): string | null {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.slddrw') return file.slice(0, -ext.length) + '.pdf';
  if (ext === '.sldprt' || ext === '.sldasm') return file.slice(0, -ext.length) + '.step';
  return null;
}
