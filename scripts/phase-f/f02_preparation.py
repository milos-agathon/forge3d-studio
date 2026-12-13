"""Prepare Authenticode inputs and incorporate signed copies without ever using a private key.

Keep the qualified package folder, its .nsi files, generated headers and cached NSIS toolchain
on the packaging machine. All writes are made into a new output directory. Only the release
verifier can qualify the resulting installers and wheel. The signed engine requires new pins.
"""

from __future__ import annotations

import argparse
import base64
import csv
import hashlib
import io
import os
from pathlib import Path, PurePosixPath
import re
import shutil
import subprocess
import tempfile
import zipfile

from authenticode import equivalent, is_pe, is_signed
from f02_release import authenticode, judge_signature, wheel_check, wheel_identity, SIGNED_SUFFIXES
from phase_f_common import REPO, load, now, sha256_file, write

GATES = (
    "f01Handoff",
    "reextracted",
    "installersTested",
    "wheelTested",
    "checksumsRegenerated",
    "redistributionRights",
)
SHELL = "forge3d-studio-shell.exe"
EDITIONS = ("Standard", "Offline")
EMPTY = '!define UNINSTALLERSIGNCOMMAND ""'
HOOK = "!uninstfinalize '" + "$" + "{UNINSTALLERSIGNCOMMAND}'"
OUTPUT = '!define OUTFILE "nsis-output.exe"'


def require(ok, message):
    if not ok:
        raise ValueError(message)


def eligible(manifest, handoff, digest):
    require(
        manifest["candidate"] == handoff["candidate"] and manifest["f01HandoffSha256"] == digest,
        "The release manifest belongs to another F01 handoff",
    )
    release = handoff["studioRelease"]
    require(
        handoff["candidateVerified"] is True
        and handoff["engineConvergence"]["passed"] is True
        and release["promotableToF02"] is True
        and release["blockedRows"] == [],
        "Complete F01 before preparing signatures",
    )
    require(
        manifest["presigningPassed"] is True and all(manifest["checks"][k]["passed"] is True for k in GATES),
        "Incomplete pre-signing checks",
    )


def accept(original, signed, thumbprint):
    """Only signature additions, with online chain validation and a timestamp."""
    require(re.fullmatch(r"[a-fA-F0-9]{40}", thumbprint), "Specify a certificate thumbprint")
    content = signed.read_bytes()
    relation = equivalent(original, content)
    require(relation["passed"] and relation["relation"] == "signed", f"Not a signature-only change: {signed}")
    row = judge_signature(signed.name, authenticode(signed))
    require(
        row["passed"]
        and not row["thirdParty"]
        and (row.get("thumbprint") or "").upper() == thumbprint.upper()
        and signed.read_bytes() == content,
        f"Signature, timestamp, file or signer failed verification: {signed}",
    )
    return content


def natives(archive):
    names = archive.namelist()
    require(
        len(names) == len({n.casefold() for n in names})
        and all(
            n
            and not PurePosixPath(n).is_absolute()
            and ".." not in PurePosixPath(n).parts
            and not any(c in n for c in ("\\", ":", "\n", "\r"))
            for n in names
        ),
        "Ambiguous wheel inventory",
    )
    records = [name for name in names if name.endswith(".dist-info/RECORD")]
    require(
        len(records) == 1 and not any(n.endswith(("RECORD.jws", "RECORD.p7s")) for n in names),
        "Need one unsigned wheel RECORD",
    )
    members = {n for n in names if n.lower().endswith(SIGNED_SUFFIXES)}
    require(members, "No native members in wheel")
    return records[0], members


def repack(source, target, replacements):
    """Keep member paths, metadata and byte contents except the verified PEs and their RECORD rows."""
    require(wheel_check(source)["passed"], "Source wheel failed RECORD")
    with zipfile.ZipFile(source) as archive:
        record, members = natives(archive)
        require(set(replacements) == members, "Supply every native file and nothing else")
        rows = list(csv.reader(io.StringIO(archive.read(record).decode("utf-8"), newline="")))
        require(
            all(len(row) == 3 for row in rows)
            and len({r[0] for r in rows}) == len(rows)
            and {r[0] for r in rows} == {n for n in archive.namelist() if not n.endswith("/")},
            "Invalid RECORD inventory",
        )
        for row in rows:
            if row[0] in members:
                data = replacements[row[0]]
                digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).decode().rstrip("=")
                row[1:] = ["sha256=" + digest, str(len(data))]
            elif row[0] == record:
                require(row[1:] == ["", ""], "RECORD must have no self-hash")
        updated = io.StringIO(newline="")
        csv.writer(updated).writerows(rows)
        changed = {**replacements, record: updated.getvalue().encode("utf-8")}
        with zipfile.ZipFile(target, "x") as out:
            out.comment = archive.comment
            for info in archive.infolist():
                name = info.filename
                out.writestr(info, changed[name] if name in changed else archive.read(name))
    require(wheel_check(target)["passed"], "Regenerated RECORD failed")


def nsis_script(text, shell):
    """Use a fixed finalizer. It cannot replace a different or newly changed uninstaller."""
    marker = '!define MAINBINARYSRCPATH "' + shell.replace("$", "$$") + '"'
    require(
        all(text.count(item) == 1 for item in (EMPTY, HOOK, OUTPUT, marker))
        and not re.search(r"(?im)^\s*!(?:system|execute|finalize|packhdr)\b", text)
        and len(re.findall(r"(?im)^\s*!uninstfinalize\b", text)) == 1,
        "Unexpected NSIS template",
    )
    hook = """!uninstfinalize 'fc /b "%1" "tested.exe" >nul && copy /b /y "approved.exe" "%1" >nul' = 0"""
    return (
        text.replace(EMPTY, '!define UNINSTALLERSIGNCOMMAND "checked"')
        .replace(HOOK, hook)
        .replace(marker, f'!define MAINBINARYSRCPATH "{SHELL}"')
    )


def member_path(root, relative):
    file = root / relative
    require(
        file.is_file() and file.resolve() == file and file.is_relative_to(root) and ".." not in file.parts,
        f"Unsafe or missing input {relative}",
    )
    return file


def inputs(manifest, product):
    """Read only the exact unsigned members established in the pre-signing report."""
    candidate = manifest["candidate"]
    files = {k: Path(v["path"]).resolve() for k, v in manifest["files"].items() if v["product"] == product}
    for name, file in files.items():
        require(file.name == name and sha256_file(file) == manifest["files"][name]["sha256"], f"Changed {name}")
    if product == "engine":
        require(len(files) == 1, "Expected one tested engine wheel")
        wheel = next(iter(files.values()))
        require(
            sha256_file(wheel) == candidate["engineWheelSha256"] and wheel_check(wheel)["passed"],
            "Need the qualified wheel",
        )
        with zipfile.ZipFile(wheel) as archive:
            _, members = natives(archive)
            contents = {name: archive.read(name) for name in sorted(members)}
        return wheel, contents
    require(len(files) == 2 and len({p.parent for p in files.values()}) == 1, "Need both tested installers")
    packages = next(iter(files.values())).parent
    source = load(packages / "provenance.json")
    require(
        source["shellSha256"] == candidate["shellSha256"]
        and source["sourceFingerprint"] == candidate["sourceFingerprint"]
        and {x["variant"] for x in source["installers"]} == set(EDITIONS)
        and {x["filename"] for x in source["installers"]} == set(files)
        and all(
            sha256_file(files[x["filename"]]) == x["sha256"] == candidate["installers"][x["variant"]]
            for x in source["installers"]
        ),
        "Rebuilt or mixed installers",
    )
    extracted = Path(manifest["extractDir"]).resolve()
    binaries = {SHELL: member_path(packages, SHELL).read_bytes()}
    for edition in EDITIONS:
        checked = manifest["checks"]["reextracted"]["variants"][edition]["files"]
        for name in (SHELL, "uninstall.exe"):
            file = member_path(extracted, edition + "/" + name)
            require(
                sha256_file(file) == checked[name]["sha256"] and checked[name]["passed"] is True,
                f"Changed original {file}",
            )
            if name == SHELL:
                require(
                    binaries[SHELL] == file.read_bytes() and sha256_file(file) == candidate["shellSha256"],
                    "Both editions must use one qualified NSIS shell",
                )
            else:
                binaries[edition + "/" + name] = file.read_bytes()
    return packages, binaries


def compilation_inputs(packages, target):
    generated = target / "release/nsis/x64"
    compiler = target / ".tauri/NSIS/makensis.exe"
    required = [
        compiler,
        *(packages / (name + ".nsi") for name in EDITIONS),
        *(generated / name for name in ("English.nsh", "FileAssociation.nsh", "utils.nsh")),
    ]
    return {str(file): sha256_file(file) for file in required}


def prepare_studio(packages, target, originals, approved, out):
    """Build the two outer setups with the signed shell and independently signed uninstallers."""
    env = {k: v for k, v in os.environ.items() if k.upper() not in ("NSISDIR", "NSISCONFDIR")}
    compiler = target / ".tauri/NSIS/makensis.exe"
    generated = target / "release/nsis/x64"
    setup = out / "setup-to-sign"
    setup.mkdir()
    result = {}
    for entry in load(packages / "provenance.json")["installers"]:
        edition = entry["variant"]
        work = out / ("nsis-" + edition)
        work.mkdir()
        (work / "tested.exe").write_bytes(originals[edition + "/uninstall.exe"])
        (work / "approved.exe").write_bytes(approved[edition + "/uninstall.exe"])
        (work / SHELL).write_bytes(approved[SHELL])
        for item in ("English.nsh", "FileAssociation.nsh", "utils.nsh"):
            shutil.copyfile(generated / item, work / item)
        src = (packages / (edition + ".nsi")).read_text(encoding="utf-8-sig")
        script = work / "installer.nsi"
        script.write_text(nsis_script(src, str(packages / SHELL)), encoding="utf-8", newline="\n")
        with (work / "compile.log").open("xb") as log:
            subprocess.run(
                [str(compiler), "-INPUTCHARSET", "UTF8", "-OUTPUTCHARSET", "UTF8", "-V3", str(script)],
                check=True,
                cwd=work,
                env=env,
                stdout=log,
                stderr=subprocess.STDOUT,
                timeout=3600,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
        file = setup / entry["filename"]
        member_path(work, "nsis-output.exe").rename(file)
        result[file.name] = sha256_file(file)
    return result


def inspect_setup(seven, source, setup, edition, manifest, approved):
    """Match archive inventory and re-hash every payload and NSIS plugin before outer signing."""
    original = manifest["checks"]["reextracted"]["variants"][edition]["files"]
    require(sha256_file(source) == manifest["candidate"]["installers"][edition], "Original installer drift")

    def listing(path):
        result = subprocess.run(
            [str(seven), "l", "-tNsis", "-slt", "-sccUTF-8", str(path)],
            capture_output=True,
            check=True,
            encoding="utf-8",
            timeout=3600,
        )
        lines = result.stdout.splitlines()
        names = [s[7:].replace("\\", "/") for s in lines if s.startswith("Path = ")][1:]
        require(
            "Type = Nsis" in lines
            and len(set(n.casefold() for n in names)) == len(names)
            and sorted(n for n in names if not n.startswith("$PLUGINSDIR/")) == sorted(original),
            "Unexpected NSIS inventory",
        )
        return sorted(names)

    expected = listing(source)
    require(expected == listing(setup), "Different NSIS plug-in inventory")
    updated = {SHELL: approved[SHELL], "uninstall.exe": approved[edition + "/uninstall.exe"]}
    results = {}
    with tempfile.TemporaryDirectory(dir=setup.parent) as temp:
        for index, file in enumerate((source, setup)):
            folder = Path(temp) / str(index)
            subprocess.run(
                [str(seven), "x", "-tNsis", "-sccUTF-8", "-y", f"-o{folder}", str(file)],
                capture_output=True,
                check=True,
                timeout=3600,
            )
            require(
                sorted(f.relative_to(folder).as_posix() for f in folder.rglob("*") if f.is_file()) == expected,
                f"Missing extracted files for {edition}",
            )
            for name in expected:
                actual = sha256_file(member_path(folder, name))
                if not index:
                    require(name not in original or original[name]["sha256"] == actual, "Original member drift")
                    results[name] = hashlib.sha256(updated[name]).hexdigest() if name in updated else actual
                else:
                    require(results[name] == actual, f"{edition} unexpected change to {name}")
    return results


def signed_engine(wheel, approved, out):
    """The signed wheel is a new hash pin. Rebuild and requalify Studio before relying on it."""
    path = out / wheel.name
    repack(wheel, path, approved)
    identity = wheel_identity(wheel, path, sha256_file(wheel))
    require(identity["passed"] and identity["relation"] == "signed-rebuild", "Invalid final wheel identity")
    return dict(
        wheel=path.name,
        wheelSha256=sha256_file(path),
        identity=identity,
        native={n: hashlib.sha256(data).hexdigest() for n, data in approved.items()},
        requalificationRequired=True,
    )


def finish_studio(packages, assembled, signed, thumbprint, out):
    """Keep the original receipts and provide a new provenance file for final installation tests."""
    record = load(assembled / "assembly.json")
    provenance = load(packages / "provenance.json")
    for entry in provenance["installers"]:
        name = entry["filename"]
        previous = member_path(assembled, "setup-to-sign/" + name)
        require(sha256_file(previous) == record["setups"][name], "Unsigned setup changed")
        content = accept(previous, member_path(signed, name), thumbprint)
        final = out / name
        final.write_bytes(content)
        entry.update(sha256=sha256_file(final), bytes=len(content))
        (out / (name + ".sha256")).write_text(entry["sha256"] + "  " + name + "\n", encoding="ascii")
    provenance.update(
        shellSha256=record["signedMembers"][SHELL], preSigningShellSha256=provenance["shellSha256"]
    )
    shutil.copytree(packages / "frontend", out / "frontend")
    write(out / "provenance.json", provenance)
    return provenance["installers"]


def run(args):
    manifest = load(args.manifest)
    handoff = load(args.handoff)
    eligible(manifest, handoff, sha256_file(args.handoff))
    target = args.target.resolve()
    source, originals = inputs(manifest, args.product)
    require(all(is_pe(b) and not is_signed(b) for b in originals.values()), "Start from qualified unsigned PEs")
    request = dict(
        product=args.product,
        manifestSha256=sha256_file(args.manifest),
        files={k: hashlib.sha256(v).hexdigest() for k, v in originals.items()},
        buildInputs=compilation_inputs(source, target) if args.product == "studio" else {},
    )
    out = args.out.resolve()
    if args.step == "prepare":
        require(
            not any((args.signed, args.thumbprint, args.request, args.assembly)),
            "Prepare takes unsigned inputs only",
        )
        out.mkdir(parents=True)
        for key, content in originals.items():
            dest = out / "to-sign" / key
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_bytes(content)
        write(out / "request.json", request)
        return
    require(
        args.request and load(args.request) == request and args.thumbprint and args.signed,
        "Missing approval inputs or changed source files since preparation",
    )
    signed = args.signed.resolve()
    thumbprint = args.thumbprint.upper()
    record = dict(
        product=args.product,
        requestSha256=sha256_file(args.request),
        thumbprint=thumbprint,
        generatedUtc=now(),
        releaseAuthorized=False,
    )
    if args.step == "finish":
        require(args.product == "studio" and args.assembly, "Only Studio has outer setups")
        assembly = args.assembly.resolve()
        metadata = load(assembly / "assembly.json")
        require(
            metadata["requestSha256"] == record["requestSha256"]
            and metadata["thumbprint"] == thumbprint
            and metadata["product"] == "studio",
            "The assembled setups belong to another signing request",
        )
        out.mkdir(parents=True)
        record["installers"] = finish_studio(source, assembly, signed, thumbprint, out)
        write(out / "finished.json", record)
        return
    require(not args.assembly, "Use a fresh assembly")
    approved = {name: accept(data, member_path(signed, name), thumbprint) for name, data in originals.items()}
    record["signedMembers"] = {name: hashlib.sha256(data).hexdigest() for name, data in approved.items()}
    out.mkdir(parents=True)
    if args.product == "engine":
        record["engine"] = signed_engine(source, approved, out)
    else:
        require(args.seven_zip and args.seven_zip.is_file(), "Supply the qualified 7-Zip reader")
        record["setups"] = prepare_studio(source, target, originals, approved, out)
        record["payloads"] = {}
        for entry in load(source / "provenance.json")["installers"]:
            version, name = entry["variant"], entry["filename"]
            prepared = out / "setup-to-sign" / name
            record["payloads"][version] = inspect_setup(
                args.seven_zip.resolve(), source / name, prepared, version, manifest, approved
            )
            require(sha256_file(prepared) == record["setups"][name], "Modified outer setup")
        require(
            compilation_inputs(source, target) == request["buildInputs"], "NSIS inputs changed during assembly"
        )
    write(out / "assembly.json", record)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("step", choices=("prepare", "assemble", "finish"))
    parser.add_argument("--product", choices=("studio", "engine"), required=True)
    for option in ("manifest", "handoff", "request", "signed", "assembly", "out"):
        parser.add_argument("--" + option, type=Path, required=option in ("manifest", "handoff", "out"))
    parser.add_argument("--target", type=Path, default=REPO / "target")
    parser.add_argument("--seven-zip", type=Path, help="7-Zip with NSIS support for Studio assembly")
    parser.add_argument("--thumbprint", help="The explicitly approved certificate thumbprint")
    run(parser.parse_args())
    print("Staging complete. Verify final identities, receipts and both release decisions before distribution.")
