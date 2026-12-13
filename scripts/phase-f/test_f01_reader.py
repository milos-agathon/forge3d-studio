"""An installed reader journey must be isolated from the preceding edition."""
import unittest

from f01_guests import check_render_focus, reader_shutdown


class RenderFocus(unittest.TestCase):
    def test_require_focus_throughout_the_render_and_before_reading(self):
        middle = {"start": True, "end": True, "blur": []}
        reading = {"id": "export", "focused": {"documentFocused": True}}
        valid = {"renderFocus": middle, "observations": [reading]}
        check_render_focus(valid)
        for change in ({"blur": [127.5]}, {"start": False}, {"end": False}, {"start": 1}, {"blur": None}):
            with self.subTest(change=change), self.assertRaises(ValueError):
                check_render_focus({**valid, "renderFocus": {**middle, **change}})
        for changed in ({}, {"observations": [reading]}, {"renderFocus": middle},
                        {**valid, "observations": [{"id": "export", "focused": {"documentFocused": False}}]},
                        {**valid, "observations": [reading, reading]}):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                check_render_focus(changed)


class ReaderShutdown(unittest.TestCase):
    def setUp(self):
        self.report = {"readerSha256": "a" * 64, "started": "2026-12-12T19:00:00Z",
                       "finished": "2026-12-12T19:08:00Z"}
        self.status = {"edition": "Standard", "readerSha256": self.report["readerSha256"],
                       "startUtc": "2026-12-12T18:59:58Z", "endUtc": "2026-12-12T19:08:08Z",
                       "initial": 0, "remaining": 0, "quietSamples": 6, "retired": []}

    def test_confirmed_empty(self):
        reader_shutdown("Standard", self.report, self.status)
        reader_shutdown("Standard", self.report, {**self.status, "retired": [1072]})

    def test_no_residual_or_inherited_reader(self):
        for changed in ({"edition": "Offline"}, {"initial": 1}, {"remaining": 1}, {"quietSamples": 2},
                        {"readerSha256": "b" * 64}, {"startUtc": "2026-12-12T19:00:08Z"},
                        {"endUtc": "2026-12-12T19:07:58Z"}, {"retired": [0]}, {"retired": [54, 54]}):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                reader_shutdown("Standard", self.report, {**self.status, **changed})
