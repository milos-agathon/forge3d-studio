# Run only from f01_installed.ps1 with two read-only verification discs.
[CmdletBinding()]
param([string]$Exe,[string]$Manifest,[string]$Root,[string]$Output)
$ErrorActionPreference = 'Stop'
$vm = Get-CimInstance Win32_ComputerSystem
if ($vm.Model -ne 'Phase E Windows x64' -and !($vm.Manufacturer -eq 'BOCHS_' -and $vm.Model -eq 'BXPC____')) {
    throw 'Only the disposable qualification guest is supported.'
}
if ((Resolve-Path -LiteralPath $Root).Path -ne 'C:\PhaseE\runs\f02-publication\fixtures' -or
    (Resolve-Path -LiteralPath $Output).Path -ne 'C:\PhaseE\runs\f02-publication\retained') {throw 'Wrong test directory.'}
foreach ($label in 'PHASEE_STACK','PHASEE_LANE') {
    if (@(Get-CimInstance Win32_LogicalDisk -Filter "VolumeName='$label' AND DriveType=5").Count -ne 1) {throw "Missing $label CD-ROM."}
}
$raw = @(Get-Disk | Where-Object {
    $_.PartitionStyle -eq 'RAW' -and $_.Size -eq 384MB -and !$_.IsSystem -and !$_.IsBoot -and
    !$_.IsReadOnly -and $_.FriendlyName -like '*QEMU*'
})
if ($raw.Count -ne 1 -or $raw[0].Number -eq (Get-Partition -DriveLetter C).DiskNumber) {
    throw 'Expected exactly one blank, non-system 384 MiB QEMU disk.'
}
$disk = $raw[0]
$disk | Select-Object Size,Number,PartitionStyle,IsSystem,IsBoot,FriendlyName | ConvertTo-Json | Set-Content "$Output\test-disk.json"
$disk | Initialize-Disk -PartitionStyle MBR -Confirm:$false
$paths = @{}
foreach ($format in 'NTFS','exFAT') {
    $part = if ($format -eq 'NTFS') {
        New-Partition -DiskNumber $disk.Number -Size 184MB -AssignDriveLetter
    } else {
        New-Partition -DiskNumber $disk.Number -UseMaximumSize -AssignDriveLetter
    }
    if ($part.DiskNumber -ne $disk.Number -or !$part.DriveLetter -or $part.DriveLetter -eq 'C' -or $part.IsBoot -or $part.IsSystem) {
        throw 'Unexpected partition or drive letter.'
    }
    $vol = $part | Format-Volume -FileSystem $format -NewFileSystemLabel ("F01_"+$format) -Confirm:$false
    if ($vol.FileSystem -ne $format -or $vol.Size -gt 220MB -or $vol.Size -lt 100MB) {throw "Wrong $format scratch volume"}
    $folder = New-Item -ItemType Directory -Path ($part.DriveLetter + ':\TestOutput')
    $paths[$format] = $folder.FullName
}
$dir = New-Item -ItemType Directory -Path "$Root\publication"
$inputs = New-Item -ItemType Directory -Path "$dir\inputs"
foreach ($file in 'west.tif','east.tif','survey.geojson','A.studio3d') {
    Copy-Item -LiteralPath "$PWD\docs\vp18-fixtures\$file" -Destination $inputs
}
$source = "$inputs\A.studio3d"
New-Item -ItemType HardLink -Path "$dir\hard.studio3d" -Target $source | Out-Null
New-Item -ItemType SymbolicLink -Path "$dir\symbolic.studio3d" -Target $source | Out-Null
New-Item -ItemType Junction -Path "$dir\joined" -Target $inputs.FullName | Out-Null
$denied = (New-Item -ItemType Directory -Path "$dir\denied").FullName
# Remove write access from this empty directory only. The standard desktop
# token can still enumerate it to check cleanup after every failed action.
$user = [Security.Principal.WindowsIdentity]::GetCurrent()
& icacls.exe $denied /inheritance:r /grant:r "*$($user.User.Value):(OI)(CI)RX" '*S-1-5-18:(OI)(CI)F' | Out-Null
if ($LASTEXITCODE) {throw 'Cannot prepare permission test'}
& icacls.exe $paths.NTFS /grant "*$($user.User.Value):(OI)(CI)M" | Out-Null
if ($LASTEXITCODE) {throw 'Cannot prepare writable test directory'}
$env:FORGE3D_PUBLICATION_GUEST = '1'
try {
    # Windows PowerShell wraps native stderr in an ErrorRecord. Preserve the
    # full log and partial receipt before reporting the native exit status.
    $ErrorActionPreference = 'Continue'
    & node.exe "$PSScriptRoot\f01_publication.mjs" $Exe $Manifest $dir.FullName $paths.NTFS $paths.exFAT *> "$Output\publication.log"
    $code = $LASTEXITCODE
} finally {
    $ErrorActionPreference = 'Stop'
}
if (Test-Path -LiteralPath "$dir\receipt.json") {
    Copy-Item -LiteralPath "$dir\receipt.json" -Destination "$Output\publication-steps.json"
}
foreach ($name in 'copy-2.studio3d','control.png','control.json') {
    $path = Join-Path "$dir\saved" $name
    if (Test-Path -LiteralPath $path) {Copy-Item -LiteralPath $path -Destination $Output}
}
if ($code) {throw "Publication checks failed ($code)."}
