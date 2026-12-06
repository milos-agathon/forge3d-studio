import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({ options: {
  out: { type: "string" }, cutover: { type: "string" }, native: { type: "string" }, performance: { type: "string" },
  offline: { type: "string" }, "offline-app": { type: "string" }, "installer-blocker": { type: "string" },
  "installer-record": { type: "string" }, vp28: { type: "string" }, vp29: { type: "string" },
} });
const read = async path => path && JSON.parse(await readFile(path, "utf8"));
const [cutover, native, performance, offline, offlineApp, blocker, installer, vp28, vp29] = await Promise.all([
  values.cutover, values.native, values.performance, values.offline, values["offline-app"], values["installer-blocker"],
  values["installer-record"], values.vp28, values.vp29,
].map(read));
assert.ok(values.out && cutover && native && performance && (offline || offlineApp) && installer && vp28 && vp29,
  "Supply release cutover, native, performance and installed app results, the installer record, the VP-28/29 replays, and --out");

const candidate = cutover.candidateShell;
const app = offline ?? offlineApp;
assert.equal(installer.installerSha256.toLowerCase(), app.install.installerSha256);
for (const run of [cutover, native, performance, app]) {
  assert.ok(run.passed, `${run.gate} must pass before release qualification`);
  assert.equal(run.base, cutover.base);
  assert.equal(run.sourceSha256, cutover.sourceSha256);
  assert.equal(run.candidateShell?.sha256 ?? run.install.executableSha256, candidate.sha256);
}
for (const run of [native, performance, cutover]) {
  assert.ok(["http://tauri.localhost", "https://tauri.localhost"].includes(run.candidateShell.origin), "A packaged candidate is required");
  assert.equal(run.candidateShell.entry.sha256, candidate.entry.sha256);
}
for (const run of [native, performance]) {
  assert.ok(["http://tauri.localhost", "https://tauri.localhost"].includes(run.fieldShell.origin), "A packaged Field reference is required");
  assert.equal(run.field, native.field);
  assert.equal(run.fieldShell.sha256, native.fieldShell.sha256);
}
for (const run of [vp28, vp29]) {
  assert.ok(run.passed);
  assert.equal(run.base, cutover.base);
  assert.equal(run.runtime, cutover.runtime.commit);
}
const fixtureNames = ["empty", "bryce", "mixed", "shadowed", "hdr", "c"];
for (const name of fixtureNames) assert.ok(cutover.cases[name].reopened, `${name} needs a persisted edit`);
if (offline) assert.ok(offline.gate === "offline" && offline.install.cleanWindowsReceipt?.freshStudioProfile);

const artifact = path => path ? resolve(path) : undefined;
const report = {
  passed: !!offline,
  base: cutover.base,
  sourceSha256: cutover.sourceSha256,
  runtime: cutover.runtime,
  candidate,
  field: { revision: native.field, ...native.fieldShell },
  vp30: { passed: !!offline, installedAppPassed: true, trace: artifact(values.offline ?? values["offline-app"]),
    installer: app.install.installer, installerSha256: app.install.installerSha256,
    installerVersion: installer.installerProductVersion, installerRecord: artifact(values["installer-record"]), webView: app.install.webView,
    blocker: offline ? undefined : blocker, blockerEvidence: offline ? undefined : artifact(values["installer-blocker"]) },
  vp31: { passed: true, trace: artifact(values.native), historicalBryce: native.historicalBryce,
    mixedHashes: native.cases.candidate.mixed.hashes, cameraParity: native.cameraParity },
  vp32: { passed: true, trace: artifact(values.performance), hardware: performance.hardware,
    fieldOrbit: performance.cases.field.orbit, candidateOrbit: performance.cases.candidate.orbit,
    pair: performance.pair, lowSun: performance.cases.candidate.lowSun, mixed: performance.cases.candidate.mixed,
    mixedCoverage: performance.cases.candidate.mixedCoverage },
  vp33: { passed: !!offline, viewportReplayPassed: true, trace: artifact(values.cutover),
    blockedBy: offline ? undefined : "VP-30", vp28: artifact(values.vp28), vp29: artifact(values.vp29),
    edits: Object.fromEntries(fixtureNames.map(name => [name, cutover.cases[name].reopened])),
    compatibility: { A: cutover.cases.A.backend, B: cutover.cases.B.backend, C: cutover.cases.c.backend,
      fallback: cutover.cases.fallback.backend } },
};
await writeFile(resolve(values.out), JSON.stringify(report, null, 2) + "\n");
console.log(report.passed ? "The release qualification passed" : "Release qualification remains open at VP-30");
