param([Parameter(Mandatory)] [string]$Config, [switch]$Interactive, [string]$RunId)

$ErrorActionPreference = 'Stop'
$directory = Split-Path -Parent (Resolve-Path -LiteralPath $Config).Path
$job = Get-Content -Raw -LiteralPath $Config | ConvertFrom-Json
$user = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($Interactive) {
  if ($RunId -notmatch '^[a-f0-9]{32}$') { throw 'Missing desktop run identifier.' }
  $groups = & whoami.exe /groups /fo csv /nh
  if (($groups -join "`n") -notmatch '\bS-1-16-8192\b') { throw 'Studio requires the standard desktop token for this check.' }
  $env:FORGE3D_STUDIO_QA_STARTUP_TIMEOUT_MS = [string]$job.timeout
  # Wait for the worker process itself, without redirected pipes that processes
  # started by Studio could inherit. The worker records its own errors.
  $exitFile = Join-Path $directory 'interactive-exit.json'
  $code = 1
  $failure = $null
  try {
    $start = [Diagnostics.ProcessStartInfo]::new($job.node)
    $start.Arguments = '"{0}" "{1}"' -f (Join-Path $PSScriptRoot 'e04_guest_app.mjs'), $Config
    $start.UseShellExecute = $false
    $start.CreateNoWindow = $true
    $worker = [Diagnostics.Process]::Start($start)
    $worker.WaitForExit()
    $code = $worker.ExitCode
  } catch { $failure = $_.Exception.Message }
  # The controller completes on this marker rather than on scheduler run times.
  $marker = @{ runId = $RunId; exitCode = $code; error = $failure; utc = [DateTime]::UtcNow.ToString('o') } | ConvertTo-Json -Compress
  [IO.File]::WriteAllText("$exitFile.tmp", $marker)
  Move-Item -LiteralPath "$exitFile.tmp" -Destination $exitFile -Force
  exit $code
}

$machine = Get-CimInstance Win32_ComputerSystem
$principal = [Security.Principal.WindowsPrincipal]::new($user)
if ("$($machine.Manufacturer) $($machine.Model)" -notmatch 'Virtual|VMware|VirtualBox|QEMU|KVM|HVM|Parallels|^BOCHS_ BXPC____$' -or
    !$principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this launcher as administrator in the disposable guest.'
}
foreach ($folder in @($directory, $job.options.env.FORGE3D_STUDIO_PROFILE_DIR)) {
  & icacls.exe $folder /grant "*$($user.User.Value):(OI)(CI)M" | Out-Null
  if ($LASTEXITCODE) { throw "Could not grant the desktop user access to $folder." }
}
$RunId = [guid]::NewGuid().ToString('N')
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Config "{1}" -Interactive -RunId {2}' -f $PSCommandPath, $Config, $RunId)
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 20)
$taskUser = New-ScheduledTaskPrincipal -UserId $user.Name -LogonType Interactive -RunLevel Limited
$name = 'Forge3D Studio qualification ' + $RunId
Register-ScheduledTask -TaskName $name -Action $action -Principal $taskUser -Settings $settings | Out-Null
try {
  $started = [DateTime]::UtcNow
  $exitFile = Join-Path $directory 'interactive-exit.json'
  if (Test-Path -LiteralPath $exitFile) { throw 'The guest desktop directory already contains a result.' }
  Start-ScheduledTask -TaskName $name
  $deadline = $started.AddMinutes(20)
  while ([DateTime]::UtcNow -lt $deadline) {
    # Task Scheduler can temporarily lose a running task from its CIM view.
    # The standard-user wrapper atomically publishes the worker's exit code.
    if (Test-Path -LiteralPath $exitFile) {
      $marker = Get-Content -Raw -LiteralPath $exitFile | ConvertFrom-Json
      if ($marker.runId -cne $RunId -or $null -eq $marker.exitCode -or !$marker.utc) {
        throw 'Missing or stale desktop completion marker.'
      }
      $state = [ordered]@{ started = $started.ToString('o'); runId = $RunId; marker = $marker }
      $state | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $directory 'launcher-state.json') -Encoding ascii
      if ($marker.exitCode -ne 0 -or $marker.error) {
        throw "The standard-user desktop task exited $($marker.exitCode). $($marker.error)"
      }
      exit 0
    }
    Start-Sleep -Seconds 1
  }
  throw "The standard-user desktop task did not record its exit for run $RunId."
} finally {
  Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
}
