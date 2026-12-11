"""Phase E (E02) PE icon group verifier against src-tauri/icons/icon.ico (Anvil Peak)."""
from __future__ import annotations

import ctypes
import io
import json
import struct
import sys
from ctypes import wintypes
from pathlib import Path

from PIL import Image

EXPECTED_SIZES = [(16, 16), (32, 32), (48, 48), (64, 64), (128, 128), (256, 256)]


def _extract_icon_groups(exe: Path) -> list[bytes]:
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.LoadLibraryExW.argtypes = [wintypes.LPCWSTR, wintypes.HANDLE, wintypes.DWORD]
    kernel.LoadLibraryExW.restype = wintypes.HMODULE
    kernel.FreeLibrary.argtypes = [wintypes.HMODULE]
    kernel.FindResourceW.argtypes = [wintypes.HMODULE, ctypes.c_void_p, ctypes.c_void_p]
    kernel.FindResourceW.restype = wintypes.HRSRC
    kernel.LoadResource.argtypes = [wintypes.HMODULE, wintypes.HRSRC]
    kernel.LoadResource.restype = wintypes.HGLOBAL
    kernel.LockResource.argtypes = [wintypes.HGLOBAL]
    kernel.LockResource.restype = ctypes.c_void_p
    kernel.SizeofResource.argtypes = [wintypes.HMODULE, wintypes.HRSRC]
    kernel.SizeofResource.restype = wintypes.DWORD
    enumerator = ctypes.WINFUNCTYPE(
        wintypes.BOOL, wintypes.HMODULE, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_ssize_t
    )
    kernel.EnumResourceNamesW.argtypes = [wintypes.HMODULE, ctypes.c_void_p, enumerator, ctypes.c_ssize_t]

    module = kernel.LoadLibraryExW(str(exe.resolve()), None, 2 | 32)
    if not module:
        raise ctypes.WinError(ctypes.get_last_error())
    groups: list[bytes] = []

    def resource(name: int, kind: int) -> bytes:
        found = kernel.FindResourceW(module, name, kind)
        if not found:
            raise ctypes.WinError(ctypes.get_last_error())
        data = kernel.LockResource(kernel.LoadResource(module, found))
        return ctypes.string_at(data, kernel.SizeofResource(module, found))

    @enumerator
    def on_name(_module, _kind, name, _data):
        groups.append(resource(name, 14))
        return True

    try:
        if not kernel.EnumResourceNamesW(module, 14, on_name, 0):
            raise ctypes.WinError(ctypes.get_last_error())
        results: list[bytes] = []
        for group in groups:
            reserved, kind, count = struct.unpack_from("<HHH", group)
            assert (reserved, kind) == (0, 1)
            headers, images = bytearray(), bytearray()
            for index in range(count):
                w, h, colors, res, planes, bits, size, key = struct.unpack_from(
                    "<BBBBHHIH", group, 6 + 14 * index
                )
                data = resource(key, 3)
                assert len(data) == size
                headers += struct.pack(
                    "<BBBBHHII", w, h, colors, res, planes, bits, size, 6 + 16 * count + len(images)
                )
                images += data
            results.append(struct.pack("<HHH", 0, 1, count) + headers + images)
        return results
    finally:
        kernel.FreeLibrary(module)


def _ico_pixels(data: bytes) -> dict[tuple[int, int], bytes]:
    with Image.open(io.BytesIO(data)) as icon:
        return {size: icon.ico.getimage(size).convert("RGBA").tobytes() for size in icon.ico.sizes()}


def main() -> int:
    if len(sys.argv) < 3:
        print("Usage: verify_pe_icons.py <icon.ico> <exe1> [exe2 ...]", file=sys.stderr)
        return 2
    ico_path = Path(sys.argv[1])
    expected = _ico_pixels(ico_path.read_bytes())
    assert sorted(expected) == EXPECTED_SIZES, f"Unexpected icon sizes: {sorted(expected)}"

    report: dict[str, dict] = {}
    for raw in sys.argv[2:]:
        path = Path(raw)
        groups = [_ico_pixels(group) for group in _extract_icon_groups(path)]
        report[str(path)] = {
            "name": path.name,
            "matchesAnvilPeak": any(expected == g for g in groups),
            "sizesByGroup": [sorted(g) for g in groups],
        }
    print(json.dumps(report, indent=2))
    return 0 if report and all(item["matchesAnvilPeak"] for item in report.values()) else 1


if __name__ == "__main__":
    raise SystemExit(main())
