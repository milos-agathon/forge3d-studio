"""Bind passing E01 results to the tested checkout and inputs, without uploading paths or binaries."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/phase-e"))
from e01_matrix import EXPECTED_WHEELS, C07_NATIVE_SHA256, SEVEN_MANDATORY_CASES, EXPECTED_PROFILES
from e01_inventory import parse_junit_xml, load_recorded_inventory, compare_recorded_inventory
from checks import read, require, sha, write


def verify_junit(result, ids):
    require(len(set(ids)) == len(ids) > 0 and sorted(result["collectedIds"]) == sorted(ids)
            and result["passed"] == result["collected"] == len(ids)
            and all(result[key] == 0 for key in ("errors", "failed", "skipped")),
            "Missing, duplicate, skipped or failing contract case")


def verify_matrix(summary, wheels, out):
    require(summary.get("studioPassed") is True and summary["wheels"] == wheels, "Incomplete E01")
    require(set(wheels) == set(EXPECTED_WHEELS), "Wrong wheel inventory")
    for name, (_, expected) in EXPECTED_WHEELS.items():
        require(wheels[name]["wheelSha256"] == expected, f"Wrong archive {name}")
    require(wheels["c07-candidate"]["nativePydSha256"] == C07_NATIVE_SHA256, "Wrong C07 module")
    require(summary["studioGates"]["merged-contracts"]["exitCode"] == 0, "PR 369 did not run")
    merged = read(out / "merged/merged.json")
    registered = read(Path(__file__).with_name("merged-contracts.json"))
    xml = out / "merged/contracts.xml"
    require(merged["passed"] and merged["source"] == registered["source"] and merged["files"] == registered["files"]
            and merged["before"] == merged["after"] and merged["before"]["modules"]["forge3d/_forge3d.pyd"] == C07_NATIVE_SHA256
            and merged["wheelSha256"] == wheels["c07-candidate"]["wheelSha256"]
            and merged["junitSha256"] == sha(xml) and merged["junit"] == parse_junit_xml(xml),
            "Stale merged contract receipts")
    verify_junit(merged["junit"], registered["ids"])
    inventory = load_recorded_inventory()
    for name in ("c07-candidate", "pinned-control-98040910"):
        lane = summary["supportedTargets"][name]
        require(lane["passed"] and lane["identity"]["passed"], f"Incomplete positive lane {name}")
        require(lane["identity"]["engine"]["nativeSha256"] == wheels[name]["nativePydSha256"],
                f"Wrong loaded native module {name}")
        for key in ("focused7", "fullPython", "rustShellGpu"):
            require(lane[key]["passed"] and lane[key]["exitCode"] == 0, f"Failed {name} {key}")
        focused = parse_junit_xml(out / "lanes" / name / "focused.xml")
        full = parse_junit_xml(out / "lanes" / name / "full.xml")
        require(focused == lane["focused7"]["junit"] and full == lane["fullPython"]["junit"],
                f"JUnit files changed after testing {name}")
        verify_junit(focused, SEVEN_MANDATORY_CASES)
        verify_junit(full, full["collectedIds"])
        require(compare_recorded_inventory(inventory, "studioPython", full["collectedIds"])["passed"],
                "Unregistered full-suite inventory")
        shell = lane["rustShellGpu"]
        require(shell["executed"] == len(shell["registeredIds"]) > 0 and not shell["ignored"]
                and shell["pixelCheckPassed"] and shell["inventoryDiff"]["passed"], "Native GPU coverage lost")
    for key in ("public-1.49.0", "public-1.53.1", "frozenUnguardedSeven"):
        negative = summary["historicalNegativeControls"][key]
        require(negative["passed"] and negative["countedInPositiveTargets"] is False, f"Bad negative lane {key}")
    require(all(gate["passed"] for gate in summary["studioGates"].values()), "Failed build or inventory check")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    parser.add_argument("revision")
    args = parser.parse_args()
    out = args.out.resolve()
    git = lambda *a: subprocess.check_output(["git", *a], cwd=ROOT, text=True).strip()
    require(git("rev-parse", "HEAD") == args.revision, "Wrong CI revision")
    require(not git("status", "--porcelain"), "Source changed during CI")
    summary, wheels = read(out / "e01-summary.json"), read(out / "wheel-manifest.json")
    require(summary["machine"]["studioHead"] == args.revision, "Stale E01 summary")
    verify_matrix(summary, wheels, out)
    for name, (path, expected) in EXPECTED_WHEELS.items():
        require(sha(path) == expected, f"Archive changed after testing {name}")
    resources = {}
    for line in git("lfs", "ls-files", "-l").splitlines():
        digest, mark, name = line.split(" ", 2)
        require(mark == "*" and sha(ROOT / name) == digest, f"Invalid LFS asset {name}")
        resources[name] = digest
    require(len(resources) >= 7, "Missing Studio test rasters")
    inputs = ["Cargo.lock", "package-lock.json", "scripts/phase-e/e01_recorded_inventory.json",
              "scripts/rev3/merged-contracts.json", "scripts/rev3/merged_contracts.py",
              "target/debug/forge3d-studio-shell.exe"]
    files = {f.relative_to(out).as_posix(): sha(f) for f in out.rglob("*")
             if f.is_file() and f.suffix in (".log", ".xml", ".json") and f.name != "verified-inputs.json"}
    write(out / "verified-inputs.json", dict(source=args.revision, lfs=resources,
          inputs={n: sha(ROOT / n) for n in inputs}, profiles=EXPECTED_PROFILES,
          wheels={name: {k: item[k] for k in ("nativePydSha256", "wheelSha256")} for name, item in wheels.items()},
          evidenceTree=hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest(),
          manifests={k: files[k] for k in ("wheel-manifest.json", "e01-summary.json")}))


if __name__ == "__main__":
    main()
