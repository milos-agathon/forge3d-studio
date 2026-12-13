"""Exercise parity checks on altered raw files and mismatched reference views."""
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from f01_parity import capture, metrics, projection, verify_view
from phase_f_common import sha256_file


class ParityEvidence(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.path = self.root / "Offline/high-webgpu/C"
        self.path.mkdir(parents=True)
        self.scene = self.path / "viewport-frame-0-scene.png"
        self.shot = self.path / "viewport-frame-0.png"
        self.mask = self.path / "viewport-frame-0.mask"
        pixels = np.zeros((44, 44, 3), dtype=np.uint8)
        pixels[11:31, 12:32] = 127
        for p in (self.scene, self.shot):
            Image.fromarray(pixels).save(p)
        self.mask.write_bytes((pixels[:, :, 0] > 0).astype("uint8").tobytes())
        self.entry = dict(scenePath=str(self.scene), path=str(self.shot), maskPath=str(self.mask),
                          sceneSha256=sha256_file(self.scene), sha256=sha256_file(self.shot),
                          maskPixels=400, singleTerrain=True, landmarks=dict(left=[12,11], right=[31,11],
                          top=[12,11], bottom=[12,30]))

    def read(self):
        return capture(self.path, "0", self.entry, {})

    def test_mask_must_have_the_actual_size_landmarks_and_content(self):
        self.read()
        data = bytearray(self.mask.read_bytes())
        data[0], data[11*44 + 12] = 1, 0
        self.mask.write_bytes(data)
        with self.assertRaisesRegex(ValueError, "mask|landmark"):
            self.read()
        self.mask.write_bytes(data[:-2])
        with self.assertRaisesRegex(ValueError, "mask"):
            self.read()

    def test_rgb_and_peer_identity_are_checked_separately(self):
        frame = self.read()
        observed = metrics(frame, frame, True, False)
        self.assertEqual(observed["rgbMae"], 0)
        self.assertEqual(observed["registeredSilhouetteIou"], 1)
        self.assertEqual(observed["landmarkErrorPx"], 0)
        verify_view(observed, frame, frame, True, False, False)
        for key in ("rgbMae", "candidate", "matchedAppearance", "registeredSilhouetteIou", "passed"):
            with self.subTest(key=key), self.assertRaisesRegex(ValueError, "view"):
                verify_view(dict(observed, **{key:None}), frame, frame, True, False, False)

    def test_terrain_projection_ignores_isolated_extremes(self):
        mask = np.zeros((12, 12), dtype=bool)
        mask[2:10, 4:8] = True
        mask[8, 3] = mask[1, 7] = True
        self.assertEqual(projection(mask), (4, 7, 2, 9))

    def test_stale_scene_image_is_rejected(self):
        self.read()
        Image.new("RGB", (44,44), "red").save(self.scene)
        with self.assertRaisesRegex(ValueError, "digest"):
            self.read()
