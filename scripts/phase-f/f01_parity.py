"""Independently replay E03 image comparisons from the archived PNGs and binary masks."""
from pathlib import PureWindowsPath

import numpy as np
from PIL import Image

from f01_continuation import check_parity
from f01_revalidate import require
from phase_f_common import load, sha256_file

EDITIONS = ("Offline", "Standard")
LANES = ("high-webgpu", "eco-webgpu", "high-compat", "eco-compat")
SCENES = ("A", "B", "C", "swiss", "bryce", "fuji", "asymmetry", "luxembourg")


def projection(mask):
    """The central pixel of each three-pixel run is a supported edge."""
    vertical = mask[1:-1] & mask[:-2] & mask[2:]
    horizontal = mask[:, 1:-1] & mask[:, :-2] & mask[:, 2:]
    x = np.flatnonzero(vertical.any(axis=0))
    y = np.flatnonzero(horizontal.any(axis=1))
    require(x.size and y.size, "No supported projection landmarks")
    return int(x[0]), int(x[-1]), int(y[0]), int(y[-1])


def checked(path, expected, raw):
    digest = sha256_file(path)
    require(expected == digest, f"Changed image or fixture digest for {path.name}")
    raw[path] = digest


def image_pair(folder, stem, item, raw):
    # Captures record absolute paths on the test PC. Resolve only the expected
    # local paths, even when verifying a copied archive on another computer.
    for field, suffix, key in (("path", ".png", "sha256"), ("scenePath", "-scene.png", "sceneSha256")):
        path = folder / (stem + suffix)
        require(PureWindowsPath(item[field]).parts[-4:] == path.parts[-4:], "Wrong viewport identity")
        checked(path, item[key], raw)
    with Image.open(folder / (stem + "-scene.png"), formats=["PNG"]) as image:
        return np.asarray(image.convert("RGB"), dtype=np.int16)


def capture(folder, frame, item, raw):
    stem = "viewport-frame-" + frame
    rgb = image_pair(folder, stem, item, raw)
    mask_path = folder / (stem + ".mask")
    require(PureWindowsPath(item["maskPath"]).parts[-4:] == mask_path.parts[-4:], "Wrong mask path")
    data = np.frombuffer(mask_path.read_bytes(), dtype=np.uint8)
    raw[mask_path] = sha256_file(mask_path)
    height, width = rgb.shape[:2]
    require(data.size == width * height and data.max() == 1 and data.sum() == item["maskPixels"] > 128,
            "Inconsistent foreground mask")
    mask = data.reshape(height, width).astype(bool)
    y, x = np.nonzero(mask)
    edges = dict(left=x.argmin(), right=x.argmax(), top=y.argmin(), bottom=y.argmax())
    landmarks = {k: [int(x[i]), int(y[i])] for k, i in edges.items()}
    require(landmarks == item["landmarks"] and min(x.min(), y.min()) >= 8 and
            x.max() < width - 8 and y.max() < height - 8, "Unexpected silhouette landmarks")
    original = rgb[mask]
    terrain = item["singleTerrain"]
    if item.get("backdrop"):
        bg = image_pair(folder, "backdrop-frame-" + frame, item["backdrop"], raw)
        require(bg.shape == rgb.shape and (np.abs(original - bg[mask]).sum(axis=1) >= 48).all(),
                "Backdrop inconsistent with foreground mask")
    else:
        for i, j in ((0, 0), (0, -1), (-1, 0), (-1, -1)):
            require((np.abs(original - rgb[i, j]).sum(axis=1) >= 48).all(), "Mask includes background")
    mesh = None
    if folder.name == "fuji":
        red, green, blue = rgb.transpose(2, 0, 1)
        my, mx = np.nonzero((green > red + 30) & (green > blue + 30))
        require(mx.size >= 32, "Missing imported Fuji landmark")
        mesh = [float(mx.mean()), float(my.mean())]
        require(item["importedLandmark"] == {"count": mx.size, "center": mesh}, "Changed Fuji landmark")
    return dict(rgb=rgb, mask=mask, path=item["scenePath"], mesh=mesh,
                edges=(int(x.min()), int(x.max()), int(y.min()), int(y.max())),
                projection=projection(mask) if terrain and not item.get("backdrop") else None)


def adjacent(mask):
    result = np.zeros_like(mask)
    result[1:] |= mask[:-1]
    result[:-1] |= mask[1:]
    result[:, 1:] |= mask[:, :-1]
    result[:, :-1] |= mask[:, 1:]
    return result


def distance(a, b):
    return max(abs(x - y) for x, y in zip(a, b, strict=True))


def metrics(source, current, match, profile):
    a, b = source["mask"], current["mask"]
    require(a.shape == b.shape, "Mismatched viewport sizes")
    either = a | b
    union = int(either.sum())
    overlap = int((a & b).sum())
    neighbours = 0 if match else int(((a ^ b) & ((a & adjacent(b)) | (b & adjacent(a)))).sum())
    pixel_error = int(np.abs(source["rgb"] - current["rgb"])[either].sum())
    mae = pixel_error / (3 * union)
    registered = (overlap + neighbours) / union
    extreme = distance(source["edges"], current["edges"])
    terrain = profile and source["projection"] is not None and current["projection"] is not None
    error = distance(source["projection"], current["projection"]) if terrain else extreme
    result = dict(reference=source["path"], candidate=current["path"], matchedAppearance=match,
                  silhouetteIou=overlap/union, registeredSilhouetteIou=registered, adjacentBoundarySamples=neighbours,
                  landmarkErrorPx=error, extremeEdgeErrorPx=extreme,
                  landmarkMethod="terrain-projection" if terrain else "silhouette-extrema", rgbMae=mae)
    if current["mesh"] is not None:
        result["meshLandmarkErrorPx"] = distance(source["mesh"], current["mesh"])
    result["passed"] = registered >= 0.995 and error <= 1 and (not match or mae <= 2) and (
        result.get("meshLandmarkErrorPx", 0) <= 1)
    return result


def verify_view(recorded, source, current, match, profile, combined):
    result = metrics(source, current, match, profile)
    require(recorded == result, "Reported view differs from the measured images")
    # E03 allows two pixels in the combined Eco/compatibility comparison.
    # Each separate renderer and tier comparison must still meet one pixel.
    passed = result["passed"]
    if combined:
        passed = result["registeredSilhouetteIou"] >= 0.995 and max(
            result["landmarkErrorPx"], result.get("meshLandmarkErrorPx", 0)) <= 2
    require(passed, "Out-of-bounds parity view")
    return result

def verify_scene(root, key, scene, baseline, raw):
    edition, lane, label = key
    folder = root / edition / lane / label
    protected = label in {"A", "B"}
    original = root / "fixtures" / ("abc" if protected else "") / (label + ".studio3d")
    fixture = original if edition == "Offline" else root / "fixtures/standard" / original.name
    checked(fixture, scene["originalSha"], raw)
    if edition == "Standard":
        # Standard uses its local starter cache. Only the location of each
        # asset may change when translating the project for that edition.
        shipped, cached = load(original), load(fixture)
        for project in (shipped, cached):
            for asset in project["assets"]:
                asset["path"] = PureWindowsPath(asset["path"]).name
        require(shipped == cached, f"Standard fixture content changed for {key}")
    require(all(scene[name] == baseline[name] for name in
                ("renderObjects", "renderCamera", "renderSettings", "cameraPoses")),
            f"Different authored scene for {key}")
    if protected:
        test = scene["protection"]
        require(test["originalSha"] == scene["originalSha"] and
                "Use Save As to preserve the original file" in test["refusal"], "Unprotected original")
        checked(folder / (label + "-copy.studio3d"), test["copySha"], raw)
    else:
        native = scene["native"]
        require(all(native[k] == baseline["native"][k] for k in ("files", "previewLow")),
                f"Native output differs from the reference for {key}")
        files = native["files"]
        require(files["key-0"] != files["key-1"], "Unchanged camera key images")
        for name in ("still", "preview", "key-0", "key-1"):
            checked(folder / (name + ".png"), files[name], raw)
        for group in ("stillImages", "key-0-images", "key-1-images"):
            for name, digest in files[group].items():
                require(PureWindowsPath(name).name == name and name.endswith(".png"), "Invalid published file")
                checked(folder / name, digest, raw)
        checked(folder / "preview-low.png", native["previewLow"]["sha256"], raw)
        if label == "luxembourg":
            checked(folder / "still_plate.png", files["plate"], raw)
    frames = ("0",) if protected else ("0", "1")
    require(set(scene["viewport"]) == set(frames), f"Missing camera poses for {key}")
    return [capture(folder, frame, scene["viewport"][frame], raw) for frame in frames]


def verify_pixels(run, candidate):
    matrix = check_parity(run, candidate)["parityMatrix"]
    records = {(v["edition"], v["name"], v["label"]):v for v in matrix["comparisons"]}
    root = run / "E03/parity-matrix"
    raw = {}
    lanes = matrix["releases"]
    require(set(lanes) == set(EDITIONS), "Unrecognized edition")
    for edition, group in lanes.items():
        require(set(group) == set(LANES), "Unrecognized renderer or tier")
        for name, lane in group.items():
            require(set(lane["scenes"]) == set(SCENES) and lane["tier"] == name.split("-")[0]
                    and lane["renderer"] == ("compatibility" if name.endswith("-compat") else "forge3d-web")
                    and lane["engine"]["identity"]["wheelSha256"] == candidate["engineWheelSha256"],
                    f"Wrong parity inputs for {edition} {name}")
    measured = []
    captures = 0
    for label in SCENES:
        baseline = lanes["Offline"]["high-webgpu"]["scenes"][label]
        protected = label in {"A", "B"}
        scenes = {}
        for edition in EDITIONS:
            for name in LANES:
                key = edition, name, label
                state = lanes[edition][name]["scenes"][label]
                current = scenes[key] = verify_scene(root, key, state, baseline, raw)
                captures += len(current)
                eco = name.startswith("eco-")
                compat = name.endswith("-compat")
                checks = {
                    "combinedViews": (True, "Offline", "high-webgpu", not eco and (protected or not compat),
                                      eco, not protected and eco and compat),
                    "rendererViews": (compat, edition, name.replace("-compat", "-webgpu"), protected, False, False),
                    "profileViews": (eco, edition, name.replace("eco-", "high-"), False, True, False),
                    "editionViews": (edition == "Standard", "Offline", name, True, False, False),
                }
                require(records[key]["combinedPassed"] is True, "Missing combined comparison")
                for group, (needed, product, profile, match, tier, combined) in checks.items():
                    rows = records[key][group]
                    require(len(rows) == (len(current) if needed else 0), f"Missing {group} for {key}")
                    if needed:
                        peers = scenes[product, profile, label]
                        for item, peer, frame in zip(rows, peers, current, strict=True):
                            measured.append(verify_view(item, peer, frame, match, tier, combined))
    require(captures == 112 and len(measured) == 280, "Incomplete viewport comparisons")
    return dict(passed=True, frames=captures, views=len(measured),
                minRegisteredIou=min(row["registeredSilhouetteIou"] for row in measured),
                maxMatchedRgbMae=max(row["rgbMae"] for row in measured if row["matchedAppearance"]),
                images={k.relative_to(run).as_posix():v for k, v in raw.items()})
