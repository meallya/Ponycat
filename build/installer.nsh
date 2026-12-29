!macro customInit
  nsExec::Exec 'taskkill /F /IM Ponycat.exe /T'
  Pop $0
  Sleep 500
!macroend

!macro customUnInit
  MessageBox MB_OKCANCEL|MB_ICONQUESTION "Uninstall Ponycat? Catatan, todo, dan pengaturan tetap disimpan." IDOK +2
  Abort
  nsExec::Exec 'taskkill /F /IM Ponycat.exe /T'
  Pop $0
  Sleep 500
!macroend
