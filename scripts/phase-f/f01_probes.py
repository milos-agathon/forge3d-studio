"""F01 probes: revalidate earlier Done rows and prove Conditional rows stay off on the exact candidate.

Each probe records its command, exit code, timestamps, output tail and the source fingerprint it ran against.
Static probes scan the shipped sources. Test probes run the existing suites that cover the row.
"""

from __future__ import annotations

import re
import subprocess
import sys
import time
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

from phase_f_common import REPO, now

NODE_TS = ["node", "--experimental-strip-types", "--test"]
# Sources that ship in the application. Test files and qualification scripts are excluded.
SHIPPED_GLOBS = ("src/**/*.ts", "src/**/*.tsx", "src-tauri/src/**/*.rs", "src-tauri/*.json", "src-tauri/Cargo.toml",
                 "index.html")
# Off-thread work that never presents a frame. Presentation must stay synchronous (Rev 3 4.4).
NON_PRESENTATION_WORKERS = frozenset({"./drapeMip.worker.ts"})


@dataclass(frozen=True)
class Probe:
    id: str
    row: str
    purpose: str  # "revalidate" a Done row, or prove a Conditional row is "default-off"
    run: Callable[[Path], dict[str, Any]]


def shipped_files(repo: Path) -> list[Path]:
    files: set[Path] = set()
    for pattern in SHIPPED_GLOBS:
        files.update(path for path in repo.glob(pattern) if path.is_file())
    return sorted(path for path in files
                  if not re.search(r"\.test\.(mjs|ts|tsx)$", path.name))


def _shipped_text(path: Path) -> str:
    text = path.read_text(encoding="utf-8", errors="replace")
    # Rust unit tests compile only into test builds.
    return text.split("#[cfg(test)]")[0] if path.suffix == ".rs" else text


def scan(repo: Path, patterns: dict[str, str]) -> list[dict[str, Any]]:
    hits = []
    for path in shipped_files(repo):
        for number, line in enumerate(_shipped_text(path).splitlines(), 1):
            for name, pattern in patterns.items():
                if re.search(pattern, line):
                    hits.append({"rule": name, "file": path.relative_to(repo).as_posix(), "line": number,
                                 "text": line.strip()[:200]})
    return hits


def run_command(command: list[str], repo: Path, timeout: int = 1800) -> dict[str, Any]:
    started = now()
    clock = time.monotonic()
    try:
        proc = subprocess.run(command, cwd=repo, capture_output=True, text=True, encoding="utf-8",
                              errors="replace", timeout=timeout)
        # Cargo's build progress goes to stderr. Keep the actual test names
        # from stdout in the retained tail even after a clean dependency build.
        code, output = proc.returncode, proc.stderr + "\n" + proc.stdout
    except subprocess.TimeoutExpired as error:
        code, output = None, f"Timed out after {timeout} s. {error}"
    except OSError as error:
        code, output = None, f"{type(error).__name__}: {error}"
    return {"command": command, "exitCode": code, "startedUtc": started, "finishedUtc": now(),
            "seconds": round(time.monotonic() - clock, 2), "outputTail": output[-4000:], "passed": code == 0}


def static_result(hits: list[dict[str, Any]], checked: str) -> dict[str, Any]:
    return {"command": ["static-scan", checked], "exitCode": 0 if not hits else 1, "startedUtc": now(),
            "finishedUtc": now(), "hits": hits, "passed": not hits}


def combine(*parts: dict[str, Any]) -> dict[str, Any]:
    return {"steps": list(parts), "passed": all(part["passed"] for part in parts)}


def external_execution_off(repo: Path) -> dict[str, Any]:
    """2.6: no standing debug socket, DevTools feature or production automation global in the default build."""
    hits = scan(repo, {
        "debug-port": r"remote-debugging|WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS|additionalBrowserArgs",
        "devtools": r"\bdevtools\b|open_devtools",
        "automation-global": r"(window|globalThis)\s*(\.\s*__(?!TAURI)\w+|\[[^\]]+\])\s*=",
    })
    return combine(static_result(hits, "external execution surfaces"),
                   run_command(NODE_TS + ["scripts/rev3/command-harness.test.mjs"], repo))


def auto_tier_held(repo: Path) -> dict[str, Any]:
    """3.3: Auto resolves to the qualified High budget until real-hardware approval."""
    text = (repo / "src/state/performanceProfile.ts").read_text(encoding="utf-8")
    body = re.search(r"export function resolveBudget\(tier: PerformanceTier\): Budget \{(.*?)\n\}", text, re.S)
    hits = [] if body and re.fullmatch(r'\s*return tier === "eco" \? eco : high;\s*', body.group(1)) else [
        {"rule": "auto-resolves-to-high", "file": "src/state/performanceProfile.ts", "line": 0,
         "text": "resolveBudget no longer maps every non-Eco tier to High"}]
    return combine(static_result(hits, "automatic tier selection"),
                   run_command(NODE_TS + ["src/state/performanceProfile.test.mjs"], repo))


def presentation_synchronous(repo: Path) -> dict[str, Any]:
    """4.4: presentation stays on the main thread. Workers may only do non-presentation work."""
    hits = []
    for row in scan(repo, {"worker": r"new\s+(Shared)?Worker\s*\(", "offscreen": r"transferControlToOffscreen"}):
        url = re.search(r'new URL\("([^"]+)"', row["text"])
        if row["rule"] == "worker" and url and url.group(1) in NON_PRESENTATION_WORKERS:
            continue
        hits.append(row)
    return combine(static_result(hits, "presentation threading"),
                   run_command(NODE_TS + ["src/viewport/viewportPicking.test.mjs"], repo))


def session_sequencing(repo: Path) -> dict[str, Any]:
    name = "concurrent_groups_commit_once_and_redo_preserves_duplicate_and_relink"
    result = run_command(["cargo", "test", "--locked", "-p", "forge3d-studio-shell", "--lib", name], repo)
    result["passed"] = result["passed"] and bool(re.search(
        rf"(?m)^test (?:\w+::)*{name} \.\.\. ok\s*$", result["outputTail"]))
    return result


PROBES: tuple[Probe, ...] = (
    Probe("a04-contract-readers", "A04", "revalidate", lambda repo: run_command(
        [sys.executable, "-m", "pytest", "-q", "-p", "no:cacheprovider",
         "tests/test_phase_a_contract_conformance.py"], repo)),
    Probe("rev3-0.3-session-sequencing", "0.3", "revalidate", session_sequencing),
    Probe("rev3-2.5-bounded-adapter", "2.5", "revalidate",
          lambda repo: run_command(NODE_TS + ["scripts/rev3/command-harness.test.mjs"], repo)),
    Probe("rev3-3.1-profile-persistence", "3.1", "revalidate",
          lambda repo: run_command(NODE_TS + ["src/state/performanceProfile.test.mjs"], repo)),
    Probe("rev3-2.6-external-execution-off", "2.6", "default-off", external_execution_off),
    Probe("rev3-3.3-auto-tier-held", "3.3", "default-off", auto_tier_held),
    Probe("rev3-4.4-presentation-synchronous", "4.4", "default-off", presentation_synchronous),
)


def run_probes(repo: Path = REPO, only: set[str] | None = None) -> dict[str, dict[str, Any]]:
    results = {}
    for probe in PROBES:
        if only is not None and probe.id not in only:
            continue
        result = probe.run(repo)
        results[probe.id] = {"row": probe.row, "purpose": probe.purpose, **result}
    return results
