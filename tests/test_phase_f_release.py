"""Phase F (F01 ledger and F02 verification) contract tests.

These run in CI without the retained evidence, installers or a signing certificate. Each test builds the
smallest roadmap, register and evidence it needs in a temporary directory.
"""

from __future__ import annotations

import base64
import hashlib
import json
import sys
import zipfile
from pathlib import Path

import pytest

REPO = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(REPO / "scripts" / "phase-f"))

import f01_ledger  # noqa: E402
import f01_probes  # noqa: E402
import f01_revalidate  # noqa: E402
import f02_release  # noqa: E402
from phase_f_common import F02_CHECKS, roadmap_rows, sha256_file  # noqa: E402

IDENTITY = {"sourceFingerprint": "s" * 64, "shellSha256": "h" * 64, "engineWheelSha256": "w" * 64,
            "runtime": "r" * 64, "host": "RTX"}
CANDIDATE_OK = {"declared": IDENTITY, "checks": {}, "passed": True}


@pytest.mark.parametrize("change", ["none", "artifact", "inventory", "failure", "shell", "escape"])
def test_f01_suite_rechecks_artifacts_and_complete_inventory(tmp_path, change):
    log = tmp_path / "run.log"
    log.write_text("expected negative control", encoding="utf-8")
    record = {"gitHead": "head", "shellExeSha256": IDENTITY["shellSha256"],
              "steps": [{"requirement": "B01", "label": "missing engine", "passed": True, "exitCode": 1}],
              "artifacts": [{"path": log.name, "bytes": log.stat().st_size, "sha256": sha256_file(log)}]}
    if change == "artifact":
        log.write_text("x" * log.stat().st_size, encoding="utf-8")
    elif change == "inventory":
        record["steps"].clear()
    elif change == "failure":
        record["steps"][0]["passed"] = False
    elif change == "shell":
        record["shellExeSha256"] = "0" * 64
    elif change == "escape":
        record["artifacts"][0]["path"] = "../run.log"
    (tmp_path / "suite.json").write_text(json.dumps(record), encoding="utf-8")
    args = (tmp_path, "suite.json", IDENTITY, "head", {"B01": 1})
    if change == "none":
        assert f01_revalidate.verify_suite(*args) == record
    else:
        with pytest.raises(ValueError):
            f01_revalidate.verify_suite(*args)


@pytest.mark.parametrize("name", ["vp35", "vp36"])
def test_f01_requires_all_packaged_viewport_cases_and_the_extracted_entry(name):
    payload = {"head": "head", "shellSha256": "shell", "embeddedFrontendHashes": {"entry.js": "entry"}}
    shell = {"sha256": "shell", "entry": {"url": "http://tauri.localhost/entry.js", "sha256": "entry"}}
    cases = {case: {"passed": True, "candidateShell": shell, "candidateTrace": {"contexts": ["2d"]}}
             for case in f01_revalidate.REPLAYS[name].split()}
    data = {"base": "head", "passed": True, "cases": cases}
    f01_revalidate.verify_replay(name, data, payload)
    shell["entry"]["sha256"] = "stale"
    with pytest.raises(ValueError):
        f01_revalidate.verify_replay(name, data, payload)
    shell["entry"]["sha256"] = "entry"
    del cases["saved-A"]
    with pytest.raises(ValueError):
        f01_revalidate.verify_replay(name, data, payload)


def article(row_id: str, status: str = "", deps: tuple[str, ...] = (), owner: str = "Studio") -> str:
    links = " ".join(f'<a class="dep" href="#{dep}">{dep}</a>' for dep in deps)
    body = f"<p>recorded position for {row_id}</p>" if status else ""
    return (f'<article class="task" id="{row_id}" data-owner="{owner}" data-status="{status}">'
            f'<header><span class="id">{row_id}</span><h3>Row {row_id}</h3></header>'
            f'<div class="body">{body}<div class="info">{links}</div></div></article>')


@pytest.fixture()
def world(tmp_path):
    """A small roadmap, one evidence root and a register whose candidate is attested."""
    roadmap = tmp_path / "roadmap.html"
    roadmap.write_text("".join([
        article("C07", owner="Forge3D"), article("E05"), article("F01", deps=("E05",)), article("F02", deps=("F01",)),
        article("0.3", "Done"), article("2.6", "Conditional"), article("6.5", "Partial"), article("6.8", "Open"),
        article("W.4", "Partial"),
    ]), encoding="utf-8")
    root = tmp_path / "evidence"
    root.mkdir()
    (root / "ledger.json").write_text(json.dumps({"sourceFingerprint": IDENTITY["sourceFingerprint"],
                                                  "shellSha256": IDENTITY["shellSha256"], "passed": True}))
    (root / "e05.json").write_text(json.dumps({"passed": True}))
    (root / "old.json").write_text(json.dumps({"shell": "o" * 64}))

    def ev(path, candidate="current"):
        return {"root": "e", "path": path, "sha256": sha256_file(root / path), "candidate": candidate}

    register = {
        "candidate": {**IDENTITY, "installers": {}},
        "evidenceCandidates": {
            "current": {**IDENTITY, "attestedBy": [
                {"root": "e", "path": "ledger.json", "sha256": sha256_file(root / "ledger.json"),
                 "fields": {"sourceFingerprint": "/sourceFingerprint", "shellSha256": "/shellSha256",
                            "passed": "/passed"}, "expect": {"passed": True}}]},
            "old": {"shellSha256": "o" * 64, "historical": True, "attestedBy": [
                {"root": "e", "path": "old.json", "sha256": sha256_file(root / "old.json"),
                 "fields": {"shellSha256": "/shell"}}]},
        },
        "rows": {
            "C07": {"scope": "engine", "disposition": "satisfied", "evidence": [ev("e05.json")]},
            "E05": {"scope": "joint", "disposition": "satisfied", "evidence": [ev("e05.json")],
                    "withheldClaims": [{"id": "shared-mem-4gb", "reason": "device required"}]},
            "F02": {"scope": "joint", "disposition": "deferred-f02", "deferred": ["final-signatures"]},
            "0.3": {"scope": "studio", "disposition": "satisfied", "probes": ["rev3-0.3-session-sequencing"]},
            "2.6": {"scope": "studio", "disposition": "conditional-off", "probes": ["rev3-2.6-external-execution-off"]},
            "6.5": {"scope": "studio", "disposition": "blocked",
                    "blockers": [{"kind": "missing-hardware", "detail": "4 GB host"}]},
            "6.8": {"scope": "studio", "disposition": "deferred-f02", "deferred": ["rollback-rehearsal"]},
            "W.4": {"scope": "studio", "disposition": "deferred-f02", "deferred": ["final-signatures"],
                    "evidence": [ev("e05.json")]},
        },
    }
    probes = {
        "rev3-0.3-session-sequencing": {"row": "0.3", "purpose": "revalidate", "passed": True},
        "rev3-2.6-external-execution-off": {"row": "2.6", "purpose": "default-off", "passed": True},
    }
    return {"roadmap": roadmap, "roots": {"e": root}, "register": register, "probes": probes, "ev": ev, "root": root}


def run(world, **overrides):
    kwargs = {"probe_results": world["probes"], "roadmap": world["roadmap"], "candidate_check": CANDIDATE_OK}
    kwargs.update(overrides)
    return f01_ledger.reconcile(world["register"], world["roots"], **kwargs)


# ---------------------------------------------------------------------------
# Roadmap and the checked-in register
# ---------------------------------------------------------------------------

def test_the_roadmap_has_27_tasks_and_54_rev3_checks():
    rows = roadmap_rows()
    assert len(rows) == 81
    assert sum(row.kind == "task" for row in rows) == 27
    rev3 = [row for row in rows if row.kind == "rev3"]
    assert len(rev3) == 54
    assert {row.status for row in rev3} == {"Done", "Partial", "Open", "Conditional"}
    assert [row.id for row in rows if row.kind == "task"][-2:] == ["F01", "F02"]


def test_the_register_disposes_of_every_inherited_id_except_f01():
    register = json.loads((REPO / "scripts/phase-f/f01_register.json").read_text(encoding="utf-8"))
    rows = roadmap_rows()
    f01_ledger.validate_register(register, rows)
    assert set(register["rows"]) == {row.id for row in rows} - {"F01"}
    conditional = {row.id for row in rows if row.status == "Conditional"}
    assert {k for k, v in register["rows"].items() if v["disposition"] == "conditional-off"} == conditional
    deferred = {k for k, v in register["rows"].items() if v["disposition"] == "deferred-f02"}
    assert deferred <= set(F02_CHECKS)


# ---------------------------------------------------------------------------
# F01 judgments
# ---------------------------------------------------------------------------

def test_a_complete_ledger_hands_off_only_the_named_f02_checks(world, monkeypatch):
    # The register is versioned independently of the 81 inherited roadmap rows.
    root = world["root"]
    defects = root / "defects.json"
    defects.write_text(json.dumps({"schema": 1, "revision": 1, "scope": "test", "asOf": "2025-01-01",
        "findings": [{"id": "DEF-0001", "severity": 3, "state": "open", "owner": "Test", "tasks": ["E05"],
                      "title": "Label margin", "build": "A", "nextReview": "2030-01-01", "reproduce": "Open",
                      "resolution": "Align label", "original": world["ev"]("old.json")}]}))
    monkeypatch.setattr(f01_ledger.defect_gate, "REGISTER", defects)
    world["roots"]["defects"] = root
    (root / "review.json").write_text(json.dumps({"schema": 1, "candidate": IDENTITY, "complete": True,
        "registerSha256": sha256_file(defects), "results": [{"id": "DEF-0001"}]}))
    world["register"]["defectReview"] = world["ev"]("review.json")
    world["register"]["rows"]["6.5"] = {"scope": "studio", "disposition": "satisfied",
                                       "evidence": [world["ev"]("e05.json")]}
    ledger = run(world)
    studio = ledger["verdicts"]["studioRelease"]
    assert studio["promotableToF02"] is True
    assert "P20 defect review" in f01_ledger.markdown(ledger)
    (root / "review.json").write_text("{}")
    assert not run(world)["verdicts"]["studioRelease"]["promotableToF02"]
    del world["register"]["defectReview"]
    assert not run(world)["verdicts"]["studioRelease"]["promotableToF02"]
    assert studio["remainingF02Checks"] == {"F02": ["final-signatures"], "6.8": ["rollback-rehearsal"],
                                            "W.4": ["final-signatures"]}
    assert ledger["exceptions"]["withheldClaims"] == [{"row": "E05", "id": "shared-mem-4gb", "reason": "device required"}]


def test_a_blocked_row_holds_promotion_and_lands_in_the_exception_register(world):
    ledger = run(world)
    assert ledger["verdicts"]["studioRelease"]["promotableToF02"] is False
    assert ledger["exceptions"]["byKind"]["missing-hardware"] == ["6.5"]


def test_changed_evidence_bytes_block_the_row(world):
    (world["root"] / "e05.json").write_text(json.dumps({"passed": False}))
    ledger = run(world)
    row = ledger["rows"]["E05"]
    assert row["effective"] == "blocked"
    assert any("changed since it was registered" in b["detail"] for b in row["blockers"])


def test_a_missing_evidence_root_blocks_instead_of_passing(world):
    ledger = f01_ledger.reconcile(world["register"], {}, probe_results=world["probes"], roadmap=world["roadmap"],
                                  candidate_check=CANDIDATE_OK)
    assert ledger["rows"]["E05"]["effective"] == "blocked"
    assert ledger["rows"]["C07"]["effective"] == "blocked"


def test_evidence_from_an_older_candidate_is_flagged_and_cannot_satisfy_a_done_row(world):
    world["register"]["rows"]["0.3"] = {"scope": "studio", "disposition": "satisfied",
                                       "evidence": [world["ev"]("e05.json", candidate="old")]}
    row = run(world)["rows"]["0.3"]
    assert row["effective"] == "blocked"
    assert row["flags"][0]["kind"] == "stale-evidence"
    assert "shellSha256" in row["flags"][0]["changed"]
    assert any(b["kind"] == "stale-evidence" and "revalidation" in b["detail"] for b in row["blockers"])


def test_a_failed_or_missing_revalidation_probe_blocks_the_done_row(world):
    world["probes"]["rev3-0.3-session-sequencing"]["passed"] = False
    assert run(world)["rows"]["0.3"]["effective"] == "blocked"
    del world["probes"]["rev3-0.3-session-sequencing"]
    assert run(world)["rows"]["0.3"]["effective"] == "blocked"


def test_conditional_rows_need_a_passing_default_off_probe(world):
    world["probes"]["rev3-2.6-external-execution-off"]["passed"] = False
    assert run(world)["rows"]["2.6"]["effective"] == "blocked"
    world["probes"]["rev3-2.6-external-execution-off"]["passed"] = True
    assert run(world)["rows"]["2.6"]["effective"] == "conditional-off"


def test_only_conditional_rows_may_stay_off(world):
    world["register"]["rows"]["6.5"] = {"scope": "studio", "disposition": "conditional-off"}
    row = run(world)["rows"]["6.5"]
    assert row["effective"] == "blocked"
    assert any("Only Conditional rows" in b["detail"] for b in row["blockers"])


def test_only_named_f02_checks_may_be_deferred(world):
    world["register"]["rows"]["6.5"] = {"scope": "studio", "disposition": "deferred-f02",
                                       "deferred": ["final-signatures"]}
    assert run(world)["rows"]["6.5"]["effective"] == "blocked"
    world["register"]["rows"]["6.8"]["deferred"] = ["final-signatures"]
    assert run(world)["rows"]["6.8"]["effective"] == "blocked"


def test_w4_needs_its_pre_signing_evidence_on_the_candidate(world):
    world["register"]["rows"]["W.4"].pop("evidence")
    row = run(world)["rows"]["W.4"]
    assert row["effective"] == "blocked"
    assert any("Pre-signing" in b["detail"] for b in row["blockers"])


def test_an_unattested_candidate_identity_blocks_every_row_that_cites_it(world):
    world["register"]["evidenceCandidates"]["current"]["shellSha256"] = "x" * 64
    world["register"]["candidate"]["shellSha256"] = "x" * 64
    ledger = run(world)
    assert ledger["evidenceCandidates"]["current"]["attested"] is False
    assert ledger["rows"]["E05"]["effective"] == "blocked"


def test_engine_convergence_is_judged_separately_from_the_studio_release(world):
    ledger = run(world)
    assert ledger["verdicts"]["engineConvergence"] == {"passed": True, "rows": {"C07": "satisfied"}}
    assert ledger["verdicts"]["studioRelease"]["promotableToF02"] is False


def test_an_unverified_candidate_blocks_promotion(world):
    world["register"]["rows"]["6.5"] = {"scope": "studio", "disposition": "satisfied",
                                       "evidence": [world["ev"]("e05.json")]}
    failed = {"declared": IDENTITY, "checks": {"engineWheel": {"passed": False, "problem": "no wheel"}}, "passed": False}
    ledger = run(world, candidate_check=failed)
    assert ledger["verdicts"]["studioRelease"]["promotableToF02"] is False
    assert ledger["exceptions"]["candidate"][0]["check"] == "engineWheel"


def test_register_errors_are_refused(world):
    world["register"]["rows"]["Z9"] = {"scope": "studio", "disposition": "satisfied"}
    with pytest.raises(f01_ledger.RegisterError):
        run(world)
    del world["register"]["rows"]["Z9"]
    world["register"]["rows"]["F01"] = {"scope": "joint", "disposition": "satisfied"}
    with pytest.raises(f01_ledger.RegisterError):
        run(world)
    del world["register"]["rows"]["F01"]
    world["register"]["rows"]["6.5"]["probes"] = ["rev3-2.6-external-execution-off"]
    with pytest.raises(f01_ledger.RegisterError):
        run(world)


def test_an_inherited_id_without_a_disposition_is_blocked(world):
    del world["register"]["rows"]["E05"]
    row = run(world)["rows"]["E05"]
    assert row["effective"] == "blocked" and row["declared"] is None


def test_the_ledger_records_the_matrix_hash_and_the_held_verdict(world):
    ledger = run(world)
    assert ledger["matrixSha256"] in f01_ledger.markdown(ledger) and "signoff" not in ledger
    assert "**held**" in f01_ledger.markdown(ledger)


# ---------------------------------------------------------------------------
# F01 probes
# ---------------------------------------------------------------------------

def shipped(tmp_path, relative, text):
    path = tmp_path / relative
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8")


def test_the_external_execution_scan_finds_debug_ports_and_automation_globals(tmp_path):
    shipped(tmp_path, "src/agent.ts", "window.__studioAgent = api;\n")
    shipped(tmp_path, "src-tauri/src/lib.rs", 'let args = "--remote-debugging-port=9222";\n#[cfg(test)]\nmod t { "devtools" }\n')
    shipped(tmp_path, "src/agent.test.mjs", "window.__test = 1;\n")
    rules = sorted(hit["rule"] for hit in f01_probes.scan(tmp_path, {
        "debug-port": r"remote-debugging", "devtools": r"\bdevtools\b",
        "automation-global": r"(window|globalThis)\s*(\.\s*__(?!TAURI)\w+|\[[^\]]+\])\s*="}))
    assert rules == ["automation-global", "debug-port"]


def test_presentation_workers_outside_the_allow_list_are_reported(tmp_path, monkeypatch):
    shipped(tmp_path, "src/viewport/a.ts", 'new Worker(new URL("./drapeMip.worker.ts", import.meta.url));\n')
    shipped(tmp_path, "src/viewport/b.ts", 'new Worker(new URL("./present.worker.ts", import.meta.url));\n')
    monkeypatch.setattr(f01_probes, "run_command", lambda command, repo: {"passed": True})
    result = f01_probes.presentation_synchronous(tmp_path)
    assert result["passed"] is False
    assert [hit["file"] for hit in result["steps"][0]["hits"]] == ["src/viewport/b.ts"]


def test_the_shipped_sources_keep_the_conditional_features_off():
    hits = f01_probes.scan(REPO, {"debug-port": r"remote-debugging|WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                                  "automation-global": r"(window|globalThis)\s*\.\s*__(?!TAURI)\w+\s*="})
    assert hits == []


# ---------------------------------------------------------------------------
# F02
# ---------------------------------------------------------------------------

def make_wheel(path: Path, tamper: bool = False) -> Path:
    members = {"forge3d/__init__.py": b"x = 1\n", "forge3d-1.53.1.dist-info/METADATA": b"Name: forge3d\nVersion: 1.53.1\n"}
    record = []
    for name, data in members.items():
        digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
        record.append(f"{name},sha256={digest},{len(data)}")
    record.append("forge3d-1.53.1.dist-info/RECORD,,")
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in members.items():
            archive.writestr(name, data + (b"#" if tamper and name.endswith(".py") else b""))
        archive.writestr("forge3d-1.53.1.dist-info/RECORD", "\n".join(record) + "\n")
    return path


def test_the_wheel_must_match_its_own_record(tmp_path):
    good = f02_release.wheel_check(make_wheel(tmp_path / "good.whl"))
    assert good["passed"] is True and good["version"] == "1.53.1"
    bad = f02_release.wheel_check(make_wheel(tmp_path / "bad.whl", tamper=True))
    assert bad["passed"] is False and "differs from RECORD" in bad["problems"][0]


def test_signatures_need_a_valid_chain_and_a_timestamp():
    signed = {"status": "Valid", "thumbprint": "AB12", "subject": "CN=Forge3D", "timestamped": True,
              "chain": {"built": True}}
    assert f02_release.judge_signature("setup.exe", signed)["passed"] is True
    assert f02_release.judge_signature("setup.exe", {**signed, "timestamped": False})["passed"] is False
    assert f02_release.judge_signature("setup.exe", {**signed, "chain": {"built": False}})["passed"] is False
    assert f02_release.judge_signature("setup.exe", {"status": "NotSigned"})["passed"] is False
    webview = {**signed, "subject": "CN=Microsoft Corporation, O=Microsoft Corporation"}
    name = "$TEMP/MicrosoftEdgeWebView2RuntimeInstaller.exe"
    assert f02_release.judge_signature(name, webview)["passed"] is True
    assert f02_release.judge_signature(name, signed)["passed"] is False


def test_a_newer_project_schema_than_the_previous_release_is_irreversible(monkeypatch):
    assert f02_release.schema_version("pub const SCHEMA_VERSION: u32 = 5;") == 5
    current = f02_release.schema_version((REPO / "crates/studio-core/src/project.rs").read_text(encoding="utf-8"))
    head = f02_release.schema_check("HEAD")
    assert head["passed"] is True and head["candidate"] == head["previous"] == current
    assert f02_release.schema_check(None)["passed"] is False


def test_archive_inventory_rejects_unexpected_and_duplicate_members_before_filtered_extraction():
    item = {"archiveMembers": ["shell.exe", "$PLUGINSDIR/utils.dll"], "files": {"shell.exe": {}}}
    listing = "Path = setup.exe\r\nType = Nsis\r\nPath = $PLUGINSDIR\\utils.dll\r\nPath = shell.exe\r\n"
    assert f02_release.matches_archive_inventory(listing, item)
    for extra in ("shell.exe", "other.exe", "$PLUGINSDIR/other.dll"):
        assert not f02_release.matches_archive_inventory(listing + "Path = " + extra, item)
    assert not f02_release.matches_archive_inventory(listing, {**item, "files": {}})
    assert not f02_release.matches_archive_inventory(listing.replace("Nsis", "zip"), item)


def rollback_fixture(tmp_path, manifest, **changes):
    root = tmp_path / "guest"
    for action in ("seed", "rehearse"):
        (root / action).mkdir(parents=True)
    seed = {"passed": True, "action": "seed", "shellSha256": changes.get("candidateShellSha256")}
    fixtures_dir = REPO / "docs/vp18-fixtures"
    fixtures = {name: sha256_file(fixtures_dir / name)
                for name in ("A.studio3d", "east.tif", "west.tif", "survey.geojson")}

    def project(exposure):
        project = json.loads((fixtures_dir / "A.studio3d").read_text(encoding="utf-8"))
        project["schemaVersion"] = 5
        project["render"].update(exposure=exposure, width=4, height=4)
        return project

    def retain(action, name, data):
        path = root / action / name
        path.write_text(json.dumps(data), encoding="utf-8")
        return sha256_file(path)

    original, copied = "rollback-project.studio3d", "rollback-project-copy.studio3d"
    pid = project(0.61)["id"]
    first, second = f"1-{pid}.autosave", f"2-{pid}.autosave"
    fixtures[original] = retain("rehearse", original, project(0.61))
    recovery = retain("seed", "candidate.autosave", dict(kind="studio3d.autosave", writtenUnixMs=1,
                      sourcePath=original, project=project(0.73)))
    crash = retain("rehearse", "crash.autosave", dict(kind="studio3d.autosave", writtenUnixMs=2,
                   sourcePath=copied, project=project(0.88)))
    copy = retain("rehearse", copied, project(0.44))
    restored = retain("rehearse", "candidate-restored.json", project(0.73))
    recovered = retain("rehearse", "crash-restored.json", project(0.88))
    seed["seed"] = {"snapshot": {"id": first, "path": first, "sourcePath": original, "projectId": pid},
                    "projectId": pid, "savedExposure": 0.61, "unsavedExposure": 0.73,
                    "candidateSchemaVersion": 5, "files": {**fixtures, first: recovery}}
    still = root / "rehearse/rollback-still.png"
    from PIL import Image
    image = Image.new("RGB", (4, 4), "black")
    image.putpixel((1, 2), (64, 128, 255))
    image.save(still)
    rehearse = {"passed": True, "action": "rehearse", "shellSha256": "p" * 64, "fixtureHashesAfter": True,
                "durableHashesAfter": fixtures, "hashesBefore": seed["seed"]["files"], "changedFixtures": [],
                "steps": [{"name": "previous-release-started"},
                          {"name": "restored-candidate-autosave", "snapshot": first, "projectSha256": restored},
                          {"name": "opened-candidate-project", "exposure": 0.61}, {"name": "edited", "exposure": 0.44},
                          {"name": "rendered", "engine": {"wheelSha256": "v" * 64}, "sha256": sha256_file(still),
                           "width": 4, "height": 4},
                          {"name": "saved-copy", "path": copied, "sha256": copy, "schemaVersion": 5},
                          {"name": "crashed", "snapshot": second, "sha256": crash, "terminated": "forge3d-studio-shell.exe"},
                          {"name": "recovered", "crashSnapshot": second, "projectSha256": recovered}],
                "fixtureHashesBefore": True,
                "rehearsal": {key: True for key in ("opened", "edited", "rendered", "savedCopy", "crashRecovered",
                                                     "candidateRecoveryRestored")}}
    for action, body in (("seed", seed), ("rehearse", rehearse)):
        (root / action / f"rollback-{action}.json").write_text(json.dumps(body))
    receipt = {
        "passed": True, "arch": "AMD64", "snapshotId": "clean", "variant": "Standard",
        "sourceFingerprint": IDENTITY["sourceFingerprint"], "candidateShellSha256": IDENTITY["shellSha256"],
        "candidateInstallerSha256": "i" * 64, "candidateWheelSha256": IDENTITY["engineWheelSha256"],
        "previousInstallerSha256": "q" * 64, "previousWheelSha256": "v" * 64,
        "steps": [{"label": "previous-first-install", "shellSha256": "p" * 64},
                  {"label": "candidate-upgrade", "shellSha256": IDENTITY["shellSha256"]},
                  {"label": "rollback-to-previous", "shellSha256": "p" * 64}],
        **{action: {"exitCode": 0, "receipt": f"{action}/rollback-{action}.json",
                    "receiptSha256": sha256_file(root / action / f"rollback-{action}.json")}
           for action in ("seed", "rehearse")},
    }
    receipt.update(changes)
    (root / "rollback-receipt.json").write_text(json.dumps(receipt))
    return root


def rollback_manifest():
    shell = {"forge3d-studio-shell.exe": {"bytes": 1, "sha256": "f" * 64}}  # signed shell, not IDENTITY's
    return {"candidate": {**IDENTITY, "installers": {"Standard": "t" * 64}},
            "files": {"Forge3D-Studio-0.1.0-Windows-x64-Standard.exe": {"product": "studio", "sha256": "i" * 64},
                      "forge3d.whl": {"product": "engine", "sha256": "e" * 64}},
            "checks": {"reextracted": {"variants": {"Standard": {"files": shell}, "Offline": {"files": shell}}}},
            "previous": {"studioInstallerSha256": "q" * 64, "engineWheelSha256": "v" * 64, "studioShellSha256": "p" * 64}}


def final_rollback(tmp_path, manifest, **changes):
    steps = [{"label": "previous-first-install", "shellSha256": "p" * 64},
             {"label": "candidate-upgrade", "shellSha256": "f" * 64},
             {"label": "rollback-to-previous", "shellSha256": "p" * 64}]
    for step, digest in zip(steps, ("q", "i", "q")):
        step.update(installerSha256=digest * 64, exitCode=0)
    return rollback_fixture(tmp_path, manifest, **{"candidateShellSha256": "f" * 64, "candidateWheelSha256": "e" * 64,
                                                   "steps": steps, **changes})


def test_the_rollback_receipt_must_restore_the_previous_release(tmp_path):
    manifest = rollback_manifest()
    assert f02_release.verify_rollback(final_rollback(tmp_path / "a", manifest), manifest)["passed"] is True
    wrong = f02_release.verify_rollback(final_rollback(tmp_path / "b", manifest, previousInstallerSha256="z" * 64),
                                        manifest)
    assert wrong["passed"] is False and any("previous qualified release" in p for p in wrong["problems"])
    unordered = f02_release.verify_rollback(final_rollback(tmp_path / "c", manifest, steps=[]), manifest)
    assert unordered["passed"] is False


@pytest.mark.parametrize("change", ["render", "wheel", "hash", "crash", "order", "blank", "size", "truncated",
                                    "blank-depth", "missing-depth"])
def test_rollback_cross_checks_the_underlying_transcript(tmp_path, change):
    manifest = rollback_manifest()
    root = final_rollback(tmp_path, manifest)
    path = root / "rollback-receipt.json"
    receipt = json.loads(path.read_text())
    inner = root / receipt["rehearse"]["receipt"]
    record = json.loads(inner.read_text())
    if change == "render":
        (root / "rehearse/rollback-still.png").write_bytes(b"other")
    elif change in ("blank-depth", "missing-depth"):
        from PIL import Image
        record["steps"][3]["stillAov"] = {"depth": True}
        if change == "blank-depth":
            Image.new("RGB", (4, 4), "black").save(root / "rehearse/rollback-still_depth.png")
    elif change in ("blank", "truncated"):
        from PIL import Image
        path_png = root / "rehearse/rollback-still.png"
        Image.new("RGB", (4, 4), "black").save(path_png)
        if change == "truncated":
            path_png.write_bytes(path_png.read_bytes()[:34])
        record["steps"][4]["sha256"] = sha256_file(path_png)
    elif change == "size":
        record["steps"][4]["width"] = 48
    elif change == "wheel":
        record["steps"][4]["engine"]["wheelSha256"] = "x" * 64
    elif change == "hash":
        record["durableHashesAfter"]["east.tif"] = "0" * 64
    elif change == "crash":
        record["steps"][-1]["crashSnapshot"] = "candidate"
    elif change == "order":
        record["steps"].reverse()
    inner.write_text(json.dumps(record))
    receipt["rehearse"]["receiptSha256"] = sha256_file(inner)
    path.write_text(json.dumps(receipt))
    assert not f02_release.verify_rollback(root, manifest)["passed"]


@pytest.mark.parametrize("change", ["saved", "copy", "seed", "crash", "restored", "recovered", "changed",
                                    "preflight", "wrong-copy", "aliased-copy", "lost-edit", "wrong-source",
                                    "wrong-project", "different-snapshot", "lost-object"])
def test_rollback_checks_raw_projects_and_recovery_files(tmp_path, change):
    manifest = rollback_manifest()
    root = final_rollback(tmp_path, manifest)
    path = root / "rollback-receipt.json"
    receipt = json.loads(path.read_text())
    inner = root / receipt["rehearse"]["receipt"]
    record = json.loads(inner.read_text())
    raw = {"saved": "rehearse/rollback-project.studio3d", "copy": "rehearse/rollback-project-copy.studio3d",
           "seed": "seed/candidate.autosave", "crash": "rehearse/crash.autosave",
           "restored": "rehearse/candidate-restored.json", "recovered": "rehearse/crash-restored.json"}
    if change in raw:
        (root / raw[change]).unlink()
    elif change == "changed":
        record["changedFixtures"] = ["west.tif"]
    elif change == "preflight":
        record["hashesBefore"]["west.tif"] = "0" * 64
    elif change == "aliased-copy":
        record["steps"][5]["path"] = "rollback-project.studio3d"
    else:
        name, step, field = {
            "wrong-copy": ("copy", 5, "sha256"), "wrong-source": ("crash", 6, "sha256"),
            "lost-edit": ("recovered", 7, "projectSha256"), "wrong-project": ("restored", 1, "projectSha256"),
            "different-snapshot": ("crash", 6, "sha256"), "lost-object": ("recovered", 7, "projectSha256"),
        }[change]
        changed = root / raw[name]
        data = json.loads(changed.read_text(encoding="utf-8"))
        if change in ("wrong-copy", "lost-edit"):
            data["render"]["exposure"] = 0.61
        elif change == "wrong-source":
            data["sourcePath"] = "rollback-project.studio3d"
        elif change == "different-snapshot":
            data["writtenUnixMs"] = 3
        elif change == "lost-object":
            data["scene"]["objects"].pop()
        else:
            data["id"] = "other-project"
        changed.write_text(json.dumps(data), encoding="utf-8")
        record["steps"][step][field] = sha256_file(changed)
    inner.write_text(json.dumps(record))
    receipt["rehearse"]["receiptSha256"] = sha256_file(inner)
    path.write_text(json.dumps(receipt))
    assert not f02_release.verify_rollback(root, manifest)["passed"]


def test_rollback_rejects_mismatched_installer_step_and_missing_before_hashes(tmp_path):
    manifest = rollback_manifest()
    root = final_rollback(tmp_path, manifest)
    path = root / "rollback-receipt.json"
    receipt = json.loads(path.read_text())
    receipt["steps"][1]["installerSha256"] = "q" * 64
    inner = root / receipt["rehearse"]["receipt"]
    record = json.loads(inner.read_text())
    del record["fixtureHashesBefore"]
    del record["fixtureHashesAfter"]
    inner.write_text(json.dumps(record))
    receipt["rehearse"]["receiptSha256"] = sha256_file(inner)
    path.write_text(json.dumps(receipt))
    problems = f02_release.verify_rollback(root, manifest)["problems"]
    assert any("candidate-upgrade" in problem for problem in problems)
    assert any("before launch" in problem for problem in problems)
    assert "No post-recovery fixture comparison" in problems
    assert "Fixture hashes changed" not in problems


def test_the_rollback_rehearsal_runs_on_the_final_signed_bytes_not_the_presigning_candidate(tmp_path):
    manifest = rollback_manifest()
    presigning = f02_release.verify_rollback(rollback_fixture(tmp_path / "f01", manifest, candidateInstallerSha256="t" * 64),
                                            manifest)
    assert presigning["passed"] is False
    assert {"Not the final deliverable shell", "Not the final deliverable wheel", "Not a final deliverable installer",
            "The upgrade did not install the final shell"} <= set(presigning["problems"])


def decision_inputs(tmp_path, *, promotable: bool, signed: bool, final: bool = True, rights: bool = True,
                    hosted: bool = True):
    handoff = {"candidate": {**IDENTITY, "installers": {}}, "candidateVerified": True,
               "studioRelease": {"promotableToF02": promotable}, "engineConvergence": {"passed": True}}
    artifact = tmp_path / "setup.exe"
    artifact.write_bytes(b"installer")
    passed = {"passed": True}
    manifest = {"candidate": handoff["candidate"],
                "files": {"setup.exe": {"product": "studio", "path": str(artifact), "sha256": sha256_file(artifact)}},
                "versions": {"studio": "0.1.0", "engine": "1.53.1"},
                "checks": {"installersTested": passed, "wheelTested": passed, "reextracted": passed,
                           "checksumsRegenerated": passed,
                           "redistributionRights": {"products": {"studio": {"passed": rights},
                                                                 "engine": {"passed": rights}}}}}
    names = ("handoff", "manifest", "signatures", "rollback", "final", "hosting")
    paths = {name: tmp_path / f"{name}.json" for name in names}
    paths["handoff"].write_text(json.dumps(handoff))
    manifest["f01HandoffSha256"] = sha256_file(paths["handoff"])
    paths["manifest"].write_text(json.dumps(manifest))
    digest = sha256_file(paths["manifest"])
    signer = [["AB12", "CN=Forge3D"]]
    paths["signatures"].write_text(json.dumps({"manifestSha256": digest, "products": {
        "studio": {"passed": signed, "signers": signer}, "engine": {"passed": signed, "signers": signer}}}))
    paths["hosting"].write_text(json.dumps({"manifestSha256": digest, "passed": hosted}))
    paths["rollback"].write_text(json.dumps({"manifestSha256": digest, "passed": True}))
    paths["final"].write_text(json.dumps({"manifestSha256": digest, "products": {
        "studio": {"passed": final}, "engine": {"passed": final}}}))
    return paths, artifact


def decide(paths, out, decision, product="studio", final=True):
    args = ["decide", "--product", product, "--decision", decision, "--owner", "Release Owner",
            "--limitations", "Reference host only", "--rollback-trigger", "Recovery loss",
            "--f01-handoff", str(paths["handoff"]), "--manifest", str(paths["manifest"]),
            "--signatures", str(paths["signatures"]), "--rollback", str(paths["rollback"]),
            "--hosting", str(paths["hosting"]), "--out", str(out)]
    return f02_release.main(args + (["--final-checks", str(paths["final"])] if final else []))


def test_go_needs_installation_and_render_reruns_on_the_final_bytes(tmp_path):
    paths, _ = decision_inputs(tmp_path, promotable=True, signed=True, final=False)
    assert decide(paths, tmp_path / "failed", "go") == 1
    assert decide(paths, tmp_path / "absent", "go", final=False) == 1
    assert decide(paths, tmp_path / "held", "hold", final=False) == 0
    held = json.loads((tmp_path / "held" / "decision-studio.json").read_text())
    assert held["unmetGates"] == ["final-deliverable-checks"]
    assert held["closure"]["6.8"]["closed"] is False and held["closure"]["W.4"]["closed"] is False


def final_manifest(tmp_path):
    files = {}
    for edition, digest in (("Standard", "a" * 64), ("Offline", "b" * 64)):
        files[f"Forge3D-Studio-0.1.0-Windows-x64-{edition}.exe"] = {"product": "studio", "path": "x", "sha256": digest}
    wheel = wheel_with(tmp_path / "forge3d-1.53.1-cp310-abi3-win_amd64.whl", sign(unsigned_pe()))
    files[wheel.name] = {"product": "engine", "path": str(wheel), "sha256": sha256_file(wheel)}
    shell = {"forge3d-studio-shell.exe": {"bytes": 1, "sha256": "s" * 64}}
    return {"files": files, "candidate": {"sourceFingerprint": "c" * 64},
            "checks": {"reextracted": {"variants": {"Standard": {"files": shell},
                                                                    "Offline": {"files": shell}}}}}


def receipt(tmp_path, name, body):
    path = tmp_path / name
    path.write_text(json.dumps(body))
    return path


def render_body(tmp_path, manifest, **changes):
    from PIL import Image

    wheel = next(entry for entry in manifest["files"].values() if entry["product"] == "engine")
    still = tmp_path / "renders" / "still.png"
    still.parent.mkdir(exist_ok=True)
    image = Image.new("RGB", (16, 16))
    image.putpixel((1, 1), (255, 255, 255))
    image.save(still)
    receipt(tmp_path, "probe.json", {"available": True, "readiness": "verified", "software": False,
            "identity": {"packageVersion": "1.53.1", "wheelSha256": wheel["sha256"],
                         "nativeExtensionSha256": hashlib.sha256(sign(unsigned_pe())).hexdigest(),
                         "adapter": "unit test"}})
    body = {"passed": True, "shellSha256": "s" * 64, "engineWheelSha256": wheel["sha256"],
            "engineInstall": {"wheelSha256": wheel["sha256"], "version": "1.53.1",
                              "nativeFiles": {"forge3d/_forge3d.pyd": hashlib.sha256(sign(unsigned_pe())).hexdigest()}},
            "adapter": "unit test", "outputs": [{"path": "renders/still.png", "width": 16, "height": 16,
               "bytes": still.stat().st_size, "sha256": sha256_file(still)}]}
    body.update(changes)
    return body


def clean_install(tmp_path, manifest, scenario):
    """Issue a synthetic E04 packet, installer and desktop transcript for the unit test."""
    directory = tmp_path / scenario
    directory.mkdir()
    shell, variant = "s" * 64, "Offline" if scenario == "isolated-offline" else "Standard"
    wheel = next(item for item in manifest["files"].values() if item["product"] == "engine")
    standard, offline = "a" * 64, "b" * 64
    step = {"label": scenario, "exitCode": 0, "shellSha256": shell, "webView2": "1.2",
            "installerSha256": offline if variant == "Offline" else standard}
    trace = directory / "network1.etl"
    trace.write_bytes(b"test packet capture")
    net = {"capture": "pktmon", "trace": trace.name, "sha256": sha256_file(trace),
           "packetTraces": {trace.name: sha256_file(trace)}, "external": [], "blockedCanaryObserved": True,
           "blocked": scenario != "online-standard"}
    desk = {"passed": True, "action": "empty", "shellSha256": shell, "empty": True,
            "emptyProject": {"starter": "empty", "terrainObjects": 0}}
    body = {"passed": True, "scenario": scenario, "snapshotId": "unit-test", "arch": "AMD64",
            "webView2Before": "1.2" if scenario == "offline-standard" else None,
            "sourceFingerprint": manifest["candidate"]["sourceFingerprint"], "shellSha256": shell,
            "standardSha256": standard, "offlineSha256": offline, "steps": [step], "desktop": desk, "network": net}
    if variant == "Offline":
        native = f02_release.wheel_natives(Path(wheel["path"]))["forge3d/_forge3d.pyd"]
        local = {"python": r"C:\test\python.exe", "pythonSha256": "1" * 64, "wheelRoot": r"C:\test\installed",
                 "wheelSha256": wheel["sha256"]}
        body["localEngine"] = local
        identity = {"nativeExtensionPath": local["wheelRoot"] + r"\forge3d\_forge3d.pyd",
                    "nativeExtensionSha256": native, "pythonExecutable": local["python"],
                    "pythonExecutableSha256": local["pythonSha256"], "packageVersion": "1.53.1",
                    "adapter": "Microsoft Basic Render Driver", "backend": "Dx12", "c07NativeMatch": True}
        desk.update(action="all-starters", initialEngine={"wheelSha256": wheel["sha256"], "identity": identity,
                    "available": False, "readiness": "incompatible"}, starters=[],
                    previewGeometry={"grid": {"lines": 2, "labels": 2}, "vector": {"lines": 3}})
        pins = json.loads((REPO / "scripts/phase-f/f02_licenses.json").read_text())["starterData"]
        sets = {
            "bryce": ("Bryce_Canyon_1024.tif", "Bryce_Canyon_naip.tif"),
            "swiss": ("switzerland_dem.tif",),
            "swiss-landcover": ("switzerland_dem.tif", "switzerland_land_cover.tif"),
            "luxembourg-rail": ("luxembourg_dem.tif", "luxembourg_rail.gpkg"),
            "fuji-labels": ("Mount_Fuji_30m.tif", "Mount_Fuji_places.gpkg"),
        }
        for index, (scene, names) in enumerate(sets.items(), 1):
            assets = [{"path": "C:/profile/starter-data/v1/" + pin["sha256"] + "/" + key,
                       "sha256": pin["sha256"], "kind": "dem" if Path(key).name == names[0] else "layer"}
                      for key, pin in pins.items() if Path(key).name in names]
            desk["starters"].append({"id": scene, "reopenedAfterRestart": True, "assets": assets,
                                     "assetPaths": [a["path"] for a in assets], "projectId": str(index),
                                     "projectSha256": str(index) * 64, "terrainIds": [str(index)]})
    (directory / scenario).mkdir()
    receipt(directory, scenario + "/desktop-receipt.json", desk)
    receipt(directory, scenario + "-install.json", step)
    receipt(directory, "lane-exit.json", {"id": "f02-" + scenario, "exitCode": 0})
    return receipt(directory, "vm-receipt.json", body)


@pytest.mark.parametrize("damage", ["missing-desktop", "different-install", "packet", "wrong-source", "missing-step",
                                    "skipped-reopen", "wrong-native", "wrong-asset", "wrong-interpreter", "no-grid"])
def test_final_install_rechecks_the_guest_run(tmp_path, damage):
    manifest = final_manifest(tmp_path)
    standard = clean_install(tmp_path, manifest, "offline-standard")
    offline = clean_install(tmp_path, manifest, "isolated-offline")
    render = receipt(tmp_path, "render.json", render_body(tmp_path, manifest))
    before = f02_release.final_deliverable_checks(manifest, [standard, offline], [render])
    assert before["products"]["studio"]["passed"]
    raw = json.loads(offline.read_text())
    desktop = raw["desktop"]
    second = offline.parent / "isolated-offline/desktop-receipt.json"
    if damage == "missing-desktop":
        second.unlink()
    elif damage == "different-install":
        receipt(offline.parent, "isolated-offline-install.json", {**raw["steps"][0], "installerSha256": "e" * 64})
    elif damage == "packet":
        (offline.parent / "network1.etl").write_bytes(b"changed")
    elif damage == "wrong-source":
        raw["sourceFingerprint"] = "e" * 64
    elif damage == "missing-step":
        raw["steps"] = []
    elif damage == "skipped-reopen":
        desktop["starters"][0]["reopenedAfterRestart"] = False
    elif damage == "wrong-native":
        desktop["initialEngine"]["identity"]["nativeExtensionSha256"] = "e" * 64
    elif damage == "wrong-asset":
        desktop["starters"][0]["assets"][0]["sha256"] = "e" * 64
    elif damage == "wrong-interpreter":
        raw["localEngine"]["pythonSha256"] = "e" * 64
    elif damage == "no-grid":
        desktop["previewGeometry"]["grid"]["lines"] = 0
    if second.exists():
        second.write_text(json.dumps(desktop))
    offline.write_text(json.dumps(raw))
    result = f02_release.final_deliverable_checks(manifest, [standard, offline], [render])
    assert result["products"]["engine"]["passed"] and not result["products"]["studio"]["passed"]
    assert result["installLanes"]["Offline"] == [] and result["receipts"][1]["problems"]


@pytest.mark.parametrize("damage", ["not-a-png", "solid", "dimension", "different-probe", "software"])
def test_even_a_rehashed_invalid_render_fails(tmp_path, damage):
    from PIL import Image

    manifest = final_manifest(tmp_path)
    body = render_body(tmp_path, manifest)
    item = body["outputs"][0]
    image = tmp_path / item["path"]
    if damage == "not-a-png":
        image.write_bytes(b"\x89PNG\r\n\x1a\nincomplete")
    elif damage == "solid":
        Image.new("RGB", (item["width"], item["height"])).save(image)
    elif damage == "dimension":
        item["width"] += 1
    else:
        probe = json.loads((tmp_path / "probe.json").read_text())
        if damage == "different-probe":
            probe["identity"]["wheelSha256"] = "b" * 64
        else:
            probe["software"] = True
        receipt(tmp_path, "probe.json", probe)
    item.update(bytes=image.stat().st_size, sha256=sha256_file(image))
    result = f02_release.render_receipt_check(receipt(tmp_path, "render.json", body),
                                              "s" * 64, f02_release.files_of(manifest, "engine"))
    assert not result["passed"] and result["problems"]


def test_final_reruns_must_cite_the_exact_deliverable_bytes(tmp_path):
    manifest = final_manifest(tmp_path)
    base = {"passed": True, "shellSha256": "s" * 64, "standardSha256": "a" * 64, "offlineSha256": "b" * 64}
    standard = clean_install(tmp_path, manifest, "online-standard")
    offline = clean_install(tmp_path, manifest, "isolated-offline")
    render = receipt(tmp_path, "render.json", render_body(tmp_path, manifest))
    ok = f02_release.final_deliverable_checks(manifest, [standard, offline], [render])
    assert ok["problems"] == [] and ok["products"]["studio"]["passed"] and ok["products"]["engine"]["passed"]
    unsigned = receipt(tmp_path, "old.json", {**base, "scenario": "isolated-offline", "offlineSha256": "u" * 64})
    stale = f02_release.final_deliverable_checks(manifest, [standard, unsigned], [render])
    assert stale["products"]["studio"]["passed"] is False and "Offline" in stale["problems"][0]
    old_wheel = receipt(tmp_path, "r2.json", render_body(tmp_path, manifest, engineWheelSha256="v" * 64))
    norender = f02_release.final_deliverable_checks(manifest, [standard, offline], [old_wheel])
    assert norender["products"]["engine"]["passed"] is False and norender["products"]["studio"]["passed"] is False


def test_an_engine_render_needs_the_final_wheel_installed_and_real_outputs(tmp_path):
    manifest = final_manifest(tmp_path)
    shell, wheels = "s" * 64, f02_release.files_of(manifest, "engine")

    def check(name, **changes):
        return f02_release.render_receipt_check(receipt(tmp_path, name, render_body(tmp_path, manifest, **changes)),
                                                shell, wheels)

    assert check("ok.json")["passed"] is True
    assert check("no-install.json", engineInstall=None)["passed"] is False
    other_native = {"wheelSha256": render_body(tmp_path, manifest)["engineWheelSha256"], "version": "1.53.1",
                    "nativeFiles": {"forge3d/_forge3d.pyd": hashlib.sha256(unsigned_pe()).hexdigest()}}
    assert check("unsigned-native.json", engineInstall=other_native)["passed"] is False
    assert check("old-version.json", engineInstall={**other_native, "nativeFiles": render_body(
        tmp_path, manifest)["engineInstall"]["nativeFiles"], "version": "1.53.0"})["passed"] is False
    fake = check("fake-hash.json", outputs=[{"path": "renders/still.png", "bytes": 23, "sha256": "p" * 64}])
    assert fake["passed"] is False and "does not match" in fake["problems"][0]
    assert check("missing.json", outputs=[{"path": "renders/none.png", "bytes": 1, "sha256": "0" * 64}])["passed"] is False
    assert check("outside.json", outputs=[{"path": "../x.png", "bytes": 1, "sha256": "0" * 64}])["passed"] is False
    assert check("empty.json", outputs=[])["passed"] is False
    assert check("wrong-shell.json", shellSha256="t" * 64)["passed"] is False


def test_a_hold_also_records_limitations_and_a_rollback_trigger(tmp_path):
    paths, _ = decision_inputs(tmp_path, promotable=False, signed=False)
    base = ["decide", "--product", "studio", "--decision", "hold", "--owner", "Release Owner",
            "--f01-handoff", str(paths["handoff"]), "--manifest", str(paths["manifest"])]
    with pytest.raises(SystemExit):
        f02_release.main(base + ["--out", str(tmp_path / "a")])
    assert f02_release.main(base + ["--limitations", " ", "--rollback-trigger", "Recovery loss",
                                    "--out", str(tmp_path / "b")]) == 1
    assert f02_release.main(base + ["--limitations", "Reference host only", "--rollback-trigger", " ",
                                    "--out", str(tmp_path / "c")]) == 1
    assert not any((tmp_path / d / "decision-studio.json").exists() for d in "abc")
    assert f02_release.main(base + ["--limitations", "Reference host only", "--rollback-trigger", "Recovery loss",
                                    "--out", str(tmp_path / "d")]) == 0
    record = json.loads((tmp_path / "d" / "decision-studio.json").read_text())
    assert record["limitations"] == ["Reference host only"] and record["rollbackTrigger"] == "Recovery loss"


def test_go_needs_redistribution_rights_and_studio_hosting(tmp_path):
    for sub in ("r", "h"):
        (tmp_path / sub).mkdir()
    paths, _ = decision_inputs(tmp_path / "r", promotable=True, signed=True, rights=False)
    assert decide(paths, tmp_path / "r" / "go", "go") == 1
    assert decide(paths, tmp_path / "r" / "engine", "go", product="engine") == 1
    paths, _ = decision_inputs(tmp_path / "h", promotable=True, signed=True, hosted=False)
    assert decide(paths, tmp_path / "h" / "go", "go") == 1
    assert decide(paths, tmp_path / "h" / "hold", "hold") == 0
    held = json.loads((tmp_path / "h" / "hold" / "decision-studio.json").read_text())
    assert held["unmetGates"] == ["hosting-availability"] and held["closure"]["W.4"]["closed"] is False
    # The engine wheel is not hosted by Studio, so hosting does not gate the engine.
    assert decide(paths, tmp_path / "h" / "engine", "go", product="engine") == 0
    engine = json.loads((tmp_path / "h" / "engine" / "decision-engine.json").read_text())
    assert "hosting-availability" not in engine["gates"] and engine["closure"]["W.4"]["closed"] is True


def test_a_decision_records_the_release_version_and_signer(tmp_path):
    paths, _ = decision_inputs(tmp_path, promotable=True, signed=True)
    assert decide(paths, tmp_path / "out", "go") == 0
    record = json.loads((tmp_path / "out" / "decision-studio.json").read_text())
    assert record["version"] == "0.1.0" and record["signer"] == [["AB12", "CN=Forge3D"]]


def test_go_is_refused_while_any_gate_is_unmet(tmp_path):
    paths, _ = decision_inputs(tmp_path, promotable=True, signed=False)
    assert decide(paths, tmp_path / "out", "go") == 1
    assert not (tmp_path / "out" / "decision-studio.json").exists()


def test_go_is_recorded_once_with_hashes_owner_and_closure(tmp_path):
    paths, _ = decision_inputs(tmp_path, promotable=True, signed=True)
    assert decide(paths, tmp_path / "out", "go") == 0
    record = json.loads((tmp_path / "out" / "decision-studio.json").read_text())
    assert record["owner"] == "Release Owner" and record["unmetGates"] == []
    assert record["closure"]["W.4"]["closed"] and record["closure"]["6.8"]["closed"]
    assert record["testedHashes"] == {"setup.exe": hashlib.sha256(b"installer").hexdigest()}
    assert "No upload" in record["publication"]
    assert decide(paths, tmp_path / "out", "hold") == 2


def test_changed_artifact_bytes_invalidate_a_go(tmp_path):
    paths, artifact = decision_inputs(tmp_path, promotable=True, signed=True)
    artifact.write_bytes(b"rebuilt installer")
    assert decide(paths, tmp_path / "out", "go") == 1


def test_a_hold_records_the_unmet_gates_and_engine_promotion_is_separate(tmp_path):
    paths, _ = decision_inputs(tmp_path, promotable=False, signed=True)
    assert decide(paths, tmp_path / "studio", "hold") == 0
    held = json.loads((tmp_path / "studio" / "decision-studio.json").read_text())
    assert held["unmetGates"] == ["f01-handoff"] and held["closure"]["W.4"]["closed"] is False
    assert decide(paths, tmp_path / "engine", "go", product="engine") == 0


def test_github_allows_only_unsigned_first_party_studio_payloads():
    files = {f"x-{edition}.exe": {"product": "studio", "sha256": edition}
             for edition in ("Standard", "Offline")}
    variants = {edition: {"files": {"forge3d-studio-shell.exe": {"sha256": "shell"}}}
                for edition in ("Standard", "Offline")}
    variants["Offline"]["files"]["MicrosoftEdgeWebView2.exe"] = {"sha256": "ms"}
    manifest = {"files": files, "checks": {"reextracted": {"variants": variants}}}
    rows = [{"file": n, "sha256": f["sha256"]} for n, f in files.items()]
    rows += [{"file": f"{edition}/{n}", "sha256": f["sha256"]}
             for edition, variant in variants.items() for n, f in variant["files"].items()]
    for r in rows:
        ms = r["sha256"] == "ms"
        r.update(product="studio", thirdParty=ms, status="Valid" if ms else "NotSigned", passed=ms)
    def passed():
        return f02_release.signature_policy(manifest, rows, "studio")["passed"]
    assert not passed()
    manifest["studioDistribution"] = "github"
    assert passed()
    rows[0]["status"] = "HashMismatch"
    assert not passed()
    rows[0]["status"] = "NotSigned"
    rows[-1].update(status="NotSigned", passed=False)
    assert not passed()
    rows.pop()
    assert not passed()


def test_credits_are_read_from_verified_bundle_only(tmp_path):
    js = tmp_path / "index.js"
    js.write_text("uncredited")
    inventory = {js.name: sha256_file(js)}
    (tmp_path / "credits.tsx").write_text("OpenStreetMap")
    assert "OpenStreetMap" not in f02_release.licenses.packaged_ui(tmp_path, inventory)
    js.write_text("OpenStreetMap")
    with pytest.raises(ValueError):
        f02_release.licenses.packaged_ui(tmp_path, inventory)
    assert "OpenStreetMap" in f02_release.licenses.packaged_ui(tmp_path, {js.name: sha256_file(js)})


def test_session_test_filter_matching_nothing_is_a_failure(monkeypatch, tmp_path):
    monkeypatch.setattr(f01_probes, "run_command", lambda *args: {"passed": True, "outputTail": "0 passed"})
    assert not f01_probes.session_sequencing(tmp_path)["passed"]


def test_handoff_cannot_be_substituted_after_manifest(tmp_path):
    paths, _ = decision_inputs(tmp_path, promotable=True, signed=True)
    paths["handoff"].write_text(paths["handoff"].read_text() + "\n")
    assert decide(paths, tmp_path / "out", "go") == 1


def test_the_previous_release_file_names_the_rollback_baseline():
    previous = json.loads((REPO / "scripts/phase-f/f02_previous_release.json").read_text(encoding="utf-8"))
    assert all(len(previous[key]) == 64 for key in ("studioInstallerSha256", "engineWheelSha256"))
    assert f02_release.schema_check(previous["source"])["passed"] is (previous["source"] is not None)


def test_no_approval_paperwork_is_required():
    assert not any("approv" in check for checks in F02_CHECKS.values() for check in checks)
    assert not any("approv" in gate for gates in f02_release.CLOSURE.values() for gate in gates)


# ---------------------------------------------------------------------------
# Redistribution rights and hosting
# ---------------------------------------------------------------------------

import sqlite3  # noqa: E402

import licenses  # noqa: E402

ALLOWED = {"MIT", "Apache-2.0", "Zlib", "Unicode-3.0", "ODbL-1.0", "OFL-1.1"}


@pytest.mark.parametrize("expression, ok", [
    ("MIT", True), ("MIT OR Apache-2.0", True), ("MIT/Apache-2.0", True), ("GPL-3.0 OR MIT", True),
    ("(MIT OR Apache-2.0) AND Unicode-3.0", True), ("Apache-2.0 WITH LLVM-exception", True),
    ("GPL-3.0", False), ("MIT AND GPL-3.0", False), ("LGPL-2.1 OR GPL-2.0", False), ("", False), (None, False),
    ("MIT OR", False), ("(MIT", False), ("MIT Apache-2.0", False),
])
def test_license_expressions_must_be_satisfiable_from_the_permitted_list(expression, ok):
    assert licenses.permitted(expression, ALLOWED) is ok


def osm_package(path: Path, column: str = "osm_id") -> Path:
    connection = sqlite3.connect(path)
    connection.execute("create table gpkg_contents (table_name text)")
    connection.execute("insert into gpkg_contents values ('rail')")
    connection.execute(f"create table rail (fid integer, {column} text)")
    connection.commit()
    connection.close()
    return path


def test_every_shipped_file_needs_a_sourced_permitted_license_and_its_attribution(tmp_path):
    rail = osm_package(tmp_path / "rail.gpkg")
    register = {"attributionRequired": ["ODbL-1.0"], "starterData": {
        "assets/gpkg/rail.gpkg": {"sha256": "r" * 64, "source": "OpenStreetMap", "license": "ODbL-1.0",
                                  "attribution": "© OpenStreetMap contributors", "evidence": "osm_id"},
        "assets/tif/dem.tif": {"sha256": "d" * 64, "source": None, "license": None}},
        "binaries": {"uninstall.exe": {"source": "NSIS", "license": "Zlib"}}}
    payload = {"assets/gpkg/rail.gpkg": {"sha256": "r" * 64, "path": str(rail)},
               "assets/tif/dem.tif": {"sha256": "d" * 64, "path": "x"},
               "uninstall.exe": {"sha256": "u" * 64, "path": "x"},
               "mystery.dll": {"sha256": "m" * 64, "path": "x"}}
    shown = licenses.data_and_binaries(register, ALLOWED, payload, "About: © OpenStreetMap contributors")
    result = {item["item"]: item for item in shown}
    assert result["assets/gpkg/rail.gpkg"]["passed"] and result["uninstall.exe"]["passed"]
    assert result["assets/tif/dem.tif"]["problems"][:2] == [
        "Source unknown", "License None is unknown or not permitted for redistribution"]
    assert result["mystery.dll"]["problem"] == "No register entry for this shipped file"
    hidden = {item["item"]: item for item in licenses.data_and_binaries(register, ALLOWED, payload, "About")}
    assert "does not show the required attribution" in hidden["assets/gpkg/rail.gpkg"]["problems"][0]
    payload["assets/gpkg/rail.gpkg"]["sha256"] = "z" * 64
    moved = {item["item"]: item for item in licenses.data_and_binaries(register, ALLOWED, payload, "© OpenStreetMap contributors")}
    assert "Starter data must be pinned to the shipped hash" in moved["assets/gpkg/rail.gpkg"]["problems"]
    payload["assets/gpkg/rail.gpkg"] = {"sha256": "r" * 64, "path": str(osm_package(tmp_path / "x.gpkg", "id"))}
    not_osm = {item["item"]: item for item in licenses.data_and_binaries(register, ALLOWED, payload, "© OpenStreetMap contributors")}
    assert "no osm_id columns" in not_osm["assets/gpkg/rail.gpkg"]["problems"][0]


def test_linked_crates_are_read_from_cargo_metadata_without_build_or_dev_dependencies(tmp_path):
    def package(name, license_id):
        return {"id": name, "name": name, "version": "1.0.0", "license": license_id}

    def edge(target, kind):
        return {"pkg": target, "dep_kinds": [{"kind": kind}]}

    metadata = {"packages": [package("forge3d-studio-shell", "Apache-2.0 OR MIT"), package("serde", "MIT OR Apache-2.0"),
                             package("gpl-build-tool", "GPL-3.0"), package("gpl-test-tool", "GPL-3.0")],
                "resolve": {"nodes": [
                    {"id": "forge3d-studio-shell", "deps": [edge("serde", None), edge("gpl-build-tool", "build"),
                                                            edge("gpl-test-tool", "dev")]},
                    {"id": "serde", "deps": []}, {"id": "gpl-build-tool", "deps": []}, {"id": "gpl-test-tool", "deps": []}]}}
    rows = licenses.cargo_rows(tmp_path, ALLOWED, metadata)
    assert [row["item"] for row in rows] == ["cargo:forge3d-studio-shell@1.0.0", "cargo:serde@1.0.0"]
    assert all(row["passed"] for row in rows)
    metadata["resolve"]["nodes"][1]["deps"] = [edge("gpl-build-tool", None)]
    assert not all(row["passed"] for row in licenses.cargo_rows(tmp_path, ALLOWED, metadata))


def test_the_engine_wheel_needs_a_license_and_notices_for_each_font(tmp_path):
    font = b"font bytes"
    def build(notices, metadata="Classifier: License :: OSI Approved :: MIT License\n"):
        path = tmp_path / f"w{len(list(tmp_path.iterdir()))}.whl"
        with zipfile.ZipFile(path, "w") as archive:
            archive.writestr("forge3d-1.53.1.dist-info/METADATA", metadata)
            archive.writestr("forge3d-1.53.1.dist-info/licenses/LICENSE", "MIT")
            archive.writestr("forge3d/data/fonts/Noto.ttf", font)
            archive.writestr("forge3d/data/fonts/OFL-1.1.txt", "OFL")
            archive.writestr("forge3d/data/fonts/FONT-NOTICES.json", json.dumps(notices))
        return path
    good = {"license": "SIL Open Font License 1.1", "license_file": "OFL-1.1.txt", "fonts": {
        "Noto.ttf": {"copyright_notice": "Copyright Noto", "sha256": hashlib.sha256(font).hexdigest()}}}
    assert all(row["passed"] for row in licenses.wheel_rows(build(good), ALLOWED))
    assert not all(row["passed"] for row in licenses.wheel_rows(build({**good, "fonts": {}}), ALLOWED))
    assert not licenses.wheel_rows(build(good, metadata="Name: forge3d\n"), ALLOWED)[0]["passed"]


def test_the_license_register_covers_every_starter_file_pinned_in_the_shell():
    register = json.loads((REPO / "scripts/phase-f/f02_licenses.json").read_text(encoding="utf-8"))
    downloads = f02_release.starter_downloads()
    assert {item["relative"]: item["sha256"] for item in downloads} == {
        name: entry["sha256"] for name, entry in register["starterData"].items()}
    assert set(register["attributionRequired"]) <= set(register["permitted"])


def test_hosting_must_serve_every_pinned_starter_file_with_its_bytes():
    downloads = f02_release.starter_downloads()
    assert len(downloads) == 8 and all(item["url"].startswith("https://") for item in downloads)
    assert all(f"/{item['relative']}" in item["url"] for item in downloads)
    served = {item["url"]: {"status": 200, "bytes": item["bytes"], "sha256": item["sha256"]} for item in downloads}
    assert f02_release.hosting_check(downloads, lambda url, limit: served[url])["passed"] is True
    first = downloads[0]["url"]
    served[first] = {"status": 404, "bytes": 0, "problem": "HTTP Error 404"}
    result = f02_release.hosting_check(downloads, lambda url, limit: served[url])
    assert result["passed"] is False and result["unavailable"] == [downloads[0]["relative"]]


# ---------------------------------------------------------------------------
# Signed deliverables versus their tested originals
# ---------------------------------------------------------------------------

import struct  # noqa: E402

import authenticode  # noqa: E402

PE_OFFSET, OPTIONAL = 0x40, 0x40 + 24
SECURITY_ENTRY = OPTIONAL + 112 + 4 * 8


def unsigned_pe(body: bytes = b"code" * 50, extra: int = 3) -> bytes:
    """A minimal PE32+ image whose length is deliberately not a multiple of eight."""
    image = bytearray(OPTIONAL + 240)
    image[:2] = b"MZ"
    struct.pack_into("<I", image, 0x3C, PE_OFFSET)
    image[PE_OFFSET:PE_OFFSET + 4] = b"PE\0\0"
    struct.pack_into("<H", image, PE_OFFSET + 20, 240)
    struct.pack_into("<H", image, OPTIONAL, 0x20B)
    struct.pack_into("<I", image, OPTIONAL + 108, 16)
    return bytes(image) + body + b"\x01" * extra


def sign(image: bytes, certificate: bytes = b"PKCS7" * 40) -> bytes:
    """Do what signtool does: pad to eight bytes, append the table, point the entry at it, set a checksum."""
    padded = image + b"\0" * (-len(image) % 8)
    signed = bytearray(padded + certificate)
    struct.pack_into("<II", signed, SECURITY_ENTRY, len(padded), len(certificate))
    struct.pack_into("<I", signed, OPTIONAL + 64, 0x1234ABCD)
    return bytes(signed)


def test_a_signature_is_the_only_accepted_difference_in_a_pe():
    tested = unsigned_pe()
    signed = sign(tested)
    assert authenticode.layout(signed).signed and not authenticode.layout(tested).signed
    assert authenticode.equivalent(tested, tested)["relation"] == "identical"
    accepted = authenticode.equivalent(tested, signed)
    assert accepted == {"relation": "signed", "passed": True, "padding": 5}
    changed = bytearray(signed)
    changed[OPTIONAL + 300] ^= 1
    assert authenticode.equivalent(tested, bytes(changed))["passed"] is False
    assert authenticode.equivalent(tested, sign(unsigned_pe(extra=4)))["passed"] is False
    nonzero_padding = bytearray(signed)
    nonzero_padding[len(tested)] = 7
    assert authenticode.equivalent(tested, bytes(nonzero_padding))["passed"] is False
    assert authenticode.equivalent(signed, tested)["passed"] is False  # removing a signature is a change
    assert authenticode.equivalent(b"not a pe", b"also not")["passed"] is False


def test_installer_members_may_differ_from_the_record_only_by_a_signature(tmp_path):
    tested_root = tmp_path / "tested"
    tested_root.mkdir()
    (tested_root / "forge3d-studio-shell.exe").write_bytes(unsigned_pe())
    record = {"bytes": len(unsigned_pe()), "sha256": hashlib.sha256(unsigned_pe()).hexdigest()}
    final = tmp_path / "final.exe"
    final.write_bytes(sign(unsigned_pe()))
    row = f02_release.member_identity("forge3d-studio-shell.exe", final, record, tested_root)
    assert row["relation"] == "signed" and row["passed"] is True
    assert f02_release.member_identity("forge3d-studio-shell.exe", final, record, None)["passed"] is False
    final.write_bytes(sign(unsigned_pe(body=b"edit" * 50)))
    assert f02_release.member_identity("forge3d-studio-shell.exe", final, record, tested_root)["passed"] is False
    (tested_root / "forge3d-studio-shell.exe").write_bytes(b"swapped")
    assert f02_release.member_identity("forge3d-studio-shell.exe", final, record, tested_root)["passed"] is False


def wheel_with(path: Path, native: bytes, extra: bytes = b"x = 1\n") -> Path:
    members = {"forge3d/__init__.py": extra, "forge3d/_forge3d.pyd": native,
               "forge3d-1.53.1.dist-info/METADATA": b"Name: forge3d\nVersion: 1.53.1\n"}
    record = [f"{name},sha256={base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b'=').decode()},"
              f"{len(data)}" for name, data in members.items()] + ["forge3d-1.53.1.dist-info/RECORD,,"]
    with zipfile.ZipFile(path, "w") as archive:
        for name, data in members.items():
            archive.writestr(name, data)
        archive.writestr("forge3d-1.53.1.dist-info/RECORD", "\n".join(record) + "\n")
    return path


def test_a_wheel_rebuilt_with_a_signed_native_extension_matches_the_tested_wheel(tmp_path):
    tested = wheel_with(tmp_path / "tested.whl", unsigned_pe())
    digest = sha256_file(tested)
    assert f02_release.wheel_identity(None, tested, digest)["relation"] == "identical"
    signed = wheel_with(tmp_path / "signed.whl", sign(unsigned_pe()))
    result = f02_release.wheel_identity(tested, signed, digest)
    assert result["passed"] is True and result["members"]["forge3d/_forge3d.pyd"] == "signed"
    assert result["members"]["forge3d-1.53.1.dist-info/RECORD"] == "regenerated"
    assert f02_release.wheel_check(signed)["passed"] is True
    assert f02_release.wheel_identity(None, signed, digest)["passed"] is False
    edited = wheel_with(tmp_path / "edited.whl", sign(unsigned_pe()), extra=b"x = 2\n")
    assert f02_release.wheel_identity(tested, edited, digest)["passed"] is False
