import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runtimePatch } from "./runtime-patch.mjs";

test("a runtime patch restores newly added modules and binary inputs from a clean base", async t => {
  const dir = await mkdtemp(join(tmpdir(), "vp13-runtime-patch-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const source = join(dir, "source"), clean = join(dir, "clean");
  const git = (cwd, ...args) => execFileSync("git", args, {
    cwd, env: { ...process.env, GIT_CEILING_DIRECTORIES: dir },
  });
  await mkdir(join(source, "crates"), { recursive: true });
  await mkdir(join(clean, "crates"), { recursive: true });
  await writeFile(join(source, ".gitignore"), "*.generated\n");
  await writeFile(join(source, "crates/mod.rs"), "// base\n");
  git(source, "init", "--quiet");
  git(source, "config", "core.autocrlf", "false");
  git(source, "add", ".");
  git(source, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "-c", "commit.gpgsign=false",
    "commit", "--quiet", "-m", "base");
  await writeFile(join(source, "crates/mod.rs"), "mod transmission;\n");
  await writeFile(join(source, "crates/transmission.rs"), "// transmission module\n");
  const binary = Buffer.from([0, 1, 2, 255]);
  await writeFile(join(source, "crates/binary input.bin"), binary);
  await writeFile(join(source, "crates/ignored.generated"), "generated\n");
  await writeFile(join(source, "unrelated.txt"), "out of scope\n");

  const status = git(source, "status", "--porcelain=v1", "-z");
  const patch = runtimePatch(source);
  assert.deepEqual(git(source, "status", "--porcelain=v1", "-z"), status);
  assert.doesNotMatch(patch.toString(), /ignored\.generated|unrelated\.txt/);
  const file = join(dir, "runtime.patch");
  await writeFile(file, patch);
  await writeFile(join(clean, "crates/mod.rs"), "// base\n");
  git(clean, "-c", "core.autocrlf=false", "apply", "--check", file);
  git(clean, "-c", "core.autocrlf=false", "apply", file);
  assert.equal(await readFile(join(clean, "crates/mod.rs"), "utf8"), "mod transmission;\n");
  assert.equal(await readFile(join(clean, "crates/transmission.rs"), "utf8"), "// transmission module\n");
  assert.deepEqual(await readFile(join(clean, "crates/binary input.bin")), binary);
});
