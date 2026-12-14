"""F02 must compare private NSIS helpers, even when the application payload is unchanged."""
import hashlib
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import f02_release as release
import licenses
from phase_f_common import load


SHELL = "forge3d-studio-shell.exe"
PLUGIN = "$PLUGINSDIR/StartMenu.dll"


def sha(content):
    return hashlib.sha256(content).hexdigest()


class InstallerPluginTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.final = self.root / "final"
        self.original = self.root / "qualified"
        self.final.mkdir()
        self.original.mkdir()
        self.variants = []
        self.changed = False
        for edition in ("Standard", "Offline"):
            name = edition + ".exe"
            setup = edition.encode("ascii")
            (self.original / name).write_bytes(setup)
            (self.final / name).write_bytes(setup)
            self.variants.append(dict(variant=edition, filename=name, setupSha256=sha(setup),
                                      archiveMembers=[SHELL, PLUGIN],
                                      files={SHELL: dict(bytes=5, sha256=sha(b"shell"))}))

    def extract(self, command, **kwargs):
        listing = "Path = package.exe\nType = Nsis\nPath = " + SHELL + "\nPath = " + PLUGIN + "\n"
        if command[1] == "l":
            return subprocess.CompletedProcess(command, 0, stdout=listing, stderr="")
        self.assertEqual(command[1], "x")
        target = Path(next(v[2:] for v in command if v.startswith("-o")))
        source = next(Path(v) for v in command if v.endswith(".exe") and Path(v).is_absolute())
        args = [v.replace("\\", "/") for v in command[command.index(str(source)) + 1:]]
        for k, body in ((SHELL, b"shell"), (PLUGIN, b"plugin")):
            if args and k not in args:
                continue
            if k == PLUGIN and self.changed and source == self.final / "Offline.exe":
                body = b"change"
            dest = target / k
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(body)
        return subprocess.CompletedProcess(command, 0, stdout="", stderr="")

    def verify(self, *, signed=False, tested=True):
        if signed:
            (self.final / "Offline.exe").write_bytes(b"rebuilt wrapper")
        with patch.object(release.subprocess, "run", side_effect=self.extract), \
             patch.object(release.pe_image, "is_signed", return_value=signed):
            return release.reextract(self.final, Path("7z.exe"), {"variants": self.variants},
                                     self.root / "fresh", tested_packages=self.original if tested else None)

    def test_unchanged_installer_hash_covers_plugins(self):
        result = self.verify(tested=False)
        self.assertTrue(result["passed"], result["problems"])
        for variant in result["variants"].values():
            self.assertEqual(variant["plugins"][PLUGIN]["sha256"], sha(b"plugin"))
            self.assertEqual(variant["plugins"][PLUGIN]["bytes"], 6)
            self.assertTrue(variant["plugins"][PLUGIN]["passed"])
            self.assertEqual(set(variant["files"]), {SHELL})

    def test_signed_wrapper_can_retain_original_plugins(self):
        result = self.verify(signed=True)
        self.assertTrue(result["passed"], result["problems"])
        row = result["variants"]["Offline"]["plugins"][PLUGIN]
        self.assertEqual(row["sha256"], row["testedSha256"])
        self.assertEqual(row["testedSha256"], sha(b"plugin"))

    def test_same_size_replacement_fails(self):
        self.changed = True
        result = self.verify(signed=True)
        self.assertFalse(result["passed"])
        self.assertFalse(result["variants"]["Offline"]["plugins"][PLUGIN]["passed"])
        self.assertIn(PLUGIN, str(result["problems"]))

    def test_signed_wrapper_needs_qualified_setup(self):
        result = self.verify(signed=True, tested=False)
        self.assertFalse(result["passed"])
        self.assertIn("qualified installer", str(result["problems"]))

    def test_changed_reference_is_not_a_qualified_setup(self):
        (self.original / "Offline.exe").write_bytes(b"different original")
        result = self.verify(signed=True)
        self.assertFalse(result["passed"])
        self.assertIn("qualified installer", str(result["problems"]))

    def test_repeated_archive_names_are_rejected(self):
        item = self.variants[0]
        item["archiveMembers"].append(PLUGIN.upper())
        listing = "Type = Nsis\nPath = bundle.exe\n" + "".join("Path = " + n + "\n" for n in item["archiveMembers"])
        self.assertFalse(release.matches_archive_inventory(listing, item))


class HelperRightsTests(unittest.TestCase):
    def setUp(self):
        self.register = load(Path(__file__).with_name("f02_licenses.json"))

    def test_sourced_plugins_match_only_the_registered_hash(self):
        helpers = self.register.get("installerHelpers", {})
        self.assertEqual(len(helpers), 6)
        payload = {name: {"sha256": r["sha256"]} for name, r in helpers.items()}
        allowed = set(self.register["permitted"])
        self.assertTrue(all(v["passed"] for v in licenses.data_and_binaries(self.register, allowed, payload, "")))
        payload[PLUGIN]["sha256"] = sha(b"different")
        failed = [v for v in licenses.data_and_binaries(self.register, allowed, payload, "") if not v["passed"]]
        self.assertEqual([v["item"] for v in failed], [PLUGIN])
        self.assertIn("helper", str(failed[0]["problems"]))

    def test_falling_back_to_an_unpinned_binary_is_not_sufficient(self):
        self.register["binaries"][PLUGIN] = dict(source="NSIS", license="Zlib")
        self.register.pop("installerHelpers", None)
        records = licenses.data_and_binaries(self.register, set(self.register["permitted"]),
                                              {PLUGIN: {"sha256": sha(b"any file")}}, "")
        self.assertFalse(records[0]["passed"])

    def test_land_cover_attribution_records_the_modification(self):
        repo = Path(__file__).resolve().parents[2]
        member = "assets/tif/switzerland_land_cover.tif"
        disclosure = "Cropped and rendered in color."
        displayed = (repo / "src/components/AboutDialog.tsx").read_text(encoding="utf-8")
        self.assertIn(disclosure, displayed)
        for inventory in (self.register, load(repo / "scripts/rev3/data-rights.json")):
            item = inventory["starterData"][member]
            payload = {member: {"sha256": item["sha256"]}}
            self.assertIn("Impact Observatory, Microsoft and Esri", item["attribution"])
            self.assertIn(disclosure, item["attribution"])
            allowed = set(inventory["permitted"])
            self.assertTrue(licenses.data_and_binaries(inventory, allowed, payload, displayed)[0]["passed"])
            missing = displayed.replace(disclosure, "")
            self.assertFalse(licenses.data_and_binaries(inventory, allowed, payload, missing)[0]["passed"])

    def test_notice_is_saved_and_checked_by_digest(self):
        with tempfile.TemporaryDirectory() as folder:
            dest = Path(folder)
            result = licenses.installer_notices(self.register, dest)
            self.assertTrue(result["passed"])
            body = (dest / result["file"]).read_bytes()
            self.assertEqual(sha(body), result["sha256"])
            self.assertIn(b"The Commons Conservancy", body)
            self.assertIn(b"SPECIAL EXCEPTION FOR LZMA", body)
            self.register["installerNoticeSha256"] = "0"*64
            with tempfile.TemporaryDirectory() as other:
                self.assertFalse(licenses.installer_notices(self.register, Path(other))["passed"])
