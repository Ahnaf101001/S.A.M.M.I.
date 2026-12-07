; S.A.M.M.I. installer additions (electron-builder NSIS include)
; Adds "Stop S.A.M.M.I." shortcuts: they launch SAMMI.exe --shutdown, which asks the running instance
; to shut down cleanly (HUD, voice worker, scheduler, telemetry, companion API) and leaves no processes behind.

!macro customInstall
  CreateShortCut "$SMPROGRAMS\Stop S.A.M.M.I..lnk" "$INSTDIR\SAMMI.exe" "--shutdown" "$INSTDIR\SAMMI.exe" 0 SW_SHOWMINIMIZED "" "Stop S.A.M.M.I. completely"
  CreateShortCut "$DESKTOP\Stop S.A.M.M.I..lnk" "$INSTDIR\SAMMI.exe" "--shutdown" "$INSTDIR\SAMMI.exe" 0 SW_SHOWMINIMIZED "" "Stop S.A.M.M.I. completely"
!macroend

!macro customUnInstall
  ; ask a running copy to exit cleanly before files are removed
  ExecWait '"$INSTDIR\SAMMI.exe" --shutdown'
  Sleep 1500
  Delete "$SMPROGRAMS\Stop S.A.M.M.I..lnk"
  Delete "$DESKTOP\Stop S.A.M.M.I..lnk"
!macroend
