<#
  S.A.M.M.I. - local voice engine setup (offline speech-to-text: faster-whisper, English + Bangla; offline neural voice: Kokoro).
  Used by the installed app (Settings -> Voice -> Install local Whisper, or the first-run wizard).
  Creates a Python virtual environment at -Target and installs faster-whisper (+ CUDA libraries when an NVIDIA GPU is present).
#>
param(
  [string]$Target = (Join-Path $env:LOCALAPPDATA 'S.A.M.M.I\python\.venv'),
  [switch]$NoGpu
)
$ErrorActionPreference = 'Stop'
$Host.UI.RawUI.WindowTitle = 'S.A.M.M.I. - voice engine setup'
function Say($m, $c = 'Cyan') { Write-Host "  $m" -ForegroundColor $c }

Write-Host "`n  S.A.M.M.I.  ::  local voice engine setup" -ForegroundColor Cyan
Write-Host '  ------------------------------------------'
try {
  $py = $null
  foreach ($v in '3.12', '3.11', '3.10') { try { $p = (& py "-$v" -c 'import sys;print(sys.executable)' 2>$null); if ($p) { $py = $p.Trim(); break } } catch {} }
  if (-not $py) {
    foreach ($c in "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe", "$env:LOCALAPPDATA\Programs\Python\Python311\python.exe", "$env:LOCALAPPDATA\Programs\Python\Python310\python.exe") { if (Test-Path $c) { $py = $c; break } }
  }
  if (-not $py) {
    Say 'Python 3.10-3.12 not found - installing Python 3.12 with winget...' Yellow
    winget install --id Python.Python.3.12 -e --silent --accept-package-agreements --accept-source-agreements | Out-Host
    $py = "$env:LOCALAPPDATA\Programs\Python\Python312\python.exe"
    if (-not (Test-Path $py)) { throw 'Python install failed. Install Python 3.12 from python.org, then run this again.' }
  }
  Say "Python: $py" Green
  if (-not (Test-Path "$Target\Scripts\python.exe")) { Say "Creating virtual environment: $Target"; New-Item -ItemType Directory -Force (Split-Path $Target) | Out-Null; & $py -m venv $Target }
  Say 'Installing faster-whisper (~ 200 MB)...'
  & "$Target\Scripts\python.exe" -m pip install --disable-pip-version-check -q --upgrade pip faster-whisper kokoro-onnx
  $nvidia = $false; try { $nvidia = [bool](Get-CimInstance Win32_VideoController | Where-Object Name -match 'NVIDIA') } catch {}
  if ($nvidia -and -not $NoGpu) { Say 'NVIDIA GPU found - installing CUDA libraries for GPU speech recognition (~ 900 MB)...'; & "$Target\Scripts\python.exe" -m pip install --disable-pip-version-check -q nvidia-cublas-cu12 'nvidia-cudnn-cu12==9.*' }
  Say 'Done. Restart S.A.M.M.I. (tray -> Stop, then start it again). The Whisper model downloads on first use.' Green
} catch {
  Say "Setup failed: $($_.Exception.Message)" Red
}
Write-Host ''
Read-Host '  Press Enter to close'
