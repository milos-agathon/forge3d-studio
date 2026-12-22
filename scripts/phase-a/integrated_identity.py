"""Exercise A02 against one selected Studio shell and interpreter, including negative lanes."""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sys
import tempfile
from zipfile import ZipFile

import a02_identity as identity
from a01_freeze import inspect_wheel, sha256_file

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts/phase-e"))
from e01_matrix import EXPECTED_PROFILES, EXPECTED_WHEELS, extract_wheel, run_cmd  # noqa: E402

OUTCOMES = {
    "c07-candidate": (0, "verified"), "pinned-control-98040910": (0, "verified"),
    "public-1.53.1": (2, "limited"), "public-1.49.0": (3, "incompatible"),
    "shadowed-module": (3, "incompatible"), "missing-interpreter": (1, "missing"),
    "wrong-extension": (3, "incompatible"),
}


def shell_matches(name, response, python, root, wheel, imported):
    """Match the raw native response to the selection, independent import and archived bytes.

    The staging directory is temporary. Verification must still work when only
    the immutable package, interpreter and original transcripts are available.
    """
    code, readiness = OUTCOMES[name]
    engine = response.get("engine") or {}
    attempts = response.get("candidatesTried") or []
    explicit = "FORGE3D_STUDIO_PYTHON"
    if (response.get("selectedCandidate") != explicit or response.get("exitCode") != code
            or engine.get("readiness") != readiness or len(attempts) != 1
            or attempts[0].get("candidate") != explicit
            or attempts[0].get("interpreter") != str(python) or engine.get("python") != str(python)):
        return False
    search = [root]
    if name == "shadowed-module":
        search.insert(0, root.parent / "pinned-control-98040910")
    if attempts[0].get("pythonPath") != os.pathsep.join(map(str, search)):
        return False
    binding = response.get("wheelVerification") or {}
    loaded = engine.get("identity") or {}
    if name == "missing-interpreter":
        return engine.get("available") is False and not loaded and not binding and not imported
    archive, digest = EXPECTED_WHEELS.get(name, EXPECTED_WHEELS["c07-candidate"])
    if binding.get("path") != str(archive) or wheel["sha256"] != digest:
        return False
    enabled = readiness in ("verified", "limited")
    if engine.get("available") is not enabled or binding.get("verified") is not enabled:
        return False
    if not enabled and not (binding.get("error") and binding["error"] == engine.get("detail")):
        return False
    if name == "wrong-extension":
        # The incompatible extension can also prevent package initialization.
        return (not imported.get("ok") or
                (imported.get("nativeExtensionPath") == str(root / "forge3d/_forge3d.pyd")
                 and imported.get("nativeExtensionSha256") != wheel["nativeExtension"]["sha256"]))
    if name == "shadowed-module":
        return (imported.get("forge3dFile") == str(search[0] / "forge3d/__init__.py")
                and loaded.get("forge3dFile") == imported["forge3dFile"]
                and loaded.get("nativeExtensionSha256") == imported.get("nativeExtensionSha256"))
    if not enabled and "unrecognized wheel archive digest" not in binding["error"]:
        return False

    profile = EXPECTED_PROFILES[name]
    native = wheel["nativeExtension"]["sha256"]
    if enabled and not (binding.get("nativeMatch") is True and binding.get("sha256") == digest
                        and binding.get("nativeExtensionSha256") == native and binding.get("adapterProfile") == profile):
        return False
    with ZipFile(archive) as source:
        package_hash = hashlib.sha256(source.read("forge3d/__init__.py")).hexdigest()
    return (engine.get("software") is False and bool(imported.get("adapter"))
            and engine.get("adapter") == loaded.get("adapter") == imported["adapter"]
            and engine.get("adapterProfile") == loaded.get("adapterProfile") == profile
            and engine.get("packageVersion") == loaded.get("packageVersion") == wheel["packageVersion"]
            and loaded.get("pythonExecutable") == str(python)
            and loaded.get("pythonExecutableSha256") == sha256_file(python)
            and loaded.get("forge3dFile") == imported.get("forge3dFile") == str(root / "forge3d/__init__.py")
            and loaded.get("forge3dFileSha256") == package_hash
            and loaded.get("nativeExtensionPath") == imported.get("nativeExtensionPath") == str(root / "forge3d/_forge3d.pyd")
            and loaded.get("nativeExtensionSha256") == imported.get("nativeExtensionSha256") == native
            and loaded.get("wheelSha256") == (digest if enabled else None))


def examine(name, work, roots, wheels, python, exe, out):
    selected = name if name in EXPECTED_WHEELS else "c07-candidate"
    wheel, _ = EXPECTED_WHEELS[selected]
    native = wheels[selected]["nativeExtension"]["sha256"]
    root = roots[selected]
    path = [root]
    if name == "shadowed-module":
        path.insert(0, roots["pinned-control-98040910"])
    if name == "missing-interpreter":
        python = work / "absent/python.exe"
    if name == "wrong-extension":
        root = work / "mismatched"
        shutil.copytree(roots[selected], root)
        shutil.copyfile(roots["public-1.53.1"] / "forge3d/_forge3d.pyd", root / "forge3d/_forge3d.pyd")
        path = [root]
    probe = identity.probe_lane(python, path, root, native, out / f"{name}-import.log", work)
    probe["logSha256"] = sha256_file(out / f"{name}-import.log")
    env = dict(os.environ, FORGE3D_STUDIO_PYTHON=str(python), PYTHONPATH=os.pathsep.join(map(str, path)),
               PYTHONNOUSERSITE="1", FORGE3D_NO_BOOTSTRAP="1", PYTHONDONTWRITEBYTECODE="1",
               TEMP=str(work), TMP=str(work))
    env.pop("FORGE3D_VERIFY_WHEEL", None)
    args = [str(exe), "--engine-check", "--json"]
    if name != "missing-interpreter":
        args += ["--verify-wheel", str(wheel)]
    log = out / f"{name}-shell.log"
    command = run_cmd(args, cwd=work, env=env, log_path=log, timeout=360)
    raw = log.read_text(encoding="utf-8").split("\n--- STDERR ---\n", 1)[0]
    try:
        response = json.loads(raw)
        engine = response["engine"]
    except (ValueError, KeyError):
        response, engine = {}, {}
    code, readiness = OUTCOMES[name]
    matches = command["exitCode"] == code and engine.get("readiness") == readiness
    imported = probe.get("probe") or {}
    if name in EXPECTED_WHEELS:
        matches = (matches and probe["laneAccepted"] and bool(imported.get("adapter"))
                   and imported.get("softwareFallback") is False
                   and imported["distributionOrigin"]["distVersion"] == wheels[selected]["packageVersion"])
    else:
        matches = matches and not probe["laneAccepted"] and bool(probe["rejectionReasons"])
    matches = matches and shell_matches(name, response, python, root, wheels[selected], imported)
    return {"selectedRoot": str(root), "expectedExit": code, "expectedReadiness": readiness, "engine": engine,
            "command": command, "identity": probe, "passed": bool(matches)}


def run(shell, python, engine_repo, out):
    out.mkdir(parents=True, exist_ok=False)
    report = {"schema": 1, "shellSha256": sha256_file(shell), "interpreterSha256": sha256_file(python),
              "wheels": {}, "probes": {}, "passed": False}
    with tempfile.TemporaryDirectory(prefix="studio-a02-", dir=identity.neutral_temp_parent()) as directory:
        work = Path(directory)
        staged = work / shell.name
        shutil.copyfile(shell, staged)
        if sha256_file(staged) != report["shellSha256"]:
            raise ValueError("Staging changed the shell")
        roots = {}
        for name, (path, expected) in EXPECTED_WHEELS.items():
            entry = inspect_wheel(path, expected)
            if not entry["matchesExpected"] or entry["recordMismatches"] or not entry["nativeExtension"]:
                raise ValueError(f"Unverified wheel {name}")
            report["wheels"][name] = entry
            roots[name] = extract_wheel(path, work / name)
        report["modules"] = identity.compare_modules_against_pin(engine_repo, {
            "control-98040910": roots["pinned-control-98040910"], "public-1.49.0": roots["public-1.49.0"],
            "public-1.53.1": roots["public-1.53.1"]})
        for name in OUTCOMES:
            print(f"A02 {name}", flush=True)
            result = examine(name, work, roots, report["wheels"], python, staged, out)
            report["probes"][name] = result
            (out / f"{name}.json").write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
    prefixes = {record["identity"]["probe"]["sysPrefix"] for key, record in report["probes"].items()
                if key in EXPECTED_WHEELS and record["identity"].get("probe")}
    report["passed"] = (len(prefixes) == 1 and report["modules"]["lanes"]["control-98040910"]["allFourMatchPin"]
                        and not report["modules"]["lanes"]["public-1.49.0"]["allFourMatchPin"]
                        and all(result["passed"] for result in report["probes"].values()))
    (out / "identities.json").write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for key in ("shell", "python-exe", "engine-repo", "out"):
        parser.add_argument("--" + key, type=Path, required=True)
    args = parser.parse_args()
    result = run(args.shell.resolve(), args.python_exe.resolve(), args.engine_repo.resolve(), args.out.resolve())
    raise SystemExit(0 if result["passed"] else 1)
