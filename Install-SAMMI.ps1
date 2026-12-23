<#
.SYNOPSIS
  One-time installer: npm dependencies, build, local voice engine (Python + faster-whisper), Ollama + default
  free models, .env template and desktop shortcuts. Safe to re-run.
.PARAMETER SkipOllama   Don't install Ollama / pull models (cloud-only setup).
.PARAMETER SkipVoice    Don't install the local speech-to-text engine.
.PARAMETER Model        Ollama chat model to pull (default qwen2.5:3b, from which the custom sammi-qwen2.5:3b is created). Try llama3.2:3b, qwen2.5:7b (8 GB+ VRAM).
.PARAMETER VisionModel  Ollama vision model to pull (default qwen2.5vl:3b). Use "" to skip.
.PARAMETER ImageEngine  Also run Local Image Engine Setup & Auto-Calibration (portable ComfyUI + compact model, ~4 GB).
#>
param([switch]$SkipOllama, [switch]$SkipVoice, [string]$Model = 'qwen2.5:3b', [string]$VisionModel = 'qwen2.5vl:3b', [switch]$GpuVoice, [switch]$ImageEngine)
$ErrorActionPreference = 'Stop'
$Root = $PSScriptRoot
Set-Location $Root
function Step($m) { Write-Host "`n==> $m" -ForegroundColor Cyan }
function Ok($m) { Write-Host "    $m" -ForegroundColor Green }
function Warn($m) { Write-Host "    $m" -ForegroundColor Yellow }

Step 'Checking Node.js'
$node = Get-Command node -ErrorAction SilentlyContinue
if (-not $node) {
  Warn 'Node.js not found - installing Node.js LTS via winget'
  winget install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
Ok ("Node " + (node -v))

Step 'Installing npm dependencies'
npm install --no-audit --no-fund
Step 'Building S.A.M.M.I.'
npm run build
Ok 'Build complete'

if (-not $SkipVoice) {
  Step 'Installing local voice engine (faster-whisper + Kokoro neural voice, offline)'
  $py = $null
  foreach ($v in '3.12', '3.11', '3.10') { try { $p = (& py "-$v" -c 'import sys;print(sys.executable)' 2>$null); if ($p) { $py = $p.Trim(); break } } catch {} }
  if (-not $py) { Warn 'Python 3.10-3.12 not found - installing Python 3.12 via winget'; winget install --id Python.Python.3.12 -e --silent --accept-package-agreements --accept-source-agreements; $py = "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe" }
  $venv = Join-Path $Root 'python\.venv'
  if (-not (Test-Path "$venv\Scripts\python.exe")) { & $py -m venv $venv }
  & "$venv\Scripts\python.exe" -m pip install --disable-pip-version-check -q --upgrade pip faster-whisper kokoro-onnx
  if ($GpuVoice) { & "$venv\Scripts\python.exe" -m pip install -q nvidia-cublas-cu12 'nvidia-cudnn-cu12==9.*' }
  Ok 'Voice engine installed (the Whisper model downloads automatically on first start)'
}

if (-not $SkipOllama) {
  Step 'Setting up Ollama (free local AI, offline)'
  $ollama = "$env:LOCALAPPDATA\Programs\Ollama\ollama.exe"
  if (-not (Test-Path $ollama)) { winget install --id Ollama.Ollama -e --silent --accept-package-agreements --accept-source-agreements }
  try { Invoke-RestMethod http://127.0.0.1:11434/api/version -TimeoutSec 2 | Out-Null } catch { Start-Process $ollama -ArgumentList serve -WindowStyle Hidden; Start-Sleep 4 }
  & $ollama pull $Model
  if ($Model -eq 'qwen2.5:3b') {
    # S.A.M.M.I.'s own model: qwen2.5:3b + her identity, tool rules and 4 GB-GPU parameters (falls back to qwen2.5:3b if absent)
    & $ollama create sammi-qwen2.5:3b -f (Join-Path $Root 'ollama\Modelfile')
    if ($LASTEXITCODE -eq 0) { Ok 'Created sammi-qwen2.5:3b (S.A.M.M.I. persona + 4 GB tuning)' } else { Warn 'Could not create sammi-qwen2.5:3b - S.A.M.M.I. will use qwen2.5:3b' }
  }
  & $ollama pull nomic-embed-text
  if ($VisionModel) { & $ollama pull $VisionModel }
  Ok 'Ollama models ready'
}

if ($ImageEngine) {
  Step 'Local Image Engine Setup & Auto-Calibration'
  & (Join-Path $Root 'scripts\Setup-ImageEngine.ps1') -NoPause
} else {
  Ok 'Local image engine: skipped (run scripts\Setup-ImageEngine.ps1 or Settings > Media Studio any time)'
}

Step 'Configuration'
if (-not (Test-Path (Join-Path $Root '.env'))) { Copy-Item (Join-Path $Root '.env.example') (Join-Path $Root '.env'); Ok '.env created from .env.example (add API keys there or in the HUD Settings)' } else { Ok '.env already exists' }

Step 'Desktop shortcuts'
& (Join-Path $Root 'Create-Desktop-Shortcuts.ps1')

Write-Host "`nS.A.M.M.I. is installed. Start it with Start-SAMMI.bat or the desktop shortcut." -ForegroundColor Green
