param([Parameter(Mandatory)] [string]$Config)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$machine = Get-CimInstance Win32_ComputerSystem
$identity = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
if ("$($machine.Manufacturer) $($machine.Model)" -notmatch 'Virtual|VMware|VirtualBox|QEMU|KVM|HVM|Parallels|^BOCHS_ BXPC____$' -or
    !$identity.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Run this account fixture as administrator inside the disposable guest.'
}

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;

public sealed class E04InteractiveAccess : IDisposable {
    const uint Dacl = 4;
    const uint ReadAndWriteDacl = 0x00060000;

    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr OpenWindowStation(string name, bool inherit, uint access);
    [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern IntPtr OpenDesktop(string name, uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] static extern bool CloseWindowStation(IntPtr station);
    [DllImport("user32.dll")] static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool GetUserObjectSecurity(IntPtr handle, ref uint info, byte[] buffer, uint size, out uint needed);
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool SetUserObjectSecurity(IntPtr handle, ref uint info, byte[] buffer);

    IntPtr station;
    IntPtr desktop;
    byte[] originalStation;
    byte[] originalDesktop;

    static byte[] ReadAcl(IntPtr handle) {
        uint info = Dacl;
        uint size;
        GetUserObjectSecurity(handle, ref info, null, 0, out size);
        if (size == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
        byte[] buffer = new byte[size];
        if (!GetUserObjectSecurity(handle, ref info, buffer, size, out size))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        return buffer;
    }

    static void WriteAcl(IntPtr handle, byte[] buffer) {
        uint info = Dacl;
        if (!SetUserObjectSecurity(handle, ref info, buffer))
            throw new Win32Exception(Marshal.GetLastWin32Error());
    }

    static void Grant(IntPtr handle, byte[] original, SecurityIdentifier sid, int access) {
        var descriptor = new RawSecurityDescriptor(original, 0);
        if (descriptor.DiscretionaryAcl == null) return;
        var acl = descriptor.DiscretionaryAcl;
        acl.InsertAce(acl.Count, new CommonAce(AceFlags.None, AceQualifier.AccessAllowed, access, sid, false, null));
        var buffer = new byte[descriptor.BinaryLength];
        descriptor.GetBinaryForm(buffer, 0);
        WriteAcl(handle, buffer);
    }

    public E04InteractiveAccess(SecurityIdentifier sid) {
        try {
            station = OpenWindowStation("WinSta0", false, ReadAndWriteDacl);
            if (station == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            desktop = OpenDesktop("Default", 0, false, ReadAndWriteDacl);
            if (desktop == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
            originalStation = ReadAcl(station);
            originalDesktop = ReadAcl(desktop);
            Grant(station, originalStation, sid, 0x00020337);
            Grant(desktop, originalDesktop, sid, 0x000201ff);
        } catch { Dispose(); throw; }
    }

    public void Dispose() {
        try {
            if (originalDesktop != null) WriteAcl(desktop, originalDesktop);
        } finally {
            if (desktop != IntPtr.Zero) CloseDesktop(desktop);
            try {
                if (originalStation != null) WriteAcl(station, originalStation);
            } finally { if (station != IntPtr.Zero) CloseWindowStation(station); }
        }
    }
}
'@

function OwnerSid($Process) {
  $owner = Invoke-CimMethod -InputObject $Process -MethodName GetOwnerSid
  if ($owner.ReturnValue -ne 0 -or !$owner.Sid) { throw 'Unable to verify the Studio process owner.' }
  return [string]$owner.Sid
}

$cfg = Get-Content -Raw -LiteralPath $Config | ConvertFrom-Json
$directory = (Resolve-Path -LiteralPath $cfg.out).Path
$shared = (Resolve-Path -LiteralPath $cfg.shared).Path
$exe = (Resolve-Path -LiteralPath $cfg.exe).Path
if ((Split-Path -Parent $directory) -ne (Split-Path -Parent $shared) -or
    (Split-Path -Leaf $shared) -ne 'concurrent-shared-profile') { throw 'Invalid concurrency fixture paths.' }
$first = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$cfg.firstPid)"
if (!$first -or $first.ExecutablePath -ne $exe) { throw 'The first Studio session is unavailable.' }
$firstSid = OwnerSid $first
$name = 'E04' + [guid]::NewGuid().ToString('N').Substring(0, 12)
$password = ConvertTo-SecureString ('Qe4!a' + [guid]::NewGuid().ToString('N')) -AsPlainText -Force
$account = New-LocalUser -Name $name -Password $password -Description 'Disposable Phase E Studio concurrency fixture'
$grant = $null
$worker = $null
$folders = @{}
$second = $null
$ready = $null
try {
  $users = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-545')
  if (!(Get-LocalGroupMember -SID $users | Where-Object SID -EQ $account.SID)) {
    Add-LocalGroupMember -SID $users -Member $account
  }
  $grant = [E04InteractiveAccess]::new($account.SID)
  foreach ($folder in @($shared, $directory)) {
    $folders[$folder] = Get-Acl -LiteralPath $folder
    $acl = Get-Acl -LiteralPath $folder
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($account.SID, 'Modify',
        'ContainerInherit,ObjectInherit', 'None', 'Allow'))
    Set-Acl -LiteralPath $folder -AclObject $acl
  }
  $credential = [PSCredential]::new("$env:COMPUTERNAME\$name", $password)
  $worker = Start-Process -FilePath $cfg.node -WorkingDirectory $directory -LoadUserProfile -Credential $credential `
    -ArgumentList ('"{0}" --second-user-config "{1}"' -f $cfg.runner, $Config) -WindowStyle Hidden -PassThru `
    -RedirectStandardOutput (Join-Path $directory 'account.log') -RedirectStandardError (Join-Path $directory 'account.err')

  $readyPath = Join-Path $directory 'studio-ready.json'
  $stopPath = Join-Path $directory 'stop'
  $deadline = (Get-Date).AddSeconds(280)
  while (!(Test-Path -LiteralPath $readyPath)) {
    if ($worker.HasExited -or (Get-Date) -ge $deadline -or (Test-Path -LiteralPath $stopPath)) {
      throw 'The second guest account did not open Studio.'
    }
    Start-Sleep -Milliseconds 250
  }
  $ready = Get-Content -Raw -LiteralPath $readyPath | ConvertFrom-Json
  $second = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$ready.pid)"
  if (!$second -or $second.ExecutablePath -ne $exe -or $second.ParentProcessId -ne $worker.Id) {
    throw 'The second process is not the installed Studio shell launched by the guest account.'
  }
  $secondSid = OwnerSid $second
  if ($secondSid -eq $firstSid -or $secondSid -ne $account.SID.Value) { throw 'Studio needs two different Windows owners.' }
  $verified = Join-Path $directory 'verified-studio.json'
  @{ firstPid = [int]$cfg.firstPid; secondPid = [int]$ready.pid; firstSid = $firstSid
     secondSid = $secondSid; port = [int]$ready.port } | ConvertTo-Json -Compress | Set-Content -LiteralPath "$verified.tmp" -Encoding UTF8
  Move-Item -LiteralPath "$verified.tmp" -Destination $verified
  if (!$worker.WaitForExit(190000)) { throw 'The second Studio session did not finish within its time limit.' }
  # An elevated process cannot always query the exit code of a process that runs under another
  # account; PowerShell then reports it as null. The worker records its own result.
  $exitPath = Join-Path $directory 'account-exit.json'
  $exit = if (Test-Path -LiteralPath $exitPath) { Get-Content -Raw -LiteralPath $exitPath | ConvertFrom-Json } else { $null }
  if (!$exit -or $exit.exitCode -ne 0 -or ($null -ne $worker.ExitCode -and $worker.ExitCode -ne 0)) {
    throw "The second Studio session did not finish cleanly (process exit $($worker.ExitCode); recorded $(if ($exit) { "exit $($exit.exitCode): $($exit.error)" } else { 'no result' }))."
  }
} finally {
  try {
    if ($worker -and !$worker.HasExited) {
      if ($second) {
        $process = Get-CimInstance Win32_Process -Filter "ProcessId=$([int]$second.ProcessId)"
        if ($process -and $process.ParentProcessId -eq $worker.Id -and (OwnerSid $process) -eq $account.SID.Value) {
          Stop-Process -Id $process.ProcessId -ErrorAction SilentlyContinue
        }
      }
      $worker.Kill()
      $worker.WaitForExit()
    }
    foreach ($folder in $folders.Keys) { Set-Acl -LiteralPath $folder -AclObject $folders[$folder] }
  } finally {
    try { if ($grant) { $grant.Dispose() } }
    finally { Remove-LocalUser -SID $account.SID }
  }
}
