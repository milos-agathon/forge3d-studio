"""Build the VP-15 polygon coverage patch from the VP-13 archive and pinned source.

Usage: python scripts/vp15/vendor_runtime.py <forge3d-web checkout> <output.tgz>
The original packet modules must match the VP-13 archive byte for byte.
"""
import base64
import gzip
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[2]
VENDOR = ROOT / "vendor/forge3d-web"
REVISION = "d6459a26f04c637909360a0351c7ed98d6e0b84a"
BASE = VENDOR / "forge3d-web-d6459a26-vp13-studio.tgz"
BASE_SHA = "dbd09a86356ee93b86542ba30ccf2bfbc37e15d2c1752f2ed97085b91ae2b4d2"
SHADER = Path("crates/forge3d-web/src/runtime/vector/draw.wgsl")
TS = Path("crates/forge3d-web/src-ts")
MODULES = ["vector-geometry", "vector-triangulation", "vector-work-plan", "vector-types"]
PATCH = VENDOR / "vp15-polygon-opacity.patch"
WASM = "package/dist/forge3d_web_bg.wasm"
EARCUT = ROOT / "node_modules/three/src/extras/lib/earcut.js"


def sha(data):
    return hashlib.sha256(data).hexdigest()


def transpile(path):
    script = """
        const ts = require('typescript');
        const src = require('fs').readFileSync(process.argv[1], 'utf8');
        process.stdout.write(ts.transpileModule(src, { compilerOptions: {
            module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022,
            newLine: ts.NewLineKind.LineFeed
        }}).outputText);
    """
    return subprocess.check_output(["node", "-e", script, str(path)], cwd=ROOT)


def shader(path):
    # The VP-13 reconstruction used a Windows checkout with core.autocrlf.
    return path.read_bytes().replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")


def build(source, destination):
    assert sha(BASE.read_bytes()) == BASE_SHA
    assert destination.resolve() != BASE.resolve()
    with tempfile.TemporaryDirectory() as temp, tarfile.open(BASE, "r:gz") as archive:
        work = Path(temp)
        for name in [SHADER, *(TS / (module + ".ts") for module in MODULES)]:
            path = work / name
            path.parent.mkdir(parents=True, exist_ok=True)
            blob = subprocess.check_output(["git", "-C", str(source), "show",
                                            REVISION + ":" + name.as_posix()])
            path.write_bytes(blob.replace(b"\r\n", b"\n"))
        before = shader(work / SHADER)
        for module in MODULES:
            assert transpile(work / TS / (module + ".ts")) == archive.extractfile(
                "package/dist/" + module + ".js").read()
        # TEMP can itself be inside another checkout. Anchor git apply at
        # this disposable tree so it cannot silently skip every patch path.
        subprocess.run(["git", "init", "--quiet"], cwd=work, check=True)
        subprocess.run(["git", "apply", str(PATCH)], cwd=work, check=True)
        after = shader(work / SHADER)
        original = archive.extractfile(WASM).read()
        # This WGSL is a text asset compiled by WebGPU at pipeline creation.
        # Keep the Wasm data address and string length, including trailing
        # whitespace, so instruction bytes and other assets are identical.
        assert original.count(before) == 1 and before != after and len(after) <= len(before)
        wasm = original.replace(before, after.ljust(len(before), b" "))
        updated = {WASM: wasm}
        for module in MODULES:
            updated["package/dist/" + module + ".js"] = transpile(work / TS / (module + ".ts"))
        for directory in ["dist", "types"]:
            name = "package/" + directory + "/vector-types.d.ts"
            declaration = archive.extractfile(name).read()
            field = b"    rings: VectorPosition[][];"
            assert declaration.count(field) == 1
            updated[name] = declaration.replace(field, field + b"\n    shadedVertices?: Float32Array;")
        # Browser ESM must resolve Earcut relative to the runtime. Use the same
        # locked module as Studio's ShapeUtils, including the redistribution notice.
        earcut = EARCUT.read_bytes().replace(b"\r\n", b"\n")
        assert b"copy of mapbox/earcut version 3.0.2" in earcut
        earcut = b"/*\n" + (VENDOR / "earcut-LICENSE").read_bytes().replace(b"\r\n", b"\n") + b"*/\n" + earcut
        with destination.open("wb") as stream, gzip.GzipFile(
            filename="", fileobj=stream, mode="wb", mtime=0
        ) as zipped, tarfile.open(fileobj=zipped, mode="w", format=tarfile.GNU_FORMAT) as output:
            for info in archive:
                data = updated.get(info.name)
                if data is None and info.isfile():
                    data = archive.extractfile(info).read()
                if data is not None:
                    info.size = len(data)
                info.mtime = 0
                output.addfile(info, io.BytesIO(data) if data is not None else None)
            info = tarfile.TarInfo("package/dist/earcut.js")
            info.size = len(earcut)
            output.addfile(info, io.BytesIO(earcut))
    tarball = destination.read_bytes()
    print(json.dumps({"sha256": sha(tarball), "wasmSha256": sha(wasm),
                      "patchSha256": sha(PATCH.read_bytes()), "baseArchiveSha256": BASE_SHA,
                      "integrity": "sha512-" + base64.b64encode(hashlib.sha512(tarball).digest()).decode()},
                     indent=2))


if __name__ == "__main__":
    build(Path(sys.argv[1]), Path(sys.argv[2]))
