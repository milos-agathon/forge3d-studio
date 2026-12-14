"""Adapted from the Studio F01 qualification procedure.

Regenerate the product icons outside the source tree and compare installed PE resources."""
import argparse
import hashlib
import io
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile

from PIL import Image

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts" / "phase-e"))
from verify_pe_icons import EXPECTED_SIZES, _extract_icon_groups, _ico_pixels


def digest(b):
    return hashlib.sha256(b).hexdigest()


def describe(png, size):
    with Image.open(io.BytesIO(png)) as image:
        assert image.size == (size, size)
        assert image.format == "PNG"
        assert "A" in image.getbands()
        rgba = image.convert("RGBA")
        alpha = rgba.getchannel("A")
        assert alpha.getextrema() == (0, 255)
        assert alpha.getpixel((0, 0)) == 0
        assert alpha.getpixel((size//2, size//2)) == 255
        return dict(width=size, height=size, sha256=digest(png), rgba=digest(rgba.tobytes()),
                    alpha=alpha.getextrema(), visible=alpha.getbbox())


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("out", type=Path)
    parser.add_argument("packages", type=Path, nargs="?")
    binaries = parser.add_mutually_exclusive_group()
    binaries.add_argument("--extracted", nargs="+", type=Path, default=[])
    binaries.add_argument("--installed", nargs="+", type=Path, default=[])
    args = parser.parse_args()
    out = args.out.resolve()
    out.mkdir(parents=True)
    source = ROOT / "src-tauri" / "icons"
    files = {"32x32.png":32, "128x128.png":128, "128x128@2x.png":256, "icon.png":512}
    config = json.loads((ROOT / "src-tauri/tauri.conf.json").read_text())["bundle"]["icon"]
    assert set(config) == {"icons/" + name for name in [*list(files)[:3],"icon.ico"]}
    report = {"icons": {}, "entries": [], "executables": [], "bundle":config}
    for build in ("a", "b"):
        stage = out / build
        with tempfile.TemporaryDirectory(dir=out) as scratch:
            subprocess.run([sys.executable, str(ROOT / "scripts/make_icons.py"), str(stage)],
                           cwd=ROOT, check=True, env={**os.environ,"TEMP":scratch,"TMP":scratch})
        for name in [*files,"icon.ico"]:
            content = (stage / name).read_bytes()
            assert content == (source / name).read_bytes(), (name,build)
            if name in files:
                report["icons"][name] = describe(content,files[name])
    ico = (source / "icon.ico").read_bytes()
    assert struct.unpack_from("<HHH", ico) == (0, 1, 6)
    cursor = 6 + 16 * 6
    for i,(size,_) in enumerate(EXPECTED_SIZES):
        width,height,colors,reserved,planes,bits,length,offset = struct.unpack_from("<BBBBHHII",ico,6+i*16)
        assert (width or 256,height or 256,colors,reserved,planes,bits) == (size,size,0,0,1,32)
        assert cursor == offset
        cursor += length
        report["entries"].append(describe(ico[offset:cursor],size))
    assert cursor == len(ico)
    report["icoSha256"] = digest(ico)
    if args.packages is None:
        assert not args.installed and not args.extracted
        report.update(scope="source only", passed=True)
        (out / "icons.json").write_text(json.dumps(report,indent=2)+"\n")
        print("Two isolated builds, four PNGs and all six ICO entries revalidated. Package checks pending.")
        return
    report["scope"] = "bundle and installed" if args.installed else "bundle and extracted" if args.extracted else "bundle"
    for name in ("anvil-peak.svg","anvil-peak-small.svg"):
        content = (ROOT / "public" / name).read_bytes()
        assert content == (args.packages / "frontend" / name).read_bytes()
        report[name] = digest(content)
    html = (args.packages / "frontend/index.html").read_text()
    assert 'rel="icon"' in html and "anvil-peak-small.svg" in html
    expected = _ico_pixels(ico)
    paths = sorted(args.packages.glob("*.exe"))
    assert len(paths) == 3
    for path in [*paths,*args.installed,*args.extracted]:
        groups = [_ico_pixels(b) for b in _extract_icon_groups(path.resolve())]
        assert expected in groups, (path, [list(g) for g in groups])
        with path.open("rb") as stream:
            checksum = hashlib.file_digest(stream, "sha256").hexdigest()
        report["executables"].append(dict(name=path.name,folder=path.parent.name,sha256=checksum,
                                          groups=[sorted(g) for g in groups],matchingGroup=groups.index(expected)))
    report["passed"] = True
    (out / "icons.json").write_text(json.dumps(report,indent=2)+"\n")
    print("Both isolated builds, PNG alpha, favicon, six ICO entries and %d PE groups passed." % len(report["executables"]))


if __name__ == "__main__":
    main()
