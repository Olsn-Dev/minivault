# Shared helpers for the installer test steps in .github/workflows/release.yml.
# Each step dot-sources this file, so every part has its own timeout and its own log.

$ErrorActionPreference = "Stop"
$setup = Get-ChildItem release\*-setup.exe | Select-Object -First 1
$dir = "$env:RUNNER_TEMP\MiniVault-installed"
$logs = "$env:RUNNER_TEMP\installer-logs"
New-Item -ItemType Directory -Force -Path $logs | Out-Null

function Show-Diagnostics {
  Get-Process | Where-Object { $_.Path -like "$dir*" -or $_.Name -like "*unins*" -or $_.Name -like "*setup*" -or $_.Name -like "*.tmp" } |
    Format-Table Id, Name, Path -AutoSize | Out-String | Write-Host
  Get-ChildItem $logs -ErrorAction SilentlyContinue | ForEach-Object { Write-Host "--- $($_.Name)"; Get-Content $_.FullName | Select-Object -Last 40 }
}

# Prints the lines of $log written since the last call, so a slow step shows what it is doing.
$script:printed = @{}
function Write-NewLines([string]$log) {
  if (-not $log -or -not (Test-Path $log)) { return }
  $lines = @(Get-Content $log -ErrorAction SilentlyContinue)
  $from = [int]$script:printed[$log]
  if ($lines.Count -gt $from) {
    $lines[$from..($lines.Count - 1)] | ForEach-Object { Write-Host "  | $_" }
    $script:printed[$log] = $lines.Count
  }
}

# Runs a program and waits at most $seconds (Start-Process -Wait has no limit), printing
# $log as it grows and a heartbeat every 30 seconds.
function Invoke-Bounded([string]$file, [string[]]$arguments, [int]$seconds, [string]$log = "") {
  Write-Host "> $file $($arguments -join ' ')  (at most $seconds s)"
  $p = Start-Process -FilePath $file -ArgumentList $arguments -PassThru
  $null = $p.Handle  # so ExitCode is available after it quits
  $start = Get-Date
  while (-not $p.WaitForExit(5000)) {
    Write-NewLines $log
    $elapsed = [int]((Get-Date) - $start).TotalSeconds
    if ($elapsed % 30 -lt 5) { Write-Host "  ... still running after $elapsed s" }
    if ($elapsed -ge $seconds) {
      Show-Diagnostics
      Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue
      throw "$file did not finish within $seconds seconds"
    }
  }
  Write-NewLines $log
  Write-Host "  exit code $($p.ExitCode) after $([int]((Get-Date) - $start).TotalSeconds) s"
  return $p.ExitCode
}

# Stops every MiniVault process of the installed copy, including helpers started late.
function Stop-MiniVault {
  for ($i = 0; $i -lt 15; $i++) {
    $left = Get-Process MiniVault -ErrorAction SilentlyContinue | Where-Object { $_.Path -like "$dir*" }
    if (-not $left) { return }
    $left | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Seconds 2
  }
  Show-Diagnostics
  throw "MiniVault processes would not stop"
}

# Stops everything the installer tests started: the installed app, the installer and the
# uninstaller, and their temporary copies (is-*.tmp, _iu*.tmp). Each step calls it when it ends,
# also when it fails: a process left running keeps the step's output open, and the step then
# never ends, not even at its timeout (the in-app update test hung like this on windows-11-arm in
# 1.2.5 and 1.2.7).
function Stop-TestProcesses {
  Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.Id -ne $PID -and ($_.Path -like "$dir*" -or $_.Path -like "$env:RUNNER_TEMP\*" -or $_.Path -like "*\is-*.tmp\*" -or $_.Name -like "*-setup*" -or $_.Name -like "unins*" -or $_.Name -like "_iu*") } |
    ForEach-Object {
      Write-Host "  stopping $($_.Name) ($($_.Id)) $($_.Path)"
      Stop-Process -Id $_.Id -Force -ErrorAction SilentlyContinue
    }
}
