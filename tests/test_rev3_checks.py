"""The qualification ledger rejects lost requirements and unsupported passes."""
import importlib.util
import json
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location("checks", ROOT / "scripts/rev3/checks.py")
checks = importlib.util.module_from_spec(spec)
spec.loader.exec_module(checks)


@pytest.fixture()
def sample(tmp_path):
    handoff = tmp_path / "handoff.md"
    blocks = []
    plan = {}
    for key in checks.ORDER:
        category = (checks.IMPLEMENT if key in checks.IMPLEMENT_IDS else
                    checks.GATED if key in checks.GATED_IDS else checks.VERIFY)
        status = ("Conditional" if category == checks.GATED else "Done" if key in checks.DONE_IDS
                  else "Open" if key == "6.8" else "Partial")
        blocks.append(f"\n### {key} | title\n\n**{category}** · Historical status **{status}**\n\n"
                      f"Historical position — original {key}\n\n1. first criterion\n2. second criterion\n")
        plan[key] = dict(tests=["a", "b"], environments=["host"], fixture="input")
    handoff.write_text("".join(blocks), encoding="utf-8")
    ledger = checks.intake(handoff, plan)
    identity = {"codeInputs": "a" * 64, "wheel": "b" * 64}
    ledger["candidate"] = identity.copy()
    log = tmp_path / "log"
    log.write_text("observed assertion")
    command = tmp_path / "run.json"
    checks.write(command, dict(log="log", logSha256=checks.sha(log), codeInputs=identity["codeInputs"],
                               exitCode=0, command=["test"], cwd=".", start="t1", end="t2"))
    for entry in ledger["checks"]:
        key = entry["original"]["id"]
        result = "OFF VERIFIED" if key in checks.GATED_IDS else "PASS"
        for case in entry["cases"]:
            ident = case["testId"]
            case["attempts"] = [dict(testId=ident, runId=ident + "-1", result=result, candidate=identity.copy(),
                                     observed="observation", reviewer="reviewer", receipt="run.json",
                                     assertions={"defaultOff": True, "safeFallback": True},
                                     gatedTests=["enabled path"], artifacts={"log": checks.sha(log),
                                     "run.json": checks.sha(command)})]
            case["result"] = result
        entry["result"] = result
    return ledger, lambda: checks.validate(ledger, handoff, plan, tmp_path, identity, True)


def test_rev3_validator_reconciles_exact_inventory(sample):
    ledger, verify = sample
    assert verify() == {"PASS": 51, "OFF VERIFIED": 3}
    assert [row["original"]["id"] for row in ledger["checks"]][13] == "1.10"


@pytest.mark.parametrize("mutate", [
    lambda rows: rows.pop(),
    lambda rows: rows.__setitem__(1, rows[0]),
    lambda rows: rows[0]["original"].update(originalWorkType=checks.IMPLEMENT),
    lambda rows: rows[0]["original"].update(historicalStatus="Done"),
    lambda rows: rows[0]["original"].update(historicalPosition="changed"),
    lambda rows: rows[0]["cases"].pop(),
    lambda rows: rows[0]["cases"][0]["attempts"].clear(),
    lambda rows: rows[0]["cases"][0]["attempts"][0]["candidate"].update(wheel="old"),
    lambda rows: rows[0]["cases"][0]["attempts"][0]["artifacts"].update(log="wrong"),
    lambda rows: rows[0]["cases"][0]["attempts"][0]["artifacts"].update(missing="wrong"),
    lambda rows: rows[0]["cases"][0]["attempts"][0].update(result="FAIL"),
    lambda rows: rows[0]["cases"][0]["attempts"][0].update(assertions={"failed": False}),
    lambda rows: rows[23]["cases"][0]["attempts"][0].update(result="PASS"),
    lambda rows: rows[23]["cases"][0]["attempts"][0]["assertions"].pop("safeFallback"),
    lambda rows: rows[23]["cases"][0]["attempts"][0].update(gatedTests=[]),
], ids=["missing", "duplicate", "work-type", "history", "position", "criterion", "empty",
        "stale", "hash", "absent", "false-pass", "failed-assertion", "conditional", "fallback", "untested"])
def test_rev3_validator_rejects_bad_evidence(sample, mutate):
    ledger, verify = sample
    mutate(ledger["checks"])
    with pytest.raises(ValueError):
        verify()


def test_rev3_failure_precedes_a_missing_host(sample):
    ledger, verify = sample
    row = ledger["checks"][0]
    case = row["cases"][0]
    run = case["attempts"][0]
    run["result"] = "FAIL"
    case["attempts"].append(dict(run, runId="retry", result="BLOCKED", owner="QA", nextStep="restore host"))
    row["result"] = case["result"] = "BLOCKED"
    with pytest.raises(ValueError):
        verify()
    row["result"] = case["result"] = "FAIL"
    assert verify()["FAIL"] == 1


def test_rev3_workflow_runs_wheel_matrix_and_binds_identity():
    text = (ROOT / ".github/workflows/studio-tauri.yml").read_text(encoding="utf-8")
    assert "scripts/phase-e/e01_matrix.py" in text
    assert "tests/test_phase_a_contract_conformance.py" in text
    assert "scripts/rev3/verify_ci.py" in text
    assert "wheel-manifest.json" in text
    assert "github.sha" in text
    assert "lfs: true" in text
    gate = (ROOT / "scripts/phase-e/e01_matrix.py").read_text(encoding="utf-8")
    assert "merged_contracts.py" in gate
    assert "merged-contracts" in gate


def test_qualification_alias_preserves_package_names_but_opens_physical_fixtures(tmp_path, monkeypatch):
    import os
    import subprocess
    monkeypatch.syspath_prepend(str(ROOT / "scripts/rev3"))
    import desktop_matrix as matrix
    import e02_payloads

    origin, storage = tmp_path / "source", tmp_path / "storage"
    run = Path("output") / "qualification" / "example"
    alias, actual = origin / run, storage / run
    actual.mkdir(parents=True)
    (actual / "packages").mkdir()
    alias.parent.mkdir(parents=True)
    if os.name == "nt":
        subprocess.run(["cmd.exe", "/d", "/c", "mklink", "/J", str(alias), str(actual)], check=True)
    else:
        alias.symlink_to(actual, target_is_directory=True)
    # Frontend manifest entries are relative to the build checkout, even through a junction.
    assert e02_payloads.package_path(alias / "packages") == alias / "packages"
    assert e02_payloads.package_path(alias / "packages").samefile(actual / "packages")
    monkeypatch.setattr(matrix, "ROOT", origin)
    monkeypatch.setattr(matrix, "worktree_roots", lambda: {origin, storage})
    assert matrix.qualification_output(alias) == actual.resolve()
    # The app rejects junctions in every component of a user-project path.
    assert matrix.qualification_output(origin / run.parent / "local") == (origin / run.parent / "local").resolve()
    with pytest.raises(ValueError):
        matrix.qualification_output(storage / run)
    with pytest.raises(ValueError):
        matrix.qualification_output(origin / "not-qualification")
    monkeypatch.setattr(matrix, "worktree_roots", lambda: {origin})
    with pytest.raises(ValueError):
        matrix.qualification_output(alias)


def test_all_desktop_entry_points_are_registered_for_release(monkeypatch):
    import re
    scripts = ROOT / "scripts/rev3"
    monkeypatch.syspath_prepend(str(scripts))
    import desktop_matrix as matrix
    identifiers = [row[0] for row in matrix.cases()]
    assert len(identifiers) == len(set(identifiers))
    assert set(matrix.EDITIONS) == {"Standard", "Offline"}
    for path in scripts.glob("*.mjs"):
        if re.search(r"await (?:desktop|runDesktop)\(", path.read_text(encoding="utf-8")) and path.stem != "suite":
            assert path.stem in matrix.DESKTOP
    for name in ("default-off", "launch", "keyboard", "audit-ui", "layout", "contrast", "workflows",
                 "profiles", "replacement", "replacements", "lifecycle", "inspector", "picker", "assets",
                 "relinks", "dataset", "layers", "camera", "exports", "autosave", "status-replies"):
        for edition in matrix.EDITIONS:
            assert f"{name}-{edition}" in identifiers
    for name in ("vp11", "icons", "raster-cycles", "starters", "service_transport", "rights", "low_sun", "browser"):
        assert any(case.startswith(name + "-") for case in identifiers)
    workflow = (ROOT / ".github/workflows/studio-tauri.yml").read_text(encoding="utf-8")
    assert "scripts/rev3/desktop_matrix.py" in workflow
    assert "scripts/phase-e/run_e_evidence.py" in workflow
    assert "scripts/phase-d/run_d_evidence.py" in workflow
    assert "github.actor == github.repository_owner" in workflow
    assert "github.ref == 'refs/heads/main'" in workflow


def test_packaged_browser_distinguishes_vite_and_tauri_html(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / "scripts/rev3"))
    import desktop_matrix as matrix
    built = {"index.html": "vite", "entry.js": "js", "icon.svg": "icon"}
    embedded = {**built, "index.html": "tauri"}
    matrix.verify_frontend_hashes(built, built, embedded)
    for changed in (embedded, {**built, "entry.js": "stale"}, {**built, "unrelated": "extra"},
                    {"entry.js": "js", "icon.svg": "icon"}):
        with pytest.raises(ValueError):
            matrix.verify_frontend_hashes(changed, built, embedded)
    for altered in ({**embedded, "icon.svg": "different"}, {"entry.js": "js", "index.html": "tauri"},
                    {**embedded, "index.html": ""}):
        with pytest.raises(ValueError):
            matrix.verify_frontend_hashes(built, built, altered)


def test_rev3_contract_inventory_and_ci_reject_duplicate_missing_or_skipped_cases(monkeypatch):
    monkeypatch.syspath_prepend(str(ROOT / "scripts/rev3"))
    import verify_ci

    manifest = json.loads((ROOT / "scripts/rev3/merged-contracts.json").read_text())
    assert manifest["source"] == "9b848acdf47af377d9557501d3aa888c96417b42"
    ids = manifest["ids"]
    assert len(set(ids)) == len(ids) == 177
    actual = dict(passed=len(ids), collectedIds=ids, collected=len(ids), errors=0, failed=0, skipped=0)
    verify_ci.verify_junit(actual, ids)
    for changed in [dict(skipped=1), dict(failed=1), dict(errors=1), dict(passed=0),
                    dict(collectedIds=ids[1:]), dict(collectedIds=ids[1:] + [ids[-1]])]:
        with pytest.raises(ValueError):
            verify_ci.verify_junit({**actual, **changed}, ids)


def test_rev3_merged_contract_archive_matches_registered_candidate():
    # Forge3D PR 369, docs/studio-engine-contracts-evidence.md, candidate c07r2.
    expected_wheel = "56a81fd4f90fc0293f6a8f7691050b3a451576eac8e94f34b218325993791dbb"
    expected_native = "a8c9cb9976a9862ca49c06e36f8329555452c3a8d4a5177c8c580ffd22b9c526"
    for filename in ("src-tauri/src/forge3d.rs", "scripts/phase-e/e01_matrix.py", "scripts/phase-d/run_d_evidence.py"):
        body = (ROOT / filename).read_text(encoding="utf-8")
        assert expected_wheel in body and expected_native in body, filename
    for filename in ("e03_parity.mjs", "e03_viewport.mjs", "e05_perf_a11y.mjs", "e04_local_engine.ps1"):
        assert expected_wheel in (ROOT / "scripts/phase-e" / filename).read_text(encoding="utf-8")
    assert "32ccbde3373d732620c44e7eee1bcb3b4ef7c050" in (ROOT / "scripts/phase-e/e01_matrix.py").read_text()
