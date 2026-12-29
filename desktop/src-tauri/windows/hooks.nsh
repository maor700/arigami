!macro ARIGAMI_STOP_SERVER
  ; A server from a crashed app has no window to close, and it locks arigami-server.exe.
  nsExec::Exec 'taskkill /F /T /IM arigami-server.exe'
  Pop $0
!macroend

!macro NSIS_HOOK_PREINSTALL
  !insertmacro ARIGAMI_STOP_SERVER
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro ARIGAMI_STOP_SERVER
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
  ${AndIf} ${FileExists} "$PROFILE\.arigami-desktop\*.*"
    ; The folder can also hold code that a person did not push yet, so the checkbox alone is not enough.
    MessageBox MB_YESNO|MB_ICONEXCLAMATION|MB_DEFBUTTON2 "Also delete your Arigami conversations, accounts and work folders?$\r$\n$\r$\n$PROFILE\.arigami-desktop$\r$\n$\r$\nYou cannot undo this." /SD IDNO IDNO arigami_keep_data
      ; rmdir does not follow the links inside the folder.
      nsExec::Exec 'cmd /c rmdir /s /q "$PROFILE\.arigami-desktop"'
      Pop $0
    arigami_keep_data:
  ${EndIf}
!macroend
