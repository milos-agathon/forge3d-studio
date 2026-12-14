# Windows release build without any browser automation flags. Only inspect
# process identifiers belonging to the temporary Studio session.
[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)] [string] $Shell,
    [Parameter(Mandatory=$true)] [string] $Evidence
)
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$Shell = (Resolve-Path -LiteralPath $Shell).Path
$null = New-Item -ItemType Directory -Path $Evidence -ErrorAction Stop
$Evidence = (Resolve-Path -LiteralPath $Evidence).Path
$env:FORGE3D_STUDIO_PROFILE_DIR = Join-Path $Evidence 'profile'
$null = New-Item -ItemType Directory -Path $env:FORGE3D_STUDIO_PROFILE_DIR
$env:WEBVIEW2_USER_DATA_FOLDER = Join-Path $Evidence 'browser'
$env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = $null
$env:WEBVIEW2_PIPE_FOR_SCRIPT_DEBUGGER = $null
$initialHash = (Get-FileHash -LiteralPath $Shell).Hash
$child = Start-Process -FilePath $Shell -WorkingDirectory (Split-Path -Parent $Shell) -PassThru -WindowStyle Hidden `
    -RedirectStandardError (Join-Path $Evidence 'shell.err') -RedirectStandardOutput (Join-Path $Evidence 'shell.log')
$snapshots = [Collections.Generic.List[object]]::new()
$evidenceFile = Join-Path $Evidence 'default-off.json'
$passed = $false
try {
    $deadline = (Get-Date).AddSeconds(150)
    $steady = 0
    do {
        if ($child.HasExited) { throw "Studio exited before startup checks with status $($child.ExitCode)" }
        $rows = @(Get-CimInstance Win32_Process -Property Name,ProcessId,ParentProcessId,CreationDate,ExecutablePath,CommandLine)
        $parent = $rows | Where-Object { $_.ProcessId -eq $child.Id }
        # A newly spawned process can be returned before CIM can read its image.
        if (!$parent -or !$parent.ExecutablePath) {
            Start-Sleep -Milliseconds 250
            continue
        }
        if ($parent.ExecutablePath -ne $Shell) {
            throw "Studio process identity changed at PID $($child.Id) to $($parent.ExecutablePath)"
        }
        $owned = @{}
        $owned[[int]$child.Id] = $parent
        do {
            $count = $owned.Count
            foreach ($item in $rows) {
                $p = [int]$item.ParentProcessId
                if ($owned.ContainsKey($p) -and $item.CreationDate -ge $owned[$p].CreationDate) {
                    $owned[[int]$item.ProcessId] = $item
                }
            }
        } while ($owned.Count -gt $count)
        $tree = @(foreach ($item in $owned.Values) {
            $flags = @([regex]::Matches($item.CommandLine, '--(?:remote-debugging-(?:port|pipe|address)|inspect(?:-brk)?|auto-open-devtools-for-tabs|devtools-flags)\b') | ForEach-Object { $_.Value })
            [ordered]@{
                name=$item.Name
                pid=$item.ProcessId
                renderer=($item.Name -eq 'msedgewebview2.exe' -and $item.CommandLine -match '--type=renderer')
                debugSwitches=$flags
            }
        })
        $listening = @(Get-NetTCPConnection -State Listen | Where-Object { $owned.ContainsKey([int]$_.OwningProcess) } |
            Select-Object OwningProcess,LocalPort)
        $portFile = Test-Path -LiteralPath (Join-Path $env:WEBVIEW2_USER_DATA_FOLDER 'EBWebView\DevToolsActivePort')
        $renderers = @($tree | Where-Object { $_.renderer }).Count
        $snapshots.Add([ordered]@{
            utc=[DateTime]::UtcNow.ToString('o')
            processes=$tree
            listeners=$listening
            devtoolsFile=$portFile
            renderers=$renderers
        })
        if ($portFile -or $listening.Count -or @($tree | Where-Object { $_.debugSwitches.Count }).Count) {
            throw 'Unexpected listener, active debugging file or switch in the released app'
        }
        if ($renderers -gt 0) { $steady++ } else { $steady = 0 }
        if ($steady -ge 5) { break }
        Start-Sleep -Seconds 2
    } while ((Get-Date) -lt $deadline)
    if ($steady -lt 5 -or $child.HasExited) { throw 'Cannot confirm a live WebView2 renderer during five observations' }
    if ((Get-FileHash -LiteralPath $Shell).Hash -ne $initialHash) { throw 'Executable changed' }
    $passed = $true
} finally {
    if (!$child.HasExited) {
        $child.Kill()
        if (!$child.WaitForExit(20000)) { throw 'Test process did not exit' }
    }
    $report = [ordered]@{ shell=$Shell; sha256=$initialHash; observations=$snapshots; passed=$passed }
    ConvertTo-Json -InputObject $report -Depth 9 | Set-Content -LiteralPath $evidenceFile -Encoding UTF8
}
Write-Output "Studio launched without debug flags. Five consecutive live snapshots had no listening sockets."
