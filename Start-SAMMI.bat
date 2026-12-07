@echo off
rem S.A.M.M.I. one-click launcher. Usage: Start-SAMMI.bat [-Hidden] [-NoOllama] [-Rebuild]
title S.A.M.M.I. launcher
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Start-SAMMI.ps1" %*
if errorlevel 1 (
  echo.
  echo   S.A.M.M.I. failed to start. See "%~dp0logs\lifecycle.log" and "%~dp0logs\sammi.log".
  pause
  exit /b 1
)
timeout /t 2 /nobreak >nul
exit /b 0
