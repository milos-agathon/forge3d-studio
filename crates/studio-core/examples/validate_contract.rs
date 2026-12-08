use std::collections::BTreeMap;
use std::env;
use std::fs;
use std::path::{Path, PathBuf};

use studio_core::renderer_contract::{validate_json_str, ValidationDecision};

fn collect_json_files(path: &Path, out: &mut Vec<PathBuf>) {
    if path.is_file() {
        if path.extension().and_then(|e| e.to_str()) == Some("json") {
            out.push(path.to_path_buf());
        }
        return;
    }
    if let Ok(entries) = fs::read_dir(path) {
        let mut children: Vec<PathBuf> = entries.flatten().map(|e| e.path()).collect();
        children.sort();
        for child in children {
            collect_json_files(&child, out);
        }
    }
}

fn main() {
    let args: Vec<String> = env::args().skip(1).collect();
    if args.is_empty() {
        eprintln!("Usage: validate_contract <path> [<path> ...]");
        std::process::exit(2);
    }
    let mut files = Vec::new();
    for arg in &args {
        collect_json_files(Path::new(arg), &mut files);
    }
    files.sort();
    let mut results: BTreeMap<String, ValidationDecision> = BTreeMap::new();
    for file in files {
        let key = file.to_string_lossy().replace('\\', "/");
        let decision = match fs::read_to_string(&file) {
            Ok(raw) => validate_json_str(&raw),
            Err(_) => ValidationDecision {
                valid: false,
                rule_codes: vec!["INVALID_JSON".to_owned()],
                expanded_capabilities: Vec::new(),
            },
        };
        results.insert(key, decision);
    }
    println!(
        "{}",
        serde_json::to_string_pretty(&results).expect("serialize results")
    );
}
