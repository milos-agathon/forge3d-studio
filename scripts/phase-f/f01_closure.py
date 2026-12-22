"""Bind the supplemental release evidence to the exact candidate before the F01 ledger runs.

Keep all attempts. A selection identifies the reviewed runs for each independent check.
A partial run can produce diagnostics but cannot produce the closing register.
"""
from __future__ import annotations

import argparse
from collections import defaultdict
from pathlib import Path, PureWindowsPath
import re
import sys

from f01_continuation import CONTINUATION_GAPS, extend
from f01_guests import RUNS, check_bootstrap, check_install, check_lifecycle, installed
from f01_ledger import REGISTER
from f01_release_probes import ROUTES, verify_route
from f01_revalidate import require, revalidate
from phase_f_common import F02_CHECKS, IDENTITY_FIELDS, REPO, load, now, sha256_file, source_fingerprint, write

INSTALLS = ("online-standard", "blocked-standard", "offline-standard", "isolated-offline", "missing-curl", "lifecycle")
LANES = (*INSTALLS, *RUNS, "rollback")
REMAINING = frozenset((
    "E04 E05 0.1 0.4 1.1 1.2 1.4 1.5 1.7 1.8 1.9 1.10 1.11 1.14 2.1 2.3 2.4 "
    "3.4 3.5 3.6 3.7 3.9 4.1 4.2 5.1 5.2 5.3 5.4 6.2 6.3 6.4 6.5 6.7 W.3 W.4"
).split())
ENRICHED = {"E02", "W.1", "W.2", "6.8"}


def validate_selection(selection, candidate):
    expected = {"candidate", "routes", "guests", "vp11", "contracts", "baseline", "current", "desktop"}
    if "followup" in selection:
        expected.add("followup")
        extra = selection["followup"]
        require(set(extra) == {"repeat", "confirmation", "observations", "recovery"}
                and re.fullmatch(r"perf-matched-[1-9]\d*/e05-[a-zA-Z0-9_-]+", extra["repeat"])
                and extra["repeat"] != selection["current"]
                and re.fullmatch(r"probes/e05-confirmation-[1-9]\d*/e05-[a-zA-Z0-9_-]+", extra["confirmation"])
                and re.fullmatch(r"probes/session-overlap-[1-9]\d*\.json", extra["observations"])
                and re.fullmatch(r"probes/recovery-race-[1-9]\d*\.log", extra["recovery"]),
                "Invalid follow-up selection")
    require(set(selection) == expected
            and selection["candidate"] == candidate, "Wrong release selection or changed candidate")
    routes, slots = selection["routes"], selection["guests"]
    require(set(routes) == set(ROUTES) and set(slots) == set(LANES)
            and len(set(slots.values())) == len(LANES), "Missing, duplicated or unknown lane")
    require(all(type(i) is int and 1 <= i <= 999 for i in
                (*routes.values(), *slots.values(), selection["vp11"], selection["contracts"])),
            "Invalid attempt or guest number")
    require(all(re.fullmatch(r"perf-matched-[1-9]\d*/e05-[a-zA-Z0-9_-]+", selection[k])
                for k in ("baseline", "current"))
            and re.fullmatch(r"e02-desktop(?:-[1-9]\d*)?", selection["desktop"]), "Invalid run path")


def check_gaps(rows):
    original = load(REGISTER)["rows"]
    for key in REMAINING:
        expected = [CONTINUATION_GAPS[key]] if key in CONTINUATION_GAPS else original[key].get("blockers")
        require(expected and rows[key].get("blockers") == expected, f"Unexpected blocker on {key}")
    for key, allowed in F02_CHECKS.items():
        require(set(rows[key].get("deferred", [])) == allowed
                and len(rows[key]["deferred"]) == len(allowed), f"Invalid F02 deferral on {key}")


def requirements():
    result = defaultdict(set)
    for check, keys in ROUTES.items():
        for key in keys:
            result[key].add(check)
    for check, keys in {
        "contracts": "1.1 1.2 1.4 1.5 1.14 2.1 2.3 3.4 3.5 3.9 4.1 4.2 6.2 W.1",
        "packaging": "E02 5.1 5.4 W.1 W.2 W.3 W.4",
        "procedures": "3.4 3.5 3.6 3.7 4.1 4.2 6.4 6.5 E05",
        "performance": "0.1 3.5 3.9 6.5 6.7 E05",
        "publication": "1.7 1.8 1.14 6.2 E04",
        "installed-accessibility": "0.4 2.1 5.1 5.2 5.3 5.4 6.3 E05 W.4",
        "starter-switches": "1.2 5.4 E04 W.3 W.4",
        "rollback": "E04 W.4 6.8",
    }.items():
        for key in keys.split():
            result[key].add(check)
    for key in ("E04", "W.4"):
        result[key].update(INSTALLS)
    result["W.3"].update(("missing-curl", "isolated-offline", "lifecycle"))
    result["E05"].update(("contrast", "controls", "layout", "viewport", "latency", "memory"))
    return dict(result)


def check_coverage(observed):
    expected = requirements()
    require(set(expected) == REMAINING | ENRICHED and set(observed) == set(expected),
            "Incomplete coverage of the roadmap")
    for key, cells in expected.items():
        require(cells and cells == observed[key], f"Incomplete coverage for {key}")


def checked_files(root, paths):
    """No uncontrolled report paths or links to a different candidate."""
    root = root.resolve()
    result = {}
    for path in sorted(set(paths)):
        relative = path.relative_to(root)
        require(path.is_file() and path.resolve() == path and ".." not in relative.parts,
                f"Missing or redirected evidence: {path}")
        result[relative.as_posix()] = sha256_file(path)
    require(result, "Missing raw evidence")
    return result


def guest_files(folder):
    """Keep the original receipts, traces and fixtures. WebView2 profiles are disposable."""
    yield folder / "launch.json"
    receipt = folder / "receipt"
    for path in receipt.rglob("*"):
        if path.is_file() and all(part.casefold() != "ebwebview" for part in path.relative_to(receipt).parts[:-1]):
            yield path


def guest(build, candidate, name, slot):
    """Independently judge each retained guest, including physical trace and snapshot evidence."""
    root = build / f"vm-{slot}"
    folder = root / "receipt"
    launch = load(root / "launch.json")
    require(name in LANES and launch["lane"] == name and launch["slot"] == slot and launch["backend"] == "kvm"
            and re.fullmatch(r"[a-fA-F0-9]{64}", launch["mediaSha256"])
            and all(launch[key] == candidate[key] for key in ("sourceFingerprint", "shellSha256")),
            f"Wrong guest for {name}")
    if name in RUNS:
        verdict = installed(folder, name, candidate)
    elif name == "rollback":
        from f02_release import verify_rollback

        manifest = load(build / "presigning/manifest/release-manifest.json")
        require(manifest["candidate"] == candidate, "Changed rollback manifest")
        verdict = verify_rollback(folder, manifest)
    else:
        sys.path.insert(0, str(REPO / "scripts/phase-e"))
        try:
            from e01_matrix import C07_NATIVE_SHA256, EXPECTED_WHEELS
            from e04_install_lifecycle import SCENARIOS, verify_guest
        finally:
            sys.path.pop(0)
        require(tuple(SCENARIOS) == INSTALLS, "E04 guest requirements changed")
        provenance = load(build / "packages/provenance.json")
        require(all(provenance[k] == candidate[k] for k in ("sourceFingerprint", "shellSha256"))
                and {p["variant"]: p["sha256"] for p in provenance["installers"]} == candidate["installers"],
                "Installer hashes changed")
        exit_record = load(folder / "lane-exit.json")
        require(exit_record["exitCode"] == 0 and exit_record["id"] == "f02-" + name, f"Guest failed: {name}")
        verdict = verify_guest(folder / "vm-receipt.json", provenance)
        require(verdict["scenario"] == name, f"Wrong Windows installation scenario: {name}")
        if name == "online-standard" and launch.get("connectWhenReady"):
            check_bootstrap(load(folder / "vm-receipt.json"))
        if name == "lifecycle":
            check_lifecycle(folder, candidate)
        if name in ("online-standard", "offline-standard", "isolated-offline"):
            # The wheel pin is a Windows path even on a reviewer’s Linux host.
            version = PureWindowsPath(EXPECTED_WHEELS["c07-candidate"][0]).name.split("-")[1]
            check_install(folder, load(folder / "vm-receipt.json"), candidate, C07_NATIVE_SHA256, version)
    require(verdict["passed"] is True, f"Guest verification failed for {name}")
    # Store paths relative to the build so the exact verdict can be recomputed after archiving.
    paths = ("receipt", "networkTrace") if name in INSTALLS else ("receipt",) if name == "rollback" else ()
    for key in paths:
        path = Path(verdict[key])
        require(path.resolve().is_relative_to(folder.resolve()) and path.is_file(),
                f"Guest reported an external file: {key}")
        verdict[key] = path.relative_to(build).as_posix()
    return dict(name=name, slot=slot, result=verdict, passed=True)


def check_contracts(folder, candidate, wheel):
    from f01_support import contracts, CONTRACTS

    result = contracts(folder, candidate, wheel)
    here = Path(__file__).parent
    files = [here / (name + ".test.mjs") for name in CONTRACTS] + [here / "f01_overlay_cache.py"]
    require(load(folder / "verification.json") ==
            dict(candidate=candidate, testSources={p.name: sha256_file(p) for p in files}, **result),
            "Contract report or source changed")
    return result


def direct_files(directory):
    return [p for p in directory.iterdir() if p.is_file()]


def paired_files(root, folder):
    """Keep the original reader receipt alongside the traces, excluding disposable user profiles."""
    reader = load(folder / "e05-summary.json")["accessibility"]["reader"]
    matches = [p for p in root.glob("reader-*/narrator-receipt.json")
               if re.fullmatch(r"reader-[1-9]\d*", p.parent.name) and load(p) == reader]
    require(len(matches) == 1 and reader["passed"] is True, "Missing or ambiguous original reader receipt")
    return [*direct_files(folder), matches[0]]


def procedure_frames(run, reviewed, result):
    """Retain the actual viewport pixels referenced by the fault matrix."""
    folder = run / reviewed["procedures"]["vp36"] / "vp36"
    for name, row in result["procedures"]["34"]["checks"].items():
        for frame in row.get("frames", {}).values():
            path = folder / name / frame["file"]
            require(sha256_file(path) == frame["sha256"], f"Changed comparison frame for {name}")
            yield path


def check_runs(build, before, wheel, selection, candidate):
    """Yield the original files together with each recomputed verdict."""
    from f01_support import packaging
    from f01_performance import compare
    from f01_procedures import verify

    proofs = build / "probes"
    for name in ROUTES:
        folder = proofs / f"{name}-{selection['routes'][name]}"
        result = verify_route(name, folder, candidate)
        yield name, result, [*direct_files(folder), folder.with_suffix(".log")]
    folder = build / f"contracts-{selection['contracts']}"
    yield "contracts", check_contracts(folder, candidate, wheel), [
        *direct_files(folder), *direct_files(folder / "overlay")]
    desktop = build / selection["desktop"]
    pre = build / "presigning"
    yield "packaging", packaging(build, candidate, desktop), [
        build / "payload-verification.json", build / "packages/provenance.json",
        build / "packages/source-before.json", build / "icons/icons.json",
        pre / "manifest/release-manifest.json", pre / "signatures/signature-verification.json",
        pre / "hosting/hosting-verification.json", *direct_files(build / "e02-more"),
        desktop / "e02-desktop-summary.json", *(desktop / "saves").rglob("*.studio3d")]
    for name in LANES:
        slot = selection["guests"][name]
        folder = build / f"vm-{slot}"
        yield name, guest(build, candidate, name, slot), list(guest_files(folder))

    continuation = build / "f01-continuation"
    vp11 = proofs / f"vp11-{selection['vp11']}"
    procedures = verify(continuation, vp11, build / "gpu.json", candidate)
    reviewed = load(continuation / "E03-verified.json")
    yield "procedures", procedures, [
        build / "gpu.json", vp11 / "results.json", continuation / "E03-verified.json",
        continuation / "e03-declaration.json", *procedure_frames(continuation, reviewed, procedures),
        *(continuation / name for name in procedures["parity"]["images"]),
        *(continuation / prefix / name / "results.json" for name, prefix in reviewed["procedures"].items())]
    baseline, current = before / selection["baseline"], build / selection["current"]
    timing = proofs / f"latency-{selection['routes']['latency']}"
    extra = {k: build / v for k, v in selection.get("followup", {}).items()}
    measured = compare(before, build, candidate, baseline, current, timing, followup=extra or None)
    files = paired_files(build, current) if not extra else [
        *direct_files(current), *paired_files(build, extra["repeat"]), *paired_files(build, extra["confirmation"]),
        extra["observations"], extra["recovery"]]
    measured["baselineHashes"] = checked_files(before, [
        *direct_files(before), *paired_files(before, baseline),
        *(before / "source" / k for k in load(before / "inputs.json"))])
    yield "performance", measured, [
        *files, *direct_files(timing),
        *(timing / "fixtures" / f"{key}.png" for key in measured["stages"])]


def checked_register(build, wheel):
    register = load(build / "register.json")
    candidate = register["candidate"]
    original = load(REGISTER)
    payload = sha256_file(build / "payload-verification.json")
    key = "extraction-" + payload[:16]
    original_rows = original["rows"]
    ref = register["rows"]["W.1"]["evidence"][-1]
    require(ref["candidate"] == key and ref["root"] == "candidate" and ref["path"] == "payload-verification.json"
            and ref["sha256"] == payload, "W.1 does not point at the new extraction")
    original_rows["W.1"]["evidence"].append(ref)
    require(register["rows"] == original_rows, "Start with the unmodified candidate register")
    identities = register["evidenceCandidates"]
    require({k: v for k, v in identities.items() if k != key} == original["evidenceCandidates"]
            and all(identities[key].get(k) == candidate[k] for k in (*IDENTITY_FIELDS, "installers"))
            and identities[key]["attestedBy"], "Wrong extraction identity or altered previous run")
    identity = load(build / "register.identity.json")
    require(source_fingerprint() == candidate["sourceFingerprint"]
            and sha256_file(Path(identity["python"])) == sha256_file(Path(sys.executable)) == candidate["runtime"]
            and sha256_file(wheel) == candidate["engineWheelSha256"]
            and candidate["host"] in identity["adapters"], "Source, build, engine or runtime drift")
    return register, key


def proof_inputs():
    """Include the test harness and its local dependencies in an offline review."""
    root = Path(__file__).resolve().parent
    files = [p for p in root.iterdir()
             if p.suffix in {".py", ".mjs", ".ps1", ".json"}]
    files.extend(root / "transactions" / name
                 for name in ("Cargo.lock", "Cargo.toml", "build.rs", "transactions.rs"))
    files.extend(REPO / "docs/vp18-fixtures" / name
                 for name in ("A.studio3d", "west.tif", "east.tif", "survey.geojson"))
    for folder in ("scripts/phase-a", "scripts/phase-e", "contracts/renderer-contract/v1"):
        files.extend(p for p in (REPO / folder).iterdir()
                     if p.suffix in {".py", ".mjs", ".ps1", ".json"})
    files.extend((REPO / "contracts/renderer-contract/v1/fixtures").rglob("*.json"))
    files.extend(REPO / "scripts" / p for p in (
        "package-windows-inputs.mjs", "package-windows-nsis.mjs", "prepare-viewport-runtime.mjs",
        "rev3/command-harness.mjs", "rev3/gpu-inventory.mjs", "rev3/vp11_release.mjs",
        "viewport-desktop.mjs", "runtime-archive.mjs", "rev3/verify_ci.py", "rev3/checks.py",
        "rev3/merged-contracts.json", "rev3/merged_contracts.py", "rev3/command-harness.test.mjs",
        "vp01/cdp.mjs", "vp01/fixture.mjs", "vp01/startup.mjs", "vp03/cog.mjs",
        "vp03/desktop.mjs", "vp03/identity.mjs", "vp04/fixtures.mjs", "vp04/hover.mjs",
        "vp07-page.mjs", "vp11.mjs", "vp11-sidebar.mjs", "vp11-timing.mjs",
        "vp13/fixture.mjs", "vp14/fixture.mjs", "vp30-33/fixtures.mjs",
        "vp30-33/page.mjs", "vp30-33/release.mjs", "p02/renderer-evidence.mjs",
    ))
    files.extend(REPO / p for p in (
        ".github/workflows/studio-tauri.yml", "crates/studio-core/tests/performance.rs", "tests/test_phase_f_release.py",
        "docs/forge3d-studio-release-roadmap.html", "docs/vp11-results.json", "docs/vp34.md",
        "docs/renderer-contract.md", "crates/studio-core/src/renderer_contract.rs",
        "crates/studio-core/examples/validate_contract.rs", "tests/test_phase_a_contract_conformance.py",
        "tests/test_phase_e_qualification.py", "tests/test_phase1_inputs.py", "tests/test_phase1_measurement.py",
        "tests/test_defect_gate.py",
        "src-tauri/icons/icon.ico", "src-tauri/icons/32x32.png",
    ))
    return checked_files(REPO, files)


def reviewed_runs(build, before, wheel, selection, candidate):
    validate_selection(selection, candidate)
    verified = {}
    for name, result, files in check_runs(build, before, wheel, selection, candidate):
        require(result.get("passed") is True and name not in verified, f"Missing or duplicate verdict for {name}")
        verified[name] = dict(result=result, raw=checked_files(build, files))
    require(set(verified) == set().union(*requirements().values()), "Missing release test")
    return verified


def check_index(register, roots):
    """Treat a missing, edited or swapped raw run as a failed verification."""
    index = register["releaseEvidence"]
    build, before = (roots[name].resolve() for name in ("candidate", "before"))
    file = build / index["path"]
    require(file.resolve().is_relative_to(build) and file.is_file() and sha256_file(file) == index["sha256"],
            "Missing or changed release evidence index")
    report = load(file)
    require(report["candidate"] == register["candidate"] and report["passed"] is True
            and report["verificationSources"] == proof_inputs(), "Release reviewer inputs changed")
    validate_selection(report["selection"], register["candidate"])
    checks = report["checks"]
    require(set(checks) == set().union(*requirements().values()), "Wrong reviewed test inventory")
    for name, proof in checks.items():
        raw = proof["raw"]
        require(proof["result"]["passed"] is True and raw == checked_files(build, [build / k for k in raw]),
                f"Changed raw evidence: {name}")
    baseline = checks["performance"]["result"]["baselineHashes"]
    require(baseline == checked_files(before, [before / k for k in baseline]), "Changed matched baseline")
    coverage = {}
    for key, path in report["reviews"].items():
        target = build / path
        require(target.resolve().is_relative_to(build) and target.is_file() and any(
            r["root"] == "candidate" and r["path"] == path and r["sha256"] == sha256_file(target)
            for r in register["rows"][key]["evidence"]), f"Unbound review for {key}")
        review = load(target)
        require(review["row"] == key and review["candidate"] == register["candidate"]
                and review["passed"] is True and review["reviewer"] == report["reviewer"]
                and review["checks"] == sorted(set(review["checks"])), f"Invalid review for {key}")
        coverage[key] = set(review["checks"])
    check_coverage(coverage)


def close(*, build, history, phase_b, phase_d, before, wheel, selection, out):
    """Rebuild the chain from the extraction. Publish the new register last."""
    build, before, out = build.resolve(), before.resolve(), out.resolve()
    require(out.parent == build and not out.exists(), "Use a fresh review directory in this build")
    register, key = checked_register(build, wheel)
    candidate = register["candidate"]
    validate_selection(selection, candidate)
    sources = proof_inputs()
    register = revalidate(register, build, phase_b, phase_d)
    slots = selection["guests"]
    register = extend(register, history, build / "f01-continuation", phase_b,
                      compatibility=True, parity=True, banding=True,
                      guest_slots=(slots["offline-standard"], slots["isolated-offline"], slots["rollback"]))
    entries = register["rows"]
    check_gaps(entries)
    require({k for k, v in entries.items() if v.get("blockers")} == REMAINING,
            "Unreviewed open work or changed continuation")
    proofs = reviewed_runs(build, before, wheel, selection, candidate)
    require(sources == proof_inputs() and source_fingerprint() == candidate["sourceFingerprint"],
            "Product or verification tools changed during execution")
    reviewer = "Codex (automated verification)"
    report = dict(candidate=candidate, reviewer=reviewer, generatedUtc=now(), selection=selection,
                  verificationSources=sources, checks=proofs, reviews={}, passed=True)
    file = out / "release-evidence.json"
    out.mkdir()
    for row, required in sorted(requirements().items()):
        entry = entries[row]
        review = out / "rev3" / row / "evidence.json"
        report["reviews"][row] = review.relative_to(build).as_posix()
        write(review, dict(candidate=candidate, row=row, reviewer=reviewer, checks=sorted(required),
                           previousBlockers=entry.get("blockers", []), generatedUtc=report["generatedUtc"],
                           expectation="All listed checks passed on the pinned build and fixtures.",
                           rawIndex=file.relative_to(build).as_posix(), passed=True))
        if row in REMAINING:
            entry.pop("blockers")
            entry["disposition"] = "deferred-f02" if row == "W.4" else "satisfied"
        entry.setdefault("evidence", []).append(dict(
            root="candidate", path=report["reviews"][row], sha256=sha256_file(review),
            candidate=key, claim="Verified exact candidate. Passed " + ", ".join(sorted(required))))
    entries["0.1"]["note"] = "Frozen continuation replay only. The original pre-Rev 3 baseline is unavailable."
    entries["6.5"]["note"] = "Physical qualification is limited to the NVIDIA GeForce RTX 3070 reference host."
    if "followup" in selection:
        entries["E05"]["note"] = (
            "One complete timing series with separate accessibility verification. A concurrent-load run "
            "missed the Eco limit. All five affected takes were repeated and independently checked. "
            "No performance assurance during concurrent test workloads.")
    entries["W.4"]["note"] = "Pre-signing installation, recovery and distribution checks passed. Final release held for F02."
    write(file, report)
    register["releaseEvidence"] = dict(path=file.relative_to(build).as_posix(), sha256=sha256_file(file))
    check_index(register, {"candidate": build, "before": before})
    write(out / "register.json", register)
    return register


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("build", "history", "phase-b", "phase-d", "before", "wheel", "selection", "out"):
        parser.add_argument("--" + key, required=True, type=Path)
    values = vars(parser.parse_args())
    values["selection"] = load(values["selection"])
    close(**values)
    print("Release evidence checked. Run f01_ledger.py with the resulting register and the before root.")
