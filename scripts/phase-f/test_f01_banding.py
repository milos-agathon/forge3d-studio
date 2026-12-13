"""A failed renderer must never supply a passing low-sun sample."""

from pathlib import Path
import tempfile
import unittest

from PIL import Image

from f01_banding import compare
from phase_f_common import sha256_file, write


class LowSunChecks(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        fixture = self.root / "fixture/shadowed.studio3d"
        write(fixture, {"shadowed": True})
        self.plan = dict(fixture=sha256_file(fixture), threshold={"rgbMae": 2, "bandingDelta": 0.005})
        write(self.root / "plan.json", {**self.plan, "runs": []})
        self.runs = []
        backends = {
            "forge3d-web": "Viewport forge3d-web · WebGPU available",
            "compatibility": "Viewport compatibility editor · View menu override",
        }
        for tag in ("control", "candidate"):
            for name, backend in backends.items():
                sample = self.root / f"{tag}-{name}.png"
                image = Image.new("RGB", (40, 40))
                image.paste("white", (20, 0, 40, 40))
                image.save(sample)
                self.runs.append(
                    dict(
                        tag=tag,
                        renderer=name,
                        pngSha256=sha256_file(sample),
                        snapshot="test",
                        metric=dict(
                            profile="high", backend=backend, labels="Active camera: Camera",
                            clip=dict(x=0, y=0, width=40, height=40)
                        ),
                    )
                )

    def evaluate(self):
        write(self.root / "capture.json", {**self.plan, "runs": self.runs})
        return compare(self.root)

    def test_equal_nonblank_images_do_not_excuse_missing_terrain(self):
        self.assertTrue(self.evaluate()["passed"])
        self.runs[0]["metric"]["backend"] = "Viewport forge3d-web · Could not sample Bryce_Canyon_1024.tif"
        with self.assertRaises(ValueError):
            self.evaluate()

    def test_active_backend_still_requires_the_orthophoto(self):
        for warning in ("", "Imagery loading", "Imagery unavailabl", "Imagery unavailable (worker timed out)"):
            with self.subTest(warning=warning):
                self.runs[0]["metric"]["labels"] = warning
                with self.assertRaisesRegex(ValueError, "source imagery"):
                    self.evaluate()

    def test_fallback_or_changed_dimensions_require_fresh_capture(self):
        self.runs[2]["metric"]["backend"] = self.runs[1]["metric"]["backend"]
        with self.assertRaises(ValueError):
            self.evaluate()
        self.runs[2]["metric"]["backend"] = self.runs[0]["metric"]["backend"]
        for row in self.runs:
            row["metric"]["clip"]["width"] = 41
        with self.assertRaises(ValueError):
            self.evaluate()
