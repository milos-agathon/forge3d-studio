"""Build the Studio archive from an offline forge3d-web build.

python scripts/p02/vendor-runtime.py <runtime checkout> [--pick-patch]
Use --pick-patch to record uncommitted crate sources against the base commit.
"""
import sys
import difflib
import base64
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile

STUDIO = Path(__file__).resolve().parents[2]
VENDOR = STUDIO / "vendor/forge3d-web"
def sha256(data):
    return hashlib.sha256(data).hexdigest()


def save(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")


root = Path(sys.argv[1]).resolve()
package = root / "crates/forge3d-web"
def git(*args):
    return subprocess.check_output(["git", *args], cwd=root, text=True).strip()

with_patch = sys.argv[2:] == ["--pick-patch"]
if with_patch:
    assert not git("status", "--porcelain", "--", ".", ":(exclude)crates"), "Unexpected changes outside crates"
    patch_bytes = subprocess.check_output([
        "node", "--input-type=module", "-e",
        "import {runtimePatch} from './scripts/vp13/runtime-patch.mjs'; process.stdout.write(runtimePatch(process.argv[1]))",
        str(root)], cwd=STUDIO)
    assert patch_bytes
    (VENDOR / "p02-pick.patch").write_bytes(patch_bytes)
else:
    assert not git("status", "--porcelain"), "Build from a clean runtime checkout"
commit = git("rev-parse", "HEAD")
tree = git("rev-parse", "HEAD^{tree}")
suffix = "p2pick" if with_patch else "p2async"
ARCHIVE = f"forge3d-web-{commit[:8]}-{suffix}-studio.tgz"
provenance = json.loads((VENDOR / "provenance.json").read_text(encoding="utf-8"))
members = {p.relative_to(package).as_posix(): p.read_bytes()
           for pattern in provenance["archiveIncludes"] for p in package.glob(pattern) if p.is_file()}
source = Path(os.environ["CARGO_HOME"]) / "registry/src/index.crates.io-1949cf8c6b5b557f/wgpu-29.0.3"
patched = root / "vendor/wgpu"
diff = []
for path in sorted(source.rglob("*")):
    if path.is_file() and path.name != ".cargo-ok":
        name = path.relative_to(source).as_posix()
        before = path.read_text(encoding="utf-8").splitlines(True)
        after = (patched / name).read_text(encoding="utf-8").splitlines(True)
        diff.extend(difflib.unified_diff(before, after, "a/"+name, "b/"+name))
patch = "".join(diff).encode()
assert patch
(VENDOR / "wgpu-29.0.3-async.patch").write_bytes(patch)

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
provenance.update(commit=commit, tree=tree, package=ARCHIVE, sha256=sha256(archive), integrity=integrity)
provenance["artifacts"] = {name: sha256(members[name]) for name in provenance["artifacts"]}
for key in ["pullRequest", "patch", "patchSha256", "javascriptPatch"]:
    provenance.pop(key, None)
if with_patch:
    provenance.update(patch="p02-pick.patch", patchSha256=sha256(patch_bytes))
for name in ["vp26-runtime.patch", "p04-vector-rows.patch"]:
    provenance["portedPatches"][name] = sha256((VENDOR / name).read_bytes())
provenance["wgpu"] = dict(version="29.0.3", patch="wgpu-29.0.3-async.patch", patchSha256=sha256(patch))
def version(*args):
    return subprocess.check_output(list(args), cwd=package, text=True).strip()
tools = Path(os.environ["LOCALAPPDATA"]) / ".wasm-pack"
provenance["toolchain"].update(
    rustc=version("rustc","-V"), cargo=version("cargo","-V"), node=version("node","-v"),
    npm=version("npm.cmd","-v"), typescript=version("node","node_modules/typescript/bin/tsc","-v"),
    wasmPack="replaced by scripts/build-wasm-offline.ps1",
    wasmBindgen=version(tools/"wasm-bindgen-275711ccfa560915/wasm-bindgen.exe","--version"),
    wasmOpt=version(tools/"wasm-opt-cdcb9e877b68d02e/bin/wasm-opt.exe","--version"),
    cargoLockSha256=sha256((root/"Cargo.lock").read_bytes()),
    npmLockSha256=sha256((package/"package-lock.json").read_bytes()))
save(VENDOR / "provenance.json", provenance)

specifier = "file:vendor/forge3d-web/" + ARCHIVE
manifest = json.loads((STUDIO / "package.json").read_text(encoding="utf-8"))
manifest["dependencies"]["@forge3d/web"] = specifier
save(STUDIO / "package.json", manifest)
lock = json.loads((STUDIO / "package-lock.json").read_text(encoding="utf-8"))
lock["packages"][""]["dependencies"]["@forge3d/web"] = specifier
lock["packages"]["node_modules/@forge3d/web"].update(resolved=specifier, integrity=integrity)
save(STUDIO / "package-lock.json", lock)

# Only a validated capture may stamp the new archive digest in the record.
print(ARCHIVE, sha256(archive))
