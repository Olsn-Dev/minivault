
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
