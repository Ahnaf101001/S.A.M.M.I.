<#
.SYNOPSIS
  S.A.M.M.I. Local Image Engine Setup & Auto-Calibration.
  Detects GPU VRAM + system RAM, picks safe launch flags (--lowvram, --fp16-vae, resolution, steps),
  installs a portable ComfyUI (default) or Stable Diffusion WebUI Forge and a compact fast checkpoint, and registers
  it with S.A.M.M.I. through sammi-engine.json (S.A.M.M.I. auto-starts it on demand and unloads it when idle).
.PARAMETER InstallDir     Where to install (default: <S.A.M.M.I. folder>\..\Engines\ImageGen). Forge goes into <InstallDir>\Forge.
.PARAMETER Engine         comfyui (default; most robust on 4-8 GB cards) | forge (Stable Diffusion WebUI Forge one-click package, NVIDIA only).
.PARAMETER AcceptUnverifiedForge  Forge's official package has no published SHA-256. Without this switch the script stops
                          before downloading it; with it, the exact byte size is checked and the computed SHA-256 is recorded.
.PARAMETER Model          auto | sd15 | sdxl  (auto = by VRAM: <8 GB -> DreamShaper 8 (SD1.5), >=8 GB -> DreamShaper XL Turbo).
.PARAMETER CalibrateOnly  Only detect hardware and print / write the calibration (no downloads).
.PARAMETER Json           Print the calibration as JSON (for S.A.M.M.I.).
.PARAMETER SkipVerify     Don't start ComfyUI once after installing to verify it.
.PARAMETER NoPause        Don't wait for a key press at the end.
#>
param(
  [string]$InstallDir = '',
  [ValidateSet('auto', 'sd15', 'sdxl')][string]$Model = 'auto',
  [ValidateSet('comfyui', 'forge')][string]$Engine = 'comfyui',
  [switch]$AcceptUnverifiedForge,
  [switch]$CalibrateOnly,
  [switch]$Json,
  [switch]$SkipVerify,
  [switch]$NoPause,
  # answer "yes" to the download-size confirmation (the HUD and the installer ask first, then pass -Yes)
  [switch]$Yes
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
# Forge lives in its own sub-folder so a ComfyUI install (and its sammi-engine.json) can stay side by side
if ($Engine -eq 'forge' -and (Split-Path $InstallDir -Leaf) -ne 'Forge') { $InstallDir = Join-Path $InstallDir 'Forge' }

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
$osName = ''; $cpuName = ''; $cores = 0; $driver = ''; $cuda = ''
try { $os = Get-CimInstance Win32_OperatingSystem; $osName = "$($os.Caption) $($os.Version)" } catch {}
try { $cpu = Get-CimInstance Win32_Processor | Select-Object -First 1; $cpuName = "$($cpu.Name)".Trim(); $cores = [int]$cpu.NumberOfLogicalProcessors } catch {}
if ($vendor -eq 'nvidia' -and $smi) {
  try { $driver = "$(& $smi --query-gpu=driver_version --format=csv,noheader 2>$null | Select-Object -First 1)".Trim() } catch {}
  try { $hdr = (& $smi 2>$null | Out-String); if ($hdr -match 'CUDA (?:UMD )?Version:\s*([\d.]+)') { $cuda = $Matches[1] } } catch {}
}
Info ("OS  : {0}" -f $osName)
Info ("CPU : {0} ({1} threads)" -f $cpuName, $cores)
Info ("GPU : {0} ({1}, {2} GB VRAM)" -f ($(if ($gpuName) { $gpuName } else { 'none detected' })), $vendor, [math]::Round($vramMB / 1024, 1))
if ($vendor -eq 'nvidia') { Info ("CUDA: driver {0}, supports CUDA {1}" -f $(if ($driver) { $driver } else { '?' }), $(if ($cuda) { $cuda } else { '?' })) }
Info ("RAM : {0} GB    Free space on install drive: {1} GB" -f $ramGB, $freeGB)
if ($osName -and $osName -notmatch 'Windows 1[01]') { Warn 'Windows 10 or 11 (64-bit) is required for the ComfyUI portable build.' }
if ($vendor -eq 'nvidia' -and $cuda -and [version]$cuda -lt [version]'12.1') { Warn "Your NVIDIA driver only supports CUDA $cuda - update the GeForce driver for the current ComfyUI build (it needs CUDA 12.1+)." }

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
# Forge launch flags (its own memory manager; the one-click package is CUDA-only)
$forgeFlags = @('--api', '--port', '7860', '--skip-version-check')
switch ($prof) {
  'lowvram' { $forgeFlags += @('--always-offload-from-vram') }
  'novram'  { $forgeFlags += @('--always-no-vram') }
  'cpu'     { $forgeFlags += @('--always-cpu', '--skip-torch-cuda-test') }
}
$idle = switch ($prof) { 'high' { 15 } 'normal' { 10 } 'lowvram' { 3 } 'novram' { 2 } default { 5 } }
$build = switch ($vendor) { 'amd' { 'ComfyUI_windows_portable_amd.7z' } 'intel' { 'ComfyUI_windows_portable_intel.7z' } default { 'ComfyUI_windows_portable_nvidia.7z' } }

$forgeAsset = 'webui_forge_cu121_torch231.7z'
$forgeSize = [int64]1870203670     # official release asset size (GitHub release "latest", Feb 2024) - used if the API is unreachable
if ($Engine -eq 'forge') {
  $root = Join-Path $InstallDir ($forgeAsset -replace '\.7z$', '')
  # the one-click archive has no top-level folder: system\, webui\ and run.bat land directly in the install folder
  if (Test-Path (Join-Path $InstallDir 'webui\launch.py')) { $root = $InstallDir }
  $cal = [ordered]@{
    kind = 'forge'; version = 1; profile = $prof; gpu = $gpuName; vendor = $vendor; vramMB = $vramMB; ramGB = $ramGB
    root = $root; python = (Join-Path $root 'system\python\python.exe'); main = (Join-Path $root 'webui\launch.py'); cwd = (Join-Path $root 'webui')
    args = $forgeFlags; url = 'http://127.0.0.1:7860'; checkpoint = $ckpt; model = $useModel
    width = $width; height = $height; steps = $steps; cfg = $cfg; sampler = $sampler; scheduler = $scheduler
    idleUnloadMin = $idle; stopAfterIdleMin = 20; build = $forgeAsset
    upscaler = 'R-ESRGAN 4x+'
    os = $osName; cpu = $cpuName; cudaDriver = $cuda
    installedAt = (Get-Date).ToString('s')
  }
} else {
$root = Join-Path $InstallDir 'ComfyUI_windows_portable'
$cal = [ordered]@{
  kind = 'comfyui'; version = 1; profile = $prof; gpu = $gpuName; vendor = $vendor; vramMB = $vramMB; ramGB = $ramGB
  root = $root; python = (Join-Path $root 'python_embeded\python.exe'); main = (Join-Path $root 'ComfyUI\main.py')
  args = $flags; url = 'http://127.0.0.1:8188'; checkpoint = $ckpt; model = $useModel
  width = $width; height = $height; steps = $steps; cfg = $cfg; sampler = $sampler; scheduler = $scheduler
  idleUnloadMin = $idle; stopAfterIdleMin = 20; build = $build
  upscaler = 'RealESRGAN_x4plus.pth'
  os = $osName; cpu = $cpuName; cudaDriver = $cuda
  installedAt = (Get-Date).ToString('s')
}
}
# Why ComfyUI: on <= 8 GB cards its memory manager (lowvram offloading, tiled VAE / upscaling) is the most robust,
# and one portable folder needs no system Python. Forge / Automatic1111 are detected and used if already installed.
$why = switch ($prof) { 'cpu' { 'no supported GPU - ComfyUI runs on the CPU (slow, but it works)' } 'novram' { 'very little VRAM - ComfyUI can run fully offloaded' } 'lowvram' { 'about 4-6 GB VRAM - ComfyUI offloads layers instead of crashing' } default { 'plenty of VRAM - ComfyUI with SDXL for native 1024 px' } }
Info ("Recommended engine: ComfyUI portable ({0})" -f $why)
if ($Engine -eq 'forge') {
  Info 'Selected engine: Stable Diffusion WebUI Forge (one-click package)'
  if ($vendor -ne 'nvidia' -and -not $CalibrateOnly) { Warn 'The Forge one-click package needs an NVIDIA GPU. Use the ComfyUI engine on this PC.'; Done 5 }
}
Info ("Profile: {0}   Model: {1} ({2} GB)   {3}x{4}, {5} steps, cfg {6}" -f $prof, $ckpt, $ckptGB, $width, $height, $steps, $cfg)
Info ("Flags  : {0}" -f ($cal.args -join ' '))
Info ("Unload from VRAM after {0} min idle; stop the engine after 20 min idle and when S.A.M.M.I. exits." -f $idle)

if ($CalibrateOnly) {
  if ($Json) { $cal | ConvertTo-Json -Depth 5 -Compress } else { Ok 'Calibration only - nothing was downloaded.' }
  exit 0
}

# ------------------------------------------------------------------ 3. install the engine
$needGB = 6 + $ckptGB
if ($freeGB -gt 0 -and $freeGB -lt $needGB) { Warn ("Only {0} GB free on that drive - about {1} GB is needed. Choose another folder with -InstallDir." -f $freeGB, $needGB); Done 2 }
$haveEngine = (Test-Path $cal.main) -and (Test-Path $cal.python)
# Forge: the official package has no published checksum - stop before downloading unless the user accepted that
$forgeMeta = $null; $forgeDigest = ''
if ($Engine -eq 'forge' -and -not $haveEngine) {
  try {
    $rel = Invoke-RestMethod 'https://api.github.com/repos/lllyasviel/stable-diffusion-webui-forge/releases/tags/latest' -Headers @{ 'User-Agent' = 'SAMMI-Setup' } -TimeoutSec 30
    $forgeMeta = $rel.assets | Where-Object { $_.name -eq $forgeAsset } | Select-Object -First 1
    if ($forgeMeta) { $forgeSize = [int64]$forgeMeta.size }
  } catch { Warn 'GitHub API unavailable - using the known asset size.' }
  if ($forgeMeta -and "$($forgeMeta.digest)" -match '^sha256:([0-9a-f]{64})$') { $forgeDigest = $Matches[1] }
  if (-not $forgeDigest -and -not $AcceptUnverifiedForge) {
    Warn 'The official Forge package has no published SHA-256 checksum, so it cannot be verified.'
    Warn 'Nothing was downloaded. To continue anyway (exact size checked, computed SHA-256 recorded), run again with -AcceptUnverifiedForge, or choose the ComfyUI engine (checksum-verified).'
    Done 6
  }
}
# The same checkpoint in a sibling ComfyUI install (Forge goes in <InstallDir>\Forge next to it) is hard-linked, not downloaded.
$siblingCkpt = @(
  (Join-Path $InstallDir "ComfyUI_windows_portable\ComfyUI\models\checkpoints\$ckpt"),
  (Join-Path (Split-Path $InstallDir -Parent) "ComfyUI_windows_portable\ComfyUI\models\checkpoints\$ckpt")
) | Where-Object { (Test-Path $_) -and ((Get-Item $_).Length -gt 1GB) } | Select-Object -First 1
if ($siblingCkpt -and $Engine -eq 'forge') { $ckptGB = 0 }
# large downloads only with consent
$engineDlGB = $(if ($haveEngine) { 0 } elseif ($Engine -eq 'forge') { [math]::Round($forgeSize / 1GB, 1) } else { 2.0 })
$dlGB = $engineDlGB + $ckptGB + 0.07
if (-not $Yes) {
  if ($Json -or -not [Environment]::UserInteractive) { Warn 'Run again with -Yes to confirm the download.'; Done 3 }
  $engName = $(if ($Engine -eq 'forge') { 'Forge one-click package' } else { 'ComfyUI portable' })
  Write-Host ("`n    About to download ~{0:N1} GB into {1}" -f $dlGB, $InstallDir) -ForegroundColor White
  Write-Host ("      {0}{1}, {2} ({3} GB), Real-ESRGAN x4 upscaler (64 MB)" -f $engName, $(if ($haveEngine) { ' (already installed)' } else { " (~$engineDlGB GB)" }), $ckpt, $ckptGB) -ForegroundColor Gray
  $ans = Read-Host '    Continue? [Y/n]'
  if ($ans -and $ans -notmatch '^(y|yes)$') { Warn 'Cancelled - nothing was downloaded.'; Done 4 }
}
New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$dl = Join-Path $InstallDir '_downloads'
New-Item -ItemType Directory -Force -Path $dl | Out-Null
$curl = "$env:SystemRoot\System32\curl.exe"
function Fetch($url, $out) {
  if (Test-Path $curl) { & $curl -L --fail --retry 5 --retry-delay 3 -C - -o $out $url; if ($LASTEXITCODE -ne 0) { throw "download failed ($LASTEXITCODE): $url" } }
  else { Invoke-WebRequest -Uri $url -OutFile $out -UseBasicParsing }
}
# 7z archives: Windows 11's built-in tar (libarchive) first - no extra download; the 7-Zip console extractor only as a fallback
function Expand-7z($archive, $dest) {
  $tar = "$env:SystemRoot\System32\tar.exe"
  if (Test-Path $tar) {
    & $tar -xf $archive -C $dest
    if ($LASTEXITCODE -eq 0) { return }
    Warn "Windows tar could not unpack the archive ($LASTEXITCODE) - falling back to 7-Zip."
  }
  $7z = Join-Path $dl '7zr.exe'
  if (-not (Test-Path $7z)) { Fetch 'https://www.7-zip.org/a/7zr.exe' $7z }
  & $7z x $archive "-o$dest" -y -bso0 -bsp1
  if ($LASTEXITCODE -ne 0) { throw "extraction failed ($LASTEXITCODE)" }
}
function Test-Sha($file, $want, $label) {
  Info "Verifying $label SHA-256..."
  $got = (Get-FileHash $file -Algorithm SHA256).Hash.ToLower()
  if ($got -ne $want) { Remove-Item $file -Force; throw "$label checksum mismatch (got $got, expected $want) - the corrupt file was deleted; run setup again" }
  Ok "$label checksum verified"
}

if ($haveEngine) {
  Ok ("{0} already installed in {1}" -f $(if ($Engine -eq 'forge') { 'Forge' } else { 'ComfyUI' }), $root)
  # keep the package checksum recorded by the first install (the archive itself is deleted after extraction)
  $oldManifest = Join-Path $InstallDir 'sammi-engine.json'
  if (Test-Path $oldManifest) { try { $old = Get-Content $oldManifest -Raw | ConvertFrom-Json; if ($old.packageSha256) { $cal.packageSha256 = $old.packageSha256 } } catch { } }
}
elseif ($Engine -eq 'forge') {
  Step ("Downloading Forge ({0}, ~{1} GB)" -f $forgeAsset, [math]::Round($forgeSize / 1GB, 1))
  $url = $(if ($forgeMeta) { $forgeMeta.browser_download_url } else { "https://github.com/lllyasviel/stable-diffusion-webui-forge/releases/download/latest/$forgeAsset" })
  if ($url -notmatch '^https://github\.com/lllyasviel/stable-diffusion-webui-forge/releases/download/') { throw "unexpected download location: $url" }
  $archive = Join-Path $dl $forgeAsset
  Fetch $url $archive
  $len = (Get-Item $archive).Length
  if ($len -ne $forgeSize) { Remove-Item $archive -Force; throw "Forge package size mismatch ($len bytes, expected $forgeSize) - the file was deleted; run setup again" }
  Ok "Size matches the official release ($len bytes)"
  if ($forgeDigest) { Test-Sha $archive $forgeDigest 'Forge package' }
  else { $cal.packageSha256 = (Get-FileHash $archive -Algorithm SHA256).Hash.ToLower(); Warn ("No published checksum - recorded SHA-256 {0} in sammi-engine.json (accepted with -AcceptUnverifiedForge)." -f $cal.packageSha256) }
  Step 'Extracting (this takes a few minutes)'
  Expand-7z $archive $InstallDir
  if (-not (Test-Path $cal.main)) {
    $found = @(Get-Item $InstallDir) + @(Get-ChildItem $InstallDir -Directory) | Where-Object { Test-Path (Join-Path $_.FullName 'webui\launch.py') } | Select-Object -First 1
    if ($found) { $root = $found.FullName; $cal.root = $root; $cal.python = Join-Path $root 'system\python\python.exe'; $cal.main = Join-Path $root 'webui\launch.py'; $cal.cwd = Join-Path $root 'webui' }
    else { throw 'Forge webui\launch.py not found after extraction' }
  }
  Remove-Item $archive -Force -ErrorAction SilentlyContinue
  Ok "Forge installed in $root"
}
else {
  Step "Downloading ComfyUI portable ($build)"
  $asset = $null
  try {
    $rel = Invoke-RestMethod 'https://api.github.com/repos/comfyanonymous/ComfyUI/releases/latest' -Headers @{ 'User-Agent' = 'SAMMI-Setup' } -TimeoutSec 30
    $asset = $rel.assets | Where-Object { $_.name -eq $build } | Select-Object -First 1
    Info ("ComfyUI {0}" -f $rel.tag_name)
  } catch { Warn 'GitHub API unavailable - using the direct latest-release link (its checksum cannot be fetched).' }
  $url = if ($asset) { $asset.browser_download_url } else { "https://github.com/comfyanonymous/ComfyUI/releases/latest/download/$build" }
  $archive = Join-Path $dl $build
  Fetch $url $archive
  # GitHub publishes a SHA-256 for current ComfyUI release assets
  if ($asset -and "$($asset.digest)" -match '^sha256:([0-9a-f]{64})$') { Test-Sha $archive $Matches[1] 'ComfyUI package' }
  else { Warn 'No published checksum for this ComfyUI package - skipped.' }
  Step 'Extracting (this takes a few minutes)'
  Expand-7z $archive $InstallDir
  if (-not (Test-Path $cal.main)) {
    $found = Get-ChildItem $InstallDir -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'ComfyUI\main.py') } | Select-Object -First 1
    if ($found) { $root = $found.FullName; $cal.root = $root; $cal.python = Join-Path $root 'python_embeded\python.exe'; $cal.main = Join-Path $root 'ComfyUI\main.py' }
    else { throw 'ComfyUI main.py not found after extraction' }
  }
  Remove-Item $archive -Force -ErrorAction SilentlyContinue
  Ok "ComfyUI installed in $root"
}

# ------------------------------------------------------------------ 4. checkpoint
$ckptDir = $(if ($Engine -eq 'forge') { Join-Path $root 'webui\models\Stable-diffusion' } else { Join-Path $root 'ComfyUI\models\checkpoints' })
New-Item -ItemType Directory -Force -Path $ckptDir | Out-Null
$ckptPath = Join-Path $ckptDir $ckpt
# Reuse the same checkpoint from a sibling engine (e.g. Forge next to ComfyUI): an NTFS hard link costs no disk space.
# The SHA-256 check below still runs on the linked file.
if (-not (Test-Path $ckptPath)) {
  $sibling = $siblingCkpt
  if ($sibling -and $sibling -ne $ckptPath) {
    try { New-Item -ItemType HardLink -Path $ckptPath -Target $sibling -ErrorAction Stop | Out-Null; Ok "Reusing $ckpt from $sibling (hard link, no extra download)" }
    catch { Warn "Could not link the existing checkpoint ($($_.Exception.Message)); it will be downloaded." }
  }
}
if ((Test-Path $ckptPath) -and ((Get-Item $ckptPath).Length -gt 1GB)) { Ok "Checkpoint already present: $ckpt" }
else {
  Step "Downloading checkpoint $ckpt (~$ckptGB GB)"
  Fetch $ckptUrl ($ckptPath + '.part')
  Move-Item ($ckptPath + '.part') $ckptPath -Force
  Ok 'Checkpoint ready'
}
# checksum: Hugging Face publishes the SHA-256 of every LFS file
try {
  $repo = ($ckptUrl -replace '^https://huggingface.co/([^/]+/[^/]+)/resolve/main/.*$', '$1')
  $tree = Invoke-RestMethod "https://huggingface.co/api/models/$repo/tree/main" -TimeoutSec 30
  $want = ($tree | Where-Object { $_.path -eq $ckpt } | Select-Object -First 1).lfs.oid
  if ($want) {
    Info 'Verifying checkpoint SHA-256 (about a minute)...'
    $got = (Get-FileHash $ckptPath -Algorithm SHA256).Hash.ToLower()
    if ($got -eq $want) { Ok 'Checkpoint checksum verified' } else { Remove-Item $ckptPath -Force; throw "checkpoint checksum mismatch (got $got, expected $want) - the corrupt file was deleted; run setup again" }
  }
} catch { if ("$_" -match 'mismatch') { throw } else { Warn "Could not fetch the published checksum ($_) - skipped." } }

# ------------------------------------------------------------------ 4b. AI upscaler (High 2K / Ultra 4K output)
$upDir = $(if ($Engine -eq 'forge') { Join-Path $root 'webui\models\RealESRGAN' } else { Join-Path $root 'ComfyUI\models\upscale_models' })
New-Item -ItemType Directory -Force -Path $upDir | Out-Null
$upPath = Join-Path $upDir 'RealESRGAN_x4plus.pth'
$upSha = '4fa0d38905f75ac06eb49a7951b426670021be3018265fd191d2125df9d682f1'   # official v0.1.0 release asset
if ((Test-Path $upPath) -and ((Get-FileHash $upPath -Algorithm SHA256).Hash.ToLower() -eq $upSha)) { Ok 'Real-ESRGAN x4 upscaler already present' }
else {
  Step 'Downloading the Real-ESRGAN x4 upscaler (64 MB, for 2K / 4K images)'
  Fetch 'https://github.com/xinntao/Real-ESRGAN/releases/download/v0.1.0/RealESRGAN_x4plus.pth' ($upPath + '.part')
  if ((Get-FileHash ($upPath + '.part') -Algorithm SHA256).Hash.ToLower() -ne $upSha) { Remove-Item ($upPath + '.part') -Force; Warn 'Upscaler checksum mismatch - skipped (images above native size will use Lanczos).' }
  else { Move-Item ($upPath + '.part') $upPath -Force; Ok 'Upscaler ready (checksum verified)' }
}

# ------------------------------------------------------------------ 5. register with S.A.M.M.I.
$manifest = Join-Path $InstallDir 'sammi-engine.json'
[IO.File]::WriteAllText($manifest, ($cal | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
Ok "Registered with S.A.M.M.I.: $manifest"

# ------------------------------------------------------------------ 6. verify
if (-not $SkipVerify -and $Engine -eq 'forge') {
  Step 'Verifying (starting Forge once - the first start installs its Python packages and can take 5-15 minutes)'
  $log = Join-Path $InstallDir 'verify.log'
  $env:PATH = (@((Join-Path $cal.root 'system\git\bin'), (Join-Path $cal.root 'system\python'), (Join-Path $cal.root 'system\python\Scripts')) -join ';') + ';' + $env:PATH
  $env:COMMANDLINE_ARGS = ($cal.args -join ' ')
  # Ignore %APPDATA%\Python user site-packages: a torch installed there would shadow Forge's bundled CUDA torch.
  $env:PYTHONNOUSERSITE = '1'
  # Flags go through COMMANDLINE_ARGS only (launch_utils appends it to sys.argv; both would duplicate every flag)
  $p = Start-Process -FilePath $cal.python -ArgumentList @("`"$($cal.main)`"") -WorkingDirectory $cal.cwd -WindowStyle Hidden -PassThru -RedirectStandardError $log
  $okUp = $false
  for ($i = 0; $i -lt 600; $i++) {
    Start-Sleep 2
    try { $null = Invoke-RestMethod 'http://127.0.0.1:7860/sdapi/v1/options' -TimeoutSec 2; $okUp = $true; break } catch {}
    if ($p.HasExited) { break }
  }
  if ($okUp) {
    Ok 'Forge is up'
    Info ("Rendering a test image ({0}x{1}, 8 steps)..." -f $width, $height)
    try {
      $t0 = Get-Date
      $body = @{ prompt = 'a lighthouse on a cliff at sunset, detailed'; negative_prompt = 'blurry'; steps = 8; width = $width; height = $height; cfg_scale = $cfg; sampler_name = 'Euler a'; seed = 1 } | ConvertTo-Json
      $r = Invoke-RestMethod 'http://127.0.0.1:7860/sdapi/v1/txt2img' -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 600
      if ($r.images -and $r.images[0]) {
        Ok ("Test image rendered in {0:N0} s" -f ((Get-Date) - $t0).TotalSeconds)
        $cal.testImageSeconds = [math]::Round(((Get-Date) - $t0).TotalSeconds)
        [IO.File]::WriteAllText($manifest, ($cal | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false))
      } else { Warn 'The test render returned no image - see the Forge log.' }
    } catch { Warn "Test render failed: $_" }
  } else { Warn "Forge did not answer in 20 minutes - see $log. S.A.M.M.I. will retry when you ask for an image." }
  try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; & taskkill /T /F /PID $p.Id 2>$null | Out-Null } catch {}
}
if (-not $SkipVerify -and $Engine -eq 'comfyui') {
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
    # a real test image at the calibrated size proves the GPU, model and VAE all work together
    Info ("Rendering a test image ({0}x{1}, 8 steps)..." -f $width, $height)
    $g = @{
      '4' = @{ class_type = 'CheckpointLoaderSimple'; inputs = @{ ckpt_name = $ckpt } }
      '5' = @{ class_type = 'EmptyLatentImage'; inputs = @{ width = $width; height = $height; batch_size = 1 } }
      '6' = @{ class_type = 'CLIPTextEncode'; inputs = @{ text = 'a lighthouse on a cliff at sunset, detailed'; clip = @('4', 1) } }
      '7' = @{ class_type = 'CLIPTextEncode'; inputs = @{ text = 'blurry'; clip = @('4', 1) } }
      '3' = @{ class_type = 'KSampler'; inputs = @{ seed = 1; steps = 8; cfg = $cfg; sampler_name = $sampler; scheduler = $scheduler; denoise = 1; model = @('4', 0); positive = @('6', 0); negative = @('7', 0); latent_image = @('5', 0) } }
      '8' = @{ class_type = 'VAEDecode'; inputs = @{ samples = @('3', 0); vae = @('4', 2) } }
      '9' = @{ class_type = 'SaveImage'; inputs = @{ filename_prefix = 'SAMMI_setup_test'; images = @('8', 0) } }
    }
    try {
      $t0 = Get-Date
      $q = Invoke-RestMethod 'http://127.0.0.1:8188/prompt' -Method Post -ContentType 'application/json' -Body (@{ prompt = $g; client_id = 'sammi-setup' } | ConvertTo-Json -Depth 10) -TimeoutSec 30
      $done = $false
      for ($i = 0; $i -lt 150 -and -not $done; $i++) {
        Start-Sleep 2
        $h = Invoke-RestMethod ("http://127.0.0.1:8188/history/{0}" -f $q.prompt_id) -TimeoutSec 5
        $e = $h.($q.prompt_id)
        if ($e -and $e.outputs.'9'.images) { $done = $true; $f = $e.outputs.'9'.images[0].filename; Ok ("Test image rendered in {0:N0} s ({1})" -f ((Get-Date) - $t0).TotalSeconds, $f); $cal.testImageSeconds = [math]::Round(((Get-Date) - $t0).TotalSeconds) }
        elseif ($e -and $e.status.status_str -eq 'error') { Warn 'The test render failed - see the ComfyUI log.'; break }
      }
      if (-not $done) { Warn 'The test render did not finish in 5 minutes.' }
      else { [IO.File]::WriteAllText($manifest, ($cal | ConvertTo-Json -Depth 5), (New-Object Text.UTF8Encoding $false)) }
    } catch { Warn "Test render skipped: $_" }
  } else { Warn "ComfyUI did not answer in 3 minutes - see $log. S.A.M.M.I. will retry when you ask for an image." }
  try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue; & taskkill /T /F /PID $p.Id 2>$null | Out-Null } catch {}
}

Write-Host "`nLocal image engine ready. Ask S.A.M.M.I.: 'create an image of a misty mountain lake at sunrise'." -ForegroundColor Green
Write-Host "It starts automatically when needed and unloads from the GPU when idle." -ForegroundColor Green
Done 0
