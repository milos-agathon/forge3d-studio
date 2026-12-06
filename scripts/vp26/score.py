"""Score the packaged shadow replay against the pinned three.js captures."""

import json
from pathlib import Path
import sys

import numpy as np
from PIL import Image


PROBES = {"ridge": (627, 466), "cube_receiver": (939, 427), "lit": (930, 415)}
LUMA = [0.2126, 0.7152, 0.0722]
THRESHOLD = 4


def pixels(directory, name):
    return np.asarray(Image.open(directory / f"{name}.png").convert("RGBA"))


def mask_file(directory, name, mask):
    Image.fromarray(mask.astype(np.uint8) * 255).save(directory / f"{name}.png")


def mean_at(image, point):
    x, y = point
    return float(np.mean(image[y-2:y+3, x-2:x+3]))


def score(candidate, reference):
    out = candidate / "masks"
    out.mkdir(exist_ok=True)
    cube = pixels(reference, "cube-mask")[:, :, 3] != 0
    results = {"lumaThreshold": THRESHOLD, "probeCentres": PROBES, "probeRadius": 2, "scenes": {}}
    for scene in ("bryce", "cube"):
        frames = {role: {bits: pixels(path, f"{scene}-{bits}") for bits in ("00", "10", "01", "11")}
                  for role, path in (("webgpu", candidate), ("three", reference))}
        luma = {role: {bits: image[:, :, :3] @ LUMA for bits, image in stack.items()}
                for role, stack in frames.items()}
        ambient = pixels(reference, f"{scene}-ambient")[:, :, :3] @ LUMA
        lit = (frames["three"]["00"][:, :, 3] >= 250) & (luma["three"]["00"] - ambient > THRESHOLD)
        if scene == "cube":
            lit &= ~cube
        mask_file(out, f"{scene}-visible-direct-light", lit)
        record = results["scenes"][scene] = {"eligiblePixels": int(lit.sum()), "states": {}, "probes": {}}
        assert lit.sum() > 10_000
        for bits in ("10", "01", "11"):
            masks = {role: lit & (values["00"] - values[bits] > THRESHOLD) for role, values in luma.items()}
            for role, visible in masks.items():
                mask_file(out, f"{scene}-{bits}-{role}", visible)
            intersection = masks["webgpu"] & masks["three"]
            union = masks["webgpu"] | masks["three"]
            mask_file(out, f"{scene}-{bits}-intersection", intersection)
            mask_file(out, f"{scene}-{bits}-difference", union & ~intersection)
            record["states"][bits] = {
                "webgpuPixels": int(masks["webgpu"].sum()), "threePixels": int(masks["three"].sum()),
                "iou": float(intersection.sum() / union.sum()),
                "meanAbsRgbOnEligiblePixels": float(np.abs(frames["webgpu"][bits][:, :, :3].astype(float)
                                                            - frames["three"][bits][:, :, :3])[lit].mean()),
            }
        for name, point in PROBES.items():
            x, y = point
            assert lit[y-2:y+3, x-2:x+3].all(), (scene, name, "probe must contain lit terrain")
            record["probes"][name] = {role: {bits: mean_at(image, point) for bits, image in values.items()}
                                       for role, values in luma.items()}

    path = candidate / "shadow-metrics.json"
    path.write_text(json.dumps(results, indent=2) + "\n", encoding="utf-8")
    for scene, record in results["scenes"].items():
        for role in ("webgpu", "three"):
            ridge = record["probes"]["ridge"][role]
            lit = record["probes"]["lit"][role]
            receiver = record["probes"]["cube_receiver"][role]
            assert ridge["00"] - ridge["10"] > THRESHOLD, (scene, role, "map ridge", ridge)
            assert ridge["00"] - ridge["01"] > THRESHOLD, (scene, role, "DEM ridge", ridge)
            assert max(abs(lit["00"] - lit[bits]) for bits in ("10", "01", "11")) <= THRESHOLD, (scene, role, "lit", lit)
            assert abs(receiver["00"] - receiver["01"]) <= THRESHOLD, (scene, role, "DEM at cube receiver", receiver)
            if scene == "cube":
                assert receiver["00"] - receiver["10"] > THRESHOLD, (role, "isolated cube", receiver)
                assert receiver["01"] - receiver["11"] > THRESHOLD, (role, "cube with DEM on", receiver)
            else:
                assert abs(receiver["00"] - receiver["10"]) <= THRESHOLD, (role, "uncast receiver", receiver)
        print(f'{scene}: both-on shadow mask IoU {record["states"]["11"]["iou"]:.4f}')


if __name__ == "__main__":
    score(*(Path(arg) for arg in sys.argv[1:]))
