import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { sha256File, snapshotPackagingSources } from "../package-windows-inputs.mjs";
import { runViewportMatrix } from "./e03_viewport.mjs";
import { nativeReplays } from "./e03_native_replay.mjs";
import { vp34Verdict } from "./vp34.mjs";

const options = Object.fromEntries(["package-dir", "extract-dir", "payload-report", "field-shell", "field",
  "python", "wheel-dir", "verify-wheel", "control-wheel-dir", "control-verify-wheel", "out", "vp-only",
  "matrix-case", "matrix-variant", "matrix-fixtures", "matrix-native-replay"]
  .map(name => [name, { type: "string" }]));
options["skip-vp"] = { type: "boolean", default: false };
const { values } = parseArgs({ options });
for (const name of ["package-dir", "extract-dir", "payload-report", "out", "python", "wheel-dir", "verify-wheel"]) {
  assert.ok(values[name], `Pass --${name}`);
}
const root = fileURLToPath(new URL("../../", import.meta.url));
const out = resolve(values.out);
await mkdir(out, { recursive: true });
const pkg = resolve(values["package-dir"]);
const extracted = resolve(values["extract-dir"]);
const readJson = path => readFile(path, "utf8").then(JSON.parse);
const provenance = await readJson(join(pkg, "provenance.json"));
const payload = await readJson(values["payload-report"]);
const current = await snapshotPackagingSources(root);
assert.equal(provenance.sourceFingerprint, current.sourceFingerprint, "Packages are stale for this source");
assert.equal(payload.sourceFingerprint, current.sourceFingerprint, "Verify the actual archives before E03");
assert.equal(payload.shellSha256, provenance.shellSha256);
const shell = join(pkg, "forge3d-studio-shell.exe");
const editions = Object.fromEntries(["Offline", "Standard"].map(edition =>
  [edition, join(extracted, edition, "forge3d-studio-shell.exe")]));
for (const exe of [shell, ...Object.values(editions)]) assert.equal(await sha256File(exe), provenance.shellSha256);
const webPin = (await readJson(join(root, "package.json"))).dependencies["@forge3d/web"];
assert.equal(webPin, "file:vendor/forge3d-web/forge3d-web-dd577fa3-p2async-studio.tgz");
const candidateWheelSha256 = await sha256File(resolve(values["verify-wheel"]));
assert.equal(candidateWheelSha256, "56a81fd4f90fc0293f6a8f7691050b3a451576eac8e94f34b218325993791dbb");
const env = { ...process.env, FORGE3D_STUDIO_REPLAY_FRONTEND: join(pkg, "frontend"), FORGE3D_NO_BOOTSTRAP: "1",
  FORGE3D_EVIDENCE_STRICT_TIMEOUTS: "1",
  PYTHONNOUSERSITE: "1", PYTHONDONTWRITEBYTECODE: "1", WGPU_BACKEND: "vulkan", WGPU_BACKENDS: "vulkan",
  FORGE3D_STUDIO_PYTHON: resolve(values.python), PYTHONPATH: resolve(values["wheel-dir"]),
  FORGE3D_VERIFY_WHEEL: resolve(values["verify-wheel"]) };
delete env.FORGE3D_STUDIO_DEM;
const report = { requirement: "E03", packagedShellSha256: provenance.shellSha256,
  sourceFingerprint: current.sourceFingerprint, webPin, candidateWheelSha256, vpProcedures: {}, passed: false };
const writeReport = () => writeFile(join(out, "e03-summary.json"), JSON.stringify(report, null, 2) + "\n");
await writeReport();
const assets = Object.entries(payload.variants.find(item => item.variant === "Offline").files).filter(([asset]) => asset.startsWith("assets/"));
if (!values["vp-only"]) {
  try {
    let replayNative;
    if (values["matrix-native-replay"]) {
      assert.ok(values["matrix-fixtures"], "Replay the original saved matrix fixtures");
      const evidence = resolve(values["matrix-native-replay"]);
      replayNative = nativeReplays(await readJson(evidence), evidence, {
        packagedShellSha256: provenance.shellSha256, sourceFingerprint: current.sourceFingerprint, webPin, candidateWheelSha256,
      });
    }
    report.parityMatrix = await runViewportMatrix({ root, dir: join(out, "parity-matrix"),
      releases: editions, provenance, assets, env, caseFilter: values["matrix-case"], variantFilter: values["matrix-variant"],
      fixtureDir: values["matrix-fixtures"] && resolve(values["matrix-fixtures"]), replayNative });
  }
  catch (error) { report.parityMatrix = { passed: false, code: error.code, error: String(error.stack ?? error) }; }
  await writeReport();
}

const field = values["field-shell"] ? ["--field-shell", resolve(values["field-shell"])] : [];
if (values.field) field.push("--field", resolve(values.field));
const specs = [
  ["vp18", ["scripts/vp18.mjs"]],
  ["vp29", ["scripts/vp29.mjs"]],
  ["vp30-offline-app", ["scripts/vp30-33.mjs", "offline-app", "--installed", editions.Offline,
    "--installer", join(pkg, "Forge3D-Studio-0.1.0-Windows-x64-Offline.exe")]],
  ["vp31-cutover", ["scripts/vp30-33.mjs", "cutover"]],
  ["vp32-native", ["scripts/vp30-33.mjs", "native", "--candidate-only"]],
  ["vp32-field-baseline", ["scripts/vp30-33.mjs", "native", ...field], "control"],
  ["vp33-perf", ["scripts/vp30-33.mjs", "perf", ...field], "paired"],
  ["vp35", ["scripts/vp35.mjs"]],
  ["vp36", ["scripts/vp36.mjs"]],
];
let control;
if (values["control-verify-wheel"] && values["control-wheel-dir"]) {
  assert.equal(await sha256File(resolve(values["control-verify-wheel"])), "546a9f2f03054024e0a2eaa990a13333d051dd9682358be9b085ba36ab6eefc5");
  control = { PYTHONPATH: resolve(values["control-wheel-dir"]), FORGE3D_VERIFY_WHEEL: resolve(values["control-verify-wheel"]) };
}
const selected = values["vp-only"]?.split(",").map(name => name.trim());
if (selected) assert.ok(selected.every(name => specs.some(row => row[0] === name)), "Unknown VP lane");
for (const [name, command, scope] of specs) {
  if (values["skip-vp"] || (selected && !selected.includes(name))) continue;
  if (scope && (!control || !field.length)) {
    report.vpProcedures[name] = { passed: false, blocker: "Pinned Field executable and control wheel required" };
    continue;
  }
  const evidence = join(out, name);
  const args = [...command, "--out", evidence];
  if (name !== "vp30-offline-app") args.push("--shell", shell);
  const profile = join(out, "vp-profiles", name);
  await mkdir(profile, { recursive: true });
  const laneEnv = { ...env, FORGE3D_STUDIO_PROFILE_DIR: profile,
    ...(scope === "control" ? control : {}),
    ...(scope === "paired" ? { FORGE3D_E03_FIELD_PYTHONPATH: control.PYTHONPATH,
      FORGE3D_E03_FIELD_VERIFY_WHEEL: control.FORGE3D_VERIFY_WHEEL } : {}) };
  console.log(`[E03] Running ${name}`);
  const run = spawnSync(process.execPath, args, { cwd: root, env: laneEnv, encoding: "utf8", windowsHide: true,
    timeout: 1_800_000, maxBuffer: 32 * 1024 * 1024 });
  const log = (run.stdout ?? "") + "\n--- STDERR ---\n" + (run.stderr ?? "");
  await writeFile(join(out, `${name}.log`), log);
  const evidencePath = join(evidence, "results.json");
  const child = await readJson(evidencePath).catch(() => null);
  const timeouts = /CDP_COMMAND_TIMEOUT|GPU_RENDER_TIMEOUT|render service timed out|renderer did not answer in time|did not answer(?: the engine probe)? within \d+s|timed out waiting for.*(?:render|frame)|renderer timeout/i
    .test(log + "\n" + JSON.stringify(child));
  report.vpProcedures[name] = { args, exitCode: run.status,
    error: run.error?.message ?? (child ? undefined : "Missing readable VP results"), evidencePath,
    timedOut: timeouts || run.error?.code === "ETIMEDOUT", tail: log.slice(-1000),
    passed: run.status === 0 && !run.error && !timeouts && child?.passed === true &&
      (name !== "vp32-native" || child?.engine?.wheelSha256 === candidateWheelSha256) };
  if (name === "vp36") {
    const verdict = vp34Verdict(child, provenance.shellSha256, candidateWheelSha256);
    const path = join(out, "vp34-verdict.json");
    await writeFile(path, JSON.stringify(verdict, null, 2) + "\n");
    report.vpProcedures.vp34 = { evidencePath: path, replay: evidencePath,
      passed: verdict.passed && report.vpProcedures.vp36.passed };
  }
  await writeReport();
}
report.passed = report.parityMatrix?.passed === true && report.vpProcedures.vp34?.passed === true &&
  specs.every(([name]) => report.vpProcedures[name]?.passed === true);
await writeReport();
console.log(`[E03] passed=${report.passed}`);
process.exitCode = report.passed ? 0 : 1;
