; What Mandrill's Windows installer and uninstaller do beside electron-builder's own steps, which call these macros.

!include "getProcessInfo.nsh"
Var pid
Var IsPowerShellAvailable

; Running the file that was downloaded again installed everything again without a word, as if it were the app.
!macro customInit
  ${ifNot} ${Silent}
  ${andIfNot} ${isUpdated}
    ReadRegStr $0 SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" DisplayVersion
    ${if} $0 == "${VERSION}"
    ${andIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Mandrill ${VERSION} is already installed. Start it from the Start menu or the desktop; this installer is no longer needed.$\r$\n$\r$\nInstall it again?" IDYES again
      ExecShell "open" "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      Quit
      again:
    ${endIf}
  ${endIf}
!macroend

!macro customCheckAppRunning
  ; By name with tasklist: the way through PowerShell misses a program that runs as a single process.
  StrCpy $IsPowerShellAvailable 1
  !insertmacro _CHECK_APP_RUNNING

  ; The version before is replaced here, not by its own uninstaller. That one moves its files away one by one (over 4,600
  ; up to 0.4.0) and gives the update up when any of them is in use, as by a virus scanner; the app then offers it again.
  !ifndef BUILD_UNINSTALLER
    ${if} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
      RMDir /r "$INSTDIR\resources"
      DeleteRegValue SHELL_CONTEXT "${UNINSTALL_REGISTRY_KEY}" UninstallString
      ClearErrors
    ${endIf}
  !endif
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    ; Downloaded updates. The app's own folder, Claude Code with it, goes by deleteAppDataOnUninstall.
    RMDir /r "$LOCALAPPDATA\mandrill-updater"
  ${endIf}
!macroend
