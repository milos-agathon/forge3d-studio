"""Pause the real B04 renderer inside the exclusive file write in a test child."""
import json
import os
import sys
import time
from pathlib import Path


def main():
    dem, scratch, flag, output, payload, role = sys.argv[1:]
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src-tauri/src"))
    os.environ["FORGE3D_STUDIO_SCRATCH_DIR"] = scratch
    from studio_render import StudioRenderer

    target = Path(output)
    original_open = Path.open

    class HeldWrite:
        def __init__(self, file):
            self.file = file

        def __enter__(self):
            self.file.__enter__()
            return self

        def __exit__(self, *exc):
            return self.file.__exit__(*exc)

        def fileno(self):
            return self.file.fileno()

        def write(self, data):
            mid = max(1, len(data) // 2)
            if self.file.write(data[:mid]) != mid:
                raise IOError("Short first write")
            self.file.flush()
            print(f"WRITING_START {time.time_ns()}", flush=True)
            if role == "survivor":
                release = Path(flag)
                deadline = time.monotonic() + 30
                while not release.exists() and time.monotonic() < deadline:
                    time.sleep(0.02)
                if not release.exists():
                    raise RuntimeError("Surviving writer was not released")
            else:
                time.sleep(30)
                raise RuntimeError("Cancellation did not interrupt the active write")
            if self.file.write(data[mid:]) != len(data) - mid:
                raise IOError("Short second write")
            self.file.flush()
            print(f"WRITING_END {time.time_ns()}", flush=True)
            return len(data)

    def held_open(self, mode="r", *args, **kwargs):
        if self == target and role in ("survivor", "cancel"):
            if mode != "xb":
                raise RuntimeError(f"Expected an exclusive create, saw {mode}")
            return HeldWrite(original_open(self, mode, *args, **kwargs))
        return original_open(self, mode, *args, **kwargs)

    Path.open = held_open
    renderer = StudioRenderer(dem, z_scale=1.0)
    try:
        print("STARTED", renderer._scratch_session.dir, flush=True)
        renderer.render({**json.loads(payload), "output": output})
        print("DONE", flush=True)
    finally:
        renderer.close()


if __name__ == "__main__":
    main()
