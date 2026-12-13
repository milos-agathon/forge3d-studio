"""Append exact-candidate reruns to an F01 register, preserving historical evidence."""
from __future__ import annotations

import argparse
from collections import Counter
from pathlib import Path
from urllib.parse import urlsplit
from xml.etree import ElementTree

from phase_f_common import IDENTITY_FIELDS, load, sha256_file, write


def require(condition, detail):
    if not condition:
        raise ValueError(detail)


def verify_suite(folder, filename, candidate, head, inventory):
    data = load(folder / filename)
    require(data["gitHead"] == head and data["shellExeSha256"] == candidate["shellSha256"],
            f"{filename}: build identity changed")
    require(Counter(step["requirement"] for step in data["steps"]) == inventory,
            f"{filename}: unexpected test inventory")
    require(len({step["label"] for step in data["steps"]}) == len(data["steps"]),
            f"{filename}: duplicate test labels")
    for step in data["steps"]:
        require(step["passed"] is True, f"Failed step: {step['label']}")
    files = set()
    for artifact in data["artifacts"]:
        path = (folder / artifact["path"]).resolve()
        require(folder.resolve() in path.parents and path not in files, f"Invalid artifact: {path}")
        require(path.stat().st_size == artifact["bytes"] and sha256_file(path) == artifact["sha256"],
                f"Changed artifact: {path}")
        files.add(path)
    require(files, "Missing suite artifacts")
    return data


def verify_b(folder, candidate, head):
    inventory = {"B01": 7, "UI": 1, "B02": 2, "B02/B03/B05": 1, "B03": 4, "B04": 7, "B05": 2}
    suite = verify_suite(folder, "execution-ledger.json", candidate, head, inventory)
    matrix = load(folder / "B01/matrix-summary.json")
    require(matrix["runId"] == suite["runId"] and matrix["shellExeSha256"] == candidate["shellSha256"]
            and matrix["uiCaptures"]["ok"] is True, "Missing B01 desktop assertions")
    engines = {"proposed-wheel", "pinned-control-98040910", "public-1.49.0", "public-1.53.1"}
    require(set(matrix["lanes"]) == engines | {"absent-engine", "global-shadow", "missing-oidn"}
            and set(matrix["lanes"]) == {s["fixture"] for s in suite["steps"] if s["requirement"] == "B01"},
            "Incomplete B01 engine matrix")
    engine = load(folder / "B01/capabilities-proposed-wheel.json")["report"]["engine"]
    require(engine["identity"]["wheelSha256"] == candidate["engineWheelSha256"]
            and matrix["lanes"]["proposed-wheel"]["readiness"] == "verified"
            and len(matrix["lanes"]["proposed-wheel"]["verifiedCapabilities"]) == 12, "Unverified B01 wheel")
    cycles = load(folder / "B04/gpu-20-cycle-inventories.json")
    require(set(cycles) == engines, "Missing B04 engine")
    for name, result in cycles.items():
        require(result["exitCode"] == 0 and result["cycles"] == 20
                and [item["cycle"] for item in result["cycleOutcomes"]] == list(range(20))
                and result["zeroAbandonedAfterNormalTeardown"] is True, f"Incomplete B04 teardown: {name}")


REPLAYS = {
    "vp35": "missing-empty missing-terrain adapter-empty adapter-terrain device-empty device-terrain "
            "saved-A saved-B explicit-C local-assets healthy-C legacy-A",
    "vp36": "blocked-C adapter-unavailable-C adapter-rejected-C device-rejected-C explicit-C healthy-C "
            "loss-idle loss-mid-drag recreate-idle recreate-mid-drag saved-A saved-B missing-empty "
            "adapter-unavailable-empty adapter-rejected-empty device-rejected-empty native-output",
}


def verify_replay(name, data, payload):
    require(data["passed"] is True and data["base"] == payload["head"]
            and set(data["cases"]) == set(REPLAYS[name].split()), f"Incomplete {name} replay")
    for key, case in data["cases"].items():
        shell = case["candidateShell"]
        entry = shell["entry"]
        url = urlsplit(entry["url"])
        require(shell["sha256"] == payload["shellSha256"] and url.hostname == "tauri.localhost"
                and payload["embeddedFrontendHashes"][url.path.lstrip("/")] == entry["sha256"]
                and case["candidateTrace"] and (name == "vp35" or case["passed"] is True),
                f"Unverified packaged replay: {name}/{key}")


def verify_d(folder, candidate, head):
    suite = verify_suite(folder, "execution-ledger.json", candidate, head,
                         {"D01": 20, "D02": 3, "D02/D03": 2, "D03": 2, "D04": 4})
    matrix = load(folder / "D01/adapter-matrix.json")
    lanes = matrix["lanes"]
    expected = {"c07-candidate-oidn", "c07-candidate-no-wheel", "c07-candidate-mismatched-wheel",
                "c07-candidate-clean-no-oidn", "pinned-control-98040910", "public-1.53.1-limited",
                "falsely-compatible", "mismatched-native", "shadowed-package", "absent-explicit-interpreter",
                "system-fallback-missing"}
    require(suite["allPassed"] is True and matrix["runId"] == suite["runId"] and set(lanes) == expected
            and all(lane["passed"] is True for lane in lanes.values()), "Incomplete D01 matrix")
    probe = load(folder / "D01/probe-c07-candidate-oidn.json")["report"]["engine"]
    require(lanes["c07-candidate-oidn"]["c07NativeMatch"] is True
            and probe["identity"]["wheelSha256"] == candidate["engineWheelSha256"], "Wrong D01 wheel")
    for engine in ("c07-candidate", "pinned-control-98040910"):
        for prefix, total in (("D01/focused-8", 8), ("D02/phase-d-gpu", 9)):
            report = folder / f"{prefix}-{engine}.xml"
            cases = ElementTree.parse(report).findall(".//testcase")
            require(len(cases) == total and all(case.find(tag) is None for case in cases
                                                for tag in ("skipped", "failure", "error")), f"Incomplete {report}")
    life = load(folder / "D04/live-service-lifecycle.json")
    require(load(folder / "D01/live-upgrade-rollback.json")["passed"] is True
            and life["ok"] is True and life["reusedSingleChildForPreviewStillSequence"] is True
            and life["scratchFinal"] == [], "D01 rollback or D04 recovery failed")


def revalidate(register, root, phase_b, phase_d):
    candidate = register["candidate"]
    keys = [name for name, value in register["evidenceCandidates"].items()
            if value.get("attestedBy") and all(value.get(field) == candidate[field]
                                               for field in (*IDENTITY_FIELDS, "installers"))]
    require(len(keys) == 1, "Expected one matching attested extraction")
    payload = load(root / "payload-verification.json")
    require(payload["sourceFingerprint"] == candidate["sourceFingerprint"]
            and payload["shellSha256"] == candidate["shellSha256"]
            and payload["shellsMatchByteForByte"] is True and len(payload["variants"]) == 2
            and {v["variant"]: v["setupSha256"] for v in payload["variants"]} == candidate["installers"],
            "Payload is from a different candidate")
    graph = payload["viewportChunks"]
    require(graph["sharedStaticChildren"] == 0 and graph["compatibility"] and graph["shared"],
            "Unverified renderer graph")
    for name in REPLAYS:
        verify_replay(name, load(root / name / "results.json"), payload)
    verify_b(phase_b, candidate, payload["head"])
    verify_d(phase_d, candidate, payload["head"])

    def attach(row, alias, folder, path, claim):
        refs = register["rows"][row]["evidence"]
        record = dict(root=alias, path=path, candidate=keys[0], sha256=sha256_file(folder / path), claim=claim)
        if record not in refs:
            refs.append(record)

    for name in REPLAYS:
        attach("4.3", "candidate", root, f"{name}/results.json", f"All packaged {name} cases passed.")
    attach("4.3", "candidate", root, "payload-verification.json", "Extracted viewport shared chunk is a leaf.")
    for phase, folder, rows in (("B", phase_b, 5), ("D", phase_d, 4)):
        for number in range(1, rows + 1):
            row = f"{phase}{number:02d}"
            attach(row, f"rerun-{phase.lower()}", folder, "execution-ledger.json",
                   f"{row} rerun passed on the extracted shell. All listed artifact hashes verified.")
    return register


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for option in ("register", "candidate", "phase-b", "phase-d", "out"):
        parser.add_argument("--" + option, type=Path, required=True)
    args = parser.parse_args()
    require(args.out.resolve() != args.register.resolve(), "Preserve the original register")
    write(args.out, revalidate(load(args.register), args.candidate, args.phase_b, args.phase_d))
