<#
.SYNOPSIS
  Stops S.A.M.M.I. completely: graceful shutdown via the local control API (HUD, scheduler, voice/vision
  workers, telemetry samplers), then sweeps the process tree so zero S.A.M.M.I. processes remain.
.PARAMETER Force
  Emergency cleanup: skip the graceful request and kill every S.A.M.M.I. process immediately.
.PARAMETER KeepOllama
  Leave the Ollama server running even if Start-SAMMI started it.
.EXAMPLE
  .\Stop-SAMMI.ps1
  .\Stop-SAMMI.ps1 -Force
#>
[CmdletBinding()]
param([switch]$Force, [switch]$KeepOllama, [int]$GraceSec = 10)

$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$Root = $PSScriptRoot
$Logs = Join-Path $Root 'logs'; $Run = Join-Path $Root 'run'
New-Item -ItemType Directory -Force -Path $Logs, $Run | Out-Null
$LifeLog = Join-Path $Logs 'lifecycle.log'
$RootLower = $Root.ToLower()

function Write-Log([string]$msg, [string]$level = 'INFO') {
  $line = '{0} [{1}] [stop] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $level, $msg
  Add-Content -Path $LifeLog -Value $line -Encoding utf8
  $color = @{ INFO = 'Cyan'; OK = 'Green'; WARN = 'Yellow'; ERROR = 'Red' }[$level]
  Write-Host ("  " + $msg) -ForegroundColor $color
}

function Get-SammiProcesses {
  # Every process that belongs to this S.A.M.M.I. install: Electron (main/GPU/renderer/utility), the Python
  # STT worker, plus all their descendants (PowerShell telemetry sampler, nvidia-smi stream, ...).
  # Matching is deliberately narrow (own executables + STT worker script) so editors/terminals that merely
  # have this folder open are never touched.
  $all = @(Get-CimInstance Win32_Process -ErrorAction SilentlyContinue)
  $own = @($all | Where-Object {
      $exe = "$($_.ExecutablePath)".ToLower(); $cl = "$($_.CommandLine)".ToLower()
      if ($_.ProcessId -eq $PID) { $false }
      elseif ($exe.StartsWith($RootLower)) { $true }                                                  # electron.exe, venv python.exe
      elseif ($_.Name -like 'python*.exe' -and $cl.Contains('stt_server.py') -and $cl.Contains($RootLower)) { $true }  # base interpreter spawned by venv
      elseif ($_.Name -eq 'nvidia-smi.exe' -and $cl.Contains('-lms ') -and $cl.Contains('utilization.gpu,memory.used')) { $true }  # telemetry stream
      else { $false }
    })
  $ids = New-Object 'System.Collections.Generic.HashSet[int]'
  foreach ($p in $own) { [void]$ids.Add([int]$p.ProcessId) }
  # descendants
  $changed = $true
  while ($changed) {
    $changed = $false
    foreach ($p in $all) { if ($ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)) { $changed = $true } }
  }
  [void]$ids.Remove($PID)
  return @($all | Where-Object { $ids.Contains([int]$_.ProcessId) })
}

Write-Host ''
Write-Host '  S.A.M.M.I.  ::  stopping' -ForegroundColor Cyan
Write-Host '  ------------------------------------------' -ForegroundColor DarkCyan
Write-Log "Stop requested (Force=$Force)"

$port = 47823
try { $port = [int]((Get-Content (Join-Path $Root 'config\settings.json') -Raw | ConvertFrom-Json).controlPort) } catch {}

# ---- 1. Graceful shutdown
if (-not $Force) {
  $tokFile = Join-Path $Run 'control.token'
  $healthy = $false
  # Up to 3 tries: a single slow disk write in the app (seconds after start-up on a slow drive) must not turn a graceful
  # shutdown into a forced one.
  foreach ($try in 1..3) {
    try { Invoke-RestMethod "http://127.0.0.1:$port/health" -TimeoutSec 3 | Out-Null; $healthy = $true; break } catch { Start-Sleep -Milliseconds 300 }
  }
  if ($healthy -and (Test-Path $tokFile)) {
    try {
      Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/shutdown" -Headers @{ 'x-sammi-token' = (Get-Content $tokFile -Raw).Trim() } -TimeoutSec 3 | Out-Null
      Write-Log 'Graceful shutdown requested (HUD, scheduler, voice/vision workers, telemetry)'
    } catch { Write-Log "Graceful request failed: $($_.Exception.Message)" 'WARN' }
    $deadline = (Get-Date).AddSeconds($GraceSec)
    while ((Get-Date) -lt $deadline -and (Get-SammiProcesses).Count -gt 0) { Start-Sleep -Milliseconds 400 }
  } elseif (-not $healthy) {
    Write-Log 'S.A.M.M.I. control API not responding - cleaning up any leftover processes'
  }
}

# ---- 2. Sweep: anything still alive gets terminated (children first)
$left = @(Get-SammiProcesses)
if ($left.Count) {
  Write-Log ("Terminating {0} remaining process(es): {1}" -f $left.Count, (($left | ForEach-Object { "$($_.Name)#$($_.ProcessId)" }) -join ', ')) 'WARN'
  foreach ($p in ($left | Sort-Object ProcessId -Descending)) { Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }
  Start-Sleep -Milliseconds 700
}

# ---- 3. Ollama (only if Start-SAMMI started it)
$ollFile = Join-Path $Run 'ollama.started'
if ((Test-Path $ollFile) -and -not $KeepOllama) {
  $oid = [int](Get-Content $ollFile -Raw).Trim()
  $op = Get-Process -Id $oid -ErrorAction SilentlyContinue
  if ($op -and $op.ProcessName -like 'ollama*') {
    Stop-Process -Id $oid -Force -ErrorAction SilentlyContinue
    Get-CimInstance Win32_Process -Filter "Name='ollama.exe' OR Name='ollama_llama_server.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.ParentProcessId -eq $oid } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Write-Log "Stopped Ollama server started by S.A.M.M.I. (pid $oid)"
  }
  Remove-Item $ollFile -ErrorAction SilentlyContinue
}

# ---- 4. Verify + clean run files
foreach ($f in 'sammi.pid', 'control.token', 'ready', 'launcher.json') { Remove-Item (Join-Path $Run $f) -ErrorAction SilentlyContinue }
$final = @(Get-SammiProcesses)
if ($final.Count -eq 0) {
  Write-Log 'S.A.M.M.I. stopped - 0 leftover processes' 'OK'
  Write-Host ''
  exit 0
} else {
  Write-Log ("{0} process(es) could not be stopped: {1}" -f $final.Count, (($final | ForEach-Object { "$($_.Name)#$($_.ProcessId)" }) -join ', ')) 'ERROR'
  exit 1
}
