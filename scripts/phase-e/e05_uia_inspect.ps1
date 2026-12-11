<#
.SYNOPSIS
Phase E (E05) Real Windows UI Automation (UIA) Accessibility Tree Inspector.

Connects to a running Forge3D Studio process via System.Windows.Automation
(Windows UIA — the exact OS accessibility API consumed by Narrator / NVDA / JAWS)
and dumps the top-level window properties, focused element, landmark controls,
and interactive control names/roles.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)] [int]$ProcessId,
  [Parameter(Mandatory = $true)] [string]$OutJson
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

Add-Type -AssemblyName UIAutomationClient
Add-Type -AssemblyName UIAutomationTypes

$root = [System.Windows.Automation.AutomationElement]::RootElement
$pidCond = New-Object System.Windows.Automation.PropertyCondition(
  [System.Windows.Automation.AutomationElement]::ProcessIdProperty,
  $ProcessId
)
$window = $null
for ($i = 0; $i -lt 20; $i++) {
  $candidates = $root.FindAll([System.Windows.Automation.TreeScope]::Children, $pidCond)
  if ($candidates -and $candidates.Count -gt 0) {
    $best = $null
    $bestScore = -1
    for ($c = 0; $c -lt $candidates.Count; $c++) {
      $cand = $candidates.Item($c)
      $cname = ""
      try { $cname = $cand.Current.Name } catch {}
      $cls = ""
      try { $cls = $cand.Current.ClassName } catch {}
      $score = 0
      if ($cname -match 'Forge3D') { $score += 100 }
      if ($cname -and $cname.Trim().Length -gt 0) { $score += 20 }
      if ($cls -notmatch 'Overlay|IME|Tooltip|Default IME') { $score += 10 }
      if ($score -gt $bestScore) {
        $best = $cand
        $bestScore = $score
      }
    }
    if ($best -and $bestScore -ge 30) {
      $window = $best
      break
    }
  }
  Start-Sleep -Milliseconds 250
}

if (-not $window) {
  $err = [ordered]@{ ok = $false; processId = $ProcessId; error = "No top-level UIA window found for PID $ProcessId" }
  $err | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $OutJson -Encoding UTF8
  exit 1
}

$allNodes = $window.FindAll(
  [System.Windows.Automation.TreeScope]::Descendants,
  [System.Windows.Automation.Condition]::TrueCondition
)

$controls = @()
$namedInteractive = 0
$unnamedInteractive = 0
$interactiveTypes = @("Button", "TabItem", "MenuItem", "Edit", "ComboBox", "CheckBox", "RadioButton", "Slider", "TreeItem")

for ($i = 0; $i -lt $allNodes.Count -and $i -lt 400; $i++) {
  $el = $allNodes.Item($i)
  try {
    $ctype = $el.Current.ControlType.ProgrammaticName -replace '^ControlType\.', ''
    $name = $el.Current.Name
    $aid = $el.Current.AutomationId
    $keyboardFocusable = $el.Current.IsKeyboardFocusable
    $offscreen = $el.Current.IsOffscreen
    if ($interactiveTypes -contains $ctype -and -not $offscreen) {
      if ($name -and $name.Trim().Length -gt 0) { $namedInteractive++ } else { $unnamedInteractive++ }
    }
    if ($name -or $aid) {
      $controls += [ordered]@{
        controlType = $ctype
        name = $name
        automationId = $aid
        keyboardFocusable = $keyboardFocusable
        offscreen = $offscreen
      }
    }
  } catch {
    # Skip transient nodes during live UIA walk
  }
}

$focused = $null
try {
  $f = [System.Windows.Automation.AutomationElement]::FocusedElement
  if ($f) {
    $focused = [ordered]@{
      name = $f.Current.Name
      controlType = ($f.Current.ControlType.ProgrammaticName -replace '^ControlType\.', '')
      automationId = $f.Current.AutomationId
    }
  }
} catch {}

$report = [ordered]@{
  ok = $true
  processId = $ProcessId
  windowName = $window.Current.Name
  className = $window.Current.ClassName
  uiaDescendantCount = $allNodes.Count
  sampledControlCount = $controls.Count
  namedInteractiveVisible = $namedInteractive
  unnamedInteractiveVisible = $unnamedInteractive
  focusedElement = $focused
  sampleControls = ($controls | Select-Object -First 60)
}

$json = $report | ConvertTo-Json -Depth 6
[System.IO.File]::WriteAllText($OutJson, $json, [System.Text.UTF8Encoding]::new($false))
Write-Output "UIA inspected $($allNodes.Count) elements for PID $ProcessId"
