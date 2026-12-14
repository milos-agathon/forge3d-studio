"""Compare low-sun VP-33 captures with predeclared luminance and pixel limits."""

import sys
from pathlib import Path

import numpy as np
from PIL import Image

# Preserve the Phase F luminance definition and predeclared limits.
import hashlib
import json


def load(path):
    return json.loads(path.read_text(encoding="utf-8-sig"))


def write(path, report):
    path.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")


def sha256_file(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def require(condition, message):
    if not condition:
        raise ValueError(message)


def measure(image):
    luminance = image @ np.array([0.2126, 0.7152, 0.0722])
    require(luminance.std() > 5, "Blank viewport")
    values = []
    for plane in (luminance, luminance.T):
        edges = np.abs(np.diff(plane, axis=1))
        flat = edges < 1
        jumps = edges[:, 2:-2] >= 8
        runs = flat[:, :-4] & flat[:, 1:-3] & flat[:, 3:-1] & flat[:, 4:]
        values.append(float(np.mean(jumps & runs)))
    return values


def compare(root):
    capture = load(root / "capture.json")
    plan = load(root / "plan.json")
    runs = capture.pop("runs")
    require(
        len(runs) == 4
        and capture == {k: v for k, v in plan.items() if k != "runs"}
        and capture["threshold"] == {"rgbMae": 2, "bandingDelta": 0.005}
        and sha256_file(root / "fixture/shadowed.studio3d") == plan["fixture"],
        "Invalid capture plan",
    )
    results = {}
    for renderer in ("forge3d-web", "compatibility"):
        samples = []
        for tag in ("control", "candidate"):
            (row,) = [v for v in runs if v["tag"] == tag and v["renderer"] == renderer]
            file = root / f"{tag}-{renderer}.png"
            require(
                sha256_file(file) == row["pngSha256"]
                and row["snapshot"] == runs[0]["snapshot"]
                and row["metric"]["clip"] == runs[0]["metric"]["clip"]
                and row["metric"]["profile"] == plan["tier"]
                and row["engine"]["identity"]["wheelSha256"] == plan["wheelSha256"]
                and row["engine"]["identity"]["nativeExtensionSha256"] == runs[0]["engine"]["identity"]["nativeExtensionSha256"],
                "Changed input to viewport comparison",
            )
            rgb = np.asarray(Image.open(file).convert("RGB"), dtype=float)
            h, w, _ = rgb.shape
            samples.append(rgb[h // 5 : h - h // 5, w // 5 : w - w // 5])
        original, current = map(measure, samples)
        mae = float(np.mean(np.abs(samples[1] - samples[0])))
        results[renderer] = dict(
            control=original,
            candidate=current,
            mae=mae,
            passed=mae <= plan["threshold"]["rgbMae"]
            and all(b - a <= plan["threshold"]["bandingDelta"] for a, b in zip(original, current)),
        )
    return dict(results=results, passed=all(row["passed"] for row in results.values()))


if __name__ == "__main__":
    folder = Path(sys.argv[1])
    report = compare(folder)
    write(folder / "banding.json", report)
    print(report)
    sys.exit(0 if report["passed"] else 1)
