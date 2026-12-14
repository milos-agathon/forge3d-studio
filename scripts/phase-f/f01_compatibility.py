"""Audit Studio reruns and verify exact C07 upstream qualification evidence."""

import argparse
from datetime import datetime
import math
import re
import shutil
import subprocess
import sys
from pathlib import Path
from xml.etree import ElementTree

from f01_revalidate import require
from phase_f_common import IDENTITY_FIELDS, REPO, load, sha256_file, source_fingerprint, write

sys.path.insert(0, str(REPO / "scripts/phase-e"))
from e01_inventory import compare_recorded_inventory, load_recorded_inventory, parse_junit_xml, rust_inventory
from e01_matrix import (
    C07_LFS_FIXTURES,
    C07_NATIVE_SHA256,
    CANDIDATE_CLEAN_ENV_PY,
    C07_TEST_SOURCE_REVISION,
    DETERMINISTIC_UPSTREAM_TEST,
    EXPECTED_WHEELS,
    NATIVE_MUTATION_STRESS_TEST,
    PIXEL_TEST,
    SCENE_PACING_TESTS,
    SEVEN_MANDATORY_CASES,
)


RECORDED_INVENTORY = REPO / "scripts/phase-e/e01_recorded_inventory.json"
HISTORICAL_C07_WHEEL_SHA256 = "0fb1c6277dffa33381e84f2be58897c0a3792b1a5a3c328079bfba2341f9389b"
HISTORICAL_C07_NATIVE_SHA256 = "26333f2001cd03fe0e1899335f3fc9be8c83c838d62f2599cd6b6f6fa3aee268"
HISTORICAL_C07_TEST_SOURCE_REVISION = "3990b31613bfdfa582ec42f2208931b2f141e7c8"


def upstream(root, register, wheels, inventory):
    entry = next(i for i in register["rows"]["E01"]["evidence"] if i["path"] == "e01-current-accepted.json")
    require(sha256_file(root / entry["path"]) == entry["sha256"], "Changed upstream acceptance receipt")
    retained = load(root / entry["path"])
    engine = retained["upstream"]
    wheel = wheels["c07-candidate"]
    require(
        retained["passed"]
        and engine["revision"] == HISTORICAL_C07_TEST_SOURCE_REVISION
        and engine["nativeExtensionSha256"] == wheel["nativePydSha256"] == HISTORICAL_C07_NATIVE_SHA256
        and wheel["wheelSha256"]
        == HISTORICAL_C07_WHEEL_SHA256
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
        and contracts["wheelNativeSha256"] == HISTORICAL_C07_NATIVE_SHA256
        and gates["c07InstalledIdentity"]["passed"]
        and gates["deterministicProfile"]["passed"]
        and optional["exitCode"] == 0
        and optional["nativeExtensionSha256"] == HISTORICAL_C07_NATIVE_SHA256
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
            replay["nativeExtensionSha256"] == HISTORICAL_C07_NATIVE_SHA256 and replay["source"] == engine["revision"],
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


UPSTREAM_SUITES = ("upstreamContracts", "upstreamGates", "upstreamSourceText", "upstreamRegression")
XARRAY_TESTS = (
    "tests/test_dask_stub.py::test_local_dask_stub_exports_xarray_compat_surface",
    "tests/test_dask_stub.py::test_real_xarray_dataset_creation_works_with_local_dask_stub",
)
CURRENT_RECEIPT = "e01-final3-upstream.json"
IDENTITY_PROGRAM = (
    "import forge3d._forge3d as native, hashlib, pathlib; p = pathlib.Path(native.__file__); "
    "print(hashlib.sha256(p.read_bytes()).hexdigest()); print(p)"
)


def checked_source(source, recorded):
    require(
        recorded["passed"] is True
        and recorded["revision"] == recorded["expectedRevision"] == C07_TEST_SOURCE_REVISION
        and set(recorded["verifiedFixtures"]) == set(C07_LFS_FIXTURES),
        "Incomplete C07 source receipt",
    )

    def git(*args):
        return subprocess.check_output(
            ["git", "--no-optional-locks", *args], cwd=source, text=True, timeout=30
        ).splitlines()

    require(
        git("rev-parse", "HEAD") == [C07_TEST_SOURCE_REVISION]
        and set(git("status", "--porcelain")) <= {f" M {name}" for name in C07_LFS_FIXTURES},
        "C07 source revision or tracked inputs changed",
    )
    for name, info in recorded["verifiedFixtures"].items():
        fixture = (source / name).resolve()
        require(fixture.is_relative_to(source) and fixture.stat().st_size == info["bytes"]
                and sha256_file(fixture) == info["sha256"]
                and git("show", f"HEAD:{name}") == [
                    "version https://git-lfs.github.com/spec/v1",
                    "oid sha256:" + info["sha256"], "size " + str(info["bytes"]),
                ], f"Changed C07 LFS input {name}")


def exact_execution(junit, expected, skipped):
    observed = junit["collectedIds"]
    require(
        set(observed) == set(expected)
        and len(observed) == len(set(observed)) == junit["collected"]
        and not junit["errors"] and not junit["failed"]
        and junit["skipped"] == len(junit["skippedIds"])
        and junit["passed"] + junit["skipped"] == junit["collected"]
        and junit["skippedIds"].keys() <= skipped.keys()
        and all(skipped[name] == reason for name, reason in junit["skippedIds"].items()),
        "Unresolved, duplicated, or unregistered upstream tests",
    )


def current_upstream(root, register, wheels, inventory):
    root = root.resolve()
    entries = [item for item in register["rows"]["E01"]["evidence"] if Path(item["path"]).name == CURRENT_RECEIPT]
    require(len(entries) == 1, "Register must pin one fresh final3 upstream receipt")
    entry = entries[0]
    candidate = register["candidate"]
    identity = register["evidenceCandidates"][entry["candidate"]]
    require(
        entry["candidate"] != "phase-e-current"
        and not identity.get("historical", False)
        and all(identity.get(field) == candidate[field] for field in IDENTITY_FIELDS)
        and candidate["engineWheelSha256"] == EXPECTED_WHEELS["c07-candidate"][1],
        "The fresh upstream receipt must name the current final3 candidate",
    )
    receipt = (root / entry["path"]).resolve()
    require(receipt.is_relative_to(root) and receipt.relative_to(root).as_posix() == entry["path"]
            and sha256_file(receipt) == entry["sha256"],
            "Changed fresh final3 upstream receipt")
    config = load(receipt)
    wheel = wheels["c07-candidate"]
    require(
        config["schema"] == 1 and config["inventorySha256"] == sha256_file(RECORDED_INVENTORY)
        and sha256_file(Path(wheel["wheelPath"])) == wheel["wheelSha256"] == candidate["engineWheelSha256"]
        and wheel["verified"] is True and wheel["nativePydSha256"] == C07_NATIVE_SHA256,
        "Upstream inventory or final3 wheel changed",
    )
    files = {entry["path"]: entry["sha256"]}

    def checked(path):
        path = (root / path).resolve()
        require(path.is_relative_to(root), f"Upstream evidence escapes its root: {path}")
        key = path.relative_to(root).as_posix()
        require(path.is_file() and sha256_file(path) == config["files"].get(key),
                f"Missing or changed upstream artifact: {key}")
        files[key] = config["files"][key]
        return path

    summary_path = checked(config["e01Summary"])
    require(summary_path.name == "e01-summary.json", "Expected the original E01 summary")
    summary = load(summary_path)
    base = summary_path.parent / "upstream-engine"
    require(
        summary["requirement"] == "E01"
        and summary["recordedInventorySources"] == inventory["sources"]
        and summary["wheels"] == load(checked(summary_path.with_name("wheel-manifest.json")))
        and summary["wheels"] == wheels
        and summary["machine"]["gpu"].split(",")[0] == candidate["host"],
        "E01 summary has different wheels, host or inventory sources",
    )
    engine = summary["upstreamEngine"]
    recorded = load(checked(base / "test-source.json"))
    source = Path(recorded["path"]).resolve()
    require(
        engine["recordedSource"] == recorded
        and checked(base / "test-source.log").read_text(encoding="utf-8").splitlines() == [C07_TEST_SOURCE_REVISION]
        and set(checked(base / "test-source-status.log").read_text(encoding="utf-8").splitlines())
            <= {f" M {name}" for name in C07_LFS_FIXTURES},
        "Raw C07 source identity differs from its summary",
    )
    checked_source(source, recorded)

    def verify_run(name, log, command, cwd):
        run = engine[name]
        output = checked(base / log)
        require(
            run["passed"] is True and run["exitCode"] == 0
            and Path(run["cwd"]).resolve() == cwd.resolve()
            and Path(run["log"]).resolve() == output
            and run["cmd"] == command
            and datetime.fromisoformat(run["startedUtc"]) < datetime.fromisoformat(run["finishedUtc"]),
            f"Wrong command, working directory, timing or result for {name}",
        )
        return output

    installed = engine["c07InstalledIdentity"]
    python = Path(installed["cmd"][0]).resolve()
    require(
        python == CANDIDATE_CLEAN_ENV_PY.resolve() and sha256_file(python) == config["upstreamPythonSha256"],
        "Unexpected final3 qualification interpreter",
    )
    identity_log = verify_run("c07InstalledIdentity", "wheel-identity.log",
                              [installed["cmd"][0], "-c", IDENTITY_PROGRAM], base)
    native_sha, native_path = identity_log.read_text(encoding="utf-8").splitlines()
    native = Path(native_path).resolve()
    require(
        native == (python.parent.parent / "Lib/site-packages/forge3d/_forge3d.pyd").resolve()
        and native_sha == sha256_file(native) == C07_NATIVE_SHA256,
        "Wrong installed native module",
    )
    prefix = [installed["cmd"][0], "-m", "pytest", "-q", "-rA", "-p", "no:cacheprovider"]

    def recorded_junit(name, stem, command):
        verify_run(name, f"{stem}.log", command, source)
        result = parse_junit_xml(checked(base / f"{stem}.xml"))
        require(result == engine[name]["junit"], f"Raw JUnit differs from {name} summary")
        return result

    determinism = recorded_junit("deterministicProfile", "deterministic-profile", [
        *prefix, f"--basetemp={base / 'deterministic-profile'}", f"--junitxml={base / 'deterministic-profile.xml'}",
        DETERMINISTIC_UPSTREAM_TEST,
    ])
    require(engine["deterministicProfile"]["environment"] == {"FORGE3D_DETERMINISTIC": "1"},
            "Missing actual deterministic profile")
    exact_execution(determinism, [DETERMINISTIC_UPSTREAM_TEST], {})

    scene_arg = engine["scenePacing"]["cmd"][len(prefix) + 1]
    require(scene_arg.startswith("--basetemp="), "Missing independent scene pacing scratch")
    scratch = Path(scene_arg.split("=", 1)[1])
    require(scratch.is_absolute() and scratch.name == "scene"
            and scratch.parent.name.startswith("studio-e01-scene-") and not scratch.is_relative_to(source),
            "Scene pacing did not use independent temporary scratch")
    pacing = recorded_junit("scenePacing", "scene-pacing", [
        *prefix, "-s", scene_arg, f"--junitxml={base / 'scene-pacing.xml'}", *SCENE_PACING_TESTS,
    ])
    exact_execution(pacing, SCENE_PACING_TESTS, {})
    scene = verify_scene_pacing(base / "scene-pacing", checked, candidate["host"])

    stress = recorded_junit("nativeMutationStress", "native-mutation-stress", [
        *prefix, "-s", f"--junitxml={base / 'native-mutation-stress.xml'}",
        f"--basetemp={base / 'native-mutation-stress'}", NATIVE_MUTATION_STRESS_TEST,
    ])
    exact_execution(stress, [NATIVE_MUTATION_STRESS_TEST], {})
    mutation = load(checked(base / "native-mutation-stress.json"))
    require(Path(engine["nativeMutationStress"]["receipt"]).resolve() == base / "native-mutation-stress.json"
            and mutation["mutations"] == 10_000 and physical_adapter(mutation["adapter"], candidate["host"]),
            "Native stress receipt did not record 10,000 mutations on the qualification adapter")

    companions = [DETERMINISTIC_UPSTREAM_TEST, *SCENE_PACING_TESTS]
    isolated = [DETERMINISTIC_UPSTREAM_TEST, NATIVE_MUTATION_STRESS_TEST, *SCENE_PACING_TESTS]
    counts = {}
    for key in UPSTREAM_SUITES:
        baseline = inventory["suites"][key]
        selection = [f"--deselect={test}" for test in isolated] if key == "upstreamRegression" else []
        report = recorded_junit(key, key, [
            *prefix, f"--junitxml={base / f'{key}.xml'}", f"--basetemp={base / key}", *selection,
            *sorted({test.split("::")[0] for test in baseline}),
        ])
        join = companions if selection else []
        combined = report["collectedIds"] + join
        diff = compare_recorded_inventory(inventory, key, combined)
        require(
            engine[key]["separatelyExecuted"] == join and not engine[key]["unexplainedSkips"]
            and engine[key]["inventoryDiff"] == diff and diff["passed"] and not diff["missing"]
            and len(combined) == len(set(combined))
            and (not selection or not set(report["collectedIds"]).intersection(isolated)),
            f"Missing, duplicate or unproven tests in {key}",
        )
        exact_execution(report, (set(baseline) | set(diff["added"])) - set(join),
                        inventory.get("recordedSkips", {}).get(key, {}))
        counts[key] = {"passed": report["passed"] + len(join), "skipped": report["skippedIds"]}
    require(
        NATIVE_MUTATION_STRESS_TEST in inventory["changes"]["upstreamRegression"]
        and inventory["recordedSkips"]["upstreamSourceText"].get(XARRAY_TESTS[1])
            == counts["upstreamSourceText"]["skipped"].get(XARRAY_TESTS[1]),
        "Split xarray or mutation test is not bound to the recorded inventory",
    )
    xarray_run = checked(config["xarrayRun"])
    xarray_xml = checked(config["xarrayXml"])
    xarray_log = checked(config["xarrayLog"])
    verify_xarray(xarray_run, xarray_xml, xarray_log, source, candidate, wheel, summary)
    require(set(files) - {entry["path"]} == set(config["files"]), "Unexpected or unused upstream file pins")
    return dict(
        reusedForIdenticalEngine=False, evidenceCandidate=entry["candidate"], evidenceRoot=entry["root"],
        files=files, revision=recorded["revision"], suites=counts, mutations=mutation["mutations"],
        regressionPassed=counts["upstreamRegression"]["passed"] + 1, regressionRetries=[],
        recordedSkips=counts["upstreamRegression"]["skipped"], xarrayTests=list(XARRAY_TESTS), scenePacing=scene,
    )


def physical_adapter(adapter, host):
    return adapter["status"] == "ok" and adapter["name"] == host and adapter["backend"].casefold() == "vulkan" \
        and adapter["device_type"].casefold() == "discretegpu" and adapter["software_fallback"] is False


def verify_scene_pacing(folder, checked, host):
    public_path, = folder.glob("*/public-scene-600.json")
    fresh_path, = folder.glob("*/fresh-process-600.json")
    public, fresh = load(checked(public_path)), load(checked(fresh_path))
    phases = fresh["phases"]
    native_calls = {"original": 600, "incremental": 0, "cold": 600}
    predicted = {(-1, "label.compile"), (250, "label.composite"), (250, "frame.output")}
    require(public["matching_frames"] == fresh["matching_frames"] == 600
            and public["native_calls"] == {key: phase["native_calls"] for key, phase in phases.items()} == native_calls
            and all(set(map(tuple, values)) == predicted for values in (
                public["predicted"], public["observed"], phases["incremental"]["predicted"],
                phases["incremental"]["observed"]))
            and physical_adapter(public["adapter"], host)
            and all(physical_adapter(phase["adapter"], host) for phase in phases.values())
            and all(math.isfinite(data[key]) and data[key] > 0
                    for data in (public, fresh) for key in ("incremental_seconds", "cold_seconds"))
            and public["cold_seconds"] >= 20.0 * public["incremental_seconds"]
            and fresh["cold_seconds"] >= 10.0 * fresh["incremental_seconds"]
            and fresh["metric"] == "SequenceResult.elapsed_seconds"
            and all(math.isclose(data["speedup"], data["cold_seconds"] / data["incremental_seconds"])
                    for data in (public, fresh)),
            "Scene pacing did not meet the recorded physical 600-frame contract")
    return {"frames": 600, "publicSpeedup": public["speedup"], "freshProcessSpeedup": fresh["speedup"]}


def verify_xarray(run_path, xml, log, source, candidate, wheel, summary):
    run = load(run_path)
    env = run["env"]
    command = run["command"]
    python = Path(command[0]).resolve()
    extracted = Path(env["PYTHONPATH"]).resolve()
    require(
        len(command) == 10 and command[1:6] == ["-m", "pytest", "-q", "-p", "no:cacheprovider"]
        and all(command[i].startswith(flag) and Path(command[i].split("=", 1)[1]).resolve() == path
                for i, flag, path in ((6, "--basetemp=", run_path.parent / "temp"), (7, "--junitxml=", xml)))
        and command[8] == "-rA" and Path(command[9]).resolve() == source / "tests/test_dask_stub.py"
        and Path(env["FORGE3D_STUDIO_PYTHON"]).resolve() == python
        and sha256_file(python) == candidate["runtime"]
        and Path(env["FORGE3D_STUDIO_C07_TEST_SOURCE"]).resolve() == source
        and env["PYTHONNOUSERSITE"] == env["FORGE3D_NO_BOOTSTRAP"] == "1"
        and Path(env["FORGE3D_VERIFY_WHEEL"]).resolve() == Path(wheel["wheelPath"]).resolve()
        and sha256_file(extracted / "forge3d/_forge3d.pyd") == C07_NATIVE_SHA256
        and run["wheel"] == wheel["wheelSha256"] and run["sourceSha"] == summary["machine"]["studioHead"]
        and run["check"] == "6.1" and run["exitCode"] == 0 and run["logSha256"] == sha256_file(log)
        and datetime.fromisoformat(run["start"]) < datetime.fromisoformat(run["end"]),
        "Real xarray run did not use the exact C07 fixture, command, wheel or interpreter",
    )
    exact_execution(parse_junit_xml(xml), XARRAY_TESTS, {})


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
    for key in ("register", "run"):
        parser.add_argument("--" + key, type=Path, required=True)
    evidence = parser.add_mutually_exclusive_group(required=True)
    evidence.add_argument("--prior", type=Path, help="Retained final2 upstream evidence root")
    evidence.add_argument("--current-upstream", type=Path, help="Registered fresh final3 upstream evidence root")
    parser.add_argument("--upstream-only", action="store_true")
    args = parser.parse_args()
    base = load(args.register)
    manifest = load(args.run / "wheel-manifest.json")
    for lane, (_, digest) in EXPECTED_WHEELS.items():
        if lane == "c07-candidate" and args.prior:
            digest = HISTORICAL_C07_WHEEL_SHA256
        require(
            manifest[lane]["verified"]
            and sha256_file(Path(manifest[lane]["wheelPath"])) == manifest[lane]["wheelSha256"] == digest,
            f"Changed {lane} bytes",
        )
    baseline = load_recorded_inventory()
    verified = (upstream(args.prior, base, manifest, baseline) if args.prior
                else current_upstream(args.current_upstream, base, manifest, baseline))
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
