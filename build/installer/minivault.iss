; Windows installer for MiniVault, built with Inno Setup 6.
;
; Built by the release workflow from the app folder, once per architecture (v2: the folder
; src-tauri/scripts/package.mjs makes, with MiniVault.exe and git):
;   ISCC.exe /DAppVersion=2.0.0-beta.1 /DArch=x64 /DAppFiles=<app folder> /DOutputDir=<out> build\installer\minivault.iss
;
; MiniVault is installed for the current user only (%LOCALAPPDATA%\Programs\MiniVault), so it
; needs no administrator rights and can update itself. Vaults, sign-in and settings live
; elsewhere and are left alone when the app is uninstalled.

#ifndef AppVersion
  #error Pass the version: /DAppVersion=x.y.z
#endif
#ifndef Arch
  #define Arch "x64"
#endif
; The file version Windows shows must be numbers only (2.0.0, not 2.0.0-beta.1).
#ifndef FileVersion
  #define FileVersion AppVersion
#endif
#ifndef AppFiles
  #error Pass the unpacked app folder: /DAppFiles=...
#endif
#ifndef OutputDir
  #define OutputDir "."
#endif
; Microsoft's WebView2 bootstrapper (MicrosoftEdgeWebview2Setup.exe, about 2 MB), which v2 needs
; to show its window. package.mjs downloads it from Microsoft and always passes it for v2; it is
; run only when WebView2 is missing (it is part of Windows 11, and of Edge on Windows 10). Left
; out (1.x's Electron build in release.yml), nothing about WebView2 is added.

[Setup]
; Never change AppId: Windows uses it to find an earlier installation to upgrade.
AppId={{6B0B6F61-2D7C-4E52-9C31-5E0A8B7D4F19}
AppName=MiniVault
AppVersion={#AppVersion}
AppVerName=MiniVault {#AppVersion}
AppPublisher=MiniVault
AppPublisherURL=https://github.com/Olsn-Dev/minivault
AppSupportURL=https://github.com/Olsn-Dev/minivault/issues
AppUpdatesURL=https://github.com/Olsn-Dev/minivault/releases
AppCopyright=MIT License
VersionInfoVersion={#FileVersion}
VersionInfoProductName=MiniVault
VersionInfoDescription=MiniVault installer
DefaultDirName={autopf}\MiniVault
DefaultGroupName=MiniVault
DisableProgramGroupPage=yes
DisableDirPage=auto
DisableReadyPage=yes
PrivilegesRequired=lowest
#if Arch == "arm64"
ArchitecturesAllowed=arm64
ArchitecturesInstallIn64BitMode=arm64
#else
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
#endif
MinVersion=10.0.17763
OutputDir={#OutputDir}
OutputBaseFilename=MiniVault-{#AppVersion}-win-{#Arch}-setup
SetupIconFile=icon.ico
UninstallDisplayIcon={app}\MiniVault.exe
UninstallDisplayName=MiniVault
WizardStyle=modern
WizardSizePercent=100
WizardImageFile=wizard-100.bmp,wizard-150.bmp,wizard-200.bmp
WizardSmallImageFile=small-100.bmp,small-150.bmp,small-200.bmp
WizardImageStretch=no
ShowLanguageDialog=auto
Compression=lzma2/max
SolidCompression=yes
; Close a running MiniVault before files are replaced, and start it again afterwards.
CloseApplications=yes
RestartApplications=no
; Code signing goes here once there is a certificate, e.g.:
; SignTool=signtool sign /fd sha256 /tr http://timestamp.example /td sha256 $f
; SignedUninstaller=yes

[Languages]
Name: "en"; MessagesFile: "compiler:Default.isl"
; The Swedish texts come with Inno Setup itself (none are kept in this repository).
#if FileExists(AddBackslash(CompilerPath) + "Languages\Swedish.isl")
Name: "sv"; MessagesFile: "compiler:Languages\Swedish.isl"
#endif

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"; Flags: unchecked

[Files]
Source: "{#AppFiles}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
#ifdef WebView2Setup
Source: "{#WebView2Setup}"; DestDir: "{tmp}"; DestName: "MicrosoftEdgeWebview2Setup.exe"; Flags: deleteafterinstall; Check: NeedsWebView2
#endif

[InstallDelete]
; The app folder is replaced as a whole on update, so files of an older version must not linger.
Type: filesandordirs; Name: "{app}\resources"
Type: filesandordirs; Name: "{app}\locales"
Type: filesandordirs; Name: "{app}\git"
; MiniVault 1.x (Electron) files that v2 does not have: removed when v2 is installed over 1.x.
Type: files; Name: "{app}\chrome_100_percent.pak"
Type: files; Name: "{app}\chrome_200_percent.pak"
Type: files; Name: "{app}\d3dcompiler_47.dll"
Type: files; Name: "{app}\ffmpeg.dll"
Type: files; Name: "{app}\icudtl.dat"
Type: files; Name: "{app}\libEGL.dll"
Type: files; Name: "{app}\libGLESv2.dll"
Type: files; Name: "{app}\LICENSE.electron.txt"
Type: files; Name: "{app}\LICENSES.chromium.html"
Type: files; Name: "{app}\resources.pak"
Type: files; Name: "{app}\snapshot_blob.bin"
Type: files; Name: "{app}\v8_context_snapshot.bin"
Type: files; Name: "{app}\vk_swiftshader.dll"
Type: files; Name: "{app}\vk_swiftshader_icd.json"
Type: files; Name: "{app}\vulkan-1.dll"
#ifdef WebView2Setup
; v2 is MiniVault.exe and git only, so any DLL in the app folder is left from 1.x (newer Electron
; versions add some, e.g. dxcompiler.dll and electron_wer.dll in 1.2.8).
Type: files; Name: "{app}\*.dll"
#endif

[Icons]
Name: "{autoprograms}\MiniVault"; Filename: "{app}\MiniVault.exe"
Name: "{autodesktop}\MiniVault"; Filename: "{app}\MiniVault.exe"; Tasks: desktopicon

[Run]
#ifdef WebView2Setup
; WebView2 first, only when it is missing; MiniVault starts after it.
Filename: "{tmp}\MicrosoftEdgeWebview2Setup.exe"; Parameters: "/silent /install"; StatusMsg: "Installing Microsoft Edge WebView2..."; Flags: waituntilterminated; Check: NeedsWebView2
#endif
Filename: "{app}\MiniVault.exe"; Description: "{cm:LaunchProgram,MiniVault}"; Flags: nowait postinstall skipifsilent
; In-app update (/update=1): start MiniVault again when the new version is installed.
Filename: "{app}\MiniVault.exe"; Flags: nowait; Check: IsUpdate

[UninstallDelete]
; Left behind by the in-app updater.
Type: filesandordirs; Name: "{app}.old"
Type: filesandordirs; Name: "{app}.update"

[Code]
// The in-app update starts this installer with /update=1 /waitpid=<pid of MiniVault> and then
// quits. Wait until MiniVault has quit, so its files are free to replace. Any MiniVault process
// still holding a file after that is closed by Restart Manager (/FORCECLOSEAPPLICATIONS).
const
  SYNCHRONIZE = $00100000;

function OpenProcess(dwDesiredAccess: Cardinal; bInheritHandle: LongBool; dwProcessId: Cardinal): THandle;
  external 'OpenProcess@kernel32.dll stdcall';
function WaitForSingleObject(hHandle: THandle; dwMilliseconds: Cardinal): Cardinal;
  external 'WaitForSingleObject@kernel32.dll stdcall';
function CloseHandle(hObject: THandle): LongBool;
  external 'CloseHandle@kernel32.dll stdcall';

// WebView2 is installed when Microsoft's documented registry value "pv" holds a version (not
// empty, not 0.0.0.0), for the computer (64-bit or 32-bit view) or for this user.
const
  WebView2Key = 'Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function HasVersion(Root: Integer; Key: String): Boolean;
var
  V: String;
begin
  Result := RegQueryStringValue(Root, Key, 'pv', V) and (V <> '') and (V <> '0.0.0.0');
end;

function NeedsWebView2(): Boolean;
begin
  Result := not (HasVersion(HKLM, 'SOFTWARE\WOW6432Node\' + WebView2Key)
    or HasVersion(HKLM, 'SOFTWARE\' + WebView2Key)
    or HasVersion(HKCU, 'Software\' + WebView2Key));
end;

function IsUpdate(): Boolean;
begin
  Result := ExpandConstant('{param:update|0}') = '1';
end;

function InitializeSetup(): Boolean;
var
  Pid: Cardinal;
  H: THandle;
begin
  Pid := StrToIntDef(ExpandConstant('{param:waitpid|0}'), 0);
  if Pid <> 0 then
  begin
    Log(Format('Waiting for MiniVault (process %d) to quit', [Pid]));
    H := OpenProcess(SYNCHRONIZE, False, Pid);
    if H <> 0 then
    begin
      WaitForSingleObject(H, 60000);
      CloseHandle(H);
    end;
    // Its helper processes quit right after it.
    Sleep(1500);
    Log('MiniVault has quit');
  end;
  Result := True;
end;
