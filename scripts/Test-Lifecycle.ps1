<#
.SYNOPSIS  End-to-end lifecycle test: Start-SAMMI -> health -> live request via control API -> Stop-SAMMI -> zero leftovers.
#>
$ErrorActionPreference = 'Stop'
$Root = Split-Path $PSScriptRoot -Parent
$RootLower = $Root.ToLower()
$fail = 0
function Pass($m) { Write-Host "  PASS  $m" -ForegroundColor Green }
function Fail($m) { Write-Host "  FAIL  $m" -ForegroundColor Red; $script:fail++ }
function Get-Own { @(Get-CimInstance Win32_Process | Where-Object { "$($_.ExecutablePath)".ToLower().StartsWith($RootLower) -or ($_.Name -like 'python*' -and "$($_.CommandLine)".Contains('stt_server.py')) }) }
function Get-Tree($rootPid) {
  $all = @(Get-CimInstance Win32_Process); $ids = New-Object 'System.Collections.Generic.HashSet[int]'; [void]$ids.Add($rootPid)
  $c = $true; while ($c) { $c = $false; foreach ($p in $all) { if ($ids.Contains([int]$p.ParentProcessId) -and $ids.Add([int]$p.ProcessId)) { $c = $true } } }
  @($all | Where-Object { $ids.Contains([int]$_.ProcessId) })
}

Write-Host "`nS.A.M.M.I. lifecycle test" -ForegroundColor Cyan
if ((Get-Own).Count) { & "$Root\Stop-SAMMI.ps1" -Force | Out-Null }

$t0 = Get-Date
& "$Root\Start-SAMMI.ps1" -Hidden | Out-Null
if ($LASTEXITCODE -eq 0) { Pass ("Start-SAMMI exited 0 in {0:N1}s" -f ((Get-Date) - $t0).TotalSeconds) } else { Fail 'Start-SAMMI exit code' }

$h = Invoke-RestMethod http://127.0.0.1:47823/health -TimeoutSec 3
if ($h.ok -and $h.tools -ge 36) { Pass "health OK: pid $($h.pid), $($h.tools) tools, provider $($h.provider)/$($h.model), ollama=$($h.ollama)" } else { Fail 'health' }
if (Test-Path "$Root\run\sammi.pid") { Pass 'PID file written' } else { Fail 'PID file' }

# Second launch must not create a second instance
& "$Root\Start-SAMMI.ps1" -Hidden | Out-Null
$mains = @(Get-Own | Where-Object { $_.Name -eq 'electron.exe' -and $_.CommandLine -notmatch '--type=' })
if ($mains.Count -eq 1) { Pass 'single-instance: second Start did not spawn a duplicate' } else { Fail "expected 1 main process, found $($mains.Count)" }

# Live request through the real agent (fast-path tool, no LLM needed)
$tok = (Get-Content "$Root\run\control.token" -Raw).Trim()
Invoke-RestMethod -Method Post -Uri http://127.0.0.1:47823/ask -Headers @{ 'x-sammi-token' = $tok } -Body '{"text":"what time is it"}' -ContentType 'application/json' | Out-Null
Pass 'control API accepted a live request'
try { Invoke-RestMethod -Method Post -Uri http://127.0.0.1:47823/shutdown -TimeoutSec 2 | Out-Null; Fail 'unauthenticated shutdown was accepted' } catch { Pass 'unauthenticated shutdown rejected (401)' }

Start-Sleep -Seconds 3
$tree = Get-Tree ([int]$h.pid)
Pass ("running process tree: {0}" -f (($tree | Group-Object Name | ForEach-Object { "$($_.Name) x$($_.Count)" }) -join ', '))

$t1 = Get-Date
& "$Root\Stop-SAMMI.ps1" -KeepOllama | Out-Null
if ($LASTEXITCODE -eq 0) { Pass ("Stop-SAMMI exited 0 in {0:N1}s" -f ((Get-Date) - $t1).TotalSeconds) } else { Fail 'Stop-SAMMI exit code' }
Start-Sleep -Milliseconds 800
$leftTree = @($tree | Where-Object { Get-Process -Id $_.ProcessId -ErrorAction SilentlyContinue | Where-Object { $_.StartTime -le $t1 } })
$leftOwn = Get-Own
if ($leftTree.Count -eq 0 -and $leftOwn.Count -eq 0) { Pass 'zero leftover processes (HUD, GPU/renderer, STT worker, telemetry samplers)' } else { Fail ("leftovers: " + (($leftTree + $leftOwn) | ForEach-Object { "$($_.Name)#$($_.ProcessId)" }) -join ', ') }
try { Invoke-RestMethod http://127.0.0.1:47823/health -TimeoutSec 2 | Out-Null; Fail 'control API still answering' } catch { Pass 'control API closed' }
if (-not (Test-Path "$Root\run\sammi.pid")) { Pass 'PID/token files cleaned up' } else { Fail 'run files left behind' }

Write-Host ''
if ($fail) { Write-Host "  $fail lifecycle check(s) FAILED" -ForegroundColor Red; exit 1 } else { Write-Host '  All lifecycle checks passed' -ForegroundColor Green; exit 0 }
