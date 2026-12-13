"""Prevent an inconsistent or stale F02 decision from closing a roadmap row."""
import unittest

from f02_evidence import decision_status
from f02_release import CLOSURE
from phase_f_common import sha256_json


class DecisionEvidence(unittest.TestCase):
    def setUp(self):
        self.files = {"setup.exe": "1" * 64}
        self.manifest = {"candidate": {"sourceFingerprint": "3" * 64},
                         "versions": {"studio": "0.1.0"}, "studioDistribution": "signed",
                         "files": {"setup.exe": {"sha256": self.files["setup.exe"], "product": "studio"}}}
        self.inputs = {"manifest": "2" * 64}
        self.signatures = {"products": {"studio": {"unsigned": ["setup.exe"], "signers": []}}}
        self.expected = {key: {"passed": key != "final-signatures"}
                         for checks in CLOSURE.values() for key in checks}
        self.data = dict(product="studio", decision="hold", owner="Tester", limitations=["Unsigned."],
                         rollbackTrigger="Revert on a failed install.", recordedUtc="2026-12-12T00:00:00Z",
                         distribution="signed", candidate=self.manifest["candidate"], version="0.1.0",
                         inputs=self.inputs.copy(), testedHashes=self.files.copy(), unsignedFiles=["setup.exe"],
                         signer=[], gates=self.expected.copy(), unmetGates=["final-signatures"],
                         closure={row: {"checks": {key: self.expected[key]["passed"] for key in checks},
                                        "closed": False} for row, checks in CLOSURE.items()})

    def review(self, rehash=True):
        if rehash:
            self.data.pop("decisionSha256", None)
            self.data["decisionSha256"] = sha256_json(self.data)
        return decision_status("studio", self.data, self.inputs, self.manifest, self.signatures, self.expected)

    def test_passing_recovery_does_not_override_a_hold(self):
        result = self.review()
        self.assertTrue(all(result["6.8"]["checks"].values()))
        self.assertFalse(result["6.8"]["closed"])
        self.assertFalse(result["W.4"]["closed"])

    def test_no_promotion_with_missing_signatures(self):
        self.data["decision"] = "go"
        with self.assertRaises(ValueError):
            self.review()

    def test_edited_owner_breaks_digest(self):
        self.review()
        self.data["owner"] = "Different owner"
        with self.assertRaises(ValueError):
            self.review(False)

    def test_recomputed_digest_does_not_hide_wrong_files_or_inputs(self):
        for key in ("testedHashes", "inputs"):
            with self.subTest(key=key):
                original = self.data[key]
                self.data[key] = {"wrong": "4" * 64}
                with self.assertRaises(ValueError):
                    self.review()
                self.data[key] = original

    def test_wrong_gate_or_closure_is_rejected(self):
        self.data["closure"]["6.8"]["closed"] = True
        with self.assertRaises(ValueError):
            self.review()
        self.data["closure"]["6.8"]["closed"] = False
        self.data["gates"].pop("final-signatures")
        with self.assertRaises(ValueError):
            self.review()

    def test_truthful_go_closes_each_row_for_this_product_only(self):
        self.data.update(decision="go", unmetGates=[], unsignedFiles=[], signer=[["AA", "Signer"]])
        self.signatures["products"]["studio"].update(unsigned=[], signers=self.data["signer"])
        self.expected["final-signatures"]["passed"] = True
        self.data["closure"]["W.4"]["checks"]["final-signatures"] = True
        for item in self.data["closure"].values():
            item["closed"] = True
        self.assertTrue(all(row["closed"] for row in self.review().values()))
