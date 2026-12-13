"""Compare low-sun VP-33 captures with predeclared luminance and pixel limits."""

import sys
from pathlib import Path

import numpy as np
from PIL import Image

from f01_revalidate import require
from phase_f_common import load, sha256_file, write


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
        expected = ("Viewport forge3d-web · WebGPU available" if renderer == "forge3d-web"
                    else "Viewport compatibility editor · View menu override")
        samples = []
        for tag in ("control", "candidate"):
            (row,) = [v for v in runs if v["tag"] == tag and v["renderer"] == renderer]
            file = root / f"{tag}-{renderer}.png"
            labels = row["metric"].get("labels", "").casefold()
            # Earlier receipts truncated the label at 320 characters, including the last letter
            # of the error. A fallback surface can still have substantial luminance variance.
            require(labels and "imagery unavailabl" not in labels and "imagery loading" not in labels,
                    f"Missing or incomplete source imagery in {file.name}")
            require(
                sha256_file(file) == row["pngSha256"]
                and row["metric"].get("backend") == expected
                and row["snapshot"] == runs[0]["snapshot"]
                and row["metric"]["clip"] == runs[0]["metric"]["clip"]
                and row["metric"]["profile"] == "high",
                "Changed input to viewport comparison",
            )
            clip = row["metric"]["clip"]
            with Image.open(file, formats=["PNG"]) as image:
                require(image.size == (clip["width"], clip["height"]), "Viewport dimensions changed")
                rgb = np.asarray(image.convert("RGB"), dtype=float)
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
    try:
        report = compare(folder)
    except (ValueError, KeyError, OSError) as exc:
        report = {"passed": False, "error": str(exc)}
    write(folder / "banding.json", report)
    print(report)
    sys.exit(0 if report["passed"] else 1)
