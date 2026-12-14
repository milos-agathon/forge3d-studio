
"""Negative controls for fresh final3 evidence verification."""

import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import f01_compatibility as compatibility
from phase_f_common import sha256_file


class CurrentUpstreamChecks(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name).resolve()

    def put(self, name, contents):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(contents, encoding="utf-8")
        return path

    def test_exact_execution_rejects_missing_duplicate_failed_and_changed_skips(self):
        ids = ["tests/test_named.py::test_passes", "tests/test_named.py::test_real_dependency"]
        skipped = {ids[1]: "real dependency unavailable"}
        original = dict(collectedIds=ids, collected=2, errors=0, failed=0, skipped=1,
                        passed=1, skippedIds=skipped)
        compatibility.exact_execution(original, ids, skipped)
        for changes in (
            dict(collectedIds=ids[:1], collected=1),
            dict(collectedIds=[ids[0], ids[0]]),
            dict(failed=1),
            dict(skippedIds={ids[1]: "unrecorded reason"}),
        ):
            with self.subTest(changes=changes), self.assertRaises(ValueError):
                compatibility.exact_execution({**original, **changes}, ids, skipped)

    def test_fresh_receipt_cannot_use_the_historical_candidate_identity(self):
        identity = {field: field for field in compatibility.IDENTITY_FIELDS}
        identity["engineWheelSha256"] = compatibility.EXPECTED_WHEELS["c07-candidate"][1]
        entry = dict(candidate="phase-e-current", path=compatibility.CURRENT_RECEIPT)
        register = dict(candidate=identity, evidenceCandidates={"phase-e-current": identity},
                        rows={"E01": {"evidence": [entry]}})
        with self.assertRaisesRegex(ValueError, "current final3 candidate"):
            compatibility.current_upstream(self.root, register, {}, {})

    def test_scene_pacing_requires_both_physical_runs(self):
        expected = [[-1, "label.compile"], [250, "label.composite"], [250, "frame.output"]]
        adapter = dict(status="ok", name="reference", backend="Vulkan",
                       device_type="DiscreteGpu", software_fallback=False)
        calls = dict(original=600, incremental=0, cold=600)
        public = dict(adapter=adapter, matching_frames=600, native_calls=calls, predicted=expected,
                      observed=expected, cold_seconds=20.0, incremental_seconds=1.0, speedup=20.0)
        fresh = dict(matching_frames=600, cold_seconds=10.0, incremental_seconds=1.0, speedup=10.0,
                     metric="SequenceResult.elapsed_seconds", phases={
                         name: dict(native_calls=count, adapter=adapter, predicted=expected, observed=expected)
                         for name, count in calls.items()
                     })
        self.put("public/public-scene-600.json", json.dumps(public))
        file = self.put("fresh/fresh-process-600.json", json.dumps(fresh))
        self.assertEqual(compatibility.verify_scene_pacing(self.root, Path, "reference")["frames"], 600)
        for patch_fields in (dict(matching_frames=599), dict(cold_seconds=9.0), dict(speedup=11.0)):
            file.write_text(json.dumps({**fresh, **patch_fields}), encoding="utf-8")
            with self.subTest(patch_fields=patch_fields), self.assertRaises(ValueError):
                compatibility.verify_scene_pacing(self.root, Path, "reference")

    def test_real_xarray_requires_both_actual_passes_and_the_exact_installed_native(self):
        wheel = self.put("final3.whl", "wheel")
        python = self.put("runtime/python.exe", "python")
        native = self.put("extract/forge3d/_forge3d.pyd", "native")
        log = self.put("xarray/raw.log", "2 passed")
        cases = "".join(f'<testcase classname="tests.test_dask_stub" name="{name.split("::")[-1]}"/>'
                        for name in compatibility.XARRAY_TESTS)
        xml = self.put("xarray/results.xml", f"<testsuite>{cases}</testsuite>")
        source = self.root / "source"
        manifest = {"wheelPath": str(wheel), "wheelSha256": sha256_file(wheel)}
        run = dict(
            command=[str(python), "-m", "pytest", "-q", "-p", "no:cacheprovider",
                     f"--basetemp={log.parent / 'temp'}", f"--junitxml={xml}",
                     "-rA", str(source / "tests/test_dask_stub.py")],
            env=dict(FORGE3D_STUDIO_PYTHON=str(python), PYTHONPATH=str(native.parents[1]),
                     FORGE3D_STUDIO_C07_TEST_SOURCE=str(source), PYTHONNOUSERSITE="1",
                     FORGE3D_NO_BOOTSTRAP="1", FORGE3D_VERIFY_WHEEL=str(wheel)),
            wheel=manifest["wheelSha256"], sourceSha="studio-head", check="6.1", exitCode=0,
            start="2026-12-13T04:05:06+00:00", end="2026-12-13T04:05:07+00:00",
            logSha256=sha256_file(log),
        )
        receipt = self.put("xarray/run.json", json.dumps(run))
        args = (receipt, xml, log, source, {"runtime": sha256_file(python)}, manifest,
                {"machine": {"studioHead": run["sourceSha"]}})
        with patch.object(compatibility, "C07_NATIVE_SHA256", sha256_file(native)):
            compatibility.verify_xarray(*args)
            xml.write_text(f"<testsuite>{cases.replace('/>', '><skipped/></testcase>', 1)}</testsuite>",
                           encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Unresolved"):
                compatibility.verify_xarray(*args)
            xml.write_text(f"<testsuite>{cases}</testsuite>", encoding="utf-8")
            native.write_text("different-native", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Real xarray"):
                compatibility.verify_xarray(*args)

    def test_historical_and_current_source_revision_pins_are_independent(self):
        historical_rev = "3990b31613bfdfa582ec42f2208931b2f141e7c8"
        current_rev = "32ccbde3373d732620c44e7eee1bcb3b4ef7c050"
        self.assertEqual(compatibility.HISTORICAL_C07_TEST_SOURCE_REVISION, historical_rev)
        self.assertEqual(compatibility.C07_TEST_SOURCE_REVISION, current_rev)

        def ref(relpath, payload):
            path = self.put(relpath, payload if isinstance(payload, str) else json.dumps(payload))
            return {"file": str(path), "sha256": sha256_file(path)}

        optional_test = "tests/test_source.py::test_optional_xarray"
        contracts_test = "tests/test_contracts.py::test_contract"
        gates_test = "tests/test_gates.py::test_gate"
        source_test = "tests/test_source.py::test_text"
        regression_test = "tests/test_reg.py::test_reg"
        det_cls, det_name = compatibility.DETERMINISTIC_UPSTREAM_TEST.split("::")
        det_classname = det_cls.removesuffix(".py").replace("/", ".")
        inventory = {
            "suites": {
                "upstreamContracts": [contracts_test],
                "upstreamGates": [gates_test],
                "upstreamSourceText": [source_test, optional_test],
                "upstreamRegression": [regression_test, compatibility.DETERMINISTIC_UPSTREAM_TEST],
            },
            "recordedSkips": {"upstreamRegression": {}},
        }
        contracts_ref = ref("contracts.json", {
            "sourceRevision": historical_rev, "passed": True,
            "wheelNativeSha256": compatibility.HISTORICAL_C07_NATIVE_SHA256,
            "junit": {"collectedIds": [contracts_test], "passed": 1, "failed": 0, "errors": 0, "skippedIds": {}},
        })
        gates_ref = ref("gates.json", {
            "c07InstalledIdentity": {"passed": True},
            "deterministicProfile": {"passed": True},
            "upstreamGates": {
                "passed": True,
                "junit": {"collectedIds": [gates_test], "passed": 1, "failed": 0, "errors": 0, "skippedIds": {}},
            },
            "upstreamSourceText": {
                "passed": True,
                "junit": {
                    "collectedIds": [source_test, optional_test], "passed": 1, "failed": 0, "errors": 0,
                    "skippedIds": {optional_test: "real dependency unavailable"},
                },
            },
        })
        self.put("E01-real-xarray-isolated/summary.json", json.dumps({
            "exitCode": 0, "testId": optional_test,
            "nativeExtensionSha256": compatibility.HISTORICAL_C07_NATIVE_SHA256,
            "wheelSha256": compatibility.HISTORICAL_C07_WHEEL_SHA256,
        }))
        initial_reg_ref = ref(
            "initial.xml",
            '<testsuite><testcase classname="tests.test_reg" name="test_reg"/></testsuite>',
        )
        det_ref = ref(
            "det.xml",
            f'<testsuite><testcase classname="{det_classname}" name="{det_name}"/></testsuite>',
        )
        stress_ref = ref("stress.json", {"mutations": 10000})
        self.put("E01-upstream-ssd-native/summary.json", json.dumps({
            "cases": {
                compatibility.NATIVE_MUTATION_STRESS_TEST: {
                    "exitCode": 0, "passed": True,
                    "junit": {"collectedIds": [compatibility.NATIVE_MUTATION_STRESS_TEST], "passed": 1},
                }
            }
        }))
        self.put("e01-upstream-ssd-identity.json", json.dumps({
            "cargoMetadataPassed": True, "revision": historical_rev, "assets": {},
        }))
        (self.root / "E01-c07-upstream-3990b316").mkdir(parents=True, exist_ok=True)

        def make_receipt_and_register(revision):
            receipt = self.put("e01-current-accepted.json", json.dumps({
                "passed": True,
                "upstream": {
                    "revision": revision,
                    "nativeExtensionSha256": compatibility.HISTORICAL_C07_NATIVE_SHA256,
                    "contracts": contracts_ref,
                    "gatesAndSourceText": gates_ref,
                    "initialRegression": initial_reg_ref,
                    "retries": [],
                    "deterministic": det_ref,
                    "nativeStress": stress_ref,
                },
            }))
            wheel_sha = compatibility.HISTORICAL_C07_WHEEL_SHA256
            register = {
                "candidate": {"engineWheelSha256": wheel_sha},
                "evidenceCandidates": {"phase-e-current": {"engineWheelSha256": wheel_sha}},
                "rows": {"E01": {"evidence": [{
                    "path": "e01-current-accepted.json",
                    "sha256": sha256_file(receipt),
                    "candidate": "phase-e-current",
                }]}},
            }
            wheels = {"c07-candidate": {
                "wheelSha256": wheel_sha,
                "nativePydSha256": compatibility.HISTORICAL_C07_NATIVE_SHA256,
            }}
            return register, wheels

        def fake_historical_git(cmd, **kwargs):
            if "rev-parse" in cmd:
                return f"{historical_rev}\n"
            if "status" in cmd:
                return ""
            raise AssertionError(f"Unexpected git command: {cmd}")

        register, wheels = make_receipt_and_register(historical_rev)
        with patch.object(compatibility.subprocess, "check_output", side_effect=fake_historical_git):
            result = compatibility.upstream(self.root, register, wheels, inventory)
            self.assertTrue(result["reusedForIdenticalEngine"])
            self.assertEqual(result["revision"], historical_rev)

            bad_register, bad_wheels = make_receipt_and_register(current_rev)
            with self.assertRaisesRegex(ValueError, "Engine inputs have changed"):
                compatibility.upstream(self.root, bad_register, bad_wheels, inventory)

        source = self.root / "c07-current-source"
        fixtures = {}
        for name in compatibility.C07_LFS_FIXTURES:
            path = self.put(f"c07-current-source/{name}", f"fixture:{name}")
            fixtures[name] = {"bytes": path.stat().st_size, "sha256": sha256_file(path)}
        recorded = {
            "passed": True,
            "revision": current_rev,
            "expectedRevision": current_rev,
            "verifiedFixtures": fixtures,
        }

        def fake_current_git(head_rev):
            def runner(cmd, **kwargs):
                if "rev-parse" in cmd:
                    return f"{head_rev}\n"
                if "status" in cmd:
                    return ""
                if "show" in cmd:
                    name = cmd[-1].split(":", 1)[1]
                    info = fixtures[name]
                    return (
                        "version https://git-lfs.github.com/spec/v1\n"
                        f"oid sha256:{info['sha256']}\n"
                        f"size {info['bytes']}\n"
                    )
                raise AssertionError(f"Unexpected git command: {cmd}")
            return runner

        with patch.object(compatibility.subprocess, "check_output", side_effect=fake_current_git(current_rev)):
            compatibility.checked_source(source, recorded)
            with self.assertRaisesRegex(ValueError, "Incomplete C07 source receipt"):
                compatibility.checked_source(
                    source, {**recorded, "revision": historical_rev, "expectedRevision": historical_rev}
                )
        with patch.object(compatibility.subprocess, "check_output", side_effect=fake_current_git(historical_rev)):
            with self.assertRaisesRegex(ValueError, "C07 source revision or tracked inputs changed"):
                compatibility.checked_source(source, recorded)


if __name__ == "__main__":
    unittest.main()

