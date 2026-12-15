Unicode true
RequestExecutionLevel user
ManifestDPIAware true
SetCompressor /SOLID zlib
CRCCheck force
!include "MUI2.nsh"
!include "FileFunc.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"
!include "WinVer.nsh"
!include "WordFunc.nsh"

Name "青野写作室"
OutFile "${OUTPUT}"
Icon "${ICONFILE}"
UninstallIcon "${ICONFILE}"
VIProductVersion "${APP_VERSION}.0"
VIFileVersion "${VERSION}"
VIAddVersionKey "ProductName" "青野写作室"
VIAddVersionKey "FileDescription" "青野写作室 Windows x64 安装程序"
VIAddVersionKey "ProductVersion" "${APP_VERSION}"
VIAddVersionKey "FileVersion" "${VERSION}"
VIAddVersionKey "LegalCopyright" "Copyright (c) 2026 a2959927683"
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\QingyeWritingRoom"
!define MUI_ICON "${ICONFILE}"
!define MUI_UNICON "${ICONFILE}"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "把青野写作室装到这台电脑"
!ifdef ONLINE_HELPER
!define MUI_WELCOMEPAGE_TEXT "只为当前 Windows 用户安装，无需管理员权限。$\r$\n$\r$\n安装及升级时需从 GitHub 下载约 53 MB 的存档组件 MinGit。安装后，手写、存档和导出无需联网。$\r$\n$\r$\n更新前，请先保存正文，右键点击任务栏通知区域的青野叶子图标，选择「退出青野写作室」。$\r$\n$\r$\n安装后从开始菜单打开。首次使用时，请创建本机账号。手写不需要设置 AI。"
!else
!define MUI_WELCOMEPAGE_TEXT "只为当前 Windows 用户安装，无需管理员权限。$\r$\n$\r$\n程序和书稿分开保存。更新前，请先保存正文，右键点击任务栏通知区域的青野叶子图标，选择「退出青野写作室」。$\r$\n$\r$\n安装后从开始菜单打开。首次使用时，请创建本机账号。手写不需要设置 AI。"
!endif
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_TITLE "青野写作室已安装"
!define MUI_FINISHPAGE_TEXT "下次从开始菜单打开「青野写作室」。$\r$\n$\r$\n写作页会在默认浏览器中打开。关掉标签页不会退出服务。要完全退出，请右键点击任务栏通知区域的青野叶子图标。"
!define MUI_FINISHPAGE_RUN "$INSTDIR\app\Qingye.exe"
!define MUI_FINISHPAGE_RUN_TEXT "现在打开青野写作室"
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "只移除程序和快捷方式。账号、设置、书稿及存档会保留在当前用户的数据目录，重新安装后仍可使用。"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Var TestRoot
Var Menu
Var Guard
Var NewApp
Var OldApp
Var Tx
Var Floor
Var Fault
Var Prior
Var PriorReg
Var PriorMenu
Var PriorUninstall

!macro fail CODE TEXT
  MessageBox MB_OK|MB_ICONSTOP "${TEXT}" /SD IDOK
  SetErrorLevel ${CODE}
  Quit
!macroend

; Both switch and pre-existing sentinel are required. Never fall back to the real user profile.
!macro paths
  SetShellVarContext current
  SetRegView 64
  StrCpy $TestRoot ""
  StrCpy $Menu "$SMPROGRAMS"
  StrCpy $0 "$LOCALAPPDATA\Programs\QingyeWritingRoom"
  ${GetParameters} $1
  ClearErrors
  ${GetOptions} "$1" "/QYTEST" $2
  ${IfNot} ${Errors}
    ReadEnvStr $TestRoot "QINGYE_INSTALL_TEST_ROOT"
    ${If} $TestRoot == ""
      !insertmacro fail 40 "测试目录未指定。"
    ${EndIf}
    GetFullPathName $TestRoot "$TestRoot"
    ${IfNot} ${FileExists} "$TestRoot\.qingye-sandbox"
      !insertmacro fail 40 "测试目录无效。"
    ${EndIf}
    StrCpy $0 "$TestRoot\Program"
    StrCpy $Menu "$TestRoot\Menu"
  ${Else}
    ReadEnvStr $1 "QINGYE_INSTALL_TEST_ROOT"
    ${If} $1 != ""
      !insertmacro fail 40 "缺少测试参数，已拒绝操作。"
    ${EndIf}
  ${EndIf}
!macroend

Function .onInit
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastWin10}
    !insertmacro fail 41 "请在 Windows 10 或 11 的 64 位电脑上运行。"
  ${EndIf}
  !insertmacro paths
  StrCpy $INSTDIR "$0"
FunctionEnd

Function un.onInit
  !insertmacro paths
  ${If} ${FileExists} "$INSTDIR\.qy-update\pending"
    !insertmacro fail 42 "上次更新尚未完成，请先重新运行安装程序修复。"
  ${EndIf}
  ${If} $INSTDIR != $0
  ${OrIfNot} ${FileExists} "$INSTDIR\.qingye-owned-v1"
  ${OrIfNot} ${FileExists} "$INSTDIR\app\.qingye-payload"
    !insertmacro fail 42 "目录不是本安装程序创建的，未移除任何文件。"
  ${EndIf}
FunctionEnd

!macro guard
  ClearErrors
  FileOpen $Guard "$INSTDIR\.qingye.lock" a
  ${If} ${Errors}
    !insertmacro fail 43 "请先保存正文，右键点击任务栏通知区域的青野图标，选择「退出青野写作室」。待退出后，再运行安装或卸载程序。"
  ${EndIf}
!macroend

; Transaction states are local to the application directory. No book, DB or account file is staged.
; "pending" exists only while a failed switch may be rolled back. The launcher refuses to run then.
; Rename pending -> committed is the point of no return, before the first start with the real profile.
!macro readVersion PATH DEST
  ClearErrors
  FileOpen $2 "${PATH}" r
  FileRead $2 ${DEST}
  FileClose $2
  ${If} ${Errors}
  ${OrIf} ${DEST} == ""
    !insertmacro fail 54 "无法读取青野版本记录。请保留现有文件，用较新安装包修复。"
  ${EndIf}
!macroend

!macro protectVersion VERSION_TO_CHECK
  ${VersionCompare} "${VERSION_TO_CHECK}" "$Floor" $3
  ${If} $3 == 2
    !insertmacro fail 55 "这台电脑的数据可能由较新版本打开过。为了保护书稿，请使用相同或更高版本，不能直接降级。"
  ${EndIf}
!macroend

; All switches stay on the same volume. Never copy/overwrite a destination or schedule a reboot move.
; A newly exited Windows process or file scanner can briefly retain an image/directory handle.
; Keep the original Win32 error, retry only temporary contention, and return an ordinary NSIS error on exhaustion.
Var MoveFailure
Var MovePhase
Function MoveWithRetry
  StrCpy $9 0
  move_try:
    IntOp $9 $9 + 1
    System::Call 'kernel32::MoveFileW(w r5, w r6) i .r7 ?e'
    Pop $8
    ${If} $7 != 0
      ClearErrors
      Return
    ${EndIf}
    DetailPrint "文件切换 $MovePhase：Windows 错误 $8，第 $9 次尝试。"
    ${If} $TestRoot != ""
      FileOpen $4 "$TestRoot\installer-moves.log" a
      FileSeek $4 0 END
      FileWrite $4 "phase=$MovePhase win32=$8 attempt=$9$\r$\n"
      FileClose $4
    ${EndIf}
    ${If} $8 == 5     ; ERROR_ACCESS_DENIED, including transient open images
    ${OrIf} $8 == 32  ; ERROR_SHARING_VIOLATION
    ${OrIf} $8 == 33  ; ERROR_LOCK_VIOLATION
    ${OrIf} $8 == 170 ; ERROR_BUSY
    ${OrIf} $8 == 303 ; ERROR_DELETE_PENDING
    ${OrIf} $8 == 1224 ; ERROR_USER_MAPPED_FILE
      ${If} $9 < 21
        Sleep 250
        Goto move_try
      ${EndIf}
    ${EndIf}
    StrCpy $MoveFailure "（$MovePhase：Windows 错误 $8，共 $9 次尝试。）"
    SetErrors
FunctionEnd

!macro move PHASE FROM TO
  StrCpy $MovePhase "${PHASE}"
  StrCpy $5 "${FROM}"
  StrCpy $6 "${TO}"
  Call MoveWithRetry
!macroend

Function RemoveKnownFiles
  !include "${CLEANUP}"
FunctionEnd

!macro verifyTxOwner
  ClearErrors
  FileOpen $4 "$Tx\owned" r
  FileSeek $4 0 END $6
  FileSeek $4 0 SET
  FileRead $4 $5
  FileClose $4
  ${If} ${Errors}
  ${OrIf} $5 != "QingyeWritingRoom"
  ${OrIf} $6 != 17
    !insertmacro fail 42 "无法确认更新暂存目录的归属，未覆盖或清除现有文件。请保留原程序和书稿并检查安装目录。"
  ${EndIf}
!macroend

!macro checkFloor
  StrCpy $Floor "0.0.0.0"
  StrCpy $4 "$LOCALAPPDATA\QingyeWritingRoom\.last-core-version"
  ${If} $TestRoot != ""
    StrCpy $4 "$TestRoot\Profile\.last-core-version"
  ${EndIf}
  ${If} ${FileExists} "$4"
    !insertmacro readVersion "$4" $Floor
    !insertmacro protectVersion "${VERSION}"
  ${EndIf}
!macroend

; The helper holds this lease while it runs. If Setup is killed, a retry must not clean a live download.
Function ReleaseFetchLock
  ${If} ${FileExists} "$Tx\fetch.lock"
    ClearErrors
    Delete "$Tx\fetch.lock"
    ${If} ${Errors}
      !insertmacro fail 64 "上次安装仍在准备存档组件，或暂存文件被占用。旧程序与书稿未改动，请稍后重新运行本安装包。"
    ${EndIf}
  ${EndIf}
FunctionEnd

; Delete only the allowlisted payload. Do not recursively delete directories of uncertain provenance.
Function CleanTransaction
  ${IfNot} ${FileExists} "$Tx\*.*"
    Return
  ${EndIf}
  ${If} ${FileExists} "$Tx\pending"
    !insertmacro fail 50 "更新尚未恢复完成，已保留旧程序。请退出青野后重新运行本安装包。"
  ${EndIf}
  ${IfNot} ${FileExists} "$Tx\owned"
    RMDir "$Tx"
    ${If} ${FileExists} "$Tx\*.*"
      StrCpy $R7 "$LOCALAPPDATA\QingyeWritingRoom\data"
      ${If} $TestRoot != ""
        StrCpy $R7 "$TestRoot\Profile\data"
      ${EndIf}
      StrCpy $R8 "安装已停止。以下暂存目录里有无法确认归属的文件，未覆盖：$\r$\n$Tx$\r$\n$\r$\n1. 关闭此窗口，确认青野和其他安装、卸载程序已退出。$\r$\n2. 在程序和数据目录以外新建一个私人空文件夹，只把上面的 .qy-update 文件夹整个移到那里保留。$\r$\n3. 重新运行同一安装包。若不确定或无法移动，请保留原状，不要删除文件。$\r$\n$\r$\n不要移动或删除书稿数据目录：$\r$\n$R7"
      ; Silent tests cannot read the dialog. Capture its exact text only in the marked sandbox.
      ${If} $TestRoot != ""
        ClearErrors
        FileOpen $4 "$TestRoot\residue-message.txt" w
        ${IfNot} ${Errors}
          FileWriteUTF16LE /BOM $4 "$R8"
          FileClose $4
        ${EndIf}
      ${EndIf}
      !insertmacro fail 50 "$R8"
    ${EndIf}
    Return
  ${EndIf}
  !insertmacro verifyTxOwner
  Call ReleaseFetchLock
  ${If} ${FileExists} "$NewApp\*.*"
    StrCpy $R9 "$NewApp"
    Call RemoveKnownFiles
  ${EndIf}
  ${If} ${FileExists} "$OldApp\*.*"
    StrCpy $R9 "$OldApp"
    Call RemoveKnownFiles
  ${EndIf}
  Delete "$Tx\uninstall.new"
  Delete "$Tx\uninstall.old"
  Delete "$Tx\plan"
  Delete "$Tx\committed"
  Delete "$Tx\restored"
  Delete "$Tx\owned"
  RMDir "$Tx"
  ${If} ${FileExists} "$Tx\*.*"
    ; Old versions can contain differently named assets. Preserve unknown files, never delete a tree.
    System::Call 'kernel32::GetCurrentProcessId() i .r1'
    ClearErrors
    !insertmacro move "retain" "$Tx" "$INSTDIR\.retained-$1"
    ${If} ${Errors}
      !insertmacro fail 50 "无法清理安装暂存区，现有版本和书稿保持不变。$MoveFailure请关闭占用文件的程序再试。"
    ${EndIf}
  ${EndIf}
FunctionEnd

!macro recoveryCheck
  ${If} ${Errors}
    !insertmacro fail 51 "无法完整恢复启动入口，已保留恢复记录与书稿。请退出青野并重新运行本安装包，不要手动移动目录。$MoveFailure"
  ${EndIf}
!macroend

; Repeatable, including a second interruption during rollback. Read only fixed fields, never paths from a journal.
Function RestorePrevious
  DetailPrint "正在恢复上一次安装…"
  ClearErrors
  ReadINIStr $Prior "$Tx\pending" "old" "app"
  ReadINIStr $PriorReg "$Tx\pending" "old" "registration"
  ReadINIStr $PriorMenu "$Tx\pending" "old" "menu"
  ReadINIStr $PriorUninstall "$Tx\pending" "old" "uninstall"
  !insertmacro recoveryCheck
  ${If} $Prior != "none"
    !insertmacro protectVersion "$Prior"
  ${EndIf}
  SetOutPath "$INSTDIR"
  ${If} ${FileExists} "$OldApp\.qingye-payload"
  ${OrIf} $Prior == "none"
    ${If} ${FileExists} "$INSTDIR\app\.qingye-payload"
      ClearErrors
      !insertmacro move "rollback-candidate" "$INSTDIR\app" "$NewApp"
      !insertmacro recoveryCheck
    ${EndIf}
  ${EndIf}
  ${If} ${FileExists} "$OldApp\.qingye-payload"
    ClearErrors
    !insertmacro move "rollback-app" "$OldApp" "$INSTDIR\app"
    !insertmacro recoveryCheck
  ${EndIf}
  ${If} $Prior != "none"
    !insertmacro readVersion "$INSTDIR\app\.qingye-payload" $4
    ${If} $4 != $Prior
      !insertmacro fail 51 "旧版程序版本不匹配，已保留恢复记录和数据。请重新运行同版本安装程序修复。"
    ${EndIf}
  ${EndIf}

  ${If} ${FileExists} "$Tx\uninstall.old"
  ${OrIf} $PriorUninstall == 0
    ${If} ${FileExists} "$INSTDIR\Uninstall.exe"
      ClearErrors
      Delete "$INSTDIR\Uninstall.exe"
      !insertmacro recoveryCheck
    ${EndIf}
  ${EndIf}
  ${If} ${FileExists} "$Tx\uninstall.old"
    ClearErrors
    !insertmacro move "rollback-uninstaller" "$Tx\uninstall.old" "$INSTDIR\Uninstall.exe"
    !insertmacro recoveryCheck
  ${EndIf}
  ${If} $PriorMenu == 0
  ${AndIf} ${FileExists} "$Menu\青野写作室.lnk"
    ClearErrors
    Delete "$Menu\青野写作室.lnk"
    !insertmacro recoveryCheck
  ${EndIf}
  ; An existing installation keeps all its uninstall fields and shortcut. Only DisplayVersion changes.
  ClearErrors
  ${If} $TestRoot != ""
    ${If} $PriorReg == "none"
      ${If} ${FileExists} "$TestRoot\registration.ini"
        Delete "$TestRoot\registration.ini"
      ${EndIf}
    ${Else}
      WriteINIStr "$TestRoot\registration.ini" "installed" "version" "$PriorReg"
    ${EndIf}
  ${ElseIf} $PriorReg != "none"
    WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "$PriorReg"
  ${Else}
    ReadRegStr $3 HKCU "${UNKEY}" "InstallLocation"
    ClearErrors
    ${If} $3 == $INSTDIR
      DeleteRegKey HKCU "${UNKEY}"
    ${EndIf}
  ${EndIf}
  !insertmacro recoveryCheck
  ClearErrors
  !insertmacro move "rollback-journal" "$Tx\pending" "$Tx\restored"
  !insertmacro recoveryCheck
  Call CleanTransaction
FunctionEnd

!macro rollback CODE TEXT
  Call RestorePrevious
  !insertmacro fail ${CODE} "${TEXT} 已撤销本次安装，书稿不会被删除。$MoveFailure请退出青野并重试。"
!macroend

Section "青野写作室" Main
  ${If} ${FileExists} "$INSTDIR\*.*"
  ${AndIfNot} ${FileExists} "$INSTDIR\.qingye-owned-v1"
    !insertmacro fail 44 "安装位置已有其他文件。为避免覆盖，安装已停止。"
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\app\*.*"
  ${AndIfNot} ${FileExists} "$INSTDIR\app\.qingye-payload"
    !insertmacro fail 44 "安装位置未通过检查，未覆盖现有文件。"
  ${EndIf}
  ; Rejected downgrades must not leave an unowned directory/lock after an uninstall. Check again under lock.
  !insertmacro checkFloor
  CreateDirectory "$INSTDIR"
  !insertmacro guard
  StrCpy $Fault ""
  StrCpy $Tx "$INSTDIR\.qy-update"
  StrCpy $NewApp "$Tx\incoming"
  StrCpy $OldApp "$Tx\previous"
  ${If} $TestRoot != ""
    ReadEnvStr $Fault "QINGYE_TEST_FAULT"
  ${EndIf}
  !insertmacro checkFloor
  ClearErrors
  FileOpen $1 "$INSTDIR\.qingye-owned-v1" w
  FileWrite $1 "QingyeWritingRoom"
  FileClose $1
  ${If} $TestRoot != ""
    FileOpen $1 "$INSTDIR\.qingye-test" w
    FileWrite $1 "isolated"
    FileClose $1
  ${EndIf}
  ${If} ${Errors}
    !insertmacro fail 45 "无法写入安装目录。"
  ${EndIf}
  ${If} ${FileExists} "$Tx\pending"
    ${IfNot} ${FileExists} "$Tx\owned"
      !insertmacro fail 51 "安装记录不完整，未替换程序。请保留原文件并检查目录权限。"
    ${EndIf}
    !insertmacro verifyTxOwner
    Call RestorePrevious
    ${If} $Fault == "stop-after-recovery"
      SetErrorLevel 72
      Quit
    ${EndIf}
  ${EndIf}
  Call CleanTransaction
  StrCpy $Prior "none"
  ${If} ${FileExists} "$INSTDIR\app\.qingye-payload"
    !insertmacro readVersion "$INSTDIR\app\.qingye-payload" $Prior
    ${VersionCompare} "${VERSION}" "$Prior" $3
    ${If} $3 == 2
      !insertmacro fail 55 "已安装版本较新。请使用相同或更高版本，不能直接降级。"
    ${EndIf}
  ${EndIf}
  StrCpy $PriorReg "none"
  ${If} $TestRoot != ""
    ${If} ${FileExists} "$TestRoot\registration.ini"
      ClearErrors
      ReadINIStr $PriorReg "$TestRoot\registration.ini" "installed" "version"
      !insertmacro recoveryCheck
    ${EndIf}
  ${Else}
    ClearErrors
    ReadRegStr $3 HKCU "${UNKEY}" "InstallLocation"
    ${IfNot} ${Errors}
      ${If} $3 != $INSTDIR
        !insertmacro fail 44 "卸载条目属于其他安装目录，未覆盖。"
      ${EndIf}
      ReadRegStr $PriorReg HKCU "${UNKEY}" "DisplayVersion"
      !insertmacro recoveryCheck
    ${EndIf}
  ${EndIf}
  StrCpy $PriorMenu 0
  StrCpy $PriorUninstall 0
  ${If} ${FileExists} "$Menu\青野写作室.lnk"
    StrCpy $PriorMenu 1
  ${EndIf}
  ${If} ${FileExists} "$INSTDIR\Uninstall.exe"
    StrCpy $PriorUninstall 1
  ${EndIf}

  DetailPrint "正在准备程序并检查本地运行环境…"
  ClearErrors
  CreateDirectory "$Tx"
  FileOpen $1 "$Tx\owned" w
  FileWrite $1 "QingyeWritingRoom"
  FileClose $1
  SetOutPath "$NewApp"
  File /r "${PAYLOAD}\*.*"
  SetOutPath "$INSTDIR"
  WriteUninstaller "$Tx\uninstall.new"
  ${If} ${Errors}
  ${OrIfNot} ${FileExists} "$NewApp\.qingye-payload"
    !insertmacro fail 46 "写入新程序失败，原版未改动。请检查剩余空间后重试。"
  ${EndIf}
!ifdef ONLINE_HELPER
  ; No pending journal here: the previous installation, registration, shortcuts and data remain intact.
  ; The helper itself is temporary and is never part of app/runtime.
  ${If} $Fault == "inspect-payload"
    SetErrorLevel 73
    Quit
  ${EndIf}
  InitPluginsDir
  ClearErrors
  File /oname=$PLUGINSDIR\GitDownload.exe "${ONLINE_HELPER}"
  System::Call 'kernel32::GetCurrentProcessId() i .r2'
  System::Call 'kernel32::GetTickCount() i .r3'
  StrCpy $2 "$2-$3"
  FileOpen $3 "$Tx\fetch.lock" w
  FileWrite $3 "$2"
  FileClose $3
  ${If} ${Errors}
    Call CleanTransaction
    !insertmacro fail 64 "无法准备存档组件。请确认磁盘空间和目录权限，然后重新运行本安装包。旧版与书稿未改动。"
  ${EndIf}
  StrCpy $3 ""
  ${If} $TestRoot != ""
    StrCpy $3 "/QYTEST"
  ${EndIf}
  DetailPrint "正在从 GitHub 下载并校验 MinGit（约 53 MB），请稍候…"
  ClearErrors
  ExecWait '"$PLUGINSDIR\GitDownload.exe" "$Tx" "$2" $3' $1
  ${If} ${Errors}
    StrCpy $1 64
  ${EndIf}
  ${If} $1 != 0
    StrCpy $R6 $1
    Call CleanTransaction
    ${If} $R6 == 61
    ${OrIf} $R6 == 62
      !insertmacro fail $R6 "下载的 MinGit 大小或 SHA-256 校验不符，未安装。请检查网络后重新运行本安装包。旧版与书稿未改动。"
    ${ElseIf} $R6 == 63
      !insertmacro fail 63 "无法解压 MinGit。请检查剩余空间和目录权限后重新运行本安装包。旧版与书稿未改动。"
    ${ElseIf} $R6 == 64
      !insertmacro fail 64 "无法启动或锁定下载组件。请稍后重新运行本安装包。旧版与书稿未改动。"
    ${ElseIf} $R6 == 65
      !insertmacro fail 65 "从 GitHub 下载 MinGit 超时。请检查网络后重新运行本安装包。旧版与书稿未改动。"
    ${Else}
      !insertmacro fail 60 "无法从 GitHub 下载 MinGit。请检查网络能否访问 github.com 和 release-assets.githubusercontent.com，再重新运行本安装包。旧版与书稿未改动。"
    ${EndIf}
  ${EndIf}
  Call ReleaseFetchLock
  DetailPrint "存档组件校验完成，正在检查本地运行环境…"
!endif
  ClearErrors
  ExecWait '"$NewApp\Qingye.exe" --preflight' $1
  ${If} ${Errors}
  ${OrIf} $1 != 0
    Call CleanTransaction
    !insertmacro fail 52 "新程序启动检查失败，未替换旧版本或打开书稿。请检查系统组件和安装包完整性。"
  ${EndIf}
  ClearErrors
  WriteINIStr "$Tx\plan" "old" "app" "$Prior"
  WriteINIStr "$Tx\plan" "old" "registration" "$PriorReg"
  WriteINIStr "$Tx\plan" "old" "menu" "$PriorMenu"
  WriteINIStr "$Tx\plan" "old" "uninstall" "$PriorUninstall"
  ${If} ${Errors}
    !insertmacro fail 53 "无法记录安装状态，原版未改动。"
  ${EndIf}
  ; WritePrivateProfileString(NULL, NULL, NULL, ...) may return zero when flushing.
  ; Read back every journal field rather than treating that flush status as a write failure.
  FlushINI "$Tx\plan"
  ClearErrors
  ReadINIStr $1 "$Tx\plan" "old" "app"
  ReadINIStr $2 "$Tx\plan" "old" "registration"
  ReadINIStr $3 "$Tx\plan" "old" "menu"
  ReadINIStr $4 "$Tx\plan" "old" "uninstall"
  ${If} ${Errors}
  ${OrIf} $1 != $Prior
  ${OrIf} $2 != $PriorReg
  ${OrIf} $3 != $PriorMenu
  ${OrIf} $4 != $PriorUninstall
    !insertmacro fail 53 "安装记录校验失败，旧版本未改动。"
  ${EndIf}
  ClearErrors
  !insertmacro move "prepare-journal" "$Tx\plan" "$Tx\pending"
  ${If} ${Errors}
    !insertmacro fail 56 "无法保存安装状态，原版未改动。$MoveFailure"
  ${EndIf}
  ${If} $Prior != "none"
    ClearErrors
    !insertmacro move "backup-app" "$INSTDIR\app" "$OldApp"
    ${If} ${Errors}
      !insertmacro rollback 47 "旧版程序仍在使用。"
    ${EndIf}
  ${EndIf}
  ; These deterministic interruptions are unreachable outside /QYTEST with a separate marked profile.
  ${If} $Fault == "interrupt-between-renames"
    SetErrorLevel 71
    Quit
  ${EndIf}
  ClearErrors
  !insertmacro move "activate-app" "$NewApp" "$INSTDIR\app"
  ${If} ${Errors}
    !insertmacro rollback 48 "无法切换到新版程序。"
  ${EndIf}
  ${If} $PriorUninstall == 1
    ClearErrors
    !insertmacro move "backup-uninstaller" "$INSTDIR\Uninstall.exe" "$Tx\uninstall.old"
    ${If} ${Errors}
      !insertmacro rollback 49 "无法备份原卸载程序。"
    ${EndIf}
  ${EndIf}
  ClearErrors
  !insertmacro move "activate-uninstaller" "$Tx\uninstall.new" "$INSTDIR\Uninstall.exe"
  ${If} ${Errors}
    !insertmacro rollback 49 "无法安装新的卸载入口。"
  ${EndIf}
  ${If} $PriorMenu == 0
    ClearErrors
    CreateDirectory "$Menu"
    SetOutPath "$INSTDIR\app"
    CreateShortcut "$Menu\青野写作室.lnk" "$INSTDIR\app\Qingye.exe" "" "$INSTDIR\app\Qingye.exe" 0 SW_SHOWNORMAL "" "打开青野写作室"
    SetOutPath "$INSTDIR"
    ${If} ${Errors}
    ${OrIfNot} ${FileExists} "$Menu\青野写作室.lnk"
      !insertmacro rollback 49 "无法创建开始菜单入口。"
    ${EndIf}
  ${EndIf}

  ClearErrors
  ${If} $TestRoot != ""
    WriteINIStr "$TestRoot\registration.ini" "installed" "version" "${APP_VERSION}"
    FlushINI "$TestRoot\registration.ini"
    ClearErrors
    ReadINIStr $1 "$TestRoot\registration.ini" "installed" "version"
    ${If} $1 != "${APP_VERSION}"
      SetErrors
    ${EndIf}
    ${If} $Fault == "fail-after-registration"
      SetErrors
    ${EndIf}
  ${Else}
    ${If} $PriorReg == "none"
      WriteRegStr HKCU "${UNKEY}" "InstallLocation" "$INSTDIR"
      WriteRegStr HKCU "${UNKEY}" "DisplayName" "青野写作室"
      WriteRegStr HKCU "${UNKEY}" "DisplayIcon" "$INSTDIR\app\Qingye.exe"
      WriteRegStr HKCU "${UNKEY}" "Publisher" "青野写作室"
      WriteRegStr HKCU "${UNKEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
      WriteRegDWORD HKCU "${UNKEY}" "NoModify" 1
      WriteRegDWORD HKCU "${UNKEY}" "NoRepair" 1
    ${EndIf}
    WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "${APP_VERSION}"
  ${EndIf}
  ${If} ${Errors}
    !insertmacro rollback 49 "未能登记程序版本。"
  ${EndIf}
  ClearErrors
  !insertmacro move "commit-journal" "$Tx\pending" "$Tx\committed"
  ${If} ${Errors}
    !insertmacro rollback 49 "无法提交新版程序。"
  ${EndIf}
  Call CleanTransaction
  FileClose $Guard
  SetErrorLevel 0
SectionEnd

Function un.RemoveKnownFiles
  !include "${CLEANUP}"
FunctionEnd

; An interrupted download or preflight can leave an owned, not-yet-activated candidate.
; Do not remove an active helper's files, an uncommitted transaction or any unknown content.
Function un.CleanInactive
  StrCpy $Tx "$INSTDIR\.qy-update"
  ${IfNot} ${FileExists} "$Tx\*.*"
    Return
  ${EndIf}
  ${If} ${FileExists} "$Tx\pending"
    !insertmacro fail 42 "上次更新尚未完成，请运行安装程序修复后再卸载。"
  ${EndIf}
  ${IfNot} ${FileExists} "$Tx\owned"
    Return
  ${EndIf}
  !insertmacro verifyTxOwner
  ${If} ${FileExists} "$Tx\fetch.lock"
    ClearErrors
    Delete "$Tx\fetch.lock"
    ${If} ${Errors}
      !insertmacro fail 64 "下载组件仍在使用，未卸载。请稍后重新运行安装程序修复后再试。"
    ${EndIf}
  ${EndIf}
  StrCpy $R9 "$Tx\incoming"
  Call un.RemoveKnownFiles
  StrCpy $R9 "$Tx\previous"
  Call un.RemoveKnownFiles
  Delete "$Tx\uninstall.new"
  Delete "$Tx\uninstall.old"
  Delete "$Tx\plan"
  Delete "$Tx\committed"
  Delete "$Tx\restored"
  Delete "$Tx\owned"
  RMDir "$Tx"
FunctionEnd

Section "Uninstall"
  !insertmacro guard
  SetOutPath "$TEMP"
  Call un.CleanInactive
  StrCpy $R9 "$INSTDIR\app"
  Call un.RemoveKnownFiles
  Delete "$Menu\青野写作室.lnk"
  ${If} $TestRoot == ""
    DeleteRegKey HKCU "${UNKEY}"
  ${Else}
    Delete "$TestRoot\registration.ini"
  ${EndIf}
  Delete "$INSTDIR\Uninstall.exe"
  Delete "$INSTDIR\.qingye-test"
  FileClose $Guard
  Delete "$INSTDIR\.qingye.lock"
  ${IfNot} ${FileExists} "$INSTDIR\app\*.*"
  ${AndIfNot} ${FileExists} "$INSTDIR\.retained-*"
  ${AndIfNot} ${FileExists} "$INSTDIR\.qy-update\*.*"
    Delete "$INSTDIR\.qingye-owned-v1"
  ${EndIf}
  RMDir "$INSTDIR"
  SetErrorLevel 0
SectionEnd
