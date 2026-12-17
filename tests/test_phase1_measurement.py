"""Cross-check raw traces independently of the JavaScript collector."""
import json
from pathlib import Path
import subprocess
import sys

import pytest

ROOT = Path(__file__).resolve().parents[1]
PHASE = ROOT / "scripts/phase-e"
sys.path.insert(0, str(PHASE))
import motion_audit as audit
import qi_extra_motion as generate


def test_comparison_modes_require_exact_lane_sets_and_selected_control(tmp_path):
    import phase1_motion as measurement

    assert {mode: len(measurement.lanes(mode)) for mode in ("e05", "before", "after", "release")} == {
        "e05": 16, "before": 40, "after": 40, "release": 24}
    assert measurement.lanes("after") == measurement.lanes("before")
    assert measurement.lanes("release") < measurement.lanes("after")
    with pytest.raises(ValueError):
        measurement.lanes("unregistered")
    folder = tmp_path / "Offline"
    folder.mkdir()
    shell = folder / "forge3d-studio-shell.exe"
    shell.write_bytes(b"wrong executable")
    with pytest.raises(ValueError):
        measurement.control_shell(tmp_path, {"shellsMatchByteForByte": True, "nsisMarkerVerified": True,
                                              "shellSha256": measurement.CONTROL_SHELL, "variants": []})


def test_sampler_requires_the_registered_pair():
    for mode, pins in generate.MODES.items():
        wrong = generate.CANDIDATE if pins == generate.CONTROL else generate.CONTROL
        with pytest.raises(ValueError):
            generate.sampler(mode, *wrong)
        with pytest.raises(ValueError):
            generate.sampler(mode, pins[0], "0" * 64)


def test_verifier_includes_edges_and_rejects_missing_or_reordered_input():
    assert audit.bounded([500, 700], 1200) == [500, 200, 500]
    for stamps in [[], [10], [10, 5], [501, 810], [30, 699], [10, 550, 1080],
                   [-10, 400, 800], [10, 400, 800, 1201], [10, float("nan"), 800]]:
        with pytest.raises(ValueError):
            audit.bounded(stamps, 1200)
    with pytest.raises(ValueError):
        audit.bounded([5, 6], float("inf"))


def test_verifier_recomputes_warmup_and_take_from_actual_runner(tmp_path):
    runner = tmp_path / "paired.mjs"
    runner.write_text(generate.sampler("after", *generate.CONTROL), encoding="utf-8")
    script = """
    import { readFileSync } from 'node:fs';
    import { replayLane } from './scripts/phase-e/motion_replay.mjs';
    const js = readFileSync(process.argv[1], 'utf8');
    const data = await replayLane(js, { motion:'pan', stage:'take', fault:'490 ms first' });
    console.log(JSON.stringify(data));
    """
    data = json.loads(subprocess.check_output(
        ["node", "--input-type=module", "-e", script, str(runner)], cwd=ROOT))
    lane, files = data["result"], data["files"]
    raw = files["frame-replay-pan-1.json"]
    assert audit.active_trace(raw, lane["runs"][0]["evidence"], "webgpu", 3000)[0] == 490
    prep = files["preparation-replay-pan.json"]
    warm = files["warmup-replay-pan.json"]
    audit.preparation(prep, warm, lane["preparationMotion"], "webgpu")
    audit.drive(raw, lane["runs"][0], "webgpu", "pan", 3000)
    with pytest.raises(ValueError):
        audit.drive(raw, lane["runs"][0], "webgpu", "fly", 3000)
    with pytest.raises(ValueError):
        audit.drive({**raw, "samples": raw["samples"][1:]}, lane["runs"][0], "webgpu", "pan", 3000)
    with pytest.raises(ValueError):
        audit.drive(raw, {**lane["runs"][0], "stats": {**lane["runs"][0]["stats"], "worstMs": 10}},
                    "webgpu", "pan", 3000)
    for stream in ("moves", "frames"):
        for field in ("count", "first", "last"):
            initial = warm["endpoints"][stream].pop(field)
            with pytest.raises(ValueError):
                audit.preparation(prep, warm, lane["preparationMotion"], "webgpu")
            warm["endpoints"][stream][field] = initial
    raw["moveTimes"].pop()
    with pytest.raises(ValueError):
        audit.active_trace(raw, lane["runs"][0]["evidence"], "webgpu", 3000)
    warm["marks"] = [m for m in warm["marks"] if not (700 < m["atMs"] < 1400)]
    with pytest.raises(ValueError):
        audit.preparation(prep, warm, lane["preparationMotion"], "webgpu")


def test_verifier_catches_percentile_gap_and_count_drift():
    summary = {"count": 4, "drops": 3, "excludedCount": 0, "dropThresholdMs": 33.3,
               "worstMs": 490, "medianMs": 150, "p95Ms": 490, "p99Ms": 490,
               "gaps": {"over50Ms": 3, "over100Ms": 2, "over250Ms": 1, "over500Ms": 0}}
    audit.statistics([490, 10, 100, 200], summary)
    for field in ("count", "drops", "p95Ms", "p99Ms", "worstMs", "gaps", "medianMs"):
        with pytest.raises(ValueError):
            audit.statistics([490, 10, 100, 200], {**summary, field: 0})


def test_stall_requires_the_actual_callback_gap_and_a_real_long_task():
    effect = {"beforeMove": 1, "offset": 32, "duration": 760}
    tasks = [{"start": 32, "duration": 760}]
    moves = [15, 792, 810, 825]
    frames = [25, 800, 816, 842]
    audit.stall("second", 2500, 2508, moves, frames, effect, tasks, 710)
    for kind, change, actual, blocking in [
        ("middle", {}, tasks, 710), ("tail", {}, tasks, 710), ("first", {}, tasks, 710),
        ("second", {"beforeMove": 2}, tasks, 710), ("second", {"duration": 40}, tasks, 710),
        ("second", {}, [], 710), ("second", {}, tasks, 580),
        ("second", {}, [{"start": 1200, "duration": 760}], 710),
    ]:
        with pytest.raises(ValueError):
            audit.stall(kind, 2500, 2508, moves, frames, {**effect, **change}, actual, blocking)
    # An unrelated long gap at the end cannot explain a stall at callback two.
    with pytest.raises(ValueError):
        audit.stall("second", 2500, 2508, [15, 31, 820], frames, effect, tasks, 710)
