$root = Split-Path -Parent $PSScriptRoot
$brandedExe = Join-Path $root "desktop\node_modules\electron\dist\neko.exe"
$desktopDir = Join-Path $root "desktop"
$installKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\{CBD76C85-C795-4EE8-9F44-42BBF2D17C7C}_is1'
$installed = Get-ItemPropertyValue -LiteralPath $installKey -Name InstallLocation -ErrorAction SilentlyContinue
if ($installed -and (Test-Path -LiteralPath (Join-Path $installed 'neko.exe'))) {
  $desktopDir = $installed
  $brandedExe = Join-Path $installed 'neko.exe'
}

$wsh = New-Object -ComObject WScript.Shell

# Update the registered application entry. Extra copies require an explicit switch.
if ($installed -and $desktopDir -eq $installed) {
  $localLnk = Join-Path ([Environment]::GetFolderPath("Programs")) "Neko Relay Studio.lnk"
} elseif ($args -contains "-ProjectShortcut") {
  $localLnk = Join-Path $root "neko.lnk"
} else {
  Write-Output "No installed shortcut to update."
  return
}
$s1 = $wsh.CreateShortcut($localLnk)
$s1.TargetPath = $brandedExe
$s1.Arguments = ""
$s1.WorkingDirectory = $desktopDir
$s1.IconLocation = "$brandedExe,0"
$s1.Description = "neko"
$s1.Save()
Write-Output "Updated shortcut to neko.exe: $localLnk"

if ($args -contains "-SendToDesktop") {
  $userDesktop = [Environment]::GetFolderPath("Desktop")
  $deskLnk = Join-Path $userDesktop "Neko Relay Studio.lnk"
  $s2 = $wsh.CreateShortcut($deskLnk)
  $s2.TargetPath = $brandedExe
  $s2.Arguments = ""
  $s2.WorkingDirectory = $desktopDir
  $s2.IconLocation = "$brandedExe,0"
  $s2.Description = "neko"
  $s2.Save()
  Write-Output "Created Desktop shortcut: $deskLnk"
}
