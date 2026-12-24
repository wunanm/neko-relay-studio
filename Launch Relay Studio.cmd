@echo off
setlocal
set "NEKO_EXE=%~dp0desktop\node_modules\electron\dist\neko.exe"
for /f "tokens=2,*" %%A in ('reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Uninstall\{CBD76C85-C795-4EE8-9F44-42BBF2D17C7C}_is1" /v InstallLocation 2^>nul') do (
  if exist "%%B\neko.exe" set "NEKO_EXE=%%B\neko.exe"
)
start "" "%NEKO_EXE%"
