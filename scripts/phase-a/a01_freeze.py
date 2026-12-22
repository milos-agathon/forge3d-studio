"""Phase A01: Freeze both repositories and the candidate.

Creates an immutable manifest (`inputs.json`) for:
  - The exact Studio tree (HEAD, diff hash, build inputs, untracked build inputs,
    deleted paths, locks, Git LFS OIDs, runtime tarball, packaging provenance)
  - The Forge3D engine repository (live HEAD/branch preserved untouched, pinned
    control 98040910, intended upstream base v1.53.1 / e85d3c8f, merge base, locks)
  - The three Windows x64 wheels and embedded native extensions
  - Host OS, CPU, RAM, GPU, driver, Python interpreter, Rust/Cargo, Node versions

Then performs:
  1. Two independent isolated snapshot restorations of the frozen Studio tree and
     recomputes every single manifest entry, requiring zero unexpected changes.
  2. Extracted shell vs packaging manifest verification including exact Tauri NSIS
     bundle-type marker (`__TAURI_BUNDLE_TYPE_VAR_UNK` -> `__TAURI_BUNDLE_TYPE_VAR_NSS`)
     verification for Candidate F and Candidate G.
  3. Disposable tamper verification: mutating one source byte and replacing one real
     LFS object with its Git LFS pointer in a disposable copy. Both checks must fail
     before compilation, and reverting only the disposable inputs restores a clean pass.
  4. Final verification that neither existing worktree (`D:\\forge3d-studio` nor
     `D:\\forge3d`) changed during the run.
"""

from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import io
import json
import platform
import shutil
import subprocess
import tarfile
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


STUDIO_BUILD_SCOPES = [
    "Cargo.lock",
    "Cargo.toml",
    "package.json",
    "package-lock.json",
    "tsconfig.json",
    "vite.config.ts",
    "index.html",
    "src",
    "src-tauri",
    "crates",
    "public",
    "assets",
    "vendor",
    "scripts/package-windows.mjs",
    "scripts/package-windows-inputs.mjs",
    "scripts/package-windows-nsis.mjs",
    "scripts/prepare-viewport-runtime.mjs",
    "contracts/renderer-contract/v1/schema.json",
]

STUDIO_AUDIT_EXTRA_SCOPES = [
    ".gitattributes",
    ".gitignore",
    "tests",
    "scripts",
    "contracts",
    "samples",
    "docs/vp18-fixtures",
    "docs/renderer-contract.md",
    "docs/phase-one-checks.md",
    ".github/workflows/studio-tauri.yml",
]

ENGINE_CONTROL_COMMIT = "9804091086364a1824ea8bb0e7f9f2a172fddf45"
ENGINE_UPSTREAM_COMMIT = "e85d3c8feccf29496e12e8d51371563148b23042"
ENGINE_MERGE_BASE = "f80dba3d613af33290689e49b9de18b167e49988"
ENGINE_PIN_MODULES = [
    "python/forge3d/geometry.py",
    "python/forge3d/io.py",
    "python/forge3d/map_scene.py",
    "python/forge3d/terrain_params.py",
]

TAURI_MARKER_UNK = b"__TAURI_BUNDLE_TYPE_VAR_UNK"
TAURI_MARKER_NSS = b"__TAURI_BUNDLE_TYPE_VAR_NSS"
LFS_POINTER_PREFIX = b"version https://git-lfs.github.com/spec/v1\n"


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with path.open("rb") as fh:
        for chunk in iter(lambda: fh.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def run_cmd(args: list[str], cwd: Path | None = None, check: bool = True) -> subprocess.CompletedProcess[bytes]:
    return subprocess.run(
        args,
        cwd=str(cwd) if cwd else None,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=check,
    )


def git_text(repo: Path, *args: str) -> str:
    res = run_cmd(["git", "-C", str(repo), *args])
    return res.stdout.decode("utf-8", errors="replace").strip()


def git_bytes(repo: Path, *args: str) -> bytes:
    return run_cmd(["git", "-C", str(repo), *args]).stdout


def is_lfs_pointer(path: Path) -> bool:
    if not path.is_file():
        return False
    size = path.stat().st_size
    if size > 1024:
        return False
    return path.read_bytes().startswith(LFS_POINTER_PREFIX)


def collect_studio_paths(studio_repo: Path, scopes: list[str]) -> list[str]:
    raw = git_bytes(studio_repo, "ls-files", "-co", "--exclude-standard", "-z", "--", *scopes)
    names = sorted({p.decode("utf-8") for p in raw.split(b"\0") if p})
    return names


def hash_tree_entries(root: Path, paths: list[str]) -> dict[str, str | None]:
    out: dict[str, str | None] = {}
    for rel in paths:
        p = root / rel
        out[rel] = sha256_file(p) if p.is_file() else None
    return out


def locked_runtime(repo: Path, inputs: dict[str, str | None]) -> dict[str, Any]:
    """The historical control and the integrated shell have different runtime archives."""
    package = json.loads((repo / "package.json").read_text(encoding="utf-8-sig"))
    lock = json.loads((repo / "package-lock.json").read_text(encoding="utf-8-sig"))
    runtime = package["dependencies"]["@forge3d/web"]
    locked = lock["packages"]["node_modules/@forge3d/web"]
    if not runtime.startswith("file:vendor/") or locked["resolved"] != runtime:
        raise ValueError("Wrong runtime tarball")
    archive = runtime.removeprefix("file:")
    path = repo / archive
    if not inputs.get(archive) or not path.resolve().is_relative_to((repo / "vendor").resolve()):
        raise ValueError("Runtime outside packaging inputs")
    with path.open("rb") as stream:
        digest = base64.b64encode(hashlib.file_digest(stream, "sha512").digest()).decode()
    if locked["integrity"] != "sha512-" + digest or sha256_file(path) != inputs[archive]:
        raise ValueError("Runtime differs from locked archive")
    return {"path": archive, "bytes": path.stat().st_size, "sha256": inputs[archive],
            "integrity": locked["integrity"]}


def compute_source_fingerprint(sources: dict[str, str | None]) -> str:
    # Exact match with scripts/package-windows.mjs:
    # JSON.stringify(before) with compact separators and sorted keys.
    payload = json.dumps(sources, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return sha256_bytes(payload)


def compute_tree_digest(
    build_sources: dict[str, str | None],
    audit_sources: dict[str, str | None],
    lfs_files: dict[str, dict[str, Any]],
) -> str:
    canonical = {
        "buildSources": build_sources,
        "auditSources": audit_sources,
        "lfs": {k: {"oid": v["oid"], "bytes": v["bytes"], "sha256": v["sha256"]} for k, v in sorted(lfs_files.items())},
    }
    return sha256_bytes(json.dumps(canonical, sort_keys=True, separators=(",", ":")).encode("utf-8"))


def parse_git_status(studio_repo: Path, *, expand_untracked: bool = True) -> dict[str, list[str]]:
    raw = git_bytes(studio_repo, "status", "--porcelain=v1", "--no-renames",
                    "-uall" if expand_untracked else "-unormal", "-z")
    modified: list[str] = []
    deleted: list[str] = []
    untracked: list[str] = []
    other: list[str] = []
    for entry in raw.split(b"\0"):
        if not entry:
            continue
        code = entry[:2].decode("ascii", errors="replace")
        path = entry[3:].decode("utf-8", errors="replace")
        if code == "??":
            untracked.append(path)
        elif "D" in code:
            deleted.append(path)
        elif "M" in code or "A" in code:
            modified.append(path)
        else:
            other.append(f"{code} {path}")
    return {
        "modified": sorted(modified),
        "deleted": sorted(deleted),
        "untracked": sorted(untracked),
        "other": sorted(other),
    }


def collect_lfs_inventory(studio_repo: Path) -> dict[str, dict[str, Any]]:
    lines = git_text(studio_repo, "lfs", "ls-files", "-l").splitlines()
    inventory: dict[str, dict[str, Any]] = {}
    for line in lines:
        line = line.strip()
        if not line:
            continue
        # format: "<oid> * <path>" or "<oid> - <path>"
        parts = line.split(None, 2)
        if len(parts) != 3:
            continue
        oid, marker, rel = parts
        file_path = studio_repo / rel
        exists = file_path.is_file()
        pointer = is_lfs_pointer(file_path) if exists else False
        actual_sha = sha256_file(file_path) if exists else None
        actual_bytes = file_path.stat().st_size if exists else None
        inventory[rel] = {
            "oid": oid,
            "checkedOutMarker": marker,
            "exists": exists,
            "isPointer": pointer,
            "bytes": actual_bytes,
            "sha256": actual_sha,
            "matchesOid": bool(exists and not pointer and actual_sha == oid),
        }
    return dict(sorted(inventory.items()))


def inspect_wheel(wheel_path: Path, expected_sha256: str) -> dict[str, Any]:
    actual_sha = sha256_file(wheel_path)
    size = wheel_path.stat().st_size
    record_checked = 0
    record_mismatches: list[str] = []
    native_info: dict[str, Any] | None = None
    metadata_version: str | None = None
    metadata_name: str | None = None
    record_path: str | None = None

    with zipfile.ZipFile(wheel_path, "r") as zf:
        names = zf.namelist()
        for name in names:
            if name.endswith(".dist-info/METADATA"):
                for line in zf.read(name).decode("utf-8", errors="replace").splitlines():
                    if line.startswith("Name: ") and metadata_name is None:
                        metadata_name = line.split(": ", 1)[1].strip()
                    elif line.startswith("Version: ") and metadata_version is None:
                        metadata_version = line.split(": ", 1)[1].strip()
            elif name.endswith(".dist-info/RECORD"):
                record_path = name
            elif name.endswith("_forge3d.pyd") or name.endswith(".pyd"):
                if "forge3d/_forge3d" in name:
                    data = zf.read(name)
                    native_info = {
                        "archivePath": name,
                        "bytes": len(data),
                        "sha256": sha256_bytes(data),
                    }
        if record_path is not None:
            reader = csv.reader(io.StringIO(zf.read(record_path).decode("utf-8")))
            for row in reader:
                if not row:
                    continue
                member, digest_spec, expected_len = row[0], row[1] if len(row) > 1 else "", row[2] if len(row) > 2 else ""
                if member == record_path or not digest_spec:
                    continue
                if not digest_spec.startswith("sha256="):
                    continue
                b64 = digest_spec[len("sha256="):]
                b64 += "=" * (-len(b64) % 4)
                expected_hex = base64.urlsafe_b64decode(b64).hex()
                data = zf.read(member)
                actual_hex = sha256_bytes(data)
                if actual_hex != expected_hex or (expected_len and str(len(data)) != expected_len):
                    record_mismatches.append(member)
                record_checked += 1

    return {
        "path": str(wheel_path),
        "bytes": size,
        "sha256": actual_sha,
        "expectedSha256": expected_sha256,
        "matchesExpected": actual_sha == expected_sha256,
        "packageName": metadata_name,
        "packageVersion": metadata_version,
        "nativeExtension": native_info,
        "recordEntriesVerified": record_checked,
        "recordMismatches": record_mismatches,
    }


def selected_python_base(python_exe: Path) -> str:
    """Identify the selected interpreter, which may differ from this controller."""
    return run_cmd([str(python_exe), "-I", "-c",
                    "import sys; print(getattr(sys, '_base_executable', None) or sys.executable)"]
                   ).stdout.decode("utf-8").strip()


def collect_host_info(python_exe: Path) -> dict[str, Any]:
    gpu_info: dict[str, Any] = {}
    try:
        res = run_cmd(
            ["nvidia-smi", "--query-gpu=name,driver_version,memory.total,uuid", "--format=csv,noheader"],
            check=True,
        )
        line = res.stdout.decode("utf-8", errors="replace").strip().splitlines()[0]
        parts = [p.strip() for p in line.split(",")]
        gpu_info = {
            "name": parts[0] if len(parts) > 0 else None,
            "driverVersion": parts[1] if len(parts) > 1 else None,
            "memoryTotal": parts[2] if len(parts) > 2 else None,
            "uuid": parts[3] if len(parts) > 3 else None,
        }
    except Exception as exc:  # noqa: BLE001
        gpu_info = {"error": str(exc)}

    def tool_ver(cmd: list[str]) -> str | None:
        try:
            return run_cmd(cmd).stdout.decode("utf-8", errors="replace").strip()
        except Exception:  # noqa: BLE001
            return None

    py_ver = tool_ver([str(python_exe), "--version"])
    base_exe = selected_python_base(python_exe)
    return {
        "os": {
            "system": platform.system(),
            "release": platform.release(),
            "version": platform.version(),
            "platform": platform.platform(),
            "machine": platform.machine(),
            "processor": platform.processor(),
        },
        "gpu": gpu_info,
        "python": {
            "executable": str(python_exe),
            "version": py_ver,
            "sha256": sha256_file(python_exe),
            "baseExecutable": base_exe,
            "baseExecutableSha256": sha256_file(Path(base_exe)) if Path(base_exe).is_file() else None,
        },
        "toolchains": {
            "rustc": tool_ver(["rustc", "--version"]),
            "cargo": tool_ver(["cargo", "--version"]),
            "node": tool_ver(["node", "--version"]),
            "git": tool_ver(["git", "--version"]),
            "gitLfs": tool_ver(["git", "lfs", "version"]),
        },
    }


def restore_isolated_studio_snapshot(
    studio_repo: Path,
    dest_root: Path,
    build_sources: dict[str, str | None],
    audit_sources: dict[str, str | None],
    lfs_files: dict[str, dict[str, Any]],
) -> None:
    """Create a complete isolated snapshot from git archive + exact live working inputs.

    Does NOT modify `studio_repo`.
    """
    if dest_root.exists():
        raise FileExistsError(f"Choose an unused snapshot root: {dest_root}")
    dest_root.mkdir(parents=True)

    # 1. Start from an immutable git archive of HEAD (bypassing LFS network smudge;
    #    real local LFS objects are copied explicitly in step 3).
    archive_bytes = git_bytes(
        studio_repo,
        "-c", "filter.lfs.smudge=",
        "-c", "filter.lfs.process=",
        "-c", "filter.lfs.required=false",
        "archive", "--format=tar", "HEAD",
    )
    with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode="r:") as tf:
        tf.extractall(dest_root, filter="data")

    # 2. Apply every build + audit input state (copying real files including LFS objects,
    #    untracked build inputs, modified files, and removing intentional deletions).
    combined = {**build_sources, **audit_sources}
    for rel, digest in combined.items():
        target = dest_root / rel
        if digest is None:
            if target.exists():
                target.unlink()
        else:
            src = studio_repo / rel
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, target)

    # 3. Ensure every LFS file is copied as its real object (git archive outputs pointer text).
    for rel in lfs_files:
        src = studio_repo / rel
        target = dest_root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(src, target)


def verify_tree_against_manifest(root: Path, manifest: dict[str, Any]) -> dict[str, Any]:
    """Pre-compilation verification gate: verifies every input hash, absence of deletions,
    and real LFS objects (rejecting Git LFS pointers before compilation)."""
    failures: list[dict[str, Any]] = []
    studio = manifest["studio"]
    build_expected: dict[str, str | None] = studio["buildSources"]
    audit_expected: dict[str, str | None] = studio["auditSources"]
    lfs_expected: dict[str, dict[str, Any]] = studio["lfsObjects"]

    # Check LFS pointer & OID integrity first.
    for rel, info in lfs_expected.items():
        p = root / rel
        if not p.is_file():
            failures.append({"kind": "lfs_missing", "path": rel, "expectedOid": info["oid"]})
            continue
        if is_lfs_pointer(p):
            failures.append({
                "kind": "lfs_pointer_detected",
                "path": rel,
                "expectedOid": info["oid"],
                "expectedBytes": info["bytes"],
                "actualBytes": p.stat().st_size,
            })
            continue
        actual_sha = sha256_file(p)
        if actual_sha != info["oid"] or p.stat().st_size != info["bytes"]:
            failures.append({
                "kind": "lfs_digest_mismatch",
                "path": rel,
                "expectedOid": info["oid"],
                "actualSha256": actual_sha,
                "expectedBytes": info["bytes"],
                "actualBytes": p.stat().st_size,
            })

    # Check all build and audit inputs (including intentional deletions == None).
    recomputed_build: dict[str, str | None] = {}
    for rel, expected in build_expected.items():
        p = root / rel
        actual = sha256_file(p) if p.is_file() else None
        recomputed_build[rel] = actual
        if actual != expected:
            failures.append({
                "kind": "deleted_path_reappeared" if expected is None else ("missing_file" if actual is None else "source_sha256_mismatch"),
                "scope": "buildSources",
                "path": rel,
                "expectedSha256": expected,
                "actualSha256": actual,
            })

    recomputed_audit: dict[str, str | None] = {}
    for rel, expected in audit_expected.items():
        p = root / rel
        actual = sha256_file(p) if p.is_file() else None
        recomputed_audit[rel] = actual
        if actual != expected:
            failures.append({
                "kind": "deleted_path_reappeared" if expected is None else ("missing_file" if actual is None else "source_sha256_mismatch"),
                "scope": "auditSources",
                "path": rel,
                "expectedSha256": expected,
                "actualSha256": actual,
            })

    recomputed_fp = compute_source_fingerprint(recomputed_build)
    recomputed_lfs = {
        rel: {
            "oid": info["oid"],
            "bytes": (root / rel).stat().st_size if (root / rel).is_file() else None,
            "sha256": sha256_file(root / rel) if (root / rel).is_file() else None,
        }
        for rel, info in lfs_expected.items()
    }
    recomputed_digest = compute_tree_digest(recomputed_build, recomputed_audit, recomputed_lfs)

    if recomputed_digest != studio["treeDigest"]:
        failures.append({"kind": "tree_digest_mismatch", "expected": studio["treeDigest"],
                         "actual": recomputed_digest})
    if recomputed_fp != studio["sourceFingerprint"]:
        failures.append({
            "kind": "source_fingerprint_mismatch",
            "expected": studio["sourceFingerprint"],
            "actual": recomputed_fp,
        })

    return {
        "ok": len(failures) == 0,
        "root": str(root),
        "sourceFingerprint": recomputed_fp,
        "treeDigest": recomputed_digest,
        "failureCount": len(failures),
        "failures": failures,
    }


def verify_shell_and_nsis_marker(
    provenance_dir: Path,
    extracted_dir: Path,
    label: str,
    live_unbundled_shell: Path | None = None,
) -> dict[str, Any]:
    prov = json.loads((provenance_dir / "provenance.json").read_text(encoding="utf-8"))
    offline_shell = extracted_dir / "Offline" / "forge3d-studio-shell.exe"
    standard_shell = extracted_dir / "Standard" / "forge3d-studio-shell.exe"
    offline_bytes = offline_shell.read_bytes()
    standard_bytes = standard_shell.read_bytes()

    offline_sha = sha256_bytes(offline_bytes)
    standard_sha = sha256_bytes(standard_bytes)

    nss_offsets = []
    start = 0
    while True:
        idx = offline_bytes.find(TAURI_MARKER_NSS, start)
        if idx < 0:
            break
        nss_offsets.append(idx)
        start = idx + 1

    unk_offsets = []
    start = 0
    while True:
        idx = offline_bytes.find(TAURI_MARKER_UNK, start)
        if idx < 0:
            break
        unk_offsets.append(idx)
        start = idx + 1

    # Reconstruct the unbundled binary by reverting ONLY the single NSIS marker bytes.
    reverted_sha: str | None = None
    marker_only_diff_proven = False
    if len(nss_offsets) == 1 and len(unk_offsets) == 0:
        offset = nss_offsets[0]
        patched = bytearray(offline_bytes)
        patched[offset : offset + len(TAURI_MARKER_NSS)] = TAURI_MARKER_UNK
        reverted_sha = sha256_bytes(bytes(patched))
        marker_only_diff_proven = reverted_sha == prov["unbundledShellSha256"]

    direct_byte_diff: dict[str, Any] | None = None
    if live_unbundled_shell is not None and live_unbundled_shell.is_file():
        unb_bytes = live_unbundled_shell.read_bytes()
        unb_sha = sha256_bytes(unb_bytes)
        if unb_sha == prov["unbundledShellSha256"] and len(unb_bytes) == len(offline_bytes):
            diff_positions = [i for i, (a, b) in enumerate(zip(unb_bytes, offline_bytes)) if a != b]
            direct_byte_diff = {
                "liveUnbundledPath": str(live_unbundled_shell),
                "liveUnbundledSha256": unb_sha,
                "differingByteCount": len(diff_positions),
                "differingOffsets": diff_positions,
                "unbundledSlice": unb_bytes[min(diff_positions) - 24 : max(diff_positions) + 1].decode("ascii", errors="replace") if diff_positions else "",
                "extractedSlice": offline_bytes[min(diff_positions) - 24 : max(diff_positions) + 1].decode("ascii", errors="replace") if diff_positions else "",
            }

    return {
        "label": label,
        "provenanceDir": str(provenance_dir),
        "extractedDir": str(extracted_dir),
        "manifestHead": prov["head"],
        "manifestSourceFingerprint": prov["sourceFingerprint"],
        "manifestShellSha256": prov["shellSha256"],
        "manifestUnbundledShellSha256": prov["unbundledShellSha256"],
        "offlineExtractedSha256": offline_sha,
        "standardExtractedSha256": standard_sha,
        "offlineMatchesManifest": offline_sha == prov["shellSha256"],
        "standardMatchesManifest": standard_sha == prov["shellSha256"],
        "editionsByteIdentical": offline_bytes == standard_bytes,
        "nsisMarkerOffsets": nss_offsets,
        "unbundledMarkerOffsetsInExtracted": unk_offsets,
        "revertedMarkerSha256": reverted_sha,
        "onlyDifferenceIsNsisMarker": marker_only_diff_proven,
        "directByteDiffAgainstLiveUnbundled": direct_byte_diff,
        "ok": (
            offline_sha == prov["shellSha256"]
            and standard_sha == prov["shellSha256"]
            and offline_bytes == standard_bytes
            and len(nss_offsets) == 1
            and len(unk_offsets) == 0
            and marker_only_diff_proven
        ),
    }


def archive_engine_commit_modules(engine_repo: Path, commit: str) -> dict[str, dict[str, Any]]:
    result: dict[str, dict[str, Any]] = {}
    for rel in ENGINE_PIN_MODULES:
        raw = git_bytes(engine_repo, "show", f"{commit}:{rel}")
        normalized = raw.replace(b"\r\n", b"\n")
        result[rel] = {
            "rawBytes": len(raw),
            "rawSha256": sha256_bytes(raw),
            "lfNormalizedSha256": sha256_bytes(normalized),
        }
    return result


def parse_lfs_pointer_bytes(data: bytes) -> tuple[str, int] | None:
    if len(data) > 1024 or not data.startswith(LFS_POINTER_PREFIX):
        return None
    oid: str | None = None
    size: int | None = None
    for line in data.decode("utf-8", errors="replace").splitlines():
        if line.startswith("oid sha256:"):
            oid = line.split("oid sha256:", 1)[1].strip()
        elif line.startswith("size "):
            size = int(line.split("size ", 1)[1].strip())
    if oid and len(oid) == 64 and size is not None:
        return oid, size
    return None


def resolve_local_lfs_object(repo: Path, oid: str) -> Path:
    common = Path(git_text(repo, "rev-parse", "--path-format=absolute", "--git-common-dir"))
    obj_path = common / "lfs" / "objects" / oid[:2] / oid[2:4] / oid
    if not obj_path.is_file():
        raise RuntimeError(f"Missing local Git LFS object for oid {oid} in {repo / '.git/lfs/objects'}")
    return obj_path


def restore_and_verify_full_engine_snapshots(
    engine_repo: Path,
    commit: str,
    snap_root: Path,
    label: str,
) -> tuple[dict[str, Any], dict[str, dict[str, Any]]]:
    """Restore the COMPLETE engine repository at `commit` twice independently via
    `git archive` (disabling autocrlf and remote LFS smudge) and materialize EVERY
    Git LFS pointer directly from the local `.git/lfs/objects` cache, verifying
    each materialized LFS object's byte length and SHA-256 against its OID, and
    requiring zero unresolved LFS pointers and zero unexpected changes."""
    no_lfs = [
        "-c", "core.autocrlf=false",
        "-c", "filter.lfs.smudge=",
        "-c", "filter.lfs.process=",
        "-c", "filter.lfs.required=false",
    ]
    dir1 = snap_root / f"engine-{label}-snap-1"
    dir2 = snap_root / f"engine-{label}-snap-2"

    if dir1.exists() or dir2.exists():
        raise FileExistsError("Choose unused engine snapshot directories")

    def _restore_to_disk_and_hash(dest: Path) -> tuple[str, dict[str, str], dict[str, dict[str, Any]], int, int]:
        if dest.exists():
            raise FileExistsError(f"Choose an unused engine snapshot root: {dest}")
        dest.mkdir(parents=True)
        tar_bytes = git_bytes(engine_repo, *no_lfs, "archive", "--format=tar", commit)
        with tarfile.open(fileobj=io.BytesIO(tar_bytes), mode="r:") as tf:
            tf.extractall(dest, filter="data")

        file_hashes: dict[str, str] = {}
        lfs_manifest: dict[str, dict[str, Any]] = {}
        total_bytes = 0
        unresolved_pointers = 0

        for p in sorted(dest.rglob("*")):
            if not p.is_file():
                continue
            rel = p.relative_to(dest).as_posix()
            if p.stat().st_size <= 1024:
                parsed = parse_lfs_pointer_bytes(p.read_bytes())
                if parsed is not None:
                    oid, expected_size = parsed
                    local_obj = resolve_local_lfs_object(engine_repo, oid)
                    shutil.copyfile(local_obj, p)
                    actual_size = p.stat().st_size
                    actual_sha = sha256_file(p)
                    still_pointer = is_lfs_pointer(p)
                    if still_pointer or actual_size != expected_size or actual_sha != oid:
                        unresolved_pointers += 1
                    lfs_manifest[rel] = {
                        "oid": oid,
                        "expectedBytes": expected_size,
                        "bytes": actual_size,
                        "sha256": actual_sha,
                        "materializedFrom": str(local_obj),
                        "isPointer": still_pointer,
                        "matchesOid": (not still_pointer and actual_size == expected_size and actual_sha == oid),
                    }
                    file_hashes[rel] = actual_sha
                    total_bytes += actual_size
                    continue
            file_hashes[rel] = sha256_file(p)
            total_bytes += p.stat().st_size

        tree_digest = sha256_bytes(
            json.dumps(file_hashes, sort_keys=True, separators=(",", ":")).encode("utf-8")
        )
        return tree_digest, file_hashes, dict(sorted(lfs_manifest.items())), total_bytes, unresolved_pointers

    try:
        digest1, map1, lfs_manifest_1, bytes1, unresolved1 = _restore_to_disk_and_hash(dir1)
        digest2, map2, lfs_manifest_2, bytes2, unresolved2 = _restore_to_disk_and_hash(dir2)
        mismatched = sorted(
            k for k in (set(map1) | set(map2)) if map1.get(k) != map2.get(k)
        )
        expected_cargo_lock = sha256_bytes(git_bytes(engine_repo, "show", f"{commit}:Cargo.lock"))
        cargo_lock_matches = (
            map1.get("Cargo.lock") == expected_cargo_lock
            and map2.get("Cargo.lock") == expected_cargo_lock
        )
        key_modules_present = all(
            m in map1 and m in map2 and map1[m] == map2[m]
            for m in ENGINE_PIN_MODULES
        )
        all_lfs_verified = (
            len(lfs_manifest_1) > 0
            and lfs_manifest_1 == lfs_manifest_2
            and unresolved1 == 0
            and unresolved2 == 0
            and all(entry["matchesOid"] for entry in lfs_manifest_1.values())
        )
        summary = {
            "commit": commit,
            "fileCountSnap1": len(map1),
            "fileCountSnap2": len(map2),
            "totalBytesSnap1": bytes1,
            "totalBytesSnap2": bytes2,
            "lfsObjectCount": len(lfs_manifest_1),
            "unresolvedLfsPointersSnap1": unresolved1,
            "unresolvedLfsPointersSnap2": unresolved2,
            "allLfsObjectsMaterializedAndVerified": all_lfs_verified,
            "fullTreeDigestSnap1": digest1,
            "fullTreeDigestSnap2": digest2,
            "cargoLockSha256": expected_cargo_lock,
            "cargoLockVerifiedInBothSnapshots": cargo_lock_matches,
            "keyModulesVerifiedInBothSnapshots": key_modules_present,
            "mismatchedPaths": mismatched,
            "zeroUnexpectedChanges": (
                digest1 == digest2
                and len(map1) == len(map2)
                and len(map1) > 0
                and len(mismatched) == 0
                and cargo_lock_matches
                and key_modules_present
                and all_lfs_verified
            ),
        }
        return summary, lfs_manifest_1
    finally:
        shutil.rmtree(dir1, ignore_errors=True)
        shutil.rmtree(dir2, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Phase A01: Freeze both repos and verify snapshots/tampers.")
    parser.add_argument("--studio-repo", type=Path, default=Path(r"D:\forge3d-studio"))
    parser.add_argument("--engine-repo", type=Path, default=Path(r"D:\forge3d"))
    parser.add_argument("--python-exe", type=Path, required=True)
    parser.add_argument("--out-dir", type=Path, required=True)
    parser.add_argument("--snapshot-dir", type=Path, required=True)
    args = parser.parse_args()

    started_at_utc = datetime.now(timezone.utc).isoformat()
    t0 = time.perf_counter()

    out_dir: Path = args.out_dir
    out_dir.mkdir(parents=True, exist_ok=True)
    studio_repo: Path = args.studio_repo.resolve()
    engine_repo: Path = args.engine_repo.resolve()

    # Pre-run fingerprint of both live worktrees to guarantee zero mutation.
    studio_pre_diff_sha = sha256_bytes(git_bytes(studio_repo, "diff"))
    studio_pre_status_sha = sha256_bytes(git_bytes(studio_repo, "status", "--porcelain=v1", "-z"))
    engine_pre_diff_sha = sha256_bytes(git_bytes(engine_repo, "diff"))
    engine_pre_status_sha = sha256_bytes(git_bytes(engine_repo, "status", "--porcelain=v1", "-z"))

    # 1. Collect Studio manifest
    studio_head = git_text(studio_repo, "rev-parse", "HEAD")
    studio_branch = git_text(studio_repo, "branch", "--show-current")
    # Enumerate individual untracked inputs below, inside the actual build
    # and audit scopes. Summarize unrelated output directories by name.
    studio_status = parse_git_status(studio_repo, expand_untracked=False)

    build_paths = collect_studio_paths(studio_repo, STUDIO_BUILD_SCOPES)
    audit_paths = collect_studio_paths(studio_repo, STUDIO_AUDIT_EXTRA_SCOPES)
    build_sources = hash_tree_entries(studio_repo, build_paths)
    audit_sources = hash_tree_entries(studio_repo, audit_paths)
    source_fingerprint = compute_source_fingerprint(build_sources)
    lfs_objects = collect_lfs_inventory(studio_repo)
    tree_digest = compute_tree_digest(build_sources, audit_sources, lfs_objects)

    # Expand untracked directories inside build scopes via git ls-files -o --exclude-standard
    untracked_build_raw = git_bytes(
        studio_repo,
        "ls-files",
        "-o",
        "--exclude-standard",
        "-z",
        "--",
        *STUDIO_BUILD_SCOPES,
        *STUDIO_AUDIT_EXTRA_SCOPES,
    )
    untracked_build_files = sorted({p.decode("utf-8") for p in untracked_build_raw.split(b"\0") if p})
    untracked_build_hashes = {
        rel: {"bytes": (studio_repo / rel).stat().st_size, "sha256": sha256_file(studio_repo / rel)}
        for rel in untracked_build_files
        if (studio_repo / rel).is_file()
    }

    runtime_tarball = locked_runtime(studio_repo, build_sources)

    locks = {
        rel: {"bytes": (studio_repo / rel).stat().st_size, "sha256": sha256_file(studio_repo / rel)}
        for rel in ("Cargo.lock", "package-lock.json")
    }

    # 2. Collect Engine manifest
    engine_head = git_text(engine_repo, "rev-parse", "HEAD")
    engine_branch = git_text(engine_repo, "branch", "--show-current")
    engine_status = parse_git_status(engine_repo)
    merge_base = git_text(engine_repo, "merge-base", ENGINE_CONTROL_COMMIT, ENGINE_UPSTREAM_COMMIT)
    ahead_behind = git_text(
        engine_repo, "rev-list", "--left-right", "--count", f"{ENGINE_CONTROL_COMMIT}...{ENGINE_UPSTREAM_COMMIT}"
    ).split()

    engine_locks = {
        "control_98040910": {
            "commit": ENGINE_CONTROL_COMMIT,
            "cargoLockSha256": sha256_bytes(git_bytes(engine_repo, "show", f"{ENGINE_CONTROL_COMMIT}:Cargo.lock")),
        },
        "upstream_v1_53_1": {
            "commit": ENGINE_UPSTREAM_COMMIT,
            "cargoLockSha256": sha256_bytes(git_bytes(engine_repo, "show", f"{ENGINE_UPSTREAM_COMMIT}:Cargo.lock")),
        },
    }

    # 3. Inspect all three wheels
    wheels = {
        "control_1_49_0": inspect_wheel(
            studio_repo / ".worktrees/review-wheels-98040910/forge3d-1.49.0-cp310-abi3-win_amd64.whl",
            "546a9f2f03054024e0a2eaa990a13333d051dd9682358be9b085ba36ab6eefc5",
        ),
        "public_1_49_0": inspect_wheel(
            studio_repo / "output/playwright/anvil-peak/rev3/qualification-20261207T170938732Z/engine-audit/public-1490.whl",
            "ed004b31f601683edb39240e7f91976fb66aa1676a9ca5bc30a148575a42edfc",
        ),
        "public_1_53_1": inspect_wheel(
            studio_repo / "output/playwright/anvil-peak/rev3/qualification-20261207T170938732Z/forge3d-1.53.1/forge3d-1.53.1-cp310-abi3-win_amd64.whl",
            "b250fb266f7e4015df1dd5c8402761bdc55bbbdbd0d6cf5e93744f3487c99f71",
        ),
    }
    for name, w in wheels.items():
        if not w["matchesExpected"] or w["recordMismatches"]:
            raise RuntimeError(f"Wheel integrity check failed for {name}: {w}")

    # 4. Verify extracted shells vs packaging manifests + NSIS markers (Candidate F & Candidate G)
    qual_root = studio_repo / "output/playwright/anvil-peak/rev3/qualification-20261207T170938732Z"
    shell_checks = {
        "candidateF": verify_shell_and_nsis_marker(
            studio_repo / "output/windows/rev3-20261207T190529000Z",
            qual_root / "candidate-F-extracted",
            "Candidate F",
            live_unbundled_shell=None,
        ),
        "candidateG": verify_shell_and_nsis_marker(
            studio_repo / "output/windows/rev3-20261207T200616214Z",
            qual_root / "candidate-G-extracted",
            "Candidate G",
            live_unbundled_shell=studio_repo / "target/release/forge3d-studio-shell.exe",
        ),
    }
    for label, check in shell_checks.items():
        if not check["ok"]:
            raise RuntimeError(f"Shell/NSIS manifest check failed for {label}: {check}")

    # The unguarded reference included uncommitted inputs. HEAD alone
    # cannot prove that the historical service matches the extracted shell.
    reference = shell_checks["candidateG"]
    if studio_head != reference["manifestHead"] or source_fingerprint != reference["manifestSourceFingerprint"]:
        raise RuntimeError("Historical Studio inputs differ from Candidate G")

    # 5. Assemble immutable inputs.json
    manifest: dict[str, Any] = {
        "schemaVersion": "1.0.0",
        "taskId": "A01",
        "generatedAtUtc": datetime.now(timezone.utc).isoformat(),
        "host": collect_host_info(args.python_exe.resolve()),
        "studio": {
            "repoRoot": str(studio_repo),
            "head": studio_head,
            "branch": studio_branch,
            "trackedDiffSha256": studio_pre_diff_sha,
            "statusPorcelainSha256": studio_pre_status_sha,
            "sourceFingerprint": source_fingerprint,
            "treeDigest": tree_digest,
            "buildInputCount": len(build_sources),
            "auditInputCount": len(audit_sources),
            "modifiedTrackedPaths": studio_status["modified"],
            "deletedTrackedPaths": studio_status["deleted"],
            "untrackedBuildInputCount": len(untracked_build_hashes),
            "untrackedBuildInputs": untracked_build_hashes,
            "untrackedTopLevelSummary": studio_status["untracked"],
            "locks": locks,
            "runtimeTarball": runtime_tarball,
            "lfsObjects": lfs_objects,
            "buildSources": build_sources,
            "auditSources": audit_sources,
        },
        "engine": {
            "repoRoot": str(engine_repo),
            "liveWorktreeHead": engine_head,
            "liveWorktreeBranch": engine_branch,
            "liveWorktreeDiffSha256": engine_pre_diff_sha,
            "liveWorktreeStatusSha256": engine_pre_status_sha,
            "liveWorktreeStatus": {
                "modifiedCount": len(engine_status["modified"]),
                "modifiedPaths": engine_status["modified"],
                "deletedCount": len(engine_status["deleted"]),
                "deletedPaths": engine_status["deleted"],
                "untrackedCount": len(engine_status["untracked"]),
                "untrackedPaths": engine_status["untracked"],
                "other": engine_status["other"],
                "preservedUntouched": True,
            },
            "controlCommit": ENGINE_CONTROL_COMMIT,
            "intendedUpstreamBaseCommit": ENGINE_UPSTREAM_COMMIT,
            "mergeBase": merge_base,
            "controlUniqueCommits": int(ahead_behind[0]),
            "upstreamUniqueCommits": int(ahead_behind[1]),
            "locks": engine_locks,
            "pinnedControlModules": archive_engine_commit_modules(engine_repo, ENGINE_CONTROL_COMMIT),
            "upstreamBaseModules": archive_engine_commit_modules(engine_repo, ENGINE_UPSTREAM_COMMIT),
        },
        "wheels": wheels,
        "extractedShellChecks": shell_checks,
    }

    # Verify all LFS files on disk match OID and none are pointers.
    bad_lfs = [k for k, v in lfs_objects.items() if not v["matchesOid"]]
    if bad_lfs:
        raise RuntimeError(f"Live Studio repo has unverified LFS objects: {bad_lfs}")

    # 6. Dual isolated snapshot restoration & recomputation (DoD #2)
    snap_root: Path = args.snapshot_dir.resolve()
    snap_a = snap_root / "studio-snapshot-1"
    snap_b = snap_root / "studio-snapshot-2"
    restore_isolated_studio_snapshot(studio_repo, snap_a, build_sources, audit_sources, lfs_objects)
    restore_isolated_studio_snapshot(studio_repo, snap_b, build_sources, audit_sources, lfs_objects)

    verify_a = verify_tree_against_manifest(snap_a, manifest)
    verify_b = verify_tree_against_manifest(snap_b, manifest)

    # Also independently restore and verify the COMPLETE engine snapshots twice
    # for both the pinned control commit (98040910) and intended upstream base (v1.53.1),
    # materializing every Git LFS object from the local LFS cache.
    engine_control_snaps, engine_control_lfs = restore_and_verify_full_engine_snapshots(
        engine_repo, ENGINE_CONTROL_COMMIT, snap_root, "control-98040910"
    )
    engine_upstream_snaps, engine_upstream_lfs = restore_and_verify_full_engine_snapshots(
        engine_repo, ENGINE_UPSTREAM_COMMIT, snap_root, "upstream-v1531"
    )
    manifest["engine"]["lfsObjects"] = {
        "controlPin98040910": engine_control_lfs,
        "upstreamBaseV1531": engine_upstream_lfs,
    }
    manifest["engine"]["fullSnapshotVerification"] = {
        "controlPin98040910": engine_control_snaps,
        "upstreamBaseV1531": engine_upstream_snaps,
    }

    tree_digests = {
        "liveStudioTreeDigest": tree_digest,
        "liveStudioSourceFingerprint": source_fingerprint,
        "snapshot1": verify_a,
        "snapshot2": verify_b,
        "studioZeroUnexpectedChanges": (
            verify_a["ok"]
            and verify_b["ok"]
            and verify_a["treeDigest"] == tree_digest
            and verify_b["treeDigest"] == tree_digest
            and verify_a["sourceFingerprint"] == source_fingerprint
            and verify_b["sourceFingerprint"] == source_fingerprint
        ),
        "engineFullSnapshots": {
            "controlPin98040910": engine_control_snaps,
            "upstreamBaseV1531": engine_upstream_snaps,
        },
        "zeroUnexpectedChanges": (
            verify_a["ok"]
            and verify_b["ok"]
            and verify_a["treeDigest"] == tree_digest
            and verify_b["treeDigest"] == tree_digest
            and verify_a["sourceFingerprint"] == source_fingerprint
            and verify_b["sourceFingerprint"] == source_fingerprint
            and engine_control_snaps["zeroUnexpectedChanges"]
            and engine_upstream_snaps["zeroUnexpectedChanges"]
        ),
    }
    if not tree_digests["zeroUnexpectedChanges"]:
        raise RuntimeError(f"Dual snapshot recomputation mismatch: {tree_digests}")

    # 7. Disposable tamper checks (DoD #3): 1-byte source tamper + LFS pointer tamper
    tamper_copy = snap_root / "disposable-tamper-copy"
    shutil.copytree(snap_a, tamper_copy)
    mismatch_events: list[dict[str, Any]] = []

    try:
        clean_before = verify_tree_against_manifest(tamper_copy, manifest)
        mismatch_events.append({"step": "clean_disposable_baseline", "ok": clean_before["ok"], "failureCount": clean_before["failureCount"]})
        if not clean_before["ok"]:
            raise RuntimeError("Clean disposable copy unexpectedly failed verification")

        # Tamper A: flip 1 byte in src-tauri/src/forge3d.rs
        target_src = tamper_copy / "src-tauri/src/forge3d.rs"
        orig_src_bytes = target_src.read_bytes()
        tampered_src_bytes = bytearray(orig_src_bytes)
        tampered_src_bytes[0] ^= 0x01
        target_src.write_bytes(bytes(tampered_src_bytes))

        res_byte_tamper = verify_tree_against_manifest(tamper_copy, manifest)
        mismatch_events.append({
            "step": "tamper_one_source_byte",
            "target": "src-tauri/src/forge3d.rs",
            "expectedToFailBeforeCompilation": True,
            "ok": res_byte_tamper["ok"],
            "failureCount": res_byte_tamper["failureCount"],
            "failures": res_byte_tamper["failures"],
        })
        if res_byte_tamper["ok"]:
            raise RuntimeError("One-byte source tamper was NOT detected!")

        # Revert ONLY the disposable source file
        target_src.write_bytes(orig_src_bytes)
        res_after_src_revert = verify_tree_against_manifest(tamper_copy, manifest)
        mismatch_events.append({
            "step": "reverted_source_byte",
            "ok": res_after_src_revert["ok"],
            "failureCount": res_after_src_revert["failureCount"],
        })
        if not res_after_src_revert["ok"]:
            raise RuntimeError("Verification did not recover after reverting disposable source byte")

        # Tamper B: replace real LFS object with its Git LFS pointer text
        lfs_rel = "assets/tif/Bryce_Canyon_1024.tif"
        target_lfs = tamper_copy / lfs_rel
        orig_lfs_bytes = target_lfs.read_bytes()
        lfs_meta = lfs_objects[lfs_rel]
        pointer_text = (
            f"version https://git-lfs.github.com/spec/v1\n"
            f"oid sha256:{lfs_meta['oid']}\n"
            f"size {lfs_meta['bytes']}\n"
        ).encode("utf-8")
        target_lfs.write_bytes(pointer_text)

        res_lfs_tamper = verify_tree_against_manifest(tamper_copy, manifest)
        mismatch_events.append({
            "step": "tamper_lfs_pointer",
            "target": lfs_rel,
            "expectedToFailBeforeCompilation": True,
            "ok": res_lfs_tamper["ok"],
            "failureCount": res_lfs_tamper["failureCount"],
            "failures": res_lfs_tamper["failures"],
        })
        if res_lfs_tamper["ok"]:
            raise RuntimeError("LFS pointer tamper was NOT detected!")
        if not any(f["kind"] == "lfs_pointer_detected" for f in res_lfs_tamper["failures"]):
            raise RuntimeError("LFS tamper did not trigger explicit lfs_pointer_detected gate!")

        # Revert ONLY the disposable LFS file
        target_lfs.write_bytes(orig_lfs_bytes)
        res_after_lfs_revert = verify_tree_against_manifest(tamper_copy, manifest)
        mismatch_events.append({
            "step": "reverted_lfs_object",
            "ok": res_after_lfs_revert["ok"],
            "failureCount": res_after_lfs_revert["failureCount"],
        })
        if not res_after_lfs_revert["ok"]:
            raise RuntimeError("Verification did not recover after reverting disposable LFS object")
    finally:
        # Remove disposable tamper copy and second duplicate snapshot (keep snapshot-1 for A03).
        shutil.rmtree(tamper_copy, ignore_errors=True)
        shutil.rmtree(snap_b, ignore_errors=True)

    # 8. Confirm zero mutation of existing worktrees
    studio_post_diff_sha = sha256_bytes(git_bytes(studio_repo, "diff"))
    studio_post_status_sha = sha256_bytes(git_bytes(studio_repo, "status", "--porcelain=v1", "-z"))
    engine_post_diff_sha = sha256_bytes(git_bytes(engine_repo, "diff"))
    engine_post_status_sha = sha256_bytes(git_bytes(engine_repo, "status", "--porcelain=v1", "-z"))
    worktree_preservation = {
        "studioDiffUnchanged": studio_pre_diff_sha == studio_post_diff_sha,
        "studioStatusUnchanged": studio_pre_status_sha == studio_post_status_sha,
        "engineDiffUnchanged": engine_pre_diff_sha == engine_post_diff_sha,
        "engineStatusUnchanged": engine_pre_status_sha == engine_post_status_sha,
    }
    if not all(worktree_preservation.values()):
        raise RuntimeError(f"Live worktree unexpectedly mutated: {worktree_preservation}")
    completed_at_utc = datetime.now(timezone.utc).isoformat()
    elapsed_seconds = round(time.perf_counter() - t0, 3)
    manifest["startedAtUtc"] = started_at_utc
    manifest["completedAtUtc"] = completed_at_utc
    manifest["elapsedSeconds"] = elapsed_seconds
    manifest["existingWorktreePreservation"] = worktree_preservation

    # Write retained evidence artifacts
    (out_dir / "inputs.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    (out_dir / "tree-digests.json").write_text(json.dumps(tree_digests, indent=2) + "\n", encoding="utf-8")
    (out_dir / "shell-manifest-check.json").write_text(json.dumps(shell_checks, indent=2) + "\n", encoding="utf-8")

    mismatch_lines = [
        f"A01 Disposable Tamper & Recovery Log ({manifest['generatedAtUtc']})",
        f"Manifest treeDigest: {tree_digest}",
        f"Manifest sourceFingerprint: {source_fingerprint}",
        "",
    ]
    for ev in mismatch_events:
        mismatch_lines.append(f"[{ev['step']}] ok={ev['ok']} failureCount={ev['failureCount']}")
        for f in ev.get("failures", []):
            mismatch_lines.append("  FAILURE: " + json.dumps(f, sort_keys=True))
    mismatch_lines.append("")
    mismatch_lines.append("Existing worktree preservation: " + json.dumps(worktree_preservation, sort_keys=True))
    (out_dir / "mismatch.log").write_text("\n".join(mismatch_lines) + "\n", encoding="utf-8")
    (out_dir / "mismatch.json").write_text(json.dumps(mismatch_events, indent=2) + "\n", encoding="utf-8")

    print(json.dumps({
        "task": "A01",
        "ok": True,
        "startedAtUtc": started_at_utc,
        "completedAtUtc": completed_at_utc,
        "elapsedSeconds": elapsed_seconds,
        "studioHead": studio_head,
        "studioSourceFingerprint": source_fingerprint,
        "studioTreeDigest": tree_digest,
        "engineLiveHead": engine_head,
        "engineControlCommit": ENGINE_CONTROL_COMMIT,
        "engineControlLfsCount": len(engine_control_lfs),
        "engineControlUnresolvedLfs": engine_control_snaps["unresolvedLfsPointersSnap1"],
        "engineUpstreamCommit": ENGINE_UPSTREAM_COMMIT,
        "engineUpstreamLfsCount": len(engine_upstream_lfs),
        "engineUpstreamUnresolvedLfs": engine_upstream_snaps["unresolvedLfsPointersSnap1"],
        "dualSnapshotZeroChanges": tree_digests["zeroUnexpectedChanges"],
        "candidateFShellOk": shell_checks["candidateF"]["ok"],
        "candidateGShellOk": shell_checks["candidateG"]["ok"],
        "tamperChecksPassed": True,
        "existingWorktreesPreserved": True,
        "outDir": str(out_dir),
    }, indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
