"""Recheck the Phase A repeat and supplemental Rev 3 tests before adding evidence to F01."""

import argparse
import re
from pathlib import Path, PureWindowsPath
from xml.etree import ElementTree

from f01_revalidate import require
from phase_f_common import IDENTITY_FIELDS, REPO, load, sha256_file, source_fingerprint, write

BASE = "8f7531b5ac9d1e05d35ff103f716606e36c69471"
CONTROL = "9804091086364a1824ea8bb0e7f9f2a172fddf45"
CONTINUATION_GAPS = {
    "0.1": dict(kind="missing-evidence", detail=(
        "Original pre-Rev 3 inputs and matched performance traces are missing. No improvement claim.")),
    "E04": dict(kind="open-work", detail=(
        "Both clean installs and the Standard rollback passed. The WebView2 bootstrap, lifecycle, download failure "
        "and concurrent user matrix is incomplete.")),
    "W.3": dict(kind="open-work", detail=(
        "Offline reopened the local starters. Standard still needs the full transfer, corruption, interruption, "
        "disk-full, retry and edition-switch matrix.")),
    "W.4": dict(kind="open-work", detail=(
        "The clean installations and Standard rollback passed. The remaining pre-signing requirements include "
        "missing-engine remediation, repair, edition switches, uninstall, reinstall and hosting.")),
    "E05": dict(kind="open-work", detail=(
        "Current full performance, installed accessibility and hardware coverage is missing.")),
}
WHEELS = {
    "control_1_49_0": "546a9f2f03054024e0a2eaa990a13333d051dd9682358be9b085ba36ab6eefc5",
    "public_1_49_0": "ed004b31f601683edb39240e7f91976fb66aa1676a9ca5bc30a148575a42edfc",
    "public_1_53_1": "b250fb266f7e4015df1dd5c8402761bdc55bbbdbd0d6cf5e93744f3487c99f71",
}


def check_baseline(history, run):
    tasks = [load(run / f"a0{i}.json") for i in range(1, 4)]
    for i, data in enumerate(tasks, 1):
        require(data["ok"] is True and data["task"] == f"A0{i}", f"A0{i} failed")
    freeze, imports, pairs = tasks
    inputs = load(history / "A01/inputs.json")
    trees = load(history / "A01/tree-digests.json")
    shells = load(history / "A01/shell-manifest-check.json")
    require(
        inputs["studio"]["head"] == freeze["studioHead"] == BASE
        and inputs["engine"]["controlCommit"] == freeze["engineControlCommit"] == CONTROL
        and freeze["engineControlUnresolvedLfs"] == freeze["engineUpstreamUnresolvedLfs"] == 0
        and trees["zeroUnexpectedChanges"]
        and freeze["dualSnapshotZeroChanges"]
        and freeze["existingWorktreesPreserved"],
        "Unverified historical source",
    )
    checks = load(history / "A01/mismatch.json")
    require(
        [item["ok"] for item in checks] == [True, False, True, False, True]
        and checks[1]["step"] == "tamper_one_source_byte"
        and checks[3]["step"] == "tamper_lfs_pointer"
        and freeze["tamperChecksPassed"],
        "Missing tamper detection",
    )
    for edition in ("candidateF", "candidateG"):
        shell = shells[edition]
        require(
            shell["ok"]
            and shell["onlyDifferenceIsNsisMarker"]
            and shell["editionsByteIdentical"]
            and shell["offlineExtractedSha256"] == shell["standardExtractedSha256"] == shell["manifestShellSha256"],
            "Historical shell mismatch",
        )
    g = shells["candidateG"]
    require(
        g["manifestSourceFingerprint"]
        == freeze["studioSourceFingerprint"]
        == inputs["studio"]["sourceFingerprint"]
        == trees["liveStudioSourceFingerprint"],
        "Snapshot and historical installer differ",
    )
    identity = load(history / "A02/identities.json")
    require(
        {k: v["sha256"] for k, v in identity["evidenceTableWheelVerification"].items()} == WHEELS
        and all(
            imports[k] is True
            for k in (
                "sharedInterpreterVerified",
                "controlLaneAccepted",
                "public1531LaneAccepted",
                "controlModulesMatchPin",
                "allWheelEvidenceHashesMatch",
                "corruptNativeRejectedByBothProbeAndShell",
                "allNegativesRejected",
            )
        ),
        "Lane mismatch",
    )
    diff = load(history / "A03/per-case-diffs.json")
    categories = diff["pairedPytest"]["public1531FailureCategories"]
    require(
        len(categories) == 7
        and all(v["matched"] is True for v in categories.values())
        and pairs["allSevenFailureCategoriesMatched"]
        and pairs["swissBryceFullSidecarAndCollisionVerified"]
        and pairs["swissBryceViaRealStudioShellBothLanes"],
        "Unexpected public regression",
    )
    for key, lane, failures in (("control", "control-98040910", 0), ("public1531", "public-1.53.1", 7)):
        cases = ElementTree.parse(history / f"A03/junit-{lane}.xml").findall(".//testcase")
        require(
            len(cases) == 7
            and {c.get("name") for c in cases} == set(categories)
            and all(c.find("skipped") is None and c.find("error") is None for c in cases)
            and sum(c.find("failure") is not None for c in cases) == failures,
            "Seven-case mismatch",
        )
        positive = diff["positiveControls"][key]
        require(
            positive["shellSha256"] == g["manifestShellSha256"]
            and positive["exitCode"] == 0
            and set(positive["scenes"]) == {"swiss", "bryce"},
            "Wrong positive controls",
        )
        for scene, result in positive["scenes"].items():
            require(
                result["dimensions"] == [320, 240]
                and result["collisionRefusedByStudioShell"]
                and result["allHashesUnchanged"]
                and all(result["sidecarVerificationChecks"].values()),
                "Missing sidecar or collision check",
            )
            for ext in ("png", "json"):
                # The original Windows capture paths travel with the evidence archive.
                file = history / f"A03/positive-controls/{lane}" / PureWindowsPath(result[ext + "Path"]).name
                require(
                    sha256_file(file) == result[ext + "Sha256Before"] == result[ext + "Sha256After"],
                    f"Changed {scene} {ext}",
                )
    return g


def check_supplement(run, phase_b, candidate):
    log = (run / "rev3/0.2/transactions.log").read_text(encoding="utf-8-sig")
    require(
        "6 passed; 0 failed; 0 ignored" in log
        and "stress: 10 000 objects" in log
        and re.search(r"clone_us=[1-9]\d* heap_bytes=[1-9]\d*", log)
        and all(
            f"verified raw editor session {history} nested={nested} index={i}" in log
            for history in ("clean", "dirty", "redo")
            for nested in ("true", "false")
            for i in range(3)
        ),
        "Incomplete transaction replay",
    )
    trace = load(run / "rev3/1.6/admission.json")
    require(
        trace["passed"]
        and trace["concurrent"] == 64
        and trace["admitted"] == 1
        and trace["protectedAtCapacity"] == 256
        and trace["remainingLiveVerified"] == 255
        and trace["newSessionAndRestart"]
        and [t["status"] for t in trace["transitions"]]
        == "running done running failed running cancelled cancelled".split(),
        "Incomplete queue replay",
    )
    for name in ("src/state/session.tsx", "src/components/CommandForge.tsx", "src/state/renderQueue.ts"):
        require(sha256_file(REPO / name) == trace["hashes"][name], "Changed admission code")
    native = "B05/structured-race-receipts.json"
    suite = load(phase_b / "execution-ledger.json")
    require(
        suite["shellExeSha256"] == candidate["shellSha256"]
        and any(
            x["path"].replace(chr(92), "/") == native and x["sha256"] == sha256_file(phase_b / native)
            for x in suite["artifacts"]
        ),
        "Native race evidence does not match the B05 suite",
    )
    status = load(run / "rev3/3.10/autosave.json")
    restart = status["native"]
    require(
        status["passed"]
        and status["shellSha256"] == candidate["shellSha256"]
        and status["effectSourceSha256"] == sha256_file(REPO / "src/state/session.tsx")
        and status["readerSha256"] == sha256_file(REPO / "src/state/sessionSnapshots.ts")
        and status["refocusAfterErrorAndStaleSuppression"]
        and restart["intervalSeconds"] == 30
        and restart["killedPid"] != restart["restartPid"]
        and restart["snapshot"]
        and restart["expectedExposure"] == restart["restoredExposure"],
        "Recovery mismatch",
    )
    for name, calls in (("clean", 0), ("dirty", 3), ("saved", 0)):
        period = status[name]
        require(
            31000 <= period["elapsedMs"] < 32000
            and period["statusWakeups"] == calls
            and min(period["nodeProcessCpuUs"].values()) >= 0,
            "Invalid autosave polling interval",
        )


def check_desktop(run, candidate):
    def desktop(name):
        data = load(run / f"inspector/{name}.json")
        require(
            data["shellSha256"] == candidate["shellSha256"]
            and data["wheelSha256"] == candidate["engineWheelSha256"],
            "Wrong desktop inputs",
        )
        return data

    empty = desktop("empty")
    group = desktop("groups")
    operations = desktop("operations")
    counts = group["groups"]
    require(
        counts["passed"]
        and counts["group"] == counts["initial"] + 1
        and counts["split"] == counts["afterRedo"] + 2
        and len(group["boundaries"]["invalid"]) >= 20
        and [v["receipt"]["status"] for v in group["actions"]] == ["applied"] * 4 + ["failed"] + ["applied"] * 3
        and group["actions"][4]["receipt"]["failedIndex"] == "1",
        "Group or navigation failure",
    )
    ops = operations["operations"]
    require(
        ops["passed"]
        and len(ops["protectedHash"]) == 64
        and ops["duplicate"] not in ops["objects"]
        and [x for x in ops["order"] if x != ops["duplicate"]] == ops["objects"]
        and len(operations["actions"]) == 29
        and sum(v["receipt"]["status"] == "failed" for v in operations["actions"]) == 12,
        "Object or layer replay failed",
    )
    inspector = desktop("inspector")
    panel = inspector["workspace"]
    tabs = inspector["tabs"]
    require(
        "no terrain" in empty["emptyFallback"]
        and "Terrain relief" in inspector["mapFallback"]
        and panel["passed"]
        and panel["object"]
        and panel["layer"]
        and [t["stored"] for t in tabs]
        == (
            "render scene light atmosphere map object animation "
            "render animation render animation object map scene scene map render render"
        ).split()
        and all(t["selected"] == t["roving"] == [t["panel"]] and t["controls"] == "props-panel" for t in tabs),
        "Missing tab or selection evidence",
    )
    solar = desktop("solar")
    actions = solar["actions"]
    require(
        solar["solar"]["passed"]
        and solar["solar"]["angles"]
        and sum(x["receipt"]["status"] == "failed" for x in actions) == 7
        and all(x["receipt"]["requestId"] and x["receipt"]["receiptVersion"] == "1" for x in actions)
        and {"solar 0 0 2024-02-29T12:00:00.000Z", "solar 0 0 2024-02-29T13:00:00+01:00", "map-look", "undo"}
        <= {x["text"] for x in actions if x["receipt"]["status"] == "applied"},
        "Solar or map action missing",
    )
    profiles = desktop("profiles")["profiles"]
    require(
        len(profiles) == 6
        and {(p["renderer"], p["tier"]) for p in profiles}
        == {
            (renderer, tier)
            for renderer in ("forge3d-web", "Compatibility editor")
            for tier in ("auto", "high", "eco")
        },
        "Missing performance profile",
    )
    for item in profiles:
        eco = item["tier"] == "eco"
        budget, actual = item["budget"], item["observed"]
        require(
            actual["requested"] == item["tier"]
            and actual["effective"] == ("eco" if eco else "high")
            and item["remote"] == budget["rungs"] == ([64, 96, 160] if eco else [96, 160, 256])
            and item["dimensions"]["pixelRatio"] == (1 if eco else 2)
            and (budget["motionPixels"], budget["idlePixels"], budget["timeout"], budget["drape"])
            == ((180000, 640000, 30000, 1024) if eco else (2500000, 2500000, 0, 2048))
            and ("64 × 64" if eco else "96 × 96") in actual["grid"]
            and "Loading" not in actual["backend"],
            "Wrong effective profile",
        )


def check_retirement(folder, expected_wheel, *, expected_tests=95):
    log = (folder / "rust-shell-gpu.log").read_text(encoding="utf-8-sig")
    require(
        re.search(rf"\b{expected_tests} passed; 0 failed; 0 ignored\b", log)
        and "d04_idle_expiry_30s_and_manual_hibernate_barriers ... ok" in log
        and "d04_service_reuse_single_child_busy_reply_and_tier_switch_without_interruption ... ok" in log,
        "Inactive retirement tests",
    )
    kinds = {"preview", "still", "keyed-frame"}
    for kind in sorted(kinds):
        for boundary in ("admission", "accepted", "publication"):
            file = folder / f"D04/boundaries-{kind}-{boundary}.json"
            cases = load(file)
            require(
                len(cases) == 7
                and {v["action"] for v in cases}
                == {"expiry", "manual", "cancel", "mode", "tier", "replacement", "crash"},
                "Missing race",
            )
            for case in cases:
                action = case["action"]
                queue = case["queued"]
                require(
                    case["kind"] == kind
                    and case["boundary"] == boundary
                    and len(queue) == 2
                    and {v["kind"] for v in queue} == kinds - {kind},
                    "Wrong reservation inventory",
                )
                if action in ("mode", "replacement"):
                    require(all(v.get("discarded") == "project changed" for v in queue), "Stale queue reused")
                else:
                    require(
                        all(
                            v["status"] == "ok" and v["engineIdentity"]["wheelSha256"] == expected_wheel
                            for v in queue
                        ),
                        "Queue interrupted or engine changed",
                    )
                if action in ("expiry", "manual"):
                    require(
                        case["failure"] is None
                        and case["receipt"]["status"] == "ok"
                        and (case["nextPid"] != case["pid"]) == (boundary == "admission")
                        and (case["nextGeneration"] > case["generation"]) == (boundary == "admission"),
                        "Retirement crossed native admission",
                    )
            yield file


def check_parity(run, candidate):
    results = load(run / "E03/e03-summary.json")
    matrix = load(run / "E03/parity-matrix/parity-matrix.json")
    require(
        results["packagedShellSha256"] == candidate["shellSha256"]
        and results["sourceFingerprint"] == candidate["sourceFingerprint"]
        and results["candidateWheelSha256"] == candidate["engineWheelSha256"]
        and results["parityMatrix"] == matrix
        and matrix["passed"]
        and matrix["scopePassed"]
        and not matrix["errors"]
        and matrix["thresholds"] == {"sameRendererRgbMae": 2, "silhouetteIou": 0.995, "landmarkErrorPx": 1},
        "Invalid parity inputs or thresholds",
    )
    expected = {
        (edition, lane, scene)
        for edition in ("Standard", "Offline")
        for lane in ("high-webgpu", "eco-webgpu", "high-compat", "eco-compat")
        for scene in ("A", "B", "C", "swiss", "bryce", "fuji", "asymmetry", "luxembourg")
    }
    rows = matrix["comparisons"]
    require(
        len(rows) == 64
        and {(v["edition"], v["name"], v["label"]) for v in rows} == expected
        and all(
            v["passed"] and v["nativeBytewise"] and v["lowPreviewBytewise"] and v["sceneIdentity"] for v in rows
        ),
        "Parity coverage gap",
    )
    return results


def extend(register, history, run, phase_b, *, compatibility=False, parity=False, banding=False,
           guest_slots=(12, 15, 20)):
    g = check_baseline(history, run)
    candidate = register["candidate"]
    require(source_fingerprint() == candidate["sourceFingerprint"], "Rebuild required for changed sources")
    check_supplement(run, phase_b, candidate)
    check_desktop(run, candidate)
    identities = register["evidenceCandidates"]
    (current,) = [
        name for name, value in identities.items() if all(value.get(k) == candidate[k] for k in IDENTITY_FIELDS)
    ]
    prior = "repeat-8f7531b5"
    roots = {"repeat": history, "continuation": run, "rerun-b": phase_b, "candidate": run.parent}

    def ref(alias, path):
        return dict(root=alias, path=path, sha256=sha256_file(roots[alias] / path))

    identities[prior] = dict(
        historical=True,
        sourceFingerprint=g["manifestSourceFingerprint"],
        shellSha256=g["manifestShellSha256"],
        attestedBy=[
            dict(
                **ref("repeat", "A01/shell-manifest-check.json"),
                fields={
                    "sourceFingerprint": "/candidateG/manifestSourceFingerprint",
                    "shellSha256": "/candidateG/manifestShellSha256",
                    "verified": "/candidateG/ok",
                },
                expect={"verified": True},
            )
        ],
    )

    def record(row, alias, path, claim, identity=current):
        entry = register["rows"][row]
        item = dict(**ref(alias, path), candidate=identity, claim=claim)
        if item not in entry.setdefault("evidence", []):
            entry["evidence"].append(item)

    def close(row, detail, disposition="satisfied"):
        entry = register["rows"][row]
        require(
            len(entry["blockers"]) == 1 and detail in entry["blockers"][0]["detail"], f"Unexpected blocker on {row}"
        )
        entry.pop("blockers")
        entry["disposition"] = disposition

    for row in ("A01", "A02", "A03"):
        close(row, "run-20261208-v3", "historical")
        register["rows"][row]["note"] = (
            "Independent repeat at the historical baseline. The original run is missing."
        )
        record(row, "continuation", row.lower() + ".json", "Historical repeat summary", prior)
        for file in sorted((history / row).rglob("*")):
            if file.is_file():
                record(row, "repeat", file.relative_to(history).as_posix(), "Retained historical replay", prior)
    baseline = register["rows"]["0.1"]["blockers"][0]
    require("run-20261208-v3" in baseline["detail"] and "pre-Rev 3" in baseline["detail"], "Baseline changed")
    baseline["detail"] = CONTINUATION_GAPS["0.1"]["detail"]
    record(
        "0.1", "repeat", "A01/tree-digests.json", "Dual reconstruction of the later continuation baseline", prior
    )
    close("0.2", "history coverage")
    record("0.2", "continuation", "rev3/0.2/transactions.log", "All 18 rollback scenarios plus inverse and stress")
    close("1.6", "Terminal and race")
    record(
        "1.6", "continuation", "rev3/1.6/admission.json", "Production queue hooks with controlled native replies"
    )
    for name in ("structured-race-receipts.json", "native-publication-tests.txt", "publication-receipts.json"):
        record("1.6", "rerun-b", "B05/" + name, "Native publication, cancellation and stale revision")
    close("3.10", "Equivalent-interval")
    record(
        "3.10", "continuation", "rev3/3.10/autosave.json", "React effect in Node and packaged automatic recovery"
    )
    close("1.13", "Packaged equivalence")
    close("1.3", "preset, sun, zscale")
    record(
        "1.3", "continuation", "inspector/groups.json", "Adjacent edits, target and boundary tests, atomic refusal"
    )
    close("1.12", "Full operation matrix")
    record(
        "1.12",
        "continuation",
        "inspector/operations.json",
        "Protected, locked, ambiguous and stable IDs with undo and redo",
    )
    record("1.13", "continuation", "inspector/solar.json", "UI and command solar and map equivalence with undo")
    close("2.2", "selection persistence")
    for name in ("inspector", "empty"):
        record("2.2", "continuation", f"inspector/{name}.json", "Packaged tabs, persistence and Map fallback")
    close("3.2", "budgets and tier controls")
    record("3.2", "continuation", "inspector/profiles.json", "Effective tier and preview limits on both backends")
    lane = run / "E01/lanes/c07-candidate"
    coverage = load(REPO / "scripts/phase-e/e01_recorded_inventory.json")
    shell_tests = set(coverage["suites"]["studioShell"]) | set(coverage["changes"]["studioShell"])
    for trace in check_retirement(lane, candidate["engineWheelSha256"], expected_tests=len(shell_tests)):
        record(
            "3.8", "continuation", trace.relative_to(run).as_posix(), "Retirement and queued work under contention"
        )
    record(
        "3.8", "continuation", "E01/lanes/c07-candidate/rust-shell-gpu.log", "Live GPU and idle retirement tests"
    )
    close("3.8", "native epoch")
    if compatibility:
        summary = load(run / "E01/reconciled.json")
        require(
            summary["passed"]
            and summary["candidate"] == candidate
            and summary["rawSha256"] == sha256_file(run / "E01/e01-summary.json")
            and summary["inventorySha256"] == sha256_file(REPO / "scripts/phase-e/e01_recorded_inventory.json"),
            "Stale E01 summary",
        )
        for name in ("reconciled.json", "e01-summary.json", "upstream-verified.json", "wheel-manifest.json"):
            record("E01", "continuation", "E01/" + name, "Studio reruns and verified unchanged upstream inputs")
        for file in sorted((run / "E01").rglob("*")):
            relative = file.relative_to(run).as_posix()
            if file.is_file() and (
                re.fullmatch(r"E01/(?:lanes/[^/]+|gates|negative-controls/[^/]+)/[^/]+\.(?:xml|log|json)", relative)
                or re.fullmatch(r"E01/lanes/[^/]+/D04/boundaries-[^/]+\.json", relative)
            ):
                record("E01", "continuation", relative, "Recorded gate or test execution")
        upstream = summary["upstream"]
        if upstream["reusedForIdenticalEngine"]:
            evidence_root = "phase-e"
            evidence_candidate = "phase-e-current"
            claim = "Retained upstream execution for the identical wheel"
        else:
            evidence_root = upstream["evidenceRoot"]
            evidence_candidate = upstream["evidenceCandidate"]
            require(
                upstream == load(run / "E01/upstream-verified.json")
                and evidence_candidate == current,
                "Fresh upstream evidence is stale or belongs to a different candidate",
            )
            claim = "Fresh final3 upstream execution and independently verified receipts"
        for name, digest in upstream["files"].items():
            if not any(item["root"] == evidence_root and item["path"] == name
                       and item["candidate"] == evidence_candidate and item["sha256"] == digest
                       for item in register["rows"]["E01"]["evidence"]):
                register["rows"]["E01"]["evidence"].append(
                    dict(root=evidence_root, path=name, sha256=digest, candidate=evidence_candidate, claim=claim)
                )
        qualification = load(run / "E01/inputs/qualification.json")
        require(
            qualification["candidate"] == candidate
            and len(qualification["lfs"]) == 7
            and qualification["ciWorkflow"] == sha256_file(REPO / ".github/workflows/studio-tauri.yml"),
            "Package or CI matrix changed",
        )
        for file in sorted((run / "E01/inputs").rglob("*")):
            if file.is_file():
                record("6.1", "continuation", file.relative_to(run).as_posix(), "Locked CI inputs and LFS digests")
        build_log = "build2.log" if (run.parent / "build2.log").is_file() else "build.log"
        for name in ("packages/source-before.json", "packages/provenance.json", build_log):
            record("6.1", "candidate", name, "Isolated package and asset audit")
        record(
            "6.1", "continuation", "E01/reconciled.json", "Full local execution, including opt-in GPU and stress"
        )
        record("6.1", "continuation", "E01/e01-summary.json", "Commands, raw exits, warnings and inventories")
        register["rows"]["6.1"]["note"] = "CI registration and local execution verified. No hosted CI run claimed."
    if parity or banding:
        results = check_parity(run, candidate)
    if parity:
        procedures = dict(results["vpProcedures"])
        targets = {name: "E03" for name in procedures}
        if not results["passed"]:
            replay = load(run / "E03-second/e03-summary.json")
            retry = replay["vpProcedures"]
            require(
                all(
                    replay[k] == results[k]
                    for k in ("packagedShellSha256", "sourceFingerprint", "candidateWheelSha256", "webPin")
                )
                and set(retry)
                == {k for k, v in procedures.items() if not v["passed"]}
                == {"vp31-cutover", "vp32-field-baseline", "vp33-perf"},
                "Unexpected E03 retry scope",
            )
            diagnostic = load(run / "vp31-interruption/diagnosis.json")
            require(
                diagnostic["passed"]
                and diagnostic["shellSha256"] == candidate["shellSha256"]
                and diagnostic["firstAttempt"] == sha256_file(run / "E03/vp31-cutover/results.json")
                and diagnostic["fixtureSha256"] == sha256_file(run / "E03/vp31-cutover/fixtures/shadowed.studio3d")
                and diagnostic["before"] == diagnostic["interrupted"] == diagnostic["resumed"]["before"]
                and diagnostic["before"]["translation"]["x"] != diagnostic["resumed"]["after"]["translation"]["x"],
                "No reproduction of interrupted drag",
            )
            for name in retry:
                log = (run / f"E03/{name}.log").read_text(encoding="utf-8-sig")
                if name == "vp31-cutover":
                    require("Timed out waiting" in log and "moveCube" in log, "Unknown drag timeout")
                else:
                    require(
                        "spawnSync git ENOENT" in log
                        and "fieldCheckout" in log
                        and "--field" in retry[name]["args"],
                        "Unknown Field failure",
                    )
                for path in (f"{name}.log", f"{name}/results.json"):
                    record("E03", "continuation", "E03/" + path, "Original failed attempt, excluded from passes")
                targets[name] = "E03-second"
            for name in ("vp31-interruption/diagnosis.json", "E03-second/e03-summary.json"):
                record("E03", "continuation", name, "Reproduced focus interruption and isolated reruns")
            procedures.update(retry)
            if not retry["vp31-cutover"]["passed"]:
                focused = load(run / "E03-focus/e03-summary.json")
                require(
                    all(
                        focused[k] == results[k]
                        for k in ("packagedShellSha256", "sourceFingerprint", "candidateWheelSha256", "webPin")
                    )
                    and set(focused["vpProcedures"]) == {"vp31-cutover"},
                    "Changed focused replay identity",
                )
                second = load(run / "E03-second/vp31-cutover/results.json")
                require(
                    "moveCube" in second["failure"] and "transform.translation.x" in second["failure"],
                    "Unrelated second failure",
                )
                for path in (
                    "E03-second/vp31-cutover/results.json",
                    "E03-second/vp31-cutover.log",
                    "E03-focus/e03-summary.json",
                ):
                    record("E03", "continuation", path, "Drag replay history, including both timeouts")
                procedures.update(focused["vpProcedures"])
                targets["vp31-cutover"] = "E03-focus"
        require(
            set(procedures)
            == {
                "vp18",
                "vp29",
                "vp30-offline-app",
                "vp31-cutover",
                "vp32-native",
                "vp32-field-baseline",
                "vp33-perf",
                "vp35",
                "vp36",
            }
            and all(v["passed"] and not v["timedOut"] and v["exitCode"] == 0 for v in procedures.values()),
            "Incomplete viewport replay",
        )
        for name in procedures:
            prefix = targets[name]
            require(load(run / f"{prefix}/{name}/results.json")["passed"], "Failed desktop procedure")
            record("E03", "continuation", f"{prefix}/{name}/results.json", "Desktop replay")
            record("E03", "continuation", f"{prefix}/{name}.log", "Desktop transcript")
        reconciled = dict(candidate=candidate, procedures=targets, comparisons=64, passed=True)
        write(run / "E03-verified.json", reconciled)
        record("E03", "continuation", "E03-verified.json", "Passing procedures by attempt")
        for name in ("e03-declaration.json", "E03/e03-summary.json", "E03/parity-matrix/preregistered.json"):
            record("E03", "continuation", name, "Exact package parity and procedure inventory")
    if banding:
        from f01_banding import compare

        folder = run / "low-sun"
        report = compare(folder)
        capture = load(folder / "capture.json")
        require(
            report["passed"]
            and report == load(folder / "banding.json")
            and capture["sourceFingerprint"] == candidate["sourceFingerprint"]
            and capture["wheelSha256"] == WHEELS["control_1_49_0"]
            and all(
                row["shellSha256"]
                == (candidate["shellSha256"] if row["tag"] == "candidate" else g["manifestShellSha256"])
                for row in capture["runs"]
            ),
            "Low-sun comparison failed",
        )
        close("6.6", "Low-sun banding")
        record("6.6", "continuation", "E03/parity-matrix/parity-matrix.json", "64 profile and edition comparisons")
        for file in sorted(folder.rglob("*")):
            if file.is_file() and (file.parent == folder or "fixture" in file.relative_to(folder).parts):
                record(
                    "6.6", "continuation", file.relative_to(run).as_posix(), "Paired low-sun viewport comparison"
                )
    # The two clean installs and the Standard downgrade prove only part of
    # the installed application matrix. Never promote from a smoke test alone.
    require(len(guest_slots) == len(set(guest_slots)) == 3 and all(isinstance(s, int) and s > 0 for s in guest_slots),
            "Expected three independent guest slots for the two installations and rollback")
    standard, offline, downgrade = guest_slots
    for slot, scenario in ((standard, "offline-standard"), (offline, "isolated-offline")):
        path = f"vm-{slot}/receipt/vm-receipt.json"
        receipt = load(run.parent / path)
        require(
            receipt["passed"]
            and receipt["scenario"] == scenario
            and receipt["sourceFingerprint"] == candidate["sourceFingerprint"]
            and receipt["shellSha256"] == candidate["shellSha256"]
            and all(receipt[name.lower() + "Sha256"] == digest for name, digest in candidate["installers"].items()),
            "Install receipt mismatch",
        )
        for key in ("E04", "W.3", "W.4"):
            record(key, "candidate", path, "Clean Windows installation and offline launch only")
    rollback_path = f"vm-{downgrade}/receipt/rollback-receipt.json"
    rollback = load(run.parent / rollback_path)
    require(
        rollback["passed"]
        and rollback["candidateInstallerSha256"] == candidate["installers"]["Standard"]
        and rollback["candidateWheelSha256"] == candidate["engineWheelSha256"]
        and rollback["candidateShellSha256"] == candidate["shellSha256"],
        "Rollback receipt mismatch",
    )
    for key in ("E04", "W.4"):
        record(key, "candidate", rollback_path, "Successful Standard downgrade on Windows")
    for key in ("E04", "W.3", "W.4", "E05"):
        entry = register["rows"][key]
        if entry["disposition"] == "satisfied":
            entry["disposition"] = "blocked"
        entry.setdefault("blockers", []).append(CONTINUATION_GAPS[key].copy())
    return register


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("register", "history", "run", "phase-b", "out"):
        parser.add_argument("--" + key, required=True, type=Path)
    for key in ("compatibility", "parity", "banding"):
        parser.add_argument("--" + key, action="store_true")
    parser.add_argument("--guest-slots", nargs=3, type=int, default=(12, 15, 20),
                        metavar=("STANDARD", "OFFLINE", "ROLLBACK"))
    args = parser.parse_args()
    require(args.out.resolve() != args.register.resolve(), "Use a separate output register")
    write(
        args.out,
        extend(
            load(args.register),
            args.history,
            args.run,
            args.phase_b,
            compatibility=args.compatibility,
            parity=args.parity,
            banding=args.banding,
            guest_slots=args.guest_slots,
        ),
    )
