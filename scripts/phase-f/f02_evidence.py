"""Retain Rev 3 W.4 and 6.8 observations for independently decided Studio and engine releases."""
from __future__ import annotations

import argparse
from pathlib import Path

from f02_release import CLOSURE, PRODUCTS, evaluate_gates, files_of, gate_results
from phase_f_common import load, sha256_file, sha256_json, write


INPUTS = {
    "manifest": "manifest/release-manifest.json",
    "signatures": "signatures/signature-verification.json",
    "rollback": "rollback/rollback-verification.json",
    "finalChecks": "final/final-deliverable-checks.json",
    "hosting": "hosting/hosting-verification.json",
}
EXPECTATIONS = {
    "W.4": "Verify both Windows editions, lifecycle, pinned engine, starter rights, hosting, checksums and signing policy.",
    "6.8": "Exercise a whole-app downgrade, reopen and save, recover after a crash, preserve the fixture hashes "
           "and record the two decisions against the exact tested files.",
}


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def decision_status(product, decision, inputs, manifest, signatures, expected):
    require(decision.get("decisionSha256") == sha256_json(
        {k: v for k, v in decision.items() if k != "decisionSha256"}), "Decision digest mismatch")
    require(decision["product"] == product and decision["inputs"] == inputs
            and decision["candidate"] == manifest["candidate"], "Decision inputs differ")
    require(decision["owner"].strip() and decision["recordedUtc"] and decision["rollbackTrigger"].strip()
            and decision["limitations"] and all(line.strip() for line in decision["limitations"]),
            "Incomplete decision")
    policy = manifest["studioDistribution"] if product == "studio" else "signed"
    observed = signatures["products"][product]
    require(decision["version"] == manifest["versions"][product] and decision["distribution"] == policy
            and decision["unsignedFiles"] == observed["unsigned"] and decision["signer"] == observed["signers"],
            "Version, distribution or signer mismatch")
    hashes = {name: entry["sha256"] for name, entry in files_of(manifest, product).items()}
    require(hashes and decision["testedHashes"] == hashes, "Different tested artifacts")
    unmet = sorted(key for key, status in expected.items() if not status["passed"])
    require(decision["gates"] == expected and decision["unmetGates"] == unmet, "Inconsistent gates")
    require(decision["decision"] == "hold" or (decision["decision"] == "go" and not unmet),
            "No go with unmet gates")
    result = {}
    for row, keys in CLOSURE.items():
        checks = {k: expected[k]["passed"] for k in keys if k in expected}
        result[row] = {"checks": checks, "closed": decision["decision"] == "go" and not unmet and all(checks.values())}
    require(result == decision["closure"], "Inconsistent closure")
    return result


def reports(root: Path, f01: Path, *, archived: bool = False) -> dict:
    """The offline reader only checks sealed observations. Live generation always rehashes the binaries."""
    paths = {key: root / name for key, name in INPUTS.items()}
    paths["f01Handoff"] = f01 / "f01-handoff.json"
    hashes = {key: sha256_file(path) for key, path in paths.items()}
    docs = {key: load(path) for key, path in paths.items()}
    handoff, manifest = docs["f01Handoff"], docs["manifest"]
    ledger = load(f01 / "f01-ledger.json")
    require(handoff["ledgerSha256"] == sha256_file(f01 / "f01-ledger.json")
            and handoff["matrixSha256"] == ledger["matrixSha256"] == sha256_json(ledger["matrix"])
            and handoff["candidate"] == ledger["candidate"]["declared"] == manifest["candidate"]
            and handoff["candidateVerified"] == ledger["candidate"]["passed"]
            and all(handoff[k] == value for k, value in ledger["verdicts"].items()), "F01 handoff mismatch")
    require(manifest["f01HandoffSha256"] == hashes["f01Handoff"], "Manifest handoff mismatch")
    manifest["_sha256"] = hashes["manifest"]
    for key in ("signatures", "rollback", "finalChecks", "hosting"):
        require(docs[key]["manifestSha256"] == hashes["manifest"], f"Different manifest in {key}")
    raw = {name: hashes[k] for k, name in INPUTS.items()}
    raw["f01/f01-handoff.json"] = hashes["f01Handoff"]
    raw["f01/f01-ledger.json"] = handoff["ledgerSha256"]
    products = {row: {} for row in CLOSURE}
    for product in PRODUCTS:
        rel = f"decisions/decision-{product}.json"
        raw[rel] = sha256_file(root / rel)
        decision = load(root / rel)
        args = (product, handoff, manifest, docs["signatures"], docs["rollback"], decision["owner"],
                docs["finalChecks"], docs["hosting"])
        if archived:
            unchanged = decision["gates"]["artifact-identity"]["unchanged"]
            require(unchanged["passed"] == (not unchanged["changed"]), "Inconsistent byte comparison")
            expected = gate_results(*args, unchanged)
        else:
            expected = evaluate_gates(*args)
        states = decision_status(product, decision, hashes, manifest, docs["signatures"], expected)
        for row, status in states.items():
            detail = {k: decision[k] for k in ("owner", "decision", "recordedUtc", "version", "distribution",
                      "testedHashes", "signer", "unsignedFiles", "limitations", "rollbackTrigger", "unmetGates")}
            products[row][product] = {**detail, **status}
    final, rollback = docs["finalChecks"], docs["rollback"]
    fixtures = {
        "W.4": {"installation": [r for r in final["receipts"] if r["kind"] == "install"],
                "hostingFiles": len(docs["hosting"]["files"])},
        "6.8": {"rollbackScope": "Whole application only. No independent UI rollback is claimed.",
                "previous": manifest["previous"], "guest": rollback["guest"], "schema": rollback["schema"],
                "renders": [r for r in final["receipts"] if r["kind"] == "render"]},
    }
    return {
        row: {"row": row, "build": manifest["candidate"], "reviewer": "Codex (automated verification)",
              "fixture": fixtures[row], "expected": EXPECTATIONS[row],
              "preSigning": {key: ledger["rows"][row][key] for key in ("effective", "evidence", "deferred")},
              "observed": products[row], "rawSha256": raw}
        for row in CLOSURE
    }


def verify_archive(root: Path, f01: Path) -> None:
    for row, expected in reports(root, f01, archived=True).items():
        require(load(root / "rev3" / row / "evidence.json") == expected, f"Archived evidence differs for {row}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, type=Path, help="F02 result directory")
    parser.add_argument("--f01", type=Path, help="Defaults to the f01 folder under the result directory")
    args = parser.parse_args()
    base = args.f01 or args.root / "f01"
    result = reports(args.root, base)
    target = args.root / "rev3"
    target.mkdir()
    for name, evidence in result.items():
        write(target / name / "evidence.json", evidence)
        print(name, {k: d["decision"] for k, d in evidence["observed"].items()})
    verify_archive(args.root, base)
