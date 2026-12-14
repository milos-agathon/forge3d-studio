"""Phase E (E02) Windows Payload Packaging, Independent Extraction, Fault Injection, and App Verification.

Covers E02 Definition of Done:
1. Build Standard (downloadBootstrapper, 0 terrain, 0 WebView2) and Offline
   (offlineInstaller, verified Microsoft x64 WebView2 runtime, 8 pinned starter
   files totaling 316,003,299 bytes) from one isolated tested frontend and shell.
2. Independently extract both NSIS archives via 7z (-tNsis), compare shells
   byte-for-byte including __TAURI_BUNDLE_TYPE_VAR_NSS marker, verify every
   frontend file, verify PE Anvil Peak icon groups on shell + setups + uninstallers,
   verify Authenticode signature on the embedded Microsoft WebView2 runtime, and
   prove all 3 fault injections (LFS pointer, altered cached WebView2, stale
   frontend) stop packaging or verification.
3. Launch extracted Standard and Offline shells outside the repo in disposable
   profiles to verify:
   - Actual engine identity across C07 candidate, pinned control, public 1.53.1,
     and absent engine (missing-engine guidance)
   - Empty without internet, all 5 starter paths, shared Swiss DEM reuse
     (234,276,875 B for land cover), corrupt cache rejection, offline restart,
     and downloads never replacing an open project.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[2]
MAIN_REPO = REPO.parents[1] if REPO.parent.name == ".worktrees" else REPO
MAIN_REPO = Path(os.environ.get("FORGE3D_STUDIO_QUALIFICATION_ROOT", MAIN_REPO)).resolve()

CACHED_WEBVIEW2_EXE = (
    MAIN_REPO
    / "output"
    / "playwright"
    / "anvil-peak"
    / "rev3"
    / "qualification-20261207T170938732Z"
    / "packaging-dependencies"
    / "MicrosoftEdgeWebView2RuntimeInstallerX64.exe"
)
CACHED_WEBVIEW2_SHA256 = "e5b687c6ac28691e4d367f2f697e702f387cac7d41c3eacb28a81af1661ad81b"
NSIS_7Z_EXE = (
    MAIN_REPO
    / "output"
    / "playwright"
    / "anvil-peak"
    / "rev3"
    / "qualification-20261207T170938732Z"
    / "packaging-dependencies"
    / "nsis-reader"
    / "7z.exe"
)
LOCAL_NSIS_CACHE = MAIN_REPO / "target" / ".tauri" / "NSIS"


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def validate_starter_file(path: Path, *, expected_bytes: int, expected_sha256: str) -> dict[str, Any]:
    if not path.is_file():
        return {"ok": False, "reason": "missing_file"}
    with path.open("rb") as file:
        head = file.read(64)
    if head.startswith(b"version https://git-lfs.github.com/spec/v1"):
        return {"ok": False, "reason": "lfs_pointer_detected", "bytes": path.stat().st_size}
    size = path.stat().st_size
    if size != expected_bytes:
        return {"ok": False, "reason": f"size_mismatch:{size}!={expected_bytes}"}
    actual = sha256_file(path)
    if actual.lower() != expected_sha256.lower():
        return {"ok": False, "reason": f"sha256_mismatch:{actual}!={expected_sha256}"}
    return {"ok": True, "bytes": size, "sha256": actual}


def validate_cached_webview2(path: Path, *, expected_sha256: str) -> dict[str, Any]:
    if not path.is_file():
        return {"ok": False, "reason": "missing_file"}
    actual = sha256_file(path)
    if actual.lower() != expected_sha256.lower():
        return {"ok": False, "reason": f"sha256_mismatch:{actual}!={expected_sha256}"}
    return {"ok": True, "bytes": path.stat().st_size, "sha256": actual}


def compare_frontend_trees(packaged_dir: Path, tested_dir: Path) -> dict[str, Any]:
    mismatches: list[dict[str, Any]] = []
    packaged_files = sorted(p for p in packaged_dir.rglob("*") if p.is_file())
    for p in packaged_files:
        rel = p.relative_to(packaged_dir).as_posix()
        other = tested_dir / rel
        if not other.is_file():
            mismatches.append({"file": rel, "reason": "missing_in_tested"})
            continue
        h1, h2 = sha256_file(p), sha256_file(other)
        if h1 != h2:
            mismatches.append({"file": rel, "reason": "hash_mismatch", "packaged": h1, "tested": h2})
    return {"ok": len(mismatches) == 0, "checkedFiles": len(packaged_files), "mismatches": mismatches}


def verify_authenticode_signature(exe_path: Path) -> dict[str, Any]:
    ps = (
        "$s = Get-AuthenticodeSignature -LiteralPath $env:FORGE3D_E02_SIGNATURE_FILE; "
        "@{Status=$s.Status.ToString(); Subject=$s.SignerCertificate.Subject; "
        "Issuer=$s.SignerCertificate.Issuer; Thumbprint=$s.SignerCertificate.Thumbprint} | ConvertTo-Json -Compress"
    )
    # Windows PowerShell must load the security module shipped with its own
    # engine, even when the qualification runner was started by PowerShell 7.
    env = {key: value for key, value in os.environ.items() if key.upper() != "PSMODULEPATH"}
    env["FORGE3D_E02_SIGNATURE_FILE"] = str(exe_path)
    shell = shutil.which("powershell.exe") or "pwsh"
    proc = subprocess.run([shell, "-NoProfile", "-Command", ps], capture_output=True, text=True, timeout=300, env=env)
    if proc.returncode != 0:
        return {"ok": False, "error": proc.stderr.strip()}
    info = json.loads(proc.stdout.strip())
    info["ok"] = info.get("Status") == "Valid" and "Microsoft Corporation" in (info.get("Subject") or "")
    return info


def inject_lfs_pointer() -> dict[str, Any]:
    """Run the shipping Offline packager on an isolated checkout with a real pointer path."""
    with tempfile.TemporaryDirectory(prefix="e02-lfs-") as temp:
        fixture = Path(temp)
        for name in (
            "scripts/package-windows.mjs", "scripts/package-windows-inputs.mjs", "scripts/package-windows-nsis.mjs",
            "src-tauri/tauri.conf.json", "src-tauri/tauri.offline.conf.json",
            "src-tauri/src/starters.rs",
        ):
            dest = fixture / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(REPO / name, dest)
        starter = "assets/gpkg/Mount_Fuji_places.gpkg"
        pointer = fixture / starter
        pointer.parent.mkdir(parents=True)
        pointer.write_text(
            "version https://git-lfs.github.com/spec/v1\n"
            "oid sha256:9e46ad2e55ba9b945b3dc5c29ad29e80d881a32d4a90ecf8a2637f864567a530\n"
            "size 106496\n",
            encoding="utf-8",
        )
        env = dict(os.environ)
        env.pop("FORGE3D_STUDIO_WEBVIEW2_OFFLINE_EXE", None)
        env.pop("FORGE3D_STUDIO_WEBVIEW2_OFFLINE_SHA256", None)
        env["FORGE3D_STUDIO_PACKAGE_OUT"] = str(fixture / "packages")
        proc = subprocess.run(
            ["node", "scripts/package-windows.mjs", "offline"], cwd=fixture,
            env=env, capture_output=True, text=True, timeout=60,
        )
        output = proc.stdout + proc.stderr
        return {
            "input": starter,
            "exitCode": proc.returncode,
            "stoppedPackaging": proc.returncode != 0 and f"Check Git LFS for {starter}" in output
            and not (fixture / "packages").exists() and not (fixture / "target").exists(),
            "output": output.strip(),
        }


def run_negative_fault_injections(pkg_out: Path, tested_frontend: Path, out_dir: Path) -> dict[str, Any]:
    """Run real packaging/verification negative controls in disposable directories."""
    node_exe = shutil.which("node.exe") or shutil.which("node") or "node"
    faults: dict[str, Any] = {}
    fault_parent = REPO / "output" / "phase-e"
    fault_parent.mkdir(parents=True, exist_ok=True)

    # Fault 1: Altered cached WebView2 installer stops scripts/package-windows.mjs immediately
    with tempfile.TemporaryDirectory(prefix="e02-fault-wv2-", dir=fault_parent) as td:
        fault_root = Path(td)
        bad_wv2 = Path(td) / "MicrosoftEdgeWebView2RuntimeInstallerX64.exe"
        bad_wv2.write_bytes(b"tampered-webview2-installer-bytes")
        env = dict(os.environ)
        env["FORGE3D_STUDIO_PACKAGE_OUT"] = str(fault_root / "packages")
        env["FORGE3D_STUDIO_WEBVIEW2_OFFLINE_EXE"] = str(bad_wv2)
        env["FORGE3D_STUDIO_WEBVIEW2_OFFLINE_SHA256"] = CACHED_WEBVIEW2_SHA256
        proc = subprocess.run(
            [node_exe, "scripts/package-windows.mjs", "offline"],
            cwd=str(REPO),
            env=env,
            capture_output=True,
            text=True,
            timeout=60,
        )
        faults["alteredCachedWebView2"] = {
            "exitCode": proc.returncode,
            "stoppedPackaging": proc.returncode != 0 and "matching SHA-256" in (proc.stdout + proc.stderr),
            "output": (proc.stdout + proc.stderr).strip()[-400:],
        }

    # Fault 2: Stale frontend stops verify_payloads.mjs immediately
    with tempfile.TemporaryDirectory(prefix="e02-fault-fe-") as td:
        stale_fe = Path(td) / "stale-frontend"
        shutil.copytree(tested_frontend, stale_fe)
        idx = stale_fe / "index.html"
        idx.write_text(idx.read_text(encoding="utf-8") + "\n<!-- stale -->\n", encoding="utf-8")
        proc = subprocess.run(
            [
                node_exe,
                "scripts/phase-e/verify_payloads.mjs",
                str(pkg_out),
                str(NSIS_7Z_EXE),
                str(Path(td) / "scratch"),
                str(stale_fe),
                str(Path(td) / "report.json"),
            ],
            cwd=str(REPO),
            capture_output=True,
            text=True,
            timeout=60,
        )
        faults["staleFrontend"] = {
            "exitCode": proc.returncode,
            "stoppedVerification": proc.returncode != 0 and "stale_frontend_mismatch" in (proc.stdout + proc.stderr),
            "output": (proc.stdout + proc.stderr).strip()[-400:],
        }

    faults["lfsPointer"] = inject_lfs_pointer()

    (out_dir / "negative-faults.json").write_text(json.dumps(faults, indent=2) + "\n", encoding="utf-8")
    return faults


def missing_engine_guidance_ok(row: dict[str, Any]) -> bool:
    """Reject generic or stale advice even on a software-only Windows guest."""
    from e01_matrix import EXPECTED_WHEELS

    wheel, digest = EXPECTED_WHEELS["c07-candidate"]
    for key in ("output", "remediation"):
        text = row.get(key)
        if not isinstance(text, str) or wheel.name not in text:
            return False
        if not re.search(rf"SHA-256\s+{digest}\b", text):
            return False
        if not all(re.search(rf"\b{name}\b", text) for name in ("FORGE3D_STUDIO_PYTHON", "FORGE3D_VERIFY_WHEEL")):
            return False
        if re.search(r"\bpip\s+install\s+forge3d\b", text, re.IGNORECASE):
            return False
    return (row.get("exitCode") == row.get("jsonExitCode") == 1
            and row.get("readiness") == "missing" and row.get("available") is False)


def verify_extracted_engine_checks(
    extracted_shell: Path, variant: str, out_dir: Path, *,
    python: Path | None = None, wheel_root: Path | None = None, require_hardware: bool = True,
) -> dict[str, Any]:
    """Run --engine-check on an extracted app executable outside the repo across all 4 engine states."""
    import e01_matrix

    lanes_root = Path(tempfile.mkdtemp(prefix=f"e02-engine-{variant.lower()}-"))
    oidn_py = str(python or e01_matrix.OIDN_VENV_PY)
    if not Path(oidn_py).is_file():
        raise FileNotFoundError(f"Missing qualification interpreter {oidn_py}")
    checks: dict[str, Any] = {}
    neutral_cwd = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "Temp"
    if not neutral_cwd.is_dir():
        neutral_cwd = Path(tempfile.gettempdir())
    try:
        for lane_name, expected_exit, expected_profile in (
            ("c07-candidate", 0, "forge3d.adapter.v1/candidate-mapscene-frame"),
            ("pinned-control-98040910", 0, "forge3d.adapter.v1/pinned-control"),
            ("public-1.53.1", 2, "forge3d.adapter.v1/public-1.53-limited"),
        ):
            whl_path, expected_sha = e01_matrix.EXPECTED_WHEELS[lane_name]
            if wheel_root is not None:
                whl_path = wheel_root / lane_name / whl_path.name
            assert sha256_file(whl_path) == expected_sha, f"Wrong wheel for {lane_name}"
            extracted = e01_matrix.extract_wheel(whl_path, lanes_root / lane_name)
            native_sha = sha256_file(extracted / "forge3d" / "_forge3d.pyd")
            env = dict(os.environ)
            env["PYTHONNOUSERSITE"] = "1"
            env["FORGE3D_NO_BOOTSTRAP"] = "1"
            env["FORGE3D_STUDIO_PYTHON"] = oidn_py
            env["PYTHONPATH"] = str(extracted)
            env.pop("FORGE3D_VERIFY_WHEEL", None)
            log = out_dir / f"engine-{variant.lower()}-{lane_name}.log"
            check = e01_matrix.run_cmd(
                [str(extracted_shell), "--engine-check", "--json", "--verify-wheel", str(whl_path)],
                cwd=neutral_cwd, env=env, log_path=log, timeout=360,
            )
            stdout = log.read_text(encoding="utf-8").split("\n--- STDERR ---\n", 1)[0]
            try:
                parsed = json.loads(stdout) if stdout.lstrip().startswith("{") else {}
            except json.JSONDecodeError:
                parsed = {}
            eng = parsed.get("engine") or {}
            identity = eng.get("identity") or {}
            expected_readiness = "verified" if expected_exit == 0 else "limited"
            correct_identity = (identity.get("wheelSha256") == expected_sha
                                and identity.get("nativeExtensionSha256") == native_sha)
            checks[lane_name] = {
                "exitCode": check["exitCode"],
                "expectedExitCode": expected_exit,
                "log": check["log"],
                "adapterProfile": eng.get("adapterProfile"),
                "readiness": eng.get("readiness"),
                "adapter": eng.get("adapter"),
                "backend": eng.get("backend"),
                "software": eng.get("software"),
                "detail": eng.get("detail"),
                "candidatesTried": parsed.get("candidatesTried", []),
                "wheelSha256": identity.get("wheelSha256"),
                "nativeSha256": identity.get("nativeExtensionSha256"),
                "passed": check["exitCode"] == expected_exit and eng.get("adapterProfile") == expected_profile
                and eng.get("readiness") == expected_readiness and correct_identity
                and (eng.get("software") is False or (not require_hardware and eng.get("software") is True)),
            }

        # Missing engine guidance
        env_absent = dict(os.environ)
        env_absent["PYTHONNOUSERSITE"] = "1"
        env_absent["FORGE3D_NO_BOOTSTRAP"] = "1"
        env_absent["FORGE3D_STUDIO_PYTHON"] = str(lanes_root / "missing-python.exe")
        env_absent.pop("PYTHONPATH", None)
        env_absent.pop("FORGE3D_VERIFY_WHEEL", None)
        env_absent["PATH"] = r"C:\Windows\System32"
        log = out_dir / f"engine-{variant.lower()}-absent.log"
        check = e01_matrix.run_cmd(
            [str(extracted_shell), "--engine-check"],
            cwd=neutral_cwd, env=env_absent,
            log_path=log, timeout=120,
        )
        guidance_text = log.read_text(encoding="utf-8").split("\n--- STDERR ---\n", 1)[0]
        json_log = out_dir / f"engine-{variant.lower()}-absent-json.log"
        structured = e01_matrix.run_cmd(
            [str(extracted_shell), "--engine-check", "--json"], cwd=neutral_cwd, env=env_absent,
            log_path=json_log, timeout=120,
        )
        response = json.loads(json_log.read_text(encoding="utf-8").split("\n--- STDERR ---\n", 1)[0])
        engine = response["engine"]
        missing = {
            "exitCode": check["exitCode"],
            "log": check["log"],
            "jsonExitCode": structured["exitCode"],
            "jsonLog": structured["log"],
            "readiness": engine.get("readiness"),
            "available": engine.get("available"),
            "remediation": engine.get("remediation"),
            "output": guidance_text.partition("remedies:")[2].strip(),
        }
        missing["hasGuidance"] = missing_engine_guidance_ok(missing)
        missing["passed"] = missing["hasGuidance"] and response["exitCode"] == structured["exitCode"]
        checks["absent-engine"] = missing
    finally:
        shutil.rmtree(lanes_root, ignore_errors=True)

    (out_dir / f"engine-checks-{variant.lower()}.json").write_text(json.dumps(checks, indent=2) + "\n", encoding="utf-8")
    return checks


def package_path(path: Path) -> Path:
    """Preserve checkout-relative frontend keys when a package is on a linked volume."""
    absolute = Path(os.path.abspath(path))
    if not absolute.samefile(path.resolve(strict=True)):
        raise ValueError(f"Package alias changes the selected directory: {path}")
    return absolute


def run_e02(out_dir: Path, *, existing_pkg_dir: Path | None = None,
            tested_frontend: Path | None = None) -> dict[str, Any]:
    out_dir = out_dir.resolve()
    existing_pkg_dir = package_path(existing_pkg_dir) if existing_pkg_dir else None
    out_dir.mkdir(parents=True, exist_ok=True)
    node_exe = shutil.which("node.exe") or shutil.which("node") or "node"
    npm_exe = shutil.which("npm.cmd") or shutil.which("npm") or "npm"

    # Ensure local NSIS tools are cached inside worktree target/.tauri/NSIS for offline cached-WebView2 compile
    worktree_nsis = REPO / "target" / ".tauri" / "NSIS"
    if not (worktree_nsis / "makensis.exe").is_file() and LOCAL_NSIS_CACHE.is_dir():
        worktree_nsis.parent.mkdir(parents=True, exist_ok=True)
        shutil.copytree(LOCAL_NSIS_CACHE, worktree_nsis, dirs_exist_ok=True)

    # 1. Build the independent reference away from any existing replay output.
    if tested_frontend is None:
        tested_frontend = out_dir / "tested-frontend"
        print("[E02] Building independent tested frontend ...", flush=True)
        fe_proc = subprocess.run([npm_exe, "run", "build", "--", "--outDir", str(tested_frontend), "--emptyOutDir"],
                                 cwd=str(REPO), capture_output=True, text=True, timeout=1800)
        (out_dir / "npm-build.log").write_text(fe_proc.stdout + "\n" + fe_proc.stderr, encoding="utf-8")
        assert fe_proc.returncode == 0, f"npm run build failed: {fe_proc.stderr}"
    else:
        tested_frontend = tested_frontend.resolve(strict=True)
        if not (tested_frontend / "index.html").is_file():
            raise ValueError(f"Missing tested frontend index.html: {tested_frontend}")
        print(f"[E02] Comparing with the independently built frontend at {tested_frontend}", flush=True)

    # 2. Verify cached Microsoft WebView2 runtime Authenticode signature & SHA-256 BEFORE packaging
    assert CACHED_WEBVIEW2_EXE.is_file(), f"Missing cached WebView2 installer: {CACHED_WEBVIEW2_EXE}"
    wv2_hash_check = validate_cached_webview2(CACHED_WEBVIEW2_EXE, expected_sha256=CACHED_WEBVIEW2_SHA256)
    wv2_sig_check = verify_authenticode_signature(CACHED_WEBVIEW2_EXE)
    assert wv2_hash_check["ok"], wv2_hash_check
    assert wv2_sig_check["ok"], wv2_sig_check

    # 3. Package both Standard & Offline installers from one isolated frontend and shell
    pkg_out = existing_pkg_dir or (out_dir / "packages")
    if existing_pkg_dir is None:
        print(f"[E02] Packaging both Windows x64 installers into {pkg_out} ...", flush=True)
        pkg_env = dict(os.environ)
        pkg_env["FORGE3D_STUDIO_PACKAGE_OUT"] = str(pkg_out)
        pkg_env["FORGE3D_STUDIO_WEBVIEW2_OFFLINE_EXE"] = str(CACHED_WEBVIEW2_EXE)
        pkg_env["FORGE3D_STUDIO_WEBVIEW2_OFFLINE_SHA256"] = CACHED_WEBVIEW2_SHA256
        pkg_env["FORGE3D_STUDIO_LOCAL_BUNDLE_TOOLS"] = "1"
        t0 = time.perf_counter()
        packaging_log = out_dir / "package-windows.log"
        with packaging_log.open("wb") as stream:
            pkg_proc = subprocess.run(
                [node_exe, "scripts/package-windows.mjs", "both"],
                cwd=str(REPO), env=pkg_env, stdout=stream, stderr=subprocess.STDOUT, timeout=3600,
            )
        pkg_elapsed = round((time.perf_counter() - t0) * 1000.0, 1)
        assert pkg_proc.returncode == 0, f"package-windows.mjs failed ({pkg_proc.returncode}). See {packaging_log}"
    else:
        pkg_elapsed = 0.0

    # 4. Independently extract and verify both NSIS archives
    extract_dir = out_dir / "extracted"
    if extract_dir.exists():
        shutil.rmtree(extract_dir)
    payload_report_path = out_dir / "payload-verification.json"
    print("[E02] Independently extracting and verifying NSIS payloads via 7z ...", flush=True)
    vp_proc = subprocess.run(
        [
            node_exe,
            "scripts/phase-e/verify_payloads.mjs",
            str(pkg_out),
            str(NSIS_7Z_EXE),
            str(extract_dir),
            str(tested_frontend),
            str(payload_report_path),
        ],
        cwd=str(REPO),
        capture_output=True,
        text=True,
        timeout=300,
    )
    (out_dir / "verify-payloads.log").write_text(vp_proc.stdout + "\n" + vp_proc.stderr, encoding="utf-8")
    assert vp_proc.returncode == 0, f"verify_payloads.mjs failed: {vp_proc.stderr}"
    payload_report = json.loads(payload_report_path.read_text(encoding="utf-8"))

    # 5. Verify Authenticode signature on the EXTRACTED WebView2 runtime from Offline NSIS
    extracted_wv2 = extract_dir / "Offline" / "$TEMP" / "MicrosoftEdgeWebView2RuntimeInstaller.exe"
    extracted_wv2_sig = verify_authenticode_signature(extracted_wv2)
    extracted_wv2_hash = validate_cached_webview2(extracted_wv2, expected_sha256=CACHED_WEBVIEW2_SHA256)

    # 6. Verify PE icon resources on shell, both setups, and both extracted uninstallers
    print("[E02] Verifying PE Anvil Peak icon groups ...", flush=True)
    icon_targets = [
        extract_dir / "Standard" / "forge3d-studio-shell.exe",
        extract_dir / "Offline" / "forge3d-studio-shell.exe",
        extract_dir / "Standard" / "uninstall.exe",
        extract_dir / "Offline" / "uninstall.exe",
        pkg_out / "Forge3D-Studio-0.1.0-Windows-x64-Standard.exe",
        pkg_out / "Forge3D-Studio-0.1.0-Windows-x64-Offline.exe",
    ]
    icon_proc = subprocess.run(
        [sys.executable, "scripts/phase-e/verify_pe_icons.py", "src-tauri/icons/icon.ico", *(str(p) for p in icon_targets)],
        cwd=str(REPO),
        capture_output=True,
        text=True,
        timeout=60,
    )
    (out_dir / "pe-icons.json").write_text(icon_proc.stdout, encoding="utf-8")
    icon_report = json.loads(icon_proc.stdout) if icon_proc.returncode == 0 else {"error": icon_proc.stderr}

    # 7. Negative packaging/verification fault injections
    print("[E02] Running negative fault injections (LFS pointer, altered WebView2, stale frontend) ...", flush=True)
    faults = run_negative_fault_injections(pkg_out, tested_frontend, out_dir)

    # 8. Engine identity checks on both extracted executables outside the repo
    print("[E02] Checking engine identity on extracted Standard and Offline shells ...", flush=True)
    engine_checks = {
        "Standard": verify_extracted_engine_checks(extract_dir / "Standard" / "forge3d-studio-shell.exe", "Standard", out_dir),
        "Offline": verify_extracted_engine_checks(extract_dir / "Offline" / "forge3d-studio-shell.exe", "Offline", out_dir),
    }

    # 9. Desktop extracted-app starter & offline/download checks (via e02_desktop_app.mjs if present)
    desktop_results: dict[str, Any] = {}
    desktop_exit = None
    desktop_script = REPO / "scripts" / "phase-e" / "e02_desktop_app.mjs"
    if desktop_script.is_file():
        print("[E02] Running extracted Standard & Offline desktop app checks ...", flush=True)
        import e01_matrix

        desk_out = out_dir / "desktop"
        c07_tmp = Path(tempfile.mkdtemp(prefix="e02-desktop-c07-"))
        try:
            c07_whl = e01_matrix.EXPECTED_WHEELS["c07-candidate"][0]
            c07_dir = e01_matrix.extract_wheel(c07_whl, c07_tmp / "c07")
            oidn_py = str(e01_matrix.OIDN_VENV_PY) if e01_matrix.OIDN_VENV_PY.is_file() else sys.executable
            desktop = e01_matrix.run_cmd(
                [
                    node_exe,
                    str(desktop_script),
                    "--standard-exe",
                    str(extract_dir / "Standard" / "forge3d-studio-shell.exe"),
                    "--offline-exe",
                    str(extract_dir / "Offline" / "forge3d-studio-shell.exe"),
                    "--python",
                    oidn_py,
                    "--wheel-dir",
                    str(c07_dir),
                    "--verify-wheel",
                    str(c07_whl),
                    "--payload-report",
                    str(payload_report_path),
                    "--tested-frontend",
                    str(tested_frontend),
                    "--out",
                    str(desk_out),
                ],
                cwd=REPO, log_path=out_dir / "desktop-app.log", timeout=1800,
            )
        finally:
            shutil.rmtree(c07_tmp, ignore_errors=True)
        desktop_exit = desktop["exitCode"]
        desk_json = desk_out / "e02-desktop-summary.json"
        if desk_json.is_file():
            desktop_results = json.loads(desk_json.read_text(encoding="utf-8"))
        else:
            desktop_results = {"passed": False, "exitCode": desktop_exit, "stderr": desktop["stderrTail"]}

    all_passed = (
        payload_report.get("shellsMatchByteForByte") is True
        and wv2_hash_check["ok"]
        and wv2_sig_check["ok"]
        and extracted_wv2_sig.get("ok") is True
        and extracted_wv2_hash["ok"]
        and icon_proc.returncode == 0
        and all(v.get("stoppedPackaging") or v.get("stoppedVerification") for v in faults.values())
        and all(all(c["passed"] for c in variant_checks.values()) for variant_checks in engine_checks.values())
        and desktop_results.get("passed") is True
        and desktop_exit == 0
    )

    summary = {
        "requirement": "E02",
        "packageDir": str(pkg_out),
        "extractDir": str(extract_dir),
        "testedFrontend": str(tested_frontend),
        "packagingElapsedMs": pkg_elapsed,
        "payloadVerification": payload_report,
        "cachedWebView2Signature": wv2_sig_check,
        "extractedWebView2Signature": extracted_wv2_sig,
        "extractedWebView2Hash": extracted_wv2_hash,
        "peIcons": {"passed": icon_proc.returncode == 0, "targets": icon_report},
        "negativeFaultInjections": faults,
        "extractedEngineChecks": engine_checks,
        "desktopAppChecks": desktop_results,
        "passed": all_passed,
    }
    (out_dir / "e02-summary.json").write_text(json.dumps(summary, indent=2) + "\n", encoding="utf-8")
    print(f"[E02] Done. passed={all_passed}", flush=True)
    return summary


if __name__ == "__main__":
    run_id = "e02-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", nargs="?", type=Path, default=REPO / "output" / "phase-e" / run_id / "E02")
    parser.add_argument("existing", nargs="?", type=Path)
    parser.add_argument("--tested-frontend", type=Path, help="Use an independent production frontend build for byte comparison")
    args = parser.parse_args()
    summary = run_e02(args.out, existing_pkg_dir=args.existing, tested_frontend=args.tested_frontend)
    raise SystemExit(0 if summary["passed"] else 1)
