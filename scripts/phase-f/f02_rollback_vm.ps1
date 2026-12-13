<#
.SYNOPSIS
F02 rollback rehearsal in a disposable Windows x64 guest.
.DESCRIPTION
Restore a clean snapshot with WebView2 present. The harness installs the previous qualified Studio,
upgrades it to the candidate with the candidate engine, saves a project and leaves an autosave with an
unsaved edit. It then reinstalls the previous Studio with the previous engine on the same upgraded profile
and rehearses open, edit, render, save a copy, crash and recovery. Every installer, wheel and fixture is
hashed. Run it on the final (signed) deliverables: take -CandidateInstallerSha256, -CandidateShellSha256
and -CandidateWheelSha256 from the F02 release manifest, not from provenance.json, which records the bytes
before signing. The host verifies the receipt with `f02_release.py rollback`.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string]$SnapshotId,
  [Parameter(Mandatory)] [string]$PackageDir,
  [Parameter(Mandatory)] [ValidateSet('Standard', 'Offline')] [string]$Variant,
  [Parameter(Mandatory)] [string]$CandidateInstallerSha256,
  [Parameter(Mandatory)] [string]$CandidateShellSha256,
  [Parameter(Mandatory)] [string]$PreviousInstaller,
  [Parameter(Mandatory)] [string]$PreviousSha256,
  [Parameter(Mandatory)] [string]$CandidateWheel,
  [Parameter(Mandatory)] [string]$CandidateWheelSha256,
  [Parameter(Mandatory)] [string]$PreviousWheel,
  [Parameter(Mandatory)] [string]$PreviousWheelSha256,
  [Parameter(Mandatory)] [string]$EnginePython,
  [Parameter(Mandatory)] [string]$OutDir
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$machine = Get-CimInstance Win32_ComputerSystem
$os = Get-CimInstance Win32_OperatingSystem
if ("$($machine.Manufacturer) $($machine.Model)" -notmatch 'Virtual|VMware|VirtualBox|QEMU|KVM|HVM|Parallels|^BOCHS_ BXPC____$' -or
    $os.OSArchitecture -ne '64-bit' -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
  throw 'This harness requires a disposable Windows x64 guest.'
}
$identity = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if (!$identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Administrator rights are required in the guest.' }

$OutDir = [IO.Path]::GetFullPath($OutDir)
New-Item -ItemType Directory -Path $OutDir | Out-Null
$PackageDir = (Resolve-Path -LiteralPath $PackageDir).Path
$manifest = Get-Content -Raw -LiteralPath (Join-Path $PackageDir 'provenance.json') | ConvertFrom-Json
$candidate = Join-Path $PackageDir ($manifest.installers | Where-Object variant -eq $Variant).filename
$install = Join-Path $OutDir 'installed'
$profile = Join-Path $OutDir 'profile'
$fixtures = Join-Path $OutDir 'fixtures'
$shell = Join-Path $install 'forge3d-studio-shell.exe'
$driver = Join-Path $PSScriptRoot 'f02_rollback_app.mjs'

function Hash([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Require-Hash([string]$Path, [string]$Expected, [string]$What) {
  $actual = Hash $Path
  if ($actual -ne $Expected.ToLowerInvariant()) { throw "$What digest $actual does not match $Expected" }
  return $actual
}

$receipt = [ordered]@{
  harness = 'f02-rollback'; snapshotId = $SnapshotId; variant = $Variant; arch = $env:PROCESSOR_ARCHITECTURE
  startedUtc = (Get-Date).ToUniversalTime().ToString('o')
  sourceFingerprint = $manifest.sourceFingerprint; candidateShellSha256 = $CandidateShellSha256.ToLowerInvariant()
  candidateInstallerSha256 = Require-Hash $candidate $CandidateInstallerSha256 'Candidate installer'
  previousInstallerSha256 = Require-Hash $PreviousInstaller $PreviousSha256 'Previous installer'
  candidateWheelSha256 = Require-Hash $CandidateWheel $CandidateWheelSha256 'Candidate wheel'
  previousWheelSha256 = Require-Hash $PreviousWheel $PreviousWheelSha256 'Previous wheel'
  enginePythonSha256 = Hash $EnginePython
  steps = @(); passed = $false
}

function Save-Receipt { $receipt | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath (Join-Path $OutDir 'rollback-receipt.json') -Encoding UTF8 }

function Install([string]$Installer, [string]$Label) {
  $started = Get-Date
  $process = Start-Process -FilePath $Installer -ArgumentList "/S /D=$install" -WindowStyle Hidden -PassThru
  if (!$process.WaitForExit(1800000)) { Stop-Process -Id $process.Id; throw "Installer timed out at $Label" }
  if ($process.ExitCode -ne 0 -or !(Test-Path -LiteralPath $shell)) { throw "Installation failed at $Label with exit code $($process.ExitCode)" }
  $record = [ordered]@{ label = $Label; installerSha256 = Hash $Installer; exitCode = $process.ExitCode
    elapsedMs = ((Get-Date) - $started).TotalMilliseconds; shellSha256 = Hash $shell }
  $script:receipt.steps += $record
  Save-Receipt
  return $record
}

function Use-Engine([string]$Wheel, [string]$Label) {
  $destination = Join-Path $OutDir "engine-$Label"
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  [IO.Compression.ZipFile]::ExtractToDirectory($Wheel, $destination)
  $env:FORGE3D_STUDIO_PYTHON = $EnginePython
  $env:FORGE3D_VERIFY_WHEEL = $Wheel
  $env:PYTHONPATH = $destination
  $env:PYTHONNOUSERSITE = '1'
  $env:PYTHONDONTWRITEBYTECODE = '1'
}

function Drive([string]$Action) {
  $directory = Join-Path $OutDir $Action
  $log = Join-Path $OutDir "$Action-desktop.log"
  # Install elevated, then exercise WebView2 under the signed-in desktop user's limited token.
  # The shared launcher grants access to the profile. Studio also writes projects and a still.
  New-Item -ItemType Directory -Path $directory | Out-Null
  if ($Action -eq 'seed') { New-Item -ItemType Directory -Path $fixtures | Out-Null }
  foreach ($folder in @($directory, $fixtures)) {
    & icacls.exe $folder /grant "*$($identity.Identity.User.Value):(OI)(CI)M" | Out-Null
    if ($LASTEXITCODE) { throw "Cannot grant the desktop user access to $folder" }
  }
  $interactive = $env:FORGE3D_E04_GUEST_INTERACTIVE
  $ErrorActionPreference = 'Continue'
  try {
    $env:FORGE3D_E04_GUEST_INTERACTIVE = '1'
    & node $driver --exe $shell --out $directory --profile $profile --fixtures $fixtures --action $Action *> $log
    $status = $LASTEXITCODE
  } finally { $env:FORGE3D_E04_GUEST_INTERACTIVE = $interactive }
  $ErrorActionPreference = 'Stop'
  $path = Join-Path $directory "rollback-$Action.json"
  $result = if (Test-Path -LiteralPath $path) { Get-Content -Raw -LiteralPath $path | ConvertFrom-Json } else { $null }
  $script:receipt[$Action] = [ordered]@{ exitCode = $status; receipt = "$Action/rollback-$Action.json"
    receiptSha256 = if ($result) { Hash $path } else { $null }; passed = [bool]($result -and $result.passed -and $status -eq 0) }
  Save-Receipt
  if (!$script:receipt[$Action].passed) { throw "Rollback $Action failed with exit code $status. See $log" }
}

try {
  $first = Install $PreviousInstaller 'previous-first-install'
  $receipt.previousShellSha256 = $first.shellSha256
  $upgrade = Install $candidate 'candidate-upgrade'
  if ($upgrade.shellSha256 -ne $receipt.candidateShellSha256) { throw 'The upgrade did not install the final shell' }
  Use-Engine $CandidateWheel 'candidate'
  Drive 'seed'
  $rollback = Install $PreviousInstaller 'rollback-to-previous'
  if ($rollback.shellSha256 -ne $first.shellSha256) { throw 'The rollback did not restore the previous shell' }
  Use-Engine $PreviousWheel 'previous'
  Drive 'rehearse'
  $receipt.passed = $true
} catch {
  $receipt.error = "$_"
  throw
} finally {
  $receipt.finishedUtc = (Get-Date).ToUniversalTime().ToString('o')
  Save-Receipt
}
