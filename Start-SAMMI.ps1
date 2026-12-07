<#
.SYNOPSIS
  Starts S.A.M.M.I. cleanly: checks prerequisites, starts Ollama if needed, launches the backend + HUD,
  waits for the health check and logs everything to logs\lifecycle.log.
.PARAMETER Hidden
  Start minimized to the system tray (used by auto-start at Windows login).
.PARAMETER NoOllama
  Do not auto-start the local Ollama server.
.PARAMETER Rebuild
  Force a rebuild of the app before launching.
.EXAMPLE
  .\Start-SAMMI.ps1
  .\Start-SAMMI.ps1 -Hidden
#>
[CmdletBinding()]
param([switch]$Hidden, [switch]$NoOllama, [switch]$Rebuild, [int]$TimeoutSec = 45)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$Root = $PSScriptRoot
Set-Location $Root
$Logs = Join-Path $Root 'logs'; $Run = Join-Path $Root 'run'
New-Item -ItemType Directory -Force -Path $Logs, $Run | Out-Null
$LifeLog = Join-Path $Logs 'lifecycle.log'

function Write-Log([string]$msg, [string]$level = 'INFO') {
  $line = '{0} [{1}] [start] {2}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $level, $msg
  Add-Content -Path $LifeLog -Value $line -Encoding utf8
  $color = @{ INFO = 'Cyan'; OK = 'Green'; WARN = 'Yellow'; ERROR = 'Red' }[$level]
  Write-Host ("  " + $msg) -ForegroundColor $color
}

function Get-Settings {
  $f = Join-Path $Root 'config\settings.json'
  if (Test-Path $f) { try { return Get-Content $f -Raw | ConvertFrom-Json } catch {} }
  return [pscustomobject]@{ controlPort = 47823; ollamaUrl = 'http://127.0.0.1:11434' }
}

function Test-Health([int]$port) {
  try { return Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -TimeoutSec 2 } catch { return $null }
}

Write-Host ''
Write-Host '  S.A.M.M.I.  ::  starting' -ForegroundColor Cyan
Write-Host '  ------------------------------------------' -ForegroundColor DarkCyan
Write-Log "Start requested (Hidden=$Hidden) from $Root"

$cfg = Get-Settings
$port = if ($cfg.controlPort) { [int]$cfg.controlPort } else { 47823 }

# ---- Already running? -> just summon the HUD
$h = Test-Health $port
if ($h) {
  Write-Log "S.A.M.M.I. is already running (pid $($h.pid)) - summoning HUD" 'OK'
  $tok = Join-Path $Run 'control.token'
  if ((Test-Path $tok) -and -not $Hidden) {
    try { Invoke-RestMethod -Method Post -Uri "http://127.0.0.1:$port/show" -Headers @{ 'x-sammi-token' = (Get-Content $tok -Raw).Trim() } -TimeoutSec 3 | Out-Null } catch {}
  }
  exit 0
}

# ---- Prerequisites
$electron = Join-Path $Root 'node_modules\electron\dist\electron.exe'
$node = Get-Command node -ErrorAction SilentlyContinue
if ($node) { Write-Log ("Node.js " + (& node -v)) 'OK' } else { Write-Log 'Node.js not found (only needed to install/build)' 'WARN' }

if (-not (Test-Path $electron)) {
  if (-not $node) { Write-Log 'Dependencies missing and Node.js is not installed. Install Node.js 20+ then run Install-SAMMI.ps1' 'ERROR'; exit 1 }
  Write-Log 'Installing npm dependencies (first run)...'
  & npm install --no-audit --no-fund 2>&1 | Out-File -Append -Encoding utf8 $LifeLog
  if (-not (Test-Path $electron)) { Write-Log 'npm install failed - see logs\lifecycle.log' 'ERROR'; exit 1 }
}

$mainJs = Join-Path $Root 'dist\main\main.js'
$needBuild = $Rebuild -or -not (Test-Path $mainJs) -or -not (Test-Path (Join-Path $Root 'dist\renderer\app.js'))
if (-not $needBuild) {
  $newest = Get-ChildItem (Join-Path $Root 'src') -Recurse -File | Sort-Object LastWriteTime -Descending | Select-Object -First 1
  if ($newest.LastWriteTime -gt (Get-Item $mainJs).LastWriteTime) { $needBuild = $true }
}
if ($needBuild) {
  if (-not $node) { Write-Log 'Build output missing and Node.js not installed' 'ERROR'; exit 1 }
  Write-Log 'Building S.A.M.M.I. (sources changed)...'
  & npm run build 2>&1 | Out-File -Append -Encoding utf8 $LifeLog
  if ($LASTEXITCODE -ne 0) { Write-Log 'Build failed - see logs\lifecycle.log' 'ERROR'; exit 1 }
  Write-Log 'Build complete' 'OK'
}

$py = Join-Path $Root 'python\.venv\Scripts\python.exe'
if (Test-Path $py) { Write-Log 'Local voice engine (faster-whisper) found' 'OK' } else { Write-Log 'Local voice engine not installed - voice will use cloud STT if a key is set (run Install-SAMMI.ps1)' 'WARN' }

# ---- Ollama (local, free, offline brain)
$ollamaUrl = if ($cfg.ollamaUrl) { $cfg.ollamaUrl } else { 'http://127.0.0.1:11434' }
# Low-VRAM defaults for a 4 GB GPU: unload idle models after 5 min, one request slot, one resident model, flash attention.
# Applied to the server we start, and saved as user defaults (only if you haven't set them) so the Ollama tray app uses them too.
$keep = if ($cfg.ollamaKeepAlive) { $cfg.ollamaKeepAlive } else { '5m' }
$ollamaEnv = [ordered]@{ OLLAMA_KEEP_ALIVE = $keep; OLLAMA_NUM_PARALLEL = '1'; OLLAMA_MAX_LOADED_MODELS = '1'; OLLAMA_FLASH_ATTENTION = '1' }
foreach ($k in $ollamaEnv.Keys) {
  Set-Item -Path "env:$k" -Value $ollamaEnv[$k]
  if (-not [Environment]::GetEnvironmentVariable($k, 'User')) { [Environment]::SetEnvironmentVariable($k, $ollamaEnv[$k], 'User'); Write-Log "Saved Ollama default $k=$($ollamaEnv[$k])" }
}
$ollamaUp = $false
try { Invoke-RestMethod "$ollamaUrl/api/version" -TimeoutSec 2 | Out-Null; $ollamaUp = $true } catch {}
if ($ollamaUp) { Write-Log 'Ollama server already running' 'OK' }
elseif (-not $NoOllama) {
  $ollamaExe = @("$env:LOCALAPPDATA\Programs\Ollama\ollama.exe", (Get-Command ollama -ErrorAction SilentlyContinue).Source) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
  if ($ollamaExe) {
    Write-Log 'Starting Ollama server...'
    $op = Start-Process -FilePath $ollamaExe -ArgumentList 'serve' -WindowStyle Hidden -PassThru
    Set-Content -Path (Join-Path $Run 'ollama.started') -Value $op.Id
    for ($i = 0; $i -lt 20 -and -not $ollamaUp; $i++) { Start-Sleep -Milliseconds 500; try { Invoke-RestMethod "$ollamaUrl/api/version" -TimeoutSec 1 | Out-Null; $ollamaUp = $true } catch {} }
    if ($ollamaUp) { Write-Log "Ollama started (pid $($op.Id))" 'OK' } else { Write-Log 'Ollama did not respond - continuing (cloud providers still work)' 'WARN' }
  } else { Write-Log 'Ollama not installed - offline mode unavailable (install from https://ollama.com or use Gemini/OpenAI)' 'WARN' }
}

# ---- Launch backend + HUD (single Electron process tree, no console window)
Remove-Item (Join-Path $Run 'ready') -ErrorAction SilentlyContinue
$argList = @('.')
if ($Hidden) { $argList += '--hidden' }
$env:SAMMI_LAUNCHER = '1'
$p = Start-Process -FilePath $electron -ArgumentList $argList -WorkingDirectory $Root -PassThru
Write-Log "Launched S.A.M.M.I. (launcher pid $($p.Id))"

$deadline = (Get-Date).AddSeconds($TimeoutSec)
$h = $null
while ((Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 500
  $h = Test-Health $port
  if ($h) { break }
  if ($p.HasExited -and -not (Test-Path (Join-Path $Run 'sammi.pid'))) { break }
}

if (-not $h) {
  Write-Log "S.A.M.M.I. did not become healthy within $TimeoutSec s - see logs\sammi.log" 'ERROR'
  exit 1
}

@{ pid = $h.pid; startedAt = (Get-Date).ToString('o'); hidden = [bool]$Hidden } | ConvertTo-Json | Set-Content (Join-Path $Run 'launcher.json') -Encoding utf8
Write-Log ("HEALTHY - pid {0}, provider {1} ({2}), {3} tools, Ollama {4}" -f $h.pid, $h.provider, $h.model, $h.tools, $(if ($h.ollama) { 'online' } else { 'offline' })) 'OK'
Write-Host ''
Write-Host '  Summon / hide HUD : Alt+Space      Talk: hold Space in HUD or Alt+Shift+S' -ForegroundColor Gray
Write-Host '  Stop              : Stop-SAMMI.bat  (or tray icon > Stop, or HUD Shutdown)' -ForegroundColor Gray
Write-Host ''
exit 0
