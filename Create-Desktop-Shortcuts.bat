@echo off
rem Creates "S.A.M.M.I." and "Stop S.A.M.M.I." desktop shortcuts. Add -StartMenu to also add Start Menu entries.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Create-Desktop-Shortcuts.ps1" %*
echo.
echo   Done. Double-click "S.A.M.M.I." on your desktop to start.
timeout /t 3 /nobreak >nul
