"""Verify E04 evidence from clean Windows guest scenarios."""

from __future__ import annotations

import argparse
import json
import re
import subprocess
from pathlib import Path
from typing import Any

from e02_payloads import missing_engine_guidance_ok, sha256_file, verify_extracted_engine_checks

SCENARIOS = ("online-standard", "blocked-standard", "offline-standard", "isolated-offline", "missing-curl", "lifecycle")
TRANSITIONS = ("first-install", "upgrade", "standard-to-offline", "repair", "offline-to-standard", "reinstall", "rollback")
FAULTS = ("missing-curl", "blocked-github", "timeout", "bad-digest", "disk-full", "cancelled", "concurrent")
ENGINE_STATES = ("c07-candidate", "pinned-control-98040910", "public-1.53.1", "absent-engine")


SOFTWARE_ADAPTER = re.compile(r"^Microsoft Basic (Display Adapter|Render Driver)$")
NOT_READY_EXIT = 3


def load(path: Path) -> dict[str, Any]:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def guest_adapters() -> list[dict[str, Any]]:
    """Return this Windows guest's display controllers."""
    output = subprocess.run(
        ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
         "@(Get-CimInstance Win32_VideoController | Select-Object Name, AdapterCompatibility, PNPDeviceID, DriverVersion)"
         " | ConvertTo-Json -Compress"],
        capture_output=True, text=True, check=True, timeout=120).stdout.strip()
    rows = json.loads(output) if output else []
    return rows if isinstance(rows, list) else [rows]


def not_ready(row: dict[str, Any]) -> bool:
    return row.get("exitCode") == NOT_READY_EXIT and row.get("readiness") not in ("verified", "limited")


def judge_engine_checks(checks: dict[str, Any], adapters: list[dict[str, Any]]) -> dict[str, Any]:
    """Judge installed engine states against the guest's actual adapters.

    A guest whose only display controllers are Microsoft's basic adapters cannot
    reach full engine readiness. There each wheel state must either show its expected
    readiness with the exact wheel identity or report that the engine is not ready.
    Hardware readiness comes from the reference-host checks of the same shell.
    """
    software_only = bool(adapters) and all(SOFTWARE_ADAPTER.match(str(row.get("Name") or "")) for row in adapters)
    judged = dict(checks)
    judged["guest"] = {"adapters": adapters, "softwareOnly": software_only}
    for state in ENGINE_STATES:
        if state == "absent-engine" or state not in checks:
            continue
        row = dict(checks[state])
        row["expectedReadiness"] = row.get("passed") is True
        if software_only:
            row["judgedAs"] = "no-false-readiness"
            row["passed"] = row["expectedReadiness"] or not_ready(row)
        else:
            row["judgedAs"] = "hardware-readiness"
        judged[state] = row
    return judged


def engine_state_ok(engines: dict[str, Any], state: str) -> bool:
    row = engines.get(state, {})
    if row.get("passed") is not True:
        return False
    if state == "absent-engine":
        return missing_engine_guidance_ok(row)
    if row.get("judgedAs") == "no-false-readiness":
        return engines.get("guest", {}).get("softwareOnly") is True and (
            row.get("expectedReadiness") is True or not_ready(row))
    return True


def verify_guest(receipt_path: Path, provenance: dict[str, Any]) -> dict[str, Any]:
    receipt = load(receipt_path)
    scenario = receipt["scenario"]
    expected_setup = {item["variant"]: item["sha256"] for item in provenance["installers"]}
    network = receipt.get("network", {})
    trace_name = network.get("trace", "network.etl")
    trace = receipt_path.parent / trace_name
    trace_ok = Path(trace_name).name == trace_name and trace.suffix == ".etl" and trace.is_file() and trace.stat().st_size > 0
    packet_traces = network.get("packetTraces", {})
    packets_ok = network.get("capture") != "pktmon" or (
        packet_traces.get(trace_name) == network.get("sha256")
        and {path.name for path in receipt_path.parent.glob("*.etl")} == set(packet_traces)
        and all(Path(name).name == name and (path := receipt_path.parent / name).is_file()
                and path.stat().st_size > 0 and sha256_file(path) == digest
                for name, digest in packet_traces.items())
    )
    common = (
        receipt.get("passed") is True and receipt.get("snapshotId") and receipt.get("arch") == "AMD64"
        and receipt.get("sourceFingerprint") == provenance["sourceFingerprint"]
        and receipt.get("shellSha256") == provenance["shellSha256"]
        and receipt.get("standardSha256") == expected_setup["Standard"]
        and receipt.get("offlineSha256") == expected_setup["Offline"]
        and trace_ok and sha256_file(trace) == network.get("sha256") and packets_ok
    )
    steps = receipt.get("steps", [])
    step = steps[0] if steps else {}
    prior_webview = receipt.get("webView2Before")
    installed_webview = step.get("webView2")
    desktop = receipt.get("desktop", {})
    empty_project = desktop.get("emptyProject", {})
    desktop_ok = (
        desktop.get("passed") is True and desktop.get("empty") is True
        and desktop.get("shellSha256") == provenance["shellSha256"]
        and empty_project.get("starter") == "empty" and empty_project.get("terrainObjects") == 0
    )
    isolated = network.get("blocked") is True and network.get("blockedCanaryObserved") is True
    if scenario == "online-standard":
        lane_ok = not prior_webview and bool(installed_webview) and step.get("exitCode") == 0 and desktop_ok
    elif scenario == "blocked-standard":
        prior_files = receipt.get("priorFiles", {})
        external = network.get("external")
        bootstrap_addresses = receipt.get("bootstrapAddresses", [])
        bootstrap_denials = network.get("bootstrapDenials", [])
        bootstrap_blocked = bool(bootstrap_denials) and all(
            event.get("id") == 5157 and str(event.get("port")) == "443"
            and event.get("destination") in bootstrap_addresses for event in bootstrap_denials
        )
        lane_ok = (not prior_webview and not installed_webview and not receipt.get("webView2After") and bool(step.get("exitCode"))
                   and step.get("installerSha256") == expected_setup["Standard"] and isolated and bootstrap_blocked
                   and isinstance(external, list) and all(event.get("id") == 5157 for event in external)
                   and receipt.get("priorInstallPreserved") is True and bool(prior_files)
                   and receipt.get("priorFilesAfter") == prior_files
                   and bool(receipt.get("blockedMessage")))
    elif scenario == "offline-standard":
        lane_ok = (bool(prior_webview) and step.get("exitCode") == 0 and desktop_ok
                   and isolated and network.get("external") == [])
    elif scenario == "isolated-offline":
        starters = desktop.get("starters", [])
        lane_ok = (not prior_webview and bool(installed_webview) and step.get("exitCode") == 0 and desktop_ok
                   and isolated and network.get("external") == []
                   and {row["id"] for row in starters} == {"bryce", "swiss", "swiss-landcover", "fuji-labels", "luxembourg-rail"}
                   and all(row.get("assetPaths") for row in starters))
    elif scenario == "missing-curl":
        missing_curl = receipt.get("faults", {}).get("cases", {}).get("missing-curl", {})
        lane_ok = (bool(prior_webview) and step.get("exitCode") == 0 and missing_curl.get("systemCurlAbsent") is True
                   and missing_curl.get("passed") is True and missing_curl.get("retryBytes") == 15_096_542)
    elif scenario == "lifecycle":
        transitions = receipt.get("transitions", {})
        faults = receipt.get("faults", {}).get("cases", {})
        concurrent = faults.get("concurrent", {})
        owners = concurrent.get("ownerSids") or []
        engines = receipt.get("installedEngineChecks", {})
        fixture = receipt.get("seed", {}).get("fixture", {})
        recovery_id = fixture.get("snapshot", {}).get("id")
        previous = receipt.get("previousSha256")
        installed_steps = {row.get("label"): row for row in steps if row.get("exitCode") == 0}
        lane_ok = (
            bool(prior_webview) and bool(recovery_id) and len(fixture.get("files", {})) >= 6
            and bool(previous) and len(previous) == 64
            and all(installed_steps.get(name, {}).get("installerSha256") == previous for name in ("first-install", "rollback"))
            and all(transitions.get(name, {}).get("recovery", {}).get("id") == recovery_id
                    and transitions[name]["recovery"].get("reopened") is True
                    and transitions[name]["recovery"].get("hashesIntact") is True for name in TRANSITIONS)
            and receipt.get("uninstall", {}).get("fixtureHashesIntact") is True
            and set(installed_steps).issuperset(TRANSITIONS)
            and all(faults.get(name, {}).get("passed") is True for name in FAULTS)
            and 0 <= faults.get("disk-full", {}).get("actualFreeBytes", -1) < 3_321_356
            and concurrent.get("distinctProcesses") is True and concurrent.get("stagedTransfers") == 2
            and len(owners) == 2 and all(isinstance(sid, str) and sid.startswith("S-1-5-") for sid in owners)
            and owners[0] != owners[1]
            and all(engine_state_ok(engines, state) for state in ENGINE_STATES)
        )
    else:
        lane_ok = False
    return {"scenario": scenario, "snapshotId": receipt.get("snapshotId"), "receipt": str(receipt_path),
            "networkTrace": str(trace), "passed": bool(common and lane_ok)}


def run_e04(out_dir: Path, *, package_dir: Path, vm_receipts: Path | None = None) -> dict[str, Any]:
    out_dir.mkdir(parents=True, exist_ok=True)
    provenance = load(package_dir / "provenance.json")
    lanes: dict[str, Any] = {}
    if vm_receipts:
        for path in sorted(vm_receipts.glob("*/vm-receipt.json")):
            row = verify_guest(path, provenance)
            if row["scenario"] in lanes:
                raise ValueError(f"Multiple guest receipts for {row['scenario']}")
            lanes[row["scenario"]] = row
    missing = [scenario for scenario in SCENARIOS if scenario not in lanes]
    summary = {"requirement": "E04", "sourceFingerprint": provenance["sourceFingerprint"],
               "shellSha256": provenance["shellSha256"], "scenarios": lanes, "missingScenarios": missing,
               "passed": not missing and all(lanes[scenario]["passed"] for scenario in SCENARIOS)}
    if missing:
        summary["blocker"] = "Run the clean Windows x64 VM harness for each missing scenario using separate restored snapshots."
    (out_dir / "e04-summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    return summary


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--package-dir", type=Path)
    parser.add_argument("--vm-receipts", type=Path)
    parser.add_argument("--check-engine-exe", type=Path)
    parser.add_argument("--engine-python", type=Path)
    parser.add_argument("--wheel-root", type=Path)
    args = parser.parse_args()
    if args.check_engine_exe:
        args.out.mkdir(parents=True, exist_ok=True)
        checks = verify_extracted_engine_checks(args.check_engine_exe.resolve(), "installed", args.out.resolve(),
                                                python=args.engine_python, wheel_root=args.wheel_root,
                                                require_hardware=False)
        checks = judge_engine_checks(checks, guest_adapters())
        (args.out / "engine-checks-installed.json").write_text(json.dumps(checks, indent=2) + "\n", encoding="utf-8")
        raise SystemExit(0 if all(engine_state_ok(checks, state) for state in ENGINE_STATES) else 1)
    if args.package_dir is None:
        parser.error("--package-dir is required to verify VM evidence")
    result = run_e04(args.out, package_dir=args.package_dir, vm_receipts=args.vm_receipts)
    raise SystemExit(0 if result["passed"] else 1)
