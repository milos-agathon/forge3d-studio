"""Exercise the E04 lifecycle checkpointing in Windows PowerShell without a guest.

The lifecycle branch of e04_clean_windows_vm.ps1 runs with stubbed installers,
desktop checks and native tools. The check pauses the lane at the licensing
deadline, resumes it across further boots and requires the assembled receipt
to keep every transition, the step order and a record of each boot.

Run on Windows: python scripts/phase-e/e04_lifecycle_resume_check.py
"""

from __future__ import annotations

import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

HARNESS = Path(__file__).with_name("e04_clean_windows_vm.ps1")
STEPS = ["first-install", "upgrade", "standard-to-offline", "repair", "offline-to-standard", "reinstall", "rollback",
         "standard-faults"]
TRANSITIONS = STEPS[:-1]

PRELUDE = r"""
param([string]$OutDir, [int]$Minutes)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version Latest
$Scenario = 'lifecycle'; $PreviousInstaller = 'previous'; $PreviousSha256 = 'AA'; $FaultVolume = 'F:\'
$EnginePython = $PSCommandPath; $WheelRoot = 'wheels'; $MissingCurlReceipt = 'missing-curl.json'
$statePath = Join-Path $OutDir 'lifecycle-state.json'
$resume = Test-Path -LiteralPath $statePath
$continuing = $false
if (!$resume) { New-Item -ItemType Directory -Path $OutDir | Out-Null }
$state = $null
if ($resume) {
  $state = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json
  $completed = [ordered]@{}
  foreach ($item in $state.completed.PSObject.Properties) { $completed[$item.Name] = $item.Value }
  $boots = @($state.boots)
} else { $completed = [ordered]@{}; $boots = @() }
$segment = $boots.Count + 1
$networkFile = Join-Path $OutDir $(if ($segment -eq 1) { 'network.etl' } else { "network-boot$segment.etl" })
$start = if ($resume) { [DateTime]::Parse([string]$state.startUtc, $null, [Globalization.DateTimeStyles]::RoundtripKind) } else { Get-Date }
$receipts = [ordered]@{ webView2Before = '158'; webView2AtPreparation = '158'; steps = @() }
$install = 'C:\absent'; $shell = 'C:\absent\forge3d-studio-shell.exe'; $standard = 'standard'; $offline = 'offline'
function Hash($Path) { 'aa' }
function Resolve-Path { param([string]$LiteralPath) [pscustomobject]@{ Path = $LiteralPath } }
function Get-Service { param($Name, $ErrorAction) [pscustomobject]@{ Status = 'Running' } }
function Start-Process { param($FilePath, $ArgumentList, $WindowStyle, [switch]$Wait, [switch]$PassThru) [pscustomobject]@{ ExitCode = 0 } }
function Start-Setup([string]$Installer, [string]$Label, [switch]$Previous) { [ordered]@{ label = $Label; installer = $Installer; exitCode = 0 } }
function Desktop([string]$Action, [string]$Label) {
  if ($Action -eq 'seed') { return [pscustomobject]@{ action = 'seed'; fixture = [pscustomobject]@{ files = [pscustomobject]@{ 'C:\fixture' = 'aa' } } } }
  [pscustomobject]@{ action = $Action; label = $Label }
}
function Set-Aside([string]$Path) {}
function Invoke-LoggedNative([string]$Program, [string]$Log, [string[]]$Arguments) {
  New-Item -ItemType Directory -Force (Join-Path $OutDir 'faults') | Out-Null
  '{"passed":true}' | Set-Content (Join-Path $OutDir 'faults/fault-receipt.json')
  '{"c07-candidate":{"passed":true}}' | Set-Content (Join-Path $OutDir 'engine-checks-installed.json')
  0
}
function Get-CimInstance { param($ClassName) [pscustomobject]@{ LastBootUpTime = (Get-Date).AddMinutes($Minutes - 55) } }
switch ('lifecycle') {
"""

EPILOGUE = r"""
if ($continuing) { exit 3010 }
$receipts | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath (Join-Path $OutDir 'vm-receipt.json') -Encoding UTF8
"""


def lifecycle_case(source: str) -> str:
    start = source.index("    'lifecycle' {")
    end = source.index("  if (!$continuing) { $receipts.passed = $true }", start)
    return source[start:end]


def run(script: Path, out: Path, minutes: int) -> int:
    return subprocess.run(["powershell.exe", "-NoProfile", "-ExecutionPolicy", "Bypass", "-File", str(script),
                           "-OutDir", str(out), "-Minutes", str(minutes)], capture_output=True, text=True).returncode


def main() -> int:
    if shutil.which("powershell.exe") is None:
        print("Windows PowerShell is required for this check.")
        return 2
    work = Path(tempfile.mkdtemp(prefix="e04-lifecycle-resume-"))
    try:
        script = work / "lifecycle.ps1"
        script.write_text(PRELUDE + lifecycle_case(HARNESS.read_text(encoding="utf-8")) + EPILOGUE, encoding="utf-8")
        out = work / "result"
        # 12 minutes remain: the 30-minute fault step cannot start. Then a boot with too
        # little time does nothing, and a full boot finishes the lane.
        codes = [run(script, out, minutes) for minutes in (12, 20, 120)]
        receipt = json.loads((out / "vm-receipt.json").read_text(encoding="utf-8-sig"))
        boots = receipt["boots"]
        checks = {
            "paused twice then finished": codes == [3010, 3010, 0],
            "steps in order": [row["label"] for row in receipt["steps"]] == STEPS,
            "every transition reopened": list(receipt["transitions"]) == TRANSITIONS,
            "faults and engines recorded": receipt["faults"]["passed"] is True
            and receipt["installedEngineChecks"]["c07-candidate"]["passed"] is True,
            "uninstall kept fixtures": receipt["uninstall"]["fixtureHashesIntact"] is True,
            "each boot recorded": [boot["segment"] for boot in boots] == [1, 2, 3]
            and boots[1]["steps"] == [] and boots[2]["steps"] == ["faults", "engines"],
            "distinct trace per boot": [boot["trace"] for boot in boots] == ["network.etl", "network-boot2.etl",
                                                                              "network-boot3.etl"],
        }
        for name, passed in checks.items():
            print(f"{'ok  ' if passed else 'FAIL'} {name}")
        return 0 if all(checks.values()) else 1
    finally:
        shutil.rmtree(work, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())
