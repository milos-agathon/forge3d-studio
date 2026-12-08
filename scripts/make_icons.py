"""Build deterministic app tiles and a six-resolution ICO from the UI vectors.

Run python scripts/make_icons.py [output-directory] after npm ci.
The pinned Tauri CLI rasterizes the SVGs. ICO stores the PNG bytes unchanged.
"""
from pathlib import Path
from struct import pack
from subprocess import run
import sys
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
CLI = ROOT / "node_modules/@tauri-apps/cli/tauri.js"


def rasterize(folder: Path, variant: str, sizes: list[int]) -> dict[int, bytes]:
    svg = (ROOT / f"public/anvil-peak{variant}.svg").read_text(encoding="utf8")
    body = svg.split(">", 1)[1].rsplit("</svg>", 1)[0]
    tile = folder / "tile.svg"
    tile.write_text(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 160 160" width="512" height="512">'
        '<rect width="160" height="160" rx="32" fill="#1b1816"/>'
        '<g transform="translate(16 24)">' + body + "</g></svg>", encoding="utf8"
    )
    args = [arg for size in sizes for arg in ("--png", str(size))]
    run(["node", str(CLI), "icon", str(tile), "-o", str(folder), *args], check=True, cwd=ROOT)
    return {size: (folder / f"{size}x{size}.png").read_bytes() for size in sizes}


def main(out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    with TemporaryDirectory() as temp:
        icons = rasterize(Path(temp), "-small", [16, 32])
        icons.update(rasterize(Path(temp), "", [48, 64, 128, 256, 512]))
    entries = bytearray()
    images = bytearray()
    sizes = [16, 32, 48, 64, 128, 256]
    for size in sizes:
        data = icons[size]
        entries += pack("<BBBBHHII", size % 256, size % 256, 0, 0, 1, 32, len(data),
                        6 + 16 * len(sizes) + len(images))
        images += data
    for size, name in [(32, "32x32"), (128, "128x128"), (256, "128x128@2x"), (512, "icon")]:
        (out / f"{name}.png").write_bytes(icons[size])
    (out / "icon.ico").write_bytes(pack("<HHH", 0, 1, len(sizes)) + entries + images)


if __name__ == "__main__":
    main(Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "src-tauri/icons")
