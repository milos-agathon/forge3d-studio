"""Phase A02: Prove which engine Studio actually loads.

Uses the exact same isolated Python interpreter across lanes, varying only the
selected engine package root. Runs Studio's actual `--engine-check` binary from
a verified neutral sandbox (no ancestor `python/forge3d/__init__.py` within 6
levels of either the shell executable or CWD) and strictly enforces both the
Python import identity AND Studio's own `--engine-check` selection.

Verifies:
  1. Per-lane identity: sys.executable, sys.prefix, sys.path, forge3d.__file__,
     native extension path & SHA-256, distribution origin, GPU adapter, strict
     containment under the selected lane root, AND exact Studio `--engine-check`
     verdict (`FORGE3D_STUDIO_PYTHON`, expected version, zero unexpected versions).
  2. Exact newline-normalized module comparison of geometry.py, io.py,
     map_scene.py, and terrain_params.py against pinned engine commit 98040910,
     plus verification of all three wheel hashes against the roadmap evidence table.
  3. Disposable negative environments:
     - Deliberately shadowed module (broken shadow, competing engine shadow,
       and ancestor-checkout shadow reproduction)
     - Missing explicit interpreter (restricted PATH and live PATH fallback audit)
     - Wrong native extension (corrupted binary requiring `--engine-check` exit 1
       AND swapped 1.53.1 .pyd under control .py rejected by native SHA-256 guard)
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import tempfile
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


ENGINE_CONTROL_COMMIT = "9804091086364a1824ea8bb0e7f9f2a172fddf45"
COMPARE_MODULES = ["geometry.py", "io.py", "map_scene.py", "terrain_params.py"]

EVIDENCE_TABLE_WHEELS = {
    "control_1_49_0": {
        "label": "Studio control 1.49.0 (custom pin 98040910)",
        "expectedVersion": "1.49.0",
        "expectedWheelSha256": "546a9f2f03054024e0a2eaa990a13333d051dd9682358be9b085ba36ab6eefc5",
        "expectedNativeSha256": "2c821c7f9a14dc79cd69faa535309ec43e7e73f1fcd159fec8343c7cb084a3f4",
    },
    "public_1_49_0": {
        "label": "Public PyPI 1.49.0",
        "expectedVersion": "1.49.0",
        "expectedWheelSha256": "ed004b31f601683edb39240e7f91976fb66aa1676a9ca5bc30a148575a42edfc",
    },
    "public_1_53_1": {
        "label": "Public PyPI 1.53.1",
        "expectedVersion": "1.53.1",
        "expectedWheelSha256": "b250fb266f7e4015df1dd5c8402761bdc55bbbdbd0d6cf5e93744f3487c99f71",
        "expectedNativeSha256": "6b498e32328a039ae4db6153dccda98ba976717c6c28fcf6b7eb4ac094471ff1",
    },
}

PROBE_SNIPPET = r"""
import hashlib, importlib, importlib.metadata as meta, inspect, json, pathlib, sys

out = {
    "ok": False,
    "sysExecutable": sys.executable,
    "sysExecutableResolved": str(pathlib.Path(sys.executable).resolve()),
    "sysPrefix": sys.prefix,
    "sysBasePrefix": sys.base_prefix,
    "sysPath": list(sys.path),
    "pythonVersion": sys.version,
}
try:
    import forge3d
    out["forge3dFile"] = getattr(forge3d, "__file__", None)
    out["forge3dPath"] = [str(p) for p in getattr(forge3d, "__path__", [])]
    out["forge3dVersionAttr"] = getattr(forge3d, "__version__", None)
    if out["forge3dFile"] is None:
        out["error"] = "namespace package without __file__"
    else:
        native = importlib.import_module("forge3d._forge3d")
        native_file = getattr(native, "__file__", None)
        out["nativeExtensionPath"] = native_file
        if native_file and pathlib.Path(native_file).is_file():
            data = pathlib.Path(native_file).read_bytes()
            out["nativeExtensionBytes"] = len(data)
            out["nativeExtensionSha256"] = hashlib.sha256(data).hexdigest()
        try:
            dist = meta.distribution("forge3d")
            origin = {"distVersion": dist.version, "distPath": str(getattr(dist, "_path", ""))}
            direct_url = dist.read_text("direct_url.json")
            if direct_url:
                origin["directUrl"] = json.loads(direct_url)
            installer = dist.read_text("INSTALLER")
            if installer:
                origin["installer"] = installer.strip()
            wheel_meta = dist.read_text("WHEEL")
            if wheel_meta:
                origin["wheelTags"] = [l.split(": ", 1)[1].strip() for l in wheel_meta.splitlines() if l.startswith("Tag: ")]
            out["distributionOrigin"] = origin
        except Exception as exc:
            out["distributionOrigin"] = {"error": str(exc)}

        try:
            probe = forge3d.device_probe()
            out["deviceProbe"] = probe
            out["adapter"] = (
                probe.get("name")
                or probe.get("adapter_name")
                or probe.get("adapter")
                or probe.get("device_type")
            )
            out["backend"] = probe.get("backend")
            out["softwareFallback"] = bool(probe.get("software_fallback"))
        except Exception as exc:
            out["deviceProbeError"] = str(exc)

        try:
            caps = forge3d.capabilities()
            out["grantedFeatures"] = sorted(str(x) for x in caps.get("granted", [])) if isinstance(caps, dict) else None
        except Exception as exc:
            out["capabilitiesError"] = str(exc)

        api = {}
        try:
            import forge3d.geometry as fg
            sig = inspect.signature(fg.instance_mesh_gpu_render)
            api["instance_mesh_gpu_render_params"] = list(sig.parameters.keys())
        except Exception as exc:
            api["instance_mesh_gpu_render_error"] = str(exc)
        try:
            import forge3d.io as fio
            api["has_write_hdr"] = hasattr(fio, "write_hdr")
        except Exception as exc:
            api["io_error"] = str(exc)
        try:
            from forge3d.terrain_params import SkySettings
            SkySettings(enabled=True, model="hdri", aerial_perspective=False, sky_exposure=0.7)
            api["sky_accepts_hdri"] = True
        except Exception as exc:
            api["sky_accepts_hdri"] = False
            api["sky_hdri_error"] = str(exc)
        out["apiSurface"] = api
        out["importedModules"] = {
            key: str(pathlib.Path(mod.__file__).resolve())
            for key, mod in list(sys.modules.items())
            if (key == "forge3d" or key.startswith("forge3d.")) and getattr(mod, "__file__", None)
        }
        out["ok"] = True
except Exception as exc:
    out["error"] = f"{type(exc).__name__}: {exc}"

print(json.dumps(out))
"""


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def is_path_under(child: Path, parent: Path) -> bool:
    try:
        child.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


def has_ancestor_forge3d_checkout(path: Path, depth: int = 6) -> Path | None:
    cur = path.resolve()
    for _ in range(depth):
        candidate = cur / "python" / "forge3d" / "__init__.py"
        if candidate.is_file():
            return candidate
        if cur.parent == cur:
            break
        cur = cur.parent
    return None


def neutral_temp_parent() -> Path:
    """Choose a temp parent guaranteed to have NO ancestor `python/forge3d/__init__.py`
    (the host's TEMP may point inside `D:\\forge3d\\cache\\tmp`, which would trigger
    Studio's `python_path_entries()` ancestor checkout lookup)."""
    candidates = []
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        candidates.append(Path(local_app_data) / "Temp")
    user_profile = os.environ.get("USERPROFILE")
    if user_profile:
        candidates.append(Path(user_profile) / "AppData" / "Local" / "Temp")
    candidates.append(Path(tempfile.gettempdir()))
    for cand in candidates:
        if cand.is_dir() and has_ancestor_forge3d_checkout(cand) is None:
            return cand
    raise RuntimeError(f"Could not find a neutral temp directory free of ancestor forge3d checkouts: {candidates}")


def parse_engine_check_output(stdout: str) -> dict[str, Any]:
    verdict_line = None
    verdict_candidate = None
    verdict_version = None
    observed_ok_versions: list[str] = []
    for raw_line in stdout.splitlines():
        line = raw_line.strip()
        m_ok = re.search(r"\bok \(forge3d ([^)]+)\)", line)
        if m_ok:
            observed_ok_versions.append(m_ok.group(1))
        if line.startswith("engine:"):
            verdict_line = line
            m = re.match(r"^engine: found via (.+) \(forge3d ([^)]+)\)$", line)
            if m:
                verdict_candidate = m.group(1).strip()
                verdict_version = m.group(2).strip()
    return {
        "verdictLine": verdict_line,
        "verdictCandidate": verdict_candidate,
        "verdictVersion": verdict_version,
        "observedOkVersions": observed_ok_versions,
    }


def unexpected_origins(probe: dict[str, Any], python_exe: Path, expected_root: Path) -> list[str]:
    """A matching native hash alone cannot identify Python code or its distribution."""
    problems = []
    actual = probe.get("sysExecutableResolved")
    if not actual or Path(actual).resolve() != python_exe.resolve():
        problems.append(f"Unexpected Python executable {actual}")
    modules = probe.get("importedModules") or {}
    if not modules:
        problems.append("No imported module inventory")
    for name, value in {
        "forge3d.__file__": probe.get("forge3dFile"),
        "native extension": probe.get("nativeExtensionPath"),
        "distribution": (probe.get("distributionOrigin") or {}).get("distPath"),
        **modules,
    }.items():
        if not value or not is_path_under(Path(value), expected_root):
            problems.append(f"{name} ({value}) is outside selected root ({expected_root})")
    return problems


def probe_lane(
    python_exe: Path,
    pythonpath_entries: list[Path],
    expected_root: Path | None,
    expected_native_sha256: str | None,
    log_path: Path,
    neutral_root: Path,
) -> dict[str, Any]:
    """Run an isolated import probe and enforce strict lane-identity guards."""
    if not python_exe.is_file():
        result = {
            "laneAccepted": False,
            "rejectionReasons": [f"explicit interpreter does not exist: {python_exe}"],
            "exitCode": None,
            "probe": None,
            "logFile": str(log_path.name),
        }
        log_path.write_text(json.dumps(result, indent=2) + "\n", encoding="utf-8")
        return result

    env = os.environ.copy()
    env["PYTHONNOUSERSITE"] = "1"
    env["FORGE3D_NO_BOOTSTRAP"] = "1"
    env["PYTHONPATH"] = os.pathsep.join(str(p) for p in pythonpath_entries)
    with tempfile.TemporaryDirectory(prefix="a02-probe-cwd-", dir=str(neutral_root)) as cwd:
        env["TEMP"] = cwd
        env["TMP"] = cwd
        proc = subprocess.run(
            [str(python_exe), "-c", PROBE_SNIPPET],
            cwd=cwd,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=60,
        )

    raw_log = (
        f"cmd: {python_exe} -c <PROBE_SNIPPET>\n"
        f"PYTHONPATH: {env['PYTHONPATH']}\n"
        f"exit: {proc.returncode}\n"
        f"--- stdout ---\n{proc.stdout}\n"
        f"--- stderr ---\n{proc.stderr}\n"
    )
    log_path.write_text(raw_log, encoding="utf-8")

    probe_json: dict[str, Any] | None = None
    for line in proc.stdout.splitlines():
        if line.strip().startswith("{"):
            probe_json = json.loads(line.strip())
            break

    reasons: list[str] = []
    if proc.returncode != 0 or probe_json is None:
        reasons.append(f"probe exited with code {proc.returncode}")
    elif not probe_json.get("ok"):
        reasons.append(f"import failed: {probe_json.get('error')}")
    else:
        nat_sha = probe_json.get("nativeExtensionSha256")
        if expected_root is not None:
            reasons.extend(unexpected_origins(probe_json, python_exe, expected_root))
        if expected_native_sha256 is not None and nat_sha != expected_native_sha256:
            reasons.append(f"native extension SHA-256 mismatch: expected {expected_native_sha256}, got {nat_sha}")

    return {
        "laneAccepted": len(reasons) == 0,
        "rejectionReasons": reasons,
        "exitCode": proc.returncode,
        "probe": probe_json,
        "logFile": str(log_path.name),
    }


def run_studio_engine_check(
    staged_shell_exe: Path,
    cwd: Path,
    temp_dir: Path,
    python_exe: Path,
    pythonpath_entries: list[Path] | None,
    restrict_path: bool,
    log_path: Path,
    max_attempts: int = 2,
) -> dict[str, Any]:
    env = os.environ.copy()
    env["FORGE3D_STUDIO_PYTHON"] = str(python_exe)
    env["PYTHONNOUSERSITE"] = "1"
    env["FORGE3D_NO_BOOTSTRAP"] = "1"
    env["TEMP"] = str(temp_dir)
    env["TMP"] = str(temp_dir)
    if pythonpath_entries is not None:
        env["PYTHONPATH"] = os.pathsep.join(str(p) for p in pythonpath_entries)
    else:
        env["PYTHONPATH"] = ""
    if restrict_path:
        sys_root = os.environ.get("SystemRoot", r"C:\Windows")
        env["PATH"] = f"{sys_root}\\System32;{sys_root}"

    transcripts: list[str] = []
    proc = None
    parsed: dict[str, Any] = {}
    for attempt in range(1, max_attempts + 1):
        proc = subprocess.run(
            [str(staged_shell_exe), "--engine-check"],
            cwd=str(cwd),
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            timeout=90,
        )
        parsed = parse_engine_check_output(proc.stdout)
        transcripts.append(
            f"=== attempt {attempt}/{max_attempts} ===\n"
            f"shell: {staged_shell_exe}\n"
            f"cwd: {cwd}\n"
            f"TEMP: {temp_dir}\n"
            f"FORGE3D_STUDIO_PYTHON: {env['FORGE3D_STUDIO_PYTHON']}\n"
            f"PYTHONPATH: {env['PYTHONPATH']}\n"
            f"restrictPath: {restrict_path}\n"
            f"exit: {proc.returncode}\n"
            f"--- stdout ---\n{proc.stdout}\n"
            f"--- stderr ---\n{proc.stderr}\n"
        )
        if proc.returncode == 0 or "did not answer the engine probe within 20s" not in proc.stdout:
            break

    assert proc is not None
    log_path.write_text("\n".join(transcripts), encoding="utf-8")
    return {
        "exitCode": proc.returncode,
        "attempts": len(transcripts),
        "stdout": proc.stdout,
        "stderr": proc.stderr,
        "logFile": str(log_path.name),
        **parsed,
    }


def compare_modules_against_pin(engine_repo: Path, lane_roots: dict[str, Path]) -> dict[str, Any]:
    pin_bytes: dict[str, bytes] = {}
    pin_hashes: dict[str, str] = {}
    for mod in COMPARE_MODULES:
        raw = subprocess.run(
            ["git", "-C", str(engine_repo), "show", f"{ENGINE_CONTROL_COMMIT}:python/forge3d/{mod}"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            check=True,
        ).stdout
        norm = raw.replace(b"\r\n", b"\n")
        pin_bytes[mod] = norm
        pin_hashes[mod] = sha256_bytes(norm)

    comparison: dict[str, Any] = {
        "pinCommit": ENGINE_CONTROL_COMMIT,
        "normalization": "CRLF -> LF",
        "pinModuleSha256": pin_hashes,
        "lanes": {},
    }
    for lane_name, root in lane_roots.items():
        lane_mods: dict[str, Any] = {}
        all_match = True
        for mod in COMPARE_MODULES:
            p = root / "forge3d" / mod
            if not p.is_file():
                lane_mods[mod] = {"exists": False, "sameAsPin": False}
                all_match = False
                continue
            raw = p.read_bytes()
            norm = raw.replace(b"\r\n", b"\n")
            norm_sha = sha256_bytes(norm)
            same = norm == pin_bytes[mod]
            if not same:
                all_match = False
            lane_mods[mod] = {
                "exists": True,
                "path": str(p),
                "rawSha256": sha256_bytes(raw),
                "lfNormalizedSha256": norm_sha,
                "pinLfNormalizedSha256": pin_hashes[mod],
                "sameAsPin": same,
            }
        comparison["lanes"][lane_name] = {
            "allFourMatchPin": all_match,
            "modules": lane_mods,
        }
    return comparison


def main() -> int:
    parser = argparse.ArgumentParser(description="Phase A02: Prove which engine Studio actually loads.")
    parser.add_argument("--studio-repo", type=Path, default=Path(r"D:\forge3d-studio"))
    parser.add_argument("--engine-repo", type=Path, default=Path(r"D:\forge3d"))
    parser.add_argument("--python-exe", type=Path, required=True)
    parser.add_argument("--lanes-dir", type=Path, required=True)
    parser.add_argument("--shell-exe", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    args = parser.parse_args()

    started_at_utc = datetime.now(timezone.utc).isoformat()
    t0 = time.perf_counter()

    out_dir: Path = args.out_dir.resolve()
    logs_dir = out_dir / "isolated-import-logs"
    logs_dir.mkdir(parents=True, exist_ok=True)

    python_exe = args.python_exe.resolve()
    lanes_dir = args.lanes_dir.resolve()
    source_shell_exe = args.shell_exe.resolve()
    studio_repo = args.studio_repo.resolve()
    engine_repo = args.engine_repo.resolve()

    control_root = lanes_dir / "control-98040910"
    public_1531_root = lanes_dir / "public-1.53.1"
    public_1490_root = lanes_dir / "public-1.49.0"

    # 1. Verify wheel hashes against the evidence table
    wheel_files = {
        "control_1_49_0": studio_repo / ".worktrees/review-wheels-98040910/forge3d-1.49.0-cp310-abi3-win_amd64.whl",
        "public_1_49_0": studio_repo / "output/playwright/anvil-peak/rev3/qualification-20261207T170938732Z/engine-audit/public-1490.whl",
        "public_1_53_1": studio_repo / "output/playwright/anvil-peak/rev3/qualification-20261207T170938732Z/forge3d-1.53.1/forge3d-1.53.1-cp310-abi3-win_amd64.whl",
    }
    wheel_verification: dict[str, Any] = {}
    for key, spec in EVIDENCE_TABLE_WHEELS.items():
        whl = wheel_files[key]
        actual = sha256_file(whl)
        ok = actual == spec["expectedWheelSha256"]
        wheel_verification[key] = {
            "label": spec["label"],
            "path": str(whl),
            "bytes": whl.stat().st_size,
            "sha256": actual,
            "expectedSha256": spec["expectedWheelSha256"],
            "matchesEvidenceTable": ok,
        }
        if not ok:
            raise RuntimeError(f"Wheel hash mismatch for {key}: {actual} != {spec['expectedWheelSha256']}")

    # Create a guaranteed neutral sandbox outside both repos so Studio's
    # `python_path_entries()` ancestor walk NEVER picks up `D:\forge3d\python\forge3d`.
    neutral_parent = neutral_temp_parent()
    with tempfile.TemporaryDirectory(prefix="forge3d-phase-a-a02-", dir=str(neutral_parent)) as sandbox_str:
        sandbox = Path(sandbox_str).resolve()
        if has_ancestor_forge3d_checkout(sandbox) is not None:
            raise RuntimeError(f"Sandbox unexpectedly has ancestor forge3d checkout: {sandbox}")
        sandbox_bin = sandbox / "shell"
        sandbox_cwd = sandbox / "cwd"
        sandbox_tmp = sandbox / "tmp"
        for d in (sandbox_bin, sandbox_cwd, sandbox_tmp):
            d.mkdir(parents=True, exist_ok=True)
        staged_shell = sandbox_bin / "forge3d-studio-shell.exe"
        shutil.copy2(source_shell_exe, staged_shell)
        shell_sha = sha256_file(staged_shell)
        if shell_sha != sha256_file(source_shell_exe):
            raise RuntimeError("Staged shell hash mismatch!")

        # 2. Positive lane probes + strict Studio `--engine-check` verification
        control_probe = probe_lane(
            python_exe,
            [control_root],
            expected_root=control_root,
            expected_native_sha256=EVIDENCE_TABLE_WHEELS["control_1_49_0"]["expectedNativeSha256"],
            log_path=logs_dir / "lane-control-98040910.log",
            neutral_root=sandbox_tmp,
        )
        public_1531_probe = probe_lane(
            python_exe,
            [public_1531_root],
            expected_root=public_1531_root,
            expected_native_sha256=EVIDENCE_TABLE_WHEELS["public_1_53_1"]["expectedNativeSha256"],
            log_path=logs_dir / "lane-public-1.53.1.log",
            neutral_root=sandbox_tmp,
        )

        if not control_probe["laneAccepted"]:
            raise RuntimeError(f"Control lane failed identity check: {control_probe}")
        if not public_1531_probe["laneAccepted"]:
            raise RuntimeError(f"Public 1.53.1 lane failed identity check: {public_1531_probe}")

        same_interpreter = (
            control_probe["probe"]["sysExecutableResolved"] == public_1531_probe["probe"]["sysExecutableResolved"]
            and control_probe["probe"]["sysPrefix"] == public_1531_probe["probe"]["sysPrefix"]
        )
        if not same_interpreter:
            raise RuntimeError("Lanes did not use the same Python interpreter!")

        control_engine_check = run_studio_engine_check(
            staged_shell, sandbox_cwd, sandbox_tmp, python_exe, [control_root], restrict_path=True,
            log_path=logs_dir / "engine-check-control-98040910.log",
        )
        public_1531_engine_check = run_studio_engine_check(
            staged_shell, sandbox_cwd, sandbox_tmp, python_exe, [public_1531_root], restrict_path=True,
            log_path=logs_dir / "engine-check-public-1.53.1.log",
        )

        # STRICTLY enforce Studio's own `--engine-check` verdict on both positive lanes!
        for lane_label, ec, expected_ver in [
            ("control-98040910", control_engine_check, "1.49.0"),
            ("public-1.53.1", public_1531_engine_check, "1.53.1"),
        ]:
            if ec["exitCode"] != 0:
                raise RuntimeError(f"Studio --engine-check failed for {lane_label}: {ec}")
            if ec["verdictCandidate"] != "FORGE3D_STUDIO_PYTHON" or ec["verdictVersion"] != expected_ver:
                raise RuntimeError(
                    f"Studio --engine-check selected wrong engine for {lane_label}: "
                    f"expected FORGE3D_STUDIO_PYTHON ({expected_ver}), got {ec['verdictLine']!r}"
                )
            if ec["observedOkVersions"] != [expected_ver]:
                raise RuntimeError(
                    f"Studio --engine-check observed unexpected engine versions for {lane_label}: "
                    f"{ec['observedOkVersions']} (expected only [{expected_ver!r}])"
                )

        # 3. Module comparison against pin 98040910 after newline normalization
        module_comparison = compare_modules_against_pin(
            engine_repo,
            {
                "control-98040910": control_root,
                "public-1.53.1": public_1531_root,
                "public-1.49.0": public_1490_root,
            },
        )
        if not module_comparison["lanes"]["control-98040910"]["allFourMatchPin"]:
            raise RuntimeError(f"Control modules do not match pin 98040910: {module_comparison}")
        if module_comparison["lanes"]["public-1.49.0"]["allFourMatchPin"]:
            raise RuntimeError("Unexpected: public 1.49.0 matched custom pin!")

        # 4. Disposable negative environments (DoD #3) inside the neutral sandbox
        neg_root = sandbox / "negatives"
        neg_root.mkdir(parents=True, exist_ok=True)
        negatives: dict[str, Any] = {}

        # Negative 1a: Deliberately shadowed module (unbuilt shadow directory without native extension)
        broken_shadow = neg_root / "broken-shadow"
        (broken_shadow / "forge3d").mkdir(parents=True)
        (broken_shadow / "forge3d" / "__init__.py").write_text('__version__ = "1.49.0-shadow"\n', encoding="utf-8")
        neg_1a_probe = probe_lane(
            python_exe,
            [broken_shadow, control_root],
            expected_root=control_root,
            expected_native_sha256=EVIDENCE_TABLE_WHEELS["control_1_49_0"]["expectedNativeSha256"],
            log_path=logs_dir / "negative-1a-broken-shadow-import.log",
            neutral_root=sandbox_tmp,
        )
        neg_1a_check = run_studio_engine_check(
            staged_shell, sandbox_cwd, sandbox_tmp, python_exe, [broken_shadow, control_root], restrict_path=True,
            log_path=logs_dir / "negative-1a-broken-shadow-engine-check.log",
        )

        # Negative 1b: Silent cross-engine shadow (public 1.53.1 placed ahead of control 98040910)
        neg_1b_probe = probe_lane(
            python_exe,
            [public_1531_root, control_root],
            expected_root=control_root,
            expected_native_sha256=EVIDENCE_TABLE_WHEELS["control_1_49_0"]["expectedNativeSha256"],
            log_path=logs_dir / "negative-1b-cross-engine-shadow-import.log",
            neutral_root=sandbox_tmp,
        )
        neg_1b_check = run_studio_engine_check(
            staged_shell, sandbox_cwd, sandbox_tmp, python_exe, [public_1531_root, control_root], restrict_path=True,
            log_path=logs_dir / "negative-1b-cross-engine-shadow-engine-check.log",
        )

        # Negative 1c: Ancestor checkout shadowing reproduction (launching Studio inside a tree
        # with an ancestor `python/forge3d/__init__.py` demonstrates why CWD/EXE isolation is required).
        ancestor_shadow_root = neg_root / "ancestor-checkout"
        (ancestor_shadow_root / "python" / "forge3d").mkdir(parents=True)
        (ancestor_shadow_root / "python" / "forge3d" / "__init__.py").write_text(
            '__version__ = "0.0.0-ancestor-shadow"\n', encoding="utf-8"
        )
        ancestor_cwd = ancestor_shadow_root / "nested" / "sub"
        ancestor_cwd.mkdir(parents=True)
        neg_1c_check = run_studio_engine_check(
            staged_shell, ancestor_cwd, sandbox_tmp, python_exe, [public_1531_root], restrict_path=True,
            log_path=logs_dir / "negative-1c-ancestor-checkout-shadow-engine-check.log",
        )

        negatives["shadowedModule"] = {
            "brokenShadow": {
                "probe": neg_1a_probe,
                "engineCheck": {
                    "exitCode": neg_1a_check["exitCode"],
                    "verdictLine": neg_1a_check["verdictLine"],
                    "logFile": neg_1a_check["logFile"],
                },
                "rejected": (not neg_1a_probe["laneAccepted"] and neg_1a_check["exitCode"] == 1),
            },
            "competingEngineShadow": {
                "probe": neg_1b_probe,
                "engineCheck": {
                    "exitCode": neg_1b_check["exitCode"],
                    "verdictLine": neg_1b_check["verdictLine"],
                    "verdictVersion": neg_1b_check["verdictVersion"],
                    "logFile": neg_1b_check["logFile"],
                },
                "silentlyResolvedDifferentEngine": bool(neg_1b_probe["probe"] and neg_1b_probe["probe"].get("ok")),
                "rejectedByLaneGuard": (
                    not neg_1b_probe["laneAccepted"] and neg_1b_check["verdictVersion"] != "1.49.0"
                ),
            },
            "ancestorCheckoutShadow": {
                "engineCheck": {
                    "exitCode": neg_1c_check["exitCode"],
                    "verdictLine": neg_1c_check["verdictLine"],
                    "observedOkVersions": neg_1c_check["observedOkVersions"],
                    "logFile": neg_1c_check["logFile"],
                },
                "note": "Studio prepends ancestor python/forge3d first and falls back to PYTHONPATH if unbuilt; running inside D:\\forge3d would silently prepend 1.34.0.",
            },
        }
        if not negatives["shadowedModule"]["brokenShadow"]["rejected"]:
            raise RuntimeError(f"Broken shadow negative test was NOT rejected by both probe and --engine-check: {negatives['shadowedModule']['brokenShadow']}")
        if not negatives["shadowedModule"]["competingEngineShadow"]["rejectedByLaneGuard"]:
            raise RuntimeError("Competing engine shadow negative test was NOT rejected!")

        # Negative 2: Missing explicit interpreter
        missing_py = neg_root / "does-not-exist" / "python.exe"
        neg_2_probe = probe_lane(
            missing_py,
            [control_root],
            expected_root=control_root,
            expected_native_sha256=EVIDENCE_TABLE_WHEELS["control_1_49_0"]["expectedNativeSha256"],
            log_path=logs_dir / "negative-2-missing-interpreter-probe.log",
            neutral_root=sandbox_tmp,
        )
        neg_2_check_restricted = run_studio_engine_check(
            staged_shell, sandbox_cwd, sandbox_tmp, missing_py, [control_root], restrict_path=True,
            log_path=logs_dir / "negative-2a-missing-interpreter-engine-check-restricted-path.log",
        )
        neg_2_check_live_path = run_studio_engine_check(
            staged_shell, sandbox_cwd, sandbox_tmp, missing_py, [control_root], restrict_path=False,
            log_path=logs_dir / "negative-2b-missing-interpreter-engine-check-live-path.log",
        )
        negatives["missingExplicitInterpreter"] = {
            "missingPath": str(missing_py),
            "laneGuardRejected": not neg_2_probe["laneAccepted"],
            "laneGuardReasons": neg_2_probe["rejectionReasons"],
            "engineCheckRestrictedPath": {
                "exitCode": neg_2_check_restricted["exitCode"],
                "verdictLine": neg_2_check_restricted["verdictLine"],
                "mentionsEnvVar": "FORGE3D_STUDIO_PYTHON" in neg_2_check_restricted["stdout"],
                "logFile": neg_2_check_restricted["logFile"],
            },
            "engineCheckLivePath": {
                "exitCode": neg_2_check_live_path["exitCode"],
                "verdictLine": neg_2_check_live_path["verdictLine"],
                "fellBackToOtherCandidateOnPath": neg_2_check_live_path["exitCode"] == 0,
                "issueReference": "ROADMAP-B01-EXPLICIT-INTERPRETER-FALLBACK",
                "note": "Recorded historical Studio behavior: when FORGE3D_STUDIO_PYTHON is missing and PATH holds another Python, --engine-check falls back to PATH. Phase A lane guard rejects missing explicit interpreter before dispatch.",
                "logFile": neg_2_check_live_path["logFile"],
            },
        }
        if neg_2_probe["laneAccepted"] or neg_2_check_restricted["exitCode"] != 1:
            raise RuntimeError("Missing explicit interpreter negative check failed!")

        # Negative 3a: Corrupted native extension in disposable copy of control lane
        corrupt_lane = neg_root / "corrupt-native-lane"
        shutil.copytree(control_root, corrupt_lane)
        (corrupt_lane / "forge3d" / "_forge3d.pyd").write_bytes(b"NOT_A_VALID_PE_DLL_BINARY_BYTES")
        neg_3a_probe = probe_lane(
            python_exe,
            [corrupt_lane],
            expected_root=corrupt_lane,
            expected_native_sha256=EVIDENCE_TABLE_WHEELS["control_1_49_0"]["expectedNativeSha256"],
            log_path=logs_dir / "negative-3a-corrupt-native-import.log",
            neutral_root=sandbox_tmp,
        )
        neg_3a_check = run_studio_engine_check(
            staged_shell, sandbox_cwd, sandbox_tmp, python_exe, [corrupt_lane], restrict_path=True,
            log_path=logs_dir / "negative-3a-corrupt-native-engine-check.log",
        )

        # Negative 3b: Wrong native extension (1.53.1 .pyd substituted into control 1.49.0 Python tree)
        swapped_lane = neg_root / "swapped-native-lane"
        shutil.copytree(control_root, swapped_lane)
        shutil.copy2(public_1531_root / "forge3d" / "_forge3d.pyd", swapped_lane / "forge3d" / "_forge3d.pyd")
        neg_3b_probe = probe_lane(
            python_exe,
            [swapped_lane],
            expected_root=swapped_lane,
            expected_native_sha256=EVIDENCE_TABLE_WHEELS["control_1_49_0"]["expectedNativeSha256"],
            log_path=logs_dir / "negative-3b-swapped-native-import.log",
            neutral_root=sandbox_tmp,
        )
        neg_3b_check = run_studio_engine_check(
            staged_shell, sandbox_cwd, sandbox_tmp, python_exe, [swapped_lane], restrict_path=True,
            log_path=logs_dir / "negative-3b-swapped-native-engine-check.log",
        )

        corrupt_rejected = (not neg_3a_probe["laneAccepted"]) and (neg_3a_check["exitCode"] == 1)
        swapped_rejected = not neg_3b_probe["laneAccepted"]
        negatives["wrongNativeExtension"] = {
            "corruptBinary": {
                "probe": neg_3a_probe,
                "engineCheck": {
                    "exitCode": neg_3a_check["exitCode"],
                    "verdictLine": neg_3a_check["verdictLine"],
                    "logFile": neg_3a_check["logFile"],
                },
                "rejected": corrupt_rejected,
            },
            "swapped1531NativeUnderControlPython": {
                "probe": neg_3b_probe,
                "engineCheck": {
                    "exitCode": neg_3b_check["exitCode"],
                    "verdictLine": neg_3b_check["verdictLine"],
                    "logFile": neg_3b_check["logFile"],
                },
                "rejectedByLaneGuard": swapped_rejected,
                "issueReference": "ROADMAP-B01-NATIVE-HASH-BINDING",
                "note": "Version-only --engine-check cannot distinguish a swapped native extension under version 1.49.0; SHA-256 identity guard rejects it.",
            },
        }
        if not corrupt_rejected:
            raise RuntimeError(f"Corrupt native extension negative test MUST fail both probe and --engine-check: {negatives['wrongNativeExtension']['corruptBinary']}")
        if not swapped_rejected:
            raise RuntimeError("Swapped native extension negative test was NOT rejected by lane guard!")

    completed_at_utc = datetime.now(timezone.utc).isoformat()
    elapsed_seconds = round(time.perf_counter() - t0, 3)

    identities = {
        "schemaVersion": "1.0.0",
        "taskId": "A02",
        "startedAtUtc": started_at_utc,
        "completedAtUtc": completed_at_utc,
        "elapsedSeconds": elapsed_seconds,
        "generatedAtUtc": completed_at_utc,
        "sharedInterpreterVerified": same_interpreter,
        "neutralSandboxParent": str(neutral_parent),
        "interpreter": {
            "executable": str(python_exe),
            "sha256": sha256_file(python_exe),
        },
        "studioShellUsedForEngineCheck": {
            "sourcePath": str(source_shell_exe),
            "sha256": shell_sha,
        },
        "evidenceTableWheelVerification": wheel_verification,
        "lanes": {
            "control-98040910": {
                "selectedRoot": str(control_root),
                "expectedVersion": "1.49.0",
                "identity": control_probe,
                "studioEngineCheck": {
                    "exitCode": control_engine_check["exitCode"],
                    "verdictLine": control_engine_check["verdictLine"],
                    "verdictCandidate": control_engine_check["verdictCandidate"],
                    "verdictVersion": control_engine_check["verdictVersion"],
                    "observedOkVersions": control_engine_check["observedOkVersions"],
                    "matchesSelectedLane": True,
                    "logFile": control_engine_check["logFile"],
                },
            },
            "public-1.53.1": {
                "selectedRoot": str(public_1531_root),
                "expectedVersion": "1.53.1",
                "identity": public_1531_probe,
                "studioEngineCheck": {
                    "exitCode": public_1531_engine_check["exitCode"],
                    "verdictLine": public_1531_engine_check["verdictLine"],
                    "verdictCandidate": public_1531_engine_check["verdictCandidate"],
                    "verdictVersion": public_1531_engine_check["verdictVersion"],
                    "observedOkVersions": public_1531_engine_check["observedOkVersions"],
                    "matchesSelectedLane": True,
                    "logFile": public_1531_engine_check["logFile"],
                },
            },
        },
        "negativeEnvironmentChecks": negatives,
    }

    (out_dir / "identities.json").write_text(json.dumps(identities, indent=2) + "\n", encoding="utf-8")
    (out_dir / "module-comparison.json").write_text(json.dumps(module_comparison, indent=2) + "\n", encoding="utf-8")

    print(json.dumps({
        "task": "A02",
        "ok": True,
        "startedAtUtc": started_at_utc,
        "completedAtUtc": completed_at_utc,
        "elapsedSeconds": elapsed_seconds,
        "sharedInterpreterVerified": same_interpreter,
        "controlLaneAccepted": control_probe["laneAccepted"],
        "controlEngineCheckVerdict": control_engine_check["verdictLine"],
        "controlNativeSha256": control_probe["probe"]["nativeExtensionSha256"],
        "controlAdapter": control_probe["probe"].get("adapter"),
        "public1531LaneAccepted": public_1531_probe["laneAccepted"],
        "public1531EngineCheckVerdict": public_1531_engine_check["verdictLine"],
        "public1531NativeSha256": public_1531_probe["probe"]["nativeExtensionSha256"],
        "public1531Adapter": public_1531_probe["probe"].get("adapter"),
        "controlModulesMatchPin": module_comparison["lanes"]["control-98040910"]["allFourMatchPin"],
        "public1490ModulesMatchPin": module_comparison["lanes"]["public-1.49.0"]["allFourMatchPin"],
        "public1531ModulesMatchPin": module_comparison["lanes"]["public-1.53.1"]["allFourMatchPin"],
        "allWheelEvidenceHashesMatch": all(v["matchesEvidenceTable"] for v in wheel_verification.values()),
        "corruptNativeRejectedByBothProbeAndShell": corrupt_rejected,
        "allNegativesRejected": True,
        "outDir": str(out_dir),
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
