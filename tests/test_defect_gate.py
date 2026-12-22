"""P20. Synthetic evidence is confined to each test's temporary root."""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "scripts" / "phase-f"))
import defect_gate as gate  # noqa: E402
from phase_f_common import IDENTITY_FIELDS, sha256_file  # noqa: E402

IDENTITY = {key: "1" * 64 for key in IDENTITY_FIELDS}


def evidence(root, name, data):
    path = root / name
    path.write_text(json.dumps(data), encoding="utf-8")
    return {"path": name, "sha256": sha256_file(path)}


@pytest.fixture
def example(tmp_path):
    original = evidence(tmp_path, "hang.trace", {"frames": []})
    row = {"id": "DEF-0001", "severity": 1, "state": "fixed", "tasks": ["P02"], "owner": "Studio",
           "title": "Fly freezes", "reproduce": "Drive fly for 30 s", "build": "A", "original": original,
           "nextReview": "2030-01-10", "resolution": "Submit after resize", "regressions": ["fly"]}
    result = {"id": row["id"], "tests": [
        {"id": "fly", "before": evidence(tmp_path, "before.json", {
            "testId": "fly", "automated": True, "build": "A", "originalSha256": original["sha256"],
            "outcome": "failure-detected"}),
         "after": evidence(tmp_path, "after.json", {
             "testId": "fly", "automated": True, "candidate": IDENTITY, "outcome": "passed",
             "attempts": 2, "passed": 2, "recurrences": 0, "skipped": 0})}]}
    register = {"schema": 1, "revision": 1, "asOf": "2026-12-16", "scope": "test", "findings": [row]}
    receipt = {"schema": 1, "candidate": IDENTITY, "complete": True, "results": [result]}

    def run():
        register_path = tmp_path / "register.json"
        evidence(tmp_path, register_path.name, register)
        receipt["registerSha256"] = sha256_file(register_path)
        ref = evidence(tmp_path, "verification.json", receipt)
        return gate.review(tmp_path, IDENTITY, ref, register_path=register_path, today="2026-12-16")

    return run, register, receipt, row, result


def test_replay_needs_original_and_the_exact_candidate(example, tmp_path):
    run, _, _, _, _ = example
    assert run()["passed"]
    assert run()["covered"] == 1
    (tmp_path / "hang.trace").write_text("replaced by a pass")
    assert not run()["passed"]


@pytest.mark.parametrize("change", ["untriaged", "open", "reopened", "deferral", "missing", "unknown", "invalid",
                                    "stale", "partial", "alias", "duplicate", "notests", "badid", "invaliddate"])
def test_high_severity_and_inventory_are_fail_closed(example, change):
    run, register, receipt, row, result = example
    if change in {"untriaged", "open", "reopened"}:
        row["state"] = change
    elif change == "deferral":
        row.update(state="deferred", severity=0)
    elif change == "missing":
        receipt["results"] = []
    elif change == "unknown":
        receipt["results"].append({"id": "DEF-0088"})
    elif change == "invalid":
        row["severity"] = True
    elif change == "stale":
        receipt["candidate"] = {**IDENTITY, "runtime": "stale"}
    elif change == "partial":
        receipt["complete"] = False
    elif change == "alias":
        result["tests"][0]["before"]["path"] = "../before.json"
    elif change == "duplicate":
        register["findings"].append(row)
    elif change == "notests":
        row["regressions"] = []
    elif change == "badid":
        row["id"] = "P02"
    else:
        row["nextReview"] = "tomorrow"
    assert not run()["passed"]


@pytest.mark.parametrize(("which", "key", "value"), [
    ("before", "outcome", "passed"), ("before", "originalSha256", "newer rerun"), ("before", "build", "B"),
    ("after", "testId", "some-other-check"), ("after", "recurrences", 1), ("after", "skipped", 1),
    ("after", "automated", False), ("after", "candidate", {}), ("after", "attempts", True),
    ("after", "attempts", 0), ("after", "passed", 1), ("after", "skipped", False)])
def test_no_green_rerun_can_mask_a_bad_test(example, tmp_path, which, key, value):
    run, _, _, _, result = example
    name = f"{which}.json"
    data = json.loads((tmp_path / name).read_text())
    data[key] = value
    result["tests"][0][which] = evidence(tmp_path, name, data)
    assert not run()["passed"]


@pytest.mark.parametrize("bad", ["", "unnamed", "unverified", "overdue", "future", "noissue", "wrongissue"])
def test_deferrals_need_a_named_current_decision_and_a_verified_workaround(example, tmp_path, bad):
    run, _, _, row, result = example
    row.update(severity=2, state="deferred")
    decision = {"id": row["id"], "candidate": IDENTITY, "approvedBy": "Test Reviewer",
                "approvedOn": "2026-12-16", "due": "2027-01-01", "workaround": "Use compatibility",
                "verified": True, "followUp": "TRACK-123", "accepted": True}
    if bad == "unnamed":
        decision["approvedBy"] = " "
    elif bad == "unverified":
        decision["verified"] = False
    elif bad == "overdue":
        decision["due"] = "2026-12-15"
    elif bad == "future":
        decision["approvedOn"] = "2026-12-17"
    elif bad == "noissue":
        decision["followUp"] = ""
    elif bad == "wrongissue":
        decision["id"] = "DEF-0010"
    result["approval"] = evidence(tmp_path, "approval.json", decision)
    assert run()["passed"] is (not bad)


def test_final_review_cannot_silently_defer_a_significant_defect(example):
    run, _, _, row, _ = example
    for state in ("open", "reopened"):
        row.update(severity=2, state=state)
        decision = run()
        assert not decision["passed"] and decision["counts"]["S2"][state] == 1
        assert decision["deferred"] == decision["accepted"] == 0
    row.update(severity=2, state="fixed")
    assert run()["passed"]
    row.update(severity=3, state="open")
    assert run()["passed"]


def test_deferral_requires_an_independent_follow_up(example, tmp_path):
    run, _, _, row, result = example
    row.update(severity=2, state="deferred")
    for alias in (row["id"], "  " + row["id"].lower() + "  "):
        result["approval"] = evidence(tmp_path, "approval.json", {
            "id": row["id"], "candidate": IDENTITY, "approvedBy": "Test Reviewer",
            "approvedOn": "2026-12-16", "due": "2027-01-01", "workaround": "Use compatibility",
            "verified": True, "followUp": alias, "accepted": True,
        })
        assert not run()["passed"]


def test_severity_and_state_counts_do_not_merge_with_task_ids(example):
    run, register, receipt, row, _ = example
    register["findings"] += [{**row, "id": f"DEF-100{index}", "state": state, "severity": index}
                             for index, state in enumerate(["reopened", "open", "deferred", "untriaged"])]
    receipt["results"] += [{"id": f"DEF-100{index}"} for index in range(4)]
    review = run()
    assert not review["passed"]
    assert review["counts"]["S1"] == {"open": 1, "fixed": 1, "deferred": 0, "reopened": 0, "untriaged": 0}
    assert review["counts"]["S0"]["reopened"] == review["counts"]["S3"]["untriaged"] == 1
    assert review["accepted"] == 0 and review["deferred"] == 1


@pytest.mark.parametrize("change", ["", "erase", "overwrite", "build", "digest", "renumber", "omit"])
def test_a_revision_cannot_drop_or_rewrite_an_original(example, tmp_path, change):
    import copy

    run, register, _, row, _ = example
    prior = copy.deepcopy(register)
    prior["findings"][0]["state"] = "open"
    if change == "erase":
        prior["findings"].append({**row, "id": "DEF-0020", "severity": 1})
    if change == "overwrite":
        prior["findings"][0]["original"] = evidence(tmp_path, "old.trace", {"frames": [0, 1000]})
    if change == "build":
        prior["findings"][0]["build"] = "an earlier build"
    if change == "renumber":
        prior["revision"] = 2
    history = evidence(tmp_path, "register-v1.json", prior)
    register.update(revision=2, history=[history])
    if change == "digest":
        (tmp_path / "register-v1.json").write_text("replaced")
    if change == "omit":
        register["history"] = []
    result = run()
    assert result["passed"] is (not change)
    assert result["historyVerified"] == (0 if change else 1)


def test_real_register_has_no_silent_exemptions():
    report = gate.review(None, {}, None)
    assert not report["passed"] and report["registered"] > 0
    assert report["originalsVerified"] == 0 and not report["complete"]
