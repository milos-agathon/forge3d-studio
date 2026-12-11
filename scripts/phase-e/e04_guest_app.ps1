param([Parameter(Mandatory)] [string]$Config, [switch]$Interactive)

$ErrorActionPreference = 'Stop'
$directory = Split-Path -Parent (Resolve-Path -LiteralPath $Config).Path
$job = Get-Content -Raw -LiteralPath $Config | ConvertFrom-Json
$user = [Security.Principal.WindowsIdentity]::GetCurrent()
if ($Interactive) {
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
  $marker = @{ exitCode = $code; error = $failure; utc = (Get-Date).ToUniversalTime().ToString('o') } | ConvertTo-Json -Compress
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
$action = New-ScheduledTaskAction -Execute 'powershell.exe' `
  -Argument ('-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "{0}" -Config "{1}" -Interactive' -f $PSCommandPath, $Config)
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 20)
$taskUser = New-ScheduledTaskPrincipal -UserId $user.Name -LogonType Interactive -RunLevel Limited
$name = 'Forge3D Studio qualification ' + [guid]::NewGuid().ToString('N')
Register-ScheduledTask -TaskName $name -Action $action -Principal $taskUser -Settings $settings | Out-Null
try {
  $started = (Get-Date).AddSeconds(-2)
  $exitFile = Join-Path $directory 'interactive-exit.json'
  $markerSeen = $null
  Start-ScheduledTask -TaskName $name
  $deadline = (Get-Date).AddMinutes(20)
  while ((Get-Date) -lt $deadline) {
    $current = Get-ScheduledTask -TaskName $name
    $info = Get-ScheduledTaskInfo -TaskName $name
    $marker = if (Test-Path -LiteralPath $exitFile) { Get-Content -Raw -LiteralPath $exitFile | ConvertFrom-Json }
    $ran = $info.LastRunTime -ge $started -and $info.LastTaskResult -notin @(267009,267011)
    if ($marker -and !$markerSeen) { $markerSeen = Get-Date }
    # A wrapper that wrote its marker is exiting; do not wait on a stale Running state.
    $settled = $current.State -ne 'Running' -or ($markerSeen -and (Get-Date) -gt $markerSeen.AddSeconds(30))
    if ($settled -and ($marker -or $ran)) {
      $state = [ordered]@{ started = $started.ToString('o'); lastRunTime = $info.LastRunTime.ToString('o')
        lastTaskResult = $info.LastTaskResult; state = [string]$current.State; marker = $marker }
      $state | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $directory 'launcher-state.json') -Encoding ascii
      if ($marker -and ($marker.exitCode -or $marker.error)) {
        throw "The standard-user desktop task exited $($marker.exitCode). $($marker.error)"
      }
      if (!$marker -and $info.LastTaskResult) { throw "The standard-user desktop task exited $($info.LastTaskResult)." }
      exit 0
    }
    Start-Sleep -Seconds 1
  }
  throw ("The standard-user desktop task timed out in state {0} with last result {1} at {2}." -f
    $current.State, $info.LastTaskResult, $info.LastRunTime.ToString('o'))
} finally {
  Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $name -Confirm:$false
}
