"""Generate QI-compatible comparison runners from the current E05 collector.

The archived QI evidence is immutable. New cycles can import sampler from this
module. Only the comparison configuration and module locations are substituted.
"""
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys

SOURCE = Path(__file__).with_name("e05_perf_a11y.mjs")
CONTROL = ("546a9f2f03054024e0a2eaa990a13333d051dd9682358be9b085ba36ab6eefc5",
           "2c821c7f9a14dc79cd69faa535309ec43e7e73f1fcd159fec8343c7cb084a3f4")
CANDIDATE = ("56a81fd4f90fc0293f6a8f7691050b3a451576eac8e94f34b218325993791dbb",
             "a8c9cb9976a9862ca49c06e36f8329555452c3a8d4a5177c8c580ffd22b9c526")
MODES = {"before": CONTROL, "after": CONTROL, "release": CANDIDATE}


def sampler(mode, wheel, native, quick=False):
    if MODES.get(mode) != (wheel, native) or type(quick) is not bool:
        raise ValueError(f"Unverified motion variant or engine identity: {mode}")
    source = SOURCE.read_text(encoding="utf-8")
    marker = "const comparison = null;"
    if source.count(marker) != 1 or source.count("trace.queue = this;") != 1:
        raise ValueError("Missing or duplicate E05 configuration or queue observation")
    config = json.dumps(dict(mode=mode, wheel=wheel, native=native, quick=quick))
    source = source.replace(marker, f"const comparison = {config};")

    def absolute(match):
        path = (SOURCE.parent / match[1]).resolve(strict=True)
        return 'from "' + path.as_uri() + '"'

    return re.sub(r'from "(\.[^"]+)"', absolute, source)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", nargs="?", choices=MODES)
    parser.add_argument("--check", action="store_true", help="Resolve and syntax-check all pinned runners")
    parser.add_argument("--preflight", action="store_true")
    args = parser.parse_args()
    if args.check:
        results = {}
        for mode in ([args.mode] if args.mode else MODES):
            generated = sampler(mode, *MODES[mode], args.preflight).encode("utf-8")
            subprocess.run(["node", "--check", "--input-type=module"], input=generated, check=True)
            results[mode] = {"sha256": hashlib.sha256(generated).hexdigest(),
                             "queueAssignments": generated.count(b"trace.queue = this;")}
        print(json.dumps({"syntaxOnly": True, "modes": results}))
    elif args.mode:
        sys.stdout.buffer.write(sampler(args.mode, *MODES[args.mode], args.preflight).encode("utf-8"))
    else:
        parser.error("Choose before, after or release, or use --check")
