"""A01 and 6.1. Reject missing or stale input and execution identities."""

import copy
import hashlib
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
for script in ("phase-a", "phase-e", "rev3"):
    sys.path.insert(0, str(ROOT / "scripts" / script))
import a01_freeze as freeze  # noqa: E402
import a02_identity as identity  # noqa: E402
import verify_ci  # noqa: E402
from e01_inventory import sha256_file  # noqa: E402


def test_each_protected_build_freezes_before_compilation_and_probes_the_selected_shell():
    workflow = (ROOT / ".github/workflows/studio-tauri.yml").read_text(encoding="utf-8")
    first = workflow.split("  studio-contract-gpu:", 1)[1].split("  studio-release-replay:", 1)[0]
    second = workflow.split("  studio-release-replay:", 1)[1].split("  studio-python-gpu:", 1)[0]
    for job, prepare, shell, finish in (
        (first, "scripts/phase-e/e01_matrix.py", "target/debug/forge3d-studio-shell.exe", "scripts/rev3/verify_ci.py"),
        (second, "cargo build --locked", "/extracted/Offline/forge3d-studio-shell.exe", "scripts/phase-e/phase1_desktop.py"),
    ):
        assert "github.actor == github.repository_owner" in job and "github.ref == 'refs/heads/main'" in job
        assert job.index("integrated_freeze.py engine") < job.index("integrated_freeze.py studio") < job.index(prepare)
        assert job.index(prepare) < job.index("integrated_identity.py --shell") < job.index(shell) < job.index(finish)
    assert (second.index("scripts/phase-e/run_e_evidence.py") < second.index("integrated_freeze.py payloads")
            < second.index("integrated_identity.py --shell"))


def test_native_mouse_control_uses_an_isolated_hash_locked_interpreter():
    import re
    from integrated_freeze import LOCKS

    workflow = (ROOT / ".github/workflows/studio-tauri.yml").read_text(encoding="utf-8")
    replay = workflow.split("  studio-release-replay:", 1)[1].split("  studio-python-gpu:", 1)[0]
    lock = "scripts/phase-e/native-mouse-windows.txt"
    assert lock in LOCKS
    packages = (ROOT / lock).read_text(encoding="utf-8").splitlines()
    assert {line.split("==")[0] for line in packages} == {"numpy", "pywin32"}
    assert all(re.fullmatch(r"[a-z0-9]+==[0-9.]+ --hash=sha256:[0-9a-f]{64}", line) for line in packages)
    assert replay.index("-m venv --without-pip") < replay.index("--require-hashes") < replay.index(lock)
    assert "--only-binary=:all:" in replay and "--no-deps" in replay
    assert replay.index(lock) < replay.index("phase1_desktop.py") < replay.index("--native-python $probe")
    native = (ROOT / "scripts/phase-e/native_motion.mjs").read_text(encoding="utf-8")
    assert '["-I", "-B", probe' in native


def test_native_focus_requires_an_idle_owned_caption_and_restores_window_order(monkeypatch):
    from types import SimpleNamespace
    from unittest.mock import Mock, call
    import native_mouse as probe

    constants = SimpleNamespace(SWP_NOSIZE=1, SWP_NOMOVE=2, SWP_SHOWWINDOW=4, SWP_NOACTIVATE=8,
                                GWL_EXSTYLE=1, WS_EX_TOPMOST=1, HWND_TOPMOST=-1, HWND_NOTOPMOST=-2,
                                SW_MINIMIZE=6, SW_RESTORE=9, WM_NCHITTEST=132, HTCAPTION=2,
                                MOUSEEVENTF_LEFTDOWN=2, MOUSEEVENTF_LEFTUP=4)
    monkeypatch.setattr(probe.time, "sleep", lambda _: None)
    for conflict in ("occluded", "moved", "button", "other window", "wrong hit", "activity", "ok"):
        state = SimpleNamespace(stamp=10, focus=20, cursor=(800, 700), restored=False)
        monkeypatch.setattr(probe, "last_input", lambda: {"stamp": state.stamp})
        gui, api = Mock(), Mock()
        gui.error = OSError
        gui.IsWindowVisible.return_value = gui.IsWindow.return_value = True
        gui.IsIconic.return_value = False
        gui.GetForegroundWindow.side_effect = lambda: state.focus
        gui.SetForegroundWindow.side_effect = OSError("background")
        gui.GetWindowLong.return_value = 0
        gui.ClientToScreen.return_value = (10, 50)
        gui.SendMessage.return_value = 1 if conflict == "wrong hit" else 2
        api.GetSystemMetrics.return_value = 1080
        api.GetAsyncKeyState.side_effect = lambda key: 0x8000 if key == 1 and conflict == "button" else 0
        api.GetCursorPos.side_effect = lambda: state.cursor

        def show(window, how):
            assert window == 1
            if how == constants.SW_RESTORE:
                state.restored = True
                if conflict == "activity":
                    state.stamp += 1

        def move(point):
            state.cursor = (5, 6) if conflict == "moved" else point

        def click(action, x, y):
            assert state.restored and state.cursor == (230, 36)
            state.stamp += 1
            state.focus = 1

        gui.ShowWindow.side_effect = show
        api.SetCursorPos.side_effect = move
        api.mouse_event.side_effect = click
        args = (1, 10, lambda w: w == 1 and conflict != "other window",
                lambda point: 20 if conflict == "occluded" else 1, api, constants, gui)
        if conflict == "ok":
            assert probe.activate(*args) == (12, "caption")
            assert api.mouse_event.call_args_list == [call(2, 0, 0), call(4, 0, 0)]
        else:
            with pytest.raises(RuntimeError):
                probe.activate(*args)
            api.mouse_event.assert_not_called()
        assert state.cursor == ((5, 6) if conflict == "moved" else (800, 700))
        if conflict in ("button", "other window"):
            gui.SetWindowPos.assert_not_called()
        else:
            assert [c.args[:2] for c in gui.SetWindowPos.call_args_list] == [(1, -1), (1, -2)]


def test_ci_invokes_every_frontend_and_probe_unit_module():
    command = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["scripts"]["test"]
    workflow = (ROOT / ".github/workflows/studio-tauri.yml").read_text(encoding="utf-8")
    assert "run: npm test" in workflow
    missing = []
    for folder in ("src", "scripts"):
        for path in (ROOT / folder).rglob("*.test.*"):
            if path.suffix not in {".ts", ".mjs", ".js", ".tsx"} or "node_modules" in path.parts:
                continue
            relative = path.relative_to(ROOT).as_posix()
            if relative not in command.split() and relative not in workflow and (
                path.parent.relative_to(ROOT).as_posix() + "/*.test." + path.suffix[1:]
            ) not in workflow:
                missing.append(relative)
    assert sorted(missing) == []


@pytest.mark.parametrize("change", ["none", "package", "sibling", "native", "module", "distribution", "executable"])
def test_identity_rejects_complete_or_partial_import_shadowing(tmp_path, change):
    root = tmp_path / "engine"
    package = root / "forge3d"
    package.mkdir(parents=True)
    python = tmp_path / "python.exe"
    python.write_bytes(b"selected")
    init = package / "__init__.py"
    native = package / "_forge3d.pyd"
    init.write_bytes(b"module")
    native.write_bytes(b"extension")
    probe = dict(forge3dFile=str(init), nativeExtensionPath=str(native), sysExecutableResolved=str(python),
                 distributionOrigin={"distPath": str(root / "forge3d-1.dist-info")},
                 importedModules={"forge3d.geometry": str(package / "geometry.py")})
    if change == "package":
        probe["forge3dFile"] = str(tmp_path / "__init__.py")
    elif change == "sibling":
        probe["forge3dFile"] = str(tmp_path / "engine2" / "__init__.py")
    elif change == "native":
        probe["nativeExtensionPath"] = str(tmp_path / "_forge3d.pyd")
    elif change == "module":
        probe["importedModules"]["forge3d.geometry"] = str(tmp_path / "geometry.py")
    elif change == "distribution":
        probe["distributionOrigin"] = {"distPath": str(tmp_path / "forge3d-1.dist-info")}
    elif change == "executable":
        probe["sysExecutableResolved"] = str(tmp_path / "other.exe")
    assert bool(identity.unexpected_origins(probe, python, root)) is (change != "none")


def test_freeze_agrees_with_the_packager_on_each_input():
    from run_e_evidence import QUALIFICATION_SCOPES

    # A packaging helper can change the installers without touching any Rust.
    pack = (ROOT / "scripts/package-windows-inputs.mjs").read_text(encoding="utf-8")
    fields = pack.split('"--exclude-standard", "-z", "--",', 1)[1].split(').split("\\0")', 1)[0].strip().rstrip(",")
    assert set(freeze.STUDIO_BUILD_SCOPES) == set(json.loads("[" + fields + "]"))
    # LFS filters and checkout line endings affect verification independently
    # of the files embedded in the package.
    assert ".gitattributes" in freeze.STUDIO_AUDIT_EXTRA_SCOPES
    # The compositor and render-service tests read these files directly.
    # Mutable or untracked fixtures must survive an isolated restore too.
    assert {"samples", "docs/vp18-fixtures"} <= set(QUALIFICATION_SCOPES)
    assert set(QUALIFICATION_SCOPES) <= set(freeze.STUDIO_AUDIT_EXTRA_SCOPES)


def test_historical_freeze_uses_only_the_vendored_runtime_selected_by_both_locks(tmp_path):
    import base64

    archive = "vendor/forge3d-web/snapshot.tgz"
    path = tmp_path / archive
    path.parent.mkdir(parents=True)
    path.write_bytes(b"selected historical runtime")
    inputs = {archive: sha256_file(path)}
    package = {"dependencies": {"@forge3d/web": "file:" + archive}}
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(path.read_bytes()).digest()).decode()
    locked = {"resolved": "file:" + archive, "integrity": integrity}
    manifest = {"packages": {"node_modules/@forge3d/web": locked}}
    (tmp_path / "package.json").write_text(json.dumps(package))
    lock = tmp_path / "package-lock.json"
    lock.write_text(json.dumps(manifest))
    assert freeze.locked_runtime(tmp_path, inputs) == {
        "path": archive, "sha256": inputs[archive], "integrity": integrity, "bytes": path.stat().st_size,
    }
    with pytest.raises(ValueError):
        freeze.locked_runtime(tmp_path, {})
    with pytest.raises(ValueError):
        freeze.locked_runtime(tmp_path, {archive: "0" * 64})
    locked["resolved"] = "file:vendor/different.tgz"
    lock.write_text(json.dumps(manifest))
    with pytest.raises(ValueError):
        freeze.locked_runtime(tmp_path, inputs)
    locked["resolved"] = "file:" + archive
    lock.write_text(json.dumps(manifest))
    path.write_bytes(b"changed")
    with pytest.raises(ValueError):
        freeze.locked_runtime(tmp_path, {archive: sha256_file(path)})


def test_unguarded_replay_binds_frozen_service_tests_fixtures_shell_and_native_modules(tmp_path):
    import a03_baseline as baseline

    paths = {
        "snapshot/src-tauri/src/studio_render.py": b"original",
        "snapshot/tests/test_studio_render_service.py": b"tests",
        "snapshot/assets/tif/test.tif": b"real image",
        "offline/forge3d-studio-shell.exe": b"shell",
        "control/forge3d/_forge3d.pyd": b"control",
        "public/forge3d/_forge3d.pyd": b"public",
    }
    for key, raw in paths.items():
        path = tmp_path / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
    pins = {k: hashlib.sha256(v).hexdigest() for k, v in paths.items()}
    roots = {k: tmp_path / k for k in ("snapshot", "offline", "control", "public")}
    assert baseline.check_historical_files(roots, pins) == pins
    for key, raw in paths.items():
        path = tmp_path / key
        path.write_bytes(raw + b"X")
        with pytest.raises(ValueError, match="Historical input"):
            baseline.check_historical_files(roots, pins)
        path.write_bytes(raw)
    roots["public"] = roots["control"]
    with pytest.raises(ValueError, match="Historical input"):
        baseline.check_historical_files(roots, pins)


def test_even_a_changed_manifest_digest_blocks_the_precompile_check(tmp_path):
    (tmp_path / "source").write_bytes(b"hello")
    inputs = {"source": sha256_file(tmp_path / "source"), "removed": None}
    studio = {"buildSources": inputs, "lfsObjects": {}, "auditSources": {},
              "sourceFingerprint": freeze.compute_source_fingerprint(inputs),
              "treeDigest": freeze.compute_tree_digest(inputs, {}, {})}
    assert freeze.verify_tree_against_manifest(tmp_path, {"studio": studio})["ok"]
    studio["treeDigest"] = "0" * 64
    assert not freeze.verify_tree_against_manifest(tmp_path, {"studio": studio})["ok"]


def test_source_and_pointer_controls_are_rejected_before_compilation(tmp_path):
    source, asset = tmp_path / "source.rs", tmp_path / "input.tif"
    source.write_bytes(b"A")
    asset.write_bytes(b"\x00\x01\x02\x03")
    digest = hashlib.sha256(asset.read_bytes()).hexdigest()
    inputs = {source.name: sha256_file(source), asset.name: digest}
    lfs = {asset.name: {"oid": digest, "sha256": digest, "bytes": 4}}
    studio = {"buildSources": inputs, "lfsObjects": lfs, "auditSources": {},
              "sourceFingerprint": freeze.compute_source_fingerprint(inputs),
              "treeDigest": freeze.compute_tree_digest(inputs, {}, lfs)}
    manifest = {"studio": studio}
    assert freeze.verify_tree_against_manifest(tmp_path, manifest)["ok"]
    source.write_bytes(b"B")
    assert not freeze.verify_tree_against_manifest(tmp_path, manifest)["ok"]
    source.write_bytes(b"A")
    asset.write_bytes(freeze.LFS_POINTER_PREFIX + f"oid sha256:{digest}\nsize 4\n".encode())
    result = freeze.verify_tree_against_manifest(tmp_path, manifest)
    assert not result["ok"] and result["failures"][0]["kind"] == "lfs_pointer_detected"


@pytest.mark.parametrize("change", ["none", "stale", "missing", "extra", "wrong exit", "wrong shell"])
def test_ci_binds_all_commands_to_their_raw_log_and_actual_shell(tmp_path, change):
    directory = tmp_path / "gates"
    directory.mkdir()
    shell = tmp_path / "debug.exe"
    shell.write_bytes(b"binary")
    gates = {}
    for key in verify_ci.REQUIRED_GATES:
        path = directory / f"{key}.log"
        path.write_text(f"Executed {key}")
        gates[key] = {"passed": True, "exitCode": 0, "logSha256": sha256_file(path), "warnings": [], "skips": []}
    summary = {"studioGates": gates, "testedShellSha256": sha256_file(shell)}
    if change == "stale":
        (directory / "npm-test.log").write_text("different bytes")
    elif change == "missing":
        del gates["studio-core"]
    elif change == "extra":
        gates["new"] = {}
    elif change == "wrong exit":
        gates["npm-check"]["exitCode"] = 1
    elif change == "wrong shell":
        shell.write_bytes(b"rebuilt")
    if change == "none":
        verify_ci.verify_gate_files(summary, tmp_path, shell)
    else:
        with pytest.raises(ValueError):
            verify_ci.verify_gate_files(summary, tmp_path, shell)


def test_ci_replays_import_origin_and_probe_transcript(tmp_path):
    python = tmp_path / "python.exe"
    name = "c07-candidate"
    root = tmp_path / name
    module = str(root / "forge3d/__init__.py")
    wheel = {"nativeExtension": {"sha256": "a" * 64}, "packageVersion": "1.53.1",
             "sha256": verify_ci.EXPECTED_WHEELS[name][1]}
    probe = dict(ok=True, sysExecutable=str(python), sysExecutableResolved=str(python),
                 sysPrefix=str(tmp_path), sysPath=[str(root)], forge3dFile=module,
                 nativeExtensionPath=str(root / "forge3d/_forge3d.pyd"), nativeExtensionSha256="a" * 64,
                 distributionOrigin=dict(distPath=str(root / "forge3d-1.dist-info"), distVersion="1.53.1"),
                 importedModules={"forge3d": module}, adapter="reference GPU", softwareFallback=False)
    log = tmp_path / "import.log"

    def review(raw, saved):
        log.write_text(f"cmd: {python} -c <PROBE_SNIPPET>\nPYTHONPATH: {root}\nexit: 0\n"
                       f"--- stdout ---\n{json.dumps(raw)}\n--- stderr ---\n", encoding="utf-8")
        identity = dict(probe=saved, laneAccepted=True, logSha256=sha256_file(log), exitCode=0, rejectionReasons=[])
        verify_ci.verify_import(name, log, {"selectedRoot": str(root), "identity": identity}, wheel, python)

    review(probe, probe)
    for change in (
        dict(importedModules={}), dict(importedModules={"forge3d.io": str(tmp_path / "io.py")}),
        dict(nativeExtensionSha256="b" * 64), dict(adapter=None), dict(softwareFallback=True),
        dict(sysPath=[]), dict(distributionOrigin=dict(distPath=str(root / "metadata"), distVersion="1.49.0")),
    ):
        changed = {**probe, **change}
        with pytest.raises(ValueError):
            review(changed, changed)
        with pytest.raises(ValueError):
            review(probe, changed)
        with pytest.raises(ValueError):
            review(changed, probe)


def test_shell_selection_requires_the_interpreter_archive_import_and_binary_to_agree(tmp_path, monkeypatch):
    from copy import deepcopy
    from zipfile import ZipFile

    import integrated_identity as runner

    name = "c07-candidate"
    root = tmp_path / name
    python = tmp_path / "python.exe"
    python.write_bytes(b"interpreter")
    archive = tmp_path / "selected.whl"
    with ZipFile(archive, "w") as package:
        package.writestr("forge3d/__init__.py", b"package")
        package.writestr("forge3d/_forge3d.pyd", b"binary")
    digest = sha256_file(archive)
    monkeypatch.setitem(runner.EXPECTED_WHEELS, name, (archive, digest))
    profile = runner.EXPECTED_PROFILES[name]
    native = hashlib.sha256(b"binary").hexdigest()
    wheel = dict(sha256=digest, packageVersion="1.53.1", nativeExtension=dict(sha256=native))
    probe = dict(adapter="reference GPU", nativeExtensionPath=str(root / "forge3d/_forge3d.pyd"),
                 nativeExtensionSha256=native, forge3dFile=str(root / "forge3d/__init__.py"))
    forced = "FORGE3D_STUDIO_PYTHON"
    loaded = dict(**probe, pythonExecutable=str(python), pythonExecutableSha256=sha256_file(python),
                  adapterProfile=profile, forge3dFileSha256=hashlib.sha256(b"package").hexdigest(),
                  wheelSha256=digest, packageVersion="1.53.1")
    body = dict(selectedCandidate=forced, exitCode=0, candidatesTried=[
        dict(candidate=forced, interpreter=str(python), pythonPath=str(root))],
        wheelVerification=dict(verified=True, path=str(archive), sha256=digest, nativeMatch=True,
                               nativeExtensionSha256=native, adapterProfile=profile),
        engine=dict(python=str(python), readiness="verified", adapterProfile=profile, available=True,
                    packageVersion="1.53.1", adapter="reference GPU", software=False, identity=loaded))

    def matches(report):
        return runner.shell_matches(name, report, python, root, wheel, probe)

    assert matches(body)
    for target, key, value in (
        ((), "exitCode", 3), ((), "selectedCandidate", "host"),
        ((), "candidatesTried", body["candidatesTried"] * 2),
        (("engine",), "available", False), (("engine",), "identity", None),
        (("engine",), "adapter", "another GPU"), (("engine",), "software", True),
        (("engine",), "adapterProfile", "other"),
        (("wheelVerification",), "verified", False), (("wheelVerification",), "path", "other.whl"),
        (("wheelVerification",), "nativeExtensionSha256", "0" * 64),
        (("engine", "identity"), "wheelSha256", "0" * 64),
        (("engine", "identity"), "nativeExtensionSha256", "0" * 64),
        (("engine", "identity"), "pythonExecutable", "other.exe"),
        (("engine", "identity"), "pythonExecutableSha256", "0" * 64),
        (("engine", "identity"), "forge3dFileSha256", "0" * 64),
        (("engine", "identity"), "nativeExtensionPath", str(tmp_path / "_forge3d.pyd")),
    ):
        changed = deepcopy(body)
        obj = changed
        for part in target:
            obj = obj[part]
        obj[key] = value
        assert not matches(changed), (target, key)


def test_ci_requires_the_four_inner_merged_contract_logs(tmp_path):
    entries = []
    for name in ("before", "contracts", "after", "zero-skips"):
        path = tmp_path / f"{name}.log"
        path.write_text(f"Executed {name}")
        entries.append(dict(passed=True, exitCode=0, logSha256=sha256_file(path), warnings=[], skips=[]))
    verify_ci.verify_merged_logs(tmp_path, entries)
    for entries_changed in (entries[:-1], list(reversed(entries)), [*entries, entries[0]],
                            [*entries[:3], {**entries[-1], "exitCode": 1}]):
        with pytest.raises(ValueError):
            verify_ci.verify_merged_logs(tmp_path, entries_changed)
    (tmp_path / "contracts.log").write_text("1 skipped")
    with pytest.raises(ValueError):
        verify_ci.verify_merged_logs(tmp_path, entries)


def test_ci_disclosures_match_the_unedited_command_output(tmp_path):
    from e01_matrix import run_cmd

    log = tmp_path / "build.log"
    warning = "(!) Some chunks are larger than 500 kB after minification. Consider:"
    program = "\n".join([
        "import sys",
        f"print({warning!r})",
        "print('tests/test_matrix.py::test_state[skipped] PASSED')",
        "print('test cases::ignored ... ok')",
        "print('test result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out')",
        "print('1 passed, 1 skipped')",
        "print('test cases::skipped ... ignored, needs a GPU')",
        "print('UserWarning: changed input', file=sys.stderr)",
    ])
    result = run_cmd([sys.executable, "-c", program], log_path=log)
    assert result["warnings"] == [warning, "UserWarning: changed input"]
    assert result["skips"] == ["1 passed, 1 skipped", "test cases::skipped ... ignored, needs a GPU"]
    verify_ci.verified_log(log, result)
    for key in ("warnings", "skips"):
        with pytest.raises(ValueError):
            verify_ci.verified_log(log, {**result, key: []})
        with pytest.raises(ValueError):
            verify_ci.verified_log(log, {k: v for k, v in result.items() if k != key})


def _boundary_examples(kind, boundary):
    fixtures = ROOT / "contracts/renderer-contract/v1/fixtures/valid/policies"

    def example(name):
        return json.loads((fixtures / f"receipt_{name}.json").read_bytes())

    success = {"still": example("ok_still"), "keyed-frame": example("ok_keyed_frame"),
               "preview": dict(example("ok_still"), kind="preview", expectedFiles=[], publishedFiles=[])}
    for action in ("expiry", "manual", "tier", "mode", "cancel", "replacement", "crash"):
        changed = action in ("mode", "replacement")
        status, code = "ok", None
        job = success[kind].copy()
        if action == "cancel":
            status, code = "cancelled", "cancelled"
            if boundary == "publication" and kind != "preview":
                status = "partial"
                job = example("partial_cancel_still" if kind == "still" else "partial_cancel_keyed")
        elif action == "crash" and boundary == "accepted":
            status, code = "failed", "renderer_crashed"
        elif changed and boundary != "publication":
            status, code = "stale", "stale_session_or_engine"
        failure = None
        if code and kind == "preview":
            job, failure = None, code + ": preview unavailable"
        elif code:
            if status != "partial":
                job.update(status=status, error=dict(code=code, message="test", retryable=True), publishedFiles=[])
            failure = dict(code=code, status=status, receipt=job, outputFiles=job["publishedFiles"])
        queued = [dict(kind=k, discarded="project changed") if changed else copy.deepcopy(v)
                  for k, v in success.items() if k != kind]
        yield dict(kind=kind, boundary=boundary, action=action, case=f"{kind}-{boundary}-{action}",
                   session=1, receipt=job, failure=failure, published=job["publishedFiles"] if job else [], queued=queued)


def _write_boundary_files(root, row, wheel, profile):
    base = root / row["case"]
    base.mkdir()
    save = base / "saved.f3d"
    save.write_bytes(b"saved project")
    row["savedSha256"] = sha256_file(save)
    for job in [row["receipt"], *row["queued"]]:
        if not job or "discarded" in job:
            continue
        job["requestId"] = row["case"] + "-" + job["kind"]
        job["engineIdentity"].update(wheelSha256=wheel["wheelSha256"], adapterProfile=profile,
                                     nativeExtensionSha256=wheel["nativePydSha256"])
        folder = base / ("exports" if job is row["receipt"] else job["kind"])
        folder.mkdir()
        names = {"still": ["still.json", "depth.png", "still.png"],
                 "keyed-frame": ["depth.png", "frame.png"], "preview": []}[job["kind"]]
        job["expectedFiles"] = [str(folder / n) for n in names]
        count = len(names) if job["status"] == "ok" else int(job["status"] == "partial")
        job["publishedFiles"] = job["expectedFiles"][:count]
        for file in job["publishedFiles"]:
            Path(file).write_bytes(b"test data")
    if row["receipt"]:
        row["published"] = row["receipt"]["publishedFiles"]
        if row["failure"]:
            row["failure"]["outputFiles"] = row["published"]


@pytest.mark.parametrize("change", ["none", "copy", "duplicate", "missing", "extra", "modified",
                                     "job", "queued", "discard", "absent", "cause", "partial",
                                     "request", "engine", "save", "output", "digest", "extra-file"])
def test_native_boundary_receipts_require_all_distinct_executed_cases(tmp_path, change):
    import e01_matrix
    lane = tmp_path / "c07-candidate"
    traces = lane / "D04"
    traces.mkdir(parents=True)
    wheel = {"wheelSha256": "a" * 64, "nativePydSha256": "b" * 64}
    for kind in ("preview", "still", "keyed-frame"):
        for boundary in ("accepted", "admission", "publication"):
            rows = list(_boundary_examples(kind, boundary))
            for row in rows:
                _write_boundary_files(traces, row, wheel, e01_matrix.EXPECTED_PROFILES[lane.name])
            (traces / f"boundaries-{kind}-{boundary}.json").write_text(json.dumps(rows))
    before = e01_matrix.boundary_inventory(lane, wheel)
    assert before["passed"] and len(before["hashes"]) == 9
    path = traces / "boundaries-preview-accepted.json"
    rows = json.loads(path.read_text())
    if change == "copy":
        path.write_bytes((traces / "boundaries-still-accepted.json").read_bytes())
    elif change == "duplicate":
        path.write_text(json.dumps(rows[:-1] + [rows[0]]))
    elif change == "missing":
        path.unlink()
    elif change == "extra":
        (traces / "boundaries-unexpected.json").write_bytes(path.read_bytes())
    elif change == "modified":
        path.write_text(json.dumps(rows, indent=2))
    elif change in ("job", "queued", "discard", "absent"):
        if change == "job":
            rows[0]["receipt"]["status"] = "failed"
        elif change == "queued":
            rows[0]["queued"][0]["messageType"] = "unknown"
        elif change == "discard":
            rows[0]["queued"][0] = dict(kind="still", discarded="project changed")
        else:
            rows[0]["receipt"] = None
        path.write_text(json.dumps(rows))
    elif change == "cause":
        path = traces / "boundaries-still-accepted.json"
        rows = json.loads(path.read_text())
        rows[-1]["failure"]["code"] = "cancelled"
        path.write_text(json.dumps(rows))
    elif change == "partial":
        path = traces / "boundaries-keyed-frame-publication.json"
        rows = json.loads(path.read_text())
        rows[4]["published"] = []
        path.write_text(json.dumps(rows))
    elif change == "request":
        rows[0]["receipt"]["requestId"] = rows[1]["receipt"]["requestId"]
        path.write_text(json.dumps(rows))
    elif change == "engine":
        rows[0]["queued"][1]["engineIdentity"]["nativeExtensionSha256"] = "c" * 64
        path.write_text(json.dumps(rows))
    elif change == "save":
        (traces / rows[0]["case"] / "saved.f3d").write_bytes(b"changed")
    elif change == "output":
        Path(rows[0]["queued"][0]["publishedFiles"][0]).unlink()
    elif change == "digest":
        Path(rows[0]["queued"][0]["publishedFiles"][0]).write_bytes(b"changed")
    elif change == "extra-file":
        (traces / rows[0]["case"] / "exports" / "unexpected.json").write_bytes(b"leftover")
    after = e01_matrix.boundary_inventory(lane, wheel)
    assert after["passed"] is (change in {"none", "modified", "digest"})
    assert (after == before) is (change == "none")
    assert before["receipts"] == 145 and len(before["artifacts"]) == 63 + 217


@pytest.mark.parametrize("change", ["none", "still", "sidecar", "wheel", "code", "missing", "partial"])
def test_public_lane_binds_refusals_and_every_positive_file(tmp_path, change):
    import e01_matrix
    directory = tmp_path / "exports"
    directory.mkdir()
    wheel = {"nativePydSha256": "a" * 64, "wheelSha256": "b" * 64}
    engine = dict(adapterProfile=e01_matrix.EXPECTED_PROFILES["public-1.53.1"],
                  nativeExtensionSha256=wheel["nativePydSha256"], wheelSha256=wheel["wheelSha256"])
    stills = {}
    for scene in ("swiss", "bryce"):
        row = dict(dimensions=[320, 240], collision="Output already exists")
        for ext, key in [("png", "pngSha256"), ("json", "sidecarSha256")]:
            path = directory / f"{scene}.{ext}"
            path.write_bytes(scene.encode())
            row[key] = sha256_file(path)
        stills[scene] = row
    refused = {name: dict(code="capability_unsupported", outputFiles=[], missingCapabilities=["aov.depth"])
               for name in ("denoise", "depth", "hdri", "ibl_off", "mesh", "plate")}
    refused["depth"]["code"] = "aov_unavailable"
    refused["plate"]["code"] = "plate_depth_unavailable"
    if change == "still":
        (directory / "swiss.png").write_bytes(b"replaced")
    elif change == "sidecar":
        (directory / "bryce.json").write_bytes(b"replaced")
    elif change == "wheel":
        wheel["wheelSha256"] = "c" * 64
    elif change == "code":
        refused["plate"]["code"] = "capability_unsupported"
    elif change == "missing":
        del refused["denoise"]
    elif change == "partial":
        refused["hdri"]["outputFiles"] = ["image.png"]
    body = dict(engine=engine, stills=stills, refusals=refused)
    (tmp_path / "public-exports.json").write_text(json.dumps(body))
    assert e01_matrix.public_inventory(tmp_path, wheel)["passed"] is (change == "none")


@pytest.mark.parametrize("negative", [False, True])
@pytest.mark.parametrize("change", ["none", "copy", "module", "status", "exit", "absent", "cause"])
def test_baseline_requires_named_cases_and_failure_causes(negative, change):
    import a03_baseline as baseline

    messages = [
        'assert 0 == 1\n> assert reply["meshReport"]["meshesRendered"] == 1',
    ] * 3 + [
        "ImportError: cannot import name 'write_hdr' from 'forge3d.io'",
        "ValueError: model must be one of ('hosek-wilkie', 'preetham', 'approximate', 'aether')",
        "AssertionError: IBL off moved only 0 samples\nassert 0 > 1000",
        "RuntimeError: This Forge3D MapScene does not expose the in-memory frame required by the requested AOVs or denoise",
    ]
    cases = []
    for node, message in zip(baseline.SEVEN_NODE_IDS, messages, strict=True):
        path, name = node.split("::")
        cases.append(dict(classname=path.removesuffix(".py").replace("/", "."), name=name,
                          status="failed" if negative else "passed", detail=message if negative else None))
    result = dict(exitCode=int(negative), cases=cases,
                  totals=dict(tests=7, passed=0 if negative else 7, failures=7 if negative else 0,
                              errors=0, skipped=0))
    if change == "copy":
        cases[1] = cases[0]
    elif change == "module":
        cases[1]["classname"] = "other.test_studio_mesh_composite"
    elif change == "status":
        cases[5]["status"] = "skipped"
    elif change == "exit":
        result["exitCode"] = 2
    elif change == "absent":
        cases.pop()
    elif change == "cause":
        cases[4]["detail"] = cases[4]["name"] + "\nRuntimeError: worker stopped"
    if change == "none":
        assert len(baseline.verify_seven(result, negative=negative)) == (7 if negative else 0)
    else:
        with pytest.raises(RuntimeError):
            baseline.verify_seven(result, negative=negative)


def test_unguarded_baseline_has_no_inherited_wheel_verification(monkeypatch, tmp_path):
    import a03_baseline as baseline

    monkeypatch.setenv("FORGE3D_VERIFY_WHEEL", "unrelated.whl")
    env = baseline.make_lane_env(tmp_path)
    assert env["PYTHONPATH"] == str(tmp_path)
    assert "FORGE3D_VERIFY_WHEEL" not in env
