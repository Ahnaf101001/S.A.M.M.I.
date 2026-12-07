<#
.SYNOPSIS
  S.A.M.M.I. Local Image Engine Setup & Auto-Calibration.
  Detects GPU VRAM + system RAM, picks safe launch flags (--lowvram, --fp16-vae, resolution, steps),
  installs a portable ComfyUI and a compact fast checkpoint, and registers it with S.A.M.M.I. through
  <InstallDir>\sammi-engine.json (S.A.M.M.I. auto-starts it on demand and unloads it when idle).
.PARAMETER InstallDir     Where to install (default: <S.A.M.M.I. folder>\..\Engines\ImageGen).
.PARAMETER Model          auto | sd15 | sdxl  (auto = by VRAM: <8 GB -> DreamShaper 8 (SD1.5), >=8 GB -> DreamShaper XL Turbo).
.PARAMETER CalibrateOnly  Only detect hardware and print / write the calibration (no downloads).
.PARAMETER Json           Print the calibration as JSON (for S.A.M.M.I.).
.PARAMETER SkipVerify     Don't start ComfyUI once after installing to verify it.
.PARAMETER NoPause        Don't wait for a key press at the end.
#>
param(
  [string]$InstallDir = '',
  [ValidateSet('auto', 'sd15', 'sdxl')][string]$Model = 'auto',
  [switch]$CalibrateOnly,
  [switch]$Json,
  [switch]$SkipVerify,
  [switch]$NoPause
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

function Step($m) { if (-not $Json) { Write-Host "`n==> $m" -ForegroundColor Cyan } }
function Ok($m) { if (-not $Json) { Write-Host "    $m" -ForegroundColor Green } }
function Info($m) { if (-not $Json) { Write-Host "    $m" -ForegroundColor Gray } }
function Warn($m) { if (-not $Json) { Write-Host "    $m" -ForegroundColor Yellow } }
function Done($code) { if (-not $NoPause -and -not $Json -and -not $CalibrateOnly) { Write-Host "`nPress Enter to close..."; [void](Read-Host) }; exit $code }

# ------------------------------------------------------------------ default install folder
if (-not $InstallDir) {
  $appRoot = Split-Path $PSScriptRoot -Parent           # dev: <repo>\scripts -> <repo>; installed: resources\scripts -> resources
  if ((Split-Path $appRoot -Leaf) -eq 'resources') { $InstallDir = Join-Path $env:LOCALAPPDATA 'S.A.M.M.I\Engines\ImageGen' }
  else { $InstallDir = Join-Path (Split-Path $appRoot -Parent) 'Engines\ImageGen' }
}
$InstallDir = [IO.Path]::GetFullPath($InstallDir)

# ------------------------------------------------------------------ 1. hardware detection
Step 'Detecting your hardware'
$gpuName = ''; $vramMB = 0; $vendor = 'none'
try {
  $smi = Get-Command nvidia-smi.exe -ErrorAction SilentlyContinue
  if (-not $smi -and (Test-Path "$env:SystemRoot\System32\nvidia-smi.exe")) { $smi = "$env:SystemRoot\System32\nvidia-smi.exe" }
  if ($smi) {
    $line = (& $smi --query-gpu=name,memory.total --format=csv,noheader,nounits 2>$null | Select-Object -First 1)
    if ($line) { $p = $line.Split(','); $gpuName = $p[0].Trim(); $vramMB = [int]$p[1].Trim(); $vendor = 'nvidia' }
  }
} catch {}
if ($vendor -eq 'none') {
  # qwMemorySize is the true 64-bit VRAM size (Win32_VideoController.AdapterRAM caps at 4 GB)
  $best = $null
  Get-ChildItem 'HKLM:\SYSTEM\ControlSet001\Control\Class\{4d36e968-e325-11ce-bfc1-08002be10318}' -ErrorAction SilentlyContinue | ForEach-Object {
    $q = Get-ItemProperty $_.PSPath -ErrorAction SilentlyContinue
    if ($q -and $q.'HardwareInformation.qwMemorySize') { $mb = [int]([int64]$q.'HardwareInformation.qwMemorySize' / 1MB); if (-not $best -or $mb -gt $best.mb) { $best = @{ name = "$($q.DriverDesc)"; mb = $mb } } }
  }
  if ($best) {
    $gpuName = $best.name; $vramMB = $best.mb
    if ($gpuName -match 'NVIDIA|GeForce|RTX|GTX|Quadro') { $vendor = 'nvidia' }
    elseif ($gpuName -match 'AMD|Radeon') { $vendor = 'amd' }
    elseif ($gpuName -match 'Arc') { $vendor = 'intel' }
    else { $vendor = 'none' }   # integrated graphics: CPU mode
  }
}
$ramGB = [math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB, 1)
$freeGB = 0
try { $drv = (Split-Path -Qualifier $InstallDir).TrimEnd(':'); $freeGB = [math]::Round((Get-PSDrive $drv).Free / 1GB, 1) } catch {}
Info ("GPU : {0} ({1}, {2} GB VRAM)" -f ($(if ($gpuName) { $gpuName } else { 'none detected' })), $vendor, [math]::Round($vramMB / 1024, 1))
Info ("RAM : {0} GB    Free space on install drive: {1} GB" -f $ramGB, $freeGB)

# ------------------------------------------------------------------ 2. calibration
Step 'Calibrating'
$vramGB = $vramMB / 1024
$prof = 'cpu'
if ($vendor -ne 'none') {
  if ($vramGB -ge 10) { $prof = 'high' } elseif ($vramGB -ge 7.5) { $prof = 'normal' } elseif ($vramGB -ge 3.5) { $prof = 'lowvram' } else { $prof = 'novram' }
}
$useModel = $Model
if ($useModel -eq 'auto') { if ($prof -in 'high', 'normal') { $useModel = 'sdxl' } else { $useModel = 'sd15' } }

$flags = @('--listen', '127.0.0.1', '--port', '8188', '--disable-auto-launch', '--preview-method', 'none')
switch ($prof) {
  'high'    { $flags += @('--fp16-vae') }
  'normal'  { $flags += @('--fp16-vae') }
  'lowvram' { $flags += @('--lowvram', '--fp16-vae', '--disable-smart-memory') }
  'novram'  { $flags += @('--novram', '--fp16-vae', '--disable-smart-memory') }
  'cpu'     { $flags += @('--cpu') }
}
if ($vendor -eq 'amd') { $flags += @('--use-split-cross-attention') }

if ($useModel -eq 'sdxl') {
  $ckpt = 'DreamShaperXL_Turbo_v2_1.safetensors'
  $ckptUrl = 'https://huggingface.co/Lykon/dreamshaper-xl-v2-turbo/resolve/main/DreamShaperXL_Turbo_v2_1.safetensors'
  $ckptGB = 6.9; $width = 1024; $height = 1024; $steps = 6; $cfg = 2.0; $sampler = 'dpmpp_sde'; $scheduler = 'karras'
} else {
  $ckpt = 'DreamShaper_8_pruned.safetensors'
  $ckptUrl = 'https://huggingface.co/Lykon/DreamShaper/resolve/main/DreamShaper_8_pruned.safetensors'
  $ckptGB = 2.1; $width = 512; $height = 512; $steps = 20; $cfg = 6.0; $sampler = 'dpmpp_2m'; $scheduler = 'karras'
  if ($prof -eq 'cpu') { $steps = 12 }
  if ($prof -in 'high', 'normal') { $width = 768; $height = 768; $steps = 24 }
}
$idle = switch ($prof) { 'high' { 15 } 'normal' { 10 } 'lowvram' { 3 } 'novram' { 2 } default { 5 } }
$build = switch ($vendor) { 'amd' { 'ComfyUI_windows_portable_amd.7z' } 'intel' { 'ComfyUI_windows_portable_intel.7z' } default { 'ComfyUI_windows_portable_nvidia.7z' } }

$root = Join-Path $InstallDir 'ComfyUI_windows_portable'
$cal = [ordered]@{
  kind = 'comfyui'; version = 1; profile = $prof; gpu = $gpuName; vendor = $vendor; vramMB = $vramMB; ramGB = $ramGB
  root = $root; python = (Join-Path $root 'python_embeded\python.exe'); main = (Join-Path $root 'ComfyUI\main.py')
  args = $flags; url = 'http://127.0.0.1:8188'; checkpoint = $ckpt; model = $useModel
  width = $width; height = $height; steps = $steps; cfg = $cfg; sampler = $sampler; scheduler = $scheduler
  idleUnloadMin = $idle; stopAfterIdleMin = 20; build = $build
  installedAt = (Get-Date).ToString('s')
}
Info ("Profile: {0}   Model: {1} ({2} GB)   {3}x{4}, {5} steps, cfg {6}" -f $prof, $ckpt, $ckptGB, $width, $height, $steps, $cfg)
Info ("Flags  : {0}" -f ($flags -join ' '))
Info ("Unload from VRAM after {0} min idle; stop the engine after 20 min idle and when S.A.M.M.I. exits." -f $idle)

if ($CalibrateOnly) {
  if ($Json) { $cal | ConvertTo-Json -Depth 5 -Compress } else { Ok 'Calibration only - nothing was downloaded.' }
  exit 0
}

# ------------------------------------------------------------------ 3. install ComfyUI portable
$needGB = 6 + $ckptGB
if ($freeGB -gt 0 -and $freeGB -lt $needGB) { Warn ("Only {0} GB free on that drive - about {1} GB is needed. Choose another folder with -InstallDir." -f $freeGB, $needGB); Done 2 }
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$dl = Join-Path $InstallDir '_downloads'
New-Item -ItemType Directory -Force -Path $dl | Out-Null
$curl = "$env:SystemRoot\System32\curl.exe"
function Fetch($url, $out) {
  if (Test-Path $curl) { & $curl -L --fail --retry 5 --retry-delay 3 -C - -o $out $url; if ($LASTEXITCODE -ne 0) { throw "download failed ($LASTEXITCODE): $url" } }
  else { Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing }
}

if (Test-Path $cal.main) { Ok "ComfyUI already installed in $root" }
else {
  Step "Downloading ComfyUI portable ($build)"
  $asset = $null
  try {
    $rel = Invoke-RestMethod 'https://api.github.com/repos/comfyanonymous/ComfyUI/releases/latest' -Headers @{ 'User-Agent' = 'SAMMI-Setup' } -TimeoutSec 30
    $asset = $rel.assets | Where-Object { $_.name -eq $build } | Select-Object -First 1
    Info ("ComfyUI {0}" -f $rel.tag_name)
  } catch { Warn 'GitHub API unavailable - using the direct latest-release link.' }
  $url = if ($asset) { $asset.browser_download_url } else { "https://github.com/comfyanonymous/ComfyUI/releases/latest/download/$build" }
  $archive = Join-Path $dl $build
  Fetch $url $archive
  Step 'Extracting (this takes a few minutes)'
  $7z = Join-Path $dl '7zr.exe'
  if (-not (Test-Path $7z)) { Fetch 'https://www.7-zip.org/a/7zr.exe' $7z }
  & $7z x $archive "-o$InstallDir" -y -bso0 -bsp1
  if ($LASTEXITCODE -ne 0) { throw "extraction failed ($LASTEXITCODE)" }
  if (-not (Test-Path $cal.main)) {
    $found = Get-ChildItem $InstallDir -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'ComfyUI\main.py') } | Select-Object -First 1
    if ($found) { $root = $found.FullName; $cal.root = $root; $cal.python = Join-Path $root 'python_embeded\python.exe'; $cal.main = Join-Path $root 'ComfyUI\main.py' }
    else { throw 'ComfyUI main.py not found after extraction' }
  }
  Remove-Item $archive -Force -ErrorAction SilentlyContinue
  Ok "ComfyUI installed in $root"
}

# ------------------------------------------------------------------ 4. checkpoint
$ckptDir = Join-Path $root 'ComfyUI\models\checkpoints'
New-Item -ItemType Directory -Force -Path $ckptDir | Out-Null
$ckptPath = Join-Path $ckptDir $ckpt
if ((Test-Path $ckptPath) -and ((Get-Item $ckptPath).Length -gt 1GB)) { Ok "Checkpoint already present: $ckpt" }
else {
  Step "Downloading checkpoint $ckpt (~$ckptGB GB)"
  Fetch $ckptUrl ($ckptPath + '.part')
  Move-Item ($ckptPath + '.part') $ckptPath -Force
  Ok 'Checkpoint ready'
}

# ------------------------------------------------------------------ 5. register with S.A.M.M.I.
$manifest = Join-Path $InstallDir 'sammi-engine.json'
[IO.File]::WriteAllText($manifest, ($cal | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
Ok "Registered with S.A.M.M.I.: $manifest"

# ------------------------------------------------------------------ 6. verify
if (-not $SkipVerify) {
  Step 'Verifying (starting ComfyUI once)'
  $log = Join-Path $InstallDir 'verify.log'
  $p = Start-Process -FilePath $cal.python -ArgumentList (@('-s', "`"$($cal.main)`"") + $flags) -WorkingDirectory $root -WindowStyle Hidden -PassThru -RedirectStandardError $log
  $okUp = $false
  for ($i = 0; $i -lt 90; $i++) {
    Start-Sleep 2
    try { $s = Invoke-RestMethod 'http://127.0.0.1:8188/system_stats' -TimeoutSec 2; $okUp = $true; break } catch {}
    if ($p.HasExited) { break }
  }
  if ($okUp) {
    $dev = $s.devices | Select-Object -First 1
    Ok ("ComfyUI is up ({0}, {1} MB VRAM free)" -f $dev.name, [math]::Round($dev.vram_free / 1MB))
    try { $ck = (Invoke-RestMethod 'http://127.0.0.1:8188/object_info/CheckpointLoaderSimple' -TimeoutSec 10).CheckpointLoaderSimple.input.required.ckpt_name[0]; Ok ("Checkpoints: {0}" -f ($ck -join ', ')) } catch {}
  } else { Warn "ComfyUI did not answer in 3 minutes - see $log. S.A.M.M.I. will retry when you ask for an image." }
  try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; & taskkill /T /F /PID $p.Id 2>$null | Out-Null } catch {}
}

Write-Host "`nLocal image engine ready. Ask S.A.M.M.I.: 'create an image of a misty mountain lake at sunrise'." -ForegroundColor Green
Write-Host "It starts automatically when needed and unloads from the GPU when idle." -ForegroundColor Green
Done 0
