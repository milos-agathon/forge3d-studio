"""Negative controls for release metrics and raw viewport evidence."""

import tempfile
import unittest
from pathlib import Path

from f01_performance import memory, stats, summarized
from f01_procedures import MATRIX, check_frames, check_trace, fault_matrix, procedure
from phase_f_common import sha256_file


class ClosureChecks(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)

    def test_verification_inventory_includes_the_transaction_runner_and_probe_imports(self):
        import re
        from f01_closure import proof_inputs
        from phase_f_common import REPO

        inputs = proof_inputs()
        required = {"scripts/phase-f/transactions/" + name
                    for name in ("Cargo.toml", "Cargo.lock", "transactions.rs", "build.rs")}
        required.update({"crates/studio-core/tests/performance.rs", "scripts/vp30-33/page.mjs",
                         "docs/forge3d-studio-release-roadmap.html", "tests/test_phase_f_release.py",
                         "scripts/phase-f/defects.json", "scripts/phase-f/defect_gate.py", "tests/test_defect_gate.py",
                         "scripts/phase-a/integrated_freeze.py", "scripts/phase-a/integrated_identity.py",
                         "scripts/phase-e/motion_audit.py", "tests/test_phase1_measurement.py",
                         "scripts/rev3/verify_ci.py", "tests/test_phase1_inputs.py", "scripts/runtime-archive.mjs",
                         "contracts/renderer-contract/v1/schema.json", "contracts/renderer-contract/v1/python_validator.py"})
        required.update(p.relative_to(REPO).as_posix()
                        for p in (REPO / "scripts/phase-f").glob("test_*.py"))
        for key in inputs:
            if not key.endswith(".mjs"):
                continue
            source = REPO / key
            for specifier in re.findall(r"""(?:from\s+|import\s*\(\s*)['"](\.[^'"]+)['"]""",
                                        source.read_text(encoding="utf-8-sig")):
                imported = (source.parent / specifier).resolve().relative_to(REPO)
                if imported.parts[0] == "scripts":
                    required.add(imported.as_posix())
        self.assertEqual(required - inputs.keys(), set())
        for key in required:
            self.assertEqual(inputs[key], sha256_file(REPO / key))

    def test_guest_inventory_excludes_only_disposable_browser_storage(self):
        from f01_closure import guest_files

        keep = {"launch.json", "receipt/network1.etl", "receipt/vm-receipt.json",
                "receipt/faults/runtime/shell.log", "receipt/faults/interactive-exit.json",
                "receipt/faults/EBWebView-observations.json"}
        omit = {"receipt/faults/runtime/webview/EBWebView/Default/Cookies",
                "receipt/sub/ebwebview/Default/Cache/data_0", "overlay.qcow2"}
        for name in keep | omit:
            path = self.root / name
            path.parent.mkdir(exist_ok=True, parents=True)
            path.write_bytes(b"fixture")
        self.assertEqual({p.relative_to(self.root).as_posix() for p in guest_files(self.root)}, keep)

    def test_taskbar_icon_needs_the_installed_mountain_shape(self):
        from PIL import Image
        from f01_guests import taskbar_glyph
        from phase_f_common import REPO

        with Image.open(REPO / "src-tauri/icons/32x32.png") as original:
            row = Image.new("RGB",(230,40),(30,30,30))
            row.paste((242,146,40),(15,12,35,27))
            self.assertLess(taskbar_glyph(row,original)[0],0.80)
            row.paste(original.resize((24,24),Image.Resampling.LANCZOS),(175,8))
            self.assertEqual(taskbar_glyph(row,original),(1.0,(175,8,24)))

    def test_installed_capture_and_speech_must_belong_to_studio(self):
        from f01_guests import check_reader_focus

        native = dict(studioPid=42, foregroundBefore=42, foregroundAfter=42)
        speech = dict(foregroundPid=55, foregroundRootPid=42,
                      capturedUtc="2026-12-12T21:15:30.407762+01:00")
        observed = dict(since="2026-12-12T20:15:30.007Z", actual=speech)
        check_reader_focus(native, [observed])
        for field in native:
            with self.subTest(field=field), self.assertRaisesRegex(ValueError, "foreground"):
                check_reader_focus(dict(native, **{field: 55}), [observed])
        with self.assertRaisesRegex(ValueError, "foreground"):
            check_reader_focus(native, [dict(observed, actual=dict(speech, foregroundRootPid=51))])
        with self.assertRaisesRegex(ValueError, "stale"):
            check_reader_focus(native, [dict(observed, since="2026-12-12T20:15:30.501Z")])

    def test_bootstrap_verifies_a_clean_start_and_real_network_traffic(self):
        from f01_guests import check_bootstrap

        edge = dict(id=5156, application=r"\device\disk\MicrosoftEdgeUpdate.exe",
                    destination="192.0.2.1", port="443")
        connection = dict(readyUtc="2026-12-12T21:15:30Z", connectedUtc="2026-12-12T21:15:38Z",
                          webView2=None, addresses=["192.0.2.1"])
        receipt = dict(webView2Before=None, onlineConnection=connection,
                       network=dict(blocked=False, capture="pktmon", external=[edge]))
        check_bootstrap(receipt)
        for change in (dict(webView2="already installed"), dict(connectedUtc="2026-12-12T21:15:29Z"),
                       dict(addresses=[])):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "bootstrap"):
                check_bootstrap(dict(receipt, onlineConnection={**connection, **change}))
        for change in (dict(id=5157), dict(application="other.exe"), dict(destination="127.0.0.1")):
            with self.subTest(change=change), self.assertRaisesRegex(ValueError, "bootstrap"):
                check_bootstrap(dict(receipt, network=dict(receipt["network"], external=[{**edge, **change}])))

    def test_lifecycle_links_every_transition_to_the_correct_setup_and_shell(self):
        from f01_guests import lifecycle_installs

        old = dict(studioInstallerSha256="prior", studioShellSha256="old")
        current = dict(installers={"Standard": "standard", "Offline": "offline"}, shellSha256="new")
        steps = [dict(label=label, installerSha256=setup, shellSha256="old" if setup=="prior" else "new",
                      exitCode=0) for label,setup in [
            ("first-install","prior"), ("upgrade","standard"), ("standard-to-offline","offline"),
            ("repair","offline"), ("offline-to-standard","standard"), ("reinstall","offline"),
            ("rollback","prior"), ("standard-faults","standard")]]
        lifecycle_installs(steps, current, old)
        for i in range(len(steps)):
            for key, value in (("installerSha256","other"), ("shellSha256","other"), ("exitCode",1)):
                altered = [dict(s) for s in steps]
                altered[i][key] = value
                with self.subTest(step=i, key=key), self.assertRaisesRegex(ValueError, "lifecycle"):
                    lifecycle_installs(altered, current, old)
        with self.assertRaisesRegex(ValueError, "sequence"):
            lifecycle_installs(steps[1:] + steps[:1], current, old)

    def test_guest_requires_its_own_successful_worker_exit(self):
        from f01_guests import desktop_exits
        from phase_f_common import write

        prefix = "publication_desktop_"
        marker = dict(runId="a"*32, utc="2026-12-12T10:16:00.0000000Z", exitCode=0, error=None)
        launch = dict(runId=marker["runId"], started="2026-12-12T10:00:00.0000000Z", marker=marker)
        write(self.root / (prefix + "launcher-state.json"), launch)
        exit_file = self.root / (prefix + "interactive-exit.json")
        trace = self.root / (prefix + "worker-trace.log")
        trace.write_text("starting Studio\nready on port 1234\nstop requested\nStudio exited\n")
        for change in (dict(runId="b"*32), dict(exitCode=1), dict(error="lost worker")):
            write(exit_file, {**marker, **change})
            with self.assertRaises(ValueError):
                desktop_exits(self.root, "publication")
        write(exit_file, marker)
        self.assertEqual(len(desktop_exits(self.root, "publication")), 1)
        trace.write_text("starting Studio\nready on port 1234\nstop requested\n")
        with self.assertRaises(ValueError):
            desktop_exits(self.root, "publication")

    def test_selected_runs_are_complete_and_belong_to_one_build(self):
        from f01_closure import LANES, validate_selection
        from f01_release_probes import ROUTES

        identity = {"sourceFingerprint": "A", "installers": {"Offline": "b", "Standard": "c"}}
        guests = {k: i for i, k in enumerate(LANES, 1)}
        selection = dict(candidate=identity, guests=guests, routes=dict.fromkeys(ROUTES, 1),
                         baseline="perf-matched-1/e05-ABCD", current="perf-matched-1/e05-WXYZ",
                         vp11=1, contracts=2, desktop="e02-desktop")
        validate_selection(selection, identity)
        for change in (dict(candidate={**identity, "installers": {"Offline": "d", "Standard": "c"}}),
                       dict(routes={**selection["routes"], "memory": True}),
                       dict(routes={"picker": 1}), dict(baseline="../other-host"),
                       dict(guests=dict.fromkeys(LANES, 12)), dict(guests={**guests, "external": 999})):
            with self.assertRaises(ValueError):
                validate_selection({**selection, **change}, identity)

    def test_no_extra_blocker_can_be_cleared_by_the_replay(self):
        from f01_closure import check_gaps, REMAINING
        from f01_continuation import CONTINUATION_GAPS
        from f01_ledger import REGISTER
        from phase_f_common import load

        rows = load(REGISTER)["rows"]
        for key, reasons in CONTINUATION_GAPS.items():
            rows[key]["blockers"] = [reasons]
        check_gaps(rows)
        self.assertEqual(len(REMAINING), 35)
        for key in ("1.7", "W.4", "E04", "0.1"):
            rows[key]["blockers"].append({"kind": "regression", "detail": "unknown case"})
            with self.assertRaisesRegex(ValueError, "Unexpected blocker"):
                check_gaps(rows)
            rows[key]["blockers"].pop()
        rows["W.4"]["deferred"].append("installation")
        with self.assertRaisesRegex(ValueError, "deferral"):
            check_gaps(rows)

    def test_missing_or_unreferenced_coverage_cannot_qualify(self):
        from f01_closure import requirements, check_coverage

        complete = requirements()
        check_coverage(complete)
        for row, name in (("W.4", "lifecycle"), ("1.8", "publication"), ("2.1", "installed-accessibility"),
                          ("6.7", "latency"), ("6.4", "procedures"), ("0.1", "performance")):
            self.assertIn(name, complete[row])
            with self.assertRaisesRegex(ValueError, "Incomplete coverage"):
                check_coverage({**complete, row: complete[row] - {name}})

    def test_missing_raw_evidence_blocks_a_handoff_even_with_green_summaries(self):
        from f01_ledger import check_release_evidence
        from f01_closure import checked_files

        root = self.root
        proof = root / "proof.json"
        proof.write_text("{}")
        self.assertEqual(checked_files(root, [proof]), {"proof.json": sha256_file(proof)})
        receipt = {"releaseEvidence": {"path": "proof.json", "sha256": sha256_file(proof)}}
        proof.write_text('{"tampered": true}')
        result = check_release_evidence(receipt, {"before": root, "candidate": root})
        self.assertFalse(result["passed"])
        self.assertIn("changed", result["problem"])
        self.assertFalse(check_release_evidence(receipt, {"candidate": root})["passed"])
        proof.unlink()
        with self.assertRaises(ValueError):
            checked_files(root, [proof])
        with self.assertRaises(ValueError):
            checked_files(root, [])

    def test_original_reader_receipt_must_be_present_and_unambiguous(self):
        from f01_closure import paired_files
        from phase_f_common import write

        measured = self.root / "perf-matched-1/e05-a"
        receipt = self.root / "reader-1/narrator-receipt.json"
        observation = dict(exeSha256="a" * 64, passed=True, observations=["restore"])
        write(measured / "e05-summary.json", dict(accessibility=dict(reader=observation)))
        write(receipt, {**observation, "exeSha256": "b" * 64})
        with self.assertRaisesRegex(ValueError, "reader receipt"):
            paired_files(self.root, measured)
        write(receipt, observation)
        self.assertIn(receipt, paired_files(self.root, measured))
        write(self.root / "reader-2/narrator-receipt.json", observation)
        with self.assertRaisesRegex(ValueError, "reader receipt"):
            paired_files(self.root, measured)

    def test_fault_matrix_index_keeps_actual_comparison_images(self):
        from f01_closure import procedure_frames

        path = self.root / "E03-retry/vp36/healthy-C/visible.png"
        path.parent.mkdir(parents=True)
        path.write_bytes(b"visible")
        frames = dict(before=dict(file=path.name, sha256=sha256_file(path)))
        reviewed = {"procedures": {"vp36": "E03-retry"}}
        result = {"procedures": {"34": {"checks": {"healthy-C": {"frames": frames}}}}}
        self.assertEqual(list(procedure_frames(self.root, reviewed, result)), [path])
        path.write_bytes(b"changed")
        with self.assertRaisesRegex(ValueError, "Changed comparison frame"):
            list(procedure_frames(self.root, reviewed, result))

    def test_refusal_must_hit_the_resize_and_follow_the_half_size_sequence(self):
        from f01_release_probes import check_refusals

        gpu = [dict(w=720, h=662, viewport=[1366, 768])]
        cpu = [dict(w=634, h=614, viewport=[1280, 720]), *gpu,
               dict(w=360, h=331, viewport=[1366, 768]), dict(w=180, h=165, viewport=[1366, 768])]
        check_refusals(gpu, cpu)
        for stale in (dict(w=794, h=794, viewport=[1440, 900]), dict(w=794, h=794, viewport=[1280, 720])):
            with self.assertRaises(ValueError):
                check_refusals(gpu, [stale, *cpu[1:]])
        with self.assertRaises(ValueError):
            check_refusals(gpu, cpu[:-1])
        with self.assertRaises(ValueError):
            check_refusals(gpu * 2, cpu)

    def test_new_dialog_must_match_launch_dimensions_after_refresh(self):
        from f01_release_probes import check_dialog

        preset = dict(id="bryce", available=True, grid=[1024, 1024], description="Bryce Canyon")
        screen = [dict(id="preset-bryce", detail="1024 × 1024 · 2000–2500 m")]
        dialog = dict(bryce="Bryce Canyon\n1024 × 1024 px")
        check_dialog([preset], screen, dialog, True)
        for value in ("Bryce Canyon\n—", "Bryce Canyon\n512 × 1024 px", "1024 × 1024 px"):
            with self.assertRaises(ValueError):
                check_dialog([preset], screen, {"bryce": value}, True)
        with self.assertRaises(ValueError):
            check_dialog([preset], screen, {}, True)

    def test_partial_or_skipped_contract_suite_is_not_a_pass(self):
        from f01_support import check_tap

        log = self.root / "example.tap"
        lines = ("TAP version 13\nok 1 - success\n1..1\n# tests 1\n# suites 0\n# pass 1\n"
                 "# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n")
        log.write_text(lines)
        self.assertEqual(check_tap(log, ["success"]), ["success"])
        for damaged in (lines.replace("ok 1", "not ok 1"), lines.replace("skipped 0", "skipped 1"),
                        lines.replace("success", "wrong case"), lines + "ok 2 - duplicate\n"):
            log.write_text(damaged)
            with self.assertRaises(ValueError):
                check_tap(log, ["success"])

    def test_hosting_requires_all_distinct_pins_and_actual_response_digests(self):
        from f01_support import verify_hosting

        pins = {f"assets/{i}": str(i) * 64 for i in range(8)}
        rows = [dict(relative=name, sha256=value, passed=True, bytes=20,
                     observed=dict(status=200, bytes=20, sha256=value)) for name, value in pins.items()]
        verify_hosting(rows, pins)
        for changed in (rows[:-1], [*rows[:-1], rows[0]], [*rows[:-1], {**rows[-1], "passed": False}]):
            with self.assertRaises(ValueError):
                verify_hosting(changed, pins)
        rows[0]["observed"]["sha256"] = rows[1]["sha256"]
        with self.assertRaises(ValueError):
            verify_hosting(rows, pins)

    def test_p95_nearest_rank_and_drop_threshold(self):
        samples = [1] * 19 + [900]
        summary = stats(samples)
        self.assertEqual((summary["p95Ms"], summary["drops"], summary["worstMs"]), (1, 1, 900))
        self.assertEqual(stats([33.3, 33.31])["drops"], 1)
        self.assertEqual(stats([1, 2, 3, 4])["medianMs"], 2.5)
        with self.assertRaises(ValueError):
            summarized(samples, {**summary, "p95Ms": 900})
        with self.assertRaises(ValueError):
            stats([1, float("nan")])

    def test_peak_sums_only_simultaneous_process_samples(self):
        def sample(t, a, b):
            return {"timeMs": t, "processes": [{"pid": 7, "privateBytes": a}, {"pid": 9, "privateBytes": b}],
                    "gpu": [{"pid": 9, "committed": 123, "dedicated": 100, "shared": 23}]}
        rows = [sample(500, 60, 10), sample(2900, 20, 80), sample(5100, 20, 20)]
        data = {"memorySamples": rows}
        expected = {"privatePeakBytes": 100, "gpuCommittedPeakBytes": 123}
        self.assertEqual(memory(data, 0, 6000, expected), expected)
        with self.assertRaises(ValueError):
            memory(data, 0, 6000, {**expected, "privatePeakBytes": 140})
        rows[1]["gpu"][0]["pid"] = 300
        with self.assertRaises(ValueError):
            memory(data, 0, 6000, expected)
        rows.pop(1)
        with self.assertRaises(ValueError):
            memory(data, 0, 6000, expected)

    def test_screenshot_bytes_and_path_must_match(self):
        case = self.root / "healthy-C"
        case.mkdir()
        image = case / "viewport.png"
        image.write_bytes(b"fixture")
        reference = {"pixelsFile": image.name, "sha256": sha256_file(image)}
        row = {"frames": {"before": reference}}
        self.assertIn("before", check_frames(self.root, case.name, row))
        reference["pixelsFile"] = "../healthy-C/viewport.png"
        with self.assertRaises(ValueError):
            check_frames(self.root, case.name, row)
        reference["pixelsFile"] = image.name
        image.write_bytes(b"changed")
        with self.assertRaises(ValueError):
            check_frames(self.root, case.name, row)

    def test_incomplete_or_wrong_shell_cannot_inherit_success(self):
        cases = {k: {"passed": True, "candidateShell": {"sha256": "wrong"}} for k in MATRIX}
        with self.assertRaisesRegex(ValueError, "wrong binary"):
            fault_matrix(self.root, cases, "intended")
        cases.pop("loss-mid-drag")
        with self.assertRaisesRegex(ValueError, "Incomplete VP-34"):
            fault_matrix(self.root, cases, "intended")
        with self.assertRaisesRegex(ValueError, "Unexpected cases"):
            procedure("vp36", self.root, {"passed": True, "cases": cases}, {"shellSha256": "intended"})

    def test_retired_renderer_or_runtime_exceptions_are_fatal(self):
        trace = {"errors": [], "uncaught": [], "network": ["request"], "contexts": []}
        check_trace(trace, "good")
        for patch in ({"errors": ["error"]}, {"uncaught": ["rejection"]}, {"network": []},
                      {"contexts": [{"name": "webgl2", "result": "WebGL2RenderingContext"}]}):
            with self.assertRaises(ValueError):
                check_trace({**trace, **patch}, "bad")
