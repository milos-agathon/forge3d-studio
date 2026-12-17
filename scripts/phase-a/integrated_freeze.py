"""A01. Freeze integrated Studio inputs before compiling and bind both extracted payloads.

Run "engine" once per set of Git objects, "studio" on every candidate, and
"payloads" after the two packages are extracted. Preserve each output folder.
The historical Phase A runner and evidence remain independent.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import sys
import tempfile
from datetime import datetime, timezone

import a01_freeze as a

ROOT = Path(__file__).resolve().parents[2]
LOCKS = (
    "Cargo.lock", "package-lock.json", "scripts/phase-f/transactions/Cargo.lock",
    "scripts/phase-e/native-mouse-windows.txt",
)


def require(ok, message):
    if not ok:
        raise ValueError(message)


def write(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("x", encoding="utf-8") as stream:
        json.dump(value, stream, indent=2, ensure_ascii=False)
        stream.write("\n")


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def source_state(repo):
    status = a.parse_git_status(repo)
    return {
        "head": a.git_text(repo, "rev-parse", "HEAD"),
        "branch": a.git_text(repo, "branch", "--show-current"),
        "diffSha256": a.sha256_bytes(a.git_bytes(repo, "diff", "--binary", "HEAD")),
        "indexSha256": a.sha256_bytes(a.git_bytes(repo, "diff", "--cached", "--binary", "HEAD")),
        "status": status,
    }


def studio_inputs(repo=ROOT):
    """Match the packager's captured bytes, plus the test and workflow inputs."""
    status = source_state(repo)
    inputs = a.hash_tree_entries(repo, a.collect_studio_paths(repo, a.STUDIO_BUILD_SCOPES))
    audit = a.hash_tree_entries(repo, a.collect_studio_paths(repo, a.STUDIO_AUDIT_EXTRA_SCOPES))
    lfs = a.collect_lfs_inventory(repo)
    require(len(lfs) >= 7 and all(obj["matchesOid"] and obj["checkedOutMarker"] == "*" for obj in lfs.values()),
            "Missing Studio LFS object or unresolved pointer")
    runtime = a.locked_runtime(repo, inputs)
    all_inputs = {**audit, **inputs}
    untracked = {p: all_inputs[p] for p in status["status"]["untracked"] if p in all_inputs}
    return {
        **status, "sourceFingerprint": a.compute_source_fingerprint(inputs),
        "treeDigest": a.compute_tree_digest(inputs, audit, lfs),
        "locks": {name: a.sha256_file(repo / name) for name in LOCKS},
        "runtimeTarball": runtime,
        "untrackedBuildInputs": untracked, "deletedPaths": status["status"]["deleted"],
        "lfsObjects": lfs, "buildSources": inputs, "auditSources": audit,
    }


def archive_locks(repo, out, capture):
    for name in LOCKS:
        path = out / "locks" / name
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("xb") as dest:
            dest.write((repo / name).read_bytes())
        require(a.sha256_file(path) == capture["locks"][name], f"Changed lock {name}")


def engine_inputs(repo, out, commits):
    """Reconstruct every tracked engine file independently from each named Git revision."""
    repo = repo.resolve()
    before = source_state(repo)
    result = {}
    out.mkdir(parents=True, exist_ok=False)
    for name, revision in commits.items():
        print(f"Restoring {name} {revision}", flush=True)
        require(a.git_text(repo, "rev-parse", revision + "^{commit}") == revision, "Missing engine revision")
        summary, lfs = a.restore_and_verify_full_engine_snapshots(repo, revision, out, name)
        write(out / f"{name}.json", {"verification": summary, "lfs": lfs})
        require(summary["zeroUnexpectedChanges"], f"{name} changed during restoration")
        result[name] = {**summary, "manifestSha256": a.sha256_file(out / f"{name}.json")}
    after = source_state(repo)
    # An active checkout may move during the archive. Keep both observations.
    # Only the named immutable Git objects above feed the engine lanes.
    write(out / "engine.json", {"existingCheckoutBefore": before, "existingCheckoutAfter": after,
                                "observationsMatch": before == after, "revisions": result})


def verify_revisions(engine_file, commits):
    result = read(engine_file)["revisions"]
    require(set(result) == set(commits), "Wrong engine snapshot set")
    for name, commit in commits.items():
        row = result[name]
        path = engine_file.with_name(name + ".json")
        require(row["commit"] == commit and row["zeroUnexpectedChanges"] and a.sha256_file(path) == row["manifestSha256"]
                and read(path)["verification"] == {k: v for k, v in row.items() if k != "manifestSha256"},
                f"Stale engine receipt for {name}")
    return result


def tamper_checks(root, manifest):
    source = "src-tauri/src/forge3d.rs"
    lfs_name, info = next(iter(manifest["studio"]["lfsObjects"].items()))
    pointer = a.LFS_POINTER_PREFIX + f"oid sha256:{info['oid']}\nsize {info['bytes']}\n".encode()
    controls = []
    for rel, kind in [(source, "source_sha256_mismatch"), (lfs_name, "lfs_pointer_detected")]:
        target = root / rel
        original = target.read_bytes()
        try:
            target.write_bytes(pointer if rel == lfs_name else bytes([original[0] ^ 1]) + original[1:])
            result = a.verify_tree_against_manifest(root, manifest)
            require(not result["ok"] and any(f["kind"] == kind and f["path"] == rel for f in result["failures"]),
                    f"Precompile guard accepted {rel}")
        finally:
            target.write_bytes(original)
        restored = a.verify_tree_against_manifest(root, manifest)
        require(restored["ok"], "Disposable copy did not recover")
        controls.append({"path": rel, "expected": kind, "verification": result, "restored": restored})
    return controls


def integrated_inputs(repo, out, engine_file, commits, wheels, python_exe):
    out.mkdir(parents=True, exist_ok=False)
    studio = studio_inputs(repo)
    archive_locks(repo, out, studio)
    engine = verify_revisions(engine_file, commits)
    packages = {}
    for key, (path, expected) in wheels.items():
        require(a.sha256_file(path) == expected, f"Wrong engine archive {key}")
        packages[key] = a.inspect_wheel(path, expected)
        info = packages[key]
        require(info["nativeExtension"] and info["recordEntriesVerified"] and not info["recordMismatches"],
                f"Invalid wheel contents for {key}")
    manifest = {"schema": 2, "createdUtc": datetime.now(timezone.utc).isoformat(),
                "studio": studio, "engine": engine, "engineReceiptSha256": a.sha256_file(engine_file),
                "host": a.collect_host_info(python_exe), "wheels": packages}
    write(out / "inputs.json", manifest)
    restored = []
    for index in range(2):
        with tempfile.TemporaryDirectory(dir=out, prefix="restore-") as tmp:
            snapshot = Path(tmp) / "studio"
            a.restore_isolated_studio_snapshot(repo, snapshot, studio["buildSources"], studio["auditSources"],
                                               studio["lfsObjects"])
            result = a.verify_tree_against_manifest(snapshot, manifest)
            restored.append(result)
            require(result["ok"], "Restored Studio inputs changed")
            if index == 1:
                write(out / "mismatches.json", tamper_checks(snapshot, manifest))
    unchanged = studio_inputs(repo) == studio
    write(out / "tree-digests.json", {"snapshots": restored, "zeroUnexpectedChanges": unchanged,
                                      "inputsSha256": a.sha256_file(out / "inputs.json")})
    require(unchanged, "Studio inputs changed during capture")
    print(f"Frozen {studio['sourceFingerprint']}")


def payloads(out, provenance, extracted, unbundled):
    manifest = read(out / "inputs.json")
    trees = read(out / "tree-digests.json")
    studio = manifest["studio"]
    require(trees["inputsSha256"] == a.sha256_file(out / "inputs.json") and trees["zeroUnexpectedChanges"]
            and studio_inputs() == studio, "Source or manifest changed after freeze")
    check = a.verify_shell_and_nsis_marker(provenance, extracted, "integrated", unbundled)
    same = check["manifestHead"] == studio["head"] and check["manifestSourceFingerprint"] == studio["sourceFingerprint"]
    check.update(inputsSha256=trees["inputsSha256"], packagingInputsMatch=same,
                 provenanceSha256=a.sha256_file(provenance / "provenance.json"))
    check["ok"] = (check["ok"] and same and unbundled.is_file()
                   and a.sha256_file(unbundled) == check["manifestUnbundledShellSha256"])
    write(out / "shell-manifest-check.json", check)
    require(check["ok"], "Extracted payload differs from the frozen build")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    modes = parser.add_subparsers(dest="step", required=True)
    engine = modes.add_parser("engine")
    engine.add_argument("--engine-repo", type=Path, required=True)
    studio = modes.add_parser("studio")
    studio.add_argument("--engine-receipt", type=Path, required=True)
    studio.add_argument("--python-exe", type=Path, required=True)
    shells = modes.add_parser("payloads")
    for path in ("provenance", "extracted", "unbundled"):
        shells.add_argument("--" + path, type=Path, required=True)
    for command in (engine, studio, shells):
        command.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    sys.path.insert(0, str(ROOT / "scripts/phase-e"))
    from e01_matrix import EXPECTED_WHEELS, C07_TEST_SOURCE_REVISION
    commits = {"control": a.ENGINE_CONTROL_COMMIT, "upstream": a.ENGINE_UPSTREAM_COMMIT,
               "candidate": C07_TEST_SOURCE_REVISION, "merged": read(ROOT / "scripts/rev3/merged-contracts.json")["source"]}
    if args.step == "engine":
        engine_inputs(args.engine_repo, args.out, commits)
    elif args.step == "studio":
        integrated_inputs(ROOT, args.out, args.engine_receipt, commits, EXPECTED_WHEELS, args.python_exe)
    else:
        payloads(args.out, args.provenance, args.extracted, args.unbundled)


if __name__ == "__main__":
    main()
