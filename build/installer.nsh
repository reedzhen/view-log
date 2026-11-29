; Preserve app-local `data` directory (profiles.json, known_hosts.json, settings)
; across NSIS in-place upgrades and reinstalls, while still allowing a full clean uninstall.

!macro customUnInstall
  ${if} ${isUpdated}
    ${if} ${FileExists} "$INSTDIR\data\*.*"
      RMDir /r "$TEMP\ViewLog-upgrade-data-backup"
      CreateDirectory "$TEMP\ViewLog-upgrade-data-backup"
      CopyFiles /SILENT "$INSTDIR\data\*.*" "$TEMP\ViewLog-upgrade-data-backup"
    ${endIf}
  ${endIf}
!macroend

!macro customInstall
  ${if} ${FileExists} "$TEMP\ViewLog-upgrade-data-backup\*.*"
    CreateDirectory "$INSTDIR\data"
    CopyFiles /SILENT "$TEMP\ViewLog-upgrade-data-backup\*.*" "$INSTDIR\data"
    RMDir /r "$TEMP\ViewLog-upgrade-data-backup"
  ${endIf}
!macroend
