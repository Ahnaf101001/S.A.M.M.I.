<#
.SYNOPSIS  Enable or disable starting S.A.M.M.I. (hidden in the tray) when you sign in to Windows.
.EXAMPLE   .\Set-AutoStart.ps1 -Enable
.EXAMPLE   .\Set-AutoStart.ps1 -Disable
#>
param([switch]$Enable, [switch]$Disable)
$lnkPath = Join-Path ([Environment]::GetFolderPath('Startup')) 'S.A.M.M.I.lnk'
if ($Disable) { Remove-Item $lnkPath -ErrorAction SilentlyContinue; Write-Host '  Auto-start disabled.' -ForegroundColor Yellow; exit 0 }
if (-not $Enable) { Write-Host ("  Auto-start is currently " + $(if (Test-Path $lnkPath) { 'ENABLED' } else { 'disabled' }) + '. Use -Enable or -Disable.'); exit 0 }
$Root = $PSScriptRoot
$shell = New-Object -ComObject WScript.Shell
$lnk = $shell.CreateShortcut($lnkPath)
$lnk.TargetPath = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$lnk.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$Root\Start-SAMMI.ps1`" -Hidden"
$lnk.WorkingDirectory = $Root
$lnk.IconLocation = "$Root\assets\icon.ico,0"
$lnk.WindowStyle = 7
$lnk.Save()
Write-Host "  Auto-start enabled: S.A.M.M.I. will start in the tray at sign-in ($lnkPath)" -ForegroundColor Green
