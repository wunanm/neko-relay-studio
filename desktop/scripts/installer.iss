[Setup]
#ifdef SignRelease
SignTool=neko
SignedUninstaller=yes
#endif
AppId={{CBD76C85-C795-4EE8-9F44-42BBF2D17C7C}
AppName=Neko Relay Studio
AppVersion={#AppVersion}
AppPublisher=Gemineko Studio
DefaultDirName={userpf}\Neko Relay Studio
DefaultGroupName=Neko Relay Studio
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
WizardStyle=modern
DisableProgramGroupPage=yes
DisableDirPage=no
AllowNoIcons=yes
Compression=lzma2/fast
SolidCompression=yes
SetupIconFile=..\app.ico
UninstallDisplayIcon={app}\neko.exe
VersionInfoVersion={#AppVersion}
VersionInfoDescription=Neko Relay Studio 安装程序
CreateUninstallRegKey=not IsVerification
CloseApplications=yes
CloseApplicationsFilter=neko.exe
RestartApplications=no

[Messages]
SetupWindowTitle=安装 %1
SetupAppTitle=安装 Neko Relay Studio
ButtonBack=上一步(&B)
ButtonNext=下一步(&N)
ButtonInstall=安装(&I)
ButtonCancel=取消
ButtonFinish=完成(&F)
ButtonBrowse=浏览(&B)…
WizardSelectDir=选择安装位置
SelectDirDesc=将 Neko Relay Studio 安装到哪个文件夹？
SelectDirLabel3=程序将安装到以下文件夹。任务和设置单独保存在当前用户的数据目录。
SelectDirBrowseLabel=点击“下一步”继续，或选择“浏览”更换安装位置。
WizardSelectTasks=选择快捷方式
SelectTasksDesc=需要哪些快捷方式？
SelectTasksLabel2=选择附加选项，然后点击“下一步”继续。
WizardReady=准备安装
ReadyLabel1=即将安装 Neko Relay Studio。
ReadyLabel2a=点击“安装”开始，或点击“上一步”检查设置。
ReadyMemoDir=安装位置
ReadyMemoTasks=附加选项
WizardInstalling=正在安装
InstallingLabel=正在安装 Neko Relay Studio，请稍候。
FinishedHeadingLabel=安装完成
FinishedLabelNoIcons=已安装 Neko Relay Studio。
FinishedLabel=已安装 Neko Relay Studio。首次使用时，请选择工作目录并配置可用成员。
ClickFinish=点击“完成”退出安装向导。

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; Flags: unchecked

[Files]
Source: "{#Payload}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs

[Icons]
Name: "{userprograms}\Neko Relay Studio"; Filename: "{app}\neko.exe"; WorkingDir: "{app}"; AppUserModelID: "com.gemineko.relay.studio"; Check: not IsVerification
Name: "{userdesktop}\Neko Relay Studio"; Filename: "{app}\neko.exe"; WorkingDir: "{app}"; Tasks: desktopicon; AppUserModelID: "com.gemineko.relay.studio"; Check: not IsVerification

[Run]
Filename: "{app}\neko.exe"; Description: "启动 Neko Relay Studio"; Flags: nowait postinstall skipifsilent

Filename: "{app}\neko.exe"; Flags: nowait; Check: ResumeAfterUpdate

[UninstallDelete]
Type: files; Name: "{app}\neko-source.txt"

[Code]
function ResumeAfterUpdate: Boolean;
begin
  Result := WizardSilent and (ExpandConstant('{param:NEKOLAUNCH|0}') = '1') and (ExpandConstant('{param:NEKOCHECK|0}') <> '1');
end;

procedure CurStepChanged(CurStep: TSetupStep);
var Lines: TArrayOfString;
begin
  if CurStep = ssPostInstall then
  begin
    SetArrayLength(Lines, 1);
    Lines[0] := ExpandConstant('{srcexe}');
    SaveStringsToUTF8File(ExpandConstant('{app}\neko-source.txt'), Lines, False);
  end;
end;

function IsVerification: Boolean;
begin
  Result := WizardSilent and (ExpandConstant('{param:NEKOCHECK|0}') = '1');
end;
