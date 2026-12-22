"""Independently recompute timing, interruption and process-memory evidence."""

import argparse
from itertools import product
import json
import math
from pathlib import Path
from statistics import median
import sys

from f01_revalidate import require
from phase_f_common import load, sha256_file, write

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "phase-e"))
try:
    import motion_audit
finally:
    sys.path.pop(0)

SCENES = ("swiss", "bryce")
TIERS = ("eco", "high")
RENDERERS = ("webgpu", "compatibility")
MODES = ("active", "idle")
CEILINGS = {
    "warmCommandAckP95Ms": 50, "activeEcoFrameIntervalP95Ms": 33.3,
    "highProcessPrivateBytesMax": 2_500_000_000, "ecoProcessPrivateBytesMax": 1_500_000_000,
    "appGpuAllocationBytesMax": 1_500_000_000, "minTextContrastRatio": 4.5, "minIndicatorContrastRatio": 3,
}


def stats(samples, threshold=33.3):
    require(samples and all(math.isfinite(x) and x >= 0 for x in samples), "Invalid timing sample")
    ordered = sorted(samples)
    return dict(count=len(ordered), medianMs=median(ordered), p95Ms=ordered[math.ceil(.95 * len(ordered)) - 1],
                worstMs=ordered[-1], drops=sum(n > threshold for n in samples), dropThresholdMs=threshold)


def summarized(samples, recorded, threshold=33.3):
    actual = stats(samples, threshold)
    for k in ("count", "medianMs", "p95Ms", "worstMs", "drops"):
        require(abs(recorded[k] - actual[k]) <= .00051, f"Inconsistent {k}: {recorded[k]} versus {actual[k]}")
    return actual


def memory(raw, start, end, recorded):
    samples = raw["memorySamples"]
    require(samples and start < end, "Empty allocation interval")
    peaks = {"privatePeakBytes": 0, "gpuCommittedPeakBytes": 0}
    times = {key: [start] for key in peaks}
    for sample in samples:
        at = sample["timeMs"]
        require(start <= at <= end, "Allocation sample outside its interval")
        processes = sample.get("processes") or []
        if not processes or not all(isinstance(p["privateBytes"], int) and p["privateBytes"] >= 0 for p in processes):
            continue
        ids = {p["pid"] for p in processes}
        require(len(ids) == len(processes), "Duplicate process in memory sample")
        private = sum(p["privateBytes"] for p in processes)
        peaks["privatePeakBytes"] = max(peaks["privatePeakBytes"], private)
        times["privatePeakBytes"].append(at)
        devices = sample.get("gpu") or []
        if devices and all(p["pid"] in ids and all(isinstance(p[k], int) and p[k] >= 0
                                                    for k in ("committed", "dedicated", "shared")) for p in devices):
            committed = sum(p["committed"] for p in devices)
            peaks["gpuCommittedPeakBytes"] = max(peaks["gpuCommittedPeakBytes"], committed)
            times["gpuCommittedPeakBytes"].append(at)
    for key, marks in times.items():
        marks.append(end)
        require(len(marks) > 2 and all(0 <= stop - first <= 3000 for first, stop in zip(marks, marks[1:])),
                f"Allocation samples incomplete for {key}")
        require(peaks[key] > 0 and peaks[key] == recorded[key], f"{key} mismatch")
    return peaks


def audit_lane(folder, spec, lane, require_limits, *, targeted=False):
    scene, tier, renderer, mode = spec
    key = "-".join(spec)
    active = mode not in ("idle", "hover")
    require(lane["id"] == key and lane["preset"] == scene and lane["sufficient"] and len(lane["runs"]) == 5,
            f"Incomplete {key}")
    observed = lane["observed"]
    require(observed["tier"] == tier and observed["viewport"] == [1440, 900] and observed["dpr"] == 1
            and ("WebGPU available" if renderer == "webgpu" else "compatibility editor") in observed["backend"],
            f"Wrong renderer or viewport in {key}")
    prep = load(folder / f"preparation-{key}.json")
    warm = load(folder / f"warmup-{key}.json") if active else None
    motion_audit.preparation(prep, warm, lane["preparationMotion"], renderer)
    if active:
        presentation = observed["presentation"]
        require(0 < presentation["firstVisibleMs"] < presentation["firstInteractiveMs"]
                and presentation["responseMs"] > 0 and presentation["change"] >= 4
                and all((folder / f"{stage}-{key}.png").is_file() for stage in ("visible", "interactive")),
                f"Unverified first camera response for {key}")
    peaks = [memory(prep, prep["preparationStart"], prep["preparationEnd"], lane["preparationMemory"])]
    intervals, wakes, interrupted, measurements = [], [], [], []
    expected = set()
    for prefix, rows in (("frame", lane["runs"]), ("interrupted", lane["interrupted"])):
        for i, record in enumerate(rows, 1):
            trace = f"{prefix}-{key}-{i}.json"
            expected.add(trace)
            require(record["trace"] == trace, "Trace number or renderer mismatch")
            raw = load(folder / trace)
            peaks.append(memory(raw, raw["beginEpochMs"], raw["endEpochMs"], record["memory"]))
            hidden = any(e["kind"] == "visibilitychange" and not e["visible"] for e in raw["events"])
            blurred = active and any(e["kind"] == "blur" and not e["focused"] for e in raw["events"])
            reason = "hidden" if hidden else "lost-focus" if blurred else None
            require(reason == record["interruption"] and bool(reason) == (prefix == "interrupted"),
                    f"Unjustified exclusion in {trace}")
            if reason:
                interrupted.append(dict(trace=trace, reason=reason))
                continue
            marks = raw["marks"]
            times = [r["atMs"] for r in marks if r["kind"] == "frame:" + renderer]
            nav = sum(r["kind"] == "navigation" for r in marks)
            wake_count = sum(r["kind"] == "wake" for r in marks)
            queue = len(raw.get("submittedQueueAtMs") or [])
            require(raw["elapsedMs"] >= 30000 and record["elapsedMs"] == raw["elapsedMs"] and record["sufficient"]
                    and len(times) == record["frameCount"] == sum(t["kind"].startswith("frame:") for t in marks)
                    and (queue >= len(times) if renderer == "webgpu" else queue == 0)
                    and wake_count == record["wakes"] and nav == record["navigationWakes"], f"Incomplete take {trace}")
            if active:
                require(raw["inputs"] > 1 and nav > 1 and len(times) > 1 and times[0] <= 500
                        and raw["elapsedMs"] - times[-1] <= 500, f"Insufficient motion coverage in {trace}")
                deltas = motion_audit.drive(raw, record, renderer, "active", 30_000)
                measurements.append(summarized(deltas, record["stats"]))
                intervals.extend(deltas)
            else:
                require(record["idleWakes"] == wake_count, f"Missing idle wakes {trace}")
                wakes.append(wake_count)
    require(len(interrupted) <= 3 and expected == {p.name for prefix in ("frame", "interrupted")
                                                 for p in folder.glob(f"{prefix}-{key}-*.json")},
            f"Unreconciled takes for {key}")
    if active:
        motion_audit.statistics(intervals, lane["stats"])
    peak_private = max(p["privatePeakBytes"] for p in peaks)
    peak_gpu = max(p["gpuCommittedPeakBytes"] for p in peaks)
    require(lane["peakPrivateBytes"] == peak_private and lane["peakGpuAllocationBytes"] == peak_gpu, "Peak drift")
    result = dict(name=key, readings=measurements, idleWakes=wakes, interruptions=interrupted,
                  private=peak_private, gpu=peak_gpu, stats=summarized(intervals, lane["stats"]) if active else None,
                  display={k: observed[k] for k in ("viewport", "screen", "tier", "dpr", "backend", "canvas")})
    claims = {"processMemory": (peak_private, CEILINGS[tier + "ProcessPrivateBytesMax"]),
              "gpuAllocation": (peak_gpu, CEILINGS["appGpuAllocationBytesMax"])}
    if tier == "eco" and active:
        claims["activeEcoP95"] = (result["stats"]["p95Ms"], 33.3)
    require(set(lane["claims"]) == set(claims), "Unexpected performance claims")
    for name, (value, limit) in claims.items():
        claim = lane["claims"][name]
        if targeted:
            # The Phase E runner makes no standalone qualification claim for
            # a single configuration. Independently enforce the same limits.
            require(require_limits and claim["measured"] is None and claim["status"] == "withheld"
                    and claim["ceiling"] == limit, f"Unexpected targeted claim for {key} {name}")
        else:
            require(claim["ceiling"] == limit and claim["measured"] == value
                    and claim["status"] == ("qualified" if value <= limit else "withheld"), f"Invalid {key} {name} claim")
        if require_limits:
            require(value <= limit, f"Exceeded {key} {name} limit")
    return result


def performance(folder, shell, wheel, *, require_limits=True, followup=None):
    summary = load(folder / "e05-summary.json")
    scope = load(folder / "support-scope.json")
    protocol = scope["sampling"]
    host = load(folder / "host-inventory.json")
    require(summary["supportScope"] == scope and scope["exeSha256"] == shell
            and scope["ceilings"] == CEILINGS and wheel == scope["candidateWheelSha256"]
            and wheel == summary["engine"]["identity"]["wheelSha256"] and summary["referenceHardwareMeasured"]
            and summary["hostInventory"] == host and scope["target"] == "rtx3070-reference"
            and host["powerPlan"]["value"] and host["availableRamBytes"] > 0 and "RTX 3070" in host["nvidia"][0]["name"]
            and host["nvidia"][0]["temperatureC"] > 0 and host["nvidia"][0]["driver"], "E05 hardware or package drift")
    require(protocol["fullSample"] and protocol["runsPerLane"] == 5 and protocol["runSeconds"] == 30
            and protocol["motionLane"] == "all" and protocol["startSamples"] == 10
            and protocol["maximumAllocationSampleGapMs"] == 3000 and protocol["interruptionLimitPerLane"] == 3,
            "Incomplete E05 protocol")
    require(not [e for e in summary["errors"] if e["lane"] != "accessibility"], "E05 performance errors")
    starts = summary["starts"]
    run = dict(exeSha256=shell, reportSha256=sha256_file(folder / "e05-summary.json"), host=host, starts={},
               protocol=protocol, acknowledgements={}, measurements={})
    for mode in ("cold", "warm"):
        values = starts[mode + "Ms"]
        require(len(values) == 10, "Incomplete launch sample")
        run["starts"][mode] = summarized(values, starts[mode], 5000 if mode == "cold" else 3000)
    for scene in SCENES:
        row = summary["warmCommandAcknowledgements"][scene]
        require(row["warmupCount"] == 10 and len(row["samples"]) == 30, "Unqualified command sample count")
        run["acknowledgements"][scene] = measured = summarized(row["samples"], row["stats"], 50)
        require(row["claim"]["measured"] == measured["p95Ms"] and row["claim"]["ceiling"] == 50,
                "Invalid warm acknowledgement claim")
        if require_limits:
            require(measured["p95Ms"] <= 50 and row["claim"]["status"] == "qualified", "Acknowledgement p95 above ceiling")
    specs = list(product(SCENES, TIERS, RENDERERS, MODES))
    lanes = summary["motionAndFrameRuns"]
    require(set(lanes) == {"-".join(spec) for spec in specs}, "Wrong E05 lanes")
    for spec in specs:
        key = "-".join(spec)
        run["measurements"][key] = audit_lane(folder, spec, lanes[key], require_limits)
    if followup is not None:
        from f01_followup import verify_followup
        require(require_limits, "A continuation needs a fully verified timing series")
        run["followup"] = verify_followup(folder, shell, wheel, run, **followup)
    elif require_limits:
        acc = summary["accessibility"]
        require(summary["passed"] and not summary["errors"] and acc["passed"] and acc["reader"]["passed"]
                and acc["reader"]["exeSha256"] == shell, "E05 accessibility or overall status failed")
    return run


def latency(folder, candidate):
    probe = load(folder / "probe.json")
    require(probe["passed"] and not probe["diagnostic"] and probe["sourceFingerprint"] == candidate["sourceFingerprint"]
            and probe["shellSha256"] == candidate["shellSha256"] and probe["wheelSha256"] == candidate["engineWheelSha256"],
            "Timing probe mismatch")
    stages = {"begin", "parsed", "ack", "reply", "present", "admission", "queued", "job"}
    marks = load(folder / "timings.json")
    require(stages <= {r["name"].split(":")[-1] for r in marks if r["name"].startswith("forge3d:command:")},
            "Missing command stage")
    events = {(m["detail"]["requestId"], m["name"].split(":")[-1]): m
              for m in marks if m["name"].startswith("forge3d:command:") and m["detail"].get("requestId")}
    seen, timings = set(), {}
    for spec in product(SCENES, TIERS, RENDERERS):
        key = "-".join(spec)
        rows = [json.loads(line) for line in (folder / f"{key}.ndjson").read_text("utf-8").splitlines()]
        require(len(rows) == 40, f"Missing command set {key}")
        for i, row in enumerate(rows):
            request = row["requestId"]
            require(row["i"] == i and row["warmup"] == (i < 10) and request not in seen, "Wrong warm-up or duplicate")
            seen.add(request)
            begin, parsed, ack = [events[request, stage] for stage in ("begin", "parsed", "ack")]
            ms = row["ms"]
            reply, frame = row["reply"], row["frame"]
            require(ack["detail"]["status"] == "applied"
                    and all(reply[k] == frame[k] == ack["detail"][k] for k in ("sequence", "sessionId"))
                    and ms["parse"] == parsed["detail"]["parseMs"] and 0 <= ms["commit"] <= ms["native"]
                    and ms["ipc"] == max(0, ms["roundTrip"] - ms["native"])
                    and ms["visible"] == frame["at"] - begin["startTime"]
                    and ms["acknowledgement"] == ack["startTime"] - begin["startTime"], "Timing attribution drift")
            for item in (reply, frame):
                require(any(m["name"] == "forge3d:command:" + item["stage"] and m["startTime"] == item["at"]
                            and all(item.get(k) == v for k, v in m["detail"].items()) for m in marks),
                        "Unmatched native or published sequence")
        export = load(folder / f"{key}-export.json")
        job = export["jobId"]
        start, admitted, queued = [events[export["requestId"], stage]["startTime"] for stage in ("begin", "admission", "queued")]
        done = [m["startTime"] for m in marks if m["name"] == "forge3d:command:job"
                and m["detail"]["jobId"] == job and m["detail"]["status"] == "done"]
        require(len(done) == 1 and export["ms"]["admission"] == queued - admitted
                and export["ms"]["completion"] == done[0] - start
                and export["output"]["sha256"] == sha256_file(folder / "fixtures" / f"{key}.png")
                and export["output"]["colours"] > 32, "Export acknowledgement or output drift")
        distributions = {k: stats([r["ms"][k] for r in rows[10:]], 50) for k in rows[0]["ms"]}
        require(distributions["acknowledgement"]["p95Ms"] <= 50, f"Palette acknowledgement p95 over ceiling for {key}")
        timings[key] = dict(commands=distributions, publication=export["ms"])
    return timings


def freeze_record(root, build):
    freeze = load(root / "freeze.json")
    for name, expected in freeze["evidence"].items():
        require(sha256_file(root / name) == expected, f"Freeze changed for {name}")
    inputs = load(root / "inputs.json")
    reconstructed = load(root / "rebuild.json")
    require(reconstructed["total"] == freeze["inputCount"] == len(inputs) and not reconstructed["absent"]
            and not reconstructed["differences"] and not reconstructed["extras"] and not load(root / "isolated-diff.json")
            and {"package-lock.json", "Cargo.lock", "docs/forge3d-studio-release-roadmap.html"} <= inputs.keys(),
            "Invalid continuation baseline reconstruction")
    require({p.relative_to(root / "source").as_posix() for p in (root / "source").rglob("*") if p.is_file()} == set(inputs),
            "Freeze file inventory changed")
    for name, expected in inputs.items():
        require(sha256_file(root / "source" / name) == expected, f"Frozen source changed for {name}")
    scenes = load(root / "scenes.json")
    require(len(scenes) == 8 and all(sha256_file(build / "extracted/Offline" / k) == v for k, v in scenes.items()),
            "Changed starter scenes")
    require(freeze["gaps"] and "pre-Rev 3" in str(freeze["gaps"]), "Missing historical limitation")
    return freeze


def compare(before, build, candidate, baseline, current, timing_dir, *, followup=None):
    freeze = freeze_record(before, build)
    old = performance(baseline, freeze["shell"], freeze["wheel"], require_limits=False)
    new = performance(current, candidate["shellSha256"], candidate["engineWheelSha256"], followup=followup)
    require(new["protocol"] == old["protocol"] and candidate["engineWheelSha256"] == freeze["wheel"],
            "Unmatched runtime or sampling")
    for item in ("powerPlan", "os", "totalRamBytes"):
        require(old["host"][item] == new["host"][item], f"Unmatched {item}")
    for item in ("driver", "name"):
        require(old["host"]["nvidia"][0][item] == new["host"]["nvidia"][0][item], "Changed adapter or driver")
    for key, row in new["measurements"].items():
        require(row["display"] == old["measurements"][key]["display"], f"Different displays for {key}")
    return dict(candidate=candidate, freeze=freeze, before=old, after=new, stages=latency(timing_dir, candidate),
                comparison="Continuation only. No pre-Rev 3 improvement claim.", passed=True)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("before", "build", "register", "baseline", "current", "timing", "out"):
        parser.add_argument("--" + key, required=True, type=Path)
    args = parser.parse_args()
    write(args.out, compare(args.before, args.build, load(args.register)["candidate"], args.baseline, args.current, args.timing))
