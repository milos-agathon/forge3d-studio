"""Prepare a fresh F01 register from an independent E02 extraction. Never relabel old receipts."""
from __future__ import annotations

import argparse
import subprocess
from pathlib import Path

from f01_ledger import REGISTER
from phase_f_common import git_head, load, sha256_file, source_fingerprint, write


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--register", type=Path, default=REGISTER)
    parser.add_argument("--payload-report", type=Path, required=True)
    parser.add_argument("--python", type=Path, required=True)
    parser.add_argument("--wheel", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    args = parser.parse_args()
    reg = load(args.register)
    report = load(args.payload_report)
    current = reg["candidate"]
    variants = report["variants"]
    shell = "forge3d-studio-shell.exe"
    if not (report["head"] == git_head() and report["sourceFingerprint"] == source_fingerprint()
            and report["shellsMatchByteForByte"] and report["nsisMarkerVerified"]
            and report["matchingTestedFrontendFiles"] > 0
            and sorted(v["variant"] for v in variants) == ["Offline", "Standard"]
            and all(v["files"][shell]["sha256"] == report["shellSha256"]
                    and v["starterCount"] == (8 if v["variant"] == "Offline" else 0)
                    and v["mechanism"] == ("offlineInstaller" if v["variant"] == "Offline"
                                           else "downloadBootstrapper") for v in variants)):
        parser.error("E02 did not verify both editions on this checkout")
    runtime = sha256_file(args.python)
    wheel = sha256_file(args.wheel)
    adapters = subprocess.check_output(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"],
                                       text=True).splitlines()
    if runtime != current["runtime"] or wheel != current["engineWheelSha256"] or current["host"] not in adapters:
        parser.error("The qualification runtime, engine or GPU changed. Requalify before using this register.")
    current.update(sourceFingerprint=report["sourceFingerprint"], shellSha256=report["shellSha256"],
                   installers={v["variant"]: v["setupSha256"] for v in variants})
    key = "extraction-" + sha256_file(args.payload_report)[:16]
    reference = dict(root="candidate", path=args.payload_report.name, sha256=sha256_file(args.payload_report))
    out = args.out.resolve()
    if out.exists() or out.parent != args.payload_report.resolve().parent:
        parser.error("Choose a new register beside the payload report")
    identity = out.with_suffix(".identity.json")
    if identity.exists():
        parser.error("Candidate identity file already exists")
    write(identity, dict(host=current["host"], adapters=adapters, runtime=runtime, engineWheelSha256=wheel,
                         python=str(args.python.resolve()), wheel=str(args.wheel.resolve())))
    reg["evidenceCandidates"][key] = {
        **current, "attestedBy": [
            {**reference, "fields": {"sourceFingerprint": "/sourceFingerprint", "shellSha256": "/shellSha256"}},
            dict(root="candidate", path=identity.name, sha256=sha256_file(identity),
                 fields={name: "/" + name for name in ("runtime", "engineWheelSha256", "host")})]}
    reg["rows"]["W.1"]["evidence"].append(dict(**reference, candidate=key,
        claim="E02 independently compared source, marked shell, embedded assets, NSIS modes, starters and sidecars"))
    write(out, reg)


if __name__ == "__main__":
    main()
