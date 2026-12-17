"""P20. Validate the versioned register and the candidate's independent review.

The review lives outside source control. The F01 register pins its bytes. It in
turn pins this exact defect register, every original trace and all test results.
An incomplete review still produces a full status table, but cannot promote.
"""

from __future__ import annotations

import argparse
import json
import re
from datetime import date
from pathlib import Path
from typing import Any

from phase_f_common import IDENTITY_FIELDS, sha256_file, write

REGISTER = Path(__file__).with_name("defects.json")
STATES = ("open", "fixed", "deferred", "reopened", "untriaged")
INVALID = (OSError, KeyError, TypeError, ValueError, AttributeError, RuntimeError)


def require(condition: bool, message: str) -> None:
    if not condition:
        raise ValueError(message)


def unique(pairs):
    result = dict(pairs)
    require(len(result) == len(pairs), "Duplicate JSON key")
    return result


def read(path: Path) -> dict:
    data = json.loads(path.read_text(encoding="utf-8-sig"), object_pairs_hook=unique)
    require(isinstance(data, dict), f"Invalid object in {path.name}")
    return data


def present(value) -> bool:
    return isinstance(value, str) and value.strip().casefold() not in {
        "", "unknown", "unmeasured", "n/a", "tbd", "pending", "none", "-",
    }


def fields(row, *keys):
    for key in keys:
        require(present(row.get(key)), f"Invalid {key}")


def checked(root: Path | None, ref: dict) -> Path:
    require(root is not None, "Missing defects evidence root")
    fields(ref, "path", "sha256")
    rel = Path(ref["path"])
    require(not rel.anchor and ".." not in rel.parts, "Invalid evidence path")
    path = (root / rel).resolve(strict=True)
    require(path.is_relative_to(root.resolve()) and path.is_file() and path.stat().st_size > 0,
            f"Missing or outside evidence root: {rel}")
    require(sha256_file(path) == ref["sha256"], f"Changed evidence: {rel}")
    return path


def by_id(rows) -> dict:
    require(isinstance(rows, list), "Missing inventory")
    for row in rows:
        fields(row, "id")
    index = {row["id"]: row for row in rows}
    require(len(index) == len(rows), "Duplicate inventory entry")
    return index


def verify_history(root, register, findings, report):
    history = register.get("history", [])
    require(isinstance(history, list) and len(history) == register["revision"] - 1, "Missing register history")
    previous = {}
    stamp = date.min
    for revision, ref in enumerate(history, 1):
        earlier = read(checked(root, ref))
        rows = by_id(earlier["findings"])
        current = date.fromisoformat(earlier["asOf"])
        require(earlier["schema"] == 1 and type(earlier["revision"]) is int and earlier["revision"] == revision
                and stamp <= current <= date.fromisoformat(register["asOf"])
                and ("history" not in earlier or earlier["history"] == history[:revision - 1]),
                f"Invalid history at revision {revision}")
        require(previous.keys() <= rows.keys() <= findings.keys(), f"Lost findings at revision {revision}")
        for key, row in rows.items():
            require(row["build"] == findings[key]["build"] and row["original"] == findings[key]["original"],
                    f"{key}: changed original or affected build")
        stamp, previous = current, rows
        report["historyVerified"] += 1


def regression(root, item, row, candidate):
    wanted = row["regressions"]
    require(isinstance(wanted, list) and wanted and all(map(present, wanted)), "Missing automated regression")
    cases = by_id(item["tests"])
    require(len(wanted) == len(cases) and set(wanted) == set(cases), "Regression inventory mismatch")
    for test_id, case in cases.items():
        before, after = (read(checked(root, case[key])) for key in ("before", "after"))
        require(all(record.get("testId") == test_id and record.get("automated") is True
                    for record in (before, after)), f"{test_id}: automation or identity mismatch")
        require(before.get("build") == row["build"] and before.get("outcome") == "failure-detected"
                and before.get("originalSha256") == row["original"]["sha256"],
                f"{test_id}: test did not detect the retained failure")
        require(after.get("candidate") == candidate and after.get("outcome") == "passed"
                and all(type(after.get(k)) is int for k in ("attempts", "passed", "recurrences", "skipped"))
                and after["attempts"] == after["passed"] > 0 and after["skipped"] == after["recurrences"] == 0,
                f"{test_id}: missing, stale, skipped or recurring regression")


def approval(root, item, candidate, today):
    record = read(checked(root, item["approval"]))
    fields(record, "approvedBy", "workaround", "followUp")
    require(record["id"] == item["id"] and record["candidate"] == candidate
            and record.get("verified") is True and record.get("accepted") is True
            and record["followUp"].strip().casefold() != item["id"].casefold()
            and date.fromisoformat(record["approvedOn"]) <= today <= date.fromisoformat(record["due"]),
            "Missing or expired acceptance")


def review(root: Path | None, candidate: dict, reference: dict | None, *,
           register_path: Path | None = None, today: str | None = None) -> dict[str, Any]:
    path = register_path or REGISTER
    day = date.fromisoformat(today) if today else date.today()
    counts = {f"S{i}": dict.fromkeys(STATES, 0) for i in range(4)}
    issues = []
    report = {"passed": False, "complete": False, "registered": 0, "counts": counts, "problems": issues,
              "fixedSevere": 0, "covered": 0, "deferred": 0, "accepted": 0, "originalsVerified": 0, "historyVerified": 0,
              "asOf": day.isoformat()}
    try:
        register = read(path)
        findings = by_id(register["findings"])
        fields(register, "scope")
        require(type(register["schema"]) is int and register["schema"] == 1
                and type(register["revision"]) is int and register["revision"] > 0
                and date.fromisoformat(register["asOf"]) <= day and findings, "Invalid or empty register")
        report.update(registerSha256=sha256_file(path), revision=register["revision"], registered=len(findings))
    except INVALID as err:
        issues.append(f"Register rejected: {err}")
        return report
    try:
        verify_history(root, register, findings, report)
    except INVALID as err:
        issues.append(f"History rejected: {err}")
    results = {}
    try:
        require(bool(reference), "Missing candidate review")
        fields(candidate, *IDENTITY_FIELDS)
        receipt = read(checked(root, reference))
        require(type(receipt["schema"]) is int and receipt["schema"] == 1 and receipt["candidate"] == candidate
                and receipt["registerSha256"] == report["registerSha256"], "Stale candidate or register")
        index = by_id(receipt["results"])
        require(index.keys() == findings.keys(), "Defect inventory mismatch")
        results = index
        report.update(complete=receipt.get("complete") is True, reviewSha256=reference["sha256"])
        require(report["complete"], "Incomplete release inventory")
    except INVALID as err:
        issues.append(f"Review rejected: {err}")
    for key, row in findings.items():
        try:
            severity, state = row["severity"], row["state"]
            require(re.fullmatch(r"DEF-\d{4,}", key) and type(severity) is int and severity in range(4)
                    and state in STATES, "Invalid issue ID, severity or state")
            counts[f"S{severity}"][state] += 1
            high = severity < 2 and state == "fixed"
            deferred = severity == 2 and state == "deferred"
            report["fixedSevere"] += int(high)
            report["deferred"] += int(deferred)
            if state == "untriaged" or (severity < 2 and not high):
                issues.append(f"{key}: S{severity} {state}")
            if report["complete"] and severity == 2 and state in ("open", "reopened"):
                # Final promotion would defer this issue without a recorded decision.
                issues.append(f"{key}: S2 {state} without an approved deferral")
            fields(row, "owner", "title", "build", "reproduce", "resolution")
            require(isinstance(row["tasks"], list) and row["tasks"] and all(map(present, row["tasks"])),
                    "Missing linked task")
            date.fromisoformat(row["nextReview"])
            checked(root, row["original"])
            report["originalsVerified"] += 1
            if high:
                regression(root, results[key], row, candidate)
                report["covered"] += 1
            if deferred:
                approval(root, results[key], candidate, day)
                report["accepted"] += 1
        except INVALID as err:
            issues.append(f"{key}: {err}")
    report["passed"] = not issues
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--f01-register", type=Path, default=REGISTER.with_name("f01_register.json"))
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    ledger = read(args.f01_register)
    result = review(args.root, {k: ledger["candidate"].get(k) for k in IDENTITY_FIELDS}, ledger.get("defectReview"))
    write(args.out, result)
    print(json.dumps(result, indent=2))
    return 0 if result["passed"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
