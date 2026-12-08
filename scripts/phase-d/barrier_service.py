"""Test-only process barriers around the real Studio renderer and its disk writes."""
import os
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "src-tauri" / "src"))
import studio_render as service

root = Path(os.environ["STUDIO_D_RUN"]) / "D04"
(root / "worker.pid").write_text(str(os.getpid()), encoding="ascii")


def exit_on_signal():
    while True:
        if (root / "crash").exists():
            (root / "crash").unlink()
            os._exit(73)
        time.sleep(0.005)


original = service.StudioRenderer.render


def render(self, request):
    if (root / "hold").exists():
        (root / "accepted").write_text(str(request["id"]), encoding="ascii")
        deadline = time.monotonic() + 90
        while (root / "hold").exists():
            if time.monotonic() > deadline:
                raise TimeoutError("acceptance barrier was never released")
            time.sleep(0.005)
    return original(self, request)


if __name__ == "__main__":
    threading.Thread(target=exit_on_signal, daemon=True).start()
    service.StudioRenderer.render = render
    raise SystemExit(service.main())
