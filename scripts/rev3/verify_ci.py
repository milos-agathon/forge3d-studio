"""Bind passing E01 results to the tested checkout and inputs, without uploading paths or binaries."""
import argparse
import hashlib
import json
from pathlib import Path
import subprocess
import sys

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/phase-a"))
sys.path.insert(0, str(ROOT / "scripts/phase-e"))
from e01_matrix import EXPECTED_WHEELS, C07_NATIVE_SHA256, SEVEN_MANDATORY_CASES, EXPECTED_PROFILES, studio_inputs
from e01_matrix import boundary_inventory, public_inventory, OIDN_VENV_PY, LIVE_PROFILE_TEST
from e01_inventory import (
    parse_junit_xml, load_recorded_inventory, compare_recorded_inventory, rust_inventory, npm_inventory, node_execution,
    log_disclosures,
)
from checks import read, require, sha, write


REQUIRED_GATES = {"cargo-fmt", "cargo-clippy", "studio-core", "npm-check", "npm-test",
                  "vp01-vp03-unit", "npm-build", "git-diff-check", "merged-contracts"}


def verified_log(path, entry, expected_exit=0):
    require(entry["passed"] is True and type(entry["exitCode"]) is int and entry["exitCode"] == expected_exit,
            f"Wrong exit or failed gate {path.name}")
    require(path.is_file() and entry.get("logSha256") == sha(path), f"Missing or stale log {path.name}")
    raw = path.read_text(encoding="utf-8")
    for key, actual in log_disclosures(raw).items():
        require(entry.get(key) == actual, f"Missing or changed {key} in {path.name}")
    return raw


def verify_gate_files(summary, out, shell):
    gates = summary["studioGates"]
    require(set(gates) == REQUIRED_GATES, "Unexpected or missing Studio gates")
    require(shell.is_file() and summary.get("testedShellSha256") == sha(shell), "Rebuilt or missing test shell")
    for gate, entry in gates.items():
        verified_log(out / "gates" / f"{gate}.log", entry)


def verify_junit(result, ids):
    require(len(set(ids)) == len(ids) > 0 and sorted(result["collectedIds"]) == sorted(ids)
            and result["passed"] == result["collected"] == len(ids)
            and all(result[key] == 0 for key in ("errors", "failed", "skipped")),
            "Missing, duplicate, skipped or failing contract case")


def verify_import(name, log, record, wheel, python):
    """Check the raw transcript independently, before accepting a saved identity verdict."""
    from a02_identity import unexpected_origins

    identity = record["identity"]
    require(log.is_file() and identity["logSha256"] == sha(log), f"Missing or changed import log for {name}")
    raw = log.read_text(encoding="utf-8")
    if name == "missing-interpreter":
        require(not identity["laneAccepted"] and identity["probe"] is None and identity["rejectionReasons"]
                and json.loads(raw) == {k: v for k, v in identity.items() if k != "logSha256"},
                "A missing explicit interpreter must stop before import")
        return
    header, separator, body = raw.partition("--- stdout ---\n")
    stdout, stderr, _ = body.partition("\n--- stderr ---\n")
    lines = [line for line in stdout.splitlines() if line.strip().startswith("{")]
    require(separator and stderr and header.endswith(f"exit: {identity['exitCode']}\n") and len(lines) <= 1,
            f"Missing or ambiguous A02 transcript for {name}")
    probe = json.loads(lines[0]) if lines else None
    require(probe == identity["probe"], f"Different import transcript for {name}")
    if name not in EXPECTED_WHEELS:
        require(not identity["laneAccepted"] and identity["rejectionReasons"], f"Unexpected import from {name}")
        return
    root = Path(record["selectedRoot"]).resolve()
    require(identity["laneAccepted"] is True and not identity["rejectionReasons"] and identity["exitCode"] == 0
            and probe and probe.get("ok") and probe.get("adapter") and probe.get("softwareFallback") is False
            and probe.get("sysPrefix") and probe.get("sysPath") and Path(probe["sysExecutable"]).resolve() == python.resolve()
            and root in {Path(p).resolve() for p in probe["sysPath"] if p}
            and not unexpected_origins(probe, python, root)
            and wheel["sha256"] == EXPECTED_WHEELS[name][1]
            and probe["nativeExtensionSha256"] == wheel["nativeExtension"]["sha256"]
            and probe["distributionOrigin"]["distVersion"] == wheel["packageVersion"],
            f"Unverified module, adapter or interpreter for {name}")


def verify_merged_logs(directory, commands):
    names = ("before", "contracts", "after", "zero-skips")
    require(len(commands) == len(names), "Missing or extra merged contract commands")
    for name, result in zip(names, commands):
        verified_log(directory / f"{name}.log", result)


def verify_identities(directory, shell_digest, python):
    from a01_freeze import inspect_wheel
    from integrated_identity import OUTCOMES, shell_matches

    report = read(directory / "identities.json")
    require(report["passed"] and report["shellSha256"] == shell_digest
            and report["interpreterSha256"] == sha(python) and set(report["probes"]) == set(OUTCOMES)
            and report["modules"]["lanes"]["control-98040910"]["allFourMatchPin"]
            and not report["modules"]["lanes"]["public-1.49.0"]["allFourMatchPin"], "Wrong A02 inputs")
    require(set(report["wheels"]) == set(EXPECTED_WHEELS), "Incomplete A02 archive inventory")
    for name, (path, expected) in EXPECTED_WHEELS.items():
        wheel = inspect_wheel(path, expected)
        require(wheel["matchesExpected"] and wheel["recordEntriesVerified"] and not wheel["recordMismatches"]
                and report["wheels"][name] == wheel, f"Changed A02 archive or metadata for {name}")
    for name, (code, readiness) in OUTCOMES.items():
        record = report["probes"][name]
        command, identity = record["command"], record["identity"]
        verify_import(name, directory / f"{name}-import.log", record, report["wheels"].get(name), python)
        log = directory / f"{name}-shell.log"
        raw = log.read_text(encoding="utf-8")
        response = json.loads(raw.split("\n--- STDERR ---\n")[0])
        root = Path(record["selectedRoot"])
        selected = name if name in EXPECTED_WHEELS else "c07-candidate"
        chosen = root.parent / "absent/python.exe" if name == "missing-interpreter" else python
        require(root.parent == Path(command["cwd"]) and root.name == ("mismatched" if name == "wrong-extension" else selected)
                and shell_matches(name, response, chosen, root, report["wheels"][selected], identity["probe"] or {}),
                f"Shell and import disagree for {name}")
        require(record == read(directory / f"{name}.json") and record["passed"] is True
                and code == command["exitCode"] and command["logSha256"] == sha(log)
                and record["engine"]["readiness"] == readiness
                and record["engine"] == response["engine"]
                and all(command.get(k) == v for k, v in log_disclosures(raw).items())
                and identity["laneAccepted"] is (name in EXPECTED_WHEELS),
                f"Changed or missing A02 evidence for {name}")
    prefixes = {report["probes"][key]["identity"]["probe"]["sysPrefix"] for key in EXPECTED_WHEELS}
    require(len(prefixes) == 1, "Multiple interpreter prefixes in A02")


def verify_freeze(studio, engine, expected):
    from integrated_freeze import verify_revisions, a
    from e01_matrix import C07_TEST_SOURCE_REVISION

    receipt = read(studio / "inputs.json")
    checks = read(studio / "tree-digests.json")
    changes = read(studio / "mismatches.json")
    digest = sha(studio / "inputs.json")
    require(receipt["studio"] == expected and checks["zeroUnexpectedChanges"] and checks["inputsSha256"] == digest,
            "The compatibility suite did not test the frozen inputs")
    snapshots = checks["snapshots"]
    require(len(snapshots) == 2 and len({snapshot["root"] for snapshot in snapshots}) == 2
            and all(snapshot["ok"] and snapshot["treeDigest"] == expected["treeDigest"]
                    and snapshot["sourceFingerprint"] == expected["sourceFingerprint"]
                    and not snapshot["failures"] for snapshot in snapshots), "Unverified Studio restorations")
    require(len(changes) == 2 and {c["expected"] for c in changes} == {"source_sha256_mismatch", "lfs_pointer_detected"}
            and all(not c["verification"]["ok"] and c["restored"]["ok"]
                    and any(item["kind"] == c["expected"] and item["path"] == c["path"]
                            for item in c["verification"]["failures"]) for c in changes), "Missing tamper control")
    commits = {"control": a.ENGINE_CONTROL_COMMIT, "upstream": a.ENGINE_UPSTREAM_COMMIT,
               "candidate": C07_TEST_SOURCE_REVISION, "merged": read(ROOT / "scripts/rev3/merged-contracts.json")["source"]}
    require(receipt["engineReceiptSha256"] == sha(engine)
            and receipt["engine"] == verify_revisions(engine, commits), "Changed engine receipts")
    return {"manifest": digest, "trees": sha(studio / "tree-digests.json"), "controls": sha(studio / "mismatches.json")}


def verify_matrix(summary, wheels, out):
    require(summary.get("studioPassed") is True and summary["wheels"] == wheels, "Incomplete E01")
    verify_gate_files(summary, out, ROOT / "target/debug/forge3d-studio-shell.exe")
    inputs = summary["inputs"]
    before, after = out / "inputs-before.json", out / "inputs-after.json"
    frozen = read(before)
    require(inputs["passed"] is True and inputs["beforeSha256"] == sha(before)
            and inputs["afterSha256"] == sha(after) and frozen == read(after) == studio_inputs(ROOT)
            and frozen["treeDigest"] == inputs["treeDigest"]
            and frozen["sourceFingerprint"] == inputs["sourceFingerprint"], "Changed package or test input")
    for path, digest in frozen["locks"].items():
        require(sha(out / "locks" / path) == digest, f"Archived lockfile changed: {path}")
    require(set(summary["supportedTargets"]) == {"c07-candidate", "pinned-control-98040910"},
            "Wrong supported targets")
    require(set(summary["historicalNegativeControls"]) == {"public-1.49.0", "public-1.53.1", "frozenUnguardedSeven"},
            "Wrong negative controls")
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
    verify_merged_logs(out / "merged", merged["commands"])
    verify_junit(merged["junit"], registered["ids"])
    inventory = load_recorded_inventory()
    for gate, suite in (("npm-test", "npm"), ("vp01-vp03-unit", "vpUnit"), ("studio-core", "studioCore")):
        log = (out / "gates" / f"{gate}.log").read_text(encoding="utf-8")
        if suite == "studioCore":
            rust = rust_inventory(log)
            require(rust["statuses"].get("a_ten_thousand_object_scene_still_evaluates") == "ok"
                    and rust["executed"] == len(rust["collectedIds"])
                    and not any(rust[k] for k in ("filtered", "failed", "ignored")), "Missing 10k stress gate")
            actual = rust["collectedIds"]
        else:
            actual = npm_inventory(log)
            execution = node_execution(log)
            require(execution["passed"] and execution == summary["studioGates"][gate]["execution"],
                    f"Incomplete, skipped or failed tests in {gate}")
        require(compare_recorded_inventory(inventory, suite, actual)["passed"], f"Wrong {gate} test inventory")
    for name in ("c07-candidate", "pinned-control-98040910"):
        lane = summary["supportedTargets"][name]
        require(lane["passed"] and lane["identity"]["passed"], f"Incomplete positive lane {name}")
        require(lane["identity"]["engine"]["nativeSha256"] == wheels[name]["nativePydSha256"],
                f"Wrong loaded native module {name}")
        for key in ("focused7", "fullPython", "rustShellGpu"):
            require(lane[key]["passed"] and lane[key]["exitCode"] == 0, f"Failed {name} {key}")
        directory = out / "lanes" / name
        for key, file in (("identity", "identity"), ("fullPython", "full"), ("focused7", "focused")):
            raw = verified_log(directory / f"{file}.log", lane[key])
            if key == "identity":
                observed = json.loads(raw.split("\n--- STDERR ---\n")[0].strip().splitlines()[-1])
                require(observed == lane[key]["engine"] and Path(observed["python"]).resolve() == OIDN_VENV_PY.resolve(),
                        f"Different E01 interpreter or native identity for {name}")
        focused = parse_junit_xml(out / "lanes" / name / "focused.xml")
        full = parse_junit_xml(out / "lanes" / name / "full.xml")
        require(focused == lane["focused7"]["junit"] and full == lane["fullPython"]["junit"],
                f"JUnit files changed after testing {name}")
        verify_junit(focused, SEVEN_MANDATORY_CASES)
        verify_junit(full, full["collectedIds"])
        require(compare_recorded_inventory(inventory, "studioPython", full["collectedIds"])["passed"],
                "Unregistered full-suite inventory")
        shell = lane["rustShellGpu"]
        collected = verified_log(directory / "rust-shell-inventory.log", shell["collection"])
        require(rust_inventory(collected)["collectedIds"] == shell["registeredIds"]
                and shell["boundaries"]["passed"] and shell["boundaries"] == boundary_inventory(directory, wheels[name]),
                f"Missing or changed GPU inventory or boundary traces {name}")
        execution = rust_inventory(verified_log(directory / "rust-shell-gpu.log", shell))
        require(all(execution[key] == shell[key] for key in execution)
                and sorted(execution["collectedIds"]) == sorted(shell["registeredIds"])
                and all(status == "ok" for status in execution["statuses"].values())
                and compare_recorded_inventory(inventory, "studioShell", shell["registeredIds"])["passed"],
                f"Stale shell test inventory {name}")
        require(shell["executed"] == len(shell["registeredIds"]) > 0 and not shell["ignored"]
                and shell["pixelCheckPassed"] and shell["inventoryDiff"]["passed"], "Native GPU coverage lost")
    for key in ("public-1.49.0", "public-1.53.1", "frozenUnguardedSeven"):
        negative = summary["historicalNegativeControls"][key]
        require(negative["passed"] and negative["countedInPositiveTargets"] is False, f"Bad negative lane {key}")
    controls = summary["historicalNegativeControls"]
    public = out / "negative-controls"
    limited = controls["public-1.53.1"]
    admission = verified_log(public / "public-1.53.1/shell-admission.log", limited)
    require(rust_inventory(admission)["statuses"] == {LIVE_PROFILE_TEST: "ok"} and limited["exports"]["passed"]
            and limited["exports"] == public_inventory(public / "public-1.53.1", wheels["public-1.53.1"]),
            "Changed public engine output, refusal or admission case")
    verified_log(public / "public-1.49.0/build.log", summary["shellBuild"])
    older = controls["public-1.49.0"]
    log = verified_log(public / "public-1.49.0/engine-check.log", older, 3)
    detail = json.loads(log.split("\n--- STDERR ---\n")[0])["engine"]
    require(detail == older["engine"] and detail["readiness"] == "incompatible"
            and "unrecognized wheel archive digest" in detail["detail"], "Wrong public engine refusal")
    historical = controls["frozenUnguardedSeven"]
    require(sha(public / "historical-unguarded-pytest.log") == historical["sha256"]
            == inventory["sources"]["historicalSevenFailures"]["sha256"]
            and sorted(historical["testIds"]) == sorted(SEVEN_MANDATORY_CASES), "Wrong retained negative cases")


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
    verify_identities(out / "A02", summary["testedShellSha256"], OIDN_VENV_PY)
    freeze = out.with_name(out.name + "-A01")
    frozen = verify_freeze(freeze / "studio", freeze / "engine/engine.json", read(out / "inputs-before.json"))
    for name, (path, expected) in EXPECTED_WHEELS.items():
        require(sha(path) == expected, f"Archive changed after testing {name}")
    resources = {}
    for line in git("lfs", "ls-files", "-l").splitlines():
        digest, mark, name = line.split(" ", 2)
        require(mark == "*" and sha(ROOT / name) == digest, f"Invalid LFS asset {name}")
        resources[name] = digest
    require(len(resources) >= 7, "Missing Studio test rasters")
    locks = read(out / "inputs-before.json")["locks"]
    inputs = [*locks, "scripts/phase-e/e01_recorded_inventory.json",
              "scripts/rev3/merged-contracts.json", "scripts/rev3/merged_contracts.py",
              "scripts/phase-f/defects.json",
              "target/debug/forge3d-studio-shell.exe"]
    files = {f.relative_to(out).as_posix(): sha(f) for f in out.rglob("*")
             if f.is_file() and f.suffix in (".log", ".xml", ".json") and f.name != "verified-inputs.json"}
    write(out / "verified-inputs.json", dict(source=args.revision, lfs=resources, freeze=frozen,
          sourceFingerprint=summary["inputs"]["sourceFingerprint"], treeDigest=summary["inputs"]["treeDigest"],
          inputs={n: sha(ROOT / n) for n in inputs}, profiles=EXPECTED_PROFILES,
          wheels={name: {k: item[k] for k in ("nativePydSha256", "wheelSha256")} for name, item in wheels.items()},
          evidenceTree=hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest(),
          manifests={k: files[k] for k in ("wheel-manifest.json", "e01-summary.json")}))


if __name__ == "__main__":
    main()
