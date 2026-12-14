"""Measure real worker protocol startup, drape reuse, restart and WDDM charges."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[2]
SERVICE = ROOT / "src-tauri/src/studio_render.py"
DEM = ROOT / "assets/tif/Bryce_Canyon_1024.tif"
DRAPE = ROOT / "docs/vp18-fixtures/east.tif"


def sha(path):
    with open(path, "rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def measure(directory, eco):
    directory.mkdir()
    scratch = directory / "scratch"
    scratch.mkdir()
    header = {"dem": str(DEM), "zScale": 1.0, "lowRam": eco}
    log = directory / "requests.ndjson"
    trace = directory / "memory.ndjson"
    cmd = [sys.executable, "-u", str(SERVICE)]
    first = time.perf_counter()
    with (directory / "stderr.log").open("wb") as error, trace.open("wb") as samples:
        worker = subprocess.Popen(
            cmd, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=error, text=True,
            env={**os.environ, "FORGE3D_STUDIO_SCRATCH_DIR": str(scratch)},
        )
        monitor = subprocess.Popen([
            "powershell.exe", "-NoProfile", "-NonInteractive", "-File", ROOT / "scripts/phase-e/e05_windows.ps1",
            "-Mode", "Sample", "-StudioPid", str(worker.pid),
        ], stdout=samples, stderr=error)
        rows = []

        def exchange(request):
            start = time.perf_counter()
            encoded = json.dumps(request)
            with log.open("a") as stream:
                stream.write(encoded+"\n")
            worker.stdin.write(encoded+"\n")
            worker.stdin.flush()
            while line := worker.stdout.readline():
                row = json.loads(line)
                if row.get("event") == "warning":
                    raise RuntimeError(row)
                if row.get("event") or row.get("id") == request.get("id"):
                    break
            else:
                raise RuntimeError("Renderer closed before a reply")
            observation = dict(wallMs=1000*(time.perf_counter()-start), unixMs=time.time_ns()//1000000,
                               reply={k: v for k, v in row.items() if k != "png"})
            if request.get("id") and request.get("cmd") != "close":
                assert row.get("ok"), row
                image = base64.b64decode(row["png"], validate=True)
                assert image.startswith(b"\x89PNG") and len(image) > 100
                observation["imageSha256"] = hashlib.sha256(image).hexdigest()
                if "output" in request:
                    assert observation["imageSha256"] == sha(request["output"])
            rows.append(observation)
            with (directory / "replies.ndjson").open("a") as stream:
                stream.write(json.dumps(observation)+"\n")
            return row

        try:
            ready = exchange(header)
            startup = 1000*(time.perf_counter()-first)
            assert ready.get("event") == "ready", ready
            for number in range(1, 7):
                req = dict(id=number, width=128, height=96, exposure=1.35,
                           camera=dict(phiDeg=90.0, thetaDeg=45.0, radius=6000.0, target=[0., 0., 0.], fovDeg=45.),
                           sun=dict(azimuthDeg=135., elevationDeg=35., intensity=3., color=[1., .97, .92]),
                           quality=dict(mode="preview" if number < 5 else "final", shadows=False),
                           cartography=[dict(type="imagery", path=str(DRAPE), opacity=0.35)])
                if number >= 5:
                    req.update(output=str(directory / ("still.png" if number == 5 else "frame_0000.png")))
                exchange(req)
                assert worker.poll() is None
            # Give the OS counter several scans of the warm worker, outside timings.
            time.sleep(4)
            assert exchange({"cmd": "close", "id": 0})["ok"]
            assert worker.wait(timeout=45) == 0
            assert not [p for p in scratch.rglob("*") if p.is_file()]
        finally:
            if worker.poll() is None:
                worker.kill()
                worker.wait(timeout=20)
            monitor.wait(timeout=45)
    memory = [json.loads(line) for line in trace.read_text(encoding="utf-8-sig").splitlines() if line.strip()]
    assert monitor.returncode == 0 and memory, "no process counters"
    assert not [row for row in memory if row.get("error")]
    private = max(sum(int(p["privateBytes"]) for p in row["processes"]) for row in memory)
    gpu = {k: max(sum(int(p[k]) for p in row["gpu"]) for row in memory)
           for k in ("dedicated", "shared", "committed")}
    images = [row["imageSha256"] for row in rows if "imageSha256" in row]
    assert len(set(images[:4])) == len(set(images[4:])) == 1, images
    return dict(header=header, pid=worker.pid, command=cmd, startupMs=startup,
                firstFrameMs=rows[1]["wallMs"], warmMs=[r["wallMs"] for r in rows[2:5]],
                stillMs=rows[5]["wallMs"], keyedOutputMs=rows[6]["wallMs"], images=images,
                peakPrivate=private, peakGpu=gpu, memorySamples=len(memory))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("out", type=Path)
    out = parser.parse_args().out.resolve()
    out.mkdir()
    report = {"inputs": {str(p): sha(p) for p in (SERVICE, DEM, DRAPE, os.environ["FORGE3D_VERIFY_WHEEL"])},
              "runs": []}
    for name in ("high", "eco", "restart"):
        row = measure(out / name, name == "eco")
        report["runs"].append(row)
        print(name, row["pid"], row["startupMs"], row["firstFrameMs"], row["warmMs"],
              row["peakPrivate"], row["peakGpu"], flush=True)
        (out / "workers.json").write_text(json.dumps(report, indent=2))
    assert len({r["pid"] for r in report["runs"]}) == 3
    for row in report["runs"]:
        assert row["peakPrivate"] > 0 and row["peakGpu"]["committed"] > 0
        assert row["images"] == report["runs"][0]["images"]
    for path, digest in report["inputs"].items():
        assert sha(path) == digest


if __name__ == "__main__":
    main()
