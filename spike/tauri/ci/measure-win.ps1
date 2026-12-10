# Measures one Windows build for the v2 spike: folder size, zip size, and memory of the whole
# process tree (the app and its Chromium or WebView2 helpers) 15 s after start, on the sign-in
# screen of an empty userData. No vault, no sign-in, no network use beyond what the app does
# on its own at start.
param(
  [Parameter(Mandatory)] [string] $Label,
  [Parameter(Mandatory)] [string] $Folder,
  [Parameter(Mandatory)] [string] $Exe,
  [int] $Runs = 3
)
$ErrorActionPreference = 'Stop'

function Size-MB([string] $path) {
  [math]::Round(((Get-ChildItem $path -Recurse -File -Force | Measure-Object Length -Sum).Sum / 1MB), 1)
}

function Tree([int] $root) {
  $all = Get-CimInstance Win32_Process
  $ids = [System.Collections.Generic.HashSet[int]]::new()
  [void] $ids.Add($root)
  do {
    $grew = $false
    foreach ($p in $all) {
      if ($ids.Contains([int] $p.ParentProcessId) -and -not $ids.Contains([int] $p.ProcessId)) { [void] $ids.Add([int] $p.ProcessId); $grew = $true }
    }
  } while ($grew)
  $all | Where-Object { $ids.Contains([int] $_.ProcessId) }
}

$zip = Join-Path $env:RUNNER_TEMP "$Label.zip"
Remove-Item $zip -ErrorAction SilentlyContinue
Compress-Archive -Path (Join-Path $Folder '*') -DestinationPath $zip -CompressionLevel Optimal

$samples = @()
for ($i = 0; $i -lt $Runs; $i++) {
  $ud = Join-Path $env:RUNNER_TEMP "ud-$Label-$i"
  New-Item -ItemType Directory -Force -Path $ud | Out-Null
  $env:MINIVAULT_USER_DATA = $ud
  $p = Start-Process -FilePath $Exe -PassThru
  Start-Sleep -Seconds 15
  $procs = Tree $p.Id
  $samples += [pscustomobject]@{
    processes = @($procs).Count
    workingSetMB = [math]::Round((($procs | Measure-Object WorkingSetSize -Sum).Sum / 1MB), 1)
    privateMB = [math]::Round((($procs | Measure-Object PrivatePageCount -Sum).Sum / 1MB), 1)
    names = (($procs | ForEach-Object Name | Sort-Object -Unique) -join ', ')
  }
  foreach ($q in $procs) { Stop-Process -Id $q.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 3
}

function Median($values) { $s = @($values | Sort-Object); $s[[math]::Floor($s.Count / 2)] }
$result = [pscustomobject]@{
  label = $Label
  folderMB = Size-MB $Folder
  gitMB = if (Test-Path (Join-Path $Folder 'git')) { Size-MB (Join-Path $Folder 'git') } elseif (Test-Path (Join-Path $Folder 'resources/git')) { Size-MB (Join-Path $Folder 'resources/git') } else { 0 }
  zipMB = [math]::Round(((Get-Item $zip).Length / 1MB), 1)
  workingSetMB = Median ($samples | ForEach-Object workingSetMB)
  privateMB = Median ($samples | ForEach-Object privateMB)
  runs = $samples
}
$json = $result | ConvertTo-Json -Depth 4
Write-Host $json
$json | Out-File -Encoding utf8 (Join-Path $env:RUNNER_TEMP "measure-$Label.json")
"| $Label | $($result.zipMB) MB | $($result.folderMB) MB | $($result.gitMB) MB | $($result.workingSetMB) MB | $($result.privateMB) MB |" | Out-File -Append -Encoding utf8 $env:GITHUB_STEP_SUMMARY
