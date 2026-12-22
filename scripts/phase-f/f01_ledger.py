"""F01: reconcile the Studio release ledger against the exact candidate.

Every inherited roadmap ID (the 27 delivery tasks and the 54 Rev 3 checks) needs a disposition in the
register. The ledger verifies each cited evidence file by hash, compares the candidate it was recorded on
with the current candidate, runs the revalidation and default-off probes, and writes:

* ``f01-scope-matrix.json`` and ``F01_RELEASE_LEDGER.md``: the effective disposition of every ID,
* ``f01-exception-register.json``: every blocker, stale result, withheld claim and deferred F02 check,
* ``f01-handoff.json``: separate engine-convergence and Studio-release verdicts for F02.

Missing required evidence blocks promotion. Only the named F02 checks may remain at the handoff.
"""

from __future__ import annotations

import argparse
import sys
from pathlib import Path
from typing import Any

import defect_gate
import f01_probes
from phase_f_common import (BLOCKER_KINDS, DISPOSITIONS, ENGINE_ROWS, F02_CHECKS, HISTORICAL_ROWS, IDENTITY_FIELDS,
                            REPO, RoadmapRow, git_head, host_record, identity_changes, load, now, resolve_evidence,
                            roadmap_rows, sha256_file, sha256_json, source_fingerprint, write)

REGISTER = Path(__file__).with_name("f01_register.json")
SELF = "F01"
# F02 rows whose pre-signing part must already have current evidence at the handoff.
F02_PRESIGNING_EVIDENCE = frozenset({"W.4"})
PASSING = ("satisfied", "historical", "conditional-off", "deferred-f02")


class RegisterError(ValueError):
    """The register is malformed. Nothing is judged from a malformed register."""


def pointer(document: Any, path: str) -> Any:
    """Resolve a JSON pointer such as ``/items/E01/passed``."""
    value = document
    for part in [p for p in path.split("/") if p]:
        value = value[int(part)] if isinstance(value, list) else value[part]
    return value


def normalise(value: Any) -> Any:
    return value.lower() if isinstance(value, str) else value


def check_file(roots: dict[str, Path], item: dict[str, Any]) -> dict[str, Any]:
    path = resolve_evidence(roots, item)
    record = {"root": item.get("root"), "path": item.get("path"), "expectedSha256": item.get("sha256")}
    if path is None:
        return {**record, "verified": False, "problem": f"Evidence root '{item.get('root')}' was not supplied"}
    record["resolved"] = str(path)
    if not path.is_file():
        return {**record, "verified": False, "problem": "Evidence file is missing"}
    actual = sha256_file(path)
    record["actualSha256"] = actual
    if actual != item.get("sha256"):
        return {**record, "verified": False, "problem": "Evidence file changed since it was registered"}
    return {**record, "verified": True}


def verify_candidates(register: dict[str, Any], roots: dict[str, Path]) -> dict[str, dict[str, Any]]:
    """Check each recorded evidence candidate against the receipts that attest its identity."""
    results = {}
    for name, candidate in register.get("evidenceCandidates", {}).items():
        problems = []
        for attestation in candidate.get("attestedBy", []):
            checked = check_file(roots, attestation)
            if not checked["verified"]:
                problems.append(f"{attestation['path']}: {checked['problem']}")
                continue
            document = load(Path(checked["resolved"]))
            for field, path in attestation.get("fields", {}).items():
                try:
                    observed = pointer(document, path)
                except (KeyError, IndexError, ValueError, TypeError):
                    problems.append(f"{attestation['path']}{path} is absent")
                    continue
                expected = candidate.get(field) if field in IDENTITY_FIELDS else attestation.get("expect", {}).get(field)
                if normalise(observed) != normalise(expected):
                    problems.append(f"{attestation['path']}{path} records {observed!r}, not {expected!r}")
        identity = {field: candidate.get(field) for field in IDENTITY_FIELDS}
        results[name] = {"identity": identity, "attested": bool(candidate.get("attestedBy")) and not problems,
                         "problems": problems, "historical": candidate.get("historical", False)}
    return results


def verify_current_candidate(declared: dict[str, Any], package_dir: Path | None, wheel: Path | None,
                             repo: Path) -> dict[str, Any]:
    """The candidate is the exact source, shell, installers and wheel. Each must be checked, not assumed."""
    checks: dict[str, Any] = {}
    live = source_fingerprint(repo)
    checks["sourceFingerprint"] = {"declared": declared.get("sourceFingerprint"), "observed": live,
                                   "passed": live == declared.get("sourceFingerprint")}
    if package_dir is None:
        checks["packages"] = {"passed": False, "problem": "Supply --package-dir with the exact candidate installers"}
    else:
        provenance = load(package_dir / "provenance.json")
        rows = []
        for variant, expected in declared.get("installers", {}).items():
            match = next((row for row in provenance.get("installers", []) if row.get("variant") == variant), None)
            path = package_dir / match["filename"] if match else None
            actual = sha256_file(path) if path and path.is_file() else None
            rows.append({"variant": variant, "expected": expected, "observed": actual,
                         "passed": bool(actual and actual == expected == match.get("sha256"))})
        shell = package_dir / "forge3d-studio-shell.exe"
        observed_shell = sha256_file(shell) if shell.is_file() else None
        editions = sorted(row.get("variant", "") for row in provenance.get("installers", []))
        shell_ok = (observed_shell and observed_shell == provenance.get("shellSha256") == declared.get("shellSha256")
                    and provenance.get("sourceFingerprint") == declared.get("sourceFingerprint"))
        checks["packages"] = {"installers": rows, "provenanceShellSha256": provenance.get("shellSha256"),
                              "observedShellSha256": observed_shell,
                              "passed": bool(shell_ok and editions == sorted(declared.get("installers", {}))
                                             == ["Offline", "Standard"] and all(row["passed"] for row in rows))}
    if wheel is None:
        checks["engineWheel"] = {"passed": False, "problem": "Supply --wheel with the exact candidate engine wheel"}
    else:
        observed = sha256_file(wheel) if wheel.is_file() else None
        checks["engineWheel"] = {"file": str(wheel), "expected": declared.get("engineWheelSha256"),
                                 "observed": observed, "passed": bool(observed and observed == declared.get("engineWheelSha256"))}
    return {"declared": declared, "checks": checks, "passed": all(item["passed"] for item in checks.values())}


def validate_register(register: dict[str, Any], rows: list[RoadmapRow]) -> None:
    ids = {row.id for row in rows}
    entries = register.get("rows", {})
    unknown = sorted(set(entries) - ids)
    if unknown:
        raise RegisterError(f"Register lists IDs absent from the roadmap: {unknown}")
    if SELF in entries:
        raise RegisterError("F01 is the output of this ledger and has no register entry")
    for row_id, entry in entries.items():
        if entry.get("disposition") not in DISPOSITIONS:
            raise RegisterError(f"{row_id}: disposition must be one of {DISPOSITIONS}")
        if entry.get("scope") not in ("studio", "engine", "joint"):
            raise RegisterError(f"{row_id}: scope must be studio, engine or joint")
        for blocker in entry.get("blockers", []):
            if blocker.get("kind") not in BLOCKER_KINDS or not blocker.get("detail"):
                raise RegisterError(f"{row_id}: each blocker needs a kind from {BLOCKER_KINDS} and a detail")
        for item in entry.get("evidence", []):
            if not {"root", "path", "sha256", "candidate"} <= set(item):
                raise RegisterError(f"{row_id}: evidence needs root, path, sha256 and candidate")
            if item["candidate"] not in register.get("evidenceCandidates", {}):
                raise RegisterError(f"{row_id}: unknown evidence candidate {item['candidate']}")
        probes = {probe.id: probe for probe in f01_probes.PROBES}
        for probe_id in entry.get("probes", []):
            if probe_id not in probes or probes[probe_id].row != row_id:
                raise RegisterError(f"{row_id}: probe {probe_id} does not cover this row")


def judge_row(row: RoadmapRow, entry: dict[str, Any] | None, roots: dict[str, Path],
              candidates: dict[str, dict[str, Any]], current: dict[str, Any],
              probe_results: dict[str, dict[str, Any]]) -> dict[str, Any]:
    result: dict[str, Any] = {"id": row.id, "kind": row.kind, "title": row.title, "owner": row.owner,
                              "roadmapStatus": row.status, "deps": list(row.deps)}
    if entry is None:
        return {**result, "scope": "engine" if row.id in ENGINE_ROWS else "studio", "declared": None,
                "effective": "blocked", "evidence": [], "probes": {}, "flags": [],
                "blockers": [{"kind": "missing-evidence", "detail": "No disposition recorded for this inherited ID"}]}
    scope = entry["scope"]
    declared = entry["disposition"]
    blockers = [dict(blocker) for blocker in entry.get("blockers", [])]
    flags: list[dict[str, Any]] = []
    evidence = []
    current_ok = historical_ok = False
    for item in entry.get("evidence", []):
        checked = check_file(roots, item)
        checked["claim"] = item.get("claim", "")
        candidate = candidates[item["candidate"]]
        checked["candidate"] = item["candidate"]
        if not checked["verified"]:
            blockers.append({"kind": "missing-evidence", "detail": f"{item['path']}: {checked['problem']}"})
        elif not candidate["attested"]:
            blockers.append({"kind": "missing-evidence",
                             "detail": f"{item['path']}: candidate {item['candidate']} identity is unattested. "
                                       + "; ".join(candidate["problems"])})
        else:
            changed = identity_changes(candidate["identity"], current, scope)
            checked["changedIdentity"] = changed
            if changed:
                flags.append({"kind": "stale-evidence", "evidence": item["path"], "changed": changed,
                              "detail": f"Recorded on {item['candidate']}; {', '.join(changed)} differ from the "
                                        "candidate or were not recorded"})
                historical_ok = True
            else:
                current_ok = True
        evidence.append(checked)
    probes = {}
    revalidated = default_off = True
    for probe_id in entry.get("probes", []):
        outcome = probe_results.get(probe_id)
        probes[probe_id] = outcome or {"passed": False, "problem": "Probe was not run"}
        passed = bool(outcome and outcome.get("passed"))
        if outcome and outcome["purpose"] == "revalidate":
            revalidated &= passed
            current_ok |= passed
        if outcome and outcome["purpose"] == "default-off":
            default_off &= passed
        if not passed:
            blockers.append({"kind": "regression" if outcome else "missing-evidence",
                             "detail": f"Probe {probe_id} " + ("failed" if outcome else "was not run")})
    has_default_off = any(p and p.get("purpose") == "default-off" and p.get("passed") for p in probes.values())

    if declared == "satisfied":
        if not current_ok:
            blockers.append({"kind": "stale-evidence" if historical_ok else "missing-evidence",
                             "detail": "No evidence or probe on the exact candidate"
                                       + (" (Done row needs revalidation)" if row.status == "Done" else "")})
    elif declared == "historical":
        if row.id not in HISTORICAL_ROWS:
            blockers.append({"kind": "missing-evidence", "detail": "Only frozen baseline rows may rely on history"})
        elif not (historical_ok or current_ok):
            blockers.append({"kind": "missing-evidence", "detail": "No verified historical evidence"})
    elif declared == "conditional-off":
        if row.status != "Conditional":
            blockers.append({"kind": "open-work", "detail": "Only Conditional rows may stay off"})
        elif not (has_default_off and default_off):
            blockers.append({"kind": "missing-evidence", "detail": "Default-off and fallback probe did not pass"})
    elif declared == "deferred-f02":
        deferred = set(entry.get("deferred", []))
        allowed = F02_CHECKS.get(row.id, frozenset())
        if not allowed:
            blockers.append({"kind": "open-work", "detail": "This row is not one F02 may close"})
        elif not deferred or not deferred <= allowed:
            blockers.append({"kind": "open-work",
                             "detail": f"Deferred checks must be named from {sorted(allowed)}; got {sorted(deferred)}"})
        if row.id in F02_PRESIGNING_EVIDENCE and not current_ok:
            blockers.append({"kind": "missing-evidence", "detail": "Pre-signing part has no evidence on the candidate"})
        result["deferred"] = sorted(deferred)
    elif declared == "blocked" and not entry.get("blockers"):
        blockers.append({"kind": "open-work", "detail": "Blocked without a recorded reason"})

    effective = "blocked" if blockers else declared
    return {**result, "scope": scope, "declared": declared, "effective": effective, "evidence": evidence,
            "probes": probes, "flags": flags, "blockers": blockers,
            "withheldClaims": entry.get("withheldClaims", []), "note": entry.get("note", "")}


def apply_prerequisites(results: dict[str, dict[str, Any]], rows: list[RoadmapRow]) -> None:
    """Flag a delivery task whose required task is blocked. Rev 3 links are related work only.

    Each row is judged on its own evidence. The blocked prerequisite already holds promotion, so the flag
    records the dependency without hiding which rows have evidence of their own.
    """
    kinds = {row.id: row.kind for row in rows}
    for row in rows:
        if row.kind != "task" or row.id not in results:
            continue
        held = [dep for dep in row.deps if kinds.get(dep) == "task" and dep != SELF
                and results.get(dep, {}).get("effective") == "blocked"]
        if held:
            results[row.id]["flags"].append({"kind": "prerequisite-blocked", "requires": held,
                                             "detail": f"Requires blocked task(s) {', '.join(held)}"})


def check_release_evidence(register: dict[str, Any], roots: dict[str, Path]) -> dict[str, Any]:
    from f01_closure import check_index

    try:
        check_index(register, roots)
    except (OSError, KeyError, TypeError, ValueError, IndexError) as failure:
        return {"passed": False, "problem": f"Release evidence verification failed: {failure}"}
    return {"passed": True, **{k: register["releaseEvidence"][k] for k in ("path", "sha256")}}


def reconcile(register: dict[str, Any], roots: dict[str, Path], *, repo: Path = REPO,
              package_dir: Path | None = None, wheel: Path | None = None,
              probe_results: dict[str, dict[str, Any]] | None = None, roadmap: Path | None = None,
              candidate_check: dict[str, Any] | None = None) -> dict[str, Any]:
    rows = roadmap_rows(roadmap) if roadmap else roadmap_rows()
    validate_register(register, rows)
    candidates = verify_candidates(register, roots)
    declared = register["candidate"]
    current = {field: declared.get(field) for field in IDENTITY_FIELDS}
    candidate = candidate_check or verify_current_candidate(declared, package_dir, wheel, repo)
    if "releaseEvidence" in register or any(
        item.get("claim", "").startswith("Verified exact candidate. Passed ")
        for row in register["rows"].values() for item in row.get("evidence", [])
    ):
        review = check_release_evidence(register, roots)
        candidate = {**candidate, "passed": candidate["passed"] and review["passed"],
                     "checks": {**candidate["checks"], "releaseEvidence": review}}
    probes = probe_results or {}
    results: dict[str, dict[str, Any]] = {}
    for row in rows:
        if row.id == SELF:
            continue
        results[row.id] = judge_row(row, register["rows"].get(row.id), roots, candidates, current, probes)
    apply_prerequisites(results, rows)

    blocked = sorted((r for r in results.values() if r["effective"] == "blocked"), key=lambda r: r["id"])
    engine = {row_id: results[row_id]["effective"] for row_id in sorted(ENGINE_ROWS) if row_id in results}
    remaining_f02 = {r["id"]: r.get("deferred", []) for r in results.values() if r["effective"] == "deferred-f02"}
    defects = defect_gate.review(roots.get("defects"), current, register.get("defectReview"))
    exceptions = {
        "defects": defects,
        "blocked": [{"id": r["id"], "title": r["title"], "blockers": r["blockers"]} for r in blocked],
        "byKind": {kind: sorted(r["id"] for r in blocked if any(b["kind"] == kind for b in r["blockers"]))
                   for kind in BLOCKER_KINDS},
        "staleResults": [{"id": r["id"], **flag} for r in results.values() for flag in r["flags"]
                         if flag["kind"] == "stale-evidence"],
        "prerequisiteFlags": [{"id": r["id"], **flag} for r in results.values() for flag in r["flags"]
                              if flag["kind"] == "prerequisite-blocked"],
        "withheldClaims": [{"row": r["id"], **claim} for r in results.values() for claim in r.get("withheldClaims", [])],
        "conditionalOff": sorted(r["id"] for r in results.values() if r["effective"] == "conditional-off"),
        "deferredToF02": remaining_f02,
        "candidate": [] if candidate["passed"] else [
            {"check": name, **{k: v for k, v in item.items() if k in ("problem", "declared", "observed", "expected")}}
            for name, item in candidate["checks"].items() if not item["passed"]],
    }
    matrix = [{key: r[key] for key in ("id", "kind", "title", "owner", "scope", "roadmapStatus", "declared",
                                       "effective")} for r in sorted(results.values(), key=lambda r: order(r, rows))]
    engine_converged = bool(engine) and all(state == "satisfied" for state in engine.values())
    promotable = candidate["passed"] and not blocked and defects["passed"]
    return {
        "generatedUtc": now(), "repoHead": git_head(repo), "host": host_record(),
        "candidate": candidate, "evidenceCandidates": candidates, "rows": results, "matrix": matrix,
        "matrixSha256": sha256_json(matrix), "exceptions": exceptions,
        "verdicts": {
            "engineConvergence": {"passed": engine_converged, "rows": engine},
            "studioRelease": {"promotableToF02": promotable, "blockedRows": [r["id"] for r in blocked],
                              "defectsVerified": defects["passed"], "remainingF02Checks": remaining_f02},
        },
    }


def order(result: dict[str, Any], rows: list[RoadmapRow]) -> int:
    return next(index for index, row in enumerate(rows) if row.id == result["id"])


def markdown(ledger: dict[str, Any]) -> str:
    verdicts = ledger["verdicts"]
    studio = verdicts["studioRelease"]
    lines = ["# F01 release ledger", "",
             f"Candidate source `{ledger['candidate']['declared'].get('sourceFingerprint')}`, shell "
             f"`{ledger['candidate']['declared'].get('shellSha256')}`, engine wheel "
             f"`{ledger['candidate']['declared'].get('engineWheelSha256')}`.", "",
             f"- Exact candidate verified: **{'yes' if ledger['candidate']['passed'] else 'no'}**",
             f"- Engine convergence: **{'converged' if verdicts['engineConvergence']['passed'] else 'not converged'}**",
             f"- Studio release handoff to F02: **{'promotable' if studio['promotableToF02'] else 'held'}**"
             + (f" ({len(studio['blockedRows'])} blocked rows)" if studio["blockedRows"] else ""),
             f"- Scope matrix SHA-256 `{ledger['matrixSha256']}`",
             "", "Engine convergence and a complete Studio release are separate verdicts. "
             "Only the named F02 checks may remain at this handoff.", "",
             "| ID | Title | Roadmap | Declared | Effective | Blockers and flags |", "|---|---|---|---|---|---|"]
    for item in ledger["matrix"]:
        row = ledger["rows"][item["id"]]
        notes = [f"{b['kind']}: {b['detail']}" for b in row["blockers"]]
        notes += [f"{'stale' if f['kind'] == 'stale-evidence' else 'flag'}: {f['detail']}" for f in row["flags"]]
        notes += [f"deferred to F02: {', '.join(row['deferred'])}"] if row.get("deferred") else []
        notes += [f"withheld: {c.get('id')} ({c.get('reason')})" for c in row.get("withheldClaims", [])]
        # A baseline can include hundreds of artifacts with the same identity.
        # The JSON ledger retains the individual flags for each file.
        cell = "<br>".join(note.replace("|", "\\|") for note in dict.fromkeys(notes))
        lines.append(f"| {item['id']} | {item['title']} | {item['roadmapStatus'] or 'task'} | {item['declared']} "
                     f"| **{item['effective']}** | {cell} |")
    defects = ledger["exceptions"]["defects"]
    lines += ["", "## P20 defect review", "",
              "| Severity | " + " | ".join(defect_gate.STATES) + " |", "|---|---|---|---|---|---|"]
    for severity, counts in defects["counts"].items():
        lines.append("| " + severity + " | " + " | ".join(map(str, counts.values())) + " |")
    lines += ["", f"Verified {defects['originalsVerified']}/{defects['registered']} original traces, "
              f"{defects['covered']}/{defects['fixedSevere']} mandatory regression sets and "
              f"{defects['accepted']}/{defects['deferred']} named deferrals.", ""]
    lines += [f"- {detail}" for detail in defects["problems"]]
    candidate = ledger["exceptions"]["candidate"]
    if candidate:
        lines += ["", "## Candidate checks that did not pass", ""]
        lines += [f"- {item['check']}: {item.get('problem') or item}" for item in candidate]
    return "\n".join(lines) + "\n"


def parse_roots(values: list[str]) -> dict[str, Path]:
    roots = {}
    for value in values:
        name, sep, path = value.partition("=")
        if not sep or not name or not path:
            raise argparse.ArgumentTypeError(f"--root expects NAME=PATH, got {value!r}")
        roots[name] = Path(path).resolve()
    return roots


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--register", type=Path, default=REGISTER)
    parser.add_argument("--roadmap", type=Path, default=REPO / "docs/forge3d-studio-release-roadmap.html")
    parser.add_argument("--root", action="append", default=[], help="Evidence root as NAME=PATH")
    parser.add_argument("--package-dir", type=Path, help="Directory with the exact candidate installers")
    parser.add_argument("--wheel", type=Path, help="The exact candidate engine wheel")
    parser.add_argument("--out", type=Path)
    parser.add_argument("--skip-probes", action="store_true", help="Record the probes as not run (blocks their rows)")
    args = parser.parse_args(argv)
    out = (args.out or REPO / "output/phase-f" / ("f01-" + now().replace(":", "").replace("-", "")[:15])).resolve()
    out.mkdir(parents=True, exist_ok=True)
    if any(out.iterdir()):
        parser.error("Choose an empty output directory for a new F01 run")
    register = load(args.register)
    before = source_fingerprint(REPO)
    probes = {} if args.skip_probes else f01_probes.run_probes(REPO)
    if source_fingerprint(REPO) != before:
        parser.error("Packaging inputs changed during revalidation")
    for probe_id, result in probes.items():
        result["sourceFingerprint"] = before
        write(out / "probes" / f"{probe_id}.json", result)
    try:
        ledger = reconcile(register, parse_roots(args.root), package_dir=args.package_dir and args.package_dir.resolve(),
                           wheel=args.wheel and args.wheel.resolve(), probe_results=probes, roadmap=args.roadmap)
    except RegisterError as error:
        print(f"[F01] invalid register: {error}", file=sys.stderr)
        return 2
    ledger["roadmap"] = {"path": str(args.roadmap.resolve()), "sha256": sha256_file(args.roadmap)}
    ledger["register"] = {"path": str(args.register.resolve()), "sha256": sha256_file(args.register)}
    write(out / "f01-ledger.json", ledger)
    write(out / "f01-scope-matrix.json", {"matrix": ledger["matrix"], "matrixSha256": ledger["matrixSha256"]})
    write(out / "f01-exception-register.json", ledger["exceptions"])
    handoff = {"generatedUtc": ledger["generatedUtc"], "candidate": ledger["candidate"]["declared"],
               "candidateVerified": ledger["candidate"]["passed"], "matrixSha256": ledger["matrixSha256"],
               "ledgerSha256": sha256_file(out / "f01-ledger.json"),
               **ledger["verdicts"]}
    write(out / "f01-handoff.json", handoff)
    (out / "F01_RELEASE_LEDGER.md").write_text(markdown(ledger), encoding="utf-8")
    studio = ledger["verdicts"]["studioRelease"]
    print(f"[F01] engine converged={ledger['verdicts']['engineConvergence']['passed']} "
          f"promotable={studio['promotableToF02']} blocked={len(studio['blockedRows'])} "
          f"· {out}", flush=True)
    return 0 if studio["promotableToF02"] else 1


if __name__ == "__main__":
    raise SystemExit(main())
