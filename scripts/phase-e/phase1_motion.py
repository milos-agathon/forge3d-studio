"""Run one P03 diagnostic matrix against verified extracted application bytes.

Keep the historical QI runs immutable. Before and after use the same pinned
control wheel. E05 and release use the candidate. A diagnostic take can
never populate a release score or replace the full qualification run.
"""
from __future__ import annotations

import argparse
from itertools import product
import os
from pathlib import Path
import tempfile

import motion_audit as audit
from motion_audit import require
from e01_matrix import EXPECTED_WHEELS, OIDN_VENV_PY, extract_wheel, run_cmd, sha256_file
from qi_extra_motion import CANDIDATE, MODES, SOURCE, sampler
from run_e_evidence import load, snapshot, verify_packages, write

CONTROL_SHELL = "ef3ebf148cbef1f8a7f416814af83b2fb29a92f1f0e158709ba38ca59cd96e01"
PAIRED = ("before", "after")


def lanes(mode):
    require(mode in ("e05", *MODES), "Unknown measurement path")
    actions = ("orbit", "pan", "fly", "hover", "idle") if mode in PAIRED else (
        ("active", "idle") if mode == "e05" else ("pan", "fly", "hover"))
    return {"-".join(key) for key in product(("swiss", "bryce"), ("eco", "high"),
                                           ("webgpu", "compatibility"), actions)}


def control_shell(root, receipt):
    executable = root / "Offline/forge3d-studio-shell.exe"
    require(receipt["shellsMatchByteForByte"] and receipt["nsisMarkerVerified"]
            and sha256_file(executable) == receipt["shellSha256"] == CONTROL_SHELL, "Wrong control shell")
    [offline] = [row for row in receipt["variants"] if row["variant"] == "Offline"]
    assets = {k: v for k, v in offline["files"].items() if k.startswith("assets/")}
    require(len(assets) == 8 and all(sha256_file(executable.parent / k) == v["sha256"]
                                    for k, v in assets.items()), "Missing or changed control assets")
    return executable


def verify_lane(folder, lane):
    key, motion, renderer = lane["id"], lane["motion"], lane["renderer"]
    active = motion not in ("idle", "hover")
    require(key == "-".join((lane["scene"], lane["tier"], renderer, motion)), "Wrong lane")
    require(lane["sufficient"] and len(lane["runs"]) == 1, lane.get("error", "Insufficient trace"))
    record, = lane["runs"]
    require(record["trace"] == f"frame-{key}-1.json" and record["elapsedMs"] >= 30_000,
            "Missing or truncated take")
    require(not lane["interrupted"] or len(lane["discarded"]) == len(lane["interrupted"]),
            "Unaccounted interrupted samples")
    prep = load(folder / f"preparation-{key}.json")
    warm = load(folder / f"warmup-{key}.json") if active else None
    audit.preparation(prep, warm, lane["preparationMotion"], renderer)
    raw = load(folder / record["trace"])
    require(raw["action"] == motion and raw["elapsedMs"] == record["elapsedMs"]
            and raw["utilization"] == record["utilization"], "Changed take")
    if active:
        require(warm["action"] == motion, "Wrong warm-up")
        intervals = audit.drive(raw, record, renderer, motion, 30_000)
        audit.statistics(intervals, lane["stats"])
        pixels = lane["observed"]["presentation"]
        require(0 < pixels["firstVisibleMs"] < pixels["firstInteractiveMs"] and pixels["responseMs"] > 0
                and pixels["change"] >= 4, "Missing visible response")
        for stage, name in (("visible", "visible"), ("baseline", "pre-input"), ("interactive", "interactive")):
            path = folder / f"{name}-{key}.png"
            require(pixels[stage]["name"] == path.name and path.is_file() and path.stat().st_size
                    and pixels[stage]["sha256"] == sha256_file(path), "Missing or changed terrain observation")
        first = pixels["visible"]["observedEpochMs"]
        last = pixels["interactive"]["observedEpochMs"]
        require(pixels["selectedEpochMs"] < first <= pixels["baseline"]["observedEpochMs"]
                <= pixels["inputEpochMs"] < last
                and pixels["firstVisibleMs"] == first - pixels["selectedEpochMs"]
                and pixels["firstInteractiveMs"] == last - pixels["selectedEpochMs"]
                and pixels["responseMs"] == last - pixels["inputEpochMs"], "Changed presentation timing")
    else:
        require(not raw["inputs"] and not raw["moveTimes"] and not raw["samples"]
                and record["sufficient"] and not record["reasons"], "Unexpected idle input")
        if motion == "hover":
            require(raw["hoverBefore"] == raw["hoverAfter"] and any(c.isdigit() for c in raw["hoverAfter"])
                    and not record["frameCount"] and not record["navigationWakes"], "Hover changed")
    util = record["utilization"]
    missing = [field for field in ("cpuPercent", "gpuPercent") if not util[field]["measured"]]
    missing.extend(k for k in ("peakPrivateBytes", "peakGpuAllocationBytes") if lane[k] is None)
    if record["blocking"] is None:
        missing.append("blocking")
    return {"active": active, "traceSha256": sha256_file(folder / record["trace"]),
            "verified": True, "unmeasured": missing}


def verify_faults(folder, lane, report):
    """Match the independent page observations to each saved motion decision."""
    kinds = ("healthy", "second", "middle", "first", "tail", "empty", "idle")
    cases = [(stage, duration, k) for stage, duration in (("warmup", 2500), ("take", 30_000)) for k in kinds]
    require(report["lane"] == lane["id"] and report["passed"] and len(report["cases"]) == len(cases)
            and load(folder / "fault-progress.json") == report, "Incomplete fault rehearsal")
    counts = dict(controls=0, stalled=0, empty=0, moves=0, frames=0)
    for (stage, duration, kind), row in zip(cases, report["cases"]):
        name = f"fault-{lane['id']}-{stage}-{kind}.json"
        path = folder / name
        require(row == dict(stage=stage, kind=kind, budget=duration, file=name, sha256=sha256_file(path), passed=True),
                "Changed fault trace")
        trace = load(path)
        renderer, action = lane["renderer"], "idle" if kind == "idle" else lane["motion"]
        spec, raw, data, seen = (trace[key] for key in ("spec", "raw", "data", "observed"))
        require((spec["id"], spec["renderer"], spec["motion"]) == (lane["id"], renderer, action)
                and (trace["stage"], trace["kind"], trace["budget"]) == (stage, kind, duration)
                and (seen["kind"], seen["budget"]) == (kind, duration), "Wrong fault configuration")
        record, evidence = data["record"], data["evidence"]
        control = kind in ("healthy", "idle")
        require(record["sufficient"] is control and bool(record["reasons"]) != control
                and not record["interruption"] and not record["otherFrames"], "Incorrect fault decision")
        elapsed = raw["elapsedMs"]
        require(elapsed >= duration and abs(raw["endEpochMs"] - raw["beginEpochMs"] - elapsed) < .001
                and raw["action"] == action, "Truncated fault case")
        moves = raw["moveTimes"]
        frames = [m["atMs"] for m in raw["marks"] if m["kind"] == f"frame:{renderer}"]
        observed = [(k, at) for k, at in seen["frames"] if raw["beginEpochMs"] <= at <= raw["endEpochMs"]]
        require(len(frames) == len(observed) == record["frameCount"] and all(
            k == f"frame:{renderer}" and abs(at - raw["beginEpochMs"] - t) < .002
            for (k, at), t in zip(observed, frames)), "Lost frame sample")
        require(len(moves) == len(seen["moves"]) == raw["inputs"] == record["inputs"]
                and moves == [entry["time"] for entry in raw["entries"]] and all(
                    buttons == (2 if action == "pan" else 1) and at - raw["beginEpochMs"] >= t - .002
                    for (buttons, at), t in zip(seen["moves"], moves)), "Lost movement")
        counts["moves"] += len(moves)
        counts["frames"] += len(frames)
        cause = seen["injected"]
        if kind != "idle":
            for key, times in (("moves", moves), ("frames", frames)):
                edges = [0, *times, elapsed]
                gaps = [b - a for a, b in zip(edges, edges[1:])]
                require(evidence[key + "Intervals"] == gaps and evidence[key] == len(times), "Dropped interval")
                audit.statistics(gaps, evidence[key + "Stats"])
        if control:
            require(cause is None, "Unexpected fault on control")
            if kind == "idle":
                require(not moves, "Unexpected input on idle control")
            else:
                audit.drive(raw, record, renderer, action, duration)
            counts["controls"] += 1
        elif kind == "empty":
            require(cause["duration"] >= duration and not moves and "fewer than 2 moves" in record["reasons"],
                    "Empty drive was not rejected")
            counts["empty"] += 1
        else:
            audit.stall(kind, duration, elapsed, moves, frames, cause, raw["tasks"], record["blocking"]["totalMs"])
            counts["stalled"] += 1
    return counts


def verify_report(out, receipt):
    path = out / "motion-diagnostic.json"
    summary = load(path)
    folder = Path(summary["evidence"]).resolve(strict=True)
    require(folder.parent == out and summary["diagnosticOnly"] and not summary["measurementsComplete"]
            and not summary["limitsMet"] and summary.get("mode", "e05") == receipt["mode"]
            and summary["supportScope"]["exeSha256"] == receipt["shell"], "Unbound diagnostic")
    identity = summary["engine"]["identity"]
    require(identity["wheelSha256"] == receipt["wheel"] and identity["nativeExtensionSha256"] == receipt["native"]
            and summary["referenceHardwareMeasured"], "Wrong measurement environment")
    measurements = summary["motionAndFrameRuns"]
    require(set(measurements) == set(receipt["expected"]), "Incomplete diagnostic lanes")
    require(bool(summary.get("faults")) == receipt.get("injectStalls", False), "Missing or unexpected rehearsal")
    result = {}
    for key, lane in measurements.items():
        try:
            require(lane["id"] == key, "Wrong lane identity")
            result[key] = verify_lane(folder, lane)
            if receipt.get("injectStalls"):
                result[key]["faults"] = verify_faults(folder, lane, summary["faults"])
        except (KeyError, OSError, TypeError, ValueError, IndexError) as err:
            result[key] = {"verified": False, "reason": str(err)}
    return {"summarySha256": sha256_file(path), "lanes": result, "complete": bool(
        summary["diagnosticComplete"] and not summary["errors"] and summary["processLifetime"]["shutdownComplete"]
        and all(row["verified"] and not row["unmeasured"] for row in result.values()))}


def run(e02, out, mode, control, lane, inject=False):
    expected = lanes(mode)
    require(not lane or lane in expected, "Unknown motion lane")
    require(not inject or (lane and not lane.endswith(("-idle", "-hover"))), "Choose one active lane for faults")
    out.mkdir(parents=True, exist_ok=False)
    before = snapshot()
    extracted = e02 / "extracted"
    source = before["product"]["sourceFingerprint"]

    def verify():
        return verify_packages(e02 / "packages", extracted, e02 / "payload-verification.json", source)

    def shell():
        if mode == "before":
            require(control is not None, "Select the retained pre-change Offline control directory")
            return control_shell(control, load(control / "payload.json"))
        return extracted / "Offline/forge3d-studio-shell.exe"

    package = verify()
    exe = shell()
    archive, digest = EXPECTED_WHEELS["pinned-control-98040910" if mode in PAIRED else "c07-candidate"]
    wheel, native = MODES.get(mode, CANDIDATE)
    require(sha256_file(archive) == wheel == digest, "Wrong engine wheel")
    runner = SOURCE
    if mode != "e05":
        runner = out / f"{mode}.mjs"
        runner.write_bytes(sampler(mode, wheel, native).encode("utf-8"))
    cmd = ["node", str(runner), "--exe", str(exe), "--out", str(out), "--motion-only",
           "--run-seconds", "30", "--runs-per-lane", "1", "--start-samples", "1"]
    if lane:
        cmd.extend(["--motion-lane", lane])
    if inject:
        cmd.append("--inject-stalls")
    write(out / "inputs.json", before)
    receipt = {"mode": mode, "diagnostic": True, "injectStalls": inject, "expected": [lane] if lane else sorted(expected),
               "shell": sha256_file(exe), "wheel": wheel, "native": native, "package": package,
               "runner": sha256_file(runner), "source": sha256_file(SOURCE), "command": cmd,
               "inputs": sha256_file(out / "inputs.json"), "passed": False}
    dest = out / "comparison-inputs.json"
    write(dest, receipt)
    with tempfile.TemporaryDirectory(prefix="studio-p03-") as directory:
        root = extract_wheel(archive, Path(directory) / "engine")
        require(sha256_file(root / "forge3d/_forge3d.pyd") == native, "Wrong native extension")
        env = dict(os.environ, FORGE3D_VERIFY_WHEEL=str(archive), PYTHONPATH=str(root),
                   FORGE3D_STUDIO_PYTHON=str(OIDN_VENV_PY), PYTHONDONTWRITEBYTECODE="1",
                   PYTHONNOUSERSITE="1", FORGE3D_NO_BOOTSTRAP="1")
        print(f"Starting {mode} on {receipt['shell']} for {len(receipt['expected'])} lanes", flush=True)
        receipt["run"] = run_cmd(cmd, env=env, log_path=out / "measurement.log", timeout=10_800)
    write(dest, receipt)
    receipt["unchanged"] = (before == snapshot() and verify() == package and sha256_file(shell()) == receipt["shell"]
                            and sha256_file(archive) == wheel and sha256_file(runner) == receipt["runner"])
    require(receipt["unchanged"], "Changed measurement inputs")
    receipt["review"] = verify_report(out, receipt)
    receipt["passed"] = receipt["review"]["complete"] and receipt["run"]["passed"]
    write(dest, receipt)
    return receipt


if __name__ == "__main__":
    args = argparse.ArgumentParser(description=__doc__)
    args.add_argument("--e02", type=Path, required=True)
    args.add_argument("--out", type=Path, required=True)
    args.add_argument("--mode", choices=["e05", *MODES], required=True)
    args.add_argument("--control", type=Path)
    args.add_argument("--lane")
    args.add_argument("--inject-stalls", action="store_true", help="Rehearse live faults in one active diagnostic lane")
    options = args.parse_args()
    result = run(options.e02.resolve(), options.out.resolve(),
                 options.mode, options.control, options.lane, options.inject_stalls)
    raise SystemExit(0 if result["passed"] else 1)
