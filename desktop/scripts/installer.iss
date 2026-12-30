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
#ifdef NativeArm64
ArchitecturesAllowed=arm64
ArchitecturesInstallIn64BitMode=arm64
#else
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#endif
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
Source: "..\..\.dist-node\desktop\scripts\installer-cleanup.cjs"; Flags: dontcopy
Source: "..\..\.dist-node\desktop\scripts\runtime-inventory.cjs"; Flags: dontcopy
Source: "{#Payload}\neko-next.json"; Flags: dontcopy
Source: "{#Payload}\*"; Excludes: "\neko-next.json,\neko.exe"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs
Source: "{#Payload}\neko.exe"; DestDir: "{app}"; Flags: ignoreversion; AfterInstall: VerifyAndRetire

[Icons]
Name: "{userprograms}\Neko Relay Studio"; Filename: "{app}\neko.exe"; WorkingDir: "{app}"; AppUserModelID: "com.gemineko.relay.studio"; Check: not IsVerification
Name: "{userdesktop}\Neko Relay Studio"; Filename: "{app}\neko.exe"; WorkingDir: "{app}"; Tasks: desktopicon; AppUserModelID: "com.gemineko.relay.studio"; Check: not IsVerification

[Run]
Filename: "{app}\neko.exe"; Description: "启动 Neko Relay Studio"; Flags: nowait postinstall skipifsilent

Filename: "{app}\neko.exe"; Flags: nowait; Check: ResumeAfterUpdate

[UninstallDelete]
Type: files; Name: "{app}\neko-runtime.json"
Type: files; Name: "{app}\neko-source.txt"

[Code]
var
  UpgradeMode: String;

function SetProcessEnv(Name: String; Value: String): Boolean;
  external 'SetEnvironmentVariableW@kernel32.dll stdcall';
function Attributes(Name: String): LongWord;
  external 'GetFileAttributesW@kernel32.dll stdcall';

function RuntimeSafe(const Dir: String): Boolean;
var
  Item: TFindRec;
begin
  Result := False;
  if not DirExists(Dir) then begin Result := True; Exit; end;
  if (Attributes(Dir) and $400) <> 0 then Exit;
  if FindFirst(Dir + '\*', Item) then
  try
    repeat
      if (Item.Name <> '.') and (Item.Name <> '..') then begin
        if (Item.Attributes and $400) <> 0 then Exit;
        if (Item.Attributes and $10) <> 0 then
          if not RuntimeSafe(Dir + '\' + Item.Name) then Exit;
      end;
    until not FindNext(Item);
  finally
    FindClose(Item);
  end;
  Result := True;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Root: String;
  Meta: AnsiString;
begin
  Result := '';
  UpgradeMode := 'fresh';
  Root := ExpandConstant('{app}');
  if not RuntimeSafe(Root + '\resources') or not RuntimeSafe(Root + '\locales') then begin
    Result := '运行目录包含链接，请先检查安装位置。';
    Exit;
  end;
  if FileExists(Root + '\neko.exe') and
     LoadStringFromFile(Root + '\resources\app\package.json', Meta) and
     (Pos('"neko-relay-studio"', String(Meta)) > 0) then UpgradeMode := 'upgrade';
end;

procedure VerifyAndRetire;
var
  Code: Integer;
  Args, OldMode, OldOptions: String;
begin
  ExtractTemporaryFile('installer-cleanup.cjs');
  ExtractTemporaryFile('runtime-inventory.cjs');
  ExtractTemporaryFile('neko-next.json');
  Args := ExpandConstant('"{tmp}\installer-cleanup.cjs" "{app}" "{tmp}\neko-next.json" ') + UpgradeMode;
  OldMode := GetEnv('ELECTRON_RUN_AS_NODE');
  OldOptions := GetEnv('NODE_OPTIONS');
  try
    if not SetProcessEnv('NODE_OPTIONS', '') or not SetProcessEnv('ELECTRON_RUN_AS_NODE', '1') then
      RaiseException('无法启动安装校验。');
    if not Exec(ExpandConstant('{app}\neko.exe'), Args, ExpandConstant('{tmp}'), SW_HIDE, ewWaitUntilTerminated, Code) or (Code <> 0) then
      RaiseException('安装目录校验未通过，请检查旧文件占用、权限和可用空间。');
    Log('Neko runtime inventory verified: ' + UpgradeMode);
  finally
    SetProcessEnv('ELECTRON_RUN_AS_NODE', OldMode);
    SetProcessEnv('NODE_OPTIONS', OldOptions);
  end;
end;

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
