"""F02 redistribution-rights verification for starter data, bundled binaries and dependencies.

Adapted from the earlier Phase F license inventory. Nothing here is an approval. Each check reads a fact from the artifacts or the lockfiles:

* every license expression must be satisfiable from the permitted list in the register;
* every starter data file and bundled binary in the final installers needs a register entry with a source and a
  license, pinned to its hash;
* licenses that require attribution need their attribution text in the shipped Studio sources;
* the Rust crates linked into the shell, the npm packages in the frontend bundle and the engine wheel are read
  from ``cargo metadata``, ``package-lock.json`` and the wheel's own metadata and notices.
"""

from __future__ import annotations

import hashlib
import json
import re
import sqlite3
import subprocess
import zipfile
from pathlib import Path
from typing import Any

SHELL_PACKAGE = "forge3d-studio-shell"
WINDOWS_TARGET = "x86_64-pc-windows-msvc"
SHIPPED_UI = ("src", "index.html", "public")
TOKEN = re.compile(r"\(|\)|[A-Za-z0-9.+:\-]+")


class ExpressionError(ValueError):
    pass


def permitted(expression: str | None, allowed: set[str]) -> bool:
    """Whether an SPDX expression can be satisfied using only the allowed licenses.

    ``OR`` takes any branch, ``AND`` needs every branch, ``WITH`` exceptions require a specific listing, and the
    legacy Cargo separator ``/`` reads as ``OR``.
    """
    if not expression or not expression.strip():
        return False
    tokens = TOKEN.findall(expression.replace("/", " OR "))
    position = 0

    def peek() -> str | None:
        return tokens[position] if position < len(tokens) else None

    def take() -> str:
        nonlocal position
        if position >= len(tokens):
            raise ExpressionError(f"Unexpected end of {expression!r}")
        position += 1
        return tokens[position - 1]

    def atom() -> bool:
        token = take()
        if token == "(":
            value = either()
            if take() != ")":
                raise ExpressionError(f"Unbalanced {expression!r}")
            return value
        if token.upper() in ("AND", "OR", "WITH", ")"):
            raise ExpressionError(f"Unexpected {token} in {expression!r}")
        value = token.rstrip("+") in allowed or token in allowed
        if (peek() or "").upper() == "WITH":
            take()
            exception = take()
            value = value and f"{token} WITH {exception}" in allowed
        return value

    def both() -> bool:
        value = atom()
        while (peek() or "").upper() == "AND":
            take()
            value = atom() and value
        return value

    def either() -> bool:
        value = both()
        while (peek() or "").upper() == "OR":
            take()
            value = both() or value
        return value

    try:
        result = either()
    except ExpressionError:
        return False
    return result and position == len(tokens)


def row(item: str, passed: bool, **detail: Any) -> dict[str, Any]:
    return {"item": item, "passed": bool(passed), **detail}


def has_osm_ids(path: Path) -> bool:
    """A GeoPackage whose feature tables carry OpenStreetMap ids."""
    try:
        connection = sqlite3.connect(f"file:{path.as_posix()}?mode=ro", uri=True)
        try:
            tables = [name for (name,) in connection.execute("select table_name from gpkg_contents")]
            return bool(tables) and all(
                "osm_id" in {column[1] for column in connection.execute(f'pragma table_info("{table}")')}
                for table in tables)
        finally:
            connection.close()
    except sqlite3.Error:
        return False


def shipped_text(repo: Path) -> str:
    parts = []
    for name in SHIPPED_UI:
        root = repo / name
        files = [root] if root.is_file() else sorted(root.rglob("*")) if root.is_dir() else []
        for path in files:
            if path.is_file() and path.suffix in (".ts", ".tsx", ".html", ".css", ".txt", ".json", ".svg") \
                    and ".test." not in path.name:
                parts.append(path.read_text(encoding="utf-8", errors="replace"))
    return "\n".join(parts)


def data_and_binaries(register: dict[str, Any], allowed: set[str], payload: dict[str, dict[str, Any]],
                      ui: str) -> list[dict[str, Any]]:
    """Every member of the final installers needs a permitted, sourced register entry.

    Starter data is pinned to its shipped hash. Binaries are not, because signing changes their bytes; the
    signature and identity checks cover them.
    """
    rows = []
    entries = {**register.get("starterData", {}), **register.get("binaries", {})}
    for member, recorded in sorted(payload.items()):
        entry = entries.get(member)
        if entry is None:
            rows.append(row(member, False, problem="No register entry for this shipped file"))
            continue
        problems = []
        if not entry.get("source"):
            problems.append("Source unknown")
        if not permitted(entry.get("license"), allowed):
            problems.append(f"License {entry.get('license')!r} is unknown or not permitted for redistribution")
        if member in register.get("starterData", {}) and entry.get("sha256") != recorded["sha256"]:
            problems.append("Starter data must be pinned to the shipped hash")
        attribution = entry.get("attribution")
        if entry.get("license") in register.get("attributionRequired", []):
            if not attribution:
                problems.append("The license requires attribution and none is recorded")
            elif attribution not in ui:
                problems.append(f"The Studio does not show the required attribution {attribution!r}")
        evidence = entry.get("evidence")
        if evidence == "osm_id":
            path = Path(recorded.get("path") or "")
            if not (path.is_file() and has_osm_ids(path)):
                problems.append("Recorded as an OpenStreetMap extract, but the file has no osm_id columns")
        rows.append(row(member, not problems, license=entry.get("license"), source=entry.get("source"),
                        problems=problems))
    return rows


def cargo_rows(repo: Path, allowed: set[str], metadata: dict[str, Any] | None = None) -> list[dict[str, Any]]:
    """Licenses of every crate linked into the shell on Windows (normal dependencies only)."""
    if metadata is None:
        proc = subprocess.run(["cargo", "metadata", "--format-version", "1", "--filter-platform", WINDOWS_TARGET,
                               "--locked", "--offline"], cwd=repo, capture_output=True, timeout=600)
        if proc.returncode != 0:
            return [row("cargo-dependencies", False, problem=proc.stderr.decode("utf-8", "replace")[-400:])]
        metadata = json.loads(proc.stdout.decode("utf-8"))
    packages = {package["id"]: package for package in metadata["packages"]}
    nodes = {node["id"]: node for node in metadata["resolve"]["nodes"]}
    roots = [package["id"] for package in metadata["packages"] if package["name"] == SHELL_PACKAGE]
    if not roots:
        return [row("cargo-dependencies", False, problem=f"{SHELL_PACKAGE} is not in the workspace")]
    seen, stack = set(), list(roots)
    while stack:
        current = stack.pop()
        if current in seen:
            continue
        seen.add(current)
        for dependency in nodes[current]["deps"]:
            if any(kind["kind"] in (None, "normal") for kind in dependency["dep_kinds"]):
                stack.append(dependency["pkg"])
    rows = []
    for package_id in sorted(seen, key=lambda item: (packages[item]["name"], packages[item]["version"])):
        package = packages[package_id]
        name = f"cargo:{package['name']}@{package['version']}"
        rows.append(row(name, permitted(package.get("license"), allowed), license=package.get("license")))
    return rows


def npm_rows(repo: Path, allowed: set[str]) -> list[dict[str, Any]]:
    """Licenses of the production npm packages bundled into the frontend."""
    lock = json.loads((repo / "package-lock.json").read_text(encoding="utf-8"))
    rows = []
    for key, package in sorted(lock.get("packages", {}).items()):
        if not key or package.get("dev") or package.get("devOptional"):
            continue
        license_id = package.get("license")
        if license_id is None:
            manifest = repo / key / "package.json"
            if manifest.is_file():
                license_id = json.loads(manifest.read_text(encoding="utf-8")).get("license")
        name = f"npm:{key.removeprefix('node_modules/')}@{package.get('version')}"
        rows.append(row(name, permitted(license_id, allowed), license=license_id))
    return rows


CLASSIFIERS = {"MIT License": "MIT", "Apache Software License": "Apache-2.0", "BSD License": "BSD-3-Clause",
               "ISC License (ISCL)": "ISC", "Mozilla Public License 2.0 (MPL 2.0)": "MPL-2.0"}


def wheel_rows(wheel: Path, allowed: set[str]) -> list[dict[str, Any]]:
    """The engine's declared license and the notices for the fonts and data it redistributes."""
    rows = []
    with zipfile.ZipFile(wheel) as archive:
        names = archive.namelist()
        metadata = next((name for name in names if name.endswith(".dist-info/METADATA")), None)
        text = archive.read(metadata).decode("utf-8", "replace") if metadata else ""
        expression = next((line.split(":", 1)[1].strip() for line in text.splitlines()
                           if line.startswith("License-Expression:")), None)
        if expression is None:
            declared = [CLASSIFIERS.get(line.rsplit("::", 1)[1].strip())
                        for line in text.splitlines() if line.startswith("Classifier: License ::")]
            expression = " OR ".join(item for item in declared if item) or None
        license_files = [name for name in names if ".dist-info/licenses/" in name]
        rows.append(row(f"wheel:{wheel.name}", permitted(expression, allowed) and bool(license_files),
                        license=expression, licenseFiles=license_files))
        fonts = sorted(name for name in names if name.lower().endswith((".ttf", ".otf")))
        notices_name = next((name for name in names if name.endswith("FONT-NOTICES.json")), None)
        notices = json.loads(archive.read(notices_name)) if notices_name else {}
        listed = notices.get("fonts", {})
        font_license = notices.get("license_file")
        license_present = bool(font_license) and any(name.endswith("/" + font_license) for name in names)
        for font in fonts:
            entry = listed.get(Path(font).name) or {}
            ok = (license_present and bool(entry.get("copyright_notice"))
                  and entry.get("sha256") == hashlib.sha256(archive.read(font)).hexdigest())
            rows.append(row(f"wheel-font:{Path(font).name}", ok, license=notices.get("license")))
    return rows


def packaged_ui(frontend: Path, embedded: dict[str, str]) -> str:
    """Only credit JS assets whose bytes match the extracted shell's embedded inventory."""
    parts = []
    for member, digest in embedded.items():
        if not member.endswith(".js"):
            continue
        path = (frontend / member).resolve()
        if frontend.resolve() not in path.parents or not path.is_file():
            raise ValueError(f"Missing packaged frontend asset: {member}")
        data = path.read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise ValueError(f"Packaged frontend differs from embedded asset: {member}")
        parts.append(data.decode("utf-8").replace(r"\xA9", "©").replace(r"\u00A9", "©"))
    if not parts:
        raise ValueError("No embedded frontend scripts were verified")
    return "\n".join(parts)


def verify(repo: Path, register: dict[str, Any], payload: dict[str, dict[str, Any]], wheel: Path,
           cargo_metadata: dict[str, Any] | None = None, *, ui: str) -> dict[str, Any]:
    """``payload`` maps each installer member to its re-extracted ``sha256`` and ``path``."""
    allowed = set(register.get("permitted", []))
    groups = {
        "installerPayload": data_and_binaries(register, allowed, payload, ui),
        "cargo": cargo_rows(repo, allowed, cargo_metadata),
        "npm": npm_rows(repo, allowed),
        "engineWheel": wheel_rows(wheel, allowed),
    }
    failed = [item for rows in groups.values() for item in rows if not item["passed"]]
    ok = {name: all(item["passed"] for item in rows) and bool(rows) for name, rows in groups.items()}
    products = {"studio": {"passed": ok["installerPayload"] and ok["cargo"] and ok["npm"]},
                "engine": {"passed": ok["engineWheel"]}}
    return {"passed": all(ok.values()), "products": products, "failed": failed,
            "counts": {name: {"items": len(rows), "failed": sum(not item["passed"] for item in rows)}
                       for name, rows in groups.items()},
            "groups": groups}


def audit(repo: Path, folder: Path, wheel: Path, out: Path, archive: Path | None = None,
          frontend: Path | None = None) -> bool:
    register = json.loads(Path(__file__).with_name("data-rights.json").read_text(encoding="utf-8"))
    ui = shipped_text(repo)
    payload = {}
    if archive:
        manifest = json.loads(archive.read_text(encoding="utf-8-sig"))
        ui = packaged_ui(frontend, manifest["embeddedFrontendHashes"])
        assert {variant["variant"] for variant in manifest["variants"]} == {"Standard", "Offline"}
        for variant in manifest["variants"]:
            for name, entry in variant["files"].items():
                path = (folder / variant["variant"] / name).resolve(strict=True)
                assert path.is_relative_to(folder.resolve())
                with path.open("rb") as stream:
                    digest = hashlib.file_digest(stream, "sha256").hexdigest()
                assert digest == entry["sha256"]
                payload[name] = dict(path=str(path), sha256=digest)
        assert set(payload) >= set(register["binaries"])
    else:
        for name in register["starterData"]:
            path = folder / name
            with path.open("rb") as stream:
                digest = hashlib.file_digest(stream, "sha256").hexdigest()
            payload[name] = dict(path=str(path),sha256=digest)
    assert set(payload) >= set(register["starterData"])
    report = verify(repo, register, payload, wheel, ui=ui)
    report.update(scope="extracted" if archive else "source", legalApproval="pending",
                  wheelSha256=hashlib.sha256(wheel.read_bytes()).hexdigest(),
                  payload=payload, archive=str(archive) if archive else None)
    out.write_text(json.dumps(report,indent=2,ensure_ascii=False)+"\n", encoding="utf-8")
    print(json.dumps({key:report[key] for key in ("scope","counts","products","failed","legalApproval")},indent=2))
    return report["passed"]


if __name__ == "__main__":
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--folder", type=Path, required=True)
    parser.add_argument("--wheel", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--archive", type=Path)
    parser.add_argument("--frontend", type=Path)
    args = parser.parse_args()
    if bool(args.archive) != bool(args.frontend):
        parser.error("Provide the payload report and matching frontend together")
    raise SystemExit(0 if audit(Path(__file__).resolve().parents[2],args.folder,args.wheel,args.out,
                                args.archive,args.frontend) else 1)
