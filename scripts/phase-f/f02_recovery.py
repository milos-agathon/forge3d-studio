"""Independently check the project files left by the two rollback recoveries."""
from __future__ import annotations

from pathlib import Path, PureWindowsPath

from phase_f_common import REPO, load, sha256_file


def check_recovery_files(directory: Path, seed: dict, rehearsal: dict, steps: dict) -> dict:
    """Only read known paths in the retained receipt. Guest path strings are labels."""
    root = directory.resolve()
    fixtures = REPO / "docs/vp18-fixtures"
    original = load(fixtures / "A.studio3d")
    project_id = original["id"]
    objects = [item["id"] for item in original["scene"]["objects"]]
    files = seed["files"]
    snapshot = seed["snapshot"]
    copy = steps["saved-copy"]
    crash = steps["crashed"]
    rendered = steps["rendered"]
    hashes = {}

    def require(condition, message):
        if not condition:
            raise ValueError(message)

    def read_retained(name, expected):
        path = root / name
        require(path.resolve() == path and path.is_file() and sha256_file(path) == expected,
                f"Missing or changed rollback file {name}")
        hashes[name] = expected
        return load(path)

    def project(value, exposure, *, edited=False):
        settings = value["render"]
        require(value["id"] == project_id and value["schemaVersion"] == seed["candidateSchemaVersion"]
                and [item["id"] for item in value["scene"]["objects"]] == objects,
                "Rollback changed the project, schema or scene objects")
        require(settings["exposure"] == exposure, "Rollback lost a saved or unsaved edit")
        size = (settings["width"], settings["height"])
        if edited:
            require(size == (rendered["width"], rendered["height"]), "The saved copy and render differ in size")
        return size

    def recovery(envelope, snapshot_id, source_path, restored, exposure, *, edited=False):
        require(envelope["kind"] == "studio3d.autosave"
                and snapshot_id == f'{envelope["writtenUnixMs"]}-{project_id}.autosave'
                and PureWindowsPath(envelope["sourcePath"]) == PureWindowsPath(source_path),
                "Wrong recovery snapshot identity or source project")
        require(project(envelope["project"], exposure, edited=edited) == project(restored, exposure, edited=edited),
                "Restored project dimensions differ from its autosave")

    require(seed["projectId"] == snapshot["projectId"] == project_id
            and seed["savedExposure"] == steps["opened-candidate-project"]["exposure"] == 0.61
            and seed["unsavedExposure"] == 0.73 and steps["edited"]["exposure"] == 0.44,
            "Unexpected rollback edit sequence")
    require(files == rehearsal["hashesBefore"] and rehearsal["changedFixtures"] == [],
            "The pre-launch files differ from the original fixtures or a change was reported")
    saved_name = "rollback-project.studio3d"
    copy_name = "rollback-project-copy.studio3d"
    saved_path = snapshot["sourcePath"]
    require(PureWindowsPath(saved_path).name == saved_name
            and PureWindowsPath(copy["path"]) == PureWindowsPath(saved_path).with_name(copy_name)
            and PureWindowsPath(snapshot["path"]).name == snapshot["id"]
            and crash["snapshot"] != snapshot["id"] and crash["terminated"] == "forge3d-studio-shell.exe",
            "Wrong saved project, copy or crash target")
    require(len(files) == 6 and len(rehearsal["durableHashesAfter"]) == 5,
            "Unexpected number of retained rollback hashes")
    for name in ("A.studio3d", "west.tif", "east.tif", "survey.geojson"):
        paths = [k for k in files if PureWindowsPath(k) == PureWindowsPath(saved_path).with_name(name)]
        require(len(paths) == 1 and files[paths[0]] == sha256_file(fixtures / name),
                f"Unexpected rollback input {name}")
    saved = read_retained(f"rehearse/{saved_name}", files[saved_path])
    copied = read_retained(f"rehearse/{copy_name}", copy["sha256"])
    require(copied["schemaVersion"] == copy["schemaVersion"], "Wrong saved-copy schema")
    project(saved, 0.61)
    project(copied, 0.44, edited=True)
    recovery(read_retained("seed/candidate.autosave", files[snapshot["path"]]),
             snapshot["id"], saved_path,
             read_retained("rehearse/candidate-restored.json", steps["restored-candidate-autosave"]["projectSha256"]),
             0.73)
    recovery(read_retained("rehearse/crash.autosave", crash["sha256"]),
             crash["snapshot"], copy["path"],
             read_retained("rehearse/crash-restored.json", steps["recovered"]["projectSha256"]),
             0.88, edited=True)
    return dict(projectId=project_id, retainedSha256=hashes, objects=len(objects),
                saved=0.61, restoredFromUpgrade=0.73, editedCopy=0.44, restoredAfterCrash=0.88)
