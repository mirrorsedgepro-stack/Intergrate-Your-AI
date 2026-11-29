; Extra steps for the Windows installer (electron-builder's NSIS script includes this file).
; The native builds (2.0.x) installed into the same folder with their own uninstaller and registry entries:
; remove what they left, so "Apps" doesn't list Nexus twice and no stale programs stay behind.
!macro customInstall
  Delete "$INSTDIR\nexus-mcp.exe"
  Delete "$INSTDIR\Uninstall.exe"
  DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\Nexus"
  DeleteRegKey HKCU "Software\Nexus"
!macroend
