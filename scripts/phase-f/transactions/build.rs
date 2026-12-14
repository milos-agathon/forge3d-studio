fn main() {
    let path = "../../../crates/studio-core/tests/performance.rs";
    println!("cargo:rerun-if-changed={path}");
    let src = std::fs::read_to_string(path).unwrap();
    let fixture = &src[src.find("use studio_core::").unwrap()..src.find("#[test]").unwrap()];
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").unwrap());
    std::fs::write(
        out.join("fixture.rs"),
        fixture.replace("fn large_project(", "pub(super) fn large_project("),
    )
    .unwrap();
}
