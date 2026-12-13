"""F02: rehearse rollback and verify the exact artifacts.

Subcommands, run in order on the signing workstation:

  manifest    Identify the exact deliverables, re-extract and rehash them against the F01 handoff, regenerate
              checksums and verify redistribution rights for starter data, binaries and dependencies.
  hosting     Download every starter file the Standard edition fetches and compare it with its pinned hash.
  signatures  Verify Authenticode status, chain and timestamp of every required Windows payload.
  rollback    Verify the guest rollback rehearsal and the project schema compatibility with the previous release.
  final-checks  Bind the rerun installation and render receipts to the exact final deliverables.
  decide      Record a named go or hold decision for one product (studio or engine). A go needs every gate.

Promotion of the Studio installers and of the upstream engine wheel are separate decisions. This tool never
uploads, publishes or changes an engine. Changed bytes invalidate the affected checks.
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
import zipfile
from base64 import urlsafe_b64decode
from pathlib import Path
from typing import Any

import authenticode as pe_image
import licenses
from f02_recovery import check_recovery_files
from phase_f_common import REPO, git_head, host_record, load, now, sha256_file, sha256_json, write

PRODUCTS = ("studio", "engine")
# The F02 checks named in W.4 and 6.8 and the gates that close each one.
CLOSURE = {
    "W.4": ("redistribution-rights", "hosting-availability", "final-signatures", "checksum-regeneration",
            "final-deliverable-checks", "release-authority"),
    "6.8": ("rollback-rehearsal", "artifact-identity", "final-deliverable-checks", "release-authority"),
}
SIGNED_SUFFIXES = (".exe", ".dll", ".pyd")
MICROSOFT_PAYLOADS = re.compile(r"MicrosoftEdgeWebView2", re.I)


# ---------------------------------------------------------------------------
# Shared checks
# ---------------------------------------------------------------------------

def gate(passed: bool, **detail: Any) -> dict[str, Any]:
    return {"passed": bool(passed), **detail}


def studio_version(repo: Path = REPO) -> str:
    return load(repo / "src-tauri/tauri.conf.json")["version"]


def wheel_check(wheel: Path) -> dict[str, Any]:
    """Every member must match the wheel's own RECORD. The version comes from its METADATA."""
    problems: list[str] = []
    version = None
    with zipfile.ZipFile(wheel) as archive:
        names = archive.namelist()
        record_name = next((name for name in names if name.endswith(".dist-info/RECORD")), None)
        metadata_name = next((name for name in names if name.endswith(".dist-info/METADATA")), None)
        if not record_name or not metadata_name:
            return gate(False, problems=["Wheel has no RECORD or METADATA"])
        version_line = re.search(r"^Version:\s*(\S+)", archive.read(metadata_name).decode("utf-8"), re.M)
        version = version_line.group(1) if version_line else None
        recorded = {}
        for line in archive.read(record_name).decode("utf-8").splitlines():
            parts = line.rsplit(",", 2)
            if len(parts) == 3 and parts[1]:
                recorded[parts[0]] = parts[1]
        for name in names:
            if name == record_name or name.endswith("/"):
                continue
            expected = recorded.get(name)
            if not expected:
                problems.append(f"{name} is absent from RECORD")
                continue
            algorithm, _, encoded = expected.partition("=")
            if algorithm != "sha256":
                problems.append(f"{name} uses {algorithm}")
                continue
            actual = hashlib.sha256(archive.read(name)).digest()
            if actual != urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)):
                problems.append(f"{name} differs from RECORD")
        missing = sorted(set(recorded) - set(names))
        problems += [f"{name} in RECORD is absent" for name in missing]
    return gate(not problems, version=version, members=len(names), problems=problems)


def read_checksum_sidecar(path: Path) -> str | None:
    if not path.is_file():
        return None
    match = re.match(r"\s*([0-9a-fA-F]{64})\b", path.read_text(encoding="utf-8-sig"))
    return match.group(1).lower() if match else None


# ---------------------------------------------------------------------------
# manifest
# ---------------------------------------------------------------------------

def member_identity(name: str, final: Path, recorded: dict[str, Any], tested_root: Path | None) -> dict[str, Any]:
    """A member is identical to the qualified one, or it is that file with only an Authenticode signature added."""
    row = {"bytes": final.stat().st_size, "sha256": sha256_file(final)}
    if row == recorded:
        return {**row, "relation": "identical", "passed": True}
    tested = tested_root / name if tested_root else None
    if tested is None or not tested.is_file():
        return {**row, "relation": "different", "passed": False,
                "problem": "Differs from the qualified bytes and the tested file is unavailable for comparison"}
    if sha256_file(tested) != recorded["sha256"]:
        return {**row, "relation": "different", "passed": False, "problem": "The tested file no longer matches its record"}
    return {**row, **pe_image.equivalent(tested, final)}


def matches_archive_inventory(listing: str, item: dict[str, Any]) -> bool:
    """Compare every NSIS member, including plug-ins, before selectively extracting the payload."""
    lines = listing.splitlines()
    paths = [line[7:].replace("\\", "/") for line in lines if line.startswith("Path = ")][1:]
    application = [name for name in paths if not name.startswith("$PLUGINSDIR/")]
    return bool(paths and "Type = Nsis" in lines
                and len({name.casefold() for name in paths}) == len(paths)
                and all(not any(part in ("", ".", "..") or ":" in part for part in name.split("/")) for name in paths)
                and sorted(paths) == sorted(item.get("archiveMembers", []))
                and sorted(application) == sorted(item["files"]))


def plugin_inventory(seven_zip: Path, setup: Path, target: Path, members: list[str]) -> dict[str, dict[str, Any]]:
    """Keep transient installer helpers separate from the installed application payload."""
    if not members:
        return {}
    target.mkdir(parents=True, exist_ok=False)
    proc = subprocess.run([str(seven_zip), "x", "-tNsis", "-sccUTF-8", "-y", f"-o{target}", str(setup),
                           *[name.replace("/", "\\") for name in members]],
                          capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=3600)
    found = sorted(p.relative_to(target).as_posix() for p in target.rglob("*") if p.is_file())
    if proc.returncode or found != sorted(members):
        raise ValueError(f"{setup.name} NSIS plug-in extraction did not match the archive inventory")
    return {name: {"sha256": sha256_file(target / name), "bytes": (target / name).stat().st_size}
            for name in found}


def reextract(package_dir: Path, seven_zip: Path, qualified: dict[str, Any], scratch: Path,
              tested_extract: Path | None = None, tested_packages: Path | None = None) -> dict[str, Any]:
    """Re-extract each installer into a fresh directory and compare every member with the qualified payload.

    The Phase E verifier also pins the git HEAD used at packaging time, which a merged checkout cannot reproduce.
    The release check needs the bytes: the same members, each identical to the qualified file or that file with
    only a signature added, and one shell shared by both editions. A rebuilt installer must itself be signed;
    the signature check then verifies it.
    """
    problems: list[str] = []
    variants = {}
    for item in qualified.get("variants", []):
        variant = item["variant"]
        setup = package_dir / item["filename"]
        target = scratch / variant
        target.mkdir(parents=True, exist_ok=False)
        if not setup.is_file():
            problems.append(f"{variant} installer is missing")
            continue
        setup_identical = sha256_file(setup) == item["setupSha256"]
        if not setup_identical and not pe_image.is_signed(setup):
            problems.append(f"{variant} installer differs from the qualified installer and is not signed")
        listing = subprocess.run([str(seven_zip), "l", "-tNsis", "-slt", "-sccUTF-8", str(setup)],
                                 capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=3600)
        (scratch / f"{variant}-list.log").write_text(listing.stdout + listing.stderr, encoding="utf-8")
        if listing.returncode or not matches_archive_inventory(listing.stdout, item):
            problems.append(f"{variant} archive inventory differs from the tested payload")
            continue
        # E02 records NSIS helper names and the whole setup digest. When the wrapper changes,
        # independently recover the original helpers from the hash-verified setup before comparing.
        helpers = [name for name in item["archiveMembers"] if name.startswith("$PLUGINSDIR/")]
        try:
            plugins = plugin_inventory(seven_zip, setup, scratch / f"{variant}-plugins", helpers)
            reference = plugins
            if helpers and not setup_identical:
                original = tested_packages / item["filename"] if tested_packages is not None else None
                if not original or not original.is_file() or sha256_file(original) != item["setupSha256"]:
                    problems.append(f"{variant} requires the original qualified installer to compare NSIS plug-ins")
                    continue
                reference = plugin_inventory(seven_zip, original, scratch / f"{variant}-tested-plugins", helpers)
            verified_plugins = {}
            for name, row in plugins.items():
                match = row == reference[name]
                verified_plugins[name] = {**row, "testedSha256": reference[name]["sha256"], "passed": match}
                if not match:
                    problems.append(f"{variant} NSIS plug-in differs from the qualified installer: {name}")
        except ValueError as exc:
            problems.append(str(exc))
            continue
        members = sorted(item["files"])
        proc = subprocess.run([str(seven_zip), "x", "-tNsis", "-sccUTF-8", "-y", f"-o{target}", str(setup),
                               *[name.replace("/", "\\") for name in members]],
                              capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=3600)
        (scratch / f"{variant}-extract.log").write_text(proc.stdout + proc.stderr, encoding="utf-8")
        if proc.returncode != 0:
            problems.append(f"{variant} extraction exited {proc.returncode}")
            continue
        found = sorted(path.relative_to(target).as_posix() for path in target.rglob("*") if path.is_file())
        if found != members:
            problems.append(f"{variant} members differ: {sorted(set(found) ^ set(members))[:10]}")
        tested_root = (tested_extract / variant if tested_extract
                       else Path(item["extractDir"]) if item.get("extractDir") else None)
        files = {name: member_identity(name, target / name, item["files"][name], tested_root)
                 for name in found if name in item["files"]}
        changed = sorted(name for name, row in files.items() if not row["passed"])
        if changed:
            problems.append(f"{variant} members differ beyond a signature: {changed}")
        shell = files.get("forge3d-studio-shell.exe", {})
        if not shell.get("passed"):
            problems.append(f"{variant} extracted shell is not the qualified shell")
        variants[variant] = {"members": len(found), "installer": "identical" if setup_identical else "signed-rebuild",
                             "files": files, "plugins": verified_plugins, "archiveMemberCount": len(found) + len(plugins)}
    if {item["variant"] for item in qualified.get("variants", [])} != {"Standard", "Offline"}:
        problems.append("The qualified payload must cover Standard and Offline")
    shells = {row["files"].get("forge3d-studio-shell.exe", {}).get("sha256") for row in variants.values()}
    if len(shells) != 1:
        problems.append("The two editions do not carry the same shell bytes")
    return gate(not problems, problems=problems, variants=variants, extractDir=str(scratch))


def wheel_identity(tested: Path | None, final: Path, tested_sha256: str) -> dict[str, Any]:
    """The final wheel is the tested wheel, or the same wheel whose native binaries only gained signatures."""
    digest = sha256_file(final)
    if digest == tested_sha256:
        return gate(True, relation="identical")
    if tested is None or not tested.is_file() or sha256_file(tested) != tested_sha256:
        return gate(False, relation="different", problem="Supply --tested-wheel with the qualified wheel to compare")
    problems, members = [], {}
    with zipfile.ZipFile(tested) as old, zipfile.ZipFile(final) as new:
        old_names, new_names = sorted(old.namelist()), sorted(new.namelist())
        if old_names != new_names:
            problems.append(f"Members differ: {sorted(set(old_names) ^ set(new_names))[:10]}")
        for name in sorted(set(old_names) & set(new_names)):
            before, after = old.read(name), new.read(name)
            if before == after:
                continue
            if name.endswith(".dist-info/RECORD"):
                members[name] = "regenerated"  # wheel_check verifies it against the final members
                continue
            relation = pe_image.equivalent(before, after) if name.lower().endswith(SIGNED_SUFFIXES) else {
                "relation": "different", "passed": False}
            members[name] = relation["relation"]
            if not relation["passed"]:
                problems.append(f"{name} differs beyond a signature")
    return gate(not problems, relation="signed-rebuild" if not problems else "different", members=members,
                problems=problems)


def cmd_manifest(args: argparse.Namespace) -> int:
    out = prepare(args.out)
    handoff = load(args.f01_handoff)
    previous = load(args.previous_release) if args.previous_release else {}
    candidate = handoff["candidate"]
    provenance = load(args.package_dir / "provenance.json")
    qualified = load(args.payload_report)
    checks: dict[str, Any] = {}
    checks["f01Handoff"] = gate(handoff.get("candidateVerified") is True
                                and handoff.get("studioRelease", {}).get("promotableToF02") is True,
                                promotable=handoff.get("studioRelease", {}).get("promotableToF02"),
                                blockedRows=handoff.get("studioRelease", {}).get("blockedRows", []),
                                engineConvergence=handoff.get("engineConvergence", {}).get("passed"))
    files: dict[str, dict[str, Any]] = {}
    sums = []
    installer_rows = []
    for row in provenance["installers"]:
        path = args.package_dir / row["filename"]
        digest = sha256_file(path)
        files[row["filename"]] = {"product": "studio", "path": str(path), "bytes": path.stat().st_size, "sha256": digest}
        sidecar = read_checksum_sidecar(path.with_name(path.name + ".sha256"))
        installer_rows.append({"variant": row["variant"], "sha256": sha256_file(path), "sidecar": sidecar,
                               "tested": candidate["installers"].get(row["variant"])})
        sums.append(f"{digest}  {row['filename']}")
    if args.seven_zip:
        checks["reextracted"] = reextract(args.package_dir, args.seven_zip, qualified, out / "reextract",
                                          args.tested_extract,
                                          getattr(args, "tested_packages", None) or args.payload_report.parent / "packages")
        observed = {item["variant"]: item["setupSha256"] for item in qualified["variants"]}
        if observed != candidate["installers"] or len(qualified["variants"]) != len(observed):
            checks["reextracted"]["passed"] = False
            checks["reextracted"]["problems"].append("Qualified setup digests differ from the F01 handoff")
        extract_dir = out / "reextract"
    else:
        checks["reextracted"] = gate(False, problem="Supply --seven-zip to re-extract the installers")
        extract_dir = None
    variants = checks["reextracted"].get("variants", {})
    for row in installer_rows:
        # A signed rebuild counts as tested only when every member matched the qualified payload.
        row["relation"] = "identical" if row["sha256"] == row["tested"] else variants.get(row["variant"], {}).get(
            "installer", "different")
        row["passed"] = (row["relation"] == "identical" or (
            row["relation"] == "signed-rebuild" and checks["reextracted"]["passed"]))
    checks["installersTested"] = gate(bool(installer_rows) and all(r["passed"] for r in installer_rows)
                                      and provenance["sourceFingerprint"] == candidate["sourceFingerprint"],
                                      installers=installer_rows)
    wheel_digest = sha256_file(args.wheel)
    files[args.wheel.name] = {"product": "engine", "path": str(args.wheel), "bytes": args.wheel.stat().st_size,
                              "sha256": wheel_digest}
    sums.append(f"{wheel_digest}  {args.wheel.name}")
    wheel = wheel_check(args.wheel)
    identity = wheel_identity(args.tested_wheel, args.wheel, candidate["engineWheelSha256"])
    checks["wheelTested"] = gate(identity["passed"] and wheel["passed"], sha256=wheel_digest,
                                 tested=candidate["engineWheelSha256"], identity=identity, record=wheel)
    (out / "SHA256SUMS").write_text("\n".join(sums) + "\n", encoding="utf-8")
    checks["checksumsRegenerated"] = gate(all(r["sidecar"] == r["sha256"] for r in installer_rows),
                                          file=str(out / "SHA256SUMS"))
    payload = {}
    for variant, row in variants.items():
        for member, entry in row.get("files", {}).items():
            payload.setdefault(member, {"sha256": entry["sha256"], "path": str(out / "reextract" / variant / member)})
        for member, entry in row.get("plugins", {}).items():
            path = out / "reextract" / f"{variant}-plugins" / member
            previous_helper = payload.setdefault(member, {"sha256": entry["sha256"], "path": str(path)})
            if previous_helper["sha256"] != entry["sha256"]:
                checks["reextracted"]["passed"] = False
                checks["reextracted"]["problems"].append(f"NSIS helper differs across editions: {member}")
    if payload and checks["reextracted"]["passed"]:
        # E02 independently verified the embedded assets against this shell. Do not execute
        # installer contents or use unbundled source text to satisfy attribution requirements.
        embedded = qualified.get("embeddedFrontendHashes", {})
        try:
            if (qualified.get("sourceFingerprint") != candidate["sourceFingerprint"]
                    or qualified.get("shellSha256") != candidate["shellSha256"]
                    or any(v["files"]["forge3d-studio-shell.exe"]["sha256"] != candidate["shellSha256"]
                           for v in qualified["variants"])
                    or embedded != provenance.get("embeddedFrontend")):
                raise ValueError("The E02 embedded frontend is not bound to the F01 shell and source")
            ui = licenses.packaged_ui(args.package_dir / "frontend", embedded)
            frontend = gate(True, scripts=sum(name.endswith(".js") for name in embedded),
                            payloadReportSha256=sha256_file(args.payload_report))
        except (ValueError, OSError, KeyError) as error:
            ui, frontend = "", gate(False, problem=str(error))
        register = load(args.licenses)
        rights = licenses.verify(REPO, register, payload, args.wheel, ui=ui)
        notices = licenses.installer_notices(register, out)
        rights["installerNotices"] = notices
        rights["embeddedFrontend"] = frontend
        rights["products"]["studio"]["passed"] &= frontend["passed"] and notices["passed"]
        rights["passed"] &= frontend["passed"] and notices["passed"]
        checks["redistributionRights"] = rights
    else:
        checks["redistributionRights"] = gate(False, problem="Re-extract the installers to check what they ship",
                                              products={p: gate(False) for p in PRODUCTS})
    manifest = {
        "generatedUtc": now(), "repoHead": git_head(), "host": host_record(),
        "candidate": candidate, "f01HandoffSha256": sha256_file(args.f01_handoff),
        "studioDistribution": args.studio_distribution,
        "versions": {"studio": studio_version(), "engine": wheel.get("version")}, "files": files,
        "extractDir": str(extract_dir) if extract_dir else None,
        "previous": previous, "checks": checks,
        "presigningPassed": all(item["passed"] for item in checks.values()),
    }
    write(out / "release-manifest.json", manifest)
    print(f"[F02 manifest] presigning={manifest['presigningPassed']} · {out / 'release-manifest.json'}")
    return 0 if manifest["presigningPassed"] else 1


# ---------------------------------------------------------------------------
# signatures
# ---------------------------------------------------------------------------

AUTHENTICODE = (
    "$ErrorActionPreference='Stop'; $s = Get-AuthenticodeSignature -LiteralPath $env:F02_SIGNED_FILE; "
    "$c = $s.SignerCertificate; $chain = $null; "
    "if ($c) { $x = [Security.Cryptography.X509Certificates.X509Chain]::new(); "
    "$x.ChainPolicy.RevocationMode = 'Online'; $ok = $x.Build($c); "
    "$chain = @{ built = $ok; status = @($x.ChainStatus | ForEach-Object { $_.Status.ToString() }) } }; "
    "@{ status = $s.Status.ToString(); statusMessage = $s.StatusMessage; "
    "subject = $c.Subject; thumbprint = $c.Thumbprint; notAfter = if ($c) { $c.NotAfter.ToString('o') } else { $null }; "
    "timestamped = [bool]$s.TimeStamperCertificate; timestamper = $s.TimeStamperCertificate.Subject; "
    "chain = $chain } | ConvertTo-Json -Compress -Depth 4"
)


def authenticode(path: Path) -> dict[str, Any]:
    env = {key: value for key, value in os.environ.items() if key.upper() != "PSMODULEPATH"}
    env["F02_SIGNED_FILE"] = str(path)
    shell = shutil.which("powershell.exe") or shutil.which("pwsh")
    if not shell:
        return {"status": "Unverifiable", "statusMessage": "PowerShell is unavailable on this host"}
    proc = subprocess.run([shell, "-NoProfile", "-NonInteractive", "-Command", AUTHENTICODE], capture_output=True,
                          text=True, timeout=300, env=env)
    if proc.returncode != 0:
        return {"status": "Unverifiable", "statusMessage": proc.stderr.strip()[-500:]}
    return json.loads(proc.stdout.strip())


def judge_signature(name: str, info: dict[str, Any]) -> dict[str, Any]:
    """Valid, timestamped and chained. Bundled WebView2 payloads must be Microsoft's."""
    microsoft = bool(MICROSOFT_PAYLOADS.search(name))
    third_party = microsoft or name.startswith(("Standard-plugins/$PLUGINSDIR/", "Offline-plugins/$PLUGINSDIR/"))
    signer_ok = "Microsoft Corporation" in (info.get("subject") or "") if microsoft else True
    chain = info.get("chain") or {}
    passed = (info.get("status") == "Valid" and signer_ok and info.get("timestamped") is True
              and chain.get("built") is True)
    return {"file": name, "thirdParty": third_party, **info, "passed": passed}


def signed_payloads(manifest: dict[str, Any], scratch: Path) -> list[tuple[str, str, Path]]:
    """Installers, every extracted Windows binary, and the native extension inside the wheel."""
    payloads = []
    for name, entry in manifest["files"].items():
        path = Path(entry["path"])
        if entry["product"] == "studio":
            payloads.append(("studio", name, path))
        elif path.suffix == ".whl":
            with zipfile.ZipFile(path) as archive:
                for member in archive.namelist():
                    if member.lower().endswith(SIGNED_SUFFIXES):
                        target = scratch / "wheel" / member
                        target.parent.mkdir(parents=True, exist_ok=True)
                        target.write_bytes(archive.read(member))
                        payloads.append(("engine", f"{name}!{member}", target))
    extract = manifest.get("extractDir")
    if extract and Path(extract).is_dir():
        for path in sorted(Path(extract).rglob("*")):
            if path.is_file() and path.suffix.lower() in SIGNED_SUFFIXES:
                relative = path.relative_to(extract)
                # Extractions of the previous installers are comparison inputs.
                if relative.parts[0] in ("Standard-tested-plugins", "Offline-tested-plugins"):
                    continue
                payloads.append(("studio", relative.as_posix(), path))
    return payloads


def signature_policy(manifest: dict[str, Any], rows: list[dict[str, Any]], product: str) -> dict[str, Any]:
    """GitHub permits unsigned first-party Studio files. A bad signature still fails."""
    github = product == "studio" and manifest.get("studioDistribution") == "github"
    actual = {r["file"]: r for r in rows if r["product"] == product}
    expected = {}
    helpers = set()
    unverified = set()
    if product == "studio":
        expected = {name: entry["sha256"] for name, entry in files_of(manifest, product).items()}
        variants = manifest["checks"]["reextracted"].get("variants", {})
        for variant, data in variants.items():
            for name, entry in data["files"].items():
                if name.lower().endswith(SIGNED_SUFFIXES):
                    expected[f"{variant}/{name}"] = entry["sha256"]
            for name, entry in data.get("plugins", {}).items():
                if name.lower().endswith(SIGNED_SUFFIXES):
                    key = f"{variant}-plugins/{name}"
                    helpers.add(key)
                    expected[key] = entry["sha256"]
                    if (not name.startswith("$PLUGINSDIR/") or entry.get("passed") is not True
                            or entry["sha256"] != entry.get("testedSha256")):
                        unverified.add(key)
        complete = (set(variants) == {"Standard", "Offline"}
                    and {edition_of(n) for n in files_of(manifest, product)} == {"Standard", "Offline"}
                    and any(MICROSOFT_PAYLOADS.search(n) for n in expected))
    else:
        for name, entry in files_of(manifest, product).items():
            for member, digest in wheel_natives(Path(entry["path"])).items():
                expected[f"{name}!{member}"] = digest
        complete = bool(expected)
    mismatched = sorted(k for k in expected.keys() | actual.keys()
                        if k in unverified or k not in actual or k not in expected or actual[k]["sha256"] != expected[k])
    unsigned = sorted(n for n, r in actual.items() if r["status"] == "NotSigned")
    invalid = sorted(n for n, r in actual.items() if not r["passed"]
                     and not (github and n in unsigned and n not in helpers and not r["thirdParty"] and not r.get("thumbprint")))
    signers = {(r.get("thumbprint") or "").upper(): r.get("subject") for r in actual.values()
               if not r["thirdParty"] and r["file"] not in helpers and r.get("thumbprint")}
    unique = len(actual) == sum(r["product"] == product for r in rows)
    valid = complete and unique and not mismatched and not invalid and len(signers) <= 1 and (github or bool(signers))
    return gate(valid, policy="github" if github else "signed", unsigned=unsigned, invalid=invalid,
                missingOrChanged=mismatched, signers=sorted(signers.items()))


def cmd_signatures(args: argparse.Namespace) -> int:
    out = prepare(args.out)
    manifest = load(args.manifest)
    with tempfile.TemporaryDirectory(prefix="f02-signatures-") as temp:
        rows = [{"product": product, **judge_signature(name, authenticode(path)), "sha256": sha256_file(path)}
                for product, name, path in signed_payloads(manifest, Path(temp))]
    products = {product: signature_policy(manifest, rows, product) for product in PRODUCTS}
    if len({s[0] for p in products.values() for s in p["signers"]}) > 1:
        for policy in products.values():
            policy.update(passed=False, problem="First-party Windows signers disagree")
    report = {"generatedUtc": now(), "manifestSha256": sha256_file(args.manifest),
              "files": rows, "products": products, "passed": all(p["passed"] for p in products.values())}
    write(out / "signature-verification.json", report)
    print(f"[F02 signatures] studio={products['studio']['passed']} engine={products['engine']['passed']} "
          f"· {out / 'signature-verification.json'}")
    return 0 if report["passed"] else 1


def final_shell(manifest: dict[str, Any]) -> str | None:
    """The one shell both re-extracted final installers carry, or None."""
    variants = (manifest["checks"].get("reextracted") or {}).get("variants") or {}
    shells = {row.get("files", {}).get("forge3d-studio-shell.exe", {}).get("sha256") for row in variants.values()}
    shells.discard(None)
    return next(iter(shells)) if len(shells) == 1 else None


def files_of(manifest: dict[str, Any], product: str) -> dict[str, dict[str, Any]]:
    return {name: entry for name, entry in manifest["files"].items() if entry["product"] == product}


def wheel_natives(wheel: Path) -> dict[str, str]:
    """SHA-256 of each native binary in a wheel, by member path."""
    with zipfile.ZipFile(wheel) as archive:
        return {name: hashlib.sha256(archive.read(name)).hexdigest() for name in archive.namelist()
                if name.lower().endswith(SIGNED_SUFFIXES)}


# ---------------------------------------------------------------------------
# rollback
# ---------------------------------------------------------------------------

def schema_version(text: str) -> int | None:
    match = re.search(r"pub const SCHEMA_VERSION: u32 = (\d+);", text)
    return int(match.group(1)) if match else None


def schema_check(previous_rev: str | None, repo: Path = REPO) -> dict[str, Any]:
    """The previous release must read what the candidate writes. A newer schema is irreversible."""
    current = schema_version((repo / "crates/studio-core/src/project.rs").read_text(encoding="utf-8"))
    if not previous_rev:
        return gate(False, candidate=current, problem="Supply --previous-source with the previous release revision")
    proc = subprocess.run(["git", "show", f"{previous_rev}:crates/studio-core/src/project.rs"], cwd=repo,
                          capture_output=True, text=True, encoding="utf-8")
    previous = schema_version(proc.stdout) if proc.returncode == 0 else None
    return gate(current is not None and previous is not None and current <= previous,
                candidate=current, previous=previous, previousSource=previous_rev,
                problem=None if previous is not None else f"Cannot read {previous_rev}: {proc.stderr.strip()[:200]}")


def verify_rollback(receipt_dir: Path, manifest: dict[str, Any]) -> dict[str, Any]:
    path = receipt_dir / "rollback-receipt.json"
    if not path.is_file():
        return gate(False, problem=f"No rollback receipt at {path}")
    receipt = load(path)
    previous = manifest.get("previous") or {}
    candidate = manifest["candidate"]
    # The rehearsal runs on the final deliverables, which signing may have changed since F01 tested them.
    shell = final_shell(manifest)
    installers = {edition_of(name): entry["sha256"] for name, entry in files_of(manifest, "studio").items()
                  if edition_of(name)}
    wheels = {entry["sha256"] for entry in files_of(manifest, "engine").values()}
    problems = []

    def expect(condition: bool, message: str) -> None:
        if not condition:
            problems.append(message)

    expect(receipt.get("passed") is True, "The guest rehearsal did not pass")
    expect(receipt.get("arch") == "AMD64" and bool(receipt.get("snapshotId")), "Not a recorded Windows x64 snapshot")
    expect(receipt.get("sourceFingerprint") == candidate["sourceFingerprint"], "Different candidate source")
    expect(shell is not None and receipt.get("candidateShellSha256") == shell, "Not the final deliverable shell")
    installer = installers.get(receipt.get("variant"))
    expect(bool(installer) and receipt.get("candidateInstallerSha256") == installer, "Not a final deliverable installer")
    expect(receipt.get("candidateWheelSha256") in wheels, "Not the final deliverable wheel")
    expect(bool(previous.get("studioInstallerSha256"))
           and receipt.get("previousInstallerSha256") == previous.get("studioInstallerSha256"),
           "Previous installer is not the previous qualified release")
    expect(bool(previous.get("engineWheelSha256"))
           and receipt.get("previousWheelSha256") == previous.get("engineWheelSha256"),
           "Previous wheel is not the previous qualified engine")
    labels = [step.get("label") for step in receipt.get("steps", [])]
    expect(labels == ["previous-first-install", "candidate-upgrade", "rollback-to-previous"],
           f"Unexpected installation order {labels}")
    steps = {step.get("label"): step for step in receipt.get("steps", [])}
    for label, step in steps.items():
        expected = installer if label == "candidate-upgrade" else previous.get("studioInstallerSha256")
        expect(expected and step.get("installerSha256") == expected and step.get("exitCode") == 0,
               f"{label} lacks a successful installation of the pinned installer")
    prior_shell = steps.get("previous-first-install", {}).get("shellSha256")
    expect(bool(prior_shell) and prior_shell == previous.get("studioShellSha256"),
           "The initial shell does not match the previous qualified build")
    expect(shell is not None and steps.get("candidate-upgrade", {}).get("shellSha256") == shell,
           "The upgrade did not install the final shell")
    expect(steps.get("rollback-to-previous", {}).get("shellSha256")
           == steps.get("previous-first-install", {}).get("shellSha256"), "The rollback did not restore the previous shell")
    actions = {}
    for action in ("seed", "rehearse"):
        record = receipt.get(action) or {}
        inner_path = (receipt_dir / str(record.get("receipt", ""))).resolve()
        inner = load(inner_path) if receipt_dir.resolve() in inner_path.parents and inner_path.is_file() else {}
        expect(bool(inner) and sha256_file(inner_path) == record.get("receiptSha256"), f"{action} receipt changed or is missing")
        expect(inner.get("action") == action and inner.get("passed") is True and record.get("exitCode") == 0,
               f"{action} did not pass")
        actions[action] = inner
    expect(actions["seed"].get("shellSha256") == shell, "The project was not written by the final shell")
    expect(actions["rehearse"].get("fixtureHashesBefore") is True, "Fixture hashes were not verified before launch")
    rehearsal = actions.get("rehearse", {}).get("rehearsal") or {}
    for key in ("opened", "edited", "rendered", "savedCopy", "crashRecovered", "candidateRecoveryRestored"):
        expect(rehearsal.get(key) is True, f"Rehearsal step {key} missing")
    after = actions["rehearse"].get("fixtureHashesAfter")
    expect(after is True, "Fixture hashes changed" if after is False else "No post-recovery fixture comparison")
    expect(actions.get("rehearse", {}).get("shellSha256") == steps.get("previous-first-install", {}).get("shellSha256"),
           "The rehearsal did not run the previous shell")
    # Cross-check the transcript and retained export independently of the summary flags.
    events = actions["rehearse"].get("steps", [])
    details = {event.get("name"): event for event in events}
    expected_order = ["previous-release-started", "restored-candidate-autosave", "opened-candidate-project",
                      "edited", "rendered", "saved-copy", "crashed", "recovered"]
    if "previous-engine-environment" in details:
        expected_order.insert(4, "previous-engine-environment")
    expect([event.get("name") for event in events] == expected_order, "Incomplete or unordered recovery transcript")
    seed = actions["seed"].get("seed") or {}
    snapshot = seed.get("snapshot") or {}
    expect(bool(snapshot.get("id")) and snapshot["id"] == details.get("restored-candidate-autosave", {}).get("snapshot"),
           "Candidate snapshot was not restored")
    crash = details.get("crashed", {}).get("snapshot")
    expect(bool(crash) and crash == details.get("recovered", {}).get("crashSnapshot"),
           "Recovered a different crash snapshot")
    rendered = details.get("rendered", {})
    engine = rendered.get("engine") or details.get("previous-engine-environment", {})
    expect(engine.get("wheelSha256") == previous.get("engineWheelSha256"), "Wrong runtime wheel during rollback")
    def check_image(path: Path, label: str, digest: str | None = None) -> None:
        from PIL import Image
        path = path.resolve()
        if receipt_dir.resolve() not in path.parents or not path.is_file() or (
                digest is not None and sha256_file(path) != digest):
            problems.append(f"Missing or modified {label}")
            return
        try:
            with Image.open(path, formats=["PNG"]) as image:
                expect(image.size == (rendered.get("width"), rendered.get("height")),
                       f"{label} dimensions do not match the transcript")
                # The terrain fixture must contain visible detail. A driver can return
                # a valid, correctly sized all-black PNG and a successful exit code.
                visible = Image.new("RGBA", image.size, "black")
                visible.alpha_composite(image.convert("RGBA"))
                expect(any(lo != hi for lo, hi in visible.convert("RGB").getextrema()),
                       f"{label} is blank")
        except (OSError, ValueError, Image.DecompressionBombError):
            problems.append(f"{label} is not a decodable PNG")

    check_image(receipt_dir / "rehearse/rollback-still.png", "Rollback terrain render", rendered.get("sha256") or "")
    if details.get("edited", {}).get("stillAov", {}).get("depth"):
        check_image(receipt_dir / "rehearse/rollback-still_depth.png", "Rollback depth export")
    durable = {name: digest for name, digest in seed.get("files", {}).items() if name != snapshot.get("path")}
    expect(len(durable) == 5 and snapshot.get("path") in seed.get("files", {})
           and actions["rehearse"].get("durableHashesAfter") == durable,
           "Post-recovery hashes do not match the candidate fixtures and project")
    recovery_files = None
    try:
        recovery_files = check_recovery_files(receipt_dir, seed, actions["rehearse"], details)
    except (OSError, KeyError, TypeError, ValueError, AttributeError) as error:
        problems.append(f"Invalid rollback project evidence: {error}")
    return gate(not problems, receipt=str(path), receiptSha256=sha256_file(path), problems=problems,
                snapshotId=receipt.get("snapshotId"), variant=receipt.get("variant"), recoveryFiles=recovery_files,
                guestError=receipt.get("error"), actionErrors={action: row["error"] for action, row in actions.items()
                                                              if row.get("error")})


def cmd_rollback(args: argparse.Namespace) -> int:
    out = prepare(args.out)
    manifest = load(args.manifest)
    guest = verify_rollback(args.receipt_dir, manifest) if args.receipt_dir else gate(
        False, problem="Run f02_rollback_vm.ps1 in a disposable guest and pass --receipt-dir")
    schema = schema_check(args.previous_source or (manifest.get("previous") or {}).get("source"))
    report = {"generatedUtc": now(), "manifestSha256": sha256_file(args.manifest), "guest": guest, "schema": schema,
              "passed": guest["passed"] and schema["passed"]}
    write(out / "rollback-verification.json", report)
    print(f"[F02 rollback] guest={guest['passed']} schema={schema['passed']} · {out / 'rollback-verification.json'}")
    return 0 if report["passed"] else 1


# ---------------------------------------------------------------------------
# hosting
# ---------------------------------------------------------------------------

def starter_downloads(repo: Path = REPO) -> list[dict[str, Any]]:
    """The URL, size and hash of every starter file the Standard edition downloads, read from starters.rs."""
    source = (repo / "src-tauri/src/starters.rs").read_text(encoding="utf-8").split("#[cfg(test)]")[0]
    revision = re.search(r'const REVISION: &str = "([0-9a-f]{40})";', source).group(1)
    tif_host, other_host = re.findall(r'^\s*"([a-z0-9.\-]+\.com[a-z/]*)"\s*$', source, re.M)[:2]
    template = re.search(r'"(https://\{host\}/[^"]+)"', source).group(1)
    rows = []
    for relative, size, sha in re.findall(
            r'relative:\s*"(assets/[^"]+)",\s*bytes:\s*(\d+),\s*sha:\s*"([a-f0-9]{64})"', source):
        host = tif_host if relative.endswith(".tif") else other_host
        url = template.replace("{host}", host).replace("{REVISION}", revision).replace("{}", relative)
        rows.append({"relative": relative, "url": url, "bytes": int(size), "sha256": sha})
    return rows


def fetch_digest(url: str, limit: int) -> dict[str, Any]:
    import urllib.request
    digest, total = hashlib.sha256(), 0
    request = urllib.request.Request(url, headers={"User-Agent": "forge3d-studio-f02-hosting-check"})
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            status = response.status
            while chunk := response.read(1 << 20):
                total += len(chunk)
                if total > limit:
                    return {"status": status, "bytes": total, "problem": "More bytes than pinned"}
                digest.update(chunk)
    except OSError as error:
        return {"status": getattr(error, "code", None), "bytes": total, "problem": str(error)[:200]}
    return {"status": status, "bytes": total, "sha256": digest.hexdigest()}


def hosting_check(downloads: list[dict[str, Any]], fetch=fetch_digest) -> dict[str, Any]:
    rows = []
    for item in downloads:
        observed = fetch(item["url"], item["bytes"])
        ok = observed.get("bytes") == item["bytes"] and observed.get("sha256") == item["sha256"]
        rows.append({**item, "observed": observed, "passed": ok})
    return gate(bool(rows) and all(r["passed"] for r in rows), files=rows,
                unavailable=[r["relative"] for r in rows if not r["passed"]])


def cmd_hosting(args: argparse.Namespace) -> int:
    out = prepare(args.out)
    result = hosting_check(starter_downloads())
    report = {"generatedUtc": now(), "manifestSha256": sha256_file(args.manifest), **result}
    write(out / "hosting-verification.json", report)
    print(f"[F02 hosting] passed={report['passed']} files={len(report['files'])} "
          f"unavailable={len(report['unavailable'])} · {out / 'hosting-verification.json'}")
    return 0 if report["passed"] else 1


# ---------------------------------------------------------------------------
# final-checks
# ---------------------------------------------------------------------------

# Install lanes that must pass on the final bytes for each edition. Any listed scenario covers its edition.
FINAL_INSTALL_LANES = {"Standard": ("online-standard", "offline-standard"), "Offline": ("isolated-offline",)}


def edition_of(filename: str) -> str | None:
    match = re.search(r"-(Standard|Offline)\.exe$", filename)
    return match.group(1) if match else None


def install_receipt_check(path: Path, manifest: dict[str, Any], shell: str | None,
                          installers: dict[str, str], wheels: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """Rejudge the E04 packet capture and raw installer and desktop transcripts on the final files."""
    from f01_guests import check_install

    sys.path.insert(0, str(REPO / "scripts/phase-e"))
    try:
        from e04_install_lifecycle import verify_guest
    finally:
        sys.path.pop(0)
    problems = []
    scenario = None
    raw = {}
    try:
        record = load(path)
        scenario = record["scenario"]
        if shell is None or not any(scenario in names for names in FINAL_INSTALL_LANES.values()):
            raise ValueError("No matching final installation scenario or shell")
        source = manifest["candidate"]["sourceFingerprint"]
        provenance = dict(sourceFingerprint=source, shellSha256=shell,
                          installers=[dict(variant=k, sha256=v) for k, v in installers.items()])
        tested = verify_guest(path, provenance)
        if not tested["passed"]:
            raise ValueError("The clean Windows install, desktop or physical network trace failed verification")
        candidate = dict(sourceFingerprint=source, shellSha256=shell, installers=installers)
        native = version = None
        if scenario == "isolated-offline":
            wheel, = wheels.values()
            archive = Path(wheel["path"])
            if sha256_file(archive) != wheel["sha256"]:
                raise ValueError("Changed final wheel")
            candidate["engineWheelSha256"] = wheel["sha256"]
            native = wheel_natives(archive)["forge3d/_forge3d.pyd"]
            version = wheel_check(archive)["version"]
        check_install(path.parent, record, candidate, native, version)
        raw = {name: sha256_file(path.parent / name) for name in
               (f"{scenario}-install.json", f"{scenario}/desktop-receipt.json", record["network"]["trace"])}
    except (OSError, KeyError, TypeError, AttributeError, IndexError, ValueError, zipfile.BadZipFile) as exc:
        problems.append(str(exc))
    return dict(kind="install", receipt=str(path), sha256=sha256_file(path), scenario=scenario, raw=raw,
                problems=problems, passed=not problems)


def check_render_pixels(target: Path, item: dict[str, Any]) -> None:
    """A hash alone cannot distinguish a valid still from a corrupt or blank render."""
    from PIL import Image

    with Image.open(target, formats=["PNG"]) as image:
        if image.size != (item.get("width"), item.get("height")):
            raise ValueError("Rendered dimensions differ from the receipt")
        image.verify()
    with Image.open(target, formats=["PNG"]) as image:
        if not any(low != high for low, high in image.convert("RGB").getextrema()):
            raise ValueError("No image content in rendered still")
        if "A" in image.getbands() and not image.getchannel("A").getbbox():
            raise ValueError("Fully transparent rendered still")


def check_render_probe(probe: dict[str, Any], receipt: dict[str, Any]) -> None:
    identity = probe["identity"]
    install = receipt["engineInstall"]
    if not (probe["available"] is True and probe["readiness"] == "verified" and probe["software"] is False
            and identity["wheelSha256"] == install["wheelSha256"]
            and identity["nativeExtensionSha256"] == install["nativeFiles"]["forge3d/_forge3d.pyd"]
            and identity["packageVersion"] == install["version"]
            and identity["adapter"] and identity["adapter"] == receipt["adapter"]):
        raise ValueError("The desktop probe did not verify hardware rendering with the final native extension")


def render_receipt_check(path: Path, shell: str | None, wheels: dict[str, dict[str, Any]]) -> dict[str, Any]:
    """A render on the final shell, with the final wheel installed, whose outputs are on disk with these hashes.

    ``engineInstall`` records the installed wheel digest, its version and the SHA-256 of each native binary as
    installed, keyed by wheel member path. They must equal the native binaries inside the final wheel. Each
    output names a file relative to the receipt with its ``bytes`` and ``sha256``; the file is rehashed.
    """
    receipt = load(path)
    problems: list[str] = []
    if receipt.get("passed") is not True:
        problems.append("The render did not pass")
    if shell is None or receipt.get("shellSha256") != shell:
        problems.append("Not rendered by the final shell")
    install = receipt.get("engineInstall") or {}
    wheel = next((entry for entry in wheels.values() if entry["sha256"] == install.get("wheelSha256")), None)
    if wheel is None or receipt.get("engineWheelSha256") != install.get("wheelSha256"):
        problems.append("No record that the final wheel was installed")
    else:
        expected = wheel_natives(Path(wheel["path"]))
        if not expected or install.get("nativeFiles") != expected:
            problems.append("The installed native binaries are not the final wheel's")
        if install.get("version") != wheel_check(Path(wheel["path"])).get("version"):
            problems.append("The installed engine version is not the final wheel's")
    probe_hash = None
    try:
        probe_path = path.parent / "probe.json"
        check_render_probe(load(probe_path), receipt)
        probe_hash = sha256_file(probe_path)
    except (OSError, KeyError, TypeError, ValueError) as exc:
        problems.append(f"Invalid render probe: {exc}")
    outputs = receipt.get("outputs") or []
    if not outputs:
        problems.append("The render recorded no outputs")
    for item in outputs:
        relative = str(item.get("path", ""))
        target = (path.parent / relative).resolve()
        if (not relative or Path(relative).is_absolute() or path.parent.resolve() not in target.parents
                or not target.is_file()):
            problems.append(f"Output {relative or '?'} is not a file beside the receipt")
        elif target.stat().st_size == 0 or target.stat().st_size != item.get("bytes") or sha256_file(
                target) != item.get("sha256"):
            problems.append(f"Output {relative} does not match its recorded size and hash")
        else:
            try:
                check_render_pixels(target, item)
            except (OSError, TypeError, ValueError, SyntaxError) as exc:
                problems.append(f"Invalid render output {relative}: {exc}")
    return {"kind": "render", "receipt": str(path), "sha256": sha256_file(path), "probeSha256": probe_hash,
            "problems": problems,
            "passed": not problems}


def final_deliverable_checks(manifest: dict[str, Any], install: list[Path], render: list[Path]) -> dict[str, Any]:
    """Bind rerun installation and render receipts to the exact deliverable bytes in the manifest.

    An install receipt is a clean-guest ``vm-receipt.json`` from the E04 harness run against the final installers.
    A render receipt must show the final wheel installed and its outputs on disk (see ``render_receipt_check``).
    """
    installers = {edition_of(name): entry["sha256"] for name, entry in files_of(manifest, "studio").items()
                  if edition_of(name)}
    wheels = files_of(manifest, "engine")
    shell = final_shell(manifest)
    problems: list[str] = []
    if shell is None:
        problems.append("The manifest has no single re-extracted shell to bind the reruns to")
    lanes: dict[str, list[str]] = {edition: [] for edition in FINAL_INSTALL_LANES}
    rows = []
    for path in install:
        row = install_receipt_check(path, manifest, shell, installers, wheels)
        rows.append(row)
        for edition, scenarios in FINAL_INSTALL_LANES.items():
            if row["passed"] and row["scenario"] in scenarios:
                lanes[edition].append(str(path))
    renders = [render_receipt_check(path, shell, wheels) for path in render]
    rows.extend(renders)
    rendered = [row["receipt"] for row in renders if row["passed"]]
    missing = [edition for edition, paths in lanes.items() if not paths]
    if missing:
        problems.append(f"No passing install rerun on the final {', '.join(missing)} installer")
    if not rendered:
        problems.append("No passing render rerun with the final wheel installed under the final shell")
    studio_ok = not problems
    engine_ok = bool(rendered)
    return {"receipts": rows, "installLanes": lanes, "renders": rendered, "shellSha256": shell, "problems": problems,
            "products": {"studio": gate(studio_ok), "engine": gate(engine_ok)}}


def cmd_final_checks(args: argparse.Namespace) -> int:
    out = prepare(args.out)
    manifest = load(args.manifest)
    report = {"generatedUtc": now(), "manifestSha256": sha256_file(args.manifest),
              **final_deliverable_checks(manifest, args.install_receipt or [], args.render_receipt or [])}
    report["passed"] = all(item["passed"] for item in report["products"].values())
    write(out / "final-deliverable-checks.json", report)
    print(f"[F02 final-checks] studio={report['products']['studio']['passed']} "
          f"engine={report['products']['engine']['passed']} · {out / 'final-deliverable-checks.json'}")
    return 0 if report["passed"] else 1


# ---------------------------------------------------------------------------
# decide
# ---------------------------------------------------------------------------

def unchanged_bytes(manifest: dict[str, Any], product: str) -> dict[str, Any]:
    changed = []
    for name, entry in manifest["files"].items():
        if entry["product"] != product:
            continue
        path = Path(entry["path"])
        if not path.is_file() or sha256_file(path) != entry["sha256"]:
            changed.append(name)
    return gate(not changed, changed=changed)


def evaluate_gates(product: str, handoff: dict[str, Any], manifest: dict[str, Any], signatures: dict[str, Any] | None,
                   rollback: dict[str, Any] | None, owner: str | None,
                   final: dict[str, Any] | None = None,
                   hosting: dict[str, Any] | None = None) -> dict[str, dict[str, Any]]:
    unchanged = unchanged_bytes(manifest, product)
    return gate_results(product, handoff, manifest, signatures, rollback, owner, final, hosting, unchanged)


def gate_results(product: str, handoff: dict[str, Any], manifest: dict[str, Any], signatures: dict[str, Any] | None,
                 rollback: dict[str, Any] | None, owner: str | None, final: dict[str, Any] | None,
                 hosting: dict[str, Any] | None, unchanged: dict[str, Any]) -> dict[str, dict[str, Any]]:
    """Derive product gates from observations. Only evaluate_gates reads the release files for a decision."""
    checks = manifest["checks"]
    studio = product == "studio"
    gates = {
        "f01-handoff": gate(handoff.get("candidateVerified") is True and (
            handoff.get("studioRelease", {}).get("promotableToF02") is True if studio
            else handoff.get("engineConvergence", {}).get("passed") is True),
            detail="Studio needs the full F01 handoff; the engine needs engine convergence"),
        "manifest-matches-f01": gate(manifest["candidate"] == handoff.get("candidate")),
        "artifact-identity": gate(checks[("installersTested" if studio else "wheelTested")]["passed"]
                                  and unchanged["passed"]
                                  and (checks["reextracted"]["passed"] if studio else True),
                                  unchanged=unchanged),
        "checksum-regeneration": gate(checks["checksumsRegenerated"]["passed"]),
        "redistribution-rights": gate((checks.get("redistributionRights") or {}).get("products", {})
                                      .get(product, {}).get("passed") is True),
        "final-signatures": gate(bool(signatures) and signatures["manifestSha256"] == manifest["_sha256"]
                                 and signatures["products"][product]["passed"]),
        "final-deliverable-checks": gate(bool(final) and final["manifestSha256"] == manifest["_sha256"]
                                         and final["products"][product]["passed"],
                                         detail="Critical installation and render checks rerun on these bytes"),
        "rollback-rehearsal": gate(bool(rollback) and rollback["manifestSha256"] == manifest["_sha256"]
                                   and rollback["passed"]),
        "release-authority": gate(bool(owner and owner.strip()), owner=owner),
    }
    if studio:
        if manifest.get("studioDistribution") == "github":
            policy = (signatures or {}).get("products", {}).get("studio", {})
            gates["final-signatures"]["passed"] &= policy.get("policy") == "github"
            gates["final-signatures"]["policy"] = "github"
            gates["final-signatures"]["unsigned"] = policy.get("unsigned", [])
        # The Standard edition downloads its starter data; the engine wheel is not hosted by Studio.
        gates["hosting-availability"] = gate(bool(hosting) and hosting["manifestSha256"] == manifest["_sha256"]
                                             and hosting["passed"])
    return gates


def cmd_decide(args: argparse.Namespace) -> int:
    out = prepare(args.out, allow_existing=True)
    target = out / f"decision-{args.product}.json"
    if target.exists():
        print(f"[F02 decide] {target} exists. A decision is recorded once; use a new directory.", file=sys.stderr)
        return 2
    handoff = load(args.f01_handoff)
    manifest = load(args.manifest)
    manifest["_sha256"] = sha256_file(args.manifest)
    signatures = load(args.signatures) if args.signatures else None
    rollback = load(args.rollback) if args.rollback else None
    final = load(args.final_checks) if args.final_checks else None
    hosting = load(args.hosting) if args.hosting else None
    gates = evaluate_gates(args.product, handoff, manifest, signatures, rollback, args.owner, final, hosting)
    gates["manifest-matches-f01"]["passed"] &= manifest.get("f01HandoffSha256") == sha256_file(args.f01_handoff)
    unmet = sorted(name for name, item in gates.items() if not item["passed"])
    closure = {row: {check: gates[check]["passed"] for check in checks if check in gates}
               for row, checks in CLOSURE.items()}
    if not args.owner.strip():
        print("[F02 decide] a named owner is required", file=sys.stderr)
        return 1
    if args.decision == "go" and unmet:
        print(f"[F02 decide] refused: {args.product} go needs every gate. Unmet: {', '.join(unmet)}", file=sys.stderr)
        return 1
    if not (args.rollback_trigger and args.rollback_trigger.strip() and args.limitations
            and all(item.strip() for item in args.limitations)):
        print("[F02 decide] refused: every decision records its limitations and rollback trigger", file=sys.stderr)
        return 1
    files = {name: entry["sha256"] for name, entry in manifest["files"].items() if entry["product"] == args.product}
    decision = {
        "product": args.product, "decision": args.decision, "owner": args.owner, "recordedUtc": now(),
        "version": (manifest.get("versions") or {}).get(args.product),
        "distribution": manifest.get("studioDistribution", "signed") if args.product == "studio" else "signed",
        "unsignedFiles": (signatures or {}).get("products", {}).get(args.product, {}).get("unsigned", []),
        "signer": (signatures or {}).get("products", {}).get(args.product, {}).get("signers"),
        "testedHashes": files, "candidate": manifest["candidate"], "limitations": args.limitations or [],
        "withheldClaims": [claim for claim in load(args.exceptions).get("withheldClaims", [])] if args.exceptions else [],
        "rollbackTrigger": args.rollback_trigger, "gates": gates, "unmetGates": unmet,
        "closure": {row: {"checks": state, "closed": args.decision == "go" and not unmet and all(state.values())}
                    for row, state in closure.items()},
        "inputs": {"f01Handoff": sha256_file(args.f01_handoff), "manifest": manifest["_sha256"],
                   "signatures": sha256_file(args.signatures) if args.signatures else None,
                   "rollback": sha256_file(args.rollback) if args.rollback else None,
                   "finalChecks": sha256_file(args.final_checks) if args.final_checks else None,
                   "hosting": sha256_file(args.hosting) if args.hosting else None},
        "publication": "No upload, publication or automatic engine change follows from this record.",
    }
    decision["decisionSha256"] = sha256_json({k: v for k, v in decision.items() if k != "decisionSha256"})
    write(target, decision)
    print(f"[F02 decide] {args.product}: {args.decision} by {args.owner}; unmet gates: {', '.join(unmet) or 'none'}")
    return 0


# ---------------------------------------------------------------------------

def prepare(path: Path, allow_existing: bool = False) -> Path:
    path = path.resolve()
    path.mkdir(parents=True, exist_ok=True)
    if not allow_existing and any(path.iterdir()):
        raise SystemExit(f"Choose an empty output directory: {path}")
    return path


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = parser.add_subparsers(dest="command", required=True)
    m = sub.add_parser("manifest", help="Identify, re-extract and rehash the exact deliverables")
    m.add_argument("--f01-handoff", type=Path, required=True)
    m.add_argument("--studio-distribution", choices=("github", "signed"), default="signed",
                   help="Allow unsigned Studio binaries for GitHub only. Always verify WebView2.")
    m.add_argument("--licenses", type=Path, default=Path(__file__).with_name("f02_licenses.json"),
                   help="Source and license of each shipped file (default: f02_licenses.json)")
    m.add_argument("--previous-release", type=Path,
                   help="JSON with the previous qualified studioInstallerSha256, engineWheelSha256 and source")
    m.add_argument("--package-dir", type=Path, required=True)
    m.add_argument("--payload-report", type=Path, required=True, help="Qualified E02 payload-verification.json")
    m.add_argument("--wheel", type=Path, required=True)
    m.add_argument("--seven-zip", type=Path)
    m.add_argument("--tested-extract", type=Path,
                   help="Tested extracted Standard/ and Offline/ (default: the payload report's extractDir)")
    m.add_argument("--tested-packages", type=Path,
                   help="Original qualified setups for NSIS plug-in comparison (default: packages next to the payload report)")
    m.add_argument("--tested-wheel", type=Path, help="The qualified wheel, to compare a signed rebuild")
    m.add_argument("--out", type=Path, required=True)
    m.set_defaults(run=cmd_manifest)
    s = sub.add_parser("signatures", help="Verify signatures, chains and timestamps")
    s.add_argument("--manifest", type=Path, required=True)
    s.add_argument("--out", type=Path, required=True)
    s.set_defaults(run=cmd_signatures)
    r = sub.add_parser("rollback", help="Verify the guest rollback rehearsal and schema compatibility")
    r.add_argument("--manifest", type=Path, required=True)
    r.add_argument("--receipt-dir", type=Path)
    r.add_argument("--previous-source", help="Git revision of the previous qualified Studio")
    r.add_argument("--out", type=Path, required=True)
    r.set_defaults(run=cmd_rollback)
    h = sub.add_parser("hosting", help="Download the pinned starter files and compare their hashes")
    h.add_argument("--manifest", type=Path, required=True)
    h.add_argument("--out", type=Path, required=True)
    h.set_defaults(run=cmd_hosting)
    f = sub.add_parser("final-checks", help="Bind rerun installation and render receipts to the final bytes")
    f.add_argument("--manifest", type=Path, required=True)
    f.add_argument("--install-receipt", type=Path, action="append", help="E04 vm-receipt.json on the final installers")
    f.add_argument("--render-receipt", type=Path, action="append", help="Render receipt on the final shell and wheel")
    f.add_argument("--out", type=Path, required=True)
    f.set_defaults(run=cmd_final_checks)
    d = sub.add_parser("decide", help="Record a named go or hold decision for one product")
    d.add_argument("--product", choices=PRODUCTS, required=True)
    d.add_argument("--decision", choices=("go", "hold"), required=True)
    d.add_argument("--owner", required=True, help="The named decision owner")
    d.add_argument("--limitations", action="append", required=True, help="Repeat for each known limitation")
    d.add_argument("--rollback-trigger", required=True)
    d.add_argument("--f01-handoff", type=Path, required=True)
    d.add_argument("--exceptions", type=Path, help="F01 exception register, for withheld claims")
    d.add_argument("--manifest", type=Path, required=True)
    d.add_argument("--signatures", type=Path)
    d.add_argument("--rollback", type=Path)
    d.add_argument("--hosting", type=Path, help="hosting-verification.json from the hosting command")
    d.add_argument("--final-checks", type=Path, help="final-deliverable-checks.json from the final-checks command")
    d.add_argument("--out", type=Path, required=True)
    d.set_defaults(run=cmd_decide)
    return parser


def main(argv: list[str] | None = None) -> int:
    args = build_parser().parse_args(argv)
    return args.run(args)


if __name__ == "__main__":
    raise SystemExit(main())
