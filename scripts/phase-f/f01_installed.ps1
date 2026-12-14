# Run from the read-only, session-specific ISO inside the disposable Phase E guest.
# The same directory must survive all three installs, including standard after offline.
$ErrorActionPreference = 'Stop'
$cfg = Get-Content -Raw -LiteralPath (Join-Path $PSScriptRoot 'lane.json') | ConvertFrom-Json
$machine = Get-CimInstance Win32_ComputerSystem
$kvm = (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'kvm-guest.txt') -PathType Leaf) -and
    $machine.Manufacturer -eq 'BOCHS_' -and $machine.Model -eq 'BXPC____'
if ($machine.Model -ne 'Phase E Windows x64' -and !$kvm) { throw 'Expected a disposable Phase E Windows guest.' }
if ($cfg.scenario -notin @('starter-switches','installed-accessibility','publication') -or
    $cfg.id -ne "f02-$($cfg.scenario)") { throw 'Unexpected guest test id.' }
$stackDrive = @(Get-CimInstance Win32_LogicalDisk -Filter "VolumeName='PHASEE_STACK' AND DriveType=5")
$laneDrive = @(Get-CimInstance Win32_LogicalDisk -Filter "VolumeName='PHASEE_LANE' AND DriveType=5")
if ($stackDrive.Count -ne 1 -or $laneDrive.Count -ne 1 -or
    [IO.Path]::GetPathRoot($PSScriptRoot) -ne ($laneDrive[0].DeviceID+'\')) { throw 'Mount the two read-only verification ISOs.' }
$stack = $stackDrive[0].DeviceID + '\'
$base = Join-Path 'C:\PhaseE\runs' $cfg.id
if (Test-Path -LiteralPath $base) { throw 'Use a fresh guest overlay.' }
$tools = Join-Path $base 'tools'
$binary = Join-Path $base 'installed'
$exe = Join-Path $binary 'forge3d-studio-shell.exe'
$packages = Join-Path $PSScriptRoot 'packages'
$manifest = Join-Path $packages 'provenance.json'
$provenance = Get-Content -Raw -LiteralPath $manifest | ConvertFrom-Json
$work = Join-Path $base 'fixtures'
$files = Join-Path $base 'retained'
$transcript = Join-Path $files 'installer.log'
$wheel = Join-Path $stack 'wheels/c07-candidate/forge3d-1.53.1-cp310-abi3-win_amd64.whl'
$record = [ordered]@{
    scenario = $cfg.scenario
    started = [datetime]::UtcNow.ToString('o')
    snapshot = $cfg.snapshot
    hardware = $machine | Select-Object Manufacturer,Model
    os = Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, BuildNumber
    sourceFingerprint = $provenance.sourceFingerprint
    shellSha256 = $provenance.shellSha256
    wheelSha256 = (Get-FileHash -LiteralPath $wheel).Hash.ToLowerInvariant()
    passed = $false
    steps = @()
}
New-Item -ItemType Directory -Path $tools,$work,$files | Out-Null
function Get-Digest([string]$Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}
function Confirm-Step([string]$Name,[string]$Result) {
    $observed = Get-Content -LiteralPath $Result -Raw | ConvertFrom-Json
    if (!$observed.passed -or $record.shellSha256 -ne $observed.shellSha256 -or
        $record.sourceFingerprint -ne $observed.sourceFingerprint) { throw "Evidence mismatch on $Name" }
    $retained = Join-Path $files "$Name.json"
    Copy-Item -LiteralPath $Result -Destination $retained
    $record.steps += [ordered]@{ test=$Name; digest=Get-Digest $retained; passed=$true; time=[datetime]::UtcNow.ToString('o') }
}
function Install-Edition([string]$Edition) {
    $entry = @($provenance.installers | Where-Object variant -eq $Edition)
    if ($entry.Count -ne 1 -or [IO.Path]::GetFileName($entry[0].filename) -ne $entry[0].filename) { throw 'Missing or ambiguous installer.' }
    $installer = Join-Path $packages $entry[0].filename
    $digest = Get-Digest $installer
    if ($digest -ne $entry[0].sha256) { throw "Package digest mismatch for $Edition" }
    $began = [datetime]::UtcNow
    "$($began.ToString('o')) Install $Edition $digest" | Add-Content -LiteralPath $transcript
    $setup = Start-Process -FilePath $installer -ArgumentList "/S /D=$binary" -WindowStyle Hidden -PassThru
    if (!$setup.WaitForExit(900000)) { throw "Setup timeout for $Edition" }
    if ($setup.ExitCode -ne 0 -or (Get-Digest $exe) -ne $record.shellSha256) { throw "Setup failed for $Edition" }
    $bundled = @(Get-ChildItem -LiteralPath "$binary\assets" -File -Recurse -ErrorAction SilentlyContinue)
    $resources = @{}
    foreach ($asset in $bundled) { $resources[$asset.FullName.Substring($binary.Length+1)] = Get-Digest $asset.FullName }
    if ($Edition -eq 'Offline' -and $resources.Count -lt 8) { throw 'Offline starter files are missing.' }
    if ($Edition -eq 'Standard' -and $record.steps.Count -eq 0 -and $resources.Count) { throw 'Fresh Standard contains starter files.' }
    $record.steps += [ordered]@{ edition=$Edition; installer=$entry[0].filename; sha256=$digest; exitCode=$setup.ExitCode
        started=$began.ToString('o'); shellSha256=Get-Digest $exe; files=$resources; finished=[datetime]::UtcNow.ToString('o') }
}
try {
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    if ($record.wheelSha256 -ne '56a81fd4f90fc0293f6a8f7691050b3a451576eac8e94f34b218325993791dbb') { throw 'Unqualified C07 wheel.' }
    $runtime = Join-Path $base 'runtime'
    [IO.Compression.ZipFile]::ExtractToDirectory((Join-Path $stack 'PYTHON_RUNTIME.zip'),$runtime)
    $site = Join-Path $runtime 'Lib\site-packages'
    if (@(Get-ChildItem -LiteralPath $site -Filter 'forge3d*').Count) { throw 'Expected an empty engine site.' }
    [IO.Compression.ZipFile]::ExtractToDirectory($wheel,$site)
    $env:FORGE3D_STUDIO_PYTHON = Join-Path $runtime 'python.exe'
    $env:FORGE3D_VERIFY_WHEEL = $wheel
    $env:FORGE3D_NO_BOOTSTRAP = '1'
    $env:PYTHONDONTWRITEBYTECODE = '1'
    $env:PYTHONNOUSERSITE = '1'
    $env:FORGE3D_STUDIO_QA_STARTUP_TIMEOUT_MS = '240000'
    $env:FORGE3D_CDP_TIMEOUT_MS = '960000'
    $env:FORGE3D_E04_GUEST_INTERACTIVE = '1'
    $node = Join-Path $base 'node.exe'
    Copy-Item -LiteralPath (Join-Path $stack 'node.exe') -Destination $node
    $env:PATH = "$base;$runtime;" + $env:PATH
    if ($cfg.scenario -in @('publication','installed-accessibility')) {
        $driver = Join-Path $PSScriptRoot 'vulkan_lvp.dll'
        if ((Get-Digest $driver) -ne 'ed801c8c08f085ddc4b006fbd7f5e5470cfb9a371575b5595aa2d21941687b2f') {throw 'Wrong software Vulkan driver.'}
        $loader = Get-ChildItem "${env:ProgramFiles(x86)}\Microsoft\EdgeWebView\Application\*\vulkan-1.dll" | Select-Object -Last 1
        if (!$loader) {throw 'No WebView2 Vulkan loader.'}
        Copy-Item -LiteralPath $loader.FullName -Destination $runtime
        $env:VK_DRIVER_FILES = Join-Path $PSScriptRoot 'lvp_icd.x86_64.json'
        $env:VK_ICD_FILENAMES = $env:VK_DRIVER_FILES
        $env:WGPU_BACKENDS = 'vulkan'
        $env:WGPU_BACKEND = 'vulkan'
        $record.guestRenderer = @{ driver=Get-Digest $driver; loader=Get-Digest $loader.FullName; manifest=Get-Digest $env:VK_DRIVER_FILES }
    }
    & $env:FORGE3D_STUDIO_PYTHON -I -c "import forge3d,rasterio,numpy; print(forge3d.__file__)" *> "$files\engine.log"
    if ($LASTEXITCODE) { throw 'C07 local import failed.' }
    if ($cfg.scenario -eq 'publication' -and (Test-Path -LiteralPath "$PSScriptRoot\time-probe.py")) {
        # Optional diagnostic only. This does not substitute for recognition
        # by Studio or change the deadline or the result of the installed run.
        $begin = [datetime]::UtcNow
        $p = Start-Process -FilePath $env:FORGE3D_STUDIO_PYTHON -ArgumentList "-u $PSScriptRoot\time-probe.py" -WorkingDirectory $runtime -WindowStyle Hidden -PassThru -RedirectStandardOutput "$files\diagnostic.json" -RedirectStandardError "$files\diagnostic.log"
        if (!$p.WaitForExit(480000)) { $p.Kill(); $p.WaitForExit() }
        $record.diagnostic = @{ exitCode=$p.ExitCode; seconds=([datetime]::UtcNow-$begin).TotalSeconds }
    }
    Copy-Item -LiteralPath (Join-Path $stack 'scripts'),(Join-Path $stack 'docs'),(Join-Path $stack 'samples') -Recurse -Destination $tools
    $phase = Join-Path $tools 'scripts\phase-f'
    New-Item -ItemType Directory -Force -Path $phase | Out-Null
    foreach ($item in Get-ChildItem -LiteralPath "$PSScriptRoot\harness" -File) {
        $target = if ($item.Name -like 'e04_*' -or $item.Name -eq 'starter_relay.mjs') { "$tools\scripts\phase-e" } else { $phase }
        Copy-Item -LiteralPath $item.FullName -Destination $target -Force
    }
    $user = [Security.Principal.WindowsIdentity]::GetCurrent()
    & icacls.exe $work /grant "*$($user.User.Value):(OI)(CI)M" | Out-Null
    if ($LASTEXITCODE) { throw 'Could not make test fixtures writable on the standard desktop.' }
    Set-Location -LiteralPath $tools
    switch ($cfg.scenario) {
        'starter-switches' {
            $steps = @(@('Standard','download'),@('Offline','switch-offline'),@('Standard','switch-standard'))
            foreach ($step in $steps) {
                Install-Edition $step[0]
                $task = $step[1]
                & $node "$phase\f01_starters.mjs" $exe $manifest "$work\starters" $task *> "$files\$task.log"
                if ($LASTEXITCODE) { throw "Starter check failed on $task" }
                Confirm-Step $task "$work\starters\$task\starter-receipt.json"
            }
            Copy-Item -LiteralPath "$work\starters\saved.json" -Destination $files
            Copy-Item -LiteralPath "$work\starters\projects" -Recurse -Destination $files
            # Prove these projects also survive *removal* of the app. A switch
            # can leave old resources on disk, so install into a fresh path.
            $uninstall = Start-Process -FilePath "$binary\uninstall.exe" -ArgumentList "/S _?=$binary" -WindowStyle Hidden -PassThru
            if (!$uninstall.WaitForExit(300000) -or $uninstall.ExitCode -ne 0 -or (Test-Path -LiteralPath $exe)) { throw 'Uninstall failed' }
            $oldPath = $binary
            $binary = Join-Path $base 'reinstalled'
            $exe = Join-Path $binary 'forge3d-studio-shell.exe'
            if (Test-Path -LiteralPath $binary) { throw 'Reinstallation path was not fresh' }
            Install-Edition 'Standard'
            if (Test-Path -LiteralPath "$binary\assets\tif\Bryce_Canyon_1024.tif") { throw 'Reinstalled Standard inherited Offline files.' }
            & $node "$phase\f01_starters.mjs" $exe $manifest "$work\starters" restart *> "$files\restart.log"
            if ($LASTEXITCODE) { throw 'Reopening saved projects after reinstallation failed.' }
            Confirm-Step 'restart' "$work\starters\restart\starter-receipt.json"
            $record.reinstallation = @{ previous=$oldPath; current=$binary; uninstallExit=$uninstall.ExitCode }
        }
        'installed-accessibility' {
            foreach ($edition in @('Standard','Offline')) {
                Install-Edition $edition
                & "$phase\f01_reader.ps1" -Edition $edition -Exe $exe -Packages $packages -Root $work -Media $PSScriptRoot -Output $files
                Confirm-Step $edition "$work\$edition\receipt.json"
            }
        }
        'publication' {
            Install-Edition 'Standard'
            & "$phase\f01_publication.ps1" -Exe $exe -Manifest $manifest -Root $work -Output $files
            Confirm-Step 'publication' "$work\publication\receipt.json"
        }
    }
    $record.passed = $true
} catch {
    $record.error = $_.Exception.Message
    ($_ | Out-String) + $_.ScriptStackTrace | Add-Content -LiteralPath $transcript
} finally {
    $record.finished = [datetime]::UtcNow.ToString('o')
    [IO.File]::WriteAllText("$files\installed-receipt.json",($record | ConvertTo-Json -Depth 20))
    foreach ($item in Get-ChildItem -LiteralPath $work -Recurse -File -Filter '*receipt.json' -ErrorAction SilentlyContinue) {
        $relative = $item.FullName.Substring($work.Length+1).Replace('\','_')
        Copy-Item -LiteralPath $item.FullName -Destination (Join-Path $files "record-$relative")
    }
    $diagnostics = @('shell.err','interactive.log','worker-trace.log','interactive-exit.json','launcher.log','launcher-state.json')
    foreach ($file in Get-ChildItem -LiteralPath $work -File -Recurse -Include $diagnostics -ErrorAction SilentlyContinue) {
        if ($file.Name -notin $diagnostics) { continue }
        $log = $file.FullName.Substring($work.Length+1).Replace('\','_')
        Copy-Item -LiteralPath $file.FullName -Destination (Join-Path $files $log)
    }
    [IO.Compression.ZipFile]::CreateFromDirectory($files,"$base\receipt.zip")
    shutdown.exe /s /t 5
}
