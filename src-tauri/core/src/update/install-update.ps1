param([int]$AppPid, [string]$NewDir, [string]$AppDir, [string]$Exe, [string]$Staging = "", [string]$Launch = "")
$ErrorActionPreference = "Stop"
$log = Join-Path $env:TEMP "minivault-update.log"
function Log($m) { Add-Content -Path $log -Value ("{0}  {1}" -f (Get-Date -Format s), $m) }
function Start-App($dir) {
  if ($Launch) { & $Launch $dir } else { Start-Process -FilePath (Join-Path $dir $Exe) }
}
Log "update: waiting for $AppPid"
try { Wait-Process -Id $AppPid -Timeout 60 -ErrorAction SilentlyContinue } catch {}
Start-Sleep -Milliseconds 500
$backup = "$AppDir.old"
if (Test-Path $backup) { Remove-Item $backup -Recurse -Force }
$moved = $false
for ($i = 0; $i -lt 20 -and -not $moved; $i++) {
  try { Move-Item -LiteralPath $AppDir -Destination $backup; $moved = $true }
  catch { Log "retry move old: $($_.Exception.Message)"; Start-Sleep -Milliseconds 500 }
}
if (-not $moved) { Log "could not move old app folder"; Start-App $AppDir; exit 1 }
try {
  Move-Item -LiteralPath $NewDir -Destination $AppDir
} catch {
  Log "could not move new app folder: $($_.Exception.Message)"
  Move-Item -LiteralPath $backup -Destination $AppDir
  Start-App $AppDir
  exit 1
}
Start-App $AppDir
Start-Sleep -Seconds 2
try { Remove-Item $backup -Recurse -Force } catch { Log "old copy left at $backup" }
if ($Staging -and (Test-Path $Staging)) { try { Remove-Item $Staging -Recurse -Force } catch {} }
Log "update: done"
