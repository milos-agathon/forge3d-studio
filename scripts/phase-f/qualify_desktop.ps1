# Run one interactive Studio at a time. Always keep previous attempts.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Build,
    [Parameter(Mandatory)][string]$Freeze,
    [ValidateRange(1,999)][int]$Attempt=1,
    [string[]]$Routes
)
$ErrorActionPreference='Stop'
$inventory=@(
    'memory','viewport','replacements','picker','workflows','assets','relinks','dataset',
    'layers','camera','exports','controls','contrast','layout','launch-standard','launch-offline',
    'cache','navigation','motion','gizmo','terrain','latency'
)
if (!$Routes) { $Routes=$inventory }
if (($Routes | Sort-Object -Unique).Count -ne $Routes.Count) { throw 'Duplicate desktop route' }
if ($env:F01_CACHE_SOURCE) { throw 'No preloaded test cache permitted' }
$root=(Resolve-Path -LiteralPath $Build).Path
$report=Join-Path $root 'payload-verification.json'
$payload=Get-Content -Raw -LiteralPath $report | ConvertFrom-Json
$register=Get-Content -Raw -LiteralPath "$root/register.json" | ConvertFrom-Json
$expected=$register.candidate
if (!$payload.shellsMatchByteForByte -or !$payload.nsisMarkerVerified -or
    $payload.shellSha256 -ne $expected.shellSha256 -or $payload.sourceFingerprint -ne $expected.sourceFingerprint -or
    (Get-FileHash -LiteralPath $env:FORGE3D_VERIFY_WHEEL).Hash -ne $expected.engineWheelSha256 -or
    (Get-FileHash -LiteralPath $env:FORGE3D_STUDIO_PYTHON).Hash -ne $expected.runtime) {
    throw 'The verified product or runtime identity changed'
}
$base=(Resolve-Path -LiteralPath $Freeze).Path
$inputs=Get-Content -LiteralPath "$base/inputs.json" -Raw | ConvertFrom-Json
$style="$base/source/src/styles.css"
if ((Get-FileHash -LiteralPath $style).Hash -ne $inputs.'src/styles.css') { throw 'Baseline changed' }
$folder=Join-Path $root 'probes'
$null=New-Item -ItemType Directory -Force -Path $folder
foreach ($route in $Routes) {
    if ($inventory -cnotcontains $route) { throw "Unknown route $route" }
    $outcome=Join-Path $folder "$route-$Attempt"
    if ((Test-Path -LiteralPath $outcome) -or (Test-Path -LiteralPath "$outcome.log")) {
        throw "Attempt already exists for $route. Choose a new attempt number."
    }
}
$failed=@()
Push-Location (Resolve-Path "$PSScriptRoot/../..")
try {
    foreach ($route in $Routes) {
        $outcome=Join-Path $folder "$route-$Attempt"
        $edition=if ($route -eq 'launch-standard') {'Standard'} else {'Offline'}
        $shell="$root/extracted/$edition/forge3d-studio-shell.exe"
        if ((Get-FileHash -LiteralPath $shell).Hash -ne $expected.shellSha256) { throw "Changed $edition" }
        $test=$route
        $parameters=@()
        if ($route -like 'launch-*') {
            $test='launch'
            $parameters=@($edition,"$root/extracted/Offline")
        } elseif ($route -eq 'contrast') {
            $parameters=@($style)
        }
        Write-Output "$([datetime]::UtcNow.ToString('o'))  $route  $edition  attempt $Attempt"
        node --experimental-strip-types "$PSScriptRoot/f01_$test.mjs" $shell $report $outcome @parameters *> "$outcome.log"
        $exitCode=$LASTEXITCODE
        Get-Content -LiteralPath "$outcome.log" -Tail 4
        if ($exitCode -or !(Test-Path -LiteralPath "$outcome/probe.json")) {
            $failed+=$route
            continue
        }
        $receipt=Get-Content -LiteralPath "$outcome/probe.json" -Raw | ConvertFrom-Json
        if ($receipt.passed -ne $true -or $receipt.diagnostic -or $receipt.error -or
            $receipt.sourceFingerprint -ne $expected.sourceFingerprint -or
            $receipt.shellSha256 -ne $expected.shellSha256 -or $receipt.wheelSha256 -ne $expected.engineWheelSha256) {
            $failed+=$route
        }
    }
} finally { Pop-Location }
if ($failed.Count) { throw "Failed desktop tests $($failed -join ', ')" }
Write-Output "Passed all $($Routes.Count) requested desktop tests."
