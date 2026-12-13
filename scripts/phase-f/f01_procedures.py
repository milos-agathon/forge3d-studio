"""Re-evaluate the release procedure matrix from individual packaged results."""

from pathlib import Path
import argparse
import re

from f01_revalidate import require
from phase_f_common import REPO, load, sha256_file, write

FIELD = "64b7cf093cf38d73cd88b8b099193f44a36bf764"
FALLBACKS = {
    "blocked-C": "WebGPU unavailable",
    "missing-empty": "WebGPU unavailable",
    "explicit-C": "View menu override",
    "saved-A": "Multiple visible terrains",
    "saved-B": "Terrain transform",
    **{f"adapter-{cause}-{kind}": "No compatible WebGPU adapter is available"
       for cause in ("unavailable", "rejected") for kind in ("empty", "C")},
    **{f"device-rejected-{kind}": "Device request failed" for kind in ("empty", "C")},
}
LOSSES = {f"{action}-{when}" for action in ("loss", "recreate") for when in ("idle", "mid-drag")}
SAVED = {"saved-A", "saved-B"}
MATRIX = set(FALLBACKS) | LOSSES | {"healthy-C", "native-output"}
LANES = {
    18: {"healthy-C", *SAVED}, 29: LOSSES, 30: {"bryce", "local"},
    31: set("empty bryce mixed shadowed hdr c fallback migratedPreference A B".split()),
    35: set("missing-empty missing-terrain adapter-empty adapter-terrain device-empty device-terrain "
            "saved-A saved-B explicit-C local-assets healthy-C legacy-A".split()),
    36: MATRIX,
}
PROCEDURES = {
    "vp18": 18, "vp29": 29, "vp30-offline-app": 30, "vp31-cutover": 31,
    "vp32-native": 32, "vp32-field-baseline": 32, "vp33-perf": 33, "vp35": 35, "vp36": 36,
}


def digest(value):
    return bool(isinstance(value, str) and re.fullmatch("[a-f0-9]{64}", value))


def check_trace(trace, label):
    require(trace["network"] and not trace["errors"] and not trace["uncaught"], f"{label} trace failure")
    require(not any(ctx.get("result") and "webgl" in ctx["name"] for ctx in trace["contexts"]),
            f"{label} loaded the retired renderer")


def check_frames(folder, name, row):
    files = {}
    for kind, frame in row["frames"].items():
        filename = frame.get("pixelsFile") or frame["file"]
        path = folder / name / filename
        require(Path(filename).name == filename and path.is_file() and sha256_file(path) == frame["sha256"],
                f"{name} {kind} missing or modified visible frame")
        files[kind] = {"file": filename, "sha256": frame["sha256"]}
    require(files, f"{name} missing frames")
    return files


def fault_matrix(folder, cases, shell):
    """VP-34 is the scenario specification. VP-36 executes it in the packaged WebView."""
    require(set(cases) == MATRIX and len(cases) == 17, "Incomplete VP-34 matrix")
    findings = {}
    for name in sorted(cases):
        row = cases[name]
        require(row["passed"] is True and row["candidateShell"]["sha256"] == shell, f"{name} wrong binary or failed")
        check_trace(row["candidateTrace"], name)
        statuses = [step["text"] for step in row["transitions"]]
        expected = "WebGPU available"
        if name in SAVED:
            expected = FALLBACKS[name]
        if name == "native-output":
            expected = "View menu override"
        require(statuses and statuses[-1].endswith(expected), f"{name} final backend differs")
        result = findings[name] = dict(expectedFinal=expected, observedFinal=statuses[-1], transitions=statuses)
        if name == "native-output":
            require(row["engine"]["readiness"] == "verified" and digest(row["sourceSha256"]), "VP-34 native source")
            hashes = row["auto"]["hashes"]
            require(len(hashes) == 4 and all(map(digest, hashes)) and hashes == row["compatibility"]["hashes"]
                    and row["auto"]["keyedRenders"] and row["compatibility"]["keyedRenders"],
                    "VP-34 preview, still or keyed native output drift")
            result["nativeOutput"] = hashes
            continue
        result["frames"] = check_frames(folder, name, row)
        if name in FALLBACKS:
            reason = FALLBACKS[name]
            require(any(s.startswith("Viewport compatibility editor") and s.endswith(reason) for s in statuses),
                    f"{name} did not enter the expected fallback")
            result["expectedFallback"] = reason
        if name.startswith(("adapter-", "device-", "blocked-", "missing-")):
            startup = row["startup"]
            for stage in ("coldOpen", "rejectedRetry", *(("reopen",) if name.endswith("-C") else ())):
                actual = startup[stage]
                if name.startswith(("blocked-", "missing-")):
                    require(actual == [], f"{name} requested an absent API")
                else:
                    api, outcome, _ = name.split("-")
                    require(actual and actual[-1] == {"api": "request" + api.capitalize(), "outcome": outcome},
                            f"{name} failed to reproduce {stage}")
            result["faults"] = startup
        if name in LOSSES:
            attempts = [a["outcome"] for a in row["attempts"]]
            require(any("Recovering WebGPU" in s and "DEVICE_LOST" in s for s in statuses)
                    and row["lossCommands"] == [] and attempts[0] == attempts[-1] == "created",
                    f"{name} device loss changed the project or was not recovered")
            if name.startswith("loss-"):
                require("rejected" in attempts and row["resumedDrag"] and row["idleAfterRetry"]
                        and any("WebGPU recovery failed" in s for s in statuses), f"{name} missing failed recreation")
            else:
                require(attempts == ["created", "created"] and row["idleAfterRecreation"],
                        f"{name} missing automatic recreation")
            result["devices"] = attempts
        if name in SAVED:
            protection = row["saveProtection"]
            require(protection["menuDisabled"] and len(protection["failures"]) >= 3
                    and all("preserve the original" in m for m in protection["failures"]),
                    f"{name} missing overwrite protection")
        if name.endswith("-empty"):
            require(digest(row["sourceSha256"]), f"{name} no input protection")
        elif not name.startswith("recreate-"):
            hashes = row["sourceHashes"]
            require(hashes["before"] == hashes["after"] == hashes["repositoryAfter"]
                    and (name in LOSSES or hashes["before"]) and digest(row["savedSha256"]),
                    f"{name} changed sources")
            require({"edited", "undo", "redo", "reopened"} <= set(row["frames"]), f"{name} missing edit traces")
            edit = row["completed"]
            require(edit["historyAfter"] == edit["historyBefore"] + 1 and len(edit["commands"]) == 1
                    and abs(edit["pose"]["translation"]["x"] - edit["expectedX"]) <= .0001,
                    f"{name} wrong committed edit")
            for key in ("successfulRetryCommands", "rejectedRetryCommands"):
                require(not row.get(key), f"{name} retry triggered a command")
            result.update(sourceHashes=hashes["before"], savedSha256=row["savedSha256"], commands=row["commandCounts"])
    return findings


def check_vp11(report, candidate):
    require(report["passed"] and report["packaged"] and report["field"] == FIELD
            and report["candidateShell"]["sha256"] == candidate["shellSha256"]
            and report["candidateWheelSha256"] == candidate["engineWheelSha256"],
            "VP-11 input drift")
    check_trace(report["candidateTrace"], "VP-11")
    require(report["protectedBefore"] and report["protectedBefore"] == report["protectedAfter"], "VP-11 project drift")
    readings = report["readings"]
    expected = load(REPO / "docs/vp11-results.json")["readings"]["field"]
    require(len(expected) == 67 and readings["field"].keys() == readings["candidate"].keys() == expected.keys(),
            "VP-11 wrong cursor inventory")
    for name, old in expected.items():
        field, test = readings["field"][name], readings["candidate"][name]
        require(test["input"]["trusted"] and field["input"]["trusted"] and not test["selections"]
                and test["text"] == field["text"] == old["text"]
                and all(field[key] == test[key] for key in ("client", "dpr", "metres", "cssSize", "size")),
                f"VP-11 cursor mismatch {name}")
    require(set(report["timing"]) == set("trailing reentry wheel resize sceneSync leave hide capture project".split())
            and report["hybridOrbit"]["captured"] and len(report["framebufferEdges"]) == 3
            and set(report["stationaryWheel"]) == set(report["sidebar"]) == {"webgpu", "compatibility"}
            and len(report["selection"]["calls"]) == 1 and report["selection"]["pixel"] == [398, 346],
            "VP-11 timing, backend or selection coverage")
    return {name: {"expected": v["text"], "actual": readings["candidate"][name]["text"]} for name, v in expected.items()}


def procedure(name, folder, report, candidate):
    number = PROCEDURES[name]
    cases = report["cases"]
    shell = candidate["shellSha256"]
    require(report["passed"] is True and cases, f"Failed {name}")
    expected = LANES.get(number, {"candidate"} if name == "vp32-native" else {"candidate", "field"})
    require(set(cases) == expected, f"Unexpected cases in {name}")
    if number in (18, 29, 35, 36):
        for label, case in cases.items():
            require(case["candidateShell"]["sha256"] == shell and (number == 35 or case["passed"]),
                    f"Wrong {name} case {label}")
            check_trace(case["candidateTrace"], label)
        if number == 35:
            require(len(report["landmarks"]) >= 2 and all(r["status"] for r in cases.values()),
                    "VP-35 missing landmarks or status")
        else:
            require(report["executableSha256"] == shell, f"{name} package drift")
    elif number == 30:
        require(report["install"]["executableSha256"] == shell
                and report["install"]["installerSha256"] == candidate["installers"]["Offline"]
                and all(digest(row["sha256"]) for row in cases.values()), "VP-30 wrong installed application")
    else:
        require(report["candidateShell"]["sha256"] == shell, f"{name} executable drift")
        check_trace(report["candidateTrace"], name)
    if number == 31:
        for role in ("fallback", "migration", "compatibility"):
            require(report[role + "Shell"]["sha256"] == shell, "VP-31 inconsistent fallback binary")
        require(report["productionChunks"] and cases["fallback"]["additionalEdits"], "VP-31 incomplete cutover")
    if number == 32:
        if name == "vp32-native":
            require(report["engine"]["wheelSha256"] == candidate["engineWheelSha256"], "VP-32 wrong engine")
        else:
            historical = report["historicalBryce"]
            require(historical["applies"] and historical["actual"] == historical["expected"] and report["field"] == FIELD,
                    "VP-32 historical reference drift")
            for scene in ("bryce", "mixed", "without-mesh", "without-vector"):
                require(cases["candidate"][scene]["hashes"] == cases["field"][scene]["hashes"],
                        f"VP-32 native difference {scene}")
    if number == 33:
        pair = report["pair"]
        require(report["field"] == FIELD and pair["frameTimeRatio"] <= 1.10 and cases["candidate"]["orbit"]["fps"] >= 55
                and set(pair["poses"]) == {"default", "low-oblique", "near-nadir"}
                and all(p["iou"] >= .995 and p["maxLandmarkError"] <= 1 for p in pair["poses"].values()),
                "VP-33 field comparison failed")
    return {"expected": sorted(expected), "observed": sorted(cases), "passed": True}


def verify(run, vp11, gpu, candidate):
    from f01_parity import verify_pixels

    run, vp11, gpu = map(Path, (run, vp11, gpu))
    reviewed = load(run / "E03-verified.json")
    require(reviewed["passed"] and reviewed["candidate"] == candidate and set(reviewed["procedures"]) == set(PROCEDURES),
            "E03 verdict not reconciled for these inputs")
    telemetry = load(gpu)
    require(telemetry["passed"] and telemetry["driverProviderSha256"] == sha256_file(REPO / "scripts/rev3/gpu-inventory.mjs")
            and all(telemetry[k] == candidate[k] for k in ("sourceFingerprint", "shellSha256"))
            and telemetry["calls"] == ["powershell.exe"]
            and telemetry["providerFixture"]["nvidia"]["status"] == "not-applicable"
            and "RTX 3070" in telemetry["reference"]["nvidia"]["details"], "Wrong provider control")
    verdicts = {"11": {"passed": True, "comparisons": check_vp11(load(vp11 / "results.json"), candidate),
                       "evidence": sha256_file(vp11 / "results.json")}}
    for name, prefix in reviewed["procedures"].items():
        require(re.fullmatch(r"E03(?:-[a-zA-Z0-9-]+)?", prefix), "Invalid attempt path")
        folder = run / prefix / name
        report = load(folder / "results.json")
        data = procedure(name, folder, report, candidate)
        data["evidence"] = sha256_file(folder / "results.json")
        entry = verdicts.setdefault(str(PROCEDURES[name]), {"passed": True, "checks": {}})
        entry["checks"][name] = data
        if name == "vp36":
            findings = fault_matrix(folder, report["cases"], candidate["shellSha256"])
            verdicts["34"] = {"passed": True, "specification": sha256_file(REPO / "docs/vp34.md"),
                              "executedBy": "VP-36", "evidence": data["evidence"], "checks": findings}
    require(set(verdicts) == set("11 18 29 30 31 32 33 34 35 36".split()), "Incomplete procedure ledger")
    return {"candidate": candidate, "telemetry": telemetry, "procedures": verdicts,
            "parity": verify_pixels(run, candidate), "passed": True}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("run", "vp11", "gpu", "register", "out"):
        parser.add_argument("--" + key, type=Path, required=True)
    args = parser.parse_args()
    write(args.out, verify(args.run, args.vp11, args.gpu, load(args.register)["candidate"]))
