//! Locks every golden valid and malformed fixture under
//! `contracts/renderer-contract/v1/fixtures/` through the Rust contract reader.

use std::fs;
use std::path::{Path, PathBuf};

use studio_core::renderer_contract::validate_json_str;

fn collect_json(dir: &Path, out: &mut Vec<PathBuf>) {
    let mut entries: Vec<PathBuf> = fs::read_dir(dir)
        .expect("read fixture directory")
        .flatten()
        .map(|e| e.path())
        .collect();
    entries.sort();
    for path in entries {
        if path.is_dir() {
            collect_json(&path, out);
        } else if path.extension().and_then(|e| e.to_str()) == Some("json") {
            out.push(path);
        }
    }
}

#[test]
fn all_golden_valid_and_malformed_contract_fixtures_match_expected_decisions() {
    let repo_root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(Path::parent)
        .expect("repo root");
    let fixtures_root = repo_root.join("contracts/renderer-contract/v1/fixtures");
    let mut valid_files = Vec::new();
    let mut malformed_files = Vec::new();
    collect_json(&fixtures_root.join("valid"), &mut valid_files);
    collect_json(&fixtures_root.join("malformed"), &mut malformed_files);

    assert!(
        valid_files.len() >= 35,
        "expected comprehensive golden valid fixtures, found {}",
        valid_files.len()
    );
    assert!(
        malformed_files.len() >= 20,
        "expected comprehensive malformed fixtures, found {}",
        malformed_files.len()
    );

    for path in &valid_files {
        let raw = fs::read_to_string(path).expect("read valid fixture");
        let decision = validate_json_str(&raw);
        assert!(
            decision.valid,
            "valid fixture {} was rejected with {:?}",
            path.display(),
            decision.rule_codes
        );
    }

    for path in &malformed_files {
        let raw = fs::read_to_string(path).expect("read malformed fixture");
        let decision = validate_json_str(&raw);
        assert!(
            !decision.valid && !decision.rule_codes.is_empty(),
            "malformed fixture {} was unexpectedly accepted",
            path.display()
        );
    }
}
