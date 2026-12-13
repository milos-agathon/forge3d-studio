[CmdletBinding()]
param([ValidateSet("Standard","Offline")][string]$Edition,[string]$Exe,[string]$Packages,
      [string]$Root,[string]$Media,[string]$Output)
$ErrorActionPreference = 'Stop'
if ($env:FORGE3D_E04_GUEST_INTERACTIVE -ne '1' -or
    (Resolve-Path -LiteralPath $Root).Path -ne 'C:\PhaseE\runs\f02-installed-accessibility\fixtures' -or
    (Resolve-Path -LiteralPath $Output).Path -ne 'C:\PhaseE\runs\f02-installed-accessibility\retained') {throw 'Expected dedicated installed app test guest.'}
$cd = @(Get-CimInstance Win32_LogicalDisk -Filter "VolumeName='PHASEE_LANE' AND DriveType=5")
if ($cd.Count -ne 1 -or [IO.Path]::GetPathRoot($Media) -ne ($cd[0].DeviceID+'\')) {throw 'Missing read-only qualification media.'}
$reader = Join-Path $Root 'reader'
$info = Get-Content -Raw -LiteralPath "$Media\nvda-runtime.json" | ConvertFrom-Json
if ((Get-FileHash -LiteralPath "$Media\nvda.zip").Hash -ne $info.sha256) {throw 'Reader package digest differs.'}
if ($Edition -eq 'Standard') {
    if (Test-Path -LiteralPath $reader) {throw 'Expected fresh reader directory.'}
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::ExtractToDirectory("$Media\nvda.zip",$reader)
}
$readerDigest = (Get-FileHash -LiteralPath "$reader\nvda.exe").Hash.ToLowerInvariant()
if ($readerDigest -ne '23cadc236ad260d237c3ae3e6f2f3a58fc669f8bde6d9529a680a5a921037871') {
    throw 'Reader binary changed.'
}
$dir = Join-Path $Root $Edition
$dest = (New-Item -ItemType Directory -Path "$Output\reader-$Edition").FullName
$started = [DateTime]::UtcNow
$initial = @(Get-Process -Name nvda -ErrorAction SilentlyContinue)
if ($initial.Count) {throw 'Expected a separate reader session for this edition.'}
try {
    $ErrorActionPreference = 'Continue'
    & node.exe "$PSScriptRoot\f01_reader.mjs" $Exe "$Packages\provenance.json" $dir "$PSScriptRoot\nvda-control.ps1" "$reader\nvda.exe" $Edition *> "$dest\reader.log"
    $code = $LASTEXITCODE
} finally {
    $ErrorActionPreference = 'Stop'
}
if (Test-Path -LiteralPath $dir) {
    Get-ChildItem -LiteralPath $dir -File | Where-Object Extension -in '.json','.png' | Copy-Item -Destination $dest
    foreach ($name in 'Accessible copy.studio3d','Accessible still.png','Accessible still.json') {
        $path = Join-Path "$dir\fixtures" $name
        if (Test-Path -LiteralPath $path) {Copy-Item -LiteralPath $path -Destination $dest}
    }
    foreach ($name in 'studio-speech.jsonl','nvda-command-attempts.log','probe-ready.txt') {
        $path = Join-Path "$dir\reader-profile" $name
        if (Test-Path -LiteralPath $path) {Copy-Item -LiteralPath $path -Destination $dest}
    }
}
if ($code) {throw "NVDA and keyboard checks failed on $Edition ($code)."}

# The normal --quit call runs in the reader driver. An asynchronous copy
# can outlive that call in the virtual guest. Only retire a new process
# launched from the pinned reader directory on this dedicated test disk.
$retired = @()
$quiet = 0
foreach ($attempt in 1..60) {
    Start-Sleep -Milliseconds 500
    $remaining = @(Get-Process -Name nvda -ErrorAction SilentlyContinue)
    if (!$remaining.Count) {
        $quiet++
        if ($quiet -ge 6) {break}
        continue
    }
    $quiet = 0
    if ($attempt -lt 12) {continue}
    foreach ($process in $remaining) {
        if ($process.HasExited) {continue}
        if ($process.Path -ne "$reader\nvda.exe" -or $process.StartTime.ToUniversalTime() -lt $started -or
            (Get-FileHash -LiteralPath $process.Path).Hash -ne $readerDigest) {
            throw 'Unexpected reader process. Leaving it unchanged.'
        }
        if (!$process.HasExited) {
            $process.Kill()
            if (!$process.WaitForExit(10000)) {throw 'Portable reader did not exit.'}
            $retired += $process.Id
        }
    }
}
[ordered]@{
    edition=$Edition; readerSha256=$readerDigest; startUtc=$started.ToString('o')
    endUtc=[DateTime]::UtcNow.ToString('o'); initial=$initial.Count; remaining=$remaining.Count
    quietSamples=$quiet; retired=$retired
} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath "$dest\shutdown.json" -Encoding UTF8
if ($remaining.Count -or $quiet -lt 6) {throw 'The portable reader was still running after this test.'}
