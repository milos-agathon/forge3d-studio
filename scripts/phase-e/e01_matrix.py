"""Run the Phase E compatibility matrix and retain executed test inventories."""

from __future__ import annotations

import argparse
import json
import os
import platform
import re
import runpy
import shutil
import subprocess
import sys
import tempfile
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from e01_inventory import (
    compare_recorded_inventory,
    diff_test_inventory,
    load_recorded_inventory,
    log_disclosures,
    node_execution,
    npm_inventory,
    parse_junit_xml,
    rust_inventory,
    sha256_file,
)

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / "scripts/phase-a"))
try:
    from integrated_freeze import archive_locks, studio_inputs
finally:
    sys.path.pop(0)

MAIN_REPO = REPO.parents[1] if REPO.parent.name == ".worktrees" else REPO
MAIN_REPO = Path(os.environ.get("FORGE3D_STUDIO_QUALIFICATION_ROOT", MAIN_REPO)).resolve()
REV3_EVIDENCE = (
    MAIN_REPO / "output" / "playwright" / "anvil-peak" / "rev3" / "qualification-20261207T170938732Z"
)

EXPECTED_WHEELS = {
    "c07-candidate": (
        Path(r"D:\forge3d\cache\phase-c-envs\wheels\c07r2\forge3d-1.53.1-cp310-abi3-win_amd64.whl"),
        "56a81fd4f90fc0293f6a8f7691050b3a451576eac8e94f34b218325993791dbb",
    ),
    "pinned-control-98040910": (
        MAIN_REPO / ".worktrees" / "review-wheels-98040910" / "forge3d-1.49.0-cp310-abi3-win_amd64.whl",
        "546a9f2f03054024e0a2eaa990a13333d051dd9682358be9b085ba36ab6eefc5",
    ),
    "public-1.53.1": (
        REV3_EVIDENCE / "forge3d-1.53.1" / "forge3d-1.53.1-cp310-abi3-win_amd64.whl",
        "b250fb266f7e4015df1dd5c8402761bdc55bbbdbd0d6cf5e93744f3487c99f71",
    ),
    "public-1.49.0": (
        REV3_EVIDENCE / "engine-audit" / "public-1490.whl",
        "ed004b31f601683edb39240e7f91976fb66aa1676a9ca5bc30a148575a42edfc",
    ),
}
EXPECTED_PROFILES = {
    "c07-candidate": "forge3d.adapter.v1/candidate-mapscene-frame",
    "pinned-control-98040910": "forge3d.adapter.v1/pinned-control",
    "public-1.53.1": "forge3d.adapter.v1/public-1.53-limited",
    "public-1.49.0": "forge3d.adapter.v1/unrecognized",
}
LIVE_PROFILE_TEST = "commands::phase_d::live_profile_roundtrip"
PIXEL_TEST = "render::tests::the_new_settings_reach_the_pixels"
C07_NATIVE_SHA256 = "a8c9cb9976a9862ca49c06e36f8329555452c3a8d4a5177c8c580ffd22b9c526"
OIDN_VENV_PY = Path(r"D:\forge3d\.venv\Scripts\python.exe")
CANDIDATE_CLEAN_ENV_PY = Path(r"D:\forge3d\cache\phase-c-envs\candidate-c07r2\Scripts\python.exe")
C07_ADAPTER_PROBE = Path(r"D:\forge3d\cache\phase-c-envs\runs\adapter-probe-vulkan.json")
FORGE3D_PHASE_C_REPO = Path(r"D:\forge3d\.worktrees\phase-c-engine-contracts")
C07_TEST_SOURCE_REVISION = "32ccbde3373d732620c44e7eee1bcb3b4ef7c050"
C07_LFS_FIXTURES = ("assets/tif/Mount_Fuji_30m.tif", "assets/tif/dem_rainier.tif")
DETERMINISTIC_UPSTREAM_TEST = (
    "tests/test_anamnesis_inertness.py::test_unqualified_native_profile_retains_real_device_fingerprint"
)
NATIVE_MUTATION_STRESS_TEST = (
    "tests/test_anamnesis_hermeticity.py::test_native_production_10000_mutations_match_independent_fresh_frames"
)
SCENE_PACING_TESTS = [
    "tests/test_anamnesis_scene.py::test_public_scene_600_frame_acceptance",
    "tests/test_anamnesis_scene.py::test_public_scene_600_frame_fresh_process_acceptance",
]

SEVEN_MANDATORY_CASES = [
    "tests/test_studio_mesh_composite.py::test_serialized_handoff_mesh_reaches_the_still",
    "tests/test_studio_mesh_composite.py::test_off_aim_handoff_mesh_tracks_the_requested_fov",
    "tests/test_studio_mesh_composite.py::test_an_explicit_null_fov_renders_with_the_fallback",
    "tests/test_studio_render_service.py::test_shared_hdr_writer_reproduces_the_canonical_environment_bytes",
    "tests/test_studio_render_service.py::test_hdri_owns_the_sky_and_keeps_the_backdrop_intensity",
    "tests/test_studio_render_service.py::test_the_toon_viz_ibl_off_reaches_pixels",
    "tests/test_studio_render_service.py::test_the_vector_attribute_legend_reaches_the_plate",
]

def extract_wheel(wheel_path: Path, dest: Path) -> Path:
    dest.mkdir(parents=True)
    with zipfile.ZipFile(wheel_path) as zf:
        zf.extractall(dest)
    return dest


def run_cmd(
    cmd: list[str],
    *,
    cwd: Path = REPO,
    env: dict[str, str] | None = None,
    log_path: Path | None = None,
    timeout: int = 900,
) -> dict[str, Any]:
    started = datetime.now(timezone.utc).isoformat()
    t0 = time.perf_counter()
    try:
        proc = subprocess.run(
            cmd,
            cwd=str(cwd), env=env, stdin=subprocess.DEVNULL, capture_output=True,
            encoding="utf-8", errors="replace", timeout=timeout,
        )
    except subprocess.TimeoutExpired as error:
        stdout, stderr = error.stdout or "", error.stderr or ""
        if isinstance(stdout, bytes):
            stdout = stdout.decode("utf-8", "replace")
        if isinstance(stderr, bytes):
            stderr = stderr.decode("utf-8", "replace")
        proc = subprocess.CompletedProcess(cmd, 124,
            stdout, stderr + f"\nTimed out after {timeout} seconds")
    except OSError as error:
        proc = subprocess.CompletedProcess(cmd, 127, "", str(error))
    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 1)
    combined = proc.stdout + ("\n--- STDERR ---\n" + proc.stderr if proc.stderr else "")
    if log_path is not None:
        log_path.parent.mkdir(parents=True, exist_ok=True)
        log_path.write_text(combined, encoding="utf-8")
    return {
        "cmd": cmd,
        "startedUtc": started,
        "finishedUtc": datetime.now(timezone.utc).isoformat(),
        "cwd": str(cwd),
        "exitCode": proc.returncode,
        "elapsedMs": elapsed_ms,
        "passed": proc.returncode == 0,
        "log": str(log_path) if log_path else None,
        "logSha256": sha256_file(log_path) if log_path else None,
        **log_disclosures(combined),
        "stdoutTail": proc.stdout[-1200:],
        "stderrTail": proc.stderr[-800:],
    }


def collect_machine_manifest(repo: Path) -> dict[str, Any]:
    def _out(cmd: list[str]) -> str:
        try:
            return subprocess.check_output(cmd, cwd=str(repo), text=True, stderr=subprocess.DEVNULL).strip()
        except Exception:
            return "unavailable"

    return {
        "timestampUtc": datetime.now(timezone.utc).isoformat(),
        "os": platform.platform(),
        "machine": platform.machine(),
        "python": sys.version,
        "studioHead": _out(["git", "rev-parse", "HEAD"]),
        "studioBranch": _out(["git", "rev-parse", "--abbrev-ref", "HEAD"]),
        "rustc": _out(["rustc", "--version"]),
        "cargo": _out(["cargo", "--version"]),
        "node": _out(["node", "--version"]),
        "gpu": _out(["nvidia-smi", "--query-gpu=name,driver_version,memory.total", "--format=csv,noheader"]),
    }


def _boundary_receipts(row, validate, directory, wheel, requests, artifacts):
    """Verify active and queued receipts against the native operation and the A04 contract."""
    kind, action, point = row["kind"], row["action"], row["boundary"]
    root = directory / "D04" / row["case"]
    counts = {"still": 3, "keyed-frame": 2, "preview": 0}

    def retain(path):
        if not path.is_file() or path.stat().st_size == 0 or not path.resolve().is_relative_to(directory.resolve()):
            raise ValueError("Invalid boundary artifact")
        digest = sha256_file(path)
        artifacts[path.relative_to(directory).as_posix()] = digest
        return digest

    if retain(root / "saved.f3d") != row["savedSha256"]:
        raise ValueError("Saved project changed")

    def outputs(name, published, expected):
        folder = root / name
        files = list(folder.iterdir()) if folder.is_dir() else []
        if len(files) != expected or sorted(map(str, files)) != sorted(published):
            raise ValueError("Published files differ from disk")
        for path in files:
            retain(path)

    changed = action in ("mode", "replacement")
    status, code = "ok", None
    if action == "cancel":
        status = "partial" if point == "publication" and kind != "preview" else "cancelled"
        code = "cancelled"
    elif action == "crash" and point == "accepted":
        status, code = "failed", "renderer_crashed"
    elif changed and point != "publication":
        status, code = "stale", "stale_session_or_engine"

    def valid(job, expected_kind, expected_status):
        if job["requestId"] in requests:
            raise ValueError("Repeated request ID")
        requests.add(job["requestId"])
        engine = job["engineIdentity"]
        return (job["messageType"] == "job_receipt" and job["kind"] == expected_kind
                and job["sessionId"] == row["session"] and job["status"] == expected_status
                and engine["wheelSha256"] == wheel["wheelSha256"]
                and engine["nativeExtensionSha256"] == wheel["nativePydSha256"]
                and engine["adapterProfile"] == EXPECTED_PROFILES[directory.name]
                and validate(job)["valid"])

    receipt, failure, files = row["receipt"], row["failure"], row["published"]
    outputs("exports", files, counts[kind] if status == "ok" else int(status == "partial"))
    if code and kind == "preview":
        # A failed in-memory preview returns a typed error string, with no files or receipt.
        if receipt is not None or files != [] or not failure.startswith(code + ":"):
            raise ValueError("Invalid preview failure")
    else:
        if not valid(receipt, kind, status) or sorted(files) != sorted(receipt["publishedFiles"]):
            raise ValueError("Invalid active receipt")
        if code:
            if (failure["code"] != code or receipt["error"]["code"] != code or failure["status"] != status
                    or failure["receipt"] != receipt or sorted(failure["outputFiles"]) != sorted(files)):
                raise ValueError("Failure differs from receipt")
        elif failure is not None:
            raise ValueError("Unexpected job failure")
    pending = row["queued"]
    if len(pending) != 2 or {job["kind"] for job in pending} != {"still", "keyed-frame", "preview"} - {kind}:
        raise ValueError("Missing or repeated queued job")
    for job in pending:
        outputs(job["kind"], [] if changed else job["publishedFiles"], 0 if changed else counts[job["kind"]])
        if changed:
            if job != {"kind": job["kind"], "discarded": "project changed"}:
                raise ValueError("Job survived a project change")
        elif not valid(job, job["kind"], "ok"):
            raise ValueError("Invalid queued receipt")
    return int(receipt is not None) + (0 if changed else len(pending))


def boundary_inventory(directory, wheel):
    reader = REPO / "contracts/renderer-contract/v1/python_validator.py"
    validate = runpy.run_path(str(reader))["validate_document"]
    receipts = 0
    requests, artifacts = set(), {}
    paths = {path.name: path for path in (directory / "D04").glob("boundaries-*.json")}
    pairs = {f"boundaries-{kind}-{boundary}.json": (kind, boundary)
             for kind in ("preview", "still", "keyed-frame")
             for boundary in ("admission", "accepted", "publication")}
    actions = {"expiry", "manual", "tier", "mode", "cancel", "replacement", "crash"}
    counts = {}
    valid = set(paths) == set(pairs)
    for name in paths.keys() & pairs.keys():
        kind, boundary = pairs[name]
        try:
            rows = json.loads(paths[name].read_text(encoding="utf-8"))
            counts[name] = len(rows)
            if not (len(rows) == len(actions) and {row["action"] for row in rows} == actions
                    and all(row["kind"] == kind and row["boundary"] == boundary
                            and row["case"] == f"{kind}-{boundary}-{row['action']}" for row in rows)):
                raise ValueError("Missing or repeated boundary case")
            receipts += sum(_boundary_receipts(row, validate, directory, wheel, requests, artifacts) for row in rows)
        except (ValueError, KeyError, TypeError, AttributeError, OSError):
            valid = False
    # 63 active cases minus 8 failed previews, plus 90 surviving queued jobs.
    return {"passed": valid and receipts == 145 and len(artifacts) == 63 + 217,
            "counts": counts, "receipts": receipts, "artifacts": artifacts,
            "hashes": {key: sha256_file(p) for key, p in paths.items()}}


def public_inventory(directory, wheel):
    path = directory / "public-exports.json"
    if not path.is_file():
        return {"passed": False}
    try:
        body = json.loads(path.read_text(encoding="utf-8"))
        engine, refused, stills = body["engine"], body["refusals"], body["stills"]
        codes = {"depth": "aov_unavailable", "plate": "plate_depth_unavailable"}
        valid = (engine["adapterProfile"] == EXPECTED_PROFILES["public-1.53.1"]
                 and engine["wheelSha256"] == wheel["wheelSha256"]
                 and engine["nativeExtensionSha256"] == wheel["nativePydSha256"]
                 and set(refused) == {"denoise", "depth", "hdri", "ibl_off", "mesh", "plate"}
                 and all(item["code"] == codes.get(name, "capability_unsupported") and item["outputFiles"] == []
                         and item["missingCapabilities"] for name, item in refused.items())
                 and set(stills) == {"swiss", "bryce"})
        for scene in ("swiss", "bryce"):
            record = stills[scene]
            valid &= (record["dimensions"] == [320, 240] and record["collision"].startswith("Output already exists")
                      and all(sha256_file(directory / "exports" / f"{scene}.{extension}") == record[key]
                              for extension, key in [("png", "pngSha256"), ("json", "sidecarSha256")]))
    except (OSError, ValueError, TypeError, KeyError, AttributeError):
        valid = False
    return {"passed": valid, "sha256": sha256_file(path)}


def shell_suite(cargo, env, lane_dir, baseline, wheel):
    command = [cargo, "test", "-p", "forge3d-studio-shell", "--locked", "--lib", "--"]
    collected = run_cmd(command + ["--list"], env=env, log_path=lane_dir / "rust-shell-inventory.log", timeout=2400)
    # The serial boundary cases each exercise several successful and faulted renders.
    run = run_cmd(command + ["--include-ignored", "--test-threads=1"], env=env,
                  log_path=lane_dir / "rust-shell-gpu.log", timeout=7200)
    registered = rust_inventory(Path(collected["log"]).read_text(encoding="utf-8"))["collectedIds"]
    execution = rust_inventory(Path(run["log"]).read_text(encoding="utf-8"))
    diff = compare_recorded_inventory(baseline, "studioShell", registered)
    gpu_checks = [test for test in registered if test.startswith("commands::phase_d::live_")]
    pixel = execution["statuses"].get(PIXEL_TEST) == "ok"
    traces = boundary_inventory(lane_dir, wheel)
    passed = (
        collected["passed"] and run["passed"] and diff["passed"] and pixel
        and len(gpu_checks) == 10 and execution["executed"] == len(registered)
        and not any(execution[key] for key in ("failed", "ignored", "filtered"))
        and sorted(execution["collectedIds"]) == sorted(registered)
        and all(value == "ok" for value in execution["statuses"].values())
        and traces["passed"]
    )
    return {**run, **execution, "registeredIds": registered, "inventoryDiff": diff,
            "collection": collected, "pixelCheckPassed": pixel, "boundaryTraceCounts": traces["counts"],
            "boundaries": traces, "passed": passed}


def source_preflight(out_dir):
    out_dir.mkdir(parents=True, exist_ok=True)
    source = Path(os.environ.get("FORGE3D_STUDIO_C07_TEST_SOURCE", FORGE3D_PHASE_C_REPO)).resolve()
    revision = run_cmd(["git", "rev-parse", "HEAD"], cwd=source, log_path=out_dir / "test-source.log")
    status_log = out_dir / "test-source-status.log"
    status = run_cmd(["git", "status", "--porcelain"], cwd=source, log_path=status_log)
    observed_revision = revision["stdoutTail"].strip()
    fixtures = {}
    if revision["passed"] and observed_revision == C07_TEST_SOURCE_REVISION:
        for name in C07_LFS_FIXTURES:
            path = source / name
            pointer = run_cmd(["git", "show", f"HEAD:{name}"], cwd=source)
            expected = re.fullmatch(r"version https://git-lfs.github.com/spec/v1\noid sha256:([a-f0-9]{64})\nsize (\d+)",
                                    pointer["stdoutTail"].strip())
            if expected and pointer["passed"] and path.is_file() and path.resolve().is_relative_to(source):
                digest, size = expected[1], int(expected[2])
                if path.stat().st_size == size and sha256_file(path) == digest:
                    fixtures[name] = {"sha256": digest, "bytes": size}
    allowed_fixture_status = {f" M {name}" for name in fixtures}
    changed = status_log.read_text(encoding="utf-8").split("\n--- STDERR ---\n", 1)[0].splitlines()
    source_receipt = {"path": str(source), "revision": observed_revision, "expectedRevision": C07_TEST_SOURCE_REVISION,
                      "verifiedFixtures": fixtures,
                      "passed": revision["passed"] and observed_revision == C07_TEST_SOURCE_REVISION
                      and status["passed"] and set(changed) <= allowed_fixture_status
                      and set(fixtures) == set(C07_LFS_FIXTURES)}
    (out_dir / "test-source.json").write_text(json.dumps(source_receipt, indent=2) + "\n", encoding="utf-8")
    return source_receipt


def upstream_suites(out_dir, baseline):
    source_receipt = source_preflight(out_dir)
    if not source_receipt["passed"]:
        return {"recordedSource": source_receipt}
    source = Path(source_receipt["path"])
    env = dict(os.environ, PYTHONNOUSERSITE="1", PYTHONDONTWRITEBYTECODE="1",
               FORGE3D_NO_BOOTSTRAP="1", FORGE3D_TEST_INSTALLED_WHEEL="1",
               WGPU_BACKEND="vulkan", WGPU_BACKENDS="vulkan", FORGE3D_TESSELLA_REQUIRED_GPU="1",
               FORGE3D_RUN_GPU_ANAMNESIS="1", FORGE3D_RUN_TERRAIN_GOLDENS="1",
               FORGE3D_RUN_ORBIS_GPU="1", FORGE3D_RUN_OBLIQUA_GPU="1",
               FORGE3D_RUN_PRESET_PARITY="1", FORGE3D_UPDATE_TERRAIN_GOLDENS="0",
               FORGE3D_EXPECTED_ADAPTER_PROBE=str(C07_ADAPTER_PROBE),
               FORGE3D_TERRAIN_GOLDEN_ARTIFACT_DIR=str(out_dir / "terrain-goldens"))
    env.pop("PYTHONPATH", None)
    env.pop("FORGE3D_DETERMINISTIC", None)
    # The recorded recipe suite uses the committed canonical images. The
    # NVIDIA-specific image is available for the raster case alone.
    env.pop("FORGE3D_RECIPE_GOLDEN_VARIANT", None)
    env.pop("FORGE3D_UPDATE_RECIPE_GOLDENS", None)
    manifest_path = out_dir / "wheel-identity.log"
    identity = run_cmd([str(CANDIDATE_CLEAN_ENV_PY), "-c",
        "import forge3d._forge3d as native, hashlib, pathlib; p = pathlib.Path(native.__file__); print(hashlib.sha256(p.read_bytes()).hexdigest()); print(p)"],
        cwd=out_dir, env=env, log_path=manifest_path)
    identity["passed"] = identity["passed"] and C07_NATIVE_SHA256 in identity["stdoutTail"].splitlines()
    results = {"recordedSource": source_receipt, "c07InstalledIdentity": identity}
    if not identity["passed"]:
        return results
    pytest_cmd = [str(CANDIDATE_CLEAN_ENV_PY), "-m", "pytest", "-q", "-rA", "-p", "no:cacheprovider"]
    specialized_xml = out_dir / "deterministic-profile.xml"
    specialized = run_cmd([
        *pytest_cmd, f"--basetemp={out_dir / 'deterministic-profile'}", f"--junitxml={specialized_xml}",
        DETERMINISTIC_UPSTREAM_TEST,
    ], cwd=source, env=dict(env, FORGE3D_DETERMINISTIC="1"),
        log_path=out_dir / "deterministic-profile.log")
    specialized_execution = parse_junit_xml(specialized_xml) if specialized_xml.is_file() else {}
    specialized["passed"] = (specialized["passed"] and specialized_execution.get("passed") == 1
                             and specialized_execution.get("collectedIds") == [DETERMINISTIC_UPSTREAM_TEST])
    results["deterministicProfile"] = {**specialized, "junit": specialized_execution,
                                      "environment": {"FORGE3D_DETERMINISTIC": "1"}}
    # These two upstream tests time persisted cache reads. Use independent
    # local scratch, as with the renderer, and archive the complete results
    # after measurement. Count the exact two executed IDs once in regression.
    print("[E01] scenePacing ...", flush=True)
    scene_xml = out_dir / "scene-pacing.xml"
    with tempfile.TemporaryDirectory(prefix="studio-e01-scene-") as temp:
        scene_root = Path(temp) / "scene"
        scene = run_cmd([*pytest_cmd, "-s", f"--basetemp={scene_root}", f"--junitxml={scene_xml}",
                         *SCENE_PACING_TESTS], cwd=source, env=env, log_path=out_dir / "scene-pacing.log")
        if scene_root.is_dir():
            shutil.copytree(scene_root, out_dir / "scene-pacing", symlinks=True)
    timed = parse_junit_xml(scene_xml) if scene_xml.is_file() else {}
    scene["passed"] = (scene["passed"] and timed.get("passed") == len(SCENE_PACING_TESTS)
                       and sorted(timed.get("collectedIds", [])) == sorted(SCENE_PACING_TESTS))
    results["scenePacing"] = {**scene, "junit": timed}
    for key in ("upstreamContracts", "upstreamGates", "upstreamSourceText", "upstreamRegression"):
        print(f"[E01] {key} ...", flush=True)
        paths = sorted({node_id.split("::")[0] for node_id in baseline["suites"][key]})
        xml = out_dir / f"{key}.xml"
        separate = key == "upstreamRegression"
        isolated = (DETERMINISTIC_UPSTREAM_TEST, NATIVE_MUTATION_STRESS_TEST, *SCENE_PACING_TESTS)
        selection = [f"--deselect={test}" for test in isolated] if separate else []
        run = run_cmd([*pytest_cmd, f"--junitxml={xml}", f"--basetemp={out_dir / key}", *selection, *paths],
                      cwd=source, env=env, log_path=out_dir / f"{key}.log",
                      timeout=18_000 if separate else 9_000)
        execution = parse_junit_xml(xml) if xml.is_file() else {"collectedIds": [], "skippedIds": {}}
        extra_ids = specialized_execution.get("collectedIds", []) + timed.get("collectedIds", []) if separate else []
        executed_ids = execution["collectedIds"] + extra_ids
        # The 10,000-mutation case has its own process below. Require its
        # actual ID and receipt before finalizing the aggregate inventory.
        diff = compare_recorded_inventory(baseline, key, executed_ids)
        allowed = baseline.get("recordedSkips", {}).get(key, {})
        unknown_skips = {name: reason for name, reason in execution["skippedIds"].items()
                         if allowed.get(name) != reason}
        results[key] = {**run, "junit": execution, "inventoryDiff": diff, "unexplainedSkips": unknown_skips,
                        "separatelyExecuted": extra_ids,
                        "passed": identity["passed"] and run["passed"] and (separate or diff["passed"]) and not unknown_skips
                        and (not separate or (specialized["passed"] and scene["passed"]))
                        and execution.get("failed") == 0 and execution.get("errors") == 0}

    # Keep the ordinary regression receipt even if the native stress process terminates.
    print("[E01] nativeMutationStress ...", flush=True)
    mutation_xml = out_dir / "native-mutation-stress.xml"
    mutation_receipt = out_dir / "native-mutation-stress.json"
    mutation = run_cmd([
        *pytest_cmd, "-s", f"--junitxml={mutation_xml}", f"--basetemp={out_dir / 'native-mutation-stress'}",
        NATIVE_MUTATION_STRESS_TEST,
    ], cwd=source, env=dict(env, PYTHONFAULTHANDLER="1", FORGE3D_ANAMNESIS_MUTATION_RESULT_PATH=str(mutation_receipt)),
        log_path=out_dir / "native-mutation-stress.log", timeout=18_000)
    mutation_test = parse_junit_xml(mutation_xml) if mutation_xml.is_file() else {}
    receipt = json.loads(mutation_receipt.read_text(encoding="utf-8")) if mutation_receipt.is_file() else {}
    results["nativeMutationStress"] = {**mutation, "junit": mutation_test, "receipt": str(mutation_receipt),
        "passed": mutation["passed"] and mutation_test.get("passed") == 1
        and mutation_test.get("collectedIds") == [NATIVE_MUTATION_STRESS_TEST] and receipt.get("mutations") == 10_000}
    regression = results["upstreamRegression"]
    regression["separatelyExecuted"].extend(mutation_test.get("collectedIds", []))
    all_ids = regression["junit"]["collectedIds"] + regression["separatelyExecuted"]
    regression["inventoryDiff"] = compare_recorded_inventory(baseline, "upstreamRegression", all_ids)
    regression["passed"] = (regression["passed"] and regression["inventoryDiff"]["passed"]
                            and results["nativeMutationStress"]["passed"])
    return results


def run_e01(out_dir: Path, *, studio_only: bool = False) -> dict[str, Any]:
    out_dir = out_dir.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    print(f"[E01] Writing compatibility matrix evidence to {out_dir}", flush=True)

    # Freeze package inputs, full test sources and actual LFS objects before
    # compiling. Refuse to overwrite any earlier evidence on a retry.
    if any(out_dir.iterdir()):
        raise FileExistsError(f"Choose an empty E01 evidence directory: {out_dir}")
    before = studio_inputs(REPO)
    archive_locks(REPO, out_dir, before)
    (out_dir / "inputs-before.json").write_text(json.dumps(before, indent=2) + "\n", encoding="utf-8")
    baseline = load_recorded_inventory()
    machine_manifest = collect_machine_manifest(REPO)
    (out_dir / "machine-manifest.json").write_text(json.dumps(machine_manifest, indent=2) + "\n", encoding="utf-8")

    # 1. Verify wheel digests
    wheel_manifest: dict[str, Any] = {}
    lanes_root = Path(tempfile.mkdtemp(prefix="forge3d-e01-lanes-"))
    extracted: dict[str, Path] = {}
    try:
        for name, (whl, expected_sha) in EXPECTED_WHEELS.items():
            if not whl.is_file():
                raise FileNotFoundError(f"Missing wheel for {name}: {whl}")
            actual_sha = sha256_file(whl)
            if actual_sha != expected_sha:
                raise ValueError(f"Wheel SHA mismatch for {name}: {actual_sha} != {expected_sha}")
            dest = extract_wheel(whl, lanes_root / name)
            extracted[name] = dest
            pyd = dest / "forge3d" / "_forge3d.pyd"
            pyd_sha = sha256_file(pyd) if pyd.is_file() else None
            if not pyd_sha or (name == "c07-candidate" and pyd_sha != C07_NATIVE_SHA256):
                raise ValueError(f"Missing or mismatched native module for {name}")
            wheel_manifest[name] = {
                "wheelPath": str(whl),
                "wheelSha256": actual_sha,
                "nativePydSha256": pyd_sha,
                "verified": True,
            }
        (out_dir / "wheel-manifest.json").write_text(json.dumps(wheel_manifest, indent=2) + "\n", encoding="utf-8")

        if not OIDN_VENV_PY.is_file():
            raise FileNotFoundError(f"Missing qualification interpreter {OIDN_VENV_PY}")
        oidn_py = str(OIDN_VENV_PY)
        base_env = dict(os.environ)
        base_env["CARGO_TARGET_DIR"] = str(REPO / "target")
        base_env["FORGE3D_NO_BOOTSTRAP"] = "1"
        base_env["PYTHONNOUSERSITE"] = "1"
        base_env["FORGE3D_TESSELLA_REQUIRED_GPU"] = "1"
        base_env["PYTHONDONTWRITEBYTECODE"] = "1"

        results: dict[str, Any] = {
            "requirement": "E01",
            "machine": machine_manifest,
            "wheels": wheel_manifest,
            "supportedTargets": {},
            "historicalNegativeControls": {},
            "upstreamEngine": {},
            "studioGates": {},
        }

        # 2. Studio build/lint/core/frontend gates
        npm_exe = shutil.which("npm.cmd") or shutil.which("npm") or "npm"
        node_exe = shutil.which("node.exe") or shutil.which("node") or "node"
        cargo_exe = shutil.which("cargo.exe") or shutil.which("cargo") or "cargo"
        git_exe = shutil.which("git.exe") or shutil.which("git") or "git"

        gate_commands = [
            ("cargo-fmt", [cargo_exe, "fmt", "--check"]),
            ("cargo-clippy", [cargo_exe, "clippy", "--locked", "--all-targets", "--", "-D", "warnings"]),
            ("studio-core", [cargo_exe, "test", "-p", "studio-core", "--locked", "--", "--include-ignored", "--test-threads=1"]),
            ("npm-check", [npm_exe, "run", "check"]),
            ("npm-test", [npm_exe, "test"]),
            (
                "vp01-vp03-unit",
                [
                    node_exe,
                    "--test",
                    "scripts/vp01/compare.test.mjs",
                    "scripts/vp01/composition.test.mjs",
                    "scripts/vp01/startup.test.mjs",
                    "scripts/vp03/desktop.test.mjs",
                    "scripts/vp03/frames.test.mjs",
                ],
            ),
            ("npm-build", [npm_exe, "run", "build"]),
            # Some existing files are stored with CRLF even in the Git index.
            # Treat a final CR as part of the newline. Spaces and tabs still fail.
            ("git-diff-check", [git_exe, "-c", "core.whitespace=cr-at-eol", "diff", "--check"]),
            # Keep the older fixture checkout and its recorded inventory intact.
            # PR 369 also has a distinct, larger set of mandatory contracts.
            ("merged-contracts", [sys.executable, "scripts/rev3/merged_contracts.py", str(out_dir / "merged")]),
        ]
        for gate_name, cmd in gate_commands:
            print(f"[E01] Gate: {gate_name} ...", flush=True)
            timeout = 2400 if gate_name in {"cargo-clippy", "studio-core", "npm-build", "npm-check"} else 900
            if gate_name == "merged-contracts":
                timeout = 5400
            res = run_cmd(cmd, env=base_env, log_path=out_dir / "gates" / f"{gate_name}.log", timeout=timeout)
            results["studioGates"][gate_name] = res

        # 3. Supported target lanes: c07-candidate AND pinned-control-98040910
        for lane_name in ("c07-candidate", "pinned-control-98040910"):
            print(f"[E01] Supported lane: {lane_name} ...", flush=True)
            lane_dir = out_dir / "lanes" / lane_name
            lane_dir.mkdir(parents=True, exist_ok=True)
            lane_env = dict(base_env)
            lane_env["FORGE3D_STUDIO_PYTHON"] = oidn_py
            lane_env["PYTHONPATH"] = str(extracted[lane_name])
            lane_env["FORGE3D_VERIFY_WHEEL"] = str(EXPECTED_WHEELS[lane_name][0])

            # Identity probe
            id_cmd = [
                oidn_py,
                "-c",
                "import forge3d, forge3d._forge3d as native, hashlib, json, pathlib, sys; p = pathlib.Path(forge3d.__file__).resolve(); "
                "print(json.dumps({'python': sys.executable, 'file': str(p), 'version': forge3d.__version__, "
                "'native': native.__file__, 'nativeSha256': hashlib.sha256(pathlib.Path(native.__file__).read_bytes()).hexdigest()}))",
            ]
            id_res = run_cmd(id_cmd, env=lane_env, log_path=lane_dir / "identity.log")
            info = json.loads(id_res["stdoutTail"].splitlines()[-1]) if id_res["passed"] else {}
            id_res["passed"] = (id_res["passed"] and Path(info["file"]).is_relative_to(extracted[lane_name])
                                and Path(info["native"]).resolve().is_relative_to(extracted[lane_name].resolve())
                                and info["nativeSha256"] == wheel_manifest[lane_name]["nativePydSha256"])
            id_res["engine"] = info

            # 7/7 mandatory focused cases
            focused_xml = lane_dir / "focused.xml"
            focused_res = run_cmd(
                [
                    oidn_py,
                    "-m",
                    "pytest",
                    "-vv",
                    "-p",
                    "no:cacheprovider",
                    f"--basetemp={lane_dir / 'focused-tmp'}",
                    f"--junitxml={focused_xml}",
                    *SEVEN_MANDATORY_CASES,
                ],
                env=lane_env,
                log_path=lane_dir / "focused.log",
            )
            focused_summary = parse_junit_xml(focused_xml) if focused_xml.is_file() else {}
            focused_ok = (
                focused_res["exitCode"] == 0
                and focused_summary.get("collected") == 7
                and focused_summary.get("passed") == 7
                and focused_summary.get("skipped") == 0
                and focused_summary.get("failed") == 0
                and focused_summary.get("errors") == 0
                and sorted(focused_summary["collectedIds"]) == sorted(SEVEN_MANDATORY_CASES)
            )

            # Full registered Python suite
            full_xml = lane_dir / "full.xml"
            full_res = run_cmd(
                [
                    oidn_py,
                    "-m",
                    "pytest",
                    "tests/",
                    "-vv",
                    "-p",
                    "no:cacheprovider",
                    f"--basetemp={lane_dir / 'full-tmp'}",
                    f"--junitxml={full_xml}",
                ],
                env=lane_env,
                log_path=lane_dir / "full.log",
                timeout=3600,
            )
            full_summary = parse_junit_xml(full_xml) if full_xml.is_file() else {}
            studio_diff = compare_recorded_inventory(baseline, "studioPython", full_summary.get("collectedIds", []))
            rev3_diff = diff_test_inventory(baseline["suites"]["rev3StudioPython"], full_summary.get("collectedIds", []))
            full_ok = (
                full_res["exitCode"] == 0
                and studio_diff["passed"] and rev3_diff["passed"]
                and full_summary.get("skipped") == 0
                and full_summary.get("failed") == 0
                and full_summary.get("errors") == 0
                and len(set(full_summary["collectedIds"])) == full_summary["collected"] == full_summary["passed"]
            )

            profile_dir = lane_dir / "live-profile"
            profile_dir.mkdir()
            lane_env.update(STUDIO_D_RUN=str(lane_dir), STUDIO_D_PROFILE=str(profile_dir),
                            STUDIO_D_EXPECTED_PROFILE=EXPECTED_PROFILES[lane_name],
                            FORGE3D_STUDIO_SCRATCH_DIR=str(lane_dir / "scratch"))
            rust = shell_suite(cargo_exe, lane_env, lane_dir, baseline, wheel_manifest[lane_name])
            results["supportedTargets"][lane_name] = {
                "identity": id_res,
                "focused7": {**focused_res, "junit": focused_summary, "passed": focused_ok},
                "fullPython": {**full_res, "junit": full_summary, "inventoryDiff": studio_diff,
                               "rev3InventoryDiff": rev3_diff, "passed": full_ok},
                "rustShellGpu": rust,
                "passed": id_res["passed"] and focused_ok and full_ok and rust["passed"],
            }

        # Public 1.53 retains basic stills. Run the actual shell admission and
        # publication commands for both typed refusals and successful outputs.
        public_key = "public-1.53.1"
        pub_dir = out_dir / "negative-controls" / public_key
        pub_dir.mkdir(parents=True)
        public_env = dict(base_env, FORGE3D_STUDIO_PYTHON=oidn_py, PYTHONPATH=str(extracted[public_key]),
                          FORGE3D_VERIFY_WHEEL=str(EXPECTED_WHEELS[public_key][0]), STUDIO_D_PROFILE=str(pub_dir),
                          STUDIO_D_EXPECTED_PROFILE=EXPECTED_PROFILES[public_key],
                          STUDIO_E01_PUBLIC_NATIVE_SHA256=wheel_manifest[public_key]["nativePydSha256"],
                          FORGE3D_STUDIO_SCRATCH_DIR=str(pub_dir / "scratch"))
        public = run_cmd([cargo_exe, "test", "-p", "forge3d-studio-shell", "--locked", "--lib",
                          LIVE_PROFILE_TEST, "--", "--exact", "--ignored"], env=public_env,
                         log_path=pub_dir / "shell-admission.log")
        exports = public_inventory(pub_dir, wheel_manifest[public_key])
        results["historicalNegativeControls"][public_key] = {
            **public, "countedInPositiveTargets": False, "exports": exports,
            "passed": public["passed"] and exports["passed"],
        }
        old = "public-1.49.0"
        old_dir = out_dir / "negative-controls" / old
        build = run_cmd([cargo_exe, "build", "-p", "forge3d-studio-shell", "--locked"], env=base_env,
                        log_path=old_dir / "build.log")
        tested_shell = REPO / "target/debug/forge3d-studio-shell.exe"
        results["testedShellSha256"] = sha256_file(tested_shell) if build["passed"] and tested_shell.is_file() else None
        results["shellBuild"] = build
        old_env = dict(base_env, FORGE3D_STUDIO_PYTHON=oidn_py, PYTHONPATH=str(extracted[old]))
        check = run_cmd([str(REPO / "target/debug/forge3d-studio-shell.exe"), "--engine-check", "--json",
                         "--verify-wheel", str(EXPECTED_WHEELS[old][0])], cwd=old_dir, env=old_env,
                        log_path=old_dir / "engine-check.log")
        body = Path(check["log"]).read_text(encoding="utf-8").split("\n--- STDERR ---\n")[0]
        engine = json.loads(body).get("engine", {}) if body.strip().startswith("{") else {}
        results["historicalNegativeControls"][old] = {
            **check, "countedInPositiveTargets": False, "engine": engine,
            "passed": build["passed"] and check["exitCode"] == 3 and engine.get("readiness") == "incompatible"
            and "unrecognized wheel archive digest" in engine.get("detail", ""),
        }
        frozen = REV3_EVIDENCE / "forge3d-1.53.1/pytest.log"
        frozen_entry = baseline["sources"]["historicalSevenFailures"]
        failed_cases = re.findall(r"^FAILED (tests/[^ \r\n]+)", frozen.read_text(encoding="utf-8"), re.M)
        archived = out_dir / "negative-controls" / "historical-unguarded-pytest.log"
        shutil.copyfile(frozen, archived)
        results["historicalNegativeControls"]["frozenUnguardedSeven"] = {
            "log": str(archived), "sha256": sha256_file(frozen), "testIds": failed_cases,
            "countedInPositiveTargets": False,
            "passed": sha256_file(frozen) == frozen_entry["sha256"] and sorted(failed_cases) == sorted(SEVEN_MANDATORY_CASES),
        }

        for gate, suite in (("npm-test", "npm"), ("vp01-vp03-unit", "vpUnit"), ("studio-core", "studioCore")):
            entry = results["studioGates"][gate]
            log = Path(entry["log"]).read_text(encoding="utf-8")
            actual = rust_inventory(log)["collectedIds"] if suite == "studioCore" else npm_inventory(log)
            entry["inventoryDiff"] = compare_recorded_inventory(baseline, suite, actual)
            entry["passed"] = entry["passed"] and entry["inventoryDiff"]["passed"]
            if suite == "studioCore":
                execution = rust_inventory(log)
                entry["execution"] = execution
                entry["passed"] = (entry["passed"] and execution["executed"] == len(actual)
                                   and not any(execution[k] for k in ("filtered", "failed", "ignored"))
                                   and execution["statuses"].get("a_ten_thousand_object_scene_still_evaluates") == "ok")
            else:
                entry["execution"] = node_execution(log)
                entry["passed"] = entry["passed"] and entry["execution"]["passed"]
        after = studio_inputs(REPO)
        (out_dir / "inputs-after.json").write_text(json.dumps(after, indent=2) + "\n", encoding="utf-8")
        results["inputs"] = {"sourceFingerprint": before["sourceFingerprint"], "treeDigest": before["treeDigest"],
                             "beforeSha256": sha256_file(out_dir / "inputs-before.json"),
                             "afterSha256": sha256_file(out_dir / "inputs-after.json"),
                             "passed": before == after and tested_shell.is_file()
                             and results["testedShellSha256"] == sha256_file(tested_shell)}
        results["recordedInventorySources"] = baseline["sources"]
        summary_path = out_dir / "e01-summary.json"
        studio_passed = (
            results["inputs"]["passed"] and all(v["passed"] for v in results["studioGates"].values())
            and all(v["passed"] for v in results["supportedTargets"].values())
            and all(v["passed"] for v in results["historicalNegativeControls"].values())
        )
        results["studioPassed"] = studio_passed
        results["passed"] = False
        summary_path.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
        if studio_only:
            print(f"[E01] Studio checks complete. studioPassed={studio_passed}", flush=True)
            return results
        results["upstreamEngine"] = upstream_suites(out_dir / "upstream-engine", baseline)

        all_passed = studio_passed and all(v["passed"] for v in results["upstreamEngine"].values())
        results["passed"] = all_passed
        summary_path.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
        print(f"[E01] Done. passed={all_passed}", flush=True)
        return results
    finally:
        shutil.rmtree(lanes_root, ignore_errors=True)


if __name__ == "__main__":
    run_id = "e01-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", nargs="?", type=Path, default=REPO / "output" / "phase-e" / run_id / "E01")
    parser.add_argument("--studio-only", action="store_true", help="Run the Studio suites and historical wheels")
    args = parser.parse_args()
    summary = run_e01(args.out, studio_only=args.studio_only)
    raise SystemExit(0 if summary["studioPassed" if args.studio_only else "passed"] else 1)
