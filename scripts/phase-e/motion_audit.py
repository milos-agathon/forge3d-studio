"""Independently recompute the P03 acceptance rules from unfiltered raw traces."""
from bisect import bisect_left
import math
from statistics import median


def require(condition, detail):
    if not condition:
        raise ValueError(detail)


def finite(value):
    return type(value) in (float, int) and math.isfinite(value)


def bounded(times, elapsed):
    require(finite(elapsed) and elapsed > 0 and len(times) >= 2 and all(map(finite, times)),
            "Incomplete active drive")
    edges = [0, *times, elapsed]
    gaps = [b - a for a, b in zip(edges, edges[1:])]
    require(min(gaps) >= 0 and max(gaps) <= 500, "Reordered sample or active gap over 500 ms")
    return gaps


def statistics(samples, claimed):
    require(samples and isinstance(claimed, dict) and all(finite(n) and n >= 0 for n in samples),
            "Missing or invalid timing evidence")
    ordered = sorted(samples)
    thresholds = {f"over{t}Ms": sum(n > t for n in samples) for t in (50, 100, 250, 500)}
    require(claimed.get("count") == len(samples) and claimed.get("excludedCount") == 0
            and claimed.get("gaps") == thresholds and claimed.get("dropThresholdMs") == 33.3
            and claimed.get("drops") == sum(n > 33.3 for n in samples), "Sample inventory drift")
    expected = {"medianMs": median(ordered), "worstMs": ordered[-1]}
    for p in (95, 99):
        expected[f"p{p}Ms"] = ordered[(len(samples) * p + 99) // 100 - 1]
    for key, value in expected.items():
        require(finite(claimed.get(key)) and abs(claimed[key] - value) <= .000501, f"Incorrect {key}")
    return expected


def active_trace(raw, evidence, renderer, minimum_ms):
    elapsed = raw["elapsedMs"]
    require(finite(elapsed) and elapsed >= minimum_ms and
            abs(raw["endEpochMs"] - raw["beginEpochMs"] - elapsed) < .001, "Truncated sample")
    require(evidence["sufficient"] and evidence["maximumGapMs"] == 500 and not evidence["reasons"]
            and evidence["elapsedMs"] == elapsed, "Unverified active drive")
    require(not any((e["kind"] == "blur" and not e["focused"]) or
                    (e["kind"] == "visibilitychange" and not e["visible"]) for e in raw["events"]),
            "Interrupted drive included")
    marks = raw["marks"]
    frames = [m["atMs"] for m in marks if m["kind"] == f"frame:{renderer}"]
    require(len(frames) == sum(m["kind"].startswith("frame:") for m in marks)
            and sum(m["kind"] == "navigation" for m in marks) > 1, "Renderer or navigation mismatch")
    queue = raw["submittedQueueAtMs"]
    require(len(queue or []) >= len(frames) if renderer == "webgpu" else not queue, "GPU count drift")
    if queue:
        require(queue == sorted(queue) and all(finite(n) and 0 <= n <= elapsed for n in queue),
                "Invalid submissions")
    moves = raw["moveTimes"]
    require(len(moves) == raw["inputs"] and moves == [entry["time"] for entry in raw["entries"]],
            "Missing input samples")
    for kind, sequence, field in (("moves", moves, "Move"), ("frames", frames, "Frame")):
        deltas = bounded(sequence, elapsed)
        require(raw.get("endpoints", {}).get(kind) ==
                {"count": len(sequence), "first": sequence[0], "last": sequence[-1]},
                f"Missing or changed {kind} endpoint")
        stats = evidence[kind + "Stats"]
        statistics(deltas, stats)
        require(evidence[kind] == len(sequence) and evidence[kind + "Gaps"] == stats["gaps"]
                and evidence[f"worst{field}GapMs"] == max(deltas), "Coverage changed")
    delays = []
    matched = set()
    for entry in raw["entries"]:
        i = bisect_left(frames, entry["time"])
        delay = frames[i] - entry["time"] if i < len(frames) else None
        require(entry["delay"] == delay and entry["frame"] == (i if delay is not None else None),
                "Wrong input correlation")
        if delay is not None:
            delays.append(delay)
            matched.add(i)
    require(len(delays) + raw["unpaired"] == len(moves) and raw["distinctSubmissions"] == len(matched)
            and raw["coalesced"] == len(delays) - len(matched), "Input inventory drift")
    statistics(delays, raw["inputToSubmitted"])
    return bounded(frames, elapsed)


def contact(raw, action):
    pointer = raw["contact"]
    require(action in ("active", "orbit", "pan", "fly") and raw["action"] == action
            and pointer["type"] == "mouse" and pointer["real"] is True
            and pointer["button"] == (2 if action == "pan" else 0), "Wrong motion or pointer")
    require(raw["samples"] == [[entry["time"], entry["x"], entry["y"]] for entry in raw["entries"]]
            and all(all(map(finite, sample)) for sample in raw["samples"]), "Changed input trace")
    events = raw["keys"]
    if action != "fly":
        require(not events, "Unexpected key sequence")
        return
    require(len(events) >= 4 and len(events) % 2 == 0, "Missing flight keys")
    prior = 0
    for i, (at, kind, key) in enumerate(events):
        require(finite(at) and prior <= at <= raw["elapsedMs"] and kind == ("keyup" if i % 2 else "keydown")
                and key == ("w" if i % 4 < 2 else "s"), "Incomplete flight sequence")
        prior = at


def drive(raw, record, renderer, action, minimum_ms):
    contact(raw, action)
    deltas = active_trace(raw, record["evidence"], renderer, minimum_ms)
    statistics(deltas, record["stats"])
    require(record["sufficient"] and not record["reasons"] and record["inputs"] == raw["inputs"]
            and record["frameCount"] == len(deltas) - 1
            and all(record[key] == raw[key] for key in ("elapsedMs", "inputToSubmitted", "unpaired", "coalesced",
                                                      "blocking", "distinctSubmissions", "firstSubmittedMs")),
            "Changed motion summary")
    return deltas


def stall(kind, duration, elapsed, moves, frames, cause, tasks, blocking):
    """Reject an unrelated gap or long task elsewhere in the recording."""
    require(len(moves) >= 2 and len(frames) >= 2 and cause["duration"] >= 750, "Missing injected stall")
    offset, index = cause["offset"], cause["beforeMove"]
    block = sum(max(0, min(elapsed, t["start"] + t["duration"]) - max(0, t["start"] + 50))
                for t in tasks)
    require(block > 500 and block == blocking and any(
        min(offset + cause["duration"], t["start"] + t["duration"]) - max(offset, t["start"]) > 500
        for t in tasks), "Missing corresponding long task")
    if kind == "first":
        caught = index == 0 and frames[0] > 500
    elif kind == "tail":
        caught = index == len(moves) and elapsed - frames[-1] > 500
    else:
        caught = 0 < index < len(moves) and moves[index] - moves[index - 1] > 500
        if kind == "second":
            caught = caught and index == 1
        else:
            caught = caught and kind == "middle" and duration / 2 <= offset < duration / 2 + 500
    for stamps in (moves, frames):
        bounds = [0, *stamps, elapsed]
        caught = caught and any(min(end, offset + cause["duration"]) - max(begin, offset) > 500
                                for begin, end in zip(bounds, bounds[1:]))
    require(caught, "Unrelated stall")


def preparation(prep, warm, recorded, renderer):
    require(all(prep.get(k) == v for k, v in recorded.items()) and recorded["warmUpSmooth"],
            "Preparation record changed")
    queue = recorded["gpuSettled"]
    if renderer == "webgpu":
        require(queue and finite(queue["waitMs"]) and queue["waitMs"] >= 0, "Missing GPU wait")
        for mode, ms in (("cold", 5000), ("warm", 2000)):
            require(queue[mode] == {"limitMs": ms, "withinLimit": queue["waitMs"] <= ms},
                    "GPU wait budget changed")
    else:
        require(queue is None, "Unexpected GPU wait on Compatibility")
    if warm is None:
        require(recorded["warmUp"] is None, "Missing active warm-up")
        return
    require(prep["preparationStart"] <= warm["beginEpochMs"] < warm["endEpochMs"] <= prep["preparationEnd"],
            "Warm-up outside preparation")
    contact(warm, warm["action"])
    require(warm["blocking"] == recorded["blocking"] and warm["inputToSubmitted"] == recorded["inputToSubmitted"],
            "Warm-up response or task summary changed")
    evidence = warm["evidence"]
    require({k: v for k, v in evidence.items() if k not in ("movesIntervals", "framesIntervals")} == recorded["warmUp"],
            "Warm-up summary changed")
    frames = active_trace(warm, evidence, renderer, 2500)
    require(frames == evidence["framesIntervals"] and
            bounded(warm["moveTimes"], warm["elapsedMs"]) == evidence["movesIntervals"],
            "Warm-up intervals changed")
