[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)] [ValidateSet('Inventory', 'Sample', 'Tree')] [string]$Mode,
  [int]$StudioPid,
  [int]$RootPid,
  [string]$StopFile,
  [int]$GraceMs = 30000
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Write-Json($Value) {
  ConvertTo-Json -InputObject $Value -Depth 6 -Compress
}

if ($Mode -eq 'Inventory') {
  Add-Type -AssemblyName System.Windows.Forms
  $controllers = @(Get-CimInstance Win32_VideoController -Property Name,DriverVersion,PNPDeviceID |
    Select-Object Name,DriverVersion,PNPDeviceID)
  Write-Json @{
    controllers = $controllers
    screens = @([System.Windows.Forms.Screen]::AllScreens | ForEach-Object {
      @{
        device = $_.DeviceName; primary = $_.Primary
        x = $_.Bounds.X; y = $_.Bounds.Y; width = $_.Bounds.Width; height = $_.Bounds.Height
      }
    })
    narratorVersion = (Get-Item -LiteralPath (Join-Path $env:SystemRoot 'System32/Narrator.exe')).VersionInfo.FileVersion
  }
  exit
}

if ($Mode -eq 'Sample') {
  # WDDM charges TotalCommitted to a process and adapter. The sum of charges
  # across Studio and its children is a conservative bound on app allocations,
  # because resources shared by two app processes may be charged twice.
  $studioCreation = $null
  while (Get-Process -Id $StudioPid -ErrorAction SilentlyContinue) {
    $start = [DateTimeOffset]::UtcNow
    try {
      # The ancestry snapshot also carries private bytes for workers that exit before the GPU query.
      $processes = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,PrivatePageCount)
      $studio = $processes | Where-Object { $_.ProcessId -eq $StudioPid } | Select-Object -First 1
      if (-not $studio) { break }
      if ($null -eq $studioCreation) { $studioCreation = $studio.CreationDate }
      if ($studio.CreationDate -ne $studioCreation) { break }
      $tree = @{}
      $tree[[int]$StudioPid] = $studio
      do {
        $count = $tree.Count
        foreach ($process in $processes) {
          $id = [int]$process.ProcessId
          $parent = [int]$process.ParentProcessId
          if (!$tree.ContainsKey($id) -and $tree.ContainsKey($parent) -and
              $process.CreationDate -ge $tree[$parent].CreationDate) {
            $tree[$id] = $process
          }
        }
      } while ($tree.Count -gt $count)
      $privateBytes = @(foreach ($process in $tree.Values) {
        @{
          pid = [int]$process.ProcessId; name = $process.Name
          privateBytes = $process.PrivatePageCount
        }
      })
      $gpu = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory |
        ForEach-Object {
          if ($_.Name -match '^pid_(\d+)_luid_' -and $tree.ContainsKey([int]$Matches[1])) {
            @{
              instance = $_.Name; pid = [int]$Matches[1]
              committed = $_.TotalCommitted; dedicated = $_.DedicatedUsage; shared = $_.SharedUsage
            }
          }
        })
      Write-Json @{ timeMs = $start.ToUnixTimeMilliseconds(); processes = $privateBytes; gpu = $gpu }
    } catch {
      Write-Json @{ timeMs = $start.ToUnixTimeMilliseconds(); error = $_.Exception.Message }
    }
    $remainingMs = 1000 - [int]([DateTimeOffset]::UtcNow - $start).TotalMilliseconds
    if ($remainingMs -gt 0) { Start-Sleep -Milliseconds $remainingMs }
  }
  exit
}

if ($Mode -eq 'Tree') {
  # Samples every Studio process from before launch through final shutdown.
  # Studio is any forge3d-studio-shell.exe below RootPid created after this
  # sampler started, plus every process it starts. A process stays tracked
  # after its parent exits. Sampling ends once StopFile exists and every
  # tracked process has exited, or GraceMs after StopFile, and the last record
  # lists any process still alive.
  $began = [DateTime]::Now
  $known = @{}
  $stoppedAt = $null
  while ($true) {
    $start = [DateTimeOffset]::UtcNow
    try {
      $processes = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate,Name,PrivatePageCount,UserModeTime,KernelModeTime)
      $byId = @{}
      foreach ($process in $processes) { $byId[[int]$process.ProcessId] = $process }
      $below = @{}
      $below[[int]$RootPid] = $true
      do {
        $count = $below.Count
        foreach ($process in $processes) {
          if (!$below.ContainsKey([int]$process.ProcessId) -and $below.ContainsKey([int]$process.ParentProcessId)) {
            $below[[int]$process.ProcessId] = $true
          }
        }
      } while ($below.Count -gt $count)
      foreach ($process in $processes) {
        $id = [int]$process.ProcessId
        if ($below.ContainsKey($id) -and $process.Name -eq 'forge3d-studio-shell.exe' -and $process.CreationDate -ge $began) {
          $known[$id] = $process.CreationDate
        }
      }
      do {
        $count = $known.Count
        foreach ($process in $processes) {
          $id = [int]$process.ProcessId
          $parent = [int]$process.ParentProcessId
          if (!$known.ContainsKey($id) -and $known.ContainsKey($parent) -and $byId.ContainsKey($parent) -and
              $byId[$parent].CreationDate -eq $known[$parent] -and $process.CreationDate -ge $known[$parent]) {
            $known[$id] = $process.CreationDate
          }
        }
      } while ($known.Count -gt $count)
      $alive = @(foreach ($id in @($known.Keys)) {
        $process = $byId[[int]$id]
        if ($process -and $process.CreationDate -eq $known[$id]) { $process }
      })
      $ids = @{}
      foreach ($process in $alive) { $ids[[int]$process.ProcessId] = $true }
      $gpu = @(if ($alive.Count) {
        Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory | ForEach-Object {
          if ($_.Name -match '^pid_(\d+)_luid_' -and $ids.ContainsKey([int]$Matches[1])) {
            @{
              instance = $_.Name; pid = [int]$Matches[1]
              committed = $_.TotalCommitted; dedicated = $_.DedicatedUsage; shared = $_.SharedUsage
            }
          }
        }
      })
      $engines = @()
      $engineError = $null
      if ($alive.Count) {
        try {
          $engines = @(Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUEngine -Property Name,UtilizationPercentage |
            ForEach-Object {
              if ($_.Name -match '^pid_(\d+)_(luid_.+)' -and $ids.ContainsKey([int]$Matches[1])) {
                @{ pid = [int]$Matches[1]; engine = $Matches[2]; percent = $_.UtilizationPercentage }
              }
            })
        } catch { $engineError = $_.Exception.Message }
      }
      if ($null -eq $stoppedAt -and $StopFile -and (Test-Path -LiteralPath $StopFile)) { $stoppedAt = [DateTime]::Now }
      $phase = if ($null -ne $stoppedAt) { 'teardown' } elseif ($known.Count -eq 0) { 'prelaunch' } else { 'running' }
      $record = @{
        timeMs = $start.ToUnixTimeMilliseconds(); phase = $phase; tracked = $known.Count
        processes = @(foreach ($process in $alive) {
          @{
            pid = [int]$process.ProcessId; parent = [int]$process.ParentProcessId; name = $process.Name
            privateBytes = $process.PrivatePageCount; started = $process.CreationDate.ToUniversalTime().ToString("o")
            cpuMs = if ($null -ne $process.UserModeTime -and $null -ne $process.KernelModeTime) {
              ($process.UserModeTime + $process.KernelModeTime) / 10000.0
            } else { $null }
          }
        })
        logicalProcessors = [Environment]::ProcessorCount
        engines = $engines; engineError = $engineError
        gpu = $gpu
      }
      $done = $null -ne $stoppedAt -and ($alive.Count -eq 0 -or ([DateTime]::Now - $stoppedAt).TotalMilliseconds -ge $GraceMs)
      if ($done) { $record.final = $true; $record.residual = @($alive | ForEach-Object { @{ pid = [int]$_.ProcessId; name = $_.Name } }) }
      Write-Json $record
      if ($done) { break }
    } catch {
      Write-Json @{ timeMs = $start.ToUnixTimeMilliseconds(); error = $_.Exception.Message }
    }
    $remainingMs = 1000 - [int]([DateTimeOffset]::UtcNow - $start).TotalMilliseconds
    if ($remainingMs -gt 0) { Start-Sleep -Milliseconds $remainingMs }
  }
  exit
}
