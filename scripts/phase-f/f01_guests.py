"""Verify isolated installation, recovery and file failure evidence on the same packages."""

from collections import Counter
from datetime import datetime
from ipaddress import ip_address
import json
from pathlib import Path, PureWindowsPath
import re

from f01_revalidate import require
from phase_f_common import load, sha256_file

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


def check_install(folder, receipt, candidate, native_sha256, version):
    """Match the installation and running desktop to the raw transcripts in this guest."""
    scenario = receipt["scenario"]
    require(scenario in ("online-standard", "offline-standard", "isolated-offline"), "Unexpected install scenario")
    edition = "Offline" if scenario == "isolated-offline" else "Standard"
    steps = receipt["steps"]
    desktop = receipt["desktop"]
    require(len(steps) == 1 and steps[0]["label"] == scenario and type(steps[0]["exitCode"]) is int
            and steps[0]["exitCode"] == 0 and steps[0]["installerSha256"] == candidate["installers"][edition]
            and steps[0]["shellSha256"] == desktop["shellSha256"] == candidate["shellSha256"]
            and steps[0] == load(folder / f"{scenario}-install.json"), "Missing or changed installer step")
    require(desktop == load(folder / scenario / "desktop-receipt.json")
            and desktop["action"] == ("all-starters" if edition == "Offline" else "empty"),
            "Missing or changed interactive desktop receipt")
    if edition == "Standard":
        return
    local, probe = receipt["localEngine"], desktop["initialEngine"]
    identity = probe["identity"]
    require(probe["wheelSha256"] == local["wheelSha256"] == candidate["engineWheelSha256"]
            and identity["pythonExecutableSha256"] == local["pythonSha256"]
            and re.fullmatch(r"[a-f0-9]{64}", local["pythonSha256"])
            and PureWindowsPath(identity["pythonExecutable"]) == PureWindowsPath(local["python"])
            and identity["nativeExtensionSha256"] == native_sha256 and identity["packageVersion"] == version
            and PureWindowsPath(identity["nativeExtensionPath"]) ==
                PureWindowsPath(local["wheelRoot"]) / "forge3d" / "_forge3d.pyd",
            "The isolated interpreter or installed native extension differs from the tested wheel")
    # Installation proves offline starter access. Hardware rendering has its own probe and output.
    geometry = desktop["previewGeometry"]
    require(geometry["grid"]["lines"] == geometry["grid"]["labels"] > 0 and geometry["vector"]["lines"] > 0,
            "Unverified local starter geometry")
    entries = desktop["starters"]
    pins = load(Path(__file__).with_name("f02_licenses.json"))["starterData"]
    observed = set()
    require(len(entries) == len({row["projectId"] for row in entries}) == 5,
            "Expected five different installed starter projects")
    for row in entries:
        require(row["reopenedAfterRestart"] is True and re.fullmatch(r"[a-f0-9]{64}", row["projectSha256"])
                and row["terrainIds"] and row["assetPaths"] == [a["path"] for a in row["assets"]]
                and any(asset["kind"] == "dem" for asset in row["assets"]),
                f"Unverified starter restart or asset references for {row['id']}")
        for asset in row["assets"]:
            path = PureWindowsPath(asset["path"])
            key = "/".join(path.parts[-3:])
            require(path.is_absolute() and ".." not in path.parts and key in pins
                    and asset["sha256"] == pins[key]["sha256"] == path.parts[-4],
                    f"Unexpected installed starter asset for {row['id']}")
            observed.add(key)
    require(observed == set(pins), "The Offline guest did not exercise the complete starter inventory")


def desktop_exits(root, name):
    """Prove clean app shutdown using the actual interactive user's result."""
    inventory = {
        "publication": ["publication_desktop"],
        "installed-accessibility": [f"{edition}_{stage}" for edition in RUNS["installed-accessibility"]
                                   for stage in ("seed", "interactive")],
        "starter-switches": [f"starters_{step}_{stage}" for step in TESTS["starter-switches"]
                             for stage in ("first", "relaunch")],
    }
    results = {}
    for prefix in inventory[name]:
        marker = load(root / f"{prefix}_interactive-exit.json")
        launcher = load(root / f"{prefix}_launcher-state.json")
        log = (root / f"{prefix}_worker-trace.log").read_text(encoding="utf-8-sig")
        require(launcher["marker"] == marker and re.fullmatch(r"[a-f0-9]{32}", marker["runId"])
                and marker["runId"] == launcher["runId"] and marker["utc"] >= launcher["started"]
                and type(marker["exitCode"]) is int and marker["exitCode"] == 0 and not marker["error"]
                and re.search("starting Studio.*ready on port [0-9]+.*stop requested.*Studio exited", log, re.S)
                and marker["runId"] not in results.values(),
                f"Missing, mismatched or failed interactive exit: {prefix}")
        results[prefix] = marker["runId"]
    return results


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
            reader_shutdown(edition, report, load(root / ("reader-" + edition) / "shutdown.json"))
        prior = load(root / "reader-Standard/shutdown.json")
        following = load(root / "reader-Offline/shutdown.json")
        require(datetime.fromisoformat(prior["endUtc"]) <= datetime.fromisoformat(following["startUtc"]),
                "Overlapping reader sessions")
    return dict(lane=name, passed=True, editions=RUNS[name], exits=desktop_exits(root, name),
                receipt=sha256_file(root / "installed-receipt.json"),
                tests={t["test"]: t["digest"] for t in tests})


def starters(root, summary, reports):
    steps = summary["reinstallation"]
    require(steps["uninstallExit"] == 0 and steps["previous"] != steps["current"], "Missing fresh reinstall")
    licensed = load(Path(__file__).with_name("f02_licenses.json"))["starterData"]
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


def taskbar_glyph(taskbar, reference):
    """Match the two-tone mountain silhouette at Explorer's display scale."""
    from PIL import Image

    def pixels(image):
        rgb = image.convert("RGB")
        return {(x, y) for y in range(rgb.height) for x in range(rgb.width)
                for r, g, b in (rgb.getpixel((x, y)),)
                if r > 165 and r - b > 90 and r >= g > b + 22}

    hits = pixels(taskbar)
    score, best = 0, None
    for size in (16, 20, 24, 28, 32):
        template = pixels(reference.resize((size, size), Image.Resampling.LANCZOS))
        if not template:
            continue
        offsets = Counter((x - i, y - j) for i, j in template for x, y in hits
                          if 0 <= x - i <= taskbar.width - size and 0 <= y - j <= taskbar.height - size)
        for (x, y), shared in offsets.items():
            # A solid orange badge can have more matching foreground pixels
            # than the Studio glyph. Rank by shape, including background.
            if shared < max(0.80, score) * len(template):
                continue
            local = sum((x+i, y+j) in hits for i in range(size) for j in range(size))
            iou = shared / (len(template) + local - shared)
            if iou > score:
                score, best = iou, (x, y, size)
    return score, best


def check_icons(folder, native, shell):
    from PIL import Image, ImageChops
    from phase_f_common import REPO

    requested = [i["requested"] for i in native["icons"]]
    handles = native["windowIcons"]
    require(native["shellSha256"].lower() == shell and native["dpi"] == 96
            and sorted(requested) == [16, 32] and handles
            and sorted([i["requested"] for i in handles] + native["unavailableWindowRequests"]) == [16, 32]
            and sorted(i["name"] for i in native["images"]) == ["taskbar.png", "window.png"],
            "Missing native Windows shell or window observations")
    for item in native["icons"] + handles + native["images"]:
        path = folder / item["name"]
        require(PureWindowsPath(item["name"]).name == item["name"]
                and sha256_file(path) == item["sha256"].lower(), "Changed native capture")
        with Image.open(path, formats=["PNG"]) as image:
            require(image.size == (item["width"], item["height"]), "Native size mismatch")
    with Image.open(REPO / "src-tauri/icons/icon.ico", formats=["ICO"]) as icon:
        for item in native["icons"] + handles:
            size = item["width"]
            if item in native["icons"]:
                require(item["source"] == "SHGetFileInfoW" and size == item["requested"],
                        "Explorer did not return the requested size")
            else:
                require(item["source"] == "window", "Unknown window icon source")
            require(size in (16, 32) and size == item["height"], "Invalid native icon size")
            with Image.open(folder / item["name"], formats=["PNG"]) as actual:
                expected = icon.ico.getimage((size, size)).convert("RGBA")
                differences = ImageChops.difference(actual.convert("RGBA"), expected).getextrema()
                # Shell premultiplication and conversion back to RGBA can round partially opaque RGB.
                require(differences[3][1] == 0 and all(d[1] <= 3 for d in differences[:3]),
                        "Installed shell icon differs from the qualified ICO")
        large = icon.ico.getimage((32,32))
        with Image.open(folder / "taskbar.png") as taskbar:
            score, where = taskbar_glyph(taskbar, large)
            require(score >= 0.80 and where, "Studio icon not visible on the guest taskbar")
        with Image.open(folder / "window.png") as window:
            title = window.crop((0, 0, min(160, window.width), min(36, window.height)))
            require(taskbar_glyph(title, large)[0] >= 0.80, "Missing title bar icon")
        return {"taskbarGlyph":where, "taskbarIoU":score}


def lifecycle_installs(steps, candidate, previous):
    """Validate all setup invocations, including repair and the switch back to Standard."""
    plan = {"first-install": None, "upgrade": "Standard", "standard-to-offline": "Offline",
            "repair": "Offline", "offline-to-standard": "Standard", "reinstall": "Offline",
            "rollback": None, "standard-faults": "Standard"}
    require([step["label"] for step in steps] == list(plan), "Wrong lifecycle setup sequence")
    for step in steps:
        edition = plan[step["label"]]
        setup = candidate["installers"][edition] if edition else previous["studioInstallerSha256"]
        shell = candidate["shellSha256"] if edition else previous["studioShellSha256"]
        require(step["installerSha256"] == setup and step["shellSha256"] == shell and step["exitCode"] == 0,
                f"Wrong lifecycle installer, shell or exit code at {step['label']}")


def check_lifecycle(folder, candidate):
    """Trace the upgraded profile, autosave and concurrent workers back to their own receipts."""
    report = load(folder / "vm-receipt.json")
    prior = load(Path(__file__).with_name("f02_previous_release.json"))
    lifecycle_installs(report["steps"], candidate, prior)
    seed = load(folder / "seed/desktop-receipt.json")
    fixture = seed["fixture"]
    require(seed["passed"] and seed["shellSha256"] == prior["studioShellSha256"]
            and fixture == load(folder / "fixtures/tracked-fixtures.json") == report["seed"]["fixture"]
            and fixture["exposure"] == 0.73, "Wrong lifecycle project or autosave")
    snapshot = fixture["snapshot"]
    protected = {PureWindowsPath(name).name: digest for name, digest in fixture["files"].items()}
    require(len(protected) == len(fixture["files"]) == 6 and
            set(protected) == {"A.studio3d", "east.tif", "west.tif", "survey.geojson",
                               "user-project.studio3d", snapshot["id"]}, "Missing lifecycle inputs")
    for original, digest in protected.items():
        name = "recovery-original.studio3d" if original == snapshot["id"] else original
        require(sha256_file(folder / "fixtures" / name) == digest, f"Changed lifecycle fixture {name}")
    for step in report["steps"]:
        label = step["label"]
        setup = load(folder / (label + "-install.json"))
        require(all(setup[k] == step[k] for k in ("label", "installerSha256", "exitCode", "pid", "shellSha256")),
                f"Setup record differs at {label}")
        if label == "standard-faults":
            continue
        trial = load(folder / label / "desktop-receipt.json")
        restored = trial["recovery"]
        require(trial == report["transitions"][label] and trial["action"] == "reopen" and trial["passed"]
                and trial["shellSha256"] == setup["shellSha256"] and restored["id"] == snapshot["id"]
                and restored["exposure"] == fixture["exposure"] and restored["projectId"] == fixture["projectId"]
                and restored["reopened"] and restored["hashesIntact"], f"Wrong restored project at {label}")
    require(report["uninstall"]["exitCode"] == 0 and report["uninstall"]["fixtureHashesIntact"]
            and report["uninstall"]["passed"], "Uninstall did not preserve the profile")
    accounts = folder / "faults/concurrent-windows-user"
    workers = load(accounts / "verified-studio.json")
    exit_record = load(accounts / "account-exit.json")
    ready = load(accounts / "studio-ready.json")
    faults = load(folder / "faults/fault-receipt.json")
    require(faults["passed"] and faults["shellSha256"] == candidate["shellSha256"]
            and workers["firstPid"] != workers["secondPid"] == ready["pid"] and workers["port"] == ready["port"]
            and exit_record["exitCode"] == 0 and not exit_record.get("error")
            and [workers["firstSid"], workers["secondSid"]] == faults["cases"]["concurrent"]["ownerSids"]
            == report["faults"]["cases"]["concurrent"]["ownerSids"], "Wrong Windows users or failed transfer worker")
    checks = load(folder / "engine-checks-installed.json")
    for state in ("c07-candidate", "pinned-control-98040910", "public-1.53.1", "absent-engine"):
        row = checks[state]
        log = "engine-installed-" + ("absent" if state == "absent-engine" else state) + ".log"
        require(row["passed"] and row["exitCode"] == report["installedEngineChecks"][state]["exitCode"]
                and PureWindowsPath(row["log"]).name == log and (folder / log).stat().st_size > 0,
                f"Installed engine check not recorded for {state}")


def check_bootstrap(receipt):
    """Recheck the clean WebView2 precondition and observed Microsoft updater connection."""
    connection = receipt["onlineConnection"]
    network = receipt["network"]
    start = datetime.fromisoformat(connection["readyUtc"].replace("Z", "+00:00"))
    end = datetime.fromisoformat(connection["connectedUtc"].replace("Z", "+00:00"))
    require(not connection["webView2"] and not receipt["webView2Before"]
            and start < end and connection["addresses"]
            and network["blocked"] is False and network["capture"] == "pktmon"
            and any(e["id"] == 5156 and str(e["port"]) == "443"
                    and re.search(r"(?i)(MicrosoftEdgeUpdate|MicrosoftEdgeWebView2[^\\/]*)\.exe$", e["application"])
                    and not ip_address(e["destination"]).is_loopback for e in network["external"]),
            "Missing clean online WebView2 bootstrap evidence")


def check_reader_focus(native, observations):
    pid = native["studioPid"]
    require(type(pid) is int and pid > 0 and native["foregroundBefore"] == native["foregroundAfter"] == pid,
            "Studio lost the foreground during native capture")
    for event in observations:
        speech = event["actual"]
        require(pid in (speech["foregroundPid"], speech["foregroundRootPid"]),
                "Spoken feedback belongs to another foreground application")
        require(datetime.fromisoformat(speech["capturedUtc"].replace("Z", "+00:00"))
                >= datetime.fromisoformat(event["since"].replace("Z", "+00:00")), "Spoken feedback was stale")


def reader_shutdown(edition, report, record):
    retired = record["retired"]
    require(record["edition"] == edition and record["readerSha256"] == report["readerSha256"]
            and record["initial"] == record["remaining"] == 0 and record["quietSamples"] >= 6
            and isinstance(retired, list) and all(type(pid) is int and pid > 0 for pid in retired)
            and len(retired) == len(set(retired))
            and datetime.fromisoformat(record["startUtc"]) <= datetime.fromisoformat(report["started"])
            < datetime.fromisoformat(report["finished"]) <= datetime.fromisoformat(record["endUtc"]),
            "Incomplete isolation of the portable reader session")


def check_render_focus(report):
    observed = report.get("renderFocus") or {}
    exports = [item for item in report.get("observations", []) if item["id"] == "export"]
    require(observed.get("start") is True and observed.get("end") is True
            and observed.get("blur") == [] and len(exports) == 1
            and exports[0]["focused"].get("documentFocused") is True,
            "Missing continuous editor focus during the keyboard export")


def reader(folder, edition, report, candidate):
    check_render_focus(report)
    require(report["edition"] == edition and report["installed"] and report["reader"] == "NVDA"
            and report["startup"]["identity"]["wheelSha256"] == candidate["engineWheelSha256"]
            and report["wheelSha256"] == candidate["engineWheelSha256"] and report["autosave"]["id"]
            and report["readerSha256"] == "23cadc236ad260d237c3ae3e6f2f3a58fc669f8bde6d9529a680a5a921037871",
            "Wrong reader, edition, recovery state or wheel")
    requests = report["requests"]
    require([r["status"] for r in requests] == ["failed"] + ["applied"] * 5
            and len({r["requestId"] for r in requests}) == 6, "Missing accessible terminal command")
    require(sha256_file(folder / "Accessible copy.studio3d") == report["projectSha256"]
            and sha256_file(folder / "Accessible still.png") == report["pngSha256"]
            and load(folder / "Accessible still.json")["jobId"] == requests[3]["steps"][0]["jobId"],
            "Export or saved scene differs from spoken command")
    spoken = [json.loads(line) for line in (folder / "studio-speech.jsonl").read_text("utf-8-sig").splitlines() if line]
    utterances = [ob["id"] for ob in report["observations"]]
    require(utterances == ["launch-recovery", "restore", "palette", "command-error", "edit", "save", "export",
                           "close", "reopen"] and spoken and report["keys"], "Missing focus or speech path")
    for ob in report["observations"]:
        actual = ob["actual"]
        require(re.search(ob["expected"], actual["utterance"], re.I)
                and any(actual["utterance"] in str(line) for line in spoken)
                and sha256_file(folder / (ob["id"] + ".png")) == ob["image"]["sha256"],
                "Missing reader utterance or focus image")
    native = load(folder / "native.json")
    require(native == report["native"], "Native observations changed")
    check_reader_focus(native, report["observations"])
    check_icons(folder, native, candidate["shellSha256"])
