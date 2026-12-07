@echo off
rem S.A.M.M.I. one-click shutdown. Usage: Stop-SAMMI.bat [-Force] [-KeepOllama]
title S.A.M.M.I. shutdown
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Stop-SAMMI.ps1" %*
if errorlevel 1 (
  echo.
  echo   Some processes could not be stopped. Try:  Stop-SAMMI.bat -Force   (see logs\lifecycle.log)
  pause
  exit /b 1
)
timeout /t 2 /nobreak >nul
exit /b 0
