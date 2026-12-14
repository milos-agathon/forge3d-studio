"""Verify isolated installation, recovery and file failure evidence on the same packages."""

from collections import Counter
from datetime import datetime
import json
from pathlib import Path, PureWindowsPath
import re

# Adapted from the earlier Phase F installed-app verifier.
from checks import read as load, require, sha as sha256_file

RUNS = {
    "starter-switches": ("Standard", "Offline", "Standard", "Standard"),
    "installed-accessibility": ("Standard", "Offline"),
    "publication": ("Standard",),
}
TESTS = {
    "starter-switches": ("download", "switch-offline", "switch-standard", "restart"),
    "installed-accessibility": ("Standard", "Offline"),
    "publication": ("publication",),
}


def installed(folder, name, candidate):
    """Match the installation sequence, per-step receipts and raw evidence."""
    root = Path(folder)
    summary = load(root / "installed-receipt.json")
    require(summary["scenario"] == name and summary["passed"] is True and not summary.get("error")
            and summary["shellSha256"] == candidate["shellSha256"]
            and summary["sourceFingerprint"] == candidate["sourceFingerprint"]
            and summary["wheelSha256"] == candidate["engineWheelSha256"], f"Wrong {name} candidate or failed run")
    host = summary["hardware"]
    require((host["Model"] == "Phase E Windows x64" or
             host == {"Manufacturer": "BOCHS_", "Model": "BXPC____"})
            and summary["snapshot"] and summary["started"] < summary["finished"], "Missing guest identity")
    installs = [s for s in summary["steps"] if "edition" in s]
    require(tuple(s["edition"] for s in installs) == RUNS[name], "Incorrect install sequence")
    for install in installs:
        require(install["sha256"] == candidate["installers"][install["edition"]]
                and install["shellSha256"] == candidate["shellSha256"] and install["exitCode"] == 0,
                "Installer or installed shell changed")
    tests = [s for s in summary["steps"] if "test" in s]
    require(tuple(t["test"] for t in tests) == TESTS[name] and len(summary["steps"]) == len(tests) + len(installs),
            "Wrong or absent installed interactions")
    reports = {}
    for step in tests:
        key = step["test"]
        path = root / (key + ".json")
        require(step["passed"] is True and step["digest"] == sha256_file(path), "Broken guest step reference")
        trial = reports[key] = load(path)
        require(trial["passed"] is True and all(trial[k] == candidate[k] for k in ("sourceFingerprint", "shellSha256"))
                and trial["started"] < trial["finished"], f"Invalid {key} evidence")
    if name == "starter-switches":
        starters(root, summary, reports)
    elif name == "publication":
        publication(root, reports["publication"], candidate)
    else:
        for edition, report in reports.items():
            reader(root / ("reader-" + edition), edition, report, candidate)
    return dict(lane=name, passed=True, editions=RUNS[name], receipt=sha256_file(root / "installed-receipt.json"),
                tests={t["test"]: t["digest"] for t in tests})


def starters(root, summary, reports):
    steps = summary["reinstallation"]
    require(steps["uninstallExit"] == 0 and steps["previous"] != steps["current"], "Missing fresh reinstall")
    licensed = load(Path(__file__).with_name("data-rights.json"))["starterData"]
    pins = {v["sha256"] for v in licensed.values()}
    saved = load(root / "saved.json")
    manifest = {s["path"]: (s["sha256"], s["model"]) for s in saved}
    require(len(manifest) == len(saved) == 10 and Counter(s["name"] for s in saved)
            == {k: 2 for k in ("bryce", "swiss", "swiss-landcover", "fuji-labels", "luxembourg-rail")},
            "Incomplete starter project inventory")
    for path, (digest, model) in manifest.items():
        project = root / "projects" / PureWindowsPath(path).name
        require(sha256_file(project) == digest and load(project)["id"] == model["id"]
                and model["assets"] and model["terrains"], "Saved project or asset inventory mismatch")
    used = {a["sha256"] for _, model in manifest.values() for a in model["assets"]}
    require(used == pins and len(used) == 8, "Unexpected starter digests")
    for step, count in zip(TESTS["starter-switches"], (5, 15, 20, 20)):
        test = reports[step]
        require(test["step"] == step and len(test["opened"]) == count, f"Missing {step} reopen trials")
        for record in test["opened"]:
            require(manifest[record["file"]] == (record["sha256"], record["model"]), "Starter relinked or altered")
        require(len({t["file"] for t in test["opened"]}) == min(10, count), "Some projects were never reopened")
    first = reports["download"]
    repair = first["repair"]
    require(len(first["actions"]) == 6 and sum(a["expectedBytes"] for a in first["actions"][:5]) == 316003299
            and first["actions"][-1]["expectedBytes"] == repair["retryBytes"] == 3321356
            and repair["invalid"] not in used and repair["restored"] in used and len(repair["preserved"]) == 5,
            "Download, damaged-cache repair or existing projects not proven")


def publication(root, report, candidate):
    fixture = Path(__file__).resolve().parents[2] / "docs" / "vp18-fixtures"
    require({PureWindowsPath(p).name: v for p, v in report["protectedInputs"].items()}
            == {name: sha256_file(fixture / name) for name in ("A.studio3d", "west.tif", "east.tif", "survey.geojson")},
            "Publication input set changed")
    require(report["engine"]["wheelSha256"] == candidate["engineWheelSha256"]
            and report["probes"][-1]["identity"]["wheelSha256"] == candidate["engineWheelSha256"],
            "Engine was not validated")
    disk = report["disk"]
    raw = load(root / "test-disk.json")
    require(raw["Size"] == 384 * 1024**2 and not raw["IsBoot"] and not raw["IsSystem"]
            and raw["PartitionStyle"] == "RAW" and disk["enospc"] and 0 <= disk["freeBytes"] < 4096
            and disk["bytes"] > 100 * 1024**2, "Disk-full injection did not use the test volume")
    labels = {"case", "hard link", "symbolic link", "junction", "redirected parent", "traversal",
              "reserved name", "network", "renamed and substituted project"}
    labels.update(volume + operation for volume in ("no hard links", "access denied", "disk full")
                  for operation in (" project", " PNG and JSON"))
    cases = report["cases"]
    require({r["label"] for r in cases} == labels and len(cases) == len(labels)
            and all(r["error"] and r["members"] == r["files"] for r in cases), "Unverified failure or partial output")
    actual = {PureWindowsPath(p).name: h for p, h in report["positive"].items()}
    require(actual == {name: sha256_file(root / name) for name in ("control.png", "control.json", "copy-2.studio3d")}
            and load(root / "control.json")["engineIdentity"]["wheelSha256"] == candidate["engineWheelSha256"],
            "Publication control changed or used another engine")


def reader(folder, edition, report, candidate):
    require(report["edition"] == edition and report["installed"] and report["reader"] == "NVDA"
            and report["wheelSha256"] == candidate["engineWheelSha256"] and report["autosave"]["id"]
            and report["readerSha256"] == "23cadc236ad260d237c3ae3e6f2f3a58fc669f8bde6d9529a680a5a921037871",
            "Wrong reader, edition, recovery state or wheel")
    requests = report["requests"]
    require([r["status"] for r in requests] == ["failed", "applied", "applied", "completed", "applied", "applied"]
            and len({r["requestId"] for r in requests}) == 6, "Missing accessible terminal command")
    require(sha256_file(folder / "Accessible copy.studio3d") == report["projectSha256"]
            and sha256_file(folder / "Accessible still.png") == report["pngSha256"]
            and load(folder / "Accessible still.json")["jobId"] == requests[3]["steps"][0]["jobId"],
            "Export or saved scene differs from spoken command")
    require(report["readerVersion"] and report["display"]["scale"] > 0 and
            len(report["display"]["screen"]) == 2, "Missing installed display or reader version")
    require(requests[3]["steps"][0]["status"] == "completed" and
            requests[3]["steps"][0]["jobId"] == requests[3]["jobId"], "Admission alone is not completion")
    spoken = [json.loads(line) for line in (folder / "studio-speech.jsonl").read_text("utf-8-sig").splitlines() if line]
    utterances = [ob["id"] for ob in report["observations"]]
    require(utterances == ["launch-recovery", "restore", "palette", "command-error", "edit", "save", "export",
                           "close", "reopen"] and spoken and report["keys"], "Missing focus or speech path")
    for ob in report["observations"]:
        actual = ob["actual"]
        require(datetime.fromisoformat(ob["since"]) <= datetime.fromisoformat(actual["capturedUtc"]) and ob["focused"] and
                (ob["id"] in {"launch-recovery", "restore"} or
                 ob["focused"]["id"] == "command-forge-input"), "Stale speech or lost command focus")
        require(re.search(ob["expected"], actual["utterance"], re.I)
                and any(actual["utterance"] in str(line) for line in spoken)
                and sha256_file(folder / (ob["id"] + ".png")) == ob["image"]["sha256"],
                "Missing reader utterance or focus image")
    native = load(folder / "native.json")
    require(native == report["native"] and native["shellSha256"].lower() == candidate["shellSha256"]
            and {i["requested"] for i in native["icons"]} == {16, 32}
            and {i["name"] for i in native["images"]} == {"window.png", "taskbar.png"}, "Missing Windows icons")
    for item in native["icons"] + native["images"]:
        require(PureWindowsPath(item["name"]).name == item["name"] and item["width"] > 0 and item["height"] > 0
                and sha256_file(folder / item["name"]) == item["sha256"].lower(), "Changed native capture")
