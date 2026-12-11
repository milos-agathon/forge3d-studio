[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)] [ValidateSet('Inventory', 'Sample')] [string]$Mode,
  [int]$StudioPid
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

