"""Verify raw release contracts, cache measurements, package inputs and starter hosting."""
from __future__ import annotations

import json
from pathlib import Path
import re
import subprocess
import sys
import zipfile

from f01_revalidate import require
from phase_f_common import REPO, load, sha256_file, source_fingerprint, write

HERE = Path(__file__).parent
CONTRACTS = {"command_contract": 10, "control_contract": 1, "packaging": 1, "frame_contract": 10}
STARTERS = {"bryce", "swiss", "swiss-landcover", "fuji-labels", "luxembourg-rail"}


def check_tap(path, tests):
    text = path.read_text(encoding="utf-8-sig")
    passed = re.findall(r"^ok (\d+) - (.+)$", text, flags=re.M)
    require(passed == [(str(i), name) for i, name in enumerate(tests, 1)]
            and not re.search(r"^(?:not ok |Bail out!)| # (?:SKIP|TODO)", text, flags=re.I | re.M)
            and re.findall(r"^1\.\.(\d+)$", text, re.M) == [str(len(tests))], f"Incomplete tests in {path.name}")
    for key in ("tests", "pass", "fail", "skipped", "todo", "cancelled"):
        count = len(tests) if key in {"tests", "pass"} else 0
        require(re.findall(rf"^# {key} (\d+)$", text, re.M) == [str(count)], f"Invalid {key} in {path.name}")
    return tests


def contracts(folder, candidate, wheel):
    require(sha256_file(wheel) == candidate["engineWheelSha256"], "Changed engine wheel")
    results = {}
    for name, count in CONTRACTS.items():
        suite = HERE / (name + ".test.mjs")
        log = folder / (name + ".tap")
        cases = re.findall(r'^test\("([^"]+)"', suite.read_text(encoding="utf-8"), flags=re.M)
        require(len(set(cases)) == len(cases) == count, f"Unexpected test inventory in {name}")
        results[name] = dict(tests=check_tap(log, cases), log=sha256_file(log), suite=sha256_file(suite))
    controls = (folder / "control_contract.tap").read_text(encoding="utf-8-sig")
    audit = re.search(r"^# (\d+) control sites, 0 missing a stable identifier$", controls, re.M)
    require(audit and int(audit[1]) >= 267, "Control audit is incomplete")
    raster = (folder / "frame_contract.tap").read_text(encoding="utf-8-sig")
    (cycles,) = [json.loads(row[2:]) for row in raster.splitlines() if row.startswith('# {"cycles":')]
    require(cycles["cycles"] == 100 and cycles["allocations"] == 2 and cycles["disposedBytes"] == 0
            and min(cycles[k] for k in ("peakBytes", "renderMs", "referenceMs")) > 0, "Inconsistent raster reuse")

    root = folder / "overlay"
    cache = load(root / "cache-measurements.json")
    require(cache["passed"] and cache["wheelSha256"] == candidate["engineWheelSha256"]
            and cache["serviceSha256"] == sha256_file(REPO / "src-tauri/src/studio_render.py"),
            "Overlay service or wheel changed")
    with zipfile.ZipFile(wheel) as z:
        import hashlib
        native = {n: hashlib.sha256(z.read(n)).hexdigest() for n in z.namelist() if n.endswith(".pyd")}
        require(native and native == cache["native"], "Unexpected native module")
    paths = {f"overlay-{i}.tif": root / f"overlay-{i}.tif" for i in range(5)}
    paths.update({"large.tif": root / "large.tif", "west.tif": REPO / "docs/vp18-fixtures/west.tif"})
    require(cache["inputs"] == {name: sha256_file(path) for name, path in paths.items()}, "Overlay input drift")
    require(len(cache["policies"]) == 2, "Two policies required")
    for policy, low, count, limit in zip(cache["policies"], (False, True), (4, 1), (256, 32)):
        samples = policy["samples"]
        kinds = ["cold", "warm"] + ["fill"] * (count - 1) + [
            "count-eviction", "evicted-reread", "over-eco-limit", "over-eco-limit-again", "resume", "warm-after-eviction"]
        require(policy["lowRam"] is low and policy["maxEntries"] == count and policy["maxBytes"] == limit * 1024**2
                and [s["kind"] for s in samples] == kinds, "Bad cache sample matrix")
        digests = {}
        for record in samples:
            require(record["name"] in paths and len(record["after"]) <= count and record["latencyMs"] > 0
                    and 0 <= record["retainedBytes"] <= policy["maxBytes"]
                    and record["digest"] == digests.setdefault(record["name"], record["digest"]),
                    "Cache result or budget mismatch")
            if low and record["name"] == "large.tif":
                require(record["bytes"] > policy["maxBytes"] and not record["retainedBytes"],
                        "Over-budget data retained")
    return dict(suites=results, controls=int(audit[1]), raster=cycles, overlay=cache, passed=True)


def run_contracts(folder, candidate, wheel):
    """Run from the product checkout, pinning product and test sources across execution."""
    folder = folder.resolve()
    folder.mkdir(parents=True, exist_ok=False)
    test_sources = [HERE / (name + ".test.mjs") for name in CONTRACTS] + [HERE / "f01_overlay_cache.py"]
    sources = {p.name: sha256_file(p) for p in test_sources}
    require(source_fingerprint() == candidate["sourceFingerprint"]
            and sha256_file(Path(sys.executable)) == candidate["runtime"],
            "Wrong runtime or source")
    for name in CONTRACTS:
        with (folder / (name + ".tap")).open("wb") as stream:
            subprocess.run(["node", "--experimental-strip-types", "--test", "--test-reporter=tap",
                            HERE / (name + ".test.mjs")], cwd=REPO, check=True, stdout=stream, stderr=subprocess.STDOUT)
    with (folder / "overlay.log").open("wb") as stream:
        subprocess.run([sys.executable, HERE / "f01_overlay_cache.py", folder / "overlay"], cwd=REPO, check=True,
                       stdout=stream, stderr=subprocess.STDOUT)
    result = contracts(folder, candidate, wheel)
    require(source_fingerprint() == candidate["sourceFingerprint"]
            and sources == {p.name: sha256_file(p) for p in test_sources}, "Source changed during contract run")
    write(folder / "verification.json", dict(candidate=candidate, testSources=sources, **result))


def verify_hosting(rows, pins):
    require(len(rows) == len(pins) == 8 and {r["relative"] for r in rows} == set(pins),
            "Wrong starter hosting inventory")
    for row in rows:
        observed = row["observed"]
        require(row["passed"] is True and observed["status"] == 200 and 0 < observed["bytes"] == row["bytes"]
                and observed["sha256"] == row["sha256"] == pins[row["relative"]],
                f"Hosted file does not match the payload: {row['relative']}")


def distribution(build, candidate):
    payload = load(build / "payload-verification.json")
    root = build / "presigning"
    manifest_file = root / "manifest/release-manifest.json"
    manifest = load(manifest_file)
    signatures = load(root / "signatures/signature-verification.json")
    hosting = load(root / "hosting/hosting-verification.json")
    require(manifest["candidate"] == candidate
            and signatures["manifestSha256"] == hosting["manifestSha256"] == sha256_file(manifest_file)
            and all(manifest["checks"][k]["passed"] for k in ("reextracted", "installersTested", "wheelTested",
                                                               "checksumsRegenerated", "redistributionRights")),
            "Missing artifact integrity or redistribution checks")
    (runtime,) = [s for s in signatures["files"] if s["thirdParty"]]
    require(runtime["passed"] and runtime["timestamped"] and runtime["sha256"] == payload["cachedWebView2Sha256"],
            "Unsigned or unexpected WebView2 runtime")
    (offline,) = [r for r in payload["variants"] if r["variant"] == "Offline"]
    pins = {k: v["sha256"] for k, v in offline["files"].items() if k.startswith("assets/")}
    require(hosting["passed"] and sum(f["bytes"] for f in hosting["files"]) == 316003299, "Hosting incomplete")
    verify_hosting(hosting["files"], pins)
    return dict(hosted=pins, runtime=runtime, signatures=signatures["products"], manifest=sha256_file(manifest_file))


def packaging(build, candidate, desktop):
    """Recheck the raw E02 launch, transfer, engine and branding records."""
    from f01_continuation import WHEELS

    distribution_result = distribution(build, candidate)
    payload = load(build / "payload-verification.json")
    sources = load(build / "packages/source-before.json")
    summary = load(desktop / "e02-desktop-summary.json")
    more = build / "e02-more"
    expected = {"c07-candidate": (0, candidate["engineWheelSha256"]),
                "pinned-control-98040910": (0, WHEELS["control_1_49_0"]),
                "public-1.53.1": (2, WHEELS["public_1_53_1"]), "absent-engine": (1, None)}
    require(payload["shellSha256"] == candidate["shellSha256"] and summary["passed"]
            and payload["sourceFingerprint"] == sources["sourceFingerprint"] == candidate["sourceFingerprint"]
            and payload["verifiedSourceFiles"] == len(sources["sources"]), "Inconsistent E02 sources")
    checks = {}
    for edition, key in (("Offline", "starters"), ("Standard", "cachedRestartStarters")):
        tag = edition.lower()
        app = build / "extracted" / edition / "forge3d-studio-shell.exe"
        report = summary[tag]
        require(sha256_file(app) == candidate["shellSha256"] and report["passed"] and report["emptyOpened"]
                and report["frontend"]["markupMatches"]
                and report["frontend"]["observed"] == payload["embeddedFrontendHashes"],
                f"Wrong {edition} shell or frontend")
        require(set(report[key]) == STARTERS and all(
            r["opened"] and r["saved"] and r["reopened"]
            and r["sha256"] == sha256_file(desktop / "saves" / tag / (name + ".studio3d"))
            for name, r in report[key].items()), f"{edition} save or restart mismatch")
        lanes = load(more / ("engine-checks-" + tag + ".json"))
        require(set(lanes) == set(expected) and lanes["absent-engine"]["hasGuidance"], "Wrong engine matrix")
        checks[tag] = {}
        for lane, (code, digest) in expected.items():
            row = lanes[lane]
            name = "absent" if lane == "absent-engine" else lane
            log = more / f"engine-{tag}-{name}.log"
            require(row["passed"] and row["exitCode"] == code and row.get("wheelSha256") == digest
                    and Path(row["log"]).name == log.name and log.stat().st_size, f"Bad {edition} engine {lane}")
            checks[tag][lane] = sha256_file(log)

    standard = summary["standard"]
    runs = standard["liveDownloads"]
    require(standard["unknownStarterRejected"] and standard["liveDownloadSucceeded"]
            and standard["swissDemReuseRemainingBytes"] == 234276875
            and {r["id"] for r in runs} == STARTERS and len(runs) == 5
            and all(r["sessionPreserved"] for r in runs) and sum(r["bytes"] for r in runs) == 316003299
            and {name: row["sha256"] for name, row in standard["downloadedFiles"].items()} == distribution_result["hosted"],
            "Incomplete real Standard transfer")
    damaged = standard["corruptTransfer"]
    require(damaged["stagedBytes"] > 0 and damaged["retryBytes"] == 29156558
            and damaged["paused"] and damaged["released"] and len(set(damaged["changedByte"])) == 2
            and damaged["publishedFiles"] == damaged["partialFiles"] == 0
            and "SHA-256" in damaged["error"] and standard["corruptCacheRejected"] == {
                "presetId": "bryce", "available": False, "retryBytes": 3321356}, "Missing tamper or retry proof")
    failures = load(more / "negative-faults.json")
    require(set(failures) == {"alteredCachedWebView2", "staleFrontend", "lfsPointer"}
            and all(v["exitCode"] != 0 and v["stoppedVerification" if k == "staleFrontend" else "stoppedPackaging"]
                    for k, v in failures.items()), "Negative controls did not stop the build or verification")
    icons = load(build / "icons/icons.json")
    binaries = sorted((build / "packages").glob("*.exe"))
    require(icons["passed"] and len(binaries) == len(icons["executables"]) == 3
            and {e["name"]: e["sha256"] for e in icons["executables"]} == {p.name: sha256_file(p) for p in binaries}
            and icons["icoSha256"] == sources["sources"]["src-tauri/icons/icon.ico"]
            and [i["width"] for i in icons["entries"]] == [16, 32, 48, 64, 128, 256]
            and all(i["width"] == i["height"] and i["alpha"] == [0, 255] for i in icons["entries"])
            and all(v["sha256"] == sources["sources"]["src-tauri/icons/" + k] for k, v in icons["icons"].items())
            and all(icons[k] == sha256_file(build / "packages/frontend" / k)
                    for k in ("anvil-peak.svg", "anvil-peak-small.svg")), "Unexpected release branding")
    groups = load(more / "pe-icons.json")
    expected_paths = binaries + [build / "extracted" / edition / name
                                 for edition in ("Standard", "Offline")
                                 for name in ("uninstall.exe", "forge3d-studio-shell.exe")]
    require({Path(p).resolve() for p in groups} == {p.resolve() for p in expected_paths}
            and all(row["matchesAnvilPeak"] for row in groups.values()), "Missing PE resources")
    return dict(passed=True, distribution=distribution_result, engineLogs=checks,
                transfers=runs, iconResources=len(groups), savedAndReopened=10)


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("register", "out", "wheel"):
        parser.add_argument("--" + key, type=Path, required=True)
    args = parser.parse_args()
    run_contracts(args.out, load(args.register)["candidate"], args.wheel)
