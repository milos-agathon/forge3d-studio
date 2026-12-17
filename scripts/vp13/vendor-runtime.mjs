// --reconstruct <directory> [runtime-worktree] exports and patches the pinned source.
// Build WASM in the export. Prepare the TypeScript and static assets in the runtime worktree.
// --from-clean <directory> [runtime-worktree] packages the clean WASM build.
import { runtimeTar } from "../runtime-archive.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sha256 } from "../vp03/identity.mjs";
import { runtimePatch } from "./runtime-patch.mjs";

const studio = fileURLToPath(new URL("../../", import.meta.url));
const [mode, checkoutPath, sourcePath] = process.argv.slice(2);
assert.ok(checkoutPath && ["--reconstruct", "--from-clean"].includes(mode),
  "Usage: vendor-runtime.mjs (--reconstruct | --from-clean) <directory> [runtime-worktree]");
const checkout = resolve(checkoutPath);
const source = resolve(sourcePath ?? join(studio, "../vp13-runtime"));
assert.notEqual(checkout, source, "Use a separate Git export for the reproducible WASM build");
const crate = join(source, "crates/forge3d-web");
const vendor = join(studio, "vendor/forge3d-web");
const provenanceFile = join(vendor, "provenance.json");
const provenance = JSON.parse(await readFile(provenanceFile, "utf8"));
const baseName = "forge3d-web-d6459a26-studio.tgz";
const nextName = "forge3d-web-d6459a26-vp13-studio.tgz";
const git = (...args) => execFileSync("git", args, { cwd: source, maxBuffer: 64 * 1024 * 1024 });
assert.equal(git("rev-parse", "HEAD").toString().trim(), provenance.commit);
assert.equal(git("rev-parse", "HEAD^{tree}").toString().trim(), provenance.tree);
const patch = runtimePatch(source);
assert.ok(patch.length > 0, "Expected the VP-13 runtime source changes");
const dir = await mkdtemp(join(tmpdir(), "vp13-vendor-"));
const autocrlf = provenance.sourceCheckout?.coreAutocrlf ?? (process.platform === "win32");
const checkoutConfig = ["-c", `core.autocrlf=${autocrlf}`];
const apply = (...args) => execFileSync("git", [...checkoutConfig, "apply", ...args, "-"], {
  cwd: checkout, input: patch, env: { ...process.env, GIT_CEILING_DIRECTORIES: dirname(checkout) },
});
if (mode === "--reconstruct") {
  await mkdir(checkout);
  const base = join(dir, "base.tar");
  git(...checkoutConfig, "archive", "--format=tar", `--output=${base}`, provenance.commit);
  execFileSync(runtimeTar, ["-xf", base, "-C", checkout]);
  await unlink(base);
  apply("--check");
  apply();
  console.log(sha256(patch), checkout);
  process.exit(0);
}

apply("--reverse", "--check");
const lockText = input => input.toString().replaceAll("\r\n", "\n");
assert.equal(lockText(await readFile(join(checkout, "Cargo.lock"))), lockText(git("show", "HEAD:Cargo.lock")));
const rebuiltPkg = join(checkout, "crates/forge3d-web/pkg");
const baseline = execFileSync("git", ["show", `b36e0a46:vendor/forge3d-web/${baseName}`],
  { cwd: studio, maxBuffer: 64 * 1024 * 1024 });
const baseSha = sha256(baseline);
assert.equal(baseSha, provenance.baseStudioArchiveSha256 ?? provenance.sha256);
const baseArchive = join(dir, baseName);
await writeFile(baseArchive, baseline);
execFileSync(runtimeTar, ["-xf", baseArchive, "-C", dir, ...["package.json", "README.md", "LICENSE", "LICENSE-APACHE", "assets"].map(file => `package/${file}`)]);
const staged = join(dir, "package");
await mkdir(join(staged, "assets/three"), { recursive: true });
await cp(join(checkout, "crates/forge3d-web/assets/three/LICENSE"), join(staged, "assets/three/LICENSE"));
await cp(join(crate, "dist"), join(staged, "dist"), { recursive: true });
await cp(join(crate, "types"), join(staged, "types"), { recursive: true });
for (const file of ["forge3d_web.js", "forge3d_web_bg.wasm"]) {
  await cp(join(rebuiltPkg, file), join(staged, "dist", file));
}
const types = await readFile(join(staged, "types/index.d.ts"), "utf8");
assert.match(types, /interface MaterialInput extends MaterialSurfaceOptions/);
const wasm = await readFile(join(staged, "dist/forge3d_web_bg.wasm"));
assert.equal(sha256(wasm), sha256(await readFile(join(rebuiltPkg, "forge3d_web_bg.wasm"))));
const archive = join(vendor, nextName);
execFileSync(runtimeTar, ["-czf", archive, "-C", dir, "package"]);
const archiveBytes = await readFile(archive);
await writeFile(join(vendor, "vp13-materials.patch"), patch);
const version = (command, args) => execFileSync(command, args, { encoding: "utf8" }).trim();
const updated = { ...provenance, baseStudioArchiveSha256: baseSha, patchSha256: sha256(patch),
  sha256: sha256(archiveBytes),
  wasmSha256: sha256(wasm),
  sourceCheckout: { coreAutocrlf: autocrlf },
  toolchain: { rustc: version("rustc", ["--version"]), cargo: version("cargo", ["--version"]),
    node: process.version, wasmPack: "0.15.0",
    typescript: JSON.parse(await readFile(join(crate, "node_modules/typescript/package.json"), "utf8")).version } };
await writeFile(provenanceFile, JSON.stringify(updated, null, 2) + "\n");
const manifestFile = join(studio, "package.json");
const manifest = await readFile(manifestFile, "utf8");
assert.ok(manifest.includes(baseName) || manifest.includes(nextName));
await writeFile(manifestFile, manifest.replace(baseName, nextName));
const lockFile = join(studio, "package-lock.json");
const lock = JSON.parse(await readFile(lockFile, "utf8"));
const specifier = `file:vendor/forge3d-web/${nextName}`;
lock.packages[""].dependencies["@forge3d/web"] = specifier;
Object.assign(lock.packages["node_modules/@forge3d/web"], {
  resolved: specifier,
  integrity: `sha512-${createHash("sha512").update(archiveBytes).digest("base64")}`,
});
await writeFile(lockFile, JSON.stringify(lock, null, 2) + "\n");
console.log(updated.sha256, archive);
