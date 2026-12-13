"""A reorder comparison requires the same rendered terrain and actual layer identities."""
import json
from pathlib import Path
import tempfile
import unittest

from f01_release_probes import verify_route


def button(key, layer=None):
    return dict(id=key, layerId=layer, role="button", name=key, disabled=False, focusable=True)


def snapshot(label, order):
    rows = [button(f"layer.{key}.select", key) for key in reversed(order)]
    return dict(label=label, rows=[button("map.grid"), button("layers.add"), *rows], issues=[])


class ControlVerification(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        rows = [dict(label=f"panel-{i}", rows=[button(f"control-{i}-{j}") for j in range(12)],
                     issues=[]) for i in range(28)]
        before = ["relief", "image", "grid", "plate"]
        after = ["relief", "image", "plate", "grid"]
        self.first = snapshot("before reorder", before)
        self.last = snapshot("after reorder", after)
        self.rows = [*rows, self.first, self.last]
        self.move = dict(before=before, after=after, selected="plate")

    def verify(self):
        receipt = dict(passed=True, shellSha256="shell", sourceFingerprint="tree", wheelSha256="wheel",
                       observations=self.rows, actions=[], reordered=self.move,
                       totalSites=len({r["id"] for page in self.rows for r in page["rows"]}))
        (self.root / "probe.json").write_text(json.dumps(receipt), encoding="utf-8")
        (self.root / "controls.json").write_text(json.dumps(self.rows), encoding="utf-8")
        candidate = dict(shellSha256="shell", sourceFingerprint="tree", engineWheelSha256="wheel")
        return verify_route("controls", self.root, candidate)

    def test_complete_reorder_with_grid(self):
        self.assertTrue(self.verify()["passed"])

    def test_grid_arriving_between_snapshots(self):
        self.first["rows"].pop(0)
        with self.assertRaisesRegex(ValueError, "map grid"):
            self.verify()

    def test_both_snapshots_before_terrain(self):
        for page in self.first, self.last:
            page["rows"].pop(0)
        with self.assertRaisesRegex(ValueError, "map grid"):
            self.verify()

    def test_unrelated_control_disappears(self):
        self.last["rows"].pop(1)
        with self.assertRaisesRegex(ValueError, "control identities"):
            self.verify()

    def test_reported_reorder_does_not_match_rows(self):
        self.last["rows"] = list(self.first["rows"])
        with self.assertRaisesRegex(ValueError, "layer order"):
            self.verify()

    def test_no_layer_moved(self):
        self.move["after"] = list(self.move["before"])
        self.last["rows"] = list(self.first["rows"])
        with self.assertRaisesRegex(ValueError, "move"):
            self.verify()
