"""Regression cases for clean builds and installer helper inventories."""
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import patch

import f01_probes
from f02_release import signature_policy


class ReleaseInputs(unittest.TestCase):
    def test_long_build_output_keeps_exact_named_test(self):
        name = "concurrent_groups_commit_once_and_redo_preserves_duplicate_and_relink"
        result = SimpleNamespace(returncode=0, stdout=f"test commands::{name} ... ok\n", stderr="Compiling dependencies\n"*500)
        with patch.object(f01_probes.subprocess, "run", return_value=result):
            self.assertTrue(f01_probes.session_sequencing(Path.cwd())["passed"])
            result.stdout = "running 0 tests\n"
            self.assertFalse(f01_probes.session_sequencing(Path.cwd())["passed"])

    def test_installer_helper_is_checked_against_tested_hash(self):
        setups = {f"x-{edition}.exe": {"product":"studio", "sha256":edition} for edition in ("Standard","Offline")}
        variants = dict(Standard={"files":{}}, Offline={"files":{"MicrosoftEdgeWebView2.exe":{"sha256":"ms"}}})
        dll = {"sha256":"p", "testedSha256":"p", "passed":True}
        variants["Offline"]["plugins"] = {"$PLUGINSDIR/System.dll":dll, "$PLUGINSDIR/banner.bmp":{}}
        manifest = {"files":setups, "checks":{"reextracted":{"variants":variants}}}
        rows = [dict(file=n, sha256=v["sha256"]) for n,v in setups.items()]
        name = "Offline-plugins/$PLUGINSDIR/System.dll"
        rows += [dict(file="Offline/MicrosoftEdgeWebView2.exe",sha256="ms"), dict(file=name,sha256="p")]
        for row in rows:
            row.update(product="studio",thirdParty=row["sha256"]=="ms",status="Valid",passed=True,thumbprint="A")
        def check():
            return signature_policy(manifest,rows,"studio")
        self.assertTrue(check()["passed"])
        self.assertEqual(check()["missingOrChanged"], [])
        dll["testedSha256"]="other"
        self.assertFalse(check()["passed"])
        dll["testedSha256"]="p"
        rows[-1].update(status="NotSigned",passed=False,thumbprint=None)
        self.assertFalse(check()["passed"])
        rows[-1].update(status="HashMismatch")
        manifest["studioDistribution"]="github"
        self.assertFalse(check()["passed"])
        rows.pop()
        self.assertIn(name,check()["missingOrChanged"])
