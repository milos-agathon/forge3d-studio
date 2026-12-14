# Adapted from the earlier Studio Phase F qualification procedure file_dialog.ps1.
# Windows common item dialogs in the single application process launched by the probe.
[CmdletBinding()]
param(
  [Parameter(Mandatory)][int]$StudioPid,
  [Parameter(Mandatory)][string]$Shell,
  [Parameter(Mandatory)][ValidateSet("open","save","cancel","missing","denied")][string]$Operation,
  [Parameter(Mandatory)][string]$Fixtures,
  [string]$Path
)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class StudioDialogs {
  delegate bool Callback(IntPtr window, IntPtr context);
  [DllImport("user32.dll")] static extern bool EnumWindows(Callback callback, IntPtr context);
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Callback callback, IntPtr context);
  [DllImport("user32.dll")] static extern int GetDlgCtrlID(IntPtr window);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] static extern bool PostMessage(IntPtr window, uint message, IntPtr wp, IntPtr lp);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr hwnd, StringBuilder name, int capacity);
  public static string ClickPickerButton(IntPtr dialog, uint pid, int id) {
    if (id!=1 && id!=2) throw new ArgumentOutOfRangeException("id");
    var matches=new List<IntPtr>();
    EnumChildWindows(dialog, (child,ignored) => {
      uint owner;
      GetWindowThreadProcessId(child, out owner);
      if (pid==owner && IsWindowVisible(child) && IsWindowEnabled(child) &&
          Kind(child)=="Button" && GetDlgCtrlID(child)==id) matches.Add(child);
      return true;
    },IntPtr.Zero);
    if (matches.Count!=1) throw new InvalidOperationException("Expected a single enabled file dialog button "+id+" in the test window; found "+matches.Count);
    var label=new StringBuilder(160);
    GetWindowText(matches[0],label,label.Capacity);
    if (!PostMessage(matches[0],0x00F5,IntPtr.Zero,IntPtr.Zero)) throw new InvalidOperationException("Cannot press picker button");
    return label.ToString();
  }
  [DllImport("user32.dll")] static extern IntPtr GetParent(IntPtr window);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr hwnd, uint msg, IntPtr wparam, string value);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessage(IntPtr hwnd, uint msg, IntPtr wparam, StringBuilder value);
  public static void SetFileName(IntPtr dialog, uint pid, string path) {
    var edits = FileNameEdits(dialog,pid,new List<string>());
    if (edits.Length != 1) throw new InvalidOperationException("The selected picker changed");
    var content = new StringBuilder(path.Length+2);
    // Let Explorer finish assigning the default name, then replace the text as
    // an edit. WM_SETTEXT alone does not always update the Shell's selection.
    System.Threading.Thread.Sleep(900);
    SendMessage(edits[0],0x00B1,IntPtr.Zero,(IntPtr)(-1));
    SendMessage(edits[0],0x00C2,(IntPtr)1,path);
    for (int attempt=0;attempt<5;attempt++) {
      System.Threading.Thread.Sleep(130);
      content.Clear();
      SendMessage(edits[0],0x000D,(IntPtr)content.Capacity,content);
      if (content.ToString()!=path) throw new InvalidOperationException("Windows changed the picker destination");
    }
  }
  [DllImport("user32.dll")] static extern IntPtr SendMessage(IntPtr hwnd, uint msg, IntPtr wparam, IntPtr value);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr window);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr window, StringBuilder name, int capacity);
  public static string Kind(IntPtr window) {
    var type = new StringBuilder(128);
    GetClassName(window, type, type.Capacity);
    return type.ToString();
  }
  public static IntPtr[] FileNameEdits(IntPtr dialog, uint pid, List<string> observed) {
    var edits = new List<IntPtr>();
    EnumChildWindows(dialog, (child,ignored) => {
      uint owner;
      GetWindowThreadProcessId(child, out owner);
      if (pid != owner || !IsWindowVisible(child) || Kind(child) != "Edit") return true;
      var parent = GetParent(child);
      observed.Add(Kind(parent)+"#"+GetDlgCtrlID(parent)+"/Edit#"+GetDlgCtrlID(child));
      if ((GetDlgCtrlID(child)==1001 || GetDlgCtrlID(child)==1148) && Kind(parent)=="ComboBox") edits.Add(child);
      return true;
    },IntPtr.Zero);
    return edits.ToArray();
  }
  public static IntPtr[] ForProcess(uint pid) {
    var dialogs = new List<IntPtr>();
    EnumWindows((window, ignored) => {
      uint owner;
      GetWindowThreadProcessId(window, out owner);
      if (pid == owner && IsWindowVisible(window)) {
        var type = new StringBuilder(128);
        GetClassName(window, type, type.Capacity);
        if (type.ToString() == "#32770") dialogs.Add(window);
      }
      return true;
    }, IntPtr.Zero);
    return dialogs.ToArray();
  }
}
'@
$process = Get-Process -Id $StudioPid
if ($process.Path -ne (Resolve-Path -LiteralPath $Shell).Path -or $process.Name -ne 'forge3d-studio-shell') { throw 'Unexpected Studio process' }
$pathRoot = [IO.Path]::GetFullPath($Fixtures).TrimEnd('\') + '\'
if ($Operation -ne 'cancel') {
  $selected = [IO.Path]::GetFullPath($Path)
  if (!$selected.StartsWith($pathRoot, [StringComparison]::OrdinalIgnoreCase)) { throw 'Use an isolated fixture' }
  if ($Operation -eq 'save' -and (Test-Path -LiteralPath $selected)) { throw 'Save tests require a new destination' }
  if ($Operation -eq 'open' -and !(Test-Path -LiteralPath $selected -PathType Leaf)) { throw 'Missing test input' }
  if ($Operation -eq 'denied' -and [IO.Path]::GetFileName($selected) -notlike 'denied-picker-*') { throw 'Expected a blocked test copy' }
  if ($Operation -eq 'missing' -and (Test-Path -LiteralPath $selected)) { throw 'The test file should not exist' }
}
$uia = [Windows.Automation.AutomationElement]
$tree = [Windows.Automation.TreeScope]
$deadline = [datetime]::UtcNow.AddSeconds(22)
$dialog = $null
do {
  if ($process.HasExited) { throw 'Studio exited during picker test' }
  $windows = @([StudioDialogs]::ForProcess($StudioPid) | ForEach-Object { $uia::FromHandle($_) } | Where-Object { $_.Current.ProcessId -eq $StudioPid -and $_.Current.IsEnabled })
  if ($windows.Count -gt 1) { throw 'Multiple file dialogs' }
  $dialog = $windows | Select-Object -First 1
  if (!$dialog) { Start-Sleep -Milliseconds 80 }
} while (!$dialog -and [datetime]::UtcNow -lt $deadline)
if (!$dialog) { throw 'No Windows file dialog belonging to the test process' }
function Find-DialogControl([string]$controlId) {
  $prop = [Windows.Automation.PropertyCondition]::new($uia::AutomationIdProperty,$controlId)
  return $dialog.FindFirst($tree::Descendants,$prop)
}
$action = if ($Operation -eq 'cancel') { '2' } else { '1' }
do {
  $entry = Find-DialogControl '1148'
  if (!$entry) { $entry = Find-DialogControl 'FileNameControlHost' }
  if (!$entry) { Start-Sleep -Milliseconds 100 }
} while (!$entry -and [datetime]::UtcNow -lt $deadline.AddSeconds(-10))
if (!$entry) { throw 'The test shell is not showing a Windows file picker' }
$receipt = [ordered]@{
  pid=$StudioPid;operation=$Operation;dialog=$dialog.Current.Name;control=$null
  selected=$null;startedUtc=[datetime]::UtcNow.ToString('o')
}
if ($Operation -ne 'cancel') {
  $value = $null
  $observed = [System.Collections.Generic.List[string]]::new()
  do {
    $controls = @($entry.FindAll($tree::Subtree,[Windows.Automation.Condition]::TrueCondition) |
      Where-Object { $_.Current.ControlType.ProgrammaticName -in @("ControlType.Edit","ControlType.ComboBox") })
    foreach ($edit in $controls) {
      if ($edit.TryGetCurrentPattern([Windows.Automation.ValuePattern]::Pattern,[ref]$value)) { break }
    }
    if (!$value) {
      $observed.Clear()
      $edits = [StudioDialogs]::FileNameEdits([IntPtr]$dialog.Current.NativeWindowHandle,$StudioPid,$observed)
      if ($edits.Count -eq 1) { break }
    }
    if (!$value) { Start-Sleep -Milliseconds 100 }
  } while (!$value -and [datetime]::UtcNow -lt $deadline.AddSeconds(-15))
  if ($value) {
    $value.SetValue($selected)
    Start-Sleep -Milliseconds 850
    if ($value.Current.Value -ne $selected) { throw 'The Windows picker did not accept the requested path' }
  } elseif ($edits.Count -eq 1) {
    [StudioDialogs]::SetFileName([IntPtr]$dialog.Current.NativeWindowHandle,$StudioPid,$selected)
  } else {
    throw "Cannot locate the filename field in $($entry.Current.AutomationId), observed $observed"
  }
  $receipt.selected=$selected
}
if ($process.HasExited -or $dialog.Current.ProcessId -ne $StudioPid) { throw 'Dialog owner changed before confirmation' }
$main=[IntPtr]$dialog.Current.NativeWindowHandle
$receipt.control = [StudioDialogs]::ClickPickerButton([IntPtr]$dialog.Current.NativeWindowHandle,$StudioPid,$action)
if ($Operation -in @('missing','denied')) {
  $until=[datetime]::UtcNow.AddSeconds(6)
  do {
    Start-Sleep -Milliseconds 100
    $warning=@([StudioDialogs]::ForProcess($StudioPid) | Where-Object { $_ -ne $main })
    if ($Operation -eq 'denied' -and !$warning.Count -and ![StudioDialogs]::ForProcess($StudioPid).Count) { break }
  } while ($warning.Count -eq 0 -and [datetime]::UtcNow -lt $until)
  if ($Operation -eq 'denied' -and !$warning.Count -and ![StudioDialogs]::ForProcess($StudioPid).Count) {
    # Some picker versions defer the access check to Studio's reader.
    $receipt.deferred = $true
  } else {
  if ($warning.Count -ne 1 -or $dialog.Current.IsEnabled) { throw 'Expected an Open dialog with a missing-file warning' }
  $notice = $uia::FromHandle($warning[0])
  if ($notice.Current.ProcessId -ne $StudioPid -or $notice.Current.ClassName -ne '#32770') { throw 'Unexpected owner of secondary prompt' }
  # Native dialogs can appear before UIA exposes the message. Some Windows
  # versions show a generic permission warning without echoing the filename.
  do {
    $texts = @($notice.FindAll($tree::Descendants,[Windows.Automation.Condition]::TrueCondition) |
      Where-Object { $_.Current.ControlType -eq [Windows.Automation.ControlType]::Text } |
      ForEach-Object { $_.Current.Name })
    $receipt.warning = $texts -join ' '
    $named = $receipt.warning.Contains([IO.Path]::GetFileName($selected))
    $permission = $receipt.warning -match 'access (?:is )?denied|permission|not authorized|toegang (?:is )?geweigerd|machtiging'
    if ($named -or ($Operation -eq 'denied' -and $permission)) { break }
    Start-Sleep -Milliseconds 100
  } while ([datetime]::UtcNow -lt $until)
  if ((!$named -and ($Operation -ne 'denied' -or !$permission)) -or
      ($Operation -eq 'denied' -and !$permission)) {
    throw "Unrecognized $Operation warning for this test input: $($receipt.warning)"
  }
  $notice.GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern).Close()
  $receipt.acknowledge = 'Closed ' + $Operation + ' warning'
  do { Start-Sleep -Milliseconds 100 } while (!$dialog.Current.IsEnabled -and [datetime]::UtcNow -lt $until)
  $receipt.dismiss = [StudioDialogs]::ClickPickerButton($main,$StudioPid,2)
  }
}
$timeout = [datetime]::UtcNow.AddSeconds(5)
do {
  Start-Sleep -Milliseconds 50
  if ([datetime]::UtcNow -gt $timeout) { throw 'The common dialog did not close' }
} while ([StudioDialogs]::ForProcess($StudioPid).Count)
$receipt.finishedUtc=[datetime]::UtcNow.ToString('o')
$receipt | ConvertTo-Json -Compress
