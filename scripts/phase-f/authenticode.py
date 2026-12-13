"""Compare a signed Windows PE with its unsigned original.

Authenticode signing changes three places in a PE file: the optional header CheckSum, the Certificate Table
data-directory entry, and the attribute certificate table appended at the end (after padding the file to an
8-byte boundary). ``equivalent`` compares every other byte and allows only the zero padding signtool adds before the
certificate table. Any other change makes the files different. This follows the exclusions of the Authenticode PE image
hash, applied to the whole file rather than section by section.
"""

from __future__ import annotations

import hashlib
import struct
from dataclasses import dataclass
from pathlib import Path

PE32 = 0x10B
PE32_PLUS = 0x20B
SECURITY_DIRECTORY = 4
MAX_SIGNING_PADDING = 7


class NotPortableExecutable(ValueError):
    """The bytes are not a PE image this module can parse."""


@dataclass(frozen=True)
class Layout:
    checksum_offset: int
    security_entry_offset: int
    certificate_offset: int  # 0 when unsigned
    certificate_size: int

    @property
    def signed(self) -> bool:
        return self.certificate_offset > 0 and self.certificate_size > 0


def layout(data: bytes) -> Layout:
    if len(data) < 0x40 or data[:2] != b"MZ":
        raise NotPortableExecutable("Missing MZ header")
    pe = struct.unpack_from("<I", data, 0x3C)[0]
    if pe + 24 > len(data) or data[pe:pe + 4] != b"PE\0\0":
        raise NotPortableExecutable("Missing PE signature")
    optional_size = struct.unpack_from("<H", data, pe + 20)[0]
    optional = pe + 24
    if optional + 2 > len(data):
        raise NotPortableExecutable("Truncated optional header")
    magic = struct.unpack_from("<H", data, optional)[0]
    if magic == PE32:
        count_offset, directories = optional + 92, optional + 96
    elif magic == PE32_PLUS:
        count_offset, directories = optional + 108, optional + 112
    else:
        raise NotPortableExecutable(f"Unknown optional header magic {magic:#x}")
    if count_offset + 4 > len(data):
        raise NotPortableExecutable("Truncated optional header")
    count = struct.unpack_from("<I", data, count_offset)[0]
    entry = directories + SECURITY_DIRECTORY * 8
    if count <= SECURITY_DIRECTORY or entry + 8 > optional + optional_size or entry + 8 > len(data):
        return Layout(optional + 64, entry, 0, 0)
    address, size = struct.unpack_from("<II", data, entry)
    if size and (address < entry + 8 or address + size > len(data)):
        raise NotPortableExecutable("Certificate table lies outside the file")
    return Layout(optional + 64, entry, address if size else 0, size)


def _content(data: bytes, shape: Layout) -> bytes:
    end = shape.certificate_offset if shape.signed else len(data)
    tail = data[shape.certificate_offset + shape.certificate_size:] if shape.signed else b""
    c, s = shape.checksum_offset, shape.security_entry_offset
    return data[:c] + data[c + 4:s] + data[s + 8:end] + tail


def content_sha256(source: Path | bytes) -> str:
    data = source.read_bytes() if isinstance(source, Path) else source
    return hashlib.sha256(_content(data, layout(data))).hexdigest()


def is_signed(source: Path | bytes) -> bool:
    data = source.read_bytes() if isinstance(source, Path) else source
    return layout(data).signed


def is_pe(source: Path | bytes) -> bool:
    data = source.read_bytes() if isinstance(source, Path) else source
    try:
        layout(data)
    except NotPortableExecutable:
        return False
    return True


def equivalent(tested: Path | bytes, final: Path | bytes) -> dict[str, object]:
    """``identical`` bytes, or ``signed`` when only an Authenticode signature was added to the tested file."""
    old = tested.read_bytes() if isinstance(tested, Path) else tested
    new = final.read_bytes() if isinstance(final, Path) else final
    if old == new:
        return {"relation": "identical", "passed": True}
    try:
        old_shape, new_shape = layout(old), layout(new)
    except NotPortableExecutable as error:
        return {"relation": "different", "passed": False, "problem": str(error)}
    if old_shape.signed or not new_shape.signed:
        return {"relation": "different", "passed": False,
                "problem": "Only adding a signature to the unsigned tested file is accepted"}
    before, after = _content(old, old_shape), _content(new, new_shape)
    # signtool pads the image with zeros to an 8-byte boundary before appending the certificates.
    padding = len(after) - len(before)
    same = (0 <= padding <= MAX_SIGNING_PADDING and new_shape.certificate_offset % 8 == 0
            and after == before + b"\0" * padding)
    return {"relation": "signed" if same else "different", "passed": same, "padding": padding,
            **({} if same else {"problem": "Content differs beyond the signature"})}
