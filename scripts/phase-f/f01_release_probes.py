"""Per-route assertions for recorded interactions with the packaged application."""

from collections import Counter
import itertools
import json
import math
from pathlib import Path
import re

from f01_revalidate import require
from phase_f_common import load, sha256_file

SCENES = {"bryce", "swiss"}
STARTERS = {*SCENES, "empty", "fuji-labels", "luxembourg-rail", "swiss-landcover"}
BACKENDS = {"compatibility", "webgpu"}
TIERS = {"high", "eco"}
SCALES = {1, 1.25, 1.5, 2}
ROUTES = {
    "replacements": ("0.4", "1.2", "1.5"),
    "picker": ("1.2", "1.7", "2.1"),
    "workflows": ("1.1", "1.2", "1.4", "1.5", "2.1", "6.2"),
    "assets": ("1.7", "1.9", "2.1"),
    "relinks": ("1.7", "1.10"),
    "dataset": ("1.10", "1.11"),
    "layers": ("1.11",),
    "camera": ("1.4", "1.14"),
    "exports": ("1.4", "1.5", "1.8", "1.14"),
    "controls": ("2.1", "2.3", "5.2", "6.3"),
    "contrast": ("5.2", "6.3"),
    "layout": ("5.3", "6.3"),
    "launch-standard": ("5.4", "W.3", "W.4"),
    "launch-offline": ("5.4", "W.3", "W.4"),
    "cache": ("3.9",),
    "navigation": ("1.4", "2.4"),
    "viewport": ("3.4", "4.1", "6.5"),
    "motion": ("3.4", "3.7"),
    "gizmo": ("3.4", "4.1", "4.2"),
    "terrain": ("3.6",),
    "memory": ("3.5",),
    "latency": ("6.7",),
}


def check_dialog(catalog, screen, dialog, ready):
    cards = {r["id"]: r["detail"] for r in screen}
    require(len(dialog) == len(catalog) and set(dialog) == {s["id"] for s in catalog},
            "Incomplete New project metadata")
    for row in catalog:
        description = dialog[row["id"]]
        summary = cards["preset-" + row["id"]]
        require(row["available"] is ready and row["description"] in description, "Wrong scene description")
        if ready:
            grid = row["grid"]
            require(grid and len(grid) == 2 and all(type(n) is int and n > 0 for n in grid), "No dimensions")
            label = " × ".join(map(str, grid))
        else:
            label = f'Download {row["downloadBytes"] / 2**20:.1f} MiB'
            require(row["reason"] and row["reason"] in description, "Missing download reason")
        require(label in description and label in summary, "Wrong starter dimensions or transfer size")


def assert_actions(data):
    ids = set()
    for item in data["actions"]:
        receipt = item["receipt"]
        token = receipt["requestId"]
        require(receipt["version"] == 1 and re.fullmatch(r"[a-f0-9-]{36}", token) and token not in ids,
                "Invalid or duplicate command receipt")
        ids.add(token)
        require(receipt["completedGroups"] == len(receipt["groups"]), "Invalid committed group count")
        index = receipt["failedIndex"]
        if index is not None:
            require(receipt["steps"][index]["status"] == receipt["status"]
                    and f"Step {index+1} ·" in item["view"], "Wrong failed step or displayed index")
        if receipt["stateVerified"]:
            state = item["after"] or {}
            for field, measured in (("sessionId", "id"), ("projectSequence", "sequence"), ("revision", "revision")):
                require(receipt[field] == state.get(measured), f"Incorrect {field} in terminal receipt")
        for confirmation in item["confirmations"]:
            require(confirmation["pending"]["requestId"] == token
                    and confirmation["pending"]["status"] == "awaiting_confirmation", "Unrelated confirmation")
    return len(ids)


def check_reorder(data, rows):
    """Compare settled controls and cross-check UI order against the persisted layer stack."""
    move = data["reordered"]
    before, after = move["before"], move["after"]
    require(len(before) >= 2 and len(set(before)) == len(before) and move["selected"] == before[-1]
            and after == before[:-2] + [before[-1], before[-2]], "Incorrect layer move")
    inventories = []
    for label, order in (("before reorder", before), ("after reorder", after)):
        matches = [r["rows"] for r in rows if r["label"] == label]
        require(len(matches) == 1, f"Missing or duplicated control list {label}")
        items = matches[0]
        require(any(r["id"] == "map.grid" and r["role"] == "button" and r["focusable"]
                    and not r["disabled"] for r in items), f"Missing rendered map grid {label}")
        actual = [r["layerId"] for r in items
                  if r.get("layerId") and r["id"] == "layer." + r["layerId"] + ".select"]
        require(actual == order[::-1], f"Wrong displayed layer order {label}")
        inventories.append(sorted(r["id"] for r in items))
    require(inventories[0] == inventories[1], "Different control identities across reorder")


def verify_route(name, folder, candidate):
    data = load(folder / "probe.json")
    require(data["passed"] is True and not data.get("diagnostic") and not data.get("error")
            and data["shellSha256"] == candidate["shellSha256"]
            and data["sourceFingerprint"] == candidate["sourceFingerprint"]
            and data["wheelSha256"] == candidate["engineWheelSha256"], f"Wrong or failed {name} candidate")
    actions = assert_actions(data)
    rows = data["observations"]
    if name == "replacements":
        expected = {"cancel", "save failed", "invalid target", "discard after concurrent edit", "discard", "save"}
        for route in ("new", "open", "restore", "starter"):
            actual = [r for r in rows if r.get("route") == route]
            require(len(actual) == 6 and {x["decision"] for x in actual} == expected,
                    f"Missing {route} choice or race")
        for route in ("menu", "palette"):
            require({r["key"] for r in rows if r.get("route") == route} == STARTERS, f"Incomplete presets {route}")
    elif name == "picker":
        ops = Counter(row["picker"]["operation"] for row in rows)
        require(ops["open"] >= 4 and ops["save"] >= 3 and ops["cancel"] >= 1, "Missing native picker interactions")
    elif name == "workflows":
        expected = set(itertools.product(SCENES, ("keyboard", "form", "client")))
        require({(o["scene"], o["lane"]) for o in rows} == expected and len(rows) == 6
                and all(o["total"] == o["distinct"] >= 100 and sum(o["families"].values()) == o["total"]
                        and {"edit-group", "barriers", "preflight", "unavailable"} <= o["families"].keys() for o in rows),
                "Missing distinct workflow results")
        records = [json.loads(line) for line in (folder / "workflows.ndjson").read_text("utf-8").splitlines()]
        require(len(records) == sum(row["total"] for row in rows), "Workflow trace count differs")
    elif name == "assets":
        for kind, route in itertools.product(("dem", "gltf", "hdri", "material"), ("palette", "picker")):
            tests = [r for r in rows if r.get("kind") == kind and r["route"] == route]
            require(sum("digest" in t and "undone" in t for t in tests) == 1
                    and len({t["bad"] for t in tests if t.get("bad") and t.get("reason")}) == 3
                    and (route != "picker" or any(t.get("cancelled") for t in tests)),
                    f"Insufficient {route} import checks for {kind}")
    elif name == "relinks":
        require(sum("linked" in r and "sha256" in r for r in rows) >= 5 and sum("rejected" in r for r in rows) >= 2
                and data["protected"], "Insufficient relink checks")
    elif name == "dataset":
        require(len(rows) == 2 and len({r["projectSha256"] for r in rows}) == 2
                and all(r["assets"] and r["inputs"] and r["layer"] for r in rows), "Incomplete dataset save or reopen")
    elif name == "layers":
        complete = set(itertools.product(("imagery", "vector", "polygon", "ramp", "graticule", "plate"),
                                         ("palette", "control")))
        actual = {(o["kind"], o["route"]) for o in rows if o.get("input") == "valid" and o.get("added")
                  and o.get("undone") and o.get("reopened") and o.get("sha256")}
        require(actual == complete and any(o.get("rejected") for o in rows), "Incomplete layer matrix")
    elif name == "camera":
        require({(r["name"], r["trigger"]) for r in rows if r.get("trigger") and r.get("displayed") and r.get("undo")}
                == set(itertools.product(SCENES, ("End", "palette"))) and sum("case" in r for r in rows) >= 2,
                "Missing camera route or competing pointer ownership")
    elif name == "exports":
        require({r["name"] for r in rows if r.get("type") == "cancellation"} == SCENES
                and sum("jobId" in r and "sidecarSha256" in r for r in rows) == 2
                and sum("created" in r for r in rows) >= 2 and data["files"], "Missing publication or cancellation")
    elif name == "controls":
        require(len(rows) >= 30 and sum(len(r["rows"]) for r in rows) >= 300 and data["totalSites"] >= 300
                and load(folder / "controls.json") == rows
                and data["totalSites"] == len({r["id"] for row in rows for r in row["rows"]})
                and all(not row["issues"] and len({r["id"] for r in row["rows"]}) == len(row["rows"]) for row in rows)
                and all(r.get("id") and r.get("role") and str(r.get("name") or "").strip()
                        for row in rows for r in row["rows"]),
                "Missing or ambiguous accessible controls")
        check_reorder(data, rows)
    elif name == "layout":
        layouts = load(folder / "layouts.json")
        require({r["label"] for r in rows} == set("launch open warning queue recovery timeline collapsed".split())
                and [r["completed"] for r in rows] == list(range(15, 106, 15))
                and len(layouts) == len({r["id"] for r in layouts}) == 105
                and all(not r["issues"] and not r["bad"] for r in layouts), "Missing zoom or responsive layout")
    elif name == "contrast":
        require(all(data["counts"][key] >= n for key, n in {"text": 600, "icon": 70, "focus": 5, "disabled": 18}.items())
                and len(rows) >= 21, "Missing text, button or indicator contrast coverage")
    elif name.startswith("launch-"):
        expected = {"fresh-launch", "new-modal", "recovery-first", "restored"}
        if name == "launch-standard":
            expected.update({"cancelled-launch", "cancelled-dialog", "transfer-completed", "new-cached-modal"})
        catalogs = [row for row in rows if "catalog" in row]
        require([row["fresh"] for row in catalogs] == ([True, False] if name == "launch-standard" else [True]),
                "Missing fresh or refreshed catalog")
        for item in catalogs:
            require(set(item["dialog"]) == STARTERS - {"empty"}, "Missing New project starter")
            check_dialog(item["catalog"], item["screen"], item["dialog"], name == "launch-offline" or not item["fresh"])
        require(expected <= {r.get("what") for r in rows} and {r["choice"] for r in rows if "choice" in r} == STARTERS,
                f"Missing launch, ready-only or recovery assertions for {name}")
    elif name == "cache":
        require({r["label"] for r in rows} == {"high-cold", "eco-cold", "eco-warm", "restored-high"}
                and all(r["latencyMs"] > 0 and r["pid"] > 0 for r in rows) and data["memory"],
                "Missing service or cache measurements")
    else:
        verify_viewport_route(name, folder, data)
    return dict(name=name, probeSha256=sha256_file(folder / "probe.json"), actions=actions, observations=len(rows),
                rows=ROUTES[name], passed=True)


def check_pick(r, plane):
    f, p = r["shown"], r["mark"]
    css, size, point = f["css"], f["size"], r["point"]
    xy = [math.floor((point[axis] - css[axis]) * (size[dim] / css[dim]))
          for axis, dim in (("x", "width"), ("y", "height"))]
    require(p["pixel"] == xy and all(0 <= n < size[dim] for n, dim in zip(xy, ("width", "height")))
            and p["generation"] == f["generation"] and p["revision"] == f["revision"]
            and r["dpr"] == f["dpr"] and f["renderer"] == r["backend"]
            and p["object"] == plane["id"] and r["selection"] == [plane["id"]]
            and abs(p["elevation"] - 2013.25) < .001 and p["distance"] > 0 and r["cursor"] == "2,013 m",
            "Displayed pixels, plane, readout and selection do not agree")
    if r["backend"] == "compatibility":
        end = r["release"]
        require(end["pick"] == p and end["shown"] == f and end["pickMs"] <= end["ms"],
                "Pick was not tied to the frame at pointer release")


def check_refusals(gpu, cpu):
    def targets(rows):
        return [(r["w"], r["h"], r.get("viewport")) for r in rows]

    require(targets(gpu) == [(720, 662, [1366, 768])] and targets(cpu) == [
        (634, 614, [1280, 720]), (720, 662, [1366, 768]),
        (360, 331, [1366, 768]), (180, 165, [1366, 768])],
        "Allocation fault hit an old frame or missed a recovery step")


def verify_viewport_route(name, folder, data):
    rows = data["observations"]
    if name == "viewport":
        picks = [r for r in rows if "mark" in r]
        raw = [json.loads(line) for line in (folder / "observations.ndjson").read_text("utf-8").splitlines()]
        require(len(picks) == data["picks"] == 192 and picks == raw, "Missing picks or trace mismatch")
        for r in picks:
            check_pick(r, data["plane"])
        expected = set()
        for tier, mode in itertools.product(TIERS | {"auto"}, ("solid", "material")):
            loss = "resize-loss-" + tier + "-" + mode
            for backend in BACKENDS:
                for w, h in ((1024, 640), (1440, 900), (1920, 1080)):
                    for dpr in SCALES:
                        expected.add((tier, "mode." + mode, backend, dpr, f"{mode}-{w}-{h}-{dpr}"))
                    expected.add((tier, "mode." + mode, backend, 2, f"after-drag-{w}"))
                suffix = "-retry" if backend == "webgpu" else "-fallback"
                expected.add((tier, "mode." + mode, backend, 1.25, loss + suffix))
        require({(r["tier"], r["mode"], r["backend"], r["dpr"], r["label"]) for r in picks} == expected,
                "Incomplete DPR or renderer transitions")
        events = load(folder / "device.json")
        recovered = [r["id"] for r in rows if "recoveredDevice" in r and r["previous"] < r["recoveredDevice"]]
        require(len(set(recovered)) == 6 and events["rejections"] >= 6 and len(events["losses"]) >= 6,
                "Missing device losses, failed resets or successful retries")
    elif name == "navigation":
        commands = [r for r in rows if "pose" in r]
        trace = [json.loads(line) for line in (folder / "navigation.ndjson").read_text("utf-8").splitlines()]
        require(trace == commands and data["transformedSource"], "Incomplete camera trace")
        for backend in BACKENDS:
            cases = [r for r in commands if r["backend"] == backend]
            require(len(cases) >= 35 and all(r["shown"]["renderer"] == backend for r in cases),
                    f"Insufficient camera actions on {backend}")
            by_action = {r["action"]: r for r in cases}
            for i, d in enumerate("n ne e se s sw w nw".split()):
                item = by_action["cam snap " + d]
                require(abs((item["pose"]["bearing"] - i * 45 + 180) % 360 - 180) < .001
                        and item["compass"].startswith(f"Bearing {i * 45} degrees."), f"Invalid {d} compass")
            for op in ("cam fit", "camera-fit"):
                points = [r for r in rows if "corners" in r and r["backend"] == backend and r["action"] == op]
                require(len(points) == 1 and len(points[0]["corners"]) == 8
                        and points[0]["hidden"] != points[0]["mesh"]
                        and all(p["depth"] > 0 and max(map(abs, p["uv"])) < 1 for p in points[0]["corners"]),
                        f"Invalid projected corners for {op}")
            require({r["tier"] for r in rows if "displayed" in r and r["backend"] == backend
                     and abs(r["displayed"]["bearing"] - r["bearing"]) < .001} == TIERS,
                    "Camera lost on tier change")
    elif name == "terrain":
        local, loss, remote = rows
        require(local["name"] == "retire-local-and-imagery" and local["before"] == local["after"]
                and local["current"]["camera"] == local["eco"]["camera"]
                and loss["name"] == "pending-imagery-loss" and loss["fallback"]["renderer"] == "compatibility"
                and loss["retried"]["renderer"] == "webgpu" and loss["disposed"] and loss["loaded"]
                and all(max(d["width"], d["height"]) <= 1024 for d in loss["loaded"]),
                "Local or delayed imagery was not retired cleanly")
        trace = load(folder / "requests.json")
        require(sum(bool(r.get("held")) for r in trace) >= 3
                and all(r["ok"] and r["delivered"] >= r["completed"] > 0 for r in trace)
                and remote["name"] == "remote-ladder" and any(r["status"] == 206 for r in data["ranges"])
                and {r["resolution"] for r in remote["requests"]} == {64, 96, 160, 256},
                "Remote or delayed reply checks are incomplete")
        for tier, renderer in itertools.product(TIERS, BACKENDS):
            entries = [r for r in remote["cases"] if r["tier"] == tier and r["renderer"] == renderer]
            sizes = [64, 96, 160, 64] if tier == "eco" else [96, 160, 256, 96]
            require([r["size"] for r in entries] == sizes and [r["distance"] for r in entries] == [19, 8, 4, 19]
                    and entries[-1]["incrementalRequests"] == 0
                    and all(r["f"]["grids"] and all(g["resolution"] == r["size"] for g in r["f"]["grids"])
                            for r in entries), f"Invalid preview grid for {renderer} at {tier}")
    elif name == "memory":
        border = data["boundary"]
        require([v["offset"] for v in border["evidence"]] == [-1, 0, 1]
                and [v["result"]["ok"] for v in border["evidence"]] == [True, True, False]
                and [v["attempt"] for v in border["refusals"]] == [0, 1, 2], "Invalid allocation boundary")
        measured = {r["id"]: r["mark"]["detail"] for r in rows if "id" in r and "mark" in r}
        require(set(measured) == {"gpu-1024", "gpu-1440", "gpu-1920", "gpu-3840", "gpu-refusal",
                                  "cpu-full", "cpu-refusal", "cpu-retry", "gpu-restart"}
                and all(0 < m["reserved"] <= m["limit"] == 384 * 1024**2 for m in measured.values())
                and all(measured[s + "-refusal"]["attempt"] == 1 for s in ("gpu", "cpu")),
                "Missing allocation, reduction or retry measurements")
        for r in rows:
            if "shown" in r:
                check_pick(r, data["plane"])
        device, host = load(folder / "device.json"), load(folder / "host.json")
        check_refusals(device["textureFaults"], load(folder / "events.json")["refusals"])
        require(any(r.get("id") == "exhausted" and r["notice"] and not r["error"].get("size") for r in rows)
                and sum("shown" in r for r in rows) == len(measured)
                and not device["unclassified"] and device["peak"] == data["memory"]["apiPeakBytes"] > 0
                and not host["errors"] and host["samples"] and data["memory"]["privateCoverage"]
                and data["memory"]["gpuCoverage"], "Absent allocation or process coverage")
    elif name == "gizmo":
        require(len(rows) == 24 and len({(r["tier"], r["dpr"]) for r in rows if "first" in r}) == 8
                and {(r["renderer"], r["tier"], r["dpr"]) for r in rows if "active" in r and r["active"]["captured"]}
                == set(itertools.product(BACKENDS, TIERS, SCALES)), "Missing synchronous pick or transform")
        costs = load(folder / "raster-costs.json")
        require(data["costs"]["frames"] == len(costs["costs"]) >= 24 and data["costs"]["picks"] == len(costs["picks"]) >= 24,
                "Missing raster timing trace")
    elif name == "motion":
        require({(r["backend"], r["tier"], r["kind"]) for r in rows if "settles" in r}
                == set(itertools.product(BACKENDS, TIERS, ("wheel", "drag", "lost", "cancel", "blur", "fly"))),
                "Missing gesture or settle assertion")
    elif name == "latency":
        from f01_performance import latency
        latency(folder, {**data, "engineWheelSha256": data["wheelSha256"]})
    else:
        raise ValueError(f"No acceptance rules for {name}")
