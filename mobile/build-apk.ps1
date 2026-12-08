# Builds the S.A.M.M.I. Mobile & PC Remote APK without Gradle:
# aapt2 compile/link -> javac -> d8 -> zipalign -> apksigner.
# Output: H:\S.A.M.M.I\APK\S.A.M.M.I.apk  (ASCII-only script for PowerShell 5.1)
param(
  [string]$Out = (Join-Path (Split-Path (Split-Path $PSScriptRoot -Parent) -Parent) 'APK\S.A.M.M.I.apk'),
  [string]$Sdk = "$env:LOCALAPPDATA\Android\Sdk",
  [string]$Jdk = 'C:\Program Files\Android\Android Studio\jbr',
  [string]$Platform = 'android-35',
  [string]$VersionName = '1.3.2',
  [int]$VersionCode = 6
)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Drawing

function Step($m) { Write-Host "[apk] $m" -ForegroundColor Cyan }
function Run($exe, [string[]]$a) {
  & $exe @a
  if ($LASTEXITCODE -ne 0) { throw "$([IO.Path]::GetFileName($exe)) failed ($LASTEXITCODE)" }
}

$here = $PSScriptRoot
$bt = Get-ChildItem "$Sdk\build-tools" | Sort-Object { [version]($_.Name -replace '[^0-9.].*$','') } | Select-Object -Last 1
if (-not $bt) { throw "Android build-tools not found in $Sdk" }
$bt = $bt.FullName
$jar = "$Sdk\platforms\$Platform\android.jar"
if (-not (Test-Path $jar)) { throw "Missing $jar" }
$env:JAVA_HOME = $Jdk
$env:Path = "$Jdk\bin;$env:Path"
$aapt2 = "$bt\aapt2.exe"; $d8 = "$bt\d8.bat"; $zipalign = "$bt\zipalign.exe"; $apksigner = "$bt\apksigner.bat"

$build = Join-Path $here 'build'
if (Test-Path $build) { Remove-Item -Recurse -Force $build }
$res = "$build\res"; New-Item -ItemType Directory -Force "$build\classes", "$build\compiled", "$build\gen" | Out-Null

# ---- launcher icons from assets/icon.png ----
Step 'icons'
$src = [Drawing.Image]::FromFile((Resolve-Path "$here\..\assets\icon.png"))
$dens = @{ mdpi = 48; hdpi = 72; xhdpi = 96; xxhdpi = 144; xxxhdpi = 192 }
foreach ($d in $dens.Keys) {
  $n = $dens[$d]; $dir = "$res\mipmap-$d"; New-Item -ItemType Directory -Force $dir | Out-Null
  $bmp = New-Object Drawing.Bitmap $n, $n
  $g = [Drawing.Graphics]::FromImage($bmp)
  $g.InterpolationMode = 'HighQualityBicubic'; $g.SmoothingMode = 'AntiAlias'
  $g.Clear([Drawing.Color]::FromArgb(255, 3, 8, 18))
  $pad = [int]($n * 0.06)
  $g.DrawImage($src, $pad, $pad, $n - 2 * $pad, $n - 2 * $pad)
  $bmp.Save("$dir\ic_launcher.png", [Drawing.Imaging.ImageFormat]::Png)
  $g.Dispose(); $bmp.Dispose()
}
$src.Dispose()

# ---- resources ----
Step 'aapt2 compile/link'
Run $aapt2 @('compile', '--dir', $res, '-o', "$build\compiled\res.zip")
Run $aapt2 @('link', '-o', "$build\unsigned.apk", '-I', $jar, '--manifest', "$here\AndroidManifest.xml",
  '--java', "$build\gen", '--min-sdk-version', '24', '--target-sdk-version', '34',
  '--version-code', "$VersionCode", '--version-name', $VersionName, '--auto-add-overlay', "$build\compiled\res.zip")

# ---- java -> dex ----
Step 'javac'
$java = @(Get-ChildItem -Recurse "$here\java", "$build\gen" -Filter *.java | ForEach-Object FullName)
Run "$Jdk\bin\javac.exe" (@('--release', '11', '-encoding', 'UTF-8', '-nowarn', '-classpath', $jar, '-d', "$build\classes") + $java)
Step 'd8'
$classes = @(Get-ChildItem -Recurse "$build\classes" -Filter *.class | ForEach-Object FullName)
Run $d8 (@('--release', '--lib', $jar, '--min-api', '24', '--output', $build) + $classes)

Step 'package dex'
Push-Location $build
try { Run "$Jdk\bin\jar.exe" @('-uf0M', 'unsigned.apk', 'classes.dex', '-C', $here, 'assets') } finally { Pop-Location }

Step 'zipalign'
Run $zipalign @('-f', '-p', '4', "$build\unsigned.apk", "$build\aligned.apk")

# ---- signing ----
$signDir = Join-Path $here 'signing'; New-Item -ItemType Directory -Force $signDir | Out-Null
$ks = "$signDir\sammi-release.jks"; $pwFile = "$signDir\keystore-password.txt"
if (-not (Test-Path $ks)) {
  Step 'creating release keystore'
  $pw = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 24 | ForEach-Object { [char]$_ })
  [IO.File]::WriteAllText($pwFile, $pw)
  Run "$Jdk\bin\keytool.exe" @('-genkeypair', '-keystore', $ks, '-alias', 'sammi', '-keyalg', 'RSA', '-keysize', '3072',
    '-validity', '10000', '-storepass', $pw, '-keypass', $pw, '-dname', 'CN=S.A.M.M.I. Mobile, O=S.A.M.M.I., C=BD')
}
$pw = [IO.File]::ReadAllText($pwFile).Trim()
New-Item -ItemType Directory -Force (Split-Path $Out) | Out-Null
Step 'apksigner'
Run $apksigner @('sign', '--ks', $ks, '--ks-key-alias', 'sammi', '--ks-pass', "pass:$pw", '--key-pass', "pass:$pw",
  '--v1-signing-enabled', 'true', '--v2-signing-enabled', 'true', '--v3-signing-enabled', 'true', '--out', $Out, "$build\aligned.apk")
Run $apksigner @('verify', '--verbose', $Out)
Step "done -> $Out ($([math]::Round((Get-Item $Out).Length / 1KB)) KB)"
