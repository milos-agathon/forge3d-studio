; Tauri's uninstaller removes only the resources of the edition that built it. After an
; edition switch or a rollback, the Offline starter data can outlive the edition that
; installed it, so a full uninstall removes those files by name. An update keeps them:
; the next installer decides what the folder holds.
; Keep this list identical to bundle.resources in tauri.offline.conf.json.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    Delete "$INSTDIR\assets\gpkg\Mount_Fuji_places.gpkg"
    Delete "$INSTDIR\assets\gpkg\luxembourg_rail.gpkg"
    Delete "$INSTDIR\assets\tif\Bryce_Canyon_1024.tif"
    Delete "$INSTDIR\assets\tif\Bryce_Canyon_naip.tif"
    Delete "$INSTDIR\assets\tif\Mount_Fuji_30m.tif"
    Delete "$INSTDIR\assets\tif\luxembourg_dem.tif"
    Delete "$INSTDIR\assets\tif\switzerland_dem.tif"
    Delete "$INSTDIR\assets\tif\switzerland_land_cover.tif"
    ; RMDir without /r removes only empty folders.
    RMDir "$INSTDIR\assets\gpkg"
    RMDir "$INSTDIR\assets\tif"
    RMDir "$INSTDIR\assets"
    RMDir "$INSTDIR"
  ${EndIf}
!macroend
