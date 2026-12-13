"""Negative controls for accepting a Phase F supplemental run."""

import tempfile
import unittest
from pathlib import Path

from f01_continuation import check_retirement, check_parity
from phase_f_common import load, write


class ContinuationChecks(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.log = self.root / "rust-shell-gpu.log"
        self.log.write_text(
            "95 passed; 0 failed; 0 ignored\n"
            "d04_idle_expiry_30s_and_manual_hibernate_barriers ... ok\n"
            "d04_service_reuse_single_child_busy_reply_and_tier_switch_without_interruption ... ok\n",
            encoding="utf-8",
        )
        kinds = {"preview", "keyed-frame", "still"}
        for kind in kinds:
            for boundary in ("admission", "accepted", "publication"):
                cases = []
                for action in ("expiry", "manual", "cancel", "mode", "tier", "replacement", "crash"):
                    queue = [
                        dict(
                            kind=k,
                            discarded="project changed",
                            status="ok",
                            engineIdentity=dict(wheelSha256="wheel"),
                        )
                        for k in kinds - {kind}
                    ]
                    for item in queue:
                        if action in ("mode", "replacement"):
                            item.pop("status")
                        else:
                            item.pop("discarded")
                    cases.append(
                        dict(
                            action=action,
                            kind=kind,
                            boundary=boundary,
                            queued=queue,
                            pid=1,
                            generation=1,
                            nextPid=2 if boundary == "admission" else 1,
                            nextGeneration=2 if boundary == "admission" else 1,
                            failure=None,
                            receipt=dict(status="ok"),
                        )
                    )
                write(self.root / f"D04/boundaries-{kind}-{boundary}.json", cases)

    def test_exact_matrix(self):
        self.assertEqual(len(list(check_retirement(self.root, "wheel"))), 9)

    def test_reject_changed_wheel(self):
        with self.assertRaises(ValueError):
            list(check_retirement(self.root, "other"))

    def test_missing_action_or_interrupted_job(self):
        path = self.root / "D04/boundaries-still-accepted.json"
        for change in ("duplicate", "retired", "dropped", "failed"):
            cases = load(path)
            if change == "duplicate":
                cases[-1] = cases[0]
            elif change == "retired":
                cases[1]["nextPid"] = 2
            elif change == "dropped":
                cases[0]["queued"].pop()
            else:
                cases[0]["receipt"]["status"] = "failed"
            with self.subTest(change=change):
                original = path.read_bytes()
                write(path, cases)
                with self.assertRaises(ValueError):
                    list(check_retirement(self.root, "wheel"))
                path.write_bytes(original)

    def test_incomplete_parity_even_with_success_flag(self):
        sample = dict(
            edition="Offline",
            name="high-webgpu",
            label="A",
            passed=True,
            sceneIdentity=True,
            nativeBytewise=True,
            lowPreviewBytewise=True,
        )
        matrix = dict(
            passed=True,
            scopePassed=True,
            errors=[],
            comparisons=[sample] * 64,
            thresholds=dict(sameRendererRgbMae=2, silhouetteIou=0.995, landmarkErrorPx=1),
        )
        write(self.root / "E03/parity-matrix/parity-matrix.json", matrix)
        write(
            self.root / "E03/e03-summary.json",
            dict(
                packagedShellSha256="shell",
                sourceFingerprint="source",
                candidateWheelSha256="wheel",
                parityMatrix=matrix,
            ),
        )
        with self.assertRaisesRegex(ValueError, "coverage"):
            check_parity(
                self.root, dict(shellSha256="shell", sourceFingerprint="source", engineWheelSha256="wheel")
            )


if __name__ == "__main__":
    unittest.main()
