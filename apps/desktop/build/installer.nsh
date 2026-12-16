# Update installs skip the wizard so the NSIS progress page stays visible from
# the first file until the app is relaunched, instead of the installer running
# silently with no window at all. A normal install keeps the full assisted
# wizard. electron-updater passes `--updated` and `--force-run` when it calls
# `quitAndInstall(false, ...)`.

!ifndef BUILD_UNINSTALLER
  # The installation-mode page is normally always shown. An update reuses the
  # mode of the existing installation, so the page is skipped; for a per-machine
  # installation the elevation the page would have triggered still happens.
  !macro customInstallMode
    ${if} ${isUpdated}
    ${andIfNot} ${Silent}
      ${if} $hasPerMachineInstallation == "1"
      ${andIf} $hasPerUserInstallation == "0"
        StrCpy $isForceMachineInstall "1"
      ${else}
        StrCpy $isForceCurrentInstall "1"
      ${endif}
    ${endif}
  !macroend

  # The finish page is where an assisted install launches the app. During an
  # update the page never shows: the new Nest starts right after the install
  # section and the installer exits.
  !macro customFinishPage
    Function StartApp
      ${if} ${isUpdated}
        StrCpy $1 "--updated"
      ${else}
        StrCpy $1 ""
      ${endif}
      ${StdUtils.ExecShellAsUser} $0 "$launchLink" "open" "$1"
    FunctionEnd

    Function nestUpdateFinishPagePre
      ${if} ${isUpdated}
        HideWindow
        Call StartApp
        Abort
      ${endif}
    FunctionEnd

    !define MUI_PAGE_CUSTOMFUNCTION_PRE nestUpdateFinishPagePre
    !define MUI_FINISHPAGE_RUN
    !define MUI_FINISHPAGE_RUN_FUNCTION "StartApp"
    !insertmacro MUI_PAGE_FINISH
  !macroend
!endif
