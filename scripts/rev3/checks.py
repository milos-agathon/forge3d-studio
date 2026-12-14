"""Import the supplied Rev 3 specification and validate criterion-level evidence.

No historical result is executable evidence. A failed attempt can only be
superseded by a successful repeat for the same case, with a recorded repair.
"""
import argparse
import collections
import hashlib
import json
import re
from pathlib import Path

VERIFY = "Verification only"
IMPLEMENT = "Implementation and verification"
GATED = "Conditional work"
ORDER = [f"{s}.{n}" for s, start, end in (
    ("0", 1, 4), ("1", 1, 14), ("2", 1, 6), ("3", 1, 10),
    ("4", 1, 4), ("5", 1, 4), ("6", 1, 8), ("W", 1, 4)
) for n in range(start, end + 1)]
IMPLEMENT_IDS = set("1.1 1.5 1.6 1.7 1.8 1.14 2.3 3.2 3.5 3.8 6.1".split())
GATED_IDS = {"2.6", "3.3", "4.4"}
DONE_IDS = {"0.3", "2.5", "3.1", "W.1", "W.2"}
EXPECTED = {(VERIFY, "Done"): 5, (VERIFY, "Partial"): 34, (VERIFY, "Open"): 1,
            (IMPLEMENT, "Partial"): 11, (GATED, "Conditional"): 3}
STATES = ("NOT RUN", "BLOCKED", "FAIL", "PASS", "OFF VERIFIED")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def read(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write(path, obj):
    path.write_text(json.dumps(obj, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def inventory(path):
    raw = path.read_text(encoding="utf-8-sig").split("## Release gates outside", 1)[0]
    items = []
    for part in raw.split("\n### ")[1:]:
        header, data = part.split("\n", 1)
        key, title = header.split(" | ", 1)
        category, status = re.search(r"\*\*(.+?)\*\* · Historical status \*\*(.+?)\*\*", data).groups()
        expected_type = GATED if key in GATED_IDS else IMPLEMENT if key in IMPLEMENT_IDS else VERIFY
        expected_status = ("Conditional" if key in GATED_IDS else "Open" if key == "6.8"
                           else "Done" if key in DONE_IDS else "Partial")
        require((category, status) == (expected_type, expected_status), f"Changed classification {key}")
        position = re.search(r"^Historical position — (.+)$", data, re.M)[1]
        criteria = re.findall(r"^(\d+)\. (.+)$", data, re.M)
        require([i for i, _ in criteria] == ["1", "2"], f"Missing criterion {key}")
        scope = re.search(r"^Implementation scope — (.+)$", data, re.M)
        items.append(dict(id=key, title=title, originalWorkType=category, historicalStatus=status,
                          historicalPosition=position, implementationScope=scope[1] if scope else None,
                          requirements=dict(criteria)))
    require([i["id"] for i in items] == ORDER, "Missing, duplicate or reordered IDs")
    require(collections.Counter((i["originalWorkType"], i["historicalStatus"]) for i in items) == EXPECTED,
            "Wrong historical matrix")
    return items


def intake(path, plan):
    rows = []
    require(set(plan) == set(ORDER), "Wrong coverage plan")
    for item in inventory(path):
        key = item["id"]
        mapping = plan[key]
        cases = []
        for n, expected in item["requirements"].items():
            for environment in mapping["environments"]:
                test = f"R3-{key}-{n}-{environment}"
                cases.append(dict(testId=test, criterion=n, environment=environment,
                                  fixture=mapping["fixture"], procedure=mapping["tests"][int(n)-1],
                                  expected=expected, evidenceDir=f"rev3/{key}/", attempts=[], result="NOT RUN"))
        rows.append(dict(original=item, performed=[], cases=cases, result="NOT RUN"))
    return dict(schema=1, handoffSha256=sha(path), candidate=None, checks=rows)


def aggregate(values, gated):
    values = list(values)
    for result in ("FAIL", "BLOCKED", "NOT RUN"):
        if result in values:
            return result
    expected = "OFF VERIFIED" if gated else "PASS"
    require(values and all(v == expected for v in values), "Invalid success state")
    return expected


def validate(ledger, path, plan, root, candidate, final=False):
    template = intake(path, plan)
    require(ledger["schema"] == template["schema"] and ledger["handoffSha256"] == sha(path), "Changed handoff")
    require(ledger["candidate"] == candidate, "Stale candidate")
    require(len(ledger["checks"]) == len(ORDER), "Expected exactly 54 checks")
    seen = set()
    hashes = {}
    for entry, source in zip(ledger["checks"], template["checks"], strict=True):
        key = source["original"]["id"]
        gated = key in GATED_IDS
        require(source["original"] == entry["original"], f"Changed original record {key}")
        require(len(entry["cases"]) == len(source["cases"]), f"Missing environment or criterion {key}")
        for case, ref in zip(entry["cases"], source["cases"], strict=True):
            ident = ref["testId"]
            require(all(case[k] == ref[k] for k in ref if k not in ("attempts", "result")), f"Changed plan {ident}")
            outstanding = set()
            latest = "NOT RUN"
            for run in case["attempts"]:
                run_id = run["runId"]
                require(run_id and run_id not in seen and run["testId"] == ident, f"Bad run ID {ident}")
                seen.add(run_id)
                result = run["result"]
                require(result in STATES[1:] and run["observed"].strip() and run["reviewer"], f"Invalid result {ident}")
                require(run["artifacts"], f"Missing evidence {ident}")
                for relative, expected in run["artifacts"].items():
                    file = (root / relative).resolve()
                    require(file.is_relative_to(root.resolve()) and file.is_file(), f"Missing artifact {relative}")
                    if file not in hashes:
                        hashes[file] = sha(file)
                    require(hashes[file] == expected, f"Wrong artifact digest {relative}")
                if result == "FAIL":
                    outstanding.add(run_id)
                if result in ("PASS", "OFF VERIFIED"):
                    require(gated == (result == "OFF VERIFIED"), f"Invalid conditional outcome {ident}")
                    require(candidate and run.get("candidate") == candidate, f"Stale pass {ident}")
                    require(run.get("assertions") and all(v is True for v in run["assertions"].values()),
                            f"Unproved pass {ident}")
                    require(run.get("receipt") in run["artifacts"], f"Missing invocation {ident}")
                    receipt = read(root / run["receipt"])
                    require(receipt.get("exitCode") == 0 and receipt.get("command") and receipt.get("cwd")
                            and receipt.get("start") and receipt.get("end") and receipt.get("codeInputs")
                            and receipt.get("log") and receipt.get("logSha256")
                            and receipt["logSha256"] == run["artifacts"].get(receipt["log"]), f"Failed invocation {ident}")
                    require(receipt["codeInputs"] == candidate["codeInputs"], f"Stale invocation {ident}")
                    if gated:
                        require(set(run["assertions"]) >= {"defaultOff", "safeFallback"} and run.get("gatedTests"),
                                f"Unproven default or fallback {ident}")
                    if run.get("supersedes"):
                        require(run.get("fix") and set(run["supersedes"]) <= outstanding, f"Bad retest {ident}")
                        outstanding.difference_update(run["supersedes"])
                if result == "BLOCKED":
                    require(run.get("owner") and run.get("nextStep"), f"Unowned blocker {ident}")
                latest = result
            expected = "FAIL" if outstanding else latest
            require(case["result"] == expected, f"False disposition {ident}")
            require(not final or expected != "NOT RUN", f"No attempt {ident}")
        require(entry["result"] == aggregate([c["result"] for c in entry["cases"]], gated),
                f"False aggregate {key}")
    return dict(collections.Counter(row["result"] for row in ledger["checks"]))


def report(ledger):
    rows = ["# Studio Rev 3 qualification", "", "Historical positions and current test outcomes are independent.",
            "", "| ID | Check | Original work type | Historical | Current | Evidence |",
            "|---|---|---|---|---|---|"]
    for entry in ledger["checks"]:
        item = entry["original"]
        key = item["id"]
        rows.append(f"| {key} | {item['title']} | {item['originalWorkType']} | {item['historicalStatus']} | "
                    f"{entry['result']} | [Details](rev3/{key}/index.md) |")
    return "\n".join(rows) + "\n"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("handoff", type=Path)
    parser.add_argument("plan", type=Path)
    parser.add_argument("run", type=Path)
    parser.add_argument("--init", action="store_true")
    args = parser.parse_args()
    plan = read(args.plan)
    run = args.run
    if args.init:
        ledger = intake(args.handoff, plan)
        require(not (run / "ledger.json").exists(), "Do not replace an existing ledger")
        totals = validate(ledger, args.handoff, plan, run, None)
        for row in ledger["checks"]:
            key = row["original"]["id"]
            folder = run / "rev3" / key
            folder.mkdir(parents=True, exist_ok=True)
            index = [f"# {key} · {row['original']['title']}", "", row["original"]["historicalPosition"], ""]
            for case in row["cases"]:
                index.extend([f"## {case['testId']}", "", case["expected"], "", case["fixture"], "", case["procedure"], ""])
            (folder / "index.md").write_text("\n".join(index), encoding="utf-8")
        write(run / "ledger.json", ledger)
        (run / "report.md").write_text(report(ledger), encoding="utf-8")
    else:
        totals = validate(read(run / "ledger.json"), args.handoff, plan, run, read(run / "manifest.json")["candidate"], True)
    print(totals)


if __name__ == "__main__":
    main()
