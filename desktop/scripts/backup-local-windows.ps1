# Windows only. Never closes an application or repairs an existing backup.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Base,
    [Parameter(Mandatory = $true)][string]$Backup,
    [ValidateRange(1, 999)][int]$MaxBackups = 5,
    [ValidateRange(0.000001, 1048576)][double]$MaxArchiveGiB = 12,
    [switch]$VerifyOnly
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false)

function Get-NekoLocalPath([string]$Value) {
    if ($Value -notmatch '^[A-Za-z]:[\\/]') { throw 'Expected an absolute local drive path.' }
    $path = $Value.Replace('/', '\').TrimEnd('\')
    if ($path.Length -le 3 -or $path -ne [IO.Path]::GetFullPath($path)) { throw 'Invalid local path.' }
    $volume = [IO.DriveInfo]::new([IO.Path]::GetPathRoot($path))
    if ($volume.DriveType -notin @('Fixed', 'Removable')) { throw 'Expected a local volume.' }
    return $path
}

function Assert-NekoBackupIdle {
    foreach ($proc in Get-Process -ErrorAction Stop) {
        if ($proc.ProcessName -ne 'neko' -and $proc.ProcessName -notlike 'Neko-Relay-Studio-*') { continue }
        $image = $proc.Path
        if (!$image) { throw 'Cannot verify the path of a possible Neko process.' }
        if ($image.StartsWith("$Base\App\", [StringComparison]::OrdinalIgnoreCase) -or
            $image.StartsWith("$Base\UserData\", [StringComparison]::OrdinalIgnoreCase) -or
            $proc.ProcessName -like 'Neko-Relay-Studio-*') {
            throw 'Close Neko and any installer before starting the backup.'
        }
    }
}

function Invoke-NekoBackupStep([string]$Script, [string]$Action) {
    & $node (Join-Path $PSScriptRoot "../../.dist-node/desktop/scripts/$Script") $Action $Base $Backup
    if ($LASTEXITCODE -ne 0) { throw "Neko backup failed during $Action." }
}

$Base = Get-NekoLocalPath $Base
$Backup = Get-NekoLocalPath $Backup
$node = (Get-Command -Name node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
if ($VerifyOnly) {
    Invoke-NekoBackupStep 'backup-check.mjs' 'verify'
    return
}

Assert-NekoBackupIdle
Invoke-NekoBackupStep 'backup-check.mjs' 'preflight'
$robocopy = Join-Path ([Environment]::SystemDirectory) 'robocopy.exe'
$packages = Join-Path $Base 'UserData\maintenance\packages'
foreach ($part in @('App', 'UserData')) {
    Assert-NekoBackupIdle
    $source = Join-Path $Base $part
    $destination = Join-Path $Backup $part
    $options = @('/E', '/XJ', '/COPY:DAT', '/DCOPY:DAT', '/R:1', '/W:1', '/NFL', '/NDL', '/NP', '/NJH', '/NJS')
    if ($part -eq 'UserData') { $options += @('/XD', $packages) }
    & $robocopy $source $destination @options
    # Each tree must be new. Even an "extra files" return code is unexpected.
    if ($LASTEXITCODE -notin @(0, 1)) { throw "Unexpected robocopy result $LASTEXITCODE for $part." }
}
Assert-NekoBackupIdle
Invoke-NekoBackupStep 'backup-packages.mjs' 'copy'
Assert-NekoBackupIdle
Invoke-NekoBackupStep 'backup-check.mjs' 'snapshot'
Assert-NekoBackupIdle
Write-Output "Verified backup $Backup"
try {
    & (Join-Path $PSScriptRoot 'backup-rotation.ps1') -Base $Base -Latest $Backup -MaxBackups $MaxBackups -MaxArchiveGiB $MaxArchiveGiB
} catch {
    Write-Warning "Backup verified. Automatic archival deferred: $_"
}
