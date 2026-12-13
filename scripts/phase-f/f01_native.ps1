# Record native placement only on the interactive disposable Windows desktop.
[CmdletBinding()]
param([int]$StudioPid,[string]$Exe,[string]$Directory)
$ErrorActionPreference = 'Stop'
$vm = Get-CimInstance Win32_ComputerSystem
if ($vm.Model -ne 'Phase E Windows x64' -and !($vm.Manufacturer -eq 'BOCHS_' -and $vm.Model -eq 'BXPC____')) {
    throw 'Only the disposable Windows qualification guest is supported.'
}
if (@(Get-CimInstance Win32_LogicalDisk -Filter "VolumeName='PHASEE_LANE' AND DriveType=5").Count -ne 1 -or
    (Resolve-Path -LiteralPath $Directory).Path -notmatch '^C:\\PhaseE\\runs\\f02-installed-accessibility\\fixtures\\(Standard|Offline)$') {
    throw 'Capture is limited to the Phase F guest.'
}
$Exe = (Resolve-Path -LiteralPath $Exe).Path
$studio = Get-Process -Id $StudioPid
if ($studio.Path -ne $Exe -or $studio.MainWindowHandle -eq [IntPtr]::Zero) {throw 'Expected the test app to own a window.'}
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class F01Shell {
  [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] public static extern IntPtr FindWindow(string cls,string name);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr window,out Rect bounds);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeout(IntPtr w,uint m,IntPtr wp,IntPtr lp,uint flags,uint timeout,out IntPtr output);
  [DllImport("user32.dll",EntryPoint="GetClassLongPtrW")] public static extern IntPtr GetClassLongPtr(IntPtr w,int index);
  [DllImport("user32.dll")] public static extern IntPtr CopyIcon(IntPtr icon);
  [DllImport("user32.dll")] public static extern bool DestroyIcon(IntPtr icon);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct FileInfo {
    public IntPtr Icon;
    public int Index;
    public uint Attributes;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=260)] public string Name;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=80)] public string Type;
  }
  [DllImport("shell32.dll",CharSet=CharSet.Unicode)]
  static extern IntPtr SHGetFileInfo(string path,uint attr,out FileInfo info,uint cb,uint flags);
  public static IntPtr ExplorerIcon(string path, int size) {
    FileInfo info;
    uint flags=0x100u | (size==16 ? 1u : 0u);
    if(SHGetFileInfo(path,0,out info,(uint)Marshal.SizeOf(typeof(FileInfo)),flags)==IntPtr.Zero)
      return IntPtr.Zero;
    return info.Icon;
  }
  public static IntPtr Icon(IntPtr window,int size) {
    IntPtr result;
    SendMessageTimeout(window,0x7f,(IntPtr)(size==16 ? 0 : 1),(IntPtr)0,2,5000,out result);
    if(result==IntPtr.Zero) result=GetClassLongPtr(window,size==16 ? -34 : -14);
    return result==IntPtr.Zero ? IntPtr.Zero : CopyIcon(result);
  }
}
'@
[void][F01Shell]::SetProcessDPIAware()
# NVDA has just observed the recovery banner in this exact window. Confirm
# ownership again on each side of the capture without shifting keyboard focus.
$window = $studio.MainWindowHandle
function Get-TestForeground {
    $studio.Refresh()
    if ($studio.HasExited -or $window -ne $studio.MainWindowHandle -or
        [F01Shell]::GetForegroundWindow() -ne $window) {throw 'Test window must be active.'}
    return $studio.Id
}
$before = Get-TestForeground
$taskbar = [F01Shell]::FindWindow('Shell_TrayWnd',$null)
if ($taskbar -eq [IntPtr]::Zero) {throw 'Explorer taskbar not loaded.'}
$desktop = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$record = [ordered]@{
    studioPid = $StudioPid
    foregroundBefore = $before
    shellSha256 = (Get-FileHash -LiteralPath $Exe).Hash
    dpi = [F01Shell]::GetDpiForWindow($window)
    resolution = @($desktop.Width,$desktop.Height)
    icons = @()
    windowIcons = @()
    unavailableWindowRequests = @()
    images = @()
}
function Save-IconEvidence([IntPtr]$Handle,[string]$Name,[int]$Size,[string]$Source) {
    if ($Handle -eq [IntPtr]::Zero) {throw "Missing $Size px $Source icon."}
    try {
        $icon=[System.Drawing.Icon]::FromHandle($Handle)
        $bitmap=$icon.ToBitmap()
        try {
            $bitmap.Save("$Directory\$Name",[System.Drawing.Imaging.ImageFormat]::Png)
            return @{name=$Name; width=$bitmap.Width; height=$bitmap.Height; requested=$Size; source=$Source;
                sha256=(Get-FileHash -LiteralPath "$Directory\$Name").Hash}
        } finally { $bitmap.Dispose(); $icon.Dispose() }
    } finally { [void][F01Shell]::DestroyIcon($Handle) }
}
# The window's small handle can carry a 32 px bitmap. Inspect Explorer's native
# large and small images separately and record exactly what the live window returns.
foreach ($size in 16,32) {
    $shellIcon = [F01Shell]::ExplorerIcon($Exe,$size)
    $evidence = Save-IconEvidence $shellIcon "native-$size.png" $size 'SHGetFileInfoW'
    if ($evidence.width -ne $size -or $evidence.height -ne $size) {throw "Wrong Explorer icon size for $size."}
    $record.icons += $evidence
    $handle = [F01Shell]::Icon($window,$size)
    if ($handle -eq [IntPtr]::Zero) { $record.unavailableWindowRequests += $size }
    else { $record.windowIcons += Save-IconEvidence $handle "window-icon-$size.png" $size 'window' }
}
if (!$record.windowIcons.Count) {throw 'The running Studio window has no native icon.'}
foreach ($name in 'taskbar','window') {
    $target = if ($name -eq 'taskbar') {$taskbar} else {$window}
    $r=New-Object F01Shell+Rect
    if (![F01Shell]::GetWindowRect($target,[ref]$r)) {throw 'No visible window bounds.'}
    $left=[Math]::Max($r.Left,$desktop.Left)
    $top=[Math]::Max($r.Top,$desktop.Top)
    $width=[Math]::Min($r.Right,$desktop.Right)-$left
    $height=[Math]::Min($r.Bottom,$desktop.Bottom)-$top
    if ($width -le 0 -or $height -le 0) {throw 'Empty capture.'}
    $bmp=New-Object Drawing.Bitmap($width,$height)
    $graphics=[Drawing.Graphics]::FromImage($bmp)
    try {
        $graphics.CopyFromScreen($left,$top,0,0,$bmp.Size)
        $bmp.Save("$Directory\$name.png",[Drawing.Imaging.ImageFormat]::Png)
        $record.images += @{name="$name.png";width=$width;height=$height;sha256=(Get-FileHash "$Directory\$name.png").Hash}
    } finally { $graphics.Dispose(); $bmp.Dispose() }
}
$record['foregroundAfter'] = Get-TestForeground
[IO.File]::WriteAllText("$Directory\native.json",($record | ConvertTo-Json -Depth 6))
