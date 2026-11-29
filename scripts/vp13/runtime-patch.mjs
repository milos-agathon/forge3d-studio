import { execFileSync, spawnSync } from "node:child_process";

export function runtimePatch(source) {
  const options = { cwd: source, maxBuffer: 64 * 1024 * 1024 };
  const git = (...args) => execFileSync("git", args, options);
  const diff = ["diff", "--binary", "--no-ext-diff", "--no-textconv", "--src-prefix=a/", "--dst-prefix=b/"];
  const tracked = git(...diff, "HEAD", "--", "crates");
  const untracked = git("ls-files", "--others", "--exclude-standard", "-z", "--", "crates")
    .toString().split("\0").filter(Boolean).sort();

  // The runtime worktree can contain new modules without touching its Git index.
  const added = untracked.map(file => {
    const result = spawnSync("git", [...diff, "--no-index", "--", "/dev/null", file], options);
    if (result.error) throw result.error;
    if (result.status !== 1 || !result.stdout.length) {
      throw new Error(`Could not record new runtime file ${file}\n${result.stderr.toString()}`);
    }
    return result.stdout;
  });
  return Buffer.concat([tracked, ...added]);
}
