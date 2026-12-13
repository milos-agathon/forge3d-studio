"""Shared helpers for the Phase F release decision (F01 ledger and F02 verification)."""

from __future__ import annotations

import hashlib
import html
import json
import platform
import re
import subprocess
import sys
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

REPO = Path(__file__).resolve().parents[2]
ROADMAP = REPO / "docs" / "forge3d-studio-release-roadmap.html"

# Engine work lives in the Forge3D repository. Engine convergence is judged on these rows alone.
ENGINE_ROWS = frozenset({"C01", "C02", "C03", "C04", "C05", "C06", "C07"})
# Rows that describe frozen historical inputs rather than the candidate under test.
HISTORICAL_ROWS = frozenset({"A01", "A02", "A03"})
# The only work F01 may hand to F02. Each row lists the F02 checks it may defer.
F02_CHECKS = {
    "6.8": frozenset({"rollback-rehearsal", "release-authority", "artifact-identity"}),
    "W.4": frozenset({"final-signatures", "checksum-regeneration", "release-authority"}),
    "F02": frozenset({"rollback-rehearsal", "final-signatures", "checksum-regeneration", "artifact-identity",
                      "release-authority"}),
}
DISPOSITIONS = ("satisfied", "historical", "conditional-off", "deferred-f02", "blocked")
BLOCKER_KINDS = ("open-work", "missing-evidence", "stale-evidence", "missing-hardware", "access-denied",
                 "unsigned-build", "timeout", "regression")
# Candidate identity fields. A difference in any of them invalidates evidence recorded for another candidate.
IDENTITY_FIELDS = ("sourceFingerprint", "shellSha256", "engineWheelSha256", "runtime", "host")


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def sha256_json(value: Any) -> str:
    return hashlib.sha256(json.dumps(value, sort_keys=True, separators=(",", ":")).encode("utf-8")).hexdigest()


def load(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


@dataclass(frozen=True)
class RoadmapRow:
    id: str
    kind: str  # "task" (A01-F02) or "rev3"
    status: str | None  # Rev 3 recorded status: Done, Partial, Open, Conditional
    owner: str
    title: str
    deps: tuple[str, ...] = field(default=())
    position: str = ""


def _text(fragment: str) -> str:
    return re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", "", fragment))).strip()


def roadmap_rows(path: Path = ROADMAP) -> list[RoadmapRow]:
    """Every inherited ID in the release roadmap: the 27 delivery tasks and the 54 Rev 3 checks."""
    source = path.read_text(encoding="utf-8")
    rows = []
    for match in re.finditer(r'<article class="task" id="([^"]+)"([^>]*)>(.*?)</article>', source, re.S):
        row_id, attrs, body = match.groups()
        status = re.search(r'data-status="([^"]*)"', attrs)
        owner = re.search(r'data-owner="([^"]*)"', attrs)
        title = re.search(r"<h3>(.*?)</h3>", body, re.S)
        position = re.search(r"<p>(.*?)</p>", body, re.S)
        rows.append(RoadmapRow(
            id=row_id,
            kind="rev3" if status and status.group(1) else "task",
            status=status.group(1) if status and status.group(1) else None,
            owner=owner.group(1) if owner else "",
            title=_text(title.group(1)) if title else "",
            deps=tuple(re.findall(r'class="dep" href="#([^"]+)"', body)),
            position=_text(position.group(1)) if position and status and status.group(1) else "",
        ))
    ids = [row.id for row in rows]
    if len(ids) != len(set(ids)):
        raise ValueError("The roadmap repeats an ID")
    return rows


def source_fingerprint(repo: Path = REPO) -> str:
    """The packaging source fingerprint Phase E qualified, computed by the packager's own snapshot."""
    raw = subprocess.check_output(["node", "--input-type=module", "-e",
        "import {snapshotPackagingSources} from './scripts/package-windows-inputs.mjs';"
        "console.log(JSON.stringify((await snapshotPackagingSources(process.cwd())).sourceFingerprint));"], cwd=repo)
    return json.loads(raw)


def git_head(repo: Path = REPO) -> str:
    return subprocess.check_output(["git", "rev-parse", "HEAD"], cwd=repo, text=True).strip()


def host_record() -> dict[str, Any]:
    return {"platform": platform.platform(), "machine": platform.machine(), "python": sys.version.split()[0],
            "node": platform.node()}


def resolve_evidence(roots: dict[str, Path], item: dict[str, Any]) -> Path | None:
    root = roots.get(item.get("root", ""))
    if root is None:
        return None
    relative = Path(item["path"])
    if relative.is_absolute() or ".." in relative.parts:
        raise ValueError(f"Evidence path must stay inside its root: {item['path']}")
    return root / relative


def identity_fields(scope: str) -> tuple[str, ...]:
    """Engine evidence is bound to the wheel, runtime and host. Studio evidence also to the source and shell."""
    return ("engineWheelSha256", "runtime", "host") if scope == "engine" else IDENTITY_FIELDS


def identity_changes(recorded: dict[str, Any], current: dict[str, Any], scope: str = "studio") -> list[str]:
    """Identity fields whose recorded value differs from the current candidate, or was never recorded."""
    return [name for name in identity_fields(scope) if recorded.get(name) is None or recorded.get(name) != current.get(name)]
