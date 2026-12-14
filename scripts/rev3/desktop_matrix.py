"""Run registered Windows desktop checks against hash-verified E02 extractions.

Only an owner-initiated interactive qualification host may run these in CI.
Keep the local logs and profiles private. Clean installation, signing and reader
evidence are separate gates, never inferred from these extraction results.
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
from datetime import datetime, timezone
from pathlib import Path
import re
import subprocess
import sys
import tempfile

ROOT = Path(__file__).resolve().parents[2]
HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "scripts/phase-e"))
from checks import read, require, sha, write
from e01_matrix import EXPECTED_WHEELS, C07_NATIVE_SHA256, OIDN_VENV_PY, extract_wheel
from run_e_evidence import FIELD_SHELL, snapshot, verify_packages

EDITIONS = ("Offline", "Standard")
# Run every project operation on each edition. The renderer-specific GPU
# and timing lanes use one copy of the verified byte-identical shell.
DESKTOP = {
    "launch": "5.4", "default-off": "2.6", "profiles": "3.1", "audit-ui": "2.3",
    "keyboard": "2.1", "contrast": "5.2", "layout": "5.3", "workflows": "6.2",
    "replacement": "0.4", "replacements": "0.4", "lifecycle": "1.2",
    "inspector": "2.2", "picker": "1.7", "assets": "1.9", "relinks": "1.10",
    "dataset": "1.10", "layers": "1.11", "camera": "1.14", "exports": "1.4",
    "autosave": "3.10", "status-replies": "3.10", "gpu-lifetime": "3.5",
    "memory": "3.5", "drape": "3.6", "scaling": "6.5", "motion": "3.7",
    "latency": "6.7",
}
SCENES = {"motion", "scaling", "gpu-lifetime"}
BOTH = set(DESKTOP) - SCENES - {"memory", "drape", "latency"}


def cases():
    yield "nvidia-control", "6.4", "inventory", "Offline", ""
    yield "browser-release", "6.2", "browser", "Offline", ""
    for edition in EDITIONS:
        yield f"sockets-{edition}", "2.6", "sockets", edition, ""
    for name in ("icons", "raster-cycles", "service_transport", "rights", "vp11"):
        key = {"icons": "5.1", "raster-cycles": "4.2", "service_transport": "3.9", "rights": "W.4", "vp11": "6.4"}[name]
        yield f"{name}-release", key, name, "Offline", ""
    for tier in ("high", "eco"):
        yield f"low_sun-{tier}", "6.6", "low_sun", "Offline", tier
    for step, edition in (("download", "Standard"), ("switch-offline", "Offline"),
                          ("switch-standard", "Standard"), ("restart", "Standard")):
        yield f"starters-{step}", "W.3", "starters", edition, step
    for name, key in DESKTOP.items():
        for edition in EDITIONS if name in BOTH else ("Offline",):
            if name in SCENES:
                for scene in ("bryce", "swiss"):
                    yield f"{name}-{scene}-{edition}", key, name, edition, scene
            else:
                yield f"{name}-{edition}", key, name, edition, ""


def source():
    def git(*args):
        return subprocess.check_output(["git", *args], cwd=ROOT)
    paths = git("ls-files", "-co", "--exclude-standard", "-z").decode().strip("\0").split("\0")
    files = {path: sha(ROOT / path) if (ROOT / path).is_file() else None for path in sorted(set(paths))
             if not path.startswith(("assets/", "docs/", "vendor/"))}
    return dict(codeInputs=hashlib.sha256(json.dumps(files, sort_keys=True).encode()).hexdigest(),
                diffSha256=hashlib.sha256(git("diff", "HEAD", "--binary")).hexdigest(),
                sourceSha=git("rev-parse", "HEAD").decode().strip()), files


def utc():
    return datetime.now(timezone.utc).isoformat()


def verify_frontend_hashes(files, built, embedded):
    # Tauri serializes index.html with CSP attributes. The standalone
    # browser still needs the exact Vite document and the same static files.
    require(files == built and built.get("index.html"), "Desktop test frontend differs from Vite inputs")
    require(files.keys() == embedded.keys() and embedded["index.html"], "Incomplete embedded frontend")
    require(all(v == embedded[k] for k, v in files.items() if k != "index.html"),
            "Embedded assets differ from tested files")


def worktree_roots():
    entries = subprocess.check_output(["git", "worktree", "list", "--porcelain", "-z"], cwd=ROOT)
    return {Path(entry[9:].decode("utf-8")).resolve() for entry in entries.split(b"\0")
            if entry.startswith(b"worktree ")}


def qualification_output(path):
    # The desktop app intentionally refuses projects opened through a junction.
    # Allow a linked run only at the identical location in another checkout of this repo.
    lexical = Path(os.path.abspath(path))
    base = ROOT / "output" / "qualification"
    require(lexical.is_relative_to(base), "Keep evidence in this worktree")
    out = lexical.resolve()
    if not out.is_relative_to(base):
        require(out in {root / lexical.relative_to(ROOT) for root in worktree_roots()},
                "Linked evidence must use the same path in a registered worktree")
    require((out / "rev3").resolve() == out / "rev3", "Link the run root, not its rev3 child")
    return out


def execute(args):
    out, base = qualification_output(args.out), args.e02.resolve()
    require(re.fullmatch(r"[a-z0-9-]{1,36}", args.prefix), "Use a fresh short run prefix")
    registry = list(cases())
    keys = [row[0] for row in registry]
    require(len(keys) == len(set(keys)) and set(args.only or []) <= set(keys), "Unknown or duplicate case ID")
    selected = [row for row in registry if not args.only or row[0] in args.only]
    package = args.packages.resolve() if args.packages else base / "packages"
    extracted, payload = base / "extracted", base / "payload-verification.json"
    baseline = snapshot()
    fingerprint = baseline["product"]["sourceFingerprint"]
    verified = verify_packages(package, extracted, payload, fingerprint)
    frontend = base / "tested-frontend"
    if not frontend.is_dir():
        frontend = package / "frontend"
    report = read(payload)
    expected_frontend = report["embeddedFrontendHashes"]

    def verify_frontend():
        files = {path.relative_to(frontend).as_posix(): sha(path)
                 for path in frontend.rglob("*") if path.is_file()}
        verify_frontend_hashes(files, report["frontendHashes"], expected_frontend)
        # Re-read the marked executable. Match its full manifest and verify
        # the reserialized HTML title and every script and stylesheet URL.
        shell = extracted / "Offline/forge3d-studio-shell.exe"
        require(sha(shell) == verified["shellSha256"], "Stale embedded frontend executable")
        manifest = subprocess.check_output([
            "node", "--input-type=module", "-e",
            "import {verifyEmbeddedFrontend} from './scripts/package-windows-inputs.mjs';"
            "import {readFileSync} from 'node:fs'; import {join} from 'node:path';"
            "const [exe, dir, file] = process.argv.slice(1);"
            "const entries = JSON.parse(readFileSync(file, 'utf8')).frontendHashes;"
            "const hashes = Object.fromEntries(Object.entries(entries).map(([k, v]) => [join(dir, k), v]));"
            "console.log(JSON.stringify(verifyEmbeddedFrontend(exe, dir, hashes)));",
            str(shell), str(frontend), str(payload),
        ], cwd=ROOT)
        require(json.loads(manifest) == expected_frontend, "Changed embedded manifest")

    verify_frontend()
    inputs, files = source()
    results = {}
    root = out / "rev3" / "6.1" / args.prefix
    root.mkdir(exist_ok=False, parents=True)
    write(root / "source.json", files)
    control = args.baseline.resolve() if args.baseline else out / "rev3" / "0.1" / "control"
    state = dict(registered=keys, selected=[r[0] for r in selected], full=False, passed=False,
                 packages=verified, inputs=inputs, results=results, started=utc())
    index = root / "matrix.json"
    write(index, state)
    py = str(OIDN_VENV_PY)
    field = args.field_shell.resolve()
    node = ["node", "--experimental-strip-types"]
    shared = root / "switches"
    with tempfile.TemporaryDirectory(prefix="studio-matrix-") as temp:
        engines = {}
        for profile in ("c07-candidate", "pinned-control-98040910"):
            wheel, expected = EXPECTED_WHEELS[profile]
            require(sha(wheel) == expected, f"Wrong wheel for {profile}")
            directory = extract_wheel(wheel, Path(temp) / profile)
            if profile == "c07-candidate":
                require(sha(directory / "forge3d/_forge3d.pyd") == C07_NATIVE_SHA256, "Wrong native binary")
            engines[profile] = dict(FORGE3D_VERIFY_WHEEL=str(wheel), PYTHONPATH=str(directory))
        for name, key, suite, edition, case in selected:
            candidate = engines["c07-candidate"]
            pinned = engines["pinned-control-98040910"]
            shell = extracted / edition / "forge3d-studio-shell.exe"
            work = out / "rev3" / key / f"{args.prefix}-{name}"
            work.mkdir(exist_ok=False, parents=True)
            ui = work / "ui"
            extra = dict(candidate, FORGE3D_STUDIO_PYTHON=py, PYTHONDONTWRITEBYTECODE="1",
                         PYTHONNOUSERSITE="1", FORGE3D_NO_BOOTSTRAP="1",
                         FORGE3D_STUDIO_REPLAY_FRONTEND=str(frontend))
            if suite in DESKTOP:
                cmd = [*node, f"scripts/rev3/{suite}.mjs", "--exe", shell, "--out", ui,
                       "--edition", f"extracted-{edition}", "--resources", extracted / "Offline"]
                if edition == "Standard" and suite not in ("launch", "profiles"):
                    cmd.append("--seed")
                if case:
                    cmd.extend(["--cases", case])
            elif suite == "browser":
                cmd = [*node, "scripts/rev3/browser.mjs", frontend, ui]
            elif suite == "inventory":
                cmd = [*node, "scripts/rev3/gpu-inventory.mjs", "--nvidia-control"]
            elif suite == "sockets":
                cmd = ["pwsh", "-NoProfile", "-NonInteractive", "-File", "scripts/rev3/default-off.ps1",
                       "-Shell", shell, "-Evidence", ui]
                extra["FORGE3D_STUDIO_PYTHON"] = str(work / "absent-python.exe")
            elif suite == "starters":
                cmd = [*node, "scripts/rev3/starters.mjs", shell, package / "provenance.json", shared, case]
            elif suite == "vp11":
                extra.update(FORGE3D_E03_FIELD_PYTHONPATH=pinned["PYTHONPATH"],
                             FORGE3D_E03_FIELD_VERIFY_WHEEL=pinned["FORGE3D_VERIFY_WHEEL"])
                cmd = [*node, "scripts/vp11.mjs", "--packaged", "--shell", shell, "--out", ui, "--field-shell", field]
                if args.field:
                    cmd.extend(["--field", args.field.resolve()])
            elif suite == "icons":
                cmd = [py, "scripts/rev3/icons.py", ui, package, "--extracted",
                       *(extracted / v / f for v in EDITIONS for f in ("forge3d-studio-shell.exe", "uninstall.exe"))]
            elif suite == "raster-cycles":
                cmd = [*node, "scripts/rev3/raster-cycles.mjs", work]
            elif suite == "service_transport":
                cmd = [py, "scripts/rev3/service_transport.py", ui]
            elif suite == "rights":
                cmd = [sys.executable, "scripts/rev3/rights.py", "--folder", extracted, "--wheel",
                       candidate["FORGE3D_VERIFY_WHEEL"], "--out", work / "rights.json",
                       "--archive", payload, "--frontend", frontend]
            elif suite == "low_sun":
                extra.update(pinned)
                cmd = [*node, "scripts/rev3/low_sun.mjs", control / "Offline" / shell.name, shell,
                       control / "payload.json", payload, ui, case]
            else:
                raise ValueError(f"No command for {suite}")
            commands = [[str(x) for x in cmd]]
            if suite == "low_sun":
                commands.append([py, "scripts/rev3/banding.py", str(ui)])
            log, receipt = work / "raw.log", work / "run.json"
            results[name] = receipt.relative_to(out).as_posix()
            record = dict(inputs, id=name, check=key, start=utc(), cwd=str(ROOT), command=commands[0],
                          commands=commands, env=extra, log=log.relative_to(out).as_posix(), reviewer="pending",
                          wheel=sha(Path(extra["FORGE3D_VERIFY_WHEEL"])), shellSha256=verified["shellSha256"],
                          sourceFingerprint=fingerprint, edition=edition, passed=False, exitCodes=[])
            if suite == "browser":
                record.update(edition="standalone Chromium", wheel=None, simulatedIpc=True)
            write(receipt, record)
            write(index, state)
            print("START", name, flush=True)
            with tempfile.TemporaryDirectory(prefix="studio-ui-", dir=temp, ignore_cleanup_errors=True) as scratch:
                env = dict(os.environ, **extra, FORGE3D_EVIDENCE_SCRATCH=scratch)
                for k in ("FORGE3D_STUDIO_DEM", "FORGE3D_STUDIO_PROFILE_DIR", "WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"):
                    env.pop(k, None)
                with log.open("xb") as output:
                    try:
                        require(sha(shell) == verified["shellSha256"], "Stale shell")
                        for command in commands:
                            result = subprocess.run(command, cwd=ROOT, env=env, stdin=subprocess.DEVNULL,
                                                    stdout=output, stderr=subprocess.STDOUT)
                            record["exitCodes"].append(result.returncode)
                            if result.returncode:
                                break
                        if suite in DESKTOP and result.returncode == 0:
                            identity = read(ui / "identity.json")
                            require(not identity["dev"] and identity["exeSha256"] == verified["shellSha256"] and
                                    identity["wheelSha256"] == record["wheel"], "Unbound app")
                            require(json.loads((ui / "events.jsonl").read_text(encoding="utf-8").splitlines()[-1])["kind"]
                                    == "completed", "Missing terminal observation")
                        if suite == "browser" and result.returncode == 0:
                            browser = read(ui / "browser.json")
                            require(browser["passed"] and browser["entry"]["sha256"] ==
                                    expected_frontend[browser["entry"]["url"].lstrip("/")], "Unbound browser")
                        require(sha(shell) == verified["shellSha256"], "Shell changed during replay")
                    except Exception as error:
                        output.write(str(error).encode())
                        record["exitCodes"].append(127)
            rc = record["exitCodes"][-1]
            record.update(exitCode=rc, end=utc(), passed=rc == 0, logSha256=sha(log))
            write(receipt, record)
            print("EXIT", name, rc, flush=True)
    verify_frontend()
    require(source() == (inputs, files) and snapshot() == baseline, "Changed desktop inputs")
    require(verify_packages(package, extracted, payload, fingerprint) == verified, "Changed package")
    state.update(full=keys == list(results), finished=utc(),
                 passed=all(read(out / path)["passed"] for path in results.values()))
    write(index, state)
    return state["passed"]


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--e02", type=Path, required=True)
    parser.add_argument("--packages", type=Path)
    parser.add_argument("--baseline", type=Path)
    parser.add_argument("--field-shell", type=Path, default=FIELD_SHELL)
    parser.add_argument("--field", type=Path)
    parser.add_argument("--prefix", default="packaged")
    parser.add_argument("--only", action="append", choices=[row[0] for row in cases()])
    raise SystemExit(0 if execute(parser.parse_args()) else 1)
