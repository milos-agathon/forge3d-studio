"""Collected and executed test inventories used by the release matrix."""

import hashlib
import json
import re
import xml.etree.ElementTree as ET
from pathlib import Path


def sha256_file(path):
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def parse_junit_xml(path):
    cases = ET.parse(path).findall(".//testcase")
    collected = []
    counts = dict(passed=0, skipped=0, failed=0, errors=0)
    skipped = {}
    for case in cases:
        parts = case.attrib.get("classname", "").split(".")
        # Pytest stores the test module and optional class in classname.
        module_end = next((i + 1 for i, part in enumerate(parts) if part.startswith("test_")), len(parts))
        node_id = "/".join(parts[:module_end]) + ".py::" + "::".join(parts[module_end:] + [case.attrib["name"]])
        collected.append(node_id)
        if case.find("failure") is not None:
            counts["failed"] += 1
        elif case.find("error") is not None:
            counts["errors"] += 1
        elif (item := case.find("skipped")) is not None:
            counts["skipped"] += 1
            skipped[node_id] = item.attrib.get("message", item.attrib.get("type"))
        else:
            counts["passed"] += 1
    return {"collected": len(collected), "collectedIds": collected, "skippedIds": skipped, **counts}


def rust_inventory(log):
    collected = re.findall(r"^([^\n]+): test$", log, re.M)
    statuses = dict(re.findall(
        r"^test (\S+) \.\.\. (?:[^\n]*\n)?(ok|FAILED|ignored)(?:,.*)?$",
        log, re.M,
    ))
    summaries = re.findall(
        r"test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored; \d+ measured; (\d+) filtered out",
        log,
    )
    return {
        "collectedIds": collected or sorted(statuses),
        "statuses": statuses,
        "executed": sum(int(row[1]) for row in summaries),
        "failed": sum(int(row[2]) for row in summaries),
        "ignored": sum(int(row[3]) for row in summaries),
        "filtered": sum(int(row[4]) for row in summaries),
    }


def npm_inventory(log):
    direct = re.findall(r"node --experimental-strip-types (\S+\.ts)(?=\s|$)", log)
    names = re.findall(r"^\s*✔\s+([^\n]+?)\s+\([\d.]+ms\)$", log, re.M)
    return sorted(set(direct + names))


def diff_test_inventory(baseline, actual, *, explanations=None):
    explanations = explanations or {}
    added = sorted(set(actual) - set(baseline))
    missing = sorted(set(baseline) - set(actual))
    unexplained = [name for name in missing if not explanations.get(name)]
    return {
        "added": added,
        "missing": missing,
        "unexplainedMissing": unexplained,
        "explanations": {name: explanations[name] for name in added + missing if name in explanations},
        "passed": bool(baseline) and not unexplained,
    }


def load_recorded_inventory():
    return json.loads(Path(__file__).with_name("e01_recorded_inventory.json").read_text(encoding="utf-8"))


def compare_recorded_inventory(recorded, suite, actual):
    baseline = recorded["suites"][suite]
    comparison = diff_test_inventory(baseline, actual, explanations=recorded.get("changes", {}).get(suite, {}))
    comparison["unexplainedAdded"] = [name for name in comparison["added"] if name not in comparison["explanations"]]
    comparison["passed"] = comparison["passed"] and not comparison["unexplainedAdded"]
    return comparison
