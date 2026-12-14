"""Replay the exact PR 369 cases alongside the pinned historical fixture suite.

Read Git objects, never the active Python checkout. Only the LFS object comes
from a working copy and its digest and byte length must match the Git pointer.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import zipfile

from checks import read, require, sha, write

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "phase-e"))
from e01_matrix import CANDIDATE_CLEAN_ENV_PY, C07_NATIVE_SHA256, EXPECTED_WHEELS, run_cmd
from e01_inventory import parse_junit_xml

MANIFEST = Path(__file__).with_name("merged-contracts.json")


def materialize(repo, root, inputs):
    def git(*args):
        return subprocess.check_output(["git", "-C", repo, *args])

    commit = inputs["source"]
    require(git("rev-parse", commit + "^{commit}").decode().strip() == commit, "Missing merge revision")
    for name, digest in inputs["files"].items():
        target = root / name
        require(target.resolve().is_relative_to(root), "Bad fixture path")
        target.parent.mkdir(parents=True, exist_ok=True)
        blob = git("cat-file", "blob", f"{commit}:{name}")
        if blob.startswith(b"version https://git-lfs"):
            lines = blob.decode().splitlines()
            require(lines[1] == f"oid sha256:{digest}", "Wrong LFS pointer")
            shutil.copyfile(repo / name, target)
            require(lines[2] == f"size {target.stat().st_size}", "Wrong LFS fixture size")
        else:
            target.write_bytes(blob)
        require(sha(target) == digest, f"Bad fixture {name}")


def verify_install(py, wheel, digest, report):
    require(sha(wheel) == digest, "Changed engine wheel")
    exe, package, native = map(Path, json.loads(report["stdoutTail"].splitlines()[-1]))
    require(exe.samefile(py) and package.resolve().is_relative_to(py.parents[1])
            and native.resolve().is_relative_to(py.parents[1]) and sha(native) == C07_NATIVE_SHA256,
            "Installed interpreter or module mismatch")
    modules = {}
    with zipfile.ZipFile(wheel) as archive:
        for name in archive.namelist():
            if name.startswith("forge3d/") and name.endswith((".py", ".pyd")):
                installed = package.parent.parent / name
                require(installed.resolve().is_relative_to(package.parent.resolve()), "Wrong package root")
                expected = hashlib.sha256(archive.read(name)).hexdigest()
                require(sha(installed) == expected, f"Installed module differs from wheel: {name}")
                modules[name] = expected
    require("forge3d/__init__.py" in modules and "forge3d/_forge3d.pyd" in modules, "Incomplete wheel")
    return {"executable": str(exe), "executableSha256": sha(exe), "package": str(package),
            "native": str(native), "modules": modules}


def run(repo, out):
    inputs = read(MANIFEST)
    out.mkdir(parents=True, exist_ok=True)
    root = out / "source"
    root.mkdir()
    materialize(repo, root, inputs)
    wheel, digest = EXPECTED_WHEELS["c07-candidate"]
    py = CANDIDATE_CLEAN_ENV_PY
    env = dict(os.environ, FORGE3D_NO_BOOTSTRAP="1", PYTHONDONTWRITEBYTECODE="1",
               PYTHONNOUSERSITE="1", FORGE3D_TEST_INSTALLED_WHEEL="1", FORGE3D_TESSELLA_REQUIRED_GPU="1",
               FORGE3D_PHASE_C_EVIDENCE=str(out / "evidence"))
    for name in ("PYTHONPATH", "FORGE3D_VERIFY_WHEEL", "FORGE3D_STUDIO_PYTHON", "FORGE3D_STUDIO_C07_TEST_SOURCE"):
        env.pop(name, None)
    ledger = dict(source=inputs["source"], files=inputs["files"], wheelSha256=digest, commands=[], passed=False)
    report = out / "merged.json"

    def call(name, *args):
        result = run_cmd([str(py), *args], env=env, cwd=root, log_path=out / f"{name}.log", timeout=3600)
        ledger["commands"].append(result)
        write(report, ledger)
        require(result["passed"], f"{name} failed, see {result['log']}")
        return result

    probe = ("import json,sys,forge3d,forge3d._forge3d as native; "
             "print(json.dumps([sys.executable,forge3d.__file__,native.__file__]))")
    ledger["before"] = verify_install(py, wheel, digest, call("before", "-c", probe))
    xml = out / "contracts.xml"
    targets = sorted({case.split("::")[0] for case in inputs["ids"]})
    call("contracts", "-m", "pytest", "-q", "-rA", "-p", "no:cacheprovider",
         f"--junitxml={xml}", f"--basetemp={out / 'tmp'}", *targets)
    ledger["after"] = verify_install(py, wheel, digest, call("after", "-c", probe))
    require(ledger["before"] == ledger["after"], "Changed installed engine")
    require(all(sha(root / p) == h for p, h in inputs["files"].items()), "Changed test fixture")
    call("zero-skips", "scripts/assert_junit_zero_skips.py", str(xml))
    junit = parse_junit_xml(xml)
    require(len(set(inputs["ids"])) == 177 and sorted(junit["collectedIds"]) == inputs["ids"]
            and junit["passed"] == junit["collected"] == 177, "Coverage change in the merged contract tests")
    ledger.update(passed=True, junit=junit, junitSha256=sha(xml))
    write(report, ledger)
    print("PR 369 verified, 177 of 177 contract cases passed", digest)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("out", type=Path)
    parser.add_argument("--repo", type=Path, default=Path(os.environ.get("FORGE3D_ENGINE_REPO", r"D:\forge3d")))
    args = parser.parse_args()
    run(args.repo, args.out.resolve())
