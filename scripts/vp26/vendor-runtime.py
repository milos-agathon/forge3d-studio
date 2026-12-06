"""Vendor the paired JS, WASM and declarations built from the VP-26 runtime port."""

import base64
import gzip
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile


STUDIO = Path(__file__).resolve().parents[2]
VENDOR = STUDIO / "vendor/forge3d-web"
SOURCE = "d0569a1559b804ae1775ae27a44487d61f7d7b30"
ARCHIVE = "forge3d-web-d0569a15-vp26-studio.tgz"
PATCH = "vp26-runtime.patch"
FILES = ["package.json", "README.md", "LICENSE", "LICENSE-APACHE", "dist/**/*", "types/**/*",
         "assets/**/*LICENSE*", "assets/**/*COPYING*", "assets/**/OFL.txt"]
ARTIFACTS = ["dist/index.js", "dist/forge3d_web.js", "dist/forge3d_web_bg.wasm",
             "types/index.d.ts", "types/scatter-types.d.ts", "types/vector-types.d.ts"]


def sha256(data):
    return hashlib.sha256(data).hexdigest()


def output(*args, cwd=None):
    return subprocess.check_output(args, cwd=cwd).decode().strip()


def write_json(path, value):
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8", newline="\n")


def source_patch(repo):
    git = ["git", "-c", "core.autocrlf=false", "-C", str(repo)]
    # prepare-dist publishes the generated declaration graph. Rebuild that graph
    # from the TypeScript sources when applying the port to a fresh checkout.
    patch = subprocess.check_output([*git, "diff", "--binary", "HEAD", "--", ".",
                                     ":(exclude)crates/forge3d-web/types"])
    patch += subprocess.check_output([*git, "diff", "--binary", "HEAD", "--",
                                     "crates/forge3d-web/types/index.d.ts",
                                     "crates/forge3d-web/types/postfx-types.d.ts"])
    untracked = subprocess.check_output([*git, "ls-files", "--others", "--exclude-standard", "-z"])
    for path in filter(None, untracked.decode().split("\0")):
        if path.startswith("crates/forge3d-web/types/"):
            continue
        created = subprocess.run([*git, "diff", "--no-index", "--binary", "--", "/dev/null", path],
                                 capture_output=True, check=False)
        if created.returncode != 1:
            raise RuntimeError(created.stderr.decode())
        patch += created.stdout
    return patch


def vendor(repo, wasm_pack, wasm_bindgen, wasm_opt):
    assert output("git", "rev-parse", "HEAD", cwd=repo) == SOURCE
    tree = output("git", "rev-parse", "HEAD^{tree}", cwd=repo)
    crate = repo / "crates/forge3d-web"
    package = json.loads((crate / "package.json").read_text(encoding="utf-8"))
    package["files"] = FILES[1:]
    members = {"package.json": (json.dumps(package, indent=2) + "\n").encode()}
    files = sorted({path for pattern in FILES[1:] for path in crate.glob(pattern)
                    if path.is_file()})
    for path in files:
        members[path.relative_to(crate).as_posix()] = path.read_bytes()
    for name in ("dist/forge3d_web.js", "dist/forge3d_web_bg.wasm"):
        assert members[name] == (crate / "pkg" / Path(name).name).read_bytes()
    assert b"sunVisibilityDirectOnly" in members["types/index.d.ts"]
    assert b"castsShadow" in members["types/scatter-types.d.ts"]
    assert b"shadedVertices" in members["types/vector-types.d.ts"]
    # Gzip and tar metadata are independent of the build machine and build date.
    archive_path = VENDOR / ARCHIVE
    with archive_path.open("wb") as file, gzip.GzipFile(filename="", fileobj=file, mode="wb", mtime=0) as zipped:
        with tarfile.open(fileobj=zipped, mode="w", format=tarfile.GNU_FORMAT) as tar:
            for name, data in sorted(members.items()):
                info = tarfile.TarInfo("package/" + name)
                info.size = len(data)
                tar.addfile(info, io.BytesIO(data))
    archive = archive_path.read_bytes()
    integrity = "sha512-" + base64.b64encode(hashlib.sha512(archive).digest()).decode()
    patch = source_patch(repo)
    (VENDOR / PATCH).write_bytes(patch)
    provenance = {
        "source": "https://github.com/milos-agathon/forge3d-web",
        "pullRequest": 81,
        "commit": SOURCE,
        "tree": tree,
        "package": ARCHIVE,
        "patch": PATCH,
        "patchSha256": sha256(patch),
        "portedPatches": {name: sha256((VENDOR / name).read_bytes()) for name in
                          ("vp13-materials.patch", "vp15-polygon-opacity.patch")},
        "sha256": sha256(archive),
        "integrity": integrity,
        "artifacts": {name: sha256(members[name]) for name in ARTIFACTS},
        "archiveIncludes": FILES,
        "toolchain": {
            "rustc": output("rustc", "--version"),
            "cargo": output("cargo", "--version"),
            "rustTarget": "wasm32-unknown-unknown",
            "node": output("node", "--version"),
            "npm": output("npm.cmd" if sys.platform == "win32" else "npm", "--version"),
            "typescript": output("node", str(crate / "node_modules/typescript/bin/tsc"), "--version"),
            "wasmPack": output(wasm_pack, "--version"),
            "wasmBindgen": output(wasm_bindgen, "--version"),
            "wasmOpt": output(wasm_opt, "--version"),
            "wasmOptFlags": ["-O"],
            "cargoLockSha256": sha256((repo / "Cargo.lock").read_bytes()),
            "npmLockSha256": sha256((crate / "package-lock.json").read_bytes()),
        },
    }
    write_json(VENDOR / "provenance.json", provenance)
    dependency = "@forge3d/web"
    file_spec = "file:vendor/forge3d-web/" + ARCHIVE
    manifest_path = STUDIO / "package.json"
    lock_path = STUDIO / "package-lock.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    lock = json.loads(lock_path.read_text(encoding="utf-8"))
    manifest["dependencies"][dependency] = file_spec
    lock["packages"][""]["dependencies"][dependency] = file_spec
    lock["packages"]["node_modules/" + dependency].update(
        version=package["version"], resolved=file_spec, integrity=integrity)
    write_json(manifest_path, manifest)
    write_json(lock_path, lock)
    print(json.dumps(provenance, indent=2))


if __name__ == "__main__":
    _, checkout, wasm_pack, wasm_bindgen, wasm_opt = sys.argv
    vendor(Path(checkout).resolve(), wasm_pack, wasm_bindgen, wasm_opt)
