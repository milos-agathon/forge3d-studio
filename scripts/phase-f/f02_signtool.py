"""Review a Phase F signing batch, or sign only its explicitly approved copies with Windows SignTool."""

from __future__ import annotations

import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
from urllib.parse import urlsplit

from f02_preparation import EDITIONS, SHELL, accept, is_pe, is_signed, member_path, require
from f02_release import authenticode
from phase_f_common import now, sha256_file, write


def review(metadata, product):
    """Read the exact bytes being reviewed. No signing provider is contacted."""
    metadata = metadata.resolve()
    data = metadata.read_bytes()
    record = json.loads(data)
    require(product in ("studio", "engine") and record["product"] == product, "Wrong release product")
    outer = metadata.name == "assembly.json"
    if outer:
        require(
            product == "studio"
            and record["releaseAuthorized"] is False
            and re.fullmatch(r"[a-fA-F0-9]{40}", record["thumbprint"]),
            "Invalid Studio assembly",
        )
        files = record["setups"]
        names = {f"Forge3D-Studio-0.1.0-Windows-x64-{edition}.exe" for edition in EDITIONS}
        parent = record["requestSha256"]
        directory = "setup-to-sign"
    else:
        require(metadata.name == "request.json", "Use a signing request or Studio assembly")
        files = record["files"]
        names = (
            {SHELL, *(edition + "/uninstall.exe" for edition in EDITIONS)}
            if product == "studio"
            else {"forge3d/_forge3d.pyd"}
        )
        parent = record["manifestSha256"]
        directory = "to-sign"
    require(
        re.fullmatch(r"[a-f0-9]{64}", parent) and isinstance(files, dict) and set(files) == names,
        "Unexpected batch inventory or missing release reference",
    )
    for name, digest in files.items():
        source = member_path(metadata.parent / directory, name)
        content = source.read_bytes()
        require(
            hashlib.sha256(content).hexdigest() == digest and is_pe(content) and not is_signed(content),
            f"Expected the exact unsigned input for {name}",
        )
    return dict(
        product=product,
        files=files,
        directory=directory,
        sha256=hashlib.sha256(data).hexdigest(),
        parentSha256=parent,
        thumbprint=record["thumbprint"].upper() if outer else None,
    )


def trusted_sdk(identity):
    """Windows checks the SDK's signature at the trusted timestamp. A bare chain checks today."""
    chain = identity.get("chain") or {}
    timestamped = (
        identity.get("timestamped") is True
        and chain.get("built") is False
        and chain.get("status") == ["NotTimeValid"]
    )
    return bool(
        identity["status"] == "Valid"
        and re.search(r"(?:^|,\s*)O=Microsoft Corporation(?:,|$)", identity.get("subject") or "")
        and (chain.get("built") is True or timestamped)
    )


def authorize(metadata, product, *, thumbprint, timestamp, sdk, out, approval):
    batch = review(metadata, product)
    require(approval.lower() == batch["sha256"], "Approve the digest of the reviewed batch")
    require(re.fullmatch(r"[a-fA-F0-9]{40}", thumbprint), "Specify one current-user signing certificate")
    thumbprint = thumbprint.upper()
    require(batch["thumbprint"] in (None, thumbprint), "Use the same signer for the entire Studio assembly")
    uri = urlsplit(timestamp)
    # Certum documents this exact RFC 3161 endpoint for SignTool. No
    # credential is sent and the timestamp and signature must both verify.
    certum = timestamp in ("http://time.certum.pl", "http://time.certum.pl/")
    require(
        (uri.scheme == "https" or certum)
        and uri.hostname
        and uri.username is None
        and uri.password is None
        and not uri.query
        and not uri.fragment
        and not re.search(r"[\s\\]", timestamp),
        "Use a public HTTPS RFC 3161 endpoint or the documented Certum address without credentials or a query",
    )
    sdk = sdk.resolve()
    require(sdk.name.casefold() == "signtool.exe" and sdk.is_file(), "Specify Windows SDK SignTool")
    require(trusted_sdk(authenticode(sdk)), "Untrusted Windows SDK tool")
    out = out.resolve()
    out.mkdir(parents=True)
    originals = metadata.resolve().parent / batch["directory"]
    signed = {}
    for name, digest in batch["files"].items():
        original = member_path(originals, name).read_bytes()
        require(hashlib.sha256(original).hexdigest() == digest, f"Changed input {name}")
        target = out / name
        target.parent.mkdir(parents=True, exist_ok=True)
        require(target.resolve() == target, "Unsafe signing output")
        with target.open("xb") as file:
            file.write(original)
        require(sha256_file(target) == digest, "Changed signing copy")
        subprocess.run(
            [
                str(sdk),
                "sign",
                "/s",
                "My",
                "/sha1",
                thumbprint,
                "/fd",
                "SHA256",
                "/tr",
                timestamp,
                "/td",
                "SHA256",
                str(target),
            ],
            check=True,
        )
        subprocess.run([str(sdk), "verify", "/pa", "/all", "/tw", str(target)], check=True)
        signed[name] = hashlib.sha256(accept(original, target, thumbprint)).hexdigest()
    require(
        review(metadata, product) == batch
        and all(sha256_file(member_path(out, k)) == v for k, v in signed.items()),
        "Batch or signed copies changed during signing",
    )
    write(
        out / "signed-copies.json",
        dict(batch=batch, signed=signed, certificate=thumbprint, generatedUtc=now(), releaseAuthorized=False),
    )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("step", choices=("review", "sign"))
    parser.add_argument("--product", choices=("engine", "studio"), required=True)
    parser.add_argument("--batch", type=Path, required=True, help="Prepared request.json or assembly.json")
    parser.add_argument("--approve-sha256", dest="approval", help="SHA-256 of the manually reviewed batch")
    parser.add_argument("--thumbprint", help="Public certificate thumbprint, current user My store")
    parser.add_argument("--timestamp", help="Public HTTPS RFC 3161 URL or Certum's http://time.certum.pl")
    parser.add_argument("--sdk", type=Path, help="Microsoft Windows SDK signtool.exe")
    parser.add_argument("--out", type=Path, help="New folder for signed copies")
    args = vars(parser.parse_args())
    step, metadata, product = args.pop("step"), args.pop("batch"), args.pop("product")
    if step == "review":
        if any(args.values()):
            parser.error("Review takes only --product and --batch")
        print(json.dumps(review(metadata, product), indent=2))
    else:
        if not all(args.values()):
            parser.error("Signing requires --approve-sha256, --thumbprint, --timestamp, --sdk and --out")
        authorize(metadata, product, **args)
        print("Signed copies verified. Assembly and release verification are separate steps.")


if __name__ == "__main__":
    main()
