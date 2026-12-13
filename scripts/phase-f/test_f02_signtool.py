"""An explicit authorization is required before SignTool can access the user's certificate."""

import hashlib
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

import f02_signtool as sign
from phase_f_common import sha256_file, write


class SigningChecks(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.request = self.root / "request.json"
        self.output = self.root / "copies"
        self.tool = self.root / "signtool.exe"
        self.tool.write_bytes(b"fixture")
        self.name = "forge3d/_forge3d.pyd"
        self.member = self.root / "to-sign" / self.name
        self.member.parent.mkdir(parents=True)
        self.member.write_bytes(b"test bytes")
        self.sha = sha256_file(self.member)
        self.payload = dict(
            product="engine", files={self.name: self.sha}, manifestSha256="a" * 64, buildInputs={}
        )
        write(self.request, self.payload)
        self.options = dict(
            thumbprint="1" * 40,
            timestamp="https://tsa.example.test/rfc3161",
            sdk=self.tool,
            out=self.output,
            approval=sha256_file(self.request),
        )

    def test_only_the_requested_product_and_listed_windows_files(self):
        with (
            patch.object(sign, "is_pe", return_value=True),
            patch.object(sign, "is_signed", return_value=False),
        ):
            batch = sign.review(self.request, "engine")
            self.assertEqual(batch["files"], {self.name: self.sha})
            self.assertEqual(batch["sha256"], sha256_file(self.request))
            with self.assertRaises(ValueError):
                sign.review(self.request, "studio")
            for name in (
                "../uninstall.exe",
                r"C:\Windows\setup.exe",
                "forge3d/_forge3d.dll",
                "MicrosoftEdgeWebView2RuntimeInstallerX64.exe",
                "forge3d/other.pyd",
            ):
                write(self.request, {**self.payload, "files": {name: self.sha}})
                with self.assertRaises(ValueError):
                    sign.review(self.request, "engine")
            write(self.request, self.payload)
            self.member.write_bytes(b"changed")
            with self.assertRaises(ValueError):
                sign.review(self.request, "engine")

    def test_no_implicit_publisher_timestamp_or_batch_approval(self):
        with (
            patch.object(sign, "is_pe", return_value=True),
            patch.object(sign, "is_signed", return_value=False),
            patch.object(sign, "authenticode") as sdk_identity,
            patch.object(sign.subprocess, "run") as process,
        ):
            for override in (
                {"approval": ""},
                {"approval": "b" * 64},
                {"thumbprint": "bad"},
                {"timestamp": "http://tsa.example.test"},
                {"timestamp": "http://time.certum.pl.example.test"},
                {"timestamp": "http://time.certum.pl:8888"},
                {"timestamp": "http://time.certum.pl/?token=private"},
                {"timestamp": "http://time.certum.pl@host.test"},
                {"timestamp": "http://time.certum.pl/cache"},
                {"timestamp": "https://u:p@host.test"},
                {"timestamp": "https://host.test/?token=private"},
                {"timestamp": "file://local"},
            ):
                with self.assertRaises(ValueError):
                    sign.authorize(self.request, "engine", **{**self.options, **override})
            sdk_identity.assert_not_called()
            sdk_identity.return_value = {"subject": "Unexpected publisher", "status": "Valid"}
            with self.assertRaises(ValueError):
                sign.authorize(self.request, "engine", **self.options)
            process.assert_not_called()
            self.assertFalse(self.output.exists())

    def test_documented_certum_rfc3161_address_still_requires_a_trusted_sdk(self):
        with (
            patch.object(sign, "is_pe", return_value=True),
            patch.object(sign, "is_signed", return_value=False),
            patch.object(sign, "authenticode", return_value={"status": "NotSigned"}) as sdk,
            patch.object(sign.subprocess, "run") as process,
        ):
            for url in ("http://time.certum.pl", "http://time.certum.pl/"):
                with self.assertRaisesRegex(ValueError, "Untrusted Windows SDK"):
                    sign.authorize(self.request, "engine", **{**self.options, "timestamp": url})
            self.assertEqual(sdk.call_count, 2)
            process.assert_not_called()
            self.assertFalse(self.output.exists())

    def test_sdk_timestamp_preserves_windows_trust_only_for_expiry(self):
        signed = {
            "status": "Valid",
            "timestamped": True,
            "subject": "CN=Microsoft Corporation, O=Microsoft Corporation",
            "chain": {"built": False, "status": ["NotTimeValid"]},
        }
        self.assertTrue(sign.trusted_sdk(signed))
        for change in (
            {"timestamped": False},
            {"status": "NotTrusted"},
            {"subject": "O=Other Microsoft Corporation"},
            {"chain": {"built": False, "status": ["NotTimeValid", "Revoked"]}},
            {"chain": {"built": False, "status": ["PartialChain"]}},
        ):
            self.assertFalse(sign.trusted_sdk({**signed, **change}))

    def test_verify_each_separate_copy_before_a_receipt(self):
        with (
            patch.object(sign, "is_pe", return_value=True),
            patch.object(sign, "is_signed", return_value=False),
            patch.object(
                sign,
                "authenticode",
                return_value={
                    "subject": "CN=Microsoft Corporation, O=Microsoft Corporation",
                    "status": "Valid",
                    "chain": {"built": True},
                },
            ),
            patch.object(sign.subprocess, "run") as run,
            patch.object(sign, "accept", side_effect=ValueError("test")),
        ):
            with self.assertRaisesRegex(ValueError, "test"):
                sign.authorize(self.request, "engine", **self.options)
            calls = [c.args[0] for c in run.call_args_list]
            self.assertEqual(len(calls), 2)
            self.assertEqual(
                calls[0][1:-1],
                [
                    "sign",
                    "/s",
                    "My",
                    "/sha1",
                    "1" * 40,
                    "/fd",
                    "SHA256",
                    "/tr",
                    self.options["timestamp"],
                    "/td",
                    "SHA256",
                ],
            )
            self.assertEqual(Path(calls[0][-1]), self.output / self.name)
            self.assertEqual(calls[1][1:-1], ["verify", "/pa", "/all", "/tw"])
            self.assertTrue(all(c.kwargs["check"] for c in run.call_args_list))
            self.assertEqual(sha256_file(self.member), self.sha)
            self.assertFalse((self.output / "signed-copies.json").exists())

    def test_outer_setup_inventory_and_publisher_must_match(self):
        entry = self.root / "assembly.json"
        rows = {}
        for variant in ("Standard", "Offline"):
            name = f"Forge3D-Studio-0.1.0-Windows-x64-{variant}.exe"
            path = self.root / "setup-to-sign" / name
            path.parent.mkdir(exist_ok=True)
            data = variant.encode()
            path.write_bytes(data)
            rows[name] = hashlib.sha256(data).hexdigest()
        assembly = dict(
            product="studio",
            requestSha256="a" * 64,
            setups=rows,
            thumbprint="2" * 40,
            releaseAuthorized=False,
        )
        write(entry, assembly)
        with (
            patch.object(sign, "is_pe", return_value=True),
            patch.object(sign, "is_signed", return_value=False),
        ):
            self.assertEqual(sign.review(entry, "studio")["files"], rows)
            with self.assertRaises(ValueError):
                sign.authorize(entry, "studio", **{**self.options, "approval": sha256_file(entry)})
            rows.pop(name)
            write(entry, assembly)
            with self.assertRaises(ValueError):
                sign.review(entry, "studio")
