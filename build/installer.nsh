; S.A.M.M.I. installer additions (electron-builder NSIS include)
; Adds "Stop S.A.M.M.I." shortcuts: they launch SAMMI.exe --shutdown, which asks the running instance
; to shut down cleanly (HUD, voice worker, scheduler, telemetry, companion API) and leaves no processes behind.

!macro customInstall
  CreateShortCut "$SMPROGRAMS\Stop S.A.M.M.I..lnk" "$INSTDIR\SAMMI.exe" "--shutdown" "$INSTDIR\SAMMI.exe" 0 SW_SHOWMINIMIZED "" "Stop S.A.M.M.I. completely"
  CreateShortCut "$DESKTOP\Stop S.A.M.M.I..lnk" "$INSTDIR\SAMMI.exe" "--shutdown" "$INSTDIR\SAMMI.exe" 0 SW_SHOWMINIMIZED "" "Stop S.A.M.M.I. completely"
  ; Optional: Local Image Engine Setup & Auto-Calibration. Nothing is downloaded unless the user says Yes here.
  ; Detects GPU VRAM / RAM, picks low-VRAM flags, resolution and steps, and registers the engine with S.A.M.M.I.
  IfSilent sammi_img_skip
  MessageBox MB_YESNO|MB_ICONQUESTION "Set up the Local Image Engine now?$\r$\n$\r$\nS.A.M.M.I. will detect your GPU and RAM, calibrate safe settings (low-VRAM mode on 4 GB cards), and install a local image engine with a compact, fast model (about 4 GB download) so pictures work fully offline.$\r$\n$\r$\nYou can also do this later in Settings - Media Studio. Without it, S.A.M.M.I. still creates images with the free online engine." /SD IDNO IDNO sammi_img_skip
    CreateDirectory "$LOCALAPPDATA\S.A.M.M.I\Engines\ImageGen"
    MessageBox MB_YESNO|MB_ICONQUESTION "Which image engine?$\r$\n$\r$\nYES = ComfyUI (recommended): most robust on 4-8 GB graphics cards; the download is checked against its published SHA-256.$\r$\n$\r$\nNO = Stable Diffusion WebUI Forge (NVIDIA only): the official one-click package has no published checksum - only its exact size is checked, and the computed SHA-256 is recorded." /SD IDYES IDNO sammi_img_forge
    Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\scripts\Setup-ImageEngine.ps1" -InstallDir "$LOCALAPPDATA\S.A.M.M.I\Engines\ImageGen" -Engine comfyui -Yes'
    Goto sammi_img_skip
  sammi_img_forge:
    Exec '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -File "$INSTDIR\resources\scripts\Setup-ImageEngine.ps1" -InstallDir "$LOCALAPPDATA\S.A.M.M.I\Engines\ImageGen" -Engine forge -AcceptUnverifiedForge -Yes'
  sammi_img_skip:
!macroend

!macro customUnInstall
  ; ask a running copy to exit cleanly before files are removed
  ExecWait '"$INSTDIR\SAMMI.exe" --shutdown'
  Sleep 1500
  Delete "$SMPROGRAMS\Stop S.A.M.M.I..lnk"
  Delete "$DESKTOP\Stop S.A.M.M.I..lnk"
  ; notification sender name registered by the app (see registerToastIdentity in main.ts)
  DeleteRegKey HKCU "Software\Classes\AppUserModelId\ai.sammi.desktop"
!macroend
