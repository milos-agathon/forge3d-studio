"""F02 staging stops on drift, unsuitable signatures and unsafe installer inputs."""

import base64
import csv
import hashlib
import io
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

from f02_release import wheel_check
import f02_preparation as prep


class PreparationChecks(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.wheel = self.root / "fixture.whl"
        self.member = "fixture/engine.pyd"
        self.record = "fixture-0.dist-info/RECORD"
        files = {
            self.member: b"original",
            "fixture-0.dist-info/METADATA": b"Version: 0.1\n",
            "fixture/data.txt": b"frozen",
        }
        table = io.StringIO(newline="")
        writer = csv.writer(table)
        with zipfile.ZipFile(self.wheel, "x") as archive:
            for name, data in files.items():
                archive.writestr(name, data)
                digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode().rstrip("=")
                writer.writerow((name, "sha256=" + digest, str(len(data))))
            writer.writerow((self.record, "", ""))
            archive.writestr(self.record, table.getvalue())

    def test_record_rewrite_is_limited_to_native_member(self):
        # Exercise only ZIP formatting here. Arbitrary replacement bytes fail the signature gate.
        rebuilt = self.root / "repacked.whl"
        prep.repack(self.wheel, rebuilt, {self.member: b"longer replacement"})
        self.assertTrue(wheel_check(rebuilt)["passed"])
        with zipfile.ZipFile(self.wheel) as source, zipfile.ZipFile(rebuilt) as final:
            self.assertEqual(source.namelist(), final.namelist())
            self.assertEqual(final.read("fixture/data.txt"), b"frozen")
            rows = {r[0]: r[1:] for r in csv.reader(io.StringIO(final.read(self.record).decode()))}
            self.assertEqual(rows[self.member][-1], str(len(b"longer replacement")))
            self.assertEqual(rows[self.record], ["", ""])
        for bad in ({"other.pyd": b"changed"}, {"fixture/data.txt": b"changed"}, {}):
            with self.assertRaises(ValueError):
                prep.repack(self.wheel, self.root / "bad.whl", bad)

    def test_bad_chain_or_different_signer_does_not_authorize_repacking(self):
        good = {
            "status": "Valid",
            "timestamped": True,
            "chain": {"built": True},
            "thumbprint": "A" * 40,
            "subject": "Unit test",
        }
        path = self.root / "sample.pyd"
        path.write_bytes(b"fixture")
        with patch.object(prep, "authenticode", return_value=good):
            with self.assertRaises(ValueError):
                prep.accept(path.read_bytes(), path, "A" * 40)
        with patch.object(prep, "equivalent", return_value={"passed": True, "relation": "signed"}):
            for change in (
                {"status": "NotSigned"},
                {"timestamped": False},
                {"thumbprint": "B" * 40},
                {"chain": {"built": False}},
            ):
                with patch.object(prep, "authenticode", return_value={**good, **change}):
                    with self.assertRaises(ValueError):
                        prep.accept(b"old", path, "A" * 40)
            with patch.object(prep, "authenticode", return_value=good):
                self.assertEqual(prep.accept(b"old", path, "A" * 40), b"fixture")

    def test_preparation_refuses_mixed_or_unqualified_handoffs(self):
        candidate = {"shellSha256": "a" * 64}
        handoff = {
            "candidate": candidate,
            "candidateVerified": True,
            "studioRelease": {"promotableToF02": True, "blockedRows": []},
            "engineConvergence": {"passed": True},
        }
        manifest = {
            "candidate": candidate,
            "f01HandoffSha256": "b" * 64,
            "presigningPassed": True,
            "checks": {key: {"passed": True} for key in prep.GATES},
        }
        prep.eligible(manifest, handoff, "b" * 64)
        for change in (
            {"candidateVerified": False},
            {"candidate": {}},
            {"engineConvergence": {"passed": False}},
            {"studioRelease": {"promotableToF02": True, "blockedRows": ["W.4"]}},
        ):
            with self.assertRaises(ValueError):
                prep.eligible(manifest, {**handoff, **change}, "b" * 64)
        with self.assertRaises(ValueError):
            prep.eligible(manifest, handoff, "e" * 64)
        incomplete = {**manifest, "checks": {**manifest["checks"], "reextracted": {"passed": False}}}
        with self.assertRaises(ValueError):
            prep.eligible(incomplete, handoff, "b" * 64)

    def test_nsis_reuses_the_original_uninstaller_only_after_comparison(self):
        script = (
            prep.EMPTY + "\n" + prep.HOOK + "\n" + prep.OUTPUT + '\n!define MAINBINARYSRCPATH "marked.exe"\n'
        )
        result = prep.nsis_script(script, "marked.exe")
        self.assertIn('fc /b "%1" "tested.exe"', result)
        self.assertIn('&& copy /b /y "approved.exe" "%1"', result)
        # NSIS assigns the source basename to File when /oname is absent.
        self.assertIn('!define MAINBINARYSRCPATH "forge3d-studio-shell.exe"', result)
        for bad in (
            script + prep.HOOK,
            script.replace(prep.OUTPUT, ""),
            script.replace(prep.EMPTY, ""),
            script.replace("marked.exe", "other.exe"),
            script + "\n!system 'echo unexpected'\n",
        ):
            with self.assertRaises(ValueError):
                prep.nsis_script(bad, "marked.exe")
