"""Audit Studio reruns and verify retained upstream inputs and outcomes for an identical C07 wheel."""

import argparse
import re
import shutil
import subprocess
import sys
from pathlib import Path
from xml.etree import ElementTree

from f01_revalidate import require
from phase_f_common import REPO, load, sha256_file, source_fingerprint, write

sys.path.insert(0, str(REPO / "scripts/phase-e"))
from e01_inventory import compare_recorded_inventory, load_recorded_inventory, parse_junit_xml, rust_inventory
from e01_matrix import (
    C07_NATIVE_SHA256,
    C07_TEST_SOURCE_REVISION,
    DETERMINISTIC_UPSTREAM_TEST,
    EXPECTED_WHEELS,
    NATIVE_MUTATION_STRESS_TEST,
    PIXEL_TEST,
    SEVEN_MANDATORY_CASES,
)


def upstream(root, register, wheels, inventory):
    entry = next(i for i in register["rows"]["E01"]["evidence"] if i["path"] == "e01-current-accepted.json")
    require(sha256_file(root / entry["path"]) == entry["sha256"], "Changed upstream acceptance receipt")
    retained = load(root / entry["path"])
    engine = retained["upstream"]
    wheel = wheels["c07-candidate"]
    require(
        retained["passed"]
        and engine["revision"] == C07_TEST_SOURCE_REVISION
        and engine["nativeExtensionSha256"] == wheel["nativePydSha256"] == C07_NATIVE_SHA256
        and wheel["wheelSha256"]
        == register["candidate"]["engineWheelSha256"]
        == register["evidenceCandidates"][entry["candidate"]]["engineWheelSha256"],
        "Engine inputs have changed, rerun upstream suites",
    )
    files = {}

    def check(receipt):
        path = Path(receipt["file"]).resolve()
        require(
            path.is_relative_to(root.resolve()) and sha256_file(path) == receipt["sha256"],
            f"Changed upstream evidence {path}",
        )
        files[path.relative_to(root.resolve()).as_posix()] = receipt["sha256"]
        return path

    source = load(root / "e01-upstream-ssd-identity.json")
    checkout = root / "E01-c07-upstream-3990b316"
    require(
        source["cargoMetadataPassed"]
        and source["revision"] == engine["revision"]
        and subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=checkout, text=True).strip()
        == engine["revision"],
        "Unexpected upstream revision",
    )
    status = subprocess.check_output(
        ["git", "--no-optional-locks", "status", "--porcelain"], cwd=checkout, text=True
    ).splitlines()
    require(set(status) <= {f" M {asset}" for asset in source["assets"]}, "Upstream tree changed")
    for asset, details in source["assets"].items():
        path = checkout / asset
        require(
            path.stat().st_size == details["bytes"] and sha256_file(path) == details["sha256"],
            f"Changed LFS fixture {asset}",
        )
    contracts = load(check(engine["contracts"]))
    gates = load(check(engine["gatesAndSourceText"]))
    optional = load(root / "E01-real-xarray-isolated/summary.json")
    require(
        contracts["sourceRevision"] == engine["revision"]
        and contracts["passed"]
        and contracts["wheelNativeSha256"] == C07_NATIVE_SHA256
        and gates["c07InstalledIdentity"]["passed"]
        and gates["deterministicProfile"]["passed"]
        and optional["exitCode"] == 0
        and optional["nativeExtensionSha256"] == C07_NATIVE_SHA256
        and optional["wheelSha256"] == wheel["wheelSha256"],
        "Gate identity mismatch",
    )
    counts = {}
    for key, result in (
        ("upstreamContracts", contracts),
        ("upstreamGates", gates["upstreamGates"]),
        ("upstreamSourceText", gates["upstreamSourceText"]),
    ):
        tests = result["junit"]
        require(
            result["passed"]
            and not tests["errors"]
            and not tests["failed"]
            and compare_recorded_inventory(inventory, key, tests["collectedIds"])["passed"]
            and set(tests["skippedIds"]) == ({optional["testId"]} if key == "upstreamSourceText" else set()),
            f"Missing coverage in {key}",
        )
        counts[key] = tests["passed"] + len(tests["skippedIds"])

    original = check(engine["initialRegression"])
    junit = parse_junit_xml(original)
    failed = {
        name
        for case, name in zip(
            ElementTree.parse(original).findall(".//testcase"), junit["collectedIds"], strict=True
        )
        if case.find("failure") is not None or case.find("error") is not None
    }
    unresolved = failed.copy()
    for ref in engine["retries"]:
        replay = load(check(ref))
        require(
            replay["nativeExtensionSha256"] == C07_NATIVE_SHA256 and replay["source"] == engine["revision"],
            "Unexpected regression replay build",
        )
        (case,) = [v for v in replay["cases"].values() if v["junit"]["collectedIds"] == ref["cases"]]
        require(
            case["passed"]
            and case["exitCode"] == 0
            and case["junit"]["passed"] == len(ref["cases"])
            and set(ref["cases"]) <= unresolved,
            "Invalid upstream retry",
        )
        unresolved.difference_update(ref["cases"])
    deterministic = parse_junit_xml(check(engine["deterministic"]))
    require(
        not unresolved
        and deterministic["collectedIds"] == [DETERMINISTIC_UPSTREAM_TEST]
        and deterministic["passed"] == 1
        and compare_recorded_inventory(
            inventory, "upstreamRegression", junit["collectedIds"] + deterministic["collectedIds"]
        )["passed"]
        and all(
            inventory["recordedSkips"]["upstreamRegression"].get(test) == reason
            for test, reason in junit["skippedIds"].items()
        ),
        "Unresolved upstream test",
    )
    mutation = load(check(engine["nativeStress"]))
    stress = load(root / "E01-upstream-ssd-native/summary.json")["cases"][NATIVE_MUTATION_STRESS_TEST]
    require(
        mutation["mutations"] == 10000
        and stress["exitCode"] == 0
        and stress["passed"]
        and stress["junit"]["collectedIds"] == [NATIVE_MUTATION_STRESS_TEST]
        and stress["junit"]["passed"] == 1,
        "Missing mutation stress",
    )
    for name in ("e01-upstream-ssd-identity.json", "E01-real-xarray-isolated/summary.json"):
        files[name] = sha256_file(root / name)
    return dict(
        reusedForIdenticalEngine=True,
        files=files,
        revision=engine["revision"],
        suites=counts,
        regressionPassed=junit["passed"] + len(failed) + 1,
        regressionRetries=sorted(failed),
        recordedSkips=junit["skippedIds"],
        mutations=mutation["mutations"],
    )


def package_inputs(root, candidate):
    build = root.parent.parent
    inputs = load(build / "packages/source-before.json")
    package = load(build / "packages/provenance.json")
    payload = load(build / "payload-verification.json")
    require(
        inputs["sourceFingerprint"]
        == package["sourceFingerprint"]
        == payload["sourceFingerprint"]
        == candidate["sourceFingerprint"]
        and package["shellSha256"] == candidate["shellSha256"]
        and inputs["head"] == package["head"] == payload["head"]
        and payload["verifiedSourceFiles"] == len(inputs["sources"]),
        "Changed package inputs",
    )
    lfs = {}
    for name, digest in inputs["sources"].items():
        file = REPO / name
        require(
            file.resolve().is_relative_to(REPO.resolve()) and sha256_file(file) == digest, f"Source changed {name}"
        )
        if name.startswith("assets/tif/") and name.endswith(".tif"):
            pointer = subprocess.check_output(["git", "show", "HEAD:" + name], cwd=REPO, text=True)
            require(
                pointer.splitlines()
                == [
                    "version https://git-lfs.github.com/spec/v1",
                    "oid sha256:" + digest,
                    "size " + str(file.stat().st_size),
                ],
                f"LFS mismatch {name}",
            )
            lfs[name] = dict(sha256=digest, bytes=file.stat().st_size)
    require(
        len(lfs) == 7
        and {v["variant"]: v["sha256"] for v in package["installers"]}
        == candidate["installers"]
        == {v["variant"]: v["setupSha256"] for v in payload["variants"]},
        "Missing release inputs",
    )
    for item in package["installers"]:
        require(sha256_file(build / "packages" / item["filename"]) == item["sha256"], "Installer changed")
    ci = REPO / ".github/workflows/studio-tauri.yml"
    commands = [
        "npm test",
        "node --test scripts/vp01/*.test.mjs scripts/vp03/*.test.mjs",
        "cargo test -p studio-core",
        "cargo test -p forge3d-studio-shell --lib",
        'python" -m pytest tests/',
        "scripts/phase-f/transactions/Cargo.toml",
        "scripts/phase-f/f01_admission.mjs",
        "node --experimental-strip-types --test scripts/phase-f/*.test.mjs",
        """studio-venv/bin/python" -m unittest discover -s scripts/phase-f -p 'test_f0*.py'""",
        "cargo test -p studio-core --locked --lib export_volume_checks_caller_capacity_before_rendering",
        "studio/gpu/physical",
    ]
    require(all(line in ci.read_text(encoding="utf-8") for line in commands), "Missing CI suite")
    for file in (
        ci,
        REPO / "Cargo.lock",
        REPO / "package-lock.json",
        REPO / "scripts/phase-f/transactions/Cargo.lock",
    ):
        dest = root / "inputs" / file.relative_to(REPO)
        dest.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(file, dest)
    logs = [
        build / ("build2.log" if (build / "build2.log").is_file() else "build.log"),
        *sorted((root / "gates").glob("*.log")),
        *sorted((root / "lanes").glob("*/*.log")),
        *sorted((root / "negative-controls").glob("*/*.log")),
    ]
    transcript = {}
    for file in logs:
        lines = file.read_text(encoding="utf-8-sig", errors="replace").splitlines()
        transcript[file.relative_to(build).as_posix()] = dict(
            sha256=sha256_file(file),
            notices=[line for line in lines if re.search(r"warning|\(!\)|\bskipped\b|\bignored\b", line, re.I)],
        )
    write(
        root / "inputs/qualification.json",
        dict(
            candidate=candidate,
            lfs=lfs,
            logs=transcript,
            sources=len(inputs["sources"]),
            ciCommands=commands,
            ciWorkflow=sha256_file(ci),
            execution="Local Windows reference host. No hosted CI result claimed.",
        ),
    )


def studio(root, register, wheels, inventory):
    raw = load(root / "e01-summary.json")
    require(
        raw["wheels"] == wheels and source_fingerprint() == register["candidate"]["sourceFingerprint"],
        "Candidate changed",
    )
    require(
        set(raw["studioGates"])
        >= {
            "npm-check",
            "npm-test",
            "npm-build",
            "studio-core",
            "cargo-fmt",
            "cargo-clippy",
            "git-diff-check",
            "vp01-vp03-unit",
        }
        and all(s["passed"] and s["exitCode"] == 0 for s in raw["studioGates"].values()),
        "Failed build, lint or test gate",
    )
    require(
        "a_ten_thousand_object_scene_still_evaluates ... ok"
        in (root / "gates/studio-core.log").read_text(encoding="utf-8-sig"),
        "Missing stress test",
    )
    results = {}
    for key in ("c07-candidate", "pinned-control-98040910"):
        lane = raw["supportedTargets"][key]
        folder = root / "lanes" / key
        require(
            lane["identity"]["passed"]
            and lane["focused7"]["passed"]
            and lane["identity"]["engine"]["nativeSha256"] == wheels[key]["nativePydSha256"],
            f"Failed identity or focused suite on {key}",
        )
        focused = parse_junit_xml(folder / "focused.xml")
        require(
            set(focused["collectedIds"]) == set(SEVEN_MANDATORY_CASES)
            and focused["collected"] == focused["passed"] == 7,
            "Focused inventory mismatch",
        )
        full = parse_junit_xml(folder / "full.xml")
        original = lane["fullPython"]
        diff = compare_recorded_inventory(inventory, "studioPython", full["collectedIds"])
        expected_python = set(inventory["suites"]["studioPython"]) | set(inventory["changes"]["studioPython"])
        require(
            original["exitCode"] == 0
            and full == original["junit"]
            and full["collected"] == full["passed"]
            and original["rev3InventoryDiff"]["passed"]
            and diff["passed"]
            and not diff["missing"]
            and not original["inventoryDiff"]["missing"]
            and set(original["inventoryDiff"]["unexplainedAdded"]) <= set(diff["explanations"])
            and len(full["collectedIds"]) == len(expected_python)
            and set(full["collectedIds"]) == expected_python,
            f"Unresolved Python tests on {key}",
        )
        rust = lane["rustShellGpu"]
        actual = rust_inventory((folder / "rust-shell-gpu.log").read_text(encoding="utf-8-sig"))
        expected_shell = set(inventory["suites"]["studioShell"]) | set(inventory["changes"]["studioShell"])
        require(
            rust["passed"]
            and actual["statuses"][PIXEL_TEST] == "ok"
            and actual["executed"] == len(expected_shell)
            and set(actual["statuses"]) == expected_shell
            and not any(actual[key] for key in ("failed", "ignored", "filtered"))
            and all(v == "ok" for v in actual["statuses"].values())
            and set(actual["statuses"]) == set(rust["registeredIds"])
            and len(rust["boundaryTraceCounts"]) == 9
            and all(len(load(folder / "D04" / trace)) == 7 for trace in rust["boundaryTraceCounts"]),
            f"Failed GPU guard on {key}",
        )
        results[key] = dict(
            python=full["passed"],
            shell=actual["executed"],
            focused=focused["passed"],
            inventory=diff,
            nativeBoundaries=rust["boundaryTraceCounts"],
        )
    negative = raw["historicalNegativeControls"]
    require(
        set(negative) == {"public-1.49.0", "public-1.53.1", "frozenUnguardedSeven"}
        and all(item["passed"] for item in negative.values()),
        "Negative controls failed",
    )
    public = load(root / "negative-controls/public-1.53.1/public-exports.json")
    expected = dict(
        denoise="capability_unsupported",
        depth="aov_unavailable",
        hdri="capability_unsupported",
        ibl_off="capability_unsupported",
        mesh="capability_unsupported",
        plate="plate_depth_unavailable",
    )
    require(
        public["engine"]["wheelSha256"] == wheels["public-1.53.1"]["wheelSha256"]
        and set(public["refusals"]) == set(expected)
        and set(public["stills"]) == {"swiss", "bryce"}
        and all(r["code"] == expected[k] and not r["outputFiles"] for k, r in public["refusals"].items()),
        "Unexpected public wheel behavior",
    )
    for item in public["stills"].values():
        (image,) = [Path(p) for p in item["receipt"]["publishedFiles"] if Path(p).suffix.lower() == ".png"]
        require(sha256_file(image) == item["pngSha256"], "Public export changed")
    return results


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("register", "prior", "run"):
        parser.add_argument("--" + key, type=Path, required=True)
    parser.add_argument("--upstream-only", action="store_true")
    args = parser.parse_args()
    base = load(args.register)
    manifest = load(args.run / "wheel-manifest.json")
    for lane, (_, digest) in EXPECTED_WHEELS.items():
        require(
            manifest[lane]["verified"]
            and sha256_file(Path(manifest[lane]["wheelPath"])) == manifest[lane]["wheelSha256"] == digest,
            f"Changed {lane} bytes",
        )
    baseline = load_recorded_inventory()
    verified = upstream(args.prior, base, manifest, baseline)
    write(args.run / "upstream-verified.json", verified)
    if not args.upstream_only:
        lanes = studio(args.run, base, manifest, baseline)
        package_inputs(args.run, base["candidate"])
        write(
            args.run / "reconciled.json",
            dict(
                studio=lanes,
                upstream=verified,
                passed=True,
                candidate=base["candidate"],
                rawSha256=sha256_file(args.run / "e01-summary.json"),
                inventorySha256=sha256_file(REPO / "scripts/phase-e/e01_recorded_inventory.json"),
            ),
        )
