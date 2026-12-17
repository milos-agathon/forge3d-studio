import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";

export async function sha256File(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

export function verifyEmbeddedFrontend(shell, dir, fileHashes) {
  const { files, index } = JSON.parse(execFileSync(resolve(shell), ["--embedded-frontend-manifest"], {
    encoding: "utf8", windowsHide: true, timeout: 120_000,
  }));
  const expected = Object.fromEntries(Object.entries(fileHashes).map(([name, hash]) =>
    [relative(dir, resolve(name)).split(sep).join("/"), hash]));
  assert.deepEqual(Object.keys(files).sort(), Object.keys(expected).sort(), "Embedded frontend inventory differs");
  for (const [name, hash] of Object.entries(expected)) {
    // Tauri serializes HTML again to insert CSP attributes. Static assets keep their original bytes.
    if (!name.endsWith(".html")) assert.equal(files[name], hash, `Embedded frontend differs at ${name}`);
  }
  const originalIndex = readFileSync(join(dir, "index.html"), "utf8");
  const entryPoints = html => [...html.matchAll(/\b(?:src|href)="([^"]+)"/g)].map(([, path]) => path).sort();
  assert.match(index, /<title>Forge3D Studio<\/title>/);
  assert.deepEqual(entryPoints(index), entryPoints(originalIndex), "Embedded index entry points differ");
  return files;
}

export async function snapshotPackagingSources(root) {
  const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  const inputs = new Set(git("ls-files", "-co", "--exclude-standard", "-z", "--",
    "Cargo.lock", "Cargo.toml", "package.json", "package-lock.json", "tsconfig.json", "vite.config.ts",
    "index.html", "src", "src-tauri", "crates", "public", "assets", "vendor",
    "scripts/package-windows.mjs", "scripts/package-windows-inputs.mjs", "scripts/package-windows-nsis.mjs",
    "scripts/prepare-viewport-runtime.mjs",
    "contracts/renderer-contract/v1/schema.json",
  ).split("\0").filter(Boolean));
  const head = git("rev-parse", "HEAD").trim();
  const sources = Object.fromEntries(await Promise.all([...inputs].sort().map(async name => {
    const path = join(root, name);
    return [name, existsSync(path) ? await sha256File(path) : null];
  })));
  const sourceFingerprint = createHash("sha256").update(JSON.stringify(sources)).digest("hex");
  return { head, sourceFingerprint, sources };
}
