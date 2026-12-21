"""Phase E (E01-E05) deterministic qualification contract & verifier tests.

Always executed in CI without requiring a physical GPU or Windows installers.
Validates:
- E01: Mandatory 7-case registry, test inventory diff blocker, wheel & lane manifests
- E02: Packaging configs (downloadBootstrapper vs offlineInstaller), 8-file 316,003,299 B
       starter pin consistency, and negative fault injection (LFS pointer, altered WebView2,
       stale frontend) stopping packaging or verification
- E03: @forge3d/web pin lock (dd577fa3-p2async-studio), VP-32 staging path matching,
       and Luxembourg legend / image parity helpers
- E04: Clean Windows installer lifecycle transitions, retry byte math (Swiss DEM reuse),
       and fault-handling policy invariants
- E05: Nearest-rank p95 statistics, WCAG 2.1 contrast thresholds (4.5:1 / 3:1),
       memory ceiling evaluation, and unmeasured-claim withholding
"""

from __future__ import annotations

import hashlib
import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]

SEVEN_MANDATORY_CASES = (
    "tests/test_studio_mesh_composite.py::test_serialized_handoff_mesh_reaches_the_still",
    "tests/test_studio_mesh_composite.py::test_off_aim_handoff_mesh_tracks_the_requested_fov",
    "tests/test_studio_mesh_composite.py::test_an_explicit_null_fov_renders_with_the_fallback",
    "tests/test_studio_render_service.py::test_shared_hdr_writer_reproduces_the_canonical_environment_bytes",
    "tests/test_studio_render_service.py::test_hdri_owns_the_sky_and_keeps_the_backdrop_intensity",
    "tests/test_studio_render_service.py::test_the_toon_viz_ibl_off_reaches_pixels",
    "tests/test_studio_render_service.py::test_the_vector_attribute_legend_reaches_the_plate",
)


def _sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _parse_starters_rs() -> list[tuple[str, int, str]]:
    text = (REPO / "src-tauri" / "src" / "starters.rs").read_text(encoding="utf-8")
    body = text.split("#[cfg(test)]")[0]
    matches = re.findall(
        r'relative:\s*"(assets/(?:tif|gpkg)/[^"]+)",\s*bytes:\s*(\d+),\s*sha:\s*"([a-f0-9]{64})"',
        body,
    )
    return [(rel, int(size), sha) for rel, size, sha in matches]


# ---------------------------------------------------------------------------
# E01: Compatibility matrix & inventory diff contract
# ---------------------------------------------------------------------------


def test_e01_seven_mandatory_cases_are_registered_and_unmodified():
    for node_id in SEVEN_MANDATORY_CASES:
        rel_file, func_name = node_id.split("::")
        source = (REPO / rel_file).read_text(encoding="utf-8")
        assert f"def {func_name}(" in source, f"Missing mandatory E01 test: {node_id}"
    render_rs = (REPO / "src-tauri" / "src" / "render.rs").read_text(encoding="utf-8")
    assert "fn the_new_settings_reach_the_pixels(" in render_rs


def test_e01_inventory_diff_detects_unexplained_coverage_loss():
    sys.path.insert(0, str(REPO / "scripts" / "phase-e"))
    import e01_matrix  # noqa: E402

    baseline = ["a::t1", "a::t2", "a::t3"]
    ok_diff = e01_matrix.diff_test_inventory(baseline, ["a::t1", "a::t2", "a::t3", "b::t4"])
    assert ok_diff["passed"] is True
    assert ok_diff["added"] == ["b::t4"]
    assert ok_diff["missing"] == []

    # Unexplained deletion must fail promotion
    loss_diff = e01_matrix.diff_test_inventory(baseline, ["a::t1", "a::t3"])
    assert loss_diff["passed"] is False
    assert loss_diff["missing"] == ["a::t2"]

    # Explained rename/removal with rationale is reported explicitly
    explained = e01_matrix.diff_test_inventory(
        baseline, ["a::t1", "a::t3"], explanations={"a::t2": "renamed to a::t3 in Phase E"}
    )
    assert explained["passed"] is True
    assert explained["unexplainedMissing"] == []


def test_e01_requires_later_registrations_and_preserves_duplicate_occurrences():
    sys.path.insert(0, str(REPO / "scripts" / "phase-e"))
    from e01_inventory import compare_recorded_inventory, npm_inventory, rust_inventory, node_execution

    fixture = {"suites": {"test": ["A"]}, "changes": {"test": {"B": "Added regression"}}}
    for bad in (["A"], ["A", "B", "B"], ["B"], ["A", "B", "C"]):
        assert not compare_recorded_inventory(fixture, "test", bad)["passed"]
    assert compare_recorded_inventory(fixture, "test", ["B", "A"])["passed"]
    assert npm_inventory("✔ A (1.0ms)\n✔ A (1.3ms)\n") == ["A", "A"]
    assert rust_inventory("test a ... ok\ntest a ... ok\n")["collectedIds"] == ["a", "a"]

    log = "✔ A (1.0ms)\n✔ B (1.2ms)\nℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ cancelled 0\nℹ skipped 0\nℹ todo 0\n"
    assert node_execution(log)["passed"]
    for bad in (log.split("ℹ")[0], log + "ℹ pass 2\n", log.replace("tests 2", "tests 1"),
                log.replace("pass 2", "pass 0"), log.replace("fail 0", "fail 1"),
                log.replace("skipped 0", "skipped 1"), log.replace("todo 0", "todo 1"),
                log.replace("cancelled 0", "cancelled 1")):
        assert not node_execution(bad)["passed"]


def test_e01_ci_workflow_registers_phase_e_and_starters_suites():
    wf = (REPO / ".github" / "workflows" / "studio-tauri.yml").read_text(encoding="utf-8")
    assert "pytest tests/" in wf
    assert "starters::tests" in wf
    pkg = json.loads((REPO / "package.json").read_text(encoding="utf-8"))
    assert "scripts/phase-e/stats.test.mjs" in pkg["scripts"]["test"]


# ---------------------------------------------------------------------------
# E02: Windows packaging configs, starter byte budget, and negative fault checks
# ---------------------------------------------------------------------------


def test_e02_windows_and_offline_configs_and_eight_pinned_starters():
    win_conf = json.loads((REPO / "src-tauri" / "tauri.windows.conf.json").read_text(encoding="utf-8"))
    off_conf = json.loads((REPO / "src-tauri" / "tauri.offline.conf.json").read_text(encoding="utf-8"))

    assert win_conf["bundle"]["windows"]["webviewInstallMode"]["type"] == "downloadBootstrapper"
    assert "resources" not in win_conf["bundle"]

    assert off_conf["bundle"]["windows"]["webviewInstallMode"]["type"] == "offlineInstaller"
    resources = off_conf["bundle"]["resources"]
    starters = _parse_starters_rs()
    assert len(starters) == 8
    assert len(resources) == 8
    assert sum(size for _, size, _ in starters) == 316_003_299
    assert sorted(rel for rel, _, _ in starters) == sorted(resources.values())

    # Swiss DEM reuse math (W.2 / E02 / E04): after Swiss Alps DEM is cached,
    # Switzerland land cover requires exactly 234,276,875 bytes.
    by_rel = {rel: size for rel, size, _ in starters}
    assert by_rel["assets/tif/switzerland_dem.tif"] == 29_156_558
    assert by_rel["assets/tif/switzerland_land_cover.tif"] == 234_276_875


def test_e02_negative_fault_injections_stop_packaging_and_verification(tmp_path: Path):
    """Prove LFS pointer, altered cached WebView2, and stale frontend each fail fast."""
    sys.path.insert(0, str(REPO / "scripts" / "phase-e"))
    import e02_payloads  # noqa: E402

    # 1. LFS pointer injection fails starter integrity check before compilation
    fake_assets = tmp_path / "lfs-repo"
    (fake_assets / "assets" / "tif").mkdir(parents=True)
    pointer = (
        "version https://git-lfs.github.com/spec/v1\n"
        "oid sha256:d09d229fa265749720a6b4bd40c440799f43286bf2d401d732ea77f89d0bd478\n"
        "size 29156558\n"
    ).encode("utf-8")
    pointer_path = fake_assets / "assets" / "tif" / "switzerland_dem.tif"
    pointer_path.write_bytes(pointer)
    lfs_check = e02_payloads.validate_starter_file(
        pointer_path,
        expected_bytes=29_156_558,
        expected_sha256="d09d229fa265749720a6b4bd40c440799f43286bf2d401d732ea77f89d0bd478",
    )
    assert lfs_check["ok"] is False
    assert "lfs_pointer" in lfs_check["reason"]
    if sys.platform == "win32":
        packaging = e02_payloads.inject_lfs_pointer()
        assert packaging["stoppedPackaging"], packaging["output"]

    # 2. Altered cached WebView2 installer stops package-windows.mjs before build
    fake_wv2 = tmp_path / "MicrosoftEdgeWebView2RuntimeInstallerX64.exe"
    fake_wv2.write_bytes(b"corrupted-webview2-bytes")
    wv2_check = e02_payloads.validate_cached_webview2(
        fake_wv2,
        expected_sha256="e5b687c6ac28691e4d367f2f697e702f387cac7d41c3eacb28a81af1661ad81b",
    )
    assert wv2_check["ok"] is False
    assert "sha256_mismatch" in wv2_check["reason"]

    # 3. Stale frontend file stops verification
    packaged_fe = tmp_path / "packaged-frontend"
    tested_fe = tmp_path / "tested-frontend"
    (packaged_fe / "assets").mkdir(parents=True)
    (tested_fe / "assets").mkdir(parents=True)
    (packaged_fe / "index.html").write_text("<html>fresh</html>", encoding="utf-8")
    (tested_fe / "index.html").write_text("<html>stale</html>", encoding="utf-8")
    fe_check = e02_payloads.compare_frontend_trees(packaged_fe, tested_fe)
    assert fe_check["ok"] is False
    assert any(m["file"] == "index.html" for m in fe_check["mismatches"])


# ---------------------------------------------------------------------------
# E03: @forge3d/web pin and staging-path request parity
# ---------------------------------------------------------------------------


def test_e03_forge3d_web_pin_is_unchanged_and_vp32_matches_staging_paths():
    pkg = json.loads((REPO / "package.json").read_text(encoding="utf-8"))
    archive = "vendor/forge3d-web/forge3d-web-dd577fa3-p2async-studio.tgz"
    assert pkg["dependencies"]["@forge3d/web"] == f"file:{archive}"
    assert _sha256_bytes((REPO / archive).read_bytes()) == "c11f331707607193880061435c5ed5ae4acbaf776256ebfd4f06abf21d625aa2"
    parity = (REPO / "scripts" / "phase-e" / "e03_parity.mjs").read_text(encoding="utf-8")
    assert f'assert.equal(webPin, "file:{archive}")' in parity

    paired_src = (REPO / "scripts" / "vp30-33" / "paired.mjs").read_text(encoding="utf-8")
    assert r"\.forge-export-[\da-f-]{36}" in paired_src

    cdp_src = (REPO / "scripts" / "vp01" / "cdp.mjs").read_text(encoding="utf-8")
    assert "CDP_COMMAND_TIMEOUT" in cdp_src


def test_e03_profile_registration_detects_translation_beyond_a_sparse_edge():
    node = shutil.which("node")
    assert node is not None, "node is required to verify the viewport comparator"
    source = """
import assert from 'node:assert/strict';
import { terrainProjectionLandmarks } from './scripts/phase-e/e03_registration.mjs';
const width = 64, height = 48;
const maskAt = left => {
  const mask = Buffer.alloc(width * height);
  for (let row = 10; row < 40; row++) mask.fill(1, row * width + left, row * width + left + 40);
  return mask;
};
const reference = maskAt(8);
const sampled = Buffer.from(reference);
for (let column = 5; column < 8; column++) sampled[25 * width + column] = 1;
const bounds = mask => terrainProjectionLandmarks(mask, width, height);
assert.deepEqual(bounds(sampled), bounds(reference));
const [left, right, top, bottom] = bounds(reference);
for (let row = 24; row <= 26; row++) sampled.fill(1, row * width + 6, row * width + 8);
assert.deepEqual(bounds(sampled), [6, right, top, bottom]);
assert.deepEqual(bounds(maskAt(11)), [left + 3, right + 3, top, bottom]);
"""
    subprocess.run([node, "--input-type=module", "-e", source], cwd=REPO, check=True, timeout=30)


# ---------------------------------------------------------------------------
# E04: Clean Windows installer lifecycle transitions & policy checks
# ---------------------------------------------------------------------------


def test_e04_lifecycle_transitions_and_vm_harness_present(tmp_path: Path):
    vm_script = REPO / "scripts" / "phase-e" / "e04_clean_windows_vm.ps1"
    assert vm_script.is_file()
    vm_text = vm_script.read_text(encoding="utf-8")
    for required_token in ("WebView2", "Standard", "Offline", "uninstall", "rollback"):
        assert required_token.lower() in vm_text.lower()
    sys.path.insert(0, str(REPO / "scripts" / "phase-e"))
    from e04_install_lifecycle import SCENARIOS, run_e04

    (tmp_path / "provenance.json").write_text(json.dumps({
        "sourceFingerprint": "example-source",
        "shellSha256": "example-shell",
    }), encoding="utf-8")
    summary = run_e04(tmp_path / "evidence", package_dir=tmp_path)
    assert summary["passed"] is False
    assert summary["missingScenarios"] == list(SCENARIOS)


def test_e04_verifies_all_guest_packet_trace_segments(tmp_path: Path):
    sys.path.insert(0, str(REPO / "scripts" / "phase-e"))
    from e04_install_lifecycle import verify_guest

    manifest = {"sourceFingerprint": "source", "shellSha256": "shell", "installers": [
        {"variant": "Standard", "sha256": "standard"}, {"variant": "Offline", "sha256": "offline"},
    ]}
    paths = (tmp_path / "network1.etl", tmp_path / "network2.etl")
    for path in paths:
        path.write_bytes(path.name.encode("ascii"))
    segments = {path.name: _sha256_bytes(path.read_bytes()) for path in paths}
    receipt = tmp_path / "vm-receipt.json"
    evidence = {
        "scenario": "online-standard", "snapshotId": "clean", "arch": "AMD64", "passed": True,
        "sourceFingerprint": "source", "shellSha256": "shell", "standardSha256": "standard",
        "offlineSha256": "offline", "steps": [{"webView2": "1.0", "exitCode": 0}],
        "desktop": {"passed": True, "empty": True, "shellSha256": "shell",
                    "emptyProject": {"starter": "empty", "name": "Untitled", "terrainObjects": 0}},
        "network": {"capture": "pktmon", "trace": paths[0].name, "sha256": segments[paths[0].name],
                    "packetTraces": segments},
    }
    receipt.write_text(json.dumps(evidence), encoding="utf-8")
    assert verify_guest(receipt, manifest)["passed"]
    evidence["desktop"]["emptyProject"]["terrainObjects"] = 1
    receipt.write_text(json.dumps(evidence), encoding="utf-8")
    assert not verify_guest(receipt, manifest)["passed"]
    evidence["desktop"]["emptyProject"]["terrainObjects"] = 0
    receipt.write_text(json.dumps(evidence), encoding="utf-8")
    paths[1].write_bytes(b"corrupt trace")
    assert not verify_guest(receipt, manifest)["passed"]
    paths[1].unlink()
    assert not verify_guest(receipt, manifest)["passed"]


def test_e04_blocked_standard_requires_a_denial_at_the_bootstrap_endpoint(tmp_path: Path):
    sys.path.insert(0, str(REPO / "scripts" / "phase-e"))
    from e04_install_lifecycle import verify_guest

    manifest = {"sourceFingerprint": "source", "shellSha256": "shell", "installers": [
        {"variant": "Standard", "sha256": "standard"}, {"variant": "Offline", "sha256": "offline"},
    ]}
    trace = tmp_path / "network1.etl"
    trace.write_bytes(b"packet trace")
    digest = _sha256_bytes(trace.read_bytes())
    receipt = tmp_path / "vm-receipt.json"
    endpoint = "192.0.2.1"
    denial = {"id": 5157, "destination": endpoint, "port": "443"}
    evidence = {
        "scenario": "blocked-standard", "snapshotId": "prior-clean", "arch": "AMD64", "passed": True,
        "sourceFingerprint": "source", "shellSha256": "shell", "standardSha256": "standard",
        "offlineSha256": "offline", "steps": [{"installerSha256": "standard", "exitCode": 1}],
        "priorFiles": {"forge3d-studio-shell.exe": "previous"},
        "priorFilesAfter": {"forge3d-studio-shell.exe": "previous"}, "priorInstallPreserved": True,
        "blockedMessage": "Failed to install WebView2!", "bootstrapAddresses": [endpoint],
        "network": {"capture": "pktmon", "trace": trace.name, "sha256": digest,
                    "packetTraces": {trace.name: digest}, "blocked": True, "blockedCanaryObserved": True,
                    "external": [], "bootstrapDenials": [denial]},
    }
    receipt.write_text(json.dumps(evidence), encoding="utf-8")
    assert verify_guest(receipt, manifest)["passed"]

    evidence["network"]["bootstrapDenials"] = [{**denial, "destination": "192.0.2.2"}]
    receipt.write_text(json.dumps(evidence), encoding="utf-8")
    assert not verify_guest(receipt, manifest)["passed"]

    evidence["network"]["bootstrapDenials"] = [denial]
    evidence["network"]["external"] = [{**denial, "id": 5156}]
    receipt.write_text(json.dumps(evidence), encoding="utf-8")
    assert not verify_guest(receipt, manifest)["passed"]


# ---------------------------------------------------------------------------
# E05: Performance statistics, contrast, and support scope honesty
# ---------------------------------------------------------------------------


def test_e05_node_stats_and_contrast_module_passes():
    node = shutil.which("node")
    assert node is not None, "node is required to run E05 stats tests"
    proc = subprocess.run(
        [node, "--test", str(REPO / "scripts" / "phase-e" / "stats.test.mjs")],
        cwd=str(REPO),
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert proc.returncode == 0, proc.stdout + proc.stderr


def test_e04_software_only_guest_engine_states_must_not_claim_readiness():
    sys.path.insert(0, str(REPO / "scripts" / "phase-e"))
    from e01_matrix import EXPECTED_WHEELS
    from e04_install_lifecycle import ENGINE_STATES, engine_state_ok, judge_engine_checks

    timed_out = {"exitCode": 3, "readiness": "incompatible", "passed": False}
    checks = {state: dict(timed_out) for state in ENGINE_STATES if state != "absent-engine"}
    archive, pin = EXPECTED_WHEELS["c07-candidate"]
    guidance = f"Install {archive.name} SHA-256 {pin}. Set FORGE3D_STUDIO_PYTHON and FORGE3D_VERIFY_WHEEL."
    missing = {"exitCode": 1, "jsonExitCode": 1, "readiness": "missing", "available": False,
               "passed": True, "output": guidance, "remediation": guidance, "hasGuidance": True}
    checks["absent-engine"] = missing
    software = [{"Name": "Microsoft Basic Display Adapter"}]
    hardware = [{"Name": "NVIDIA GeForce RTX 3070"}]

    judged = judge_engine_checks(checks, software)
    assert judged["guest"]["softwareOnly"] is True
    assert all(engine_state_ok(judged, state) for state in ENGINE_STATES)
    for key in ("output", "remediation"):
        for stale in ("Install Python", guidance.replace(pin, "0" * 64), guidance.replace(archive.name, ""),
                      guidance.replace("FORGE3D_VERIFY_WHEEL", ""), guidance + " pip install forge3d rasterio"):
            altered = dict(judged, **{"absent-engine": {**missing, key: stale}})
            assert not engine_state_ok(altered, "absent-engine")
    for key, bad in (("jsonExitCode", 0), ("exitCode", 0), ("readiness", "verified"), ("available", True)):
        altered = dict(judged, **{"absent-engine": {**missing, key: bad}})
        assert not engine_state_ok(altered, "absent-engine")
    assert judged["c07-candidate"]["judgedAs"] == "no-false-readiness"
    assert judged["c07-candidate"]["expectedReadiness"] is False

    # Claiming readiness without the expected identity is a failure on any guest.
    false_claim = dict(checks, **{"c07-candidate": {"exitCode": 0, "readiness": "verified", "passed": False}})
    assert not engine_state_ok(judge_engine_checks(false_claim, software), "c07-candidate")

    # A guest with a hardware adapter still requires the expected readiness.
    on_hardware = judge_engine_checks(checks, hardware)
    assert on_hardware["guest"]["softwareOnly"] is False
    assert not engine_state_ok(on_hardware, "c07-candidate")
    assert not engine_state_ok(judge_engine_checks(checks, []), "c07-candidate")

    # The software-only judgement is not accepted from a receipt for a hardware guest.
    forged = dict(judged, guest={"adapters": hardware, "softwareOnly": False})
    assert not engine_state_ok(forged, "c07-candidate")
