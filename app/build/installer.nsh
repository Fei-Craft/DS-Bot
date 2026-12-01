; Install for the current user only: the installer skips the page that asks
; "for all users or only for me" and never asks for administrator rights.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!ifndef BUILD_UNINSTALLER
  !ifdef allowToChangeInstallationDirectory
    ; electron-builder inserts this page after the install-mode page, which
    ; would otherwise consume SHOW and LEAVE hooks set at the top of the script.
    !include MUI2.nsh
    !macroundef MUI_PAGE_DIRECTORY
    !macro MUI_PAGE_DIRECTORY
      !define MUI_PAGE_CUSTOMFUNCTION_SHOW dsbShowDesktopShortcut
      !define MUI_PAGE_CUSTOMFUNCTION_LEAVE dsbReadDesktopShortcut
      !insertmacro MUI_PAGE_INIT
      !insertmacro MUI_PAGEDECLARATION_DIRECTORY
    !macroend
  !endif
!endif

!define DSB_ROLLBACK "$LOCALAPPDATA\dsbot-updater\rollback"
!define DSB_ROLLBACK_STAGING "$LOCALAPPDATA\dsbot-updater\rollback-staging"
!define DSB_LEGACY_EXECUTABLE "DeepSeek Bot.exe"

; The old uninstaller may remove $INSTDIR before the new payload is extracted.
; Publish the fallback outside $INSTDIR and $PLUGINSDIR before that can happen.
!macro customInit
  !ifdef allowToChangeInstallationDirectory
    ${StdUtils.TestParameter} $dsbNoDesktopShortcut "no-desktop-shortcut"
  !endif
  ${If} ${Silent}
  ${AndIf} ${isUpdated}
    StrCpy $R8 "${APP_EXECUTABLE_FILENAME}"
    ${IfNot} ${FileExists} "$INSTDIR\$R8"
      StrCpy $R8 "${DSB_LEGACY_EXECUTABLE}"
    ${EndIf}

    ; A retry must not replace the fallback with a partially installed version.
    ${IfNot} ${FileExists} "${DSB_ROLLBACK}\resources\app.asar"
    ${AndIf} ${FileExists} "$INSTDIR\$R8"
    ${AndIf} ${FileExists} "$INSTDIR\resources\app.asar"
      RMDir /r "${DSB_ROLLBACK_STAGING}"
      IfFileExists "${DSB_ROLLBACK_STAGING}" rollbackBackupFailed
      ClearErrors
      CreateDirectory "${DSB_ROLLBACK_STAGING}"
      IfErrors rollbackBackupFailed
      CopyFiles /SILENT "$INSTDIR\*" "${DSB_ROLLBACK_STAGING}"
      IfErrors rollbackBackupFailed
      IfFileExists "${DSB_ROLLBACK_STAGING}\$R8" 0 rollbackBackupFailed
      IfFileExists "${DSB_ROLLBACK_STAGING}\resources\app.asar" 0 rollbackBackupFailed
      RMDir /r "${DSB_ROLLBACK}"
      ClearErrors
      Rename "${DSB_ROLLBACK_STAGING}" "${DSB_ROLLBACK}"
      IfErrors rollbackBackupFailed
    ${EndIf}
  ${EndIf}
  Goto rollbackBackupDone
  rollbackBackupFailed:
    DetailPrint "Could not save a rollback copy. Continuing the update."
    RMDir /r "${DSB_ROLLBACK_STAGING}"
  rollbackBackupDone:
    ClearErrors
!macroend

!macro customInstall
  IfFileExists "${DSB_ROLLBACK}\resources\app.asar" 0 rollbackCleanupDone
  IfFileExists "$INSTDIR\${APP_EXECUTABLE_FILENAME}" 0 rollbackCleanupDone
  IfFileExists "$INSTDIR\resources\app.asar" 0 rollbackCleanupDone
  ClearErrors
  Rename "${DSB_ROLLBACK}" "${DSB_ROLLBACK_STAGING}"
  IfErrors rollbackCleanupDone
  RMDir /r "${DSB_ROLLBACK_STAGING}"
  rollbackCleanupDone:
!macroend

; The LANG_* symbols exist only after addLangs, which runs just before this
; hook; a LangString for a language the build does not load would create a
; phantom language table (makensis warning 6040, treated as error).
!macro customHeader
  !ifndef BUILD_UNINSTALLER
    ; Let the builder create and maintain both links normally, with the
    ; wizard choice feeding the same gate as --no-desktop-shortcut.
    !ifdef allowToChangeInstallationDirectory
      !define /redef isNoDesktopShortcut '$dsbNoDesktopShortcut == "true"'
    !endif
  !endif
  !ifdef LANG_SIMPCHINESE
    LangString dsbDesktopShortcut ${LANG_SIMPCHINESE} "创建桌面快捷方式(&D)"
    LangString dsbInstDirNotWritable ${LANG_SIMPCHINESE} "无法写入「$dsbCheckTarget」。请换一个位置。"
  !endif
  !ifdef LANG_ENGLISH
    LangString dsbDesktopShortcut ${LANG_ENGLISH} "Create a &desktop shortcut"
    LangString dsbInstDirNotWritable ${LANG_ENGLISH} "Cannot write to $dsbCheckTarget. Choose another location."
  !endif
!macroend

; #626: the installer never asks for administrator rights, so a folder the user
; cannot write to only fails halfway through the install, with a misleading
; error. A content-less page between the directory page and the install checks
; that the chosen folder can be created and written to, and sends the user back
; to the directory page when it cannot.
!macro customPageAfterChangeDir
  !ifdef allowToChangeInstallationDirectory
    Var /GLOBAL dsbCheckTarget

    ; The builder's default instFilesPre appends APP_FILENAME when the chosen path
    ; lacks the new product name. An upgrade must keep the registered folder instead.
    !define /redef MUI_PAGE_CUSTOMFUNCTION_PRE dsbInstFilesPre

    Function dsbResolveInstDir
      StrCpy $dsbCheckTarget $INSTDIR
      ReadRegStr $0 HKCU "${INSTALL_REGISTRY_KEY}" InstallLocation
      ${If} $0 != ""
      ${AndIf} $0 == $INSTDIR
        Return
      ${EndIf}
      Push $INSTDIR
      Call instFilesPre
      StrCpy $dsbCheckTarget $INSTDIR
      Pop $INSTDIR
    FunctionEnd

    Function dsbInstFilesPre
      Call dsbResolveInstDir
      StrCpy $INSTDIR $dsbCheckTarget
    FunctionEnd

    Page custom dsbCheckInstDir

    Var /GLOBAL dsbNoDesktopShortcut
    Var /GLOBAL dsbShortcutCheckbox

    Function dsbShowDesktopShortcut
      ${StdUtils.TestParameter} $0 "no-desktop-shortcut"
      ${If} $0 == "true"
        Return
      ${EndIf}

      ; Use the free half-row beside the disk-space labels on the native page.
      ; Map the position and size from dialog units using the page's own font.
      StrCpy $0 $mui.DirectoryPage
      System::Call '*(i 150, i 114, i 150, i 14) p.r1'
      System::Call 'user32::MapDialogRect(p r0, p r1)'
      System::Call '*$1(i .r2, i .r3, i .r4, i .r5)'
      System::Free $1
      StrCpy $6 "$(dsbDesktopShortcut)"
      !define DSB_CHECKBOX_STYLE ${WS_CHILD}|${WS_VISIBLE}|${WS_TABSTOP}|${BS_AUTOCHECKBOX}
      System::Call 'user32::CreateWindowEx(i 0, t "BUTTON", t r6, i ${DSB_CHECKBOX_STYLE}, \
          i r2, i r3, i r4, i r5, p r0, p 0, p 0, p 0) p.r1'
      StrCpy $dsbShortcutCheckbox $1
      SendMessage $mui.DirectoryPage.Directory ${WM_GETFONT} 0 0 $0
      SendMessage $dsbShortcutCheckbox ${WM_SETFONT} $0 1
      ${If} $dsbNoDesktopShortcut != "true"
        ${NSD_Check} $dsbShortcutCheckbox
      ${EndIf}
    FunctionEnd

    Function dsbReadDesktopShortcut
      ${If} $dsbShortcutCheckbox != ""
      ${AndIf} $dsbShortcutCheckbox != 0
        ${NSD_GetState} $dsbShortcutCheckbox $0
        ${If} $0 == ${BST_CHECKED}
          StrCpy $dsbNoDesktopShortcut "false"
        ${Else}
          StrCpy $dsbNoDesktopShortcut "true"
        ${EndIf}
      ${EndIf}
    FunctionEnd

    Function dsbCheckInstDir
      ${if} ${isUpdated}
        Abort
      ${endif}

      ; Probe the same destination that the install page will use.
      Call dsbResolveInstDir

      ; $R1: the nearest ancestor that exists. Folders this check creates are
      ; removed again below, and only as far up as this ancestor.
      StrCpy $R1 $dsbCheckTarget
      ${Do}
        ${If} ${FileExists} "$R1"
          ${ExitDo}
        ${EndIf}
        ${StdUtils.GetParentPath} $R2 "$R1"
        ${If} $R2 == ""
        ${OrIf} $R2 == $R1
          ${ExitDo}
        ${EndIf}
        StrCpy $R1 $R2
      ${Loop}

      ; what the install does right after this: create the folder, write files
      StrCpy $R3 0
      ${IfNot} ${FileExists} "$dsbCheckTarget"
        ClearErrors
        CreateDirectory "$dsbCheckTarget"
        ${If} ${Errors}
          StrCpy $R3 1
        ${EndIf}
      ${EndIf}
      ${If} $R3 == 0
        ClearErrors
        GetTempFileName $R2 "$dsbCheckTarget"
        ${If} ${Errors}
        ${OrIf} $R2 == ""
          StrCpy $R3 1
        ${Else}
          ; updates replace files, so a folder must also allow deleting them
          ClearErrors
          Delete "$R2"
          ${If} ${Errors}
            StrCpy $R3 1
          ${EndIf}
        ${EndIf}
      ${EndIf}

      StrCpy $R4 $dsbCheckTarget
      ${DoWhile} $R4 != $R1
        RMDir "$R4"
        ${StdUtils.GetParentPath} $R2 "$R4"
        ${If} $R2 == ""
        ${OrIf} $R2 == $R4
          ${ExitDo}
        ${EndIf}
        StrCpy $R4 $R2
      ${Loop}

      ${If} $R3 != 0
        MessageBox MB_OK|MB_ICONEXCLAMATION "$(dsbInstDirNotWritable)"
        SendMessage $HWNDPARENT 0x408 -1 0
      ${EndIf}
      Abort
    FunctionEnd
  !endif
!macroend
