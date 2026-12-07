<#
.SYNOPSIS  Creates "S.A.M.M.I." (start) and "Stop S.A.M.M.I." shortcuts on the Desktop (and Start Menu with -StartMenu).
#>
param([switch]$StartMenu)
$Root = $PSScriptRoot
$icon = Join-Path $Root 'assets\icon.ico'
$ps = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
$shell = New-Object -ComObject WScript.Shell

function New-Shortcut($dir, $name, $script, $desc, $extra = '') {
  $lnk = $shell.CreateShortcut((Join-Path $dir "$name.lnk"))
  $lnk.TargetPath = $ps
  $lnk.Arguments = "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$(Join-Path $Root $script)`" $extra".Trim()
  $lnk.WorkingDirectory = $Root
  $lnk.IconLocation = "$icon,0"
  $lnk.Description = $desc
  $lnk.WindowStyle = 7  # minimized: no console flash
  $lnk.Save()
  Write-Host "  created $(Join-Path $dir "$name.lnk")" -ForegroundColor Green
}

$desktop = [Environment]::GetFolderPath('Desktop')
New-Shortcut $desktop 'S.A.M.M.I.' 'Start-SAMMI.ps1' 'Start S.A.M.M.I. (Alt+Space to summon)'
New-Shortcut $desktop 'Stop S.A.M.M.I.' 'Stop-SAMMI.ps1' 'Stop S.A.M.M.I. and all its background processes'
if ($StartMenu) {
  $sm = Join-Path ([Environment]::GetFolderPath('Programs')) 'S.A.M.M.I'
  New-Item -ItemType Directory -Force $sm | Out-Null
  New-Shortcut $sm 'S.A.M.M.I.' 'Start-SAMMI.ps1' 'Start S.A.M.M.I.'
  New-Shortcut $sm 'Stop S.A.M.M.I.' 'Stop-SAMMI.ps1' 'Stop S.A.M.M.I.'
}
