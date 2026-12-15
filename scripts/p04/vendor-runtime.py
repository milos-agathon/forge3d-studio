"""Package the vendored runtime with its vector vertices in one buffer.

usage: python scripts/p04/vendor-runtime.py

Applies vendor/forge3d-web/p04-vector-rows.patch to the compiled JavaScript of
the VP-26 archive. Every other file, the WASM included, keeps its exact bytes.
The TypeScript source in forge3d-web still needs the same change.
"""

import base64
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile

STUDIO = Path(__file__).resolve().parents[2]
VENDOR = STUDIO / "vendor/forge3d-web"
PARENT = "forge3d-web-d0569a15-vp26-studio.tgz"
PARENT_SHA256 = "e1bde691b9f91befbb9076af57e7f8b9c5ae8ae70bedb6803ecfbdb90a6c9f96"
ARCHIVE = "forge3d-web-d0569a15-p04-studio.tgz"
PATCH = "p04-vector-rows.patch"
CHANGED = {"dist/index.js", "dist/vector-geometry.js", "dist/vector-geometry.d.ts"}


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def save(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")


parent = (VENDOR / PARENT).read_bytes()
assert sha256(parent) == PARENT_SHA256
with tarfile.open(fileobj=io.BytesIO(parent), mode="r:gz") as tar:
    members = {item.name.removeprefix("package/"): tar.extractfile(item).read() for item in tar if item.isfile()}
before = dict(members)
with tempfile.TemporaryDirectory() as folder:
    root = Path(folder)
    for name in CHANGED:
        (root / name).parent.mkdir(exist_ok=True)
        (root / name).write_bytes(members[name])
    # Inside another checkout, git apply would silently skip these files.
    subprocess.run(["git", "apply", "--whitespace=nowarn", str(VENDOR / PATCH)], cwd=root, check=True,
                   env={**os.environ, "GIT_CEILING_DIRECTORIES": str(root.parent)})
    for name in CHANGED:
        members[name] = (root / name).read_bytes()
assert {name for name in members if members[name] != before[name]} == CHANGED

# Gzip and tar metadata are independent of the build machine and build date.
with (VENDOR / ARCHIVE).open("wb") as file, gzip.GzipFile(filename="", fileobj=file, mode="wb", mtime=0) as zipped:
    with tarfile.open(fileobj=zipped, mode="w", format=tarfile.GNU_FORMAT) as tar:
        for name, data in sorted(members.items()):
            info = tarfile.TarInfo("package/" + name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
archive = (VENDOR / ARCHIVE).read_bytes()
integrity = "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode()

provenance = json.loads((VENDOR / "provenance.json").read_text(encoding="utf-8"))
provenance.update(package=ARCHIVE, sha256=sha256(archive), integrity=integrity)
provenance["artifacts"] = {name: sha256(members[name]) for name in provenance["artifacts"]}
provenance["javascriptPatch"] = {
    "patch": PATCH, "patchSha256": sha256((VENDOR / PATCH).read_bytes()),
    "parent": PARENT, "parentSha256": PARENT_SHA256, "files": sorted(CHANGED),
}
save(VENDOR / "provenance.json", provenance)

specifier = "file:vendor/forge3d-web/" + ARCHIVE
manifest = json.loads((STUDIO / "package.json").read_text(encoding="utf-8"))
manifest["dependencies"]["@forge3d/web"] = specifier
save(STUDIO / "package.json", manifest)
lock = json.loads((STUDIO / "package-lock.json").read_text(encoding="utf-8"))
lock["packages"][""]["dependencies"]["@forge3d/web"] = specifier
lock["packages"]["node_modules/@forge3d/web"].update(resolved=specifier, integrity=integrity)
save(STUDIO / "package-lock.json", lock)

# The shaders are unchanged, so the recorded pipelines stay valid.
record = STUDIO / "src/viewport/webgpuPipelines.json"
text = record.read_text(encoding="utf-8")
runtime = json.loads(text)["runtime"]
record.write_text(text.replace(runtime, sha256(archive), 1), encoding="utf-8", newline="\n")
print(ARCHIVE, sha256(archive))
