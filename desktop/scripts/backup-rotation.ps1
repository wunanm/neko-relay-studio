#Requires -Version 7.0
# Archives are local rollback data. Never extract into App, UserData or an existing snapshot.
[CmdletBinding(DefaultParameterSetName='Restore')]
param(
    [Parameter(Mandatory)][string]$Base,
    [Parameter(Mandatory, ParameterSetName='Rotate')][string]$Latest,
    [Parameter(ParameterSetName='Rotate')][ValidateRange(1,999)][int]$MaxBackups = 5,
    [Parameter(ParameterSetName='Rotate')][ValidateRange(0.000001,1048576)][double]$MaxArchiveGiB = 12,
    [Parameter(Mandatory, ParameterSetName='Restore')][string]$Restore
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = $OutputEncoding = [Text.UTF8Encoding]::new($false)
$node = (Get-Command -Name node.exe -CommandType Application | Select-Object -First 1).Source
$checker = Join-Path $PSScriptRoot '../../.dist-node/desktop/scripts/backup-check.mjs'

function Get-SnapshotTime([string]$Name) {
    if ($Name -cnotmatch '^before-v(\d{1,6}\.\d{1,6}\.\d{1,6})-(\d{8}-\d{4}(?:\d{2})?)$') { return }
    if ([version]$Matches[1] -lt [version]'5.9.0') { return }
    $stamp = [datetime]::MinValue
    if ([datetime]::TryParseExact($Matches[2], [string[]]@('yyyyMMdd-HHmm','yyyyMMdd-HHmmss'),
        [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::None, [ref]$stamp)) {
        return $stamp
    }
}

function Assert-Directory([string]$Folder) {
    $attributes = [IO.File]::GetAttributes($Folder)
    if (!($attributes -band [IO.FileAttributes]::Directory) -or ($attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "Unexpected path or junction: $Folder"
    }
}

function Get-SafePath([string]$Folder, [string]$Relative) {
    foreach ($part in $Relative.Split('\')) {
        if (!$part -or $part -match '[. ]$|[<>:"|?*/\p{Cc}]|^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)') {
            throw "Invalid archive path: $Relative"
        }
    }
    $location = [IO.Path]::GetFullPath([IO.Path]::Combine($Folder,$Relative))
    if ($location -cne "$Folder\$Relative" -or $location.Length -gt 32000) { throw 'Invalid path or length.' }
    return $location
}

function Get-Tree([string]$Folder) {
    Assert-Directory $Folder
    foreach ($item in [IO.DirectoryInfo]::new($Folder).GetFileSystemInfos()) {
        if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Unexpected reparse point: $item" }
        $item
        if ($item -is [IO.DirectoryInfo]) { Get-Tree $item.FullName }
    }
}

function Assert-Snapshot([string]$Folder) {
    if (![IO.File]::Exists("$Folder\App\neko.exe")) { throw 'Missing application.' }
    Get-Tree $Folder | Out-Null
    & $node $checker verify $Base $Folder | Out-Null
    if ($LASTEXITCODE) { throw "Snapshot verification failed: $Folder" }
}

function Get-Digest([string]$File) {
    return (Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash
}

function Test-External([string]$Relative) {
    return $Relative -ceq 'UserData-sha256.json' -or $Relative -cmatch '^UserData\\maintenance\\packages(\\|$)'
}

# The installer stays outside the compressed stream. Metadata files are
# independent copies, so future backups can reuse the same verified package.
function Copy-External([string]$Source, [string]$Dest, [bool]$IsFolder) {
    if ($IsFolder) {
        [void][IO.Directory]::CreateDirectory($Dest)
        return
    }
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($Dest))
    if ($Source.EndsWith('.exe',[StringComparison]::OrdinalIgnoreCase)) {
        if ($Source -cnotmatch '\\UserData\\maintenance\\packages\\([0-9a-f]{64})\\Neko-Relay-Studio-\d+\.\d+\.\d+-win-x64\.exe$' -or
            (Get-Digest $Source) -ne $Matches[1]) { throw 'Unverified installer in package cache.' }
        # The trial restore can exceed MAX_PATH. PowerShell's New-Item fails
        # there on hosts without File.CreateHardLink. Use the verifier's Node
        # runtime for its Unicode long-path support on every supported host.
        & $node -e "require('node:fs').linkSync(process.argv[1], process.argv[2])" -- $Source $Dest
        if ($LASTEXITCODE -ne 0) { throw 'Unable to hard-link the verified installer.' }
    } else {
        [IO.File]::Copy($Source,$Dest,$false)
    }
}

function New-SnapshotArchive([string]$Source, [string]$OutputDir, [string]$Name) {
    [void][IO.Directory]::CreateDirectory($OutputDir)
    $file = "$OutputDir\snapshot.zip"
    $zip = [IO.Compression.ZipFile]::Open($file,[IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($item in Get-Tree $Source) {
            $key = [IO.Path]::GetRelativePath($Source,$item.FullName)
            $target = Get-SafePath $OutputDir $key
            $isFolder = $item -is [IO.DirectoryInfo]
            if (Test-External $key) {
                Copy-External $item.FullName $target $isFolder
                continue
            }
            $entry = $key.Replace('\','/')
            if ($isFolder) {
                [void]$zip.CreateEntry("$entry/")
            } else {
                [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($zip,$item.FullName,$entry,[IO.Compression.CompressionLevel]::Optimal)
            }
        }
    } finally { $zip.Dispose() }
    $receipt = @{ format=1; name=$Name; zip=(Get-Digest $file); data=(Get-Digest "$OutputDir\UserData-sha256.json") }
    [IO.File]::WriteAllText("$OutputDir\archive.json", ($receipt | ConvertTo-Json -Compress))
}

function Expand-SnapshotArchive([string]$Source, [string]$Target, [string]$Name) {
    if (Test-Path -LiteralPath $Target) { throw 'Restore destination already exists.' }
    $items = @(Get-Tree $Source)
    $receipt = [IO.File]::ReadAllText("$Source\archive.json") | ConvertFrom-Json
    $file = "$Source\snapshot.zip"
    if ($receipt.format -ne 1 -or $receipt.name -cne $Name -or $receipt.zip -cne (Get-Digest $file) -or
        $receipt.data -cne (Get-Digest "$Source\UserData-sha256.json")) { throw 'Archive checksum mismatch.' }
    [void][IO.Directory]::CreateDirectory($Target)
    $seen = [Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    $zip = [IO.Compression.ZipFile]::OpenRead($file)
    try {
        foreach ($entry in $zip.Entries) {
            $key = $entry.FullName.TrimEnd('/').Replace('/','\')
            $to = Get-SafePath $Target $key
            if (!$seen.Add($key) -or (Test-External $key)) { throw "Unexpected ZIP entry: $key" }
            if ($entry.FullName.EndsWith('/')) {
                [void][IO.Directory]::CreateDirectory($to)
            } else {
                [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($to))
                [IO.Compression.ZipFileExtensions]::ExtractToFile($entry,$to,$false)
            }
        }
    } finally { $zip.Dispose() }
    foreach ($item in $items) {
        $key = [IO.Path]::GetRelativePath($Source,$item.FullName)
        if ($key -cin @('snapshot.zip','archive.json','UserData','UserData\maintenance')) { continue }
        if (!(Test-External $key)) { throw "Unexpected archive file: $key" }
        Copy-External $item.FullName (Get-SafePath $Target $key) ($item -is [IO.DirectoryInfo])
    }
    Get-Tree $Target | Out-Null
}

function Invoke-SnapshotRotation([string]$Name, [bool]$ExpandOnly) {
    if (!(Get-SnapshotTime $Name)) { throw 'Not a supported snapshot name.' }
    $snapshot = Get-SafePath $root $Name
    $archive = Get-SafePath $archives $Name
    $destination = if ($ExpandOnly) { $snapshot } else { $archive }
    if (Test-Path -LiteralPath $destination) {
        throw 'Destination already exists. Both copies have been left in place.'
    }
    Assert-Directory $root
    Assert-Directory $archives
    $work = Get-SafePath $archives ('.work-' + [guid]::NewGuid().ToString('N'))
    [void][IO.Directory]::CreateDirectory($work)
    Assert-Directory $work
    $trial = Get-SafePath $work "Backups\$Name"
    $retired = Get-SafePath $work 'retired'
    $checked = $false
    try {
        if ($ExpandOnly) {
            Expand-SnapshotArchive $archive $trial $Name
            & $node $checker verify $work $trial | Out-Null
            if ($LASTEXITCODE) { throw 'Restored inventory mismatch.' }
            Assert-Directory $root
            [IO.Directory]::Move($trial,$snapshot)
            Write-Output "Restored and verified $snapshot"
            return
        }
        $pending = Get-SafePath $work 'pending'
        New-SnapshotArchive $snapshot $pending $Name
        Expand-SnapshotArchive $pending $trial $Name
        & $node $checker compare $Base $snapshot $trial | Out-Null
        if ($LASTEXITCODE) { throw 'Archive round-trip mismatch.' }
        Assert-Directory $archives
        Assert-Directory $root
        Assert-Directory $work
        Get-Tree $snapshot | Out-Null
        [IO.Directory]::Move($pending,$archive)
        # Once the archive has been published, quarantine only the original
        # checked directory. An unexpected file is never included in a delete.
        [IO.Directory]::Move($snapshot,$retired)
        try {
            Get-Tree $retired | Out-Null
            & $node $checker compare $work $trial $retired | Out-Null
            if ($LASTEXITCODE) { throw 'Snapshot changed during rotation.' }
        } catch {
            [IO.Directory]::Move($retired,$snapshot)
            throw
        }
        $checked = $true
        Write-Output "Archived and verified $archive"
    } finally {
        Assert-Directory $archives
        Assert-Directory $work
        if ([IO.Path]::GetDirectoryName($work) -cne $archives -or [IO.Path]::GetFileName($work) -cnotmatch '^\.work-[a-f0-9]{32}$') {
            throw 'Unexpected scratch directory.'
        }
        if (!$checked -and (Test-Path -LiteralPath $retired)) { throw "Unverified original retained at $retired" }
        Get-Tree $work | Out-Null
        Remove-Item -LiteralPath $work -Recurse -Force
    }
}

$Base = $Base.Replace('/','\').TrimEnd('\')
if ($Base -notmatch '^[a-z]:\\' -or $Base -cne [IO.Path]::GetFullPath($Base) -or
    [IO.DriveInfo]::new([IO.Path]::GetPathRoot($Base)).DriveType -notin @('Fixed','Removable')) {
    throw 'Expected an absolute local installation path.'
}
$root = Get-SafePath $Base 'Backups'
$archives = Get-SafePath $root 'Archives'
for ($dir = $root; $dir; $dir = [IO.Path]::GetDirectoryName($dir)) { Assert-Directory $dir }
if ($PSCmdlet.ParameterSetName -eq 'Restore') {
    Invoke-SnapshotRotation $Restore $true
    return
}
if ([IO.Path]::GetDirectoryName($Latest) -cne $root) { throw 'Expected a direct child of Backups.' }
if (!(Get-SnapshotTime ([IO.Path]::GetFileName($Latest)))) { return }
$candidates = @(
    foreach ($item in [IO.DirectoryInfo]::new($root).GetDirectories()) {
        $time = Get-SnapshotTime $item.Name
        if (!$time -or $item.FullName -eq $Latest) { continue }
        [pscustomobject]@{Name=$item.Name; Stamp=$time; Path=$item.FullName}
    }
)
if ($candidates.Count -lt $MaxBackups -and ($candidates.Count -lt 4 -or !(Test-Path -LiteralPath $archives))) { return }
Assert-Snapshot $Latest
[void][IO.Directory]::CreateDirectory($archives)
Assert-Directory $archives
$kept = 1
foreach ($candidate in ($candidates | Sort-Object Stamp,Name -Descending)) {
    try {
        Assert-Snapshot $candidate.Path
        if ($kept -lt $MaxBackups) { $kept++; continue }
        Invoke-SnapshotRotation $candidate.Name $false
    } catch {
        Write-Warning "Skipped $($candidate.Name): $_"
    }
}

# Never reclaim archives unless at least five complete, verified snapshots
# remain available. Ignore nonstandard, damaged or manually augmented trees.
if ($kept -lt 5) { return }
function Get-VerifiedArchive([IO.DirectoryInfo]$Folder) {
    $stamp = Get-SnapshotTime $Folder.Name
    if (!$stamp) { return }
    $dir = Get-SafePath $archives $Folder.Name
    if ($dir -cne $Folder.FullName) { throw 'Unexpected archive directory' }
    $bytes = 0L
    foreach ($entry in Get-Tree $dir) {
        $key = [IO.Path]::GetRelativePath($dir, $entry.FullName)
        if ($entry -is [IO.DirectoryInfo]) {
            if ($key -cnotmatch '^UserData(\\maintenance(\\packages(\\[a-f0-9]{64})?)?)?$') { throw 'Unrecognized directory' }
            continue
        }
        if ($key -cnotin @('snapshot.zip','archive.json','UserData-sha256.json') -and
            $key -cnotmatch '^UserData\\maintenance\\packages\\[a-f0-9]{64}\\Neko-Relay-Studio-\d+\.\d+\.\d+-win-x64\.exe(\.sha256|\.update\.json)?$') {
            throw 'Unrecognized archive file'
        }
        $bytes += $entry.Length
    }
    $receipt = [IO.File]::ReadAllText("$dir\archive.json") | ConvertFrom-Json
    if ($receipt.format -ne 1 -or $receipt.name -cne $Folder.Name -or
        $receipt.data -ne (Get-Digest "$dir\UserData-sha256.json") -or
        $receipt.zip -ne (Get-Digest "$dir\snapshot.zip")) { throw 'Archive checksum mismatch' }
    [pscustomobject]@{Path=$dir; Stamp=$stamp; Bytes=$bytes; Digest=$receipt.zip}
}
Assert-Directory $archives
$records = @(
    foreach ($dir in [IO.DirectoryInfo]::new($archives).GetDirectories()) {
        try { Get-VerifiedArchive $dir } catch { Write-Warning "Retained $($dir.Name): $_" }
    }
)
if ($records.Count -lt 2) { return }
$usage = ($records | Measure-Object -Property Bytes -Sum).Sum
$ordered = @($records | Sort-Object Stamp,Path)
# Always keep the newest verified archive, even when it alone exceeds the limit.
foreach ($record in $ordered[0..($ordered.Count-2)]) {
    if ($usage -le $MaxArchiveGiB * 1GB) { break }
    Assert-Directory $root
    Assert-Directory $archives
    $current = Get-VerifiedArchive ([IO.DirectoryInfo]::new($record.Path))
    if (!$current -or $current.Digest -ne $record.Digest -or $current.Bytes -ne $record.Bytes -or
        [IO.Path]::GetDirectoryName($record.Path) -cne $archives) { throw 'Archive changed during rotation' }
    Remove-Item -LiteralPath $record.Path -Recurse -Force
    $usage -= $record.Bytes
    Write-Output "Reclaimed verified archive $($record.Path)"
}
