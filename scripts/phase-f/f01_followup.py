"""Audit an intact performance run and separate, same-build corrective checks.

Never splice frame series or discard a slow take. Preserve the affected
second campaign and require independent reproduction of every disputed case.
"""
from datetime import datetime
import json
from itertools import product

from f01_performance import CEILINGS, audit_lane, stats
from f01_revalidate import require
from phase_f_common import load, sha256_file


def accessibility(root, summary, shell):
    data = load(root / "accessibility.json")
    require(summary["accessibility"] == data and data["passed"] and not summary["errors"],
            "Incomplete accessibility follow-up")
    reader = data["reader"]
    require(reader == load(root / "screen-reader-transcript.json") and reader["exeSha256"] == shell
            and reader["passed"] and all(reader.get(k) for k in ("reader", "readerVersion", "timestampUtc", "reviewer")),
            "Missing exact-build reader")
    for item in ("open-command-forge", "read-command-error", "announce-recovery", "restore-recovery"):
        require(any(r["id"] == item and r["completed"] and r["utterance"].strip() for r in reader["observations"]),
                "Missing spoken action")
    ui = data["uia"]
    require(ui == load(root / "uia-transcript.json") and ui["ok"] and not ui["unnamedInteractiveVisible"],
            "Incomplete UI Automation inspection")
    restored = data["recovery"]
    require(restored == load(root / "keyboard-recovery.json") and restored["restored"]
            and restored["exposure"] == 0.73 and restored["focusPath"][-1] == "Restore", "Unverified restoration")
    dims = {(w, h, dpr) for (w, h), dpr in product(((1024, 640), (1440, 900), (1920, 1080)), (1, 1.25, 1.5, 2))}
    rows = data["layouts"]
    require(rows == load(root / "layouts-progress.json") and len(rows) == len(dims)
            and {(r["width"], r["height"], r["dpr"]) for r in rows} == dims, "Incomplete layout matrix")
    for row in rows:
        pick, layout = row["pick"], row["layout"]
        require(row["passed"] and row["feedback"].strip() and pick["passed"] and pick["pixels"] > 0
                and pick["selected"] == restored["cube"] and row["zoom"] >= 1.24
                and layout["client"] == [row["width"], row["height"]] and min(layout["canvas"]) > 0
                and not layout["clipped"] and row["largeText"]
                and all(v["reachable"] and v["afterPx"] > v["beforePx"] for v in row["largeText"]),
                "Unverified interaction at a required scale")
        colors = row["contrast"]
        require(sum(c["kind"] == "text" for c in colors) >= 3 and any(c["kind"] == "indicator" for c in colors)
                and all(c["ratio"] >= c["ceiling"] == {"text": 4.5, "indicator": 3}[c["kind"]] for c in colors),
                "Accessibility contrast failure")
    return sha256_file(root / "accessibility.json")


def verify_followup(folder, shell, wheel, primary, *, repeat, confirmation, observations, recovery):
    """Only recover a verified UI test race. All primary timing limits remain mandatory."""
    first = load(folder / "e05-summary.json")
    prior = load(folder / "performance-progress.json")
    require(not first["passed"] and first["accessibility"] is None and len(first["errors"]) == 1
            and first["errors"][0]["lane"] == "accessibility"
            and "Restore must dismiss the offer" in first["errors"][0]["error"]
            and prior == dict(first, errors=[]), "Unknown failure or changed original measurements")
    reproductions = [json.loads(row) for row in recovery.read_text(encoding="utf-8-sig").splitlines() if row.strip()]
    require(len(reproductions) >= 5 and all(r["exposure"] == .73 and len(r["samples"]) >= 2
            and r["samples"][-1]["text"] is None and r["samples"][-1]["afterMs"] < 1000
            and "Unsaved work found" in r["samples"][0]["text"] for r in reproductions),
            "No independent evidence of the asynchronous recovery transition")

    second = load(repeat / "e05-summary.json")
    extra = load(confirmation / "e05-summary.json")
    require(first["hostInventory"]["timestampUtc"] < second["hostInventory"]["timestampUtc"]
            < extra["hostInventory"]["timestampUtc"], "Follow-up order changed")
    for root, item in ((repeat, second), (confirmation, extra)):
        scope = load(root / "support-scope.json")
        host = load(root / "host-inventory.json")
        require(item["hostInventory"] == host and scope == item["supportScope"] and scope["exeSha256"] == shell
                and scope["candidateWheelSha256"] == wheel and scope["ceilings"] == CEILINGS
                and item["referenceHardwareMeasured"] and item["engine"]["identity"]["c07NativeMatch"]
                and item["engine"]["identity"]["wheelSha256"] == wheel and item["engine"]["readiness"] == "verified"
                and not item["engine"]["software"], "Changed follow-up binary or runtime")
        for key in ("powerPlan", "os", "totalRamBytes", "windows"):
            require(host[key] == primary["host"][key], f"Changed follow-up {key}")
        for key in ("name", "driver", "vramMiB"):
            require(host["nvidia"][0][key] == primary["host"]["nvidia"][0][key], f"Changed follow-up {key}")
        for key in ("pythonExecutableSha256", "nativeExtensionSha256", "forge3dFileSha256", "backend"):
            require(item["engine"]["identity"][key] == first["engine"]["identity"][key], "Changed runtime bytes")
    ui = [accessibility(root, item, shell) for root, item in ((repeat, second), (confirmation, extra))]
    require(second["supportScope"]["sampling"] == primary["protocol"] and not second["passed"]
            and second["motionAndFrameRuns"].keys() == primary["measurements"].keys()
            and second["warmCommandAcknowledgements"].keys() == primary["acknowledgements"].keys()
            and all(a["claim"]["status"] == "qualified" and a["stats"]["p95Ms"] <= 50
                    for a in second["warmCommandAcknowledgements"].values()), "Non-comparable second campaign")
    # This entire timing campaign is excluded. Account for pointer loss using
    # the original event stream. No take from this campaign replaces an
    # interval, take, or configuration in the intact qualifying series.
    lost = []
    failed = []
    repeated = {}
    for name, lane in second["motionAndFrameRuns"].items():
        if lane["sufficient"]:
            repeated[name] = audit_lane(repeat, name.split("-"), lane, False)
            failed.extend((name, k) for k, result in lane["claims"].items() if result["status"] != "qualified")
            continue
        require(name.endswith("-eco-webgpu-active") or name.endswith("-eco-compatibility-active"),
                "Unexplained incomplete test")
        require(len(lane["runs"]) == 5 and not lane["interrupted"]
                and all(lane["claims"][k]["status"] == "qualified" for k in ("processMemory", "gpuAllocation"))
                and lane["claims"]["activeEcoP95"]["measured"] is None
                and lane["claims"]["activeEcoP95"]["status"] == "withheld",
                "Unexpected unmeasured claim")
        missing = [row for row in lane["runs"] if not row["sufficient"]]
        require(missing, "Unexplained coverage problem")
        for take in missing:
            require(take["trace"] in {f"frame-{name}-{n}.json" for n in range(1, 6)}, "Wrong event stream")
            raw = load(repeat / take["trace"])
            frames = [m["atMs"] for m in raw["marks"] if m["kind"] == "frame:" + lane["renderer"]]
            require(not take["activeCoverage"] and raw["elapsedMs"] >= 30000 and frames
                    and raw["elapsedMs"] - frames[-1] > 500
                    and any(e["kind"] == "lostpointercapture" for e in raw["events"]),
                    "Unexplained interruption in secondary measurements")
            lost.append(take["trace"])
    require(len(failed) == 1 and failed[0][1] == "activeEcoP95", "Unexpected secondary failures")
    key = failed[0][0]
    spec = key.split("-")
    require(spec[1] == "eco" and spec[-1] == "active" and set(extra["motionAndFrameRuns"]) == {key}
            and extra["supportScope"]["sampling"] == dict(primary["protocol"], fullSample=False, motionLane=key)
            and not extra["passed"], "Incomplete or different confirmation scope")
    isolated = audit_lane(confirmation, spec, extra["motionAndFrameRuns"][key], True, targeted=True)
    display = primary["measurements"][key]["display"]
    # The first scene in a fresh profile can start with the taller canvas
    # seen on the first lane of both full runs. Never accept a smaller canvas
    # or mix its measurements into the matched comparison.
    initial = primary["measurements"]["swiss-eco-webgpu-active"]["display"]["canvas"]
    canvas = isolated["display"]["canvas"]
    require(display == repeated[key]["display"] and isolated["display"] == dict(display, canvas=canvas)
            and canvas in (display["canvas"], initial)
            and canvas[0] == display["canvas"][0] and canvas[1] >= display["canvas"][1]
            and initial == second["motionAndFrameRuns"]["swiss-eco-webgpu-active"]["observed"]["canvas"],
            "Display changed for independent recheck")
    timing = repeated[key]["stats"]
    require(timing["p95Ms"] > CEILINGS["activeEcoFrameIntervalP95Ms"], "Expected the original failed timing evidence")
    clear, busy = [], []
    start, end = None, None
    for take in second["motionAndFrameRuns"][key]["runs"]:
        raw = load(repeat / take["trace"])
        if start is None:
            start = raw["beginEpochMs"]
        end = raw["endEpochMs"]
        last = wake = None
        for mark in raw["marks"]:
            if mark["kind"] == "wake":
                wake = mark["atMs"]
            if mark["kind"] == "frame:" + spec[2]:
                if last is not None:
                    clear.append(wake - last)
                    busy.append(mark["atMs"] - wake)
                last = mark["atMs"]
    host = load(observations)
    require(datetime.fromisoformat(host["at"]).timestamp() * 1000 >= end
            and any(o["place"].startswith("other Studio checkout") and o["cpu"] > 0
                    and datetime.fromisoformat(o["created"]).timestamp() * 1000 <= end
                    and o["task"].startswith("studio_shell-") for o in host["observations"]),
            "Missing overlapping Studio test evidence")
    require(stats(busy)["drops"] == 0 and stats(clear)["drops"] == timing["drops"],
            "A slow rendering path needs investigation")
    return dict(passed=True, creditedSeries=primary["reportSha256"], accessibility=ui,
                repeatSha256=sha256_file(repeat / "e05-summary.json"), lostPointerCapture=lost,
                confirmationSha256=sha256_file(confirmation / "e05-summary.json"),
                overlappingRun=dict(key=key, passed=False, observed=timing, beforeWake=stats(clear), draw=stats(busy)),
                confirmation=isolated, limitation="Concurrent test load is unqualified. Causation was not established.")
