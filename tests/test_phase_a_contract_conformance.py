"""Phase A04 conformance test: verifies Python & Rust schema readers agree on all fixtures."""

from __future__ import annotations

import importlib.util
import json
import sys

import pytest
import subprocess
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
CONTRACT_DIR = REPO / "contracts" / "renderer-contract" / "v1"
FIXTURES_DIR = CONTRACT_DIR / "fixtures"


def _load_python_validator():
    spec = importlib.util.spec_from_file_location(
        "renderer_contract_python_validator",
        CONTRACT_DIR / "python_validator.py",
    )
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def test_preview_features_require_the_same_planes_as_the_service():
    reader = _load_python_validator()
    base = json.loads((FIXTURES_DIR / "valid/features/09_plate.request.json").read_bytes())
    base.pop("expectedCapabilities")
    base.update(kind="preview", output=None, availableCapabilities=["render.terrain_still"])
    base["quality"]["mode"] = "preview"
    depth = reader.validate_document(base)
    assert depth["ruleCodes"] == ["INSUFFICIENT_CAPABILITIES"]
    assert depth["expandedCapabilities"] == ["aov.depth", "frame.in_memory_aov", "render.terrain_still"]
    base["cartography"][0]["visible"] = False
    assert reader.validate_document(base)["valid"]

    for plane in ("depth", "normal", "albedo"):
        base["quality"]["aov"][plane] = True
        explicit = reader.validate_document(base)
        assert explicit["ruleCodes"] == ["INSUFFICIENT_CAPABILITIES"]
        assert explicit["expandedCapabilities"] == [f"aov.{plane}", "frame.in_memory_aov", "render.terrain_still"]
        base["quality"]["aov"][plane] = False

    base["quality"]["denoise"] = True
    base["availableCapabilities"].append("denoise.oidn_runtime")
    denoise = reader.validate_document(base)
    assert denoise["ruleCodes"] == ["INSUFFICIENT_CAPABILITIES"]
    assert denoise["expandedCapabilities"] == [
        "aov.albedo", "aov.depth", "aov.normal", "denoise.oidn_runtime",
        "frame.in_memory_aov", "render.terrain_still",
    ]
    base["availableCapabilities"] = denoise["expandedCapabilities"]
    assert reader.validate_document(base)["valid"]
    base["quality"]["mode"] = "final"
    assert reader.validate_document(base)["valid"]
    base["output"] = "export.png"
    assert reader.validate_document(base)["ruleCodes"] == ["INVALID_OUTPUT"]
    base["kind"] = "still"
    assert reader.validate_document(base)["valid"]
    base["quality"]["mode"] = "preview"
    assert reader.validate_document(base)["ruleCodes"] == ["INVALID_QUALITY"]


def test_python_and_rust_contract_readers_agree_on_every_fixture():
    validator = _load_python_validator()
    py_decisions = {}
    for path in sorted(FIXTURES_DIR.rglob("*.json")):
        rel = path.relative_to(FIXTURES_DIR).as_posix()
        py_decisions[rel] = validator.validate_file(path)

    sys.path.insert(0, str(REPO / "scripts" / "phase-a"))
    import a04_conformance as suite
    assert set(py_decisions) == set(suite.build_all_fixtures())
    assert sum(key.startswith("valid/") for key in py_decisions) >= 46
    assert sum(key.startswith("malformed/") for key in py_decisions) >= 72

    proc = subprocess.run(
        [
            "cargo",
            "run",
            "--locked",
            "-q",
            "-p",
            "studio-core",
            "--example",
            "validate_contract",
            "--",
            str(FIXTURES_DIR),
        ],
        cwd=str(REPO),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        check=True,
    )
    raw_rust = json.loads(proc.stdout)
    root_posix = FIXTURES_DIR.resolve().as_posix().rstrip("/")
    rust_decisions = {}
    for k, v in raw_rust.items():
        kp = Path(k).resolve().as_posix()
        rel = kp[len(root_posix) + 1 :] if kp.startswith(root_posix + "/") else k.replace("\\", "/")
        rust_decisions[rel] = v

    assert set(py_decisions.keys()) == set(rust_decisions.keys())
    for rel, py_dec in py_decisions.items():
        assert py_dec == rust_decisions[rel], f"Reader mismatch on {rel}: py={py_dec} vs rs={rust_decisions[rel]}"
        expected_valid = rel.startswith("valid/")
        assert py_dec["valid"] is expected_valid, f"Unexpected validity on {rel}: {py_dec}"


def test_each_schema_field_is_checked_even_when_it_is_optional():
    sys.path.insert(0, str(REPO / "scripts" / "phase-a"))
    import a04_conformance as suite
    validator = _load_python_validator()
    schema = json.loads((CONTRACT_DIR / "schema.json").read_text())
    cases = suite.field_cases(suite.build_all_fixtures(), schema)
    assert len(cases) == sum(
        len(desc["properties"]) + len(desc["required"]) + int(not desc["additionalProperties"])
        for desc in schema["$defs"].values() if "properties" in desc)
    assert [name for name, doc in cases.items() if validator.validate_document(doc)["valid"]] == []
    # A bad font size on a plate is already a wrong-layer error. Exercise
    # each option on an actual owner to test the field's own type instead.
    stack = suite.build_all_fixtures()["valid/features/09c_layer_stack.request.json"]["cartography"]
    for key, document in cases.items():
        if key.startswith("CartographyLayerRequest.") and key.endswith(".type.json"):
            field = key.split(".")[1]
            layer = next(layer for layer in document["cartography"] if layer.get(field) == {})
            if field not in {"id", "type", "visible", "name"}:
                assert any(field in item and item["type"] == layer["type"] for item in stack), key


@pytest.mark.parametrize("change", ["none", "version", "feature", "identity", "missingDepth", "publication",
                                     "wrongDimensions", "mesh", "oidnOnly", "noError", "unknownCapability"])
def test_contract_binds_the_feature_matrix_to_real_request_reply_and_failure_triples(change):
    sys.path.insert(0, str(REPO / "scripts" / "phase-a"))
    import a04_conformance as suite

    documents = suite.build_all_fixtures()
    matrix = json.loads((CONTRACT_DIR / "capability-matrix.json").read_text())
    schema = json.loads((CONTRACT_DIR / "schema.json").read_text())
    if change == "version":
        matrix["contractVersion"] = "0.9"
    elif change == "feature":
        matrix["features"].pop()
    elif change == "identity":
        documents["valid/features/01_ordinary_still.reply.ok.json"]["requestId"] = "other"
    elif change == "missingDepth":
        documents["valid/features/09_plate.reply.ok.json"]["planes"].pop(1)
    elif change == "publication":
        documents["valid/features/01_ordinary_still.reply.error.json"]["publishedFiles"] = ["still.png"]
    elif change == "wrongDimensions":
        documents["valid/features/01_ordinary_still.reply.ok.json"]["width"] = 4096
    elif change == "mesh":
        documents["valid/features/02_mesh.reply.ok.json"]["meshReport"]["renderedIds"] = []
    elif change == "oidnOnly":
        matrix["features"][7]["expandedCapabilities"] = ["denoise.oidn_runtime"]
    elif change == "noError":
        documents["valid/features/10_keyed_frame.reply.error.json"]["error"] = None
    elif change == "unknownCapability":
        del matrix["capabilities"]["io.write_hdr"]
    if change == "none":
        assert len(suite.audit_features(documents, matrix, schema)) == 10
    else:
        with pytest.raises(ValueError):
            suite.audit_features(documents, matrix, schema)
