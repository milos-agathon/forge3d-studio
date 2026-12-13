<#
.SYNOPSIS
Runs one Phase E clean Windows installer lane inside a disposable Windows x64 VM.
.DESCRIPTION
Restore the named original snapshot before running each lane. Keep the
hypervisor console attached for the isolated lanes. Retain the receipt,
launcher logs, packet ETL, and fixture files from each run.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [ValidateSet('online-standard', 'blocked-standard', 'offline-standard', 'isolated-offline', 'missing-curl', 'lifecycle')] [string]$Scenario,
  [Parameter(Mandatory)] [string]$SnapshotId,
  [Parameter(Mandatory)] [string]$PackageDir,
  [Parameter(Mandatory)] [string]$OutDir,
  [string]$PreviousInstaller,
  [string]$PreviousSha256,
  [string]$PriorInstallPath,
  [string]$BootstrapAddress,
  [string]$IsolatedNextHop,
  [string]$FaultVolume,
  [string]$EnginePython,
  [string]$WheelRoot,
  [string]$MissingCurlReceipt,
  [switch]$ConnectForBootstrap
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
if ([string]::IsNullOrWhiteSpace($SnapshotId)) { throw 'Identify the restored guest snapshot.' }
if ($ConnectForBootstrap -and $Scenario -ne 'online-standard') { throw 'Connect at setup is only for online Standard.' }
$OutDir = [IO.Path]::GetFullPath($OutDir)
# An expired evaluation guest shuts itself down after an hour of uptime. The
# lifecycle lane checkpoints each completed step and resumes after a restart.
$statePath = Join-Path $OutDir 'lifecycle-state.json'
$resume = $Scenario -eq 'lifecycle' -and (Test-Path -LiteralPath $statePath -PathType Leaf)
$continuing = $false
if (!$resume) { New-Item -ItemType Directory -Path $OutDir | Out-Null }
$PackageDir = (Resolve-Path -LiteralPath $PackageDir).Path
$manifest = Get-Content -Raw -LiteralPath (Join-Path $PackageDir 'provenance.json') | ConvertFrom-Json
$standard = Join-Path $PackageDir 'Forge3D-Studio-0.1.0-Windows-x64-Standard.exe'
$offline = Join-Path $PackageDir 'Forge3D-Studio-0.1.0-Windows-x64-Offline.exe'
$install = if ($PriorInstallPath) { (Resolve-Path -LiteralPath $PriorInstallPath).Path } else { Join-Path $OutDir 'installed' }
$profile = Join-Path $OutDir 'profile'
$fixtures = Join-Path $OutDir 'fixtures'
$shell = Join-Path $install 'forge3d-studio-shell.exe'
$state = $null
if ($resume) {
  $state = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json
  $completed = [ordered]@{}
  foreach ($item in $state.completed.PSObject.Properties) { $completed[$item.Name] = $item.Value }
  $boots = @($state.boots)
} else {
  $completed = [ordered]@{}
  $boots = @()
}
$segment = $boots.Count + 1
$networkFile = Join-Path $OutDir $(if ($segment -eq 1) { 'network.etl' } else { "network-boot$segment.etl" })
$isolated = @('blocked-standard', 'offline-standard', 'isolated-offline') -contains $Scenario
$networkRule = 'Forge3D-E04-' + [guid]::NewGuid().ToString()
$desktopScript = Join-Path $PSScriptRoot 'e04_desktop.mjs'
# The guest startup watchdog is separate from the reference-host timing measurements.
if (!$env:FORGE3D_STUDIO_QA_STARTUP_TIMEOUT_MS) { $env:FORGE3D_STUDIO_QA_STARTUP_TIMEOUT_MS = '360000' }
function Hash([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Get-WebView2 {
  $client = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
  foreach ($prefix in @('HKLM:\SOFTWARE\WOW6432Node', 'HKLM:\SOFTWARE', 'HKCU:\SOFTWARE')) {
    $entry = Get-ItemProperty -LiteralPath "$prefix\Microsoft\EdgeUpdate\Clients\$client" -Name pv -ErrorAction SilentlyContinue
    if ($entry -and $entry.pv -and $entry.pv -ne '0.0.0.0') { return [string]$entry.pv }
  }
  return $null
}
function Inventory([string]$Directory) {
  if (!(Test-Path -LiteralPath $Directory)) { return @{} }
  $files = [ordered]@{}
  Get-ChildItem -LiteralPath $Directory -Recurse -File | Sort-Object FullName | ForEach-Object {
    $files[$_.FullName.Substring($Directory.Length + 1)] = Hash $_.FullName
  }
  return $files
}
function Observe-BlockedSetup([Diagnostics.Process]$Process) {
  # NSIS raises a native dialog. Read its child control text through
  # bounded Win32 calls so a busy accessibility provider cannot stall setup.
  Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;

public static class PhaseEInstallerDialog {
    private delegate bool Visit(IntPtr window, IntPtr state);
    [DllImport("user32.dll")] private static extern bool EnumWindows(Visit callback, IntPtr state);
    [DllImport("user32.dll")] private static extern bool EnumChildWindows(IntPtr window, Visit callback, IntPtr state);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr window);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr window, out uint process);
    [DllImport("user32.dll")] private static extern IntPtr GetDlgItem(IntPtr window, int control);
    [DllImport("user32.dll")] private static extern int GetDlgCtrlID(IntPtr window);
    [DllImport("user32.dll")] private static extern bool PostMessage(IntPtr window, uint message, IntPtr command, IntPtr control);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr window, StringBuilder text, int capacity);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern IntPtr SendMessageTimeout(IntPtr window, uint message, IntPtr capacity, StringBuilder text,
                                                    uint flags, uint milliseconds, out IntPtr result);

    public sealed class Observation {
        public IntPtr Window;
        public IntPtr Button;
        public int ProcessId;
        public string Message;
        public readonly List<string> ControlText = new List<string>();
    }

    public static Observation[] Observe() {
        const uint WM_GETTEXT = 0x000D, SMTO_ABORTIFHUNG = 2;
        var matches = new List<Observation>();
        EnumWindows((window, state) => {
            if (!IsWindowVisible(window)) return true;
            var title = new StringBuilder(128);
            GetWindowText(window, title, title.Capacity);
            if (title.ToString() != "Forge3D Studio Setup") return true;
            uint owner;
            GetWindowThreadProcessId(window, out owner);
            var dialog = new Observation { Window = window, ProcessId = (int)owner };
            EnumChildWindows(window, (control, childState) => {
                var text = new StringBuilder(2048);
                IntPtr ignored;
                var answered = SendMessageTimeout(control, WM_GETTEXT, (IntPtr)text.Capacity, text, SMTO_ABORTIFHUNG, 200, out ignored);
                if (answered == IntPtr.Zero) return true;
                string value = text.ToString();
                if (!String.IsNullOrWhiteSpace(value)) dialog.ControlText.Add(value);
                if (String.Equals(value.Trim().Replace("&", ""), "OK", StringComparison.OrdinalIgnoreCase))
                    dialog.Button = control;
                if (Regex.IsMatch(value, "Failed to install WebView2!", RegexOptions.IgnoreCase))
                    dialog.Message = value;
                return true;
            }, IntPtr.Zero);
            if (dialog.Button == IntPtr.Zero) dialog.Button = GetDlgItem(window, 1);
            matches.Add(dialog);
            return true;
        }, IntPtr.Zero);
        return matches.ToArray();
    }

    public static bool Dismiss(Observation dialog) {
        const uint WM_COMMAND = 0x0111;
        uint owner;
        GetWindowThreadProcessId(dialog.Window, out owner);
        if (owner != dialog.ProcessId || !IsWindowVisible(dialog.Window) || dialog.Button == IntPtr.Zero) return false;
        int control = GetDlgCtrlID(dialog.Button);
        return control > 0 && PostMessage(dialog.Window, WM_COMMAND, (IntPtr)control, dialog.Button);
    }
}
'@
  $observations = Join-Path $OutDir 'blocked-dialog-observations.log'
  $previousObservation = $null
  $deadline = (Get-Date).AddMinutes(8)
  while ((Get-Date) -lt $deadline -and !$Process.HasExited) {
    foreach ($dialog in [PhaseEInstallerDialog]::Observe()) {
      $observed = @{ installerPid=$Process.Id; dialogPid=$dialog.ProcessId; texts=@($dialog.ControlText); hasButton=($dialog.Button -ne [IntPtr]::Zero) }
      $line = $observed | ConvertTo-Json -Compress
      if ($line -ne $previousObservation) {
        $line | Add-Content -LiteralPath $observations -Encoding UTF8
        $previousObservation = $line
      }
      if (!$dialog.Message -or $dialog.Button -eq [IntPtr]::Zero) { continue }
      if ($dialog.ProcessId -ne $Process.Id) {
        # A relaunch or an installer child may own the MessageBox.
        $root = Get-CimInstance Win32_Process -Filter "ProcessId=$($Process.Id)"
        $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($dialog.ProcessId)"
        if (!$root -or !$owner) { continue }
        $sameExecutable = $root.ExecutablePath -and $root.ExecutablePath -eq $owner.ExecutablePath
        $child = $owner.ParentProcessId -eq $Process.Id -and $owner.CreationDate -ge $root.CreationDate
        if (!$sameExecutable -and !$child) { continue }
      }
      $dialog.Message | Set-Content -LiteralPath (Join-Path $OutDir 'blocked-installer-message.txt') -Encoding UTF8
      if (![PhaseEInstallerDialog]::Dismiss($dialog)) { throw 'The visible WebView2 error could not be acknowledged.' }
      return $dialog.Message
    }
    Start-Sleep -Milliseconds 250
  }
  throw 'The Standard installer WebView2 error was never observed in its window.'
}
function Wait-EdgeMaintenance {
  # On a newly networked VM the existing browser can start an update at logon.
  # Starting WebView2 while Edge owns the installer causes 0x80040712. Never
  # stop Microsoft's services or mask a failed installer with an implicit retry.
  $log = Join-Path $OutDir 'online-maintenance.jsonl'
  $clock = [Diagnostics.Stopwatch]::StartNew()
  $edgeLog = Join-Path $env:ProgramData 'Microsoft\EdgeUpdate\Log\MicrosoftEdgeUpdate.log'
  $quiet = 0
  $stamp = $null
  do {
    $running = @(Get-CimInstance Win32_Process -Filter "Name='MicrosoftEdgeUpdate.exe' OR Name='setup.exe' OR Name='msedge_installer.exe'" |
      Where-Object { $_.Name -ne 'MicrosoftEdgeUpdate.exe' -or
        $_.CommandLine -match '(?i)\s/(install|update|ua|handoff|uninstall|update3web|recover)(?:\s|$)' })
    $current = if (Test-Path -LiteralPath $edgeLog) { (Get-Item -LiteralPath $edgeLog).LastWriteTimeUtc.Ticks } else { 0 }
    if ($running.Count -or $current -ne $stamp) { $quiet = $clock.Elapsed.TotalSeconds }
    $stamp = $current
    $idle = $clock.Elapsed.TotalSeconds - $quiet
    $ready = $clock.Elapsed.TotalSeconds -ge 90 -and $idle -ge 30 -and !$running.Count
    [ordered]@{utc=[DateTime]::UtcNow.ToString('o'); elapsed=$clock.Elapsed.TotalSeconds; idle=$idle
      installers=@($running | ForEach-Object { $_.Name }); logStamp=$stamp; ready=$ready} |
      ConvertTo-Json -Compress | Add-Content -LiteralPath $log -Encoding UTF8
    if ($ready) { return }
    Start-Sleep -Seconds 5
  } while ($clock.Elapsed.TotalMinutes -lt 12)
  throw 'Existing Microsoft maintenance did not finish in time for a clean bootstrap.'
}
function Start-Setup([string]$Installer, [string]$Label, [switch]$ExpectFailure, [switch]$Previous) {
  $started = Get-Date
  $message = $null
  if ($ExpectFailure) {
    # Passive setup skips the welcome and maintenance pages while retaining the real error UI.
    $process = Start-Process -FilePath $Installer -ArgumentList "/P /NS /D=$install" -PassThru
    try { $message = Observe-BlockedSetup $process } catch {
      if (!$process.HasExited) { Stop-Process -Id $process.Id }
      throw
    }
  } else {
    $process = Start-Process -FilePath $Installer -ArgumentList "/S /D=$install" -WindowStyle Hidden -PassThru
  }
  if (!$process.WaitForExit(1800000)) { Stop-Process -Id $process.Id; throw "Installer timed out at $Label" }
  $record = [ordered]@{ label = $Label; installerSha256 = Hash $Installer; exitCode = $process.ExitCode; pid = $process.Id
    elapsedMs = ((Get-Date) - $started).TotalMilliseconds; webView2 = Get-WebView2
    shellSha256 = if (Test-Path -LiteralPath $shell) { Hash $shell } else { $null } }
  if ($message) { $record.blockedMessage = $message }
  $record | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $OutDir "$Label-install.json") -Encoding UTF8
  if ($ExpectFailure) { if ($process.ExitCode -eq 0) { throw 'Blocked Standard installation returned success' } }
  elseif ($process.ExitCode -ne 0 -or !$record.shellSha256 -or (!$Previous -and $record.shellSha256 -ne $manifest.shellSha256)) {
    throw "Installer or shell verification failed at $Label"
  }
  return $record
}
function Invoke-LoggedNative([string]$Program, [string]$Log, [string[]]$Arguments) {
  # Windows PowerShell wraps native stderr as non-terminating errors. Preserve the whole log and exit code.
  $ErrorActionPreference = 'Continue'
  $interactive = $env:FORGE3D_E04_GUEST_INTERACTIVE
  if ($Program -eq 'node') { $env:FORGE3D_E04_GUEST_INTERACTIVE = '1' }
  try {
    & $Program @Arguments *> $Log
    return $LASTEXITCODE
  } finally { $env:FORGE3D_E04_GUEST_INTERACTIVE = $interactive }
}
function Set-Aside([string]$Path) {
  # Keep the evidence of a step that a guest shutdown interrupted, and rerun it cleanly.
  if (Test-Path -LiteralPath $Path) {
    Rename-Item -LiteralPath $Path -NewName ((Split-Path -Leaf $Path) + '.interrupted-' + (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmss'))
  }
}
function Desktop([string]$Action, [string]$Label) {
  $directory = Join-Path $OutDir $Label
  Set-Aside $directory
  $status = Invoke-LoggedNative 'node' (Join-Path $OutDir "$Label-desktop.log") @(
    $desktopScript, '--exe', $shell, '--out', $directory, '--profile', $profile, '--fixtures', $fixtures, '--action', $Action)
  if ($status -ne 0) { throw "Desktop verification failed at $Label with exit code $status" }
  $result = Get-Content -LiteralPath (Join-Path $directory 'desktop-receipt.json') -Raw | ConvertFrom-Json
  if (!$result.passed) { throw "Desktop receipt failed at $Label" }
  return $result
}

$receipts = [ordered]@{ requirement = 'E04'; scenario = $Scenario; snapshotId = $SnapshotId; guest = $machine.Model
  os = "$($os.Caption) $($os.Version)"; arch = 'AMD64'; webView2Before = Get-WebView2
  sourceFingerprint = $manifest.sourceFingerprint; shellSha256 = $manifest.shellSha256
  standardSha256 = Hash $standard; offlineSha256 = Hash $offline; steps = @(); passed = $false }
foreach ($variant in @('Standard', 'Offline')) {
  $expected = $manifest.installers | Where-Object variant -eq $variant
  if (!$expected -or $receipts[($variant.ToLowerInvariant() + 'Sha256')] -ne $expected.sha256) { throw "Package digest mismatch for $variant" }
}
if ($resume) {
  # The receipt describes the guest as it was restored, before the first step.
  foreach ($name in @('webView2Before', 'webView2AtPreparation')) { $receipts[$name] = $state.receipt.$name }
}
$trace = $false
$canaryRoute = $null
$start = Get-Date
try {
  $untouched = Inventory $install
  if (@('online-standard', 'blocked-standard', 'isolated-offline') -contains $Scenario) {
    if ($receipts.webView2Before) { throw 'This lane requires WebView2 absent at snapshot restore.' }
  } elseif (!$receipts.webView2Before) { throw 'This lane requires WebView2 present at snapshot restore.' }
  if ($Scenario -eq 'blocked-standard') {
    if (!$PriorInstallPath -or !$untouched.Contains('forge3d-studio-shell.exe')) {
      throw 'Supply the previous installation for the blocked lane.'
    }
    if ($BootstrapAddress) {
      # Use the address recorded when preparing an already-isolated snapshot.
      $address = $null
      if (![Net.IPAddress]::TryParse($BootstrapAddress, [ref]$address) -or
          $address.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) {
        throw 'Supply the recorded IPv4 address of the Microsoft bootstrap host.'
      }
      $hosts = Join-Path $env:SystemRoot 'System32/drivers/etc/hosts'
      $mapping = '(?im)^\s*' + [regex]::Escape($address.IPAddressToString) + '\s+go\.microsoft\.com(?:\s|$)'
      if ((Get-Content -Raw -LiteralPath $hosts) -notmatch $mapping) {
        throw 'The isolated guest does not have the recorded bootstrap host mapping.'
      }
      $receipts.bootstrapAddresses = @($address.IPAddressToString)
    } else {
      $bootstrap = @(Resolve-DnsName 'go.microsoft.com' -Type A | Where-Object Type -eq A)
      if (!$bootstrap.Count) { throw 'The guest could not resolve the Microsoft bootstrap host before the block.' }
      $receipts.bootstrapAddresses = @($bootstrap | Select-Object -ExpandProperty IPAddress)
    }
  } elseif ($untouched.Count -and !$resume) { throw 'Begin this lane with a fresh installation directory.' }
  if ($isolated) {
    $adapters = @(Get-NetAdapter | Where-Object Status -eq 'Up')
    if (!$adapters.Count) { throw 'An active guest network adapter is required to exercise the block.' }
    New-NetFirewallRule -DisplayName $networkRule -Direction Outbound -Action Block -InterfaceAlias $adapters.Name `
      -RemoteAddress @('0.0.0.0-126.255.255.255', '128.0.0.0-255.255.255.255', '::2-ffff:ffff:ffff:ffff:ffff:ffff:ffff:ffff') | Out-Null
    if ($IsolatedNextHop -and !(Get-NetRoute -AddressFamily IPv4 -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue)) {
      # Some isolated DHCP servers omit a default gateway. Supply a guest
      # route so the firewall observes the denied connection before it leaves the VM.
      $gateway = $null
      if ($adapters.Count -ne 1 -or ![Net.IPAddress]::TryParse($IsolatedNextHop, [ref]$gateway) -or
          $gateway.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork) {
        throw 'Supply the recorded IPv4 next hop on one active isolated guest adapter.'
      }
      $canaryRoute = New-NetRoute -DestinationPrefix '0.0.0.0/0' -InterfaceIndex $adapters[0].ifIndex `
        -NextHop $gateway.IPAddressToString -PolicyStore ActiveStore
      $receipts.isolatedRoute = $canaryRoute | Select-Object InterfaceIndex, DestinationPrefix, NextHop
    }
  }
  if ($Scenario -eq 'online-standard') {
    if ($ConnectForBootstrap) {
      # On some fresh Windows images maintenance installs WebView2 on the first networked boot.
      # Start with the VM cable unplugged. A separate controller connects it inside the trace.
      if (@(Get-NetAdapter | Where-Object Status -eq 'Up').Count) { throw 'Start with the virtual cable disconnected.' }
      if (Get-WebView2) { throw 'WebView2 already present before connecting the network.' }
    } else { Wait-EdgeMaintenance }
  }
  & auditpol /set '/subcategory:Filtering Platform Connection' /success:enable /failure:enable *> (Join-Path $OutDir 'network-audit.log')
  if ($LASTEXITCODE) { throw 'Could not enable guest connection auditing.' }
  $captureExit = Invoke-LoggedNative 'pktmon' (Join-Path $OutDir 'network-start.log') @(
    'start', '--capture', '--comp', 'nics', '--pkt-size', '128', '--file-name', $networkFile,
    '--file-size', '64', '--log-mode', 'multi-file')
  if ($captureExit) { throw 'Could not start guest Packet Monitor trace.' }
  $trace = $true
  # Connection auditing spans every boot of a resumed lane.
  $start = if ($resume) { [DateTime]::Parse([string]$state.startUtc, $null, [Globalization.DateTimeStyles]::RoundtripKind) } else { Get-Date }
  if ($ConnectForBootstrap) {
    $connection = [ordered]@{ readyUtc = [DateTime]::UtcNow.ToString('o'); webView2 = Get-WebView2 }
    if ($connection.webView2) { throw 'WebView2 was installed before network activation.' }
    $connection | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $OutDir 'online-connect.json') -Encoding UTF8
    $connectionWait = [Diagnostics.Stopwatch]::StartNew()
    do {
      Start-Sleep -Seconds 1
      $connected = @(Get-NetAdapter | Where-Object Status -eq 'Up')
      if ($connected.Count) {
        $resolved = @(Resolve-DnsName 'go.microsoft.com' -Type A -DnsOnly -QuickTimeout -ErrorAction SilentlyContinue |
          Where-Object Type -eq A | Select-Object -ExpandProperty IPAddress)
        if ($resolved.Count) { break }
      }
      if ($connectionWait.Elapsed.TotalMinutes -ge 5) { throw 'The clean guest never connected for bootstrap.' }
    } while ($true)
    $connection.connectedUtc = [DateTime]::UtcNow.ToString('o')
    $connection.addresses = $resolved
    $receipts.onlineConnection = $connection
  }
  if ($isolated) {
    # Keep both the actual bootstrap endpoint check and the independent
    # documentation-address canary inside the audited capture.
    $httpsAddress = if ($Scenario -eq 'blocked-standard') { $receipts.bootstrapAddresses[0] } else { '203.0.113.1' }
    foreach ($target in @(@{address=$httpsAddress; port=443}, @{address='203.0.113.1'; port=45891})) {
      $probe = [Net.Sockets.TcpClient]::new()
      try {
        try { [void]$probe.ConnectAsync($target.address, $target.port).Wait(2000) } catch {}
        if ($probe.Connected) { throw "The isolated guest reached $($target.address) on port $($target.port)." }
      } finally { $probe.Dispose() }
    }
  }
  if ($resume) {
    if (!(Get-WebView2)) { throw 'WebView2 disappeared before the resumed lifecycle steps.' }
  } else {
    $receipts.webView2AtPreparation = $receipts.webView2Before
    $receipts.webView2Before = Get-WebView2
  }
  if ($Scenario -in @('online-standard', 'blocked-standard', 'isolated-offline')) {
    if ($receipts.webView2Before) { throw 'WebView2 appeared during scenario preparation.' }
  } elseif (!$receipts.webView2Before) { throw 'WebView2 disappeared during scenario preparation.' }
  switch ($Scenario) {
    'online-standard' {
      $receipts.steps += Start-Setup $standard 'online-standard'
      if (!(Get-WebView2)) { throw 'Standard did not install WebView2.' }
      $receipts.desktop = Desktop 'empty' 'online-standard'
    }
    'blocked-standard' {
      $receipts.priorFiles = $untouched
      try {
        $blocked = Start-Setup $standard 'blocked-standard' -ExpectFailure
        $receipts.steps += $blocked
        $receipts.blockedMessage = $blocked.blockedMessage
      } finally {
        $receipts.webView2After = Get-WebView2
        $receipts.priorFilesAfter = Inventory $install
        $receipts.priorInstallPreserved = ($receipts.priorFilesAfter | ConvertTo-Json -Compress) -eq ($untouched | ConvertTo-Json -Compress)
      }
      if ($receipts.webView2After -or !$receipts.priorInstallPreserved) {
        throw 'Blocked install modified WebView2 or a prior application file.'
      }
    }
    'offline-standard' {
      $receipts.steps += Start-Setup $standard 'offline-standard'
      $receipts.desktop = Desktop 'empty' 'offline-standard'
    }
    'isolated-offline' {
      $receipts.steps += Start-Setup $offline 'isolated-offline'
      if (!(Get-WebView2)) { throw 'Offline did not install the packaged WebView2 runtime.' }
      if (!$EnginePython -or !$WheelRoot) {
        throw 'Supply the local qualification Python and wheel media for the terrain starters.'
      }
      . (Join-Path $PSScriptRoot 'e04_local_engine.ps1')
      $engine = Initialize-E04LocalEngine $EnginePython $WheelRoot (Join-Path $OutDir 'offline-engine')
      $envValues = @{ FORGE3D_STUDIO_PYTHON=$engine.python; FORGE3D_VERIFY_WHEEL=$engine.wheel
        PYTHONPATH=$engine.wheelRoot; PYTHONNOUSERSITE='1'; PYTHONDONTWRITEBYTECODE='1' }
      $previousEnv = @{}
      try {
        foreach ($name in $envValues.Keys) {
          $previousEnv[$name] = [Environment]::GetEnvironmentVariable($name)
          [Environment]::SetEnvironmentVariable($name, $envValues[$name])
        }
        $receipts.localEngine = $engine
        $receipts.desktop = Desktop 'all-starters' 'isolated-offline'
      } finally {
        foreach ($name in $previousEnv.Keys) { [Environment]::SetEnvironmentVariable($name, $previousEnv[$name]) }
      }
    }
    'missing-curl' {
      if (Test-Path -LiteralPath (Join-Path $env:SystemRoot 'System32/curl.exe')) { throw 'Restore the guest image without system curl.' }
      $receipts.steps += Start-Setup $standard 'missing-curl'
      $faultExit = Invoke-LoggedNative 'node' (Join-Path $OutDir 'faults.log') @(
        (Join-Path $PSScriptRoot 'e04_faults.mjs'), '--exe', $shell, '--missing-curl-only', '--out', (Join-Path $OutDir 'faults'))
      if ($faultExit) { throw 'Installed application did not handle absent system curl.' }
      $receipts.faults = Get-Content -Raw -LiteralPath (Join-Path $OutDir 'faults/fault-receipt.json') | ConvertFrom-Json
    }
    'lifecycle' {
      if (!$PreviousInstaller -or !$PreviousSha256 -or !$FaultVolume -or !$EnginePython -or !$WheelRoot -or !$MissingCurlReceipt) {
        throw 'Supply the previous installer, disposable fault volume, qualification Python and wheels, and missing-curl receipt.'
      }
      $previous = (Resolve-Path -LiteralPath $PreviousInstaller).Path
      if ((Hash $previous) -ne $PreviousSha256.ToLowerInvariant()) { throw 'The previous installer digest differs from its qualification receipt.' }
      $receipts.previousSha256 = $PreviousSha256.ToLowerInvariant()
      $bootInfo = Get-CimInstance Win32_OperatingSystem
      $licensing = Get-Service -Name WLMS -ErrorAction SilentlyContinue
      # The licensing monitor of an expired evaluation shuts the guest down one hour after boot.
      $shutdownExpected = [bool]($licensing -and $licensing.Status -eq 'Running')
      $stopBy = $bootInfo.LastBootUpTime.AddMinutes(55)
      $boot = [ordered]@{ segment = $segment; bootUtc = $bootInfo.LastBootUpTime.ToUniversalTime().ToString('o')
        licensingShutdownExpected = $shutdownExpected; trace = (Split-Path -Leaf $networkFile); steps = @() }
      if (!$resume) {
        $state = [pscustomobject]@{ startUtc = $start.ToUniversalTime().ToString('o')
          receipt = [ordered]@{ webView2Before = $receipts.webView2Before; webView2AtPreparation = $receipts.webView2AtPreparation } }
      }
      function Get-RemainingFiles {
        if (!(Test-Path -LiteralPath $install)) { return }
        foreach ($file in Get-ChildItem -LiteralPath $install -Recurse -File) {
          [ordered]@{ path = $file.FullName.Substring($install.Length).TrimStart('\'); bytes = $file.Length }
        }
      }
      function Save-LifecycleState {
        [ordered]@{ startUtc = $state.startUtc; receipt = $state.receipt; completed = $completed; boots = @($boots + $boot) } |
          ConvertTo-Json -Depth 30 | Set-Content -LiteralPath "$statePath.tmp" -Encoding UTF8
        Move-Item -LiteralPath "$statePath.tmp" -Destination $statePath -Force
      }
      $plan = @(
        @{ name = 'setup:first-install'; minutes = 4; run = { Start-Setup $previous 'first-install' -Previous } },
        @{ name = 'seed'; minutes = 8; run = { Desktop 'seed' 'seed' } },
        @{ name = 'reopen:first-install'; minutes = 8; run = { Desktop 'reopen' 'first-install' } }
      )
      foreach ($transition in @(@('upgrade', $standard, 4), @('standard-to-offline', $offline, 10),
          @('repair', $offline, 10), @('offline-to-standard', $standard, 4))) {
        $plan += @{ name = 'setup:' + $transition[0]; minutes = $transition[2]; installer = $transition[1]; label = $transition[0]
          run = { Start-Setup $step.installer $step.label } }
        $plan += @{ name = 'reopen:' + $transition[0]; minutes = 8; label = $transition[0]; run = { Desktop 'reopen' $step.label } }
      }
      $plan += @(
        @{ name = 'uninstall'; minutes = 3; run = {
          $uninstaller = Join-Path $install 'uninstall.exe'
          $uninstalled = Start-Process -FilePath $uninstaller -ArgumentList "/S _?=$install" -WindowStyle Hidden -Wait -PassThru
          if ($uninstalled.ExitCode -ne 0 -or (Test-Path -LiteralPath $shell)) { throw 'Uninstall failed.' }
          foreach ($file in $completed['seed'].fixture.files.PSObject.Properties) {
            if ((Hash $file.Name) -ne $file.Value) { throw "Uninstall changed $($file.Name)" }
          }
          [ordered]@{ passed = $true; exitCode = $uninstalled.ExitCode; fixtureHashesIntact = $true
            remainingFiles = @(Get-RemainingFiles) }
        } },
        @{ name = 'setup:reinstall'; minutes = 10; run = { Start-Setup $offline 'reinstall' } },
        @{ name = 'reopen:reinstall'; minutes = 8; run = { Desktop 'reopen' 'reinstall' } },
        @{ name = 'setup:rollback'; minutes = 4; run = { Start-Setup $previous 'rollback' -Previous } },
        @{ name = 'reopen:rollback'; minutes = 8; run = { Desktop 'reopen' 'rollback' } },
        @{ name = 'setup:standard-faults'; minutes = 5; run = {
          # Each edition's uninstaller removes only the files that edition installed. After the
          # Offline reinstall and the rollback, the previous release's uninstaller leaves the
          # Offline starter data, so the folder is recorded and cleared before the download faults.
          $bundled = Join-Path $install 'assets/tif/Bryce_Canyon_1024.tif'
          $uninstalled = Start-Process -FilePath (Join-Path $install 'uninstall.exe') -ArgumentList "/S _?=$install" -WindowStyle Hidden -Wait -PassThru
          if ($uninstalled.ExitCode -ne 0 -or (Test-Path -LiteralPath $shell)) {
            throw 'Uninstall before the Standard fault installation failed or left the app.'
          }
          $remaining = @(Get-RemainingFiles)
          if (Test-Path -LiteralPath $install) { Remove-Item -LiteralPath $install -Recurse -Force }
          $record = Start-Setup $standard 'standard-faults'
          if (Test-Path -LiteralPath $bundled) { throw 'The Standard fault installation contains bundled starter data.' }
          $record.priorUninstallExitCode = $uninstalled.ExitCode
          $record.priorUninstallRemainingFiles = $remaining
          $record.clearedBeforeInstall = $remaining.Count -gt 0
          $record.bundledStarterAbsent = $true
          $record
        } },
        @{ name = 'faults'; minutes = 30; run = {
          Set-Aside (Join-Path $OutDir 'faults')
          $faultExit = Invoke-LoggedNative 'node' (Join-Path $OutDir 'faults.log') @(
            (Join-Path $PSScriptRoot 'e04_faults.mjs'), '--exe', $shell, '--volume', $FaultVolume,
            '--missing-curl-receipt', $MissingCurlReceipt, '--out', (Join-Path $OutDir 'faults'))
          $faultReceipt = Join-Path $OutDir 'faults/fault-receipt.json'
          [ordered]@{ exitCode = $faultExit
            receipt = if (Test-Path -LiteralPath $faultReceipt) { Get-Content -Raw -LiteralPath $faultReceipt | ConvertFrom-Json } else { $null } }
        } },
        @{ name = 'engines'; minutes = 30; run = {
          $engineReceipt = Join-Path $OutDir 'engine-checks-installed.json'
          if (!(Test-Path -LiteralPath $EnginePython -PathType Leaf)) {
            return [ordered]@{ exitCode = 1; receipt = $null; error = 'The installed-engine test interpreter was unavailable in the guest.' }
          }
          Set-Aside $engineReceipt
          $engineExit = Invoke-LoggedNative $EnginePython (Join-Path $OutDir 'engine-checks.log') @(
            (Join-Path $PSScriptRoot 'e04_install_lifecycle.py'), '--check-engine-exe', $shell,
            '--out', $OutDir, '--engine-python', $EnginePython, '--wheel-root', $WheelRoot)
          [ordered]@{ exitCode = $engineExit; error = $null
            receipt = if (Test-Path -LiteralPath $engineReceipt) { Get-Content -Raw -LiteralPath $engineReceipt | ConvertFrom-Json } else { $null } }
        } }
      )
      foreach ($step in $plan) {
        if ($completed.Contains($step.name)) { continue }
        if ($shutdownExpected -and (Get-Date).AddMinutes($step.minutes) -gt $stopBy) {
          # Stop between steps. The host restarts this guest and the lane resumes here.
          $continuing = $true
          Save-LifecycleState
          break
        }
        $boot.steps += $step.name
        Save-LifecycleState
        $completed[$step.name] = & $step.run
        Save-LifecycleState
      }
      if ($continuing) { break }
      $receipts.steps = @(foreach ($name in @('first-install', 'upgrade', 'standard-to-offline', 'repair',
          'offline-to-standard', 'reinstall', 'rollback', 'standard-faults')) { $completed["setup:$name"] })
      $receipts.seed = $completed['seed']
      $receipts.transitions = [ordered]@{}
      foreach ($name in @('first-install', 'upgrade', 'standard-to-offline', 'repair', 'offline-to-standard', 'reinstall', 'rollback')) {
        $receipts.transitions[$name] = $completed["reopen:$name"]
      }
      $receipts.uninstall = $completed['uninstall']
      $receipts.boots = @($boots + $boot)
      if ($completed['faults'].receipt) { $receipts.faults = $completed['faults'].receipt }
      if ($completed['engines'].receipt) { $receipts.installedEngineChecks = $completed['engines'].receipt }
      if ($completed['engines'].error) { $receipts.engineError = $completed['engines'].error }
      if ($completed['faults'].exitCode) { throw 'Installed starter fault matrix failed.' }
      if ($completed['engines'].exitCode) { throw 'Installed engine readiness matrix failed.' }
    }
  }
  if (!$continuing) { $receipts.passed = $true }
} catch {
  $receipts.error = $_.Exception.Message
  throw
} finally {
  try {
    if ($trace) {
      $captureExit = Invoke-LoggedNative 'pktmon' (Join-Path $OutDir 'network-stop.log') @('stop')
      $segments = [ordered]@{}
      Get-ChildItem -LiteralPath $OutDir -Filter '*.etl' -File | Where-Object Length -gt 0 | Sort-Object Name | ForEach-Object {
        $segments[$_.Name] = Hash $_.FullName
      }
      if ($captureExit -ne 0 -or !$segments.Count) { throw 'Guest Packet Monitor trace was not retained.' }
      $primary = if ($segments.Contains('network.etl')) { 'network.etl' } else { @($segments.Keys)[0] }
      $captured = @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 5156,5157; StartTime = $start } -ErrorAction SilentlyContinue |
        ForEach-Object {
          [xml]$details = $_.ToXml()
          $fields = @{}
          foreach ($item in $details.Event.EventData.Data) { $fields[[string]$item.Name] = $item.'#text' }
          @{ id = $_.Id; utc = $_.TimeCreated.ToUniversalTime().ToString('o'); application = $fields.Application
            destination = $fields.DestAddress; port = $fields.DestPort }
        })
      $events = @($captured | Where-Object application -Match '(?i)(forge3d.studio|MicrosoftEdgeWebView2|MicrosoftEdgeUpdate|msedgewebview2|curl\.exe)')
      $canary = @($captured | Where-Object { $_.id -eq 5157 -and $_.destination -eq '203.0.113.1' -and $_.port -eq '45891' })
      $bootstrapDenials = @()
      if ($Scenario -eq 'blocked-standard') {
        $bootstrapDenials = @($captured | Where-Object {
          $_.id -eq 5157 -and $_.port -eq '443' -and $_.destination -in $receipts.bootstrapAddresses
        })
      }
      $receipts.network = @{ trace = $primary; sha256 = $segments[$primary]; packetTraces = $segments
        capture = 'pktmon'; connections = $events; blocked = $isolated
        blockedCanaryObserved = ($canary.Count -gt 0); bootstrapDenials = $bootstrapDenials
        external = @($events | Where-Object { $_.destination -notmatch '^(127\.|::1$|::ffff:127\.)' }) }
      if ($isolated -and !$canary.Count) { $receipts.passed = $false }
      if ($Scenario -in @('offline-standard', 'isolated-offline') -and $receipts.network.external.Count) { $receipts.passed = $false }
      if ($Scenario -eq 'blocked-standard' -and (!$bootstrapDenials.Count -or
          ($receipts.network.external | Where-Object id -ne 5157))) { $receipts.passed = $false }
    }
  } catch { $receipts.passed = $false; $receipts.networkError = $_.Exception.Message }
  finally {
    if ($canaryRoute) { $canaryRoute | Remove-NetRoute -Confirm:$false -ErrorAction SilentlyContinue }
    if ($isolated) { Remove-NetFirewallRule -DisplayName $networkRule -ErrorAction SilentlyContinue }
    # A paused lifecycle keeps its state file. Only the final boot writes the receipt.
    if (!$continuing) {
      $receipts | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath (Join-Path $OutDir 'vm-receipt.json') -Encoding UTF8
    }
  }
}
if ($continuing) { exit 3010 }
if (!$receipts.passed) { exit 1 }
