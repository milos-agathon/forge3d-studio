/**
 * Phase E (E02) independent Windows payload verifier.
 *
 * Independently verifies both NSIS archives (Standard and Offline), extracts
 * every member via 7z (-tNsis), validates byte-for-byte shell identity
 * including the __TAURI_BUNDLE_TYPE_VAR_NSS marker, verifies all 8 pinned
 * starter files (316,003,299 bytes), verifies frontend provenance & viewport
 * chunk graph, and supports negative stale-frontend verification.
 *
 * Usage:
 *   node scripts/phase-e/verify_payloads.mjs <packageOutDir> <7zExe> <extractScratchDir> <testedFrontendDir> <reportJsonPath>
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { sha256File, snapshotPackagingSources, verifyEmbeddedFrontend } from "../package-windows-inputs.mjs";

const EXPECTED_STARTER_COUNT = 8;
const EXPECTED_STARTER_TOTAL_BYTES = 316_003_299;
const NSIS_BUNDLE_MARKER = Buffer.from("__TAURI_BUNDLE_TYPE_VAR_NSS");
const UNBUNDLED_MARKER = Buffer.from("__TAURI_BUNDLE_TYPE_VAR_UNK");

const [out, reader, scratch, testedFrontend, reportPath] = process.argv.slice(2).map(p => resolve(p));
assert.ok(out && reader && scratch && testedFrontend && reportPath,
  "Usage: node scripts/phase-e/verify_payloads.mjs <out> <7z> <scratch> <testedFrontend> <reportPath>");

const root = process.cwd();
const readText = path => readFile(path, "utf8");
const readJson = async path => JSON.parse(await readText(path));
const sourceBefore = await readJson(join(out, "source-before.json"));
const provenance = await readJson(join(out, "provenance.json"));
const bothManifest = await readJson(join(out, "both.json"));
const offlineConf = await readJson(join(root, "src-tauri/tauri.offline.conf.json"));
const windowsConf = await readJson(join(root, "src-tauri/tauri.windows.conf.json"));

assert.equal(windowsConf.bundle.windows.webviewInstallMode.type, "downloadBootstrapper");
assert.equal(offlineConf.bundle.windows.webviewInstallMode.type, "offlineInstaller");
assert.equal(
  createHash("sha256").update(JSON.stringify(sourceBefore.sources)).digest("hex"),
  provenance.sourceFingerprint,
  "sourceFingerprint does not match source-before.json",
);
assert.equal(sourceBefore.head, provenance.head, "HEAD mismatch between source-before and provenance");
assert.equal(sourceBefore.sourceFingerprint, provenance.sourceFingerprint, "Source manifests disagree");
const current = await snapshotPackagingSources(root);
const paths = new Set([...Object.keys(current.sources), ...Object.keys(sourceBefore.sources)]);
const sourceMismatches = [...paths].sort()
  .filter(path => !Object.hasOwn(current.sources, path) || !Object.hasOwn(sourceBefore.sources, path) ||
    current.sources[path] !== sourceBefore.sources[path])
  .map(path => ({ path, packaged: sourceBefore.sources[path], current: current.sources[path] }));
assert.deepEqual(sourceMismatches, [], `packaging_source_mismatch: ${JSON.stringify(sourceMismatches)}`);
assert.equal(current.head, provenance.head, "Packaged source HEAD differs from the current checkout");
assert.equal(current.sourceFingerprint, provenance.sourceFingerprint, "Packaged source fingerprint differs");
assert.deepEqual(provenance.installers, bothManifest, "provenance installers differ from both.json");
assert.deepEqual(bothManifest.map(i => i.variant).sort(), ["Offline", "Standard"]);

// Verify packaged shell bytes and NSIS bundle marker
const packagedShell = join(out, "forge3d-studio-shell.exe");
assert.equal(await sha256File(packagedShell), provenance.shellSha256);
const shellBytes = await readFile(packagedShell);
assert.ok(shellBytes.includes(NSIS_BUNDLE_MARKER), "Packaged shell missing __TAURI_BUNDLE_TYPE_VAR_NSS marker");
assert.ok(!shellBytes.includes(UNBUNDLED_MARKER), "Packaged shell still contains __TAURI_BUNDLE_TYPE_VAR_UNK marker");

// Verify frontend provenance against independently built/tested frontend directory
const builtFrontendDir = join(out, "frontend");
const builtFiles = (await readdir(builtFrontendDir, { withFileTypes: true, recursive: true }))
  .filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name))
  .sort();
assert.equal(builtFiles.length, Object.keys(provenance.frontend).length, "Frontend file count mismatch");
const fileNames = (dir, entries) => entries.filter(entry => entry.isFile())
  .map(entry => relative(dir, join(entry.parentPath, entry.name)).split(sep).join("/")).sort();
const testedFiles = fileNames(testedFrontend, await readdir(testedFrontend, { withFileTypes: true, recursive: true }));
assert.deepEqual(testedFiles, builtFiles.map(file => relative(builtFrontendDir, file).split(sep).join("/")).sort(),
  "stale_frontend_mismatch: tested frontend files differ from package inputs");

const frontendMismatches = [];
const frontendHashes = {};
for (const file of builtFiles) {
  const relFromFrontend = relative(builtFrontendDir, file);
  const relFromRoot = relative(root, file).split(sep).join("/");
  const expectedHash = provenance.frontend[relFromRoot];
  frontendHashes[relFromFrontend.split(sep).join("/")] = expectedHash;
  const actualPackagedHash = await sha256File(file);
  if (actualPackagedHash !== expectedHash) {
    frontendMismatches.push({ file: relFromFrontend, reason: "packaged_vs_provenance", expectedHash, actualPackagedHash });
  }
  const testedPath = join(testedFrontend, relFromFrontend);
  let testedHash = null;
  try {
    testedHash = await sha256File(testedPath);
  } catch {
    frontendMismatches.push({ file: relFromFrontend, reason: "missing_in_tested_frontend" });
    continue;
  }
  if (testedHash !== expectedHash) {
    frontendMismatches.push({ file: relFromFrontend, reason: "stale_frontend_mismatch", expectedHash, testedHash });
  }
}
assert.deepEqual(frontendMismatches, [], `Frontend verification failed: ${JSON.stringify(frontendMismatches)}`);
const embeddedFrontend = verifyEmbeddedFrontend(packagedShell, builtFrontendDir, provenance.frontend);
assert.deepEqual(embeddedFrontend, provenance.embeddedFrontend, "Embedded frontend provenance differs");

// Verify viewport chunk graph (Rev 3 / 4.3 & E02)
const assetFiles = await readdir(join(builtFrontendDir, "assets"));
const compatibilityChunk = assetFiles.find(name => /^compatibilityEditor-.+\.js$/.test(name));
const sharedChunk = assetFiles.find(name => /^viewport-shared-.+\.js$/.test(name));
assert.ok(compatibilityChunk && sharedChunk, "Missing compatibilityEditor or viewport-shared chunk");
const staticImports = code => [...code.matchAll(/\bimport\s*(?:[^"'()]*?\bfrom\s*)?["'](\.[^"']+)["']/g)].map(m => m[1]);
assert.deepEqual(
  staticImports(await readText(join(builtFrontendDir, "assets", compatibilityChunk))),
  ["./" + sharedChunk],
  "compatibilityEditor must import only viewport-shared",
);
assert.deepEqual(
  staticImports(await readText(join(builtFrontendDir, "assets", sharedChunk))),
  [],
  "viewport-shared must have zero static child imports",
);
assert.ok(
  assetFiles.every(name => !/threeEditor|mapGridLayer|editorTrianglePicking/.test(name)),
  "Retired editor chunk leaked into production frontend",
);

// Independent 7z NSIS archive listing and extraction
const resources = offlineConf.bundle.resources;
const relativeAssets = Object.values(resources).sort();
assert.equal(relativeAssets.length, EXPECTED_STARTER_COUNT);
const pinsSource = (await readText(join(root, "src-tauri/src/starters.rs"))).split("#[cfg(test)]")[0];
const pins = new Map([...pinsSource.matchAll(/relative:\s*"(assets\/(?:tif|gpkg)\/[^"]+)",\s*bytes:\s*(\d+),\s*sha:\s*"([a-f0-9]{64})"/g)]
  .map(([, path, bytes, sha256]) => [path, { bytes: Number(bytes), sha256 }]));
assert.deepEqual([...pins.keys()].sort(), relativeAssets, "Offline resource paths differ from starter pins");
const webviewMember = "$TEMP/MicrosoftEdgeWebView2RuntimeInstaller.exe";
const mainExe = "forge3d-studio-shell.exe";
const iconIcoSha = await sha256File(join(root, "src-tauri/icons/icon.ico"));

await mkdir(scratch, { recursive: true });
const extractedVariants = [];
let extractedShellHashes = {};

for (const item of bothManifest) {
  const setupPath = join(out, item.filename);
  const nsiPath = join(out, `${item.variant}.nsi`);
  const nsi = await readText(nsiPath);
  const isOffline = item.variant === "Offline";
  const expectedMode = isOffline ? "offlineInstaller" : "downloadBootstrapper";

  assert.equal(await sha256File(setupPath), item.sha256, `${item.variant} setup SHA-256 mismatch`);
  assert.equal((await stat(setupPath)).size, item.bytes, `${item.variant} setup byte count mismatch`);
  assert.equal(
    (await readText(`${setupPath}.sha256`)).trimEnd(),
    `${item.sha256}  ${item.filename}`,
    `${item.variant} .sha256 sidecar mismatch`,
  );
  assert.ok(nsi.includes(`!define INSTALLWEBVIEW2MODE "${expectedMode}"`), `${item.variant} NSIS mode mismatch`);

  for (const iconKey of ["INSTALLERICON", "UNINSTALLERICON"]) {
    const iconLine = nsi.split(/\r?\n/).find(line => line.startsWith(`!define ${iconKey} `));
    const iconRel = iconLine?.split('"')[1];
    assert.ok(iconRel, `${item.variant} missing ${iconKey}`);
    assert.equal(await sha256File(resolve(root, "src-tauri", iconRel)), iconIcoSha, `${item.variant} ${iconKey} mismatch`);
  }

  // Independent 7z archive inspection
  const listOut = execFileSync(reader, ["l", "-tNsis", "-slt", "-sccUTF-8", setupPath], { encoding: "utf8" });
  await writeFile(join(scratch, `${item.variant}-list.log`), listOut);
  assert.match(listOut, /^Type = Nsis$/mi, `${item.variant} is not a valid NSIS archive`);

  const memberPaths = listOut
    .split(/\r?\n/)
    .filter(line => line.startsWith("Path = "))
    .slice(1)
    .map(line => line.slice(7).replaceAll("\\", "/"));
  const applicationMembers = memberPaths.filter(path => !path.startsWith("$PLUGINSDIR/"));
  const expectedMembers = isOffline ? [mainExe, "uninstall.exe", ...relativeAssets, webviewMember] : [mainExe, "uninstall.exe"];
  assert.deepEqual(applicationMembers.sort(), expectedMembers.sort(), `${item.variant} application archive membership`);
  assert.equal(memberPaths.includes("$PLUGINSDIR/NSISdl.dll"), !isOffline, `${item.variant} NSIS downloader member`);

  assert.deepEqual(
    memberPaths.filter(p => p.startsWith("assets/")).sort(),
    isOffline ? relativeAssets : [],
    `${item.variant} starter asset membership mismatch`,
  );
  assert.equal(memberPaths.includes(webviewMember), isOffline, `${item.variant} WebView2 member mismatch`);
  assert.equal(memberPaths.filter(p => p === mainExe).length, 1, `${item.variant} must contain exactly one shell exe`);
  assert.equal(memberPaths.filter(p => p === "uninstall.exe").length, 1, `${item.variant} must contain uninstall.exe`);

  const variantDir = join(scratch, item.variant);
  await mkdir(variantDir, { recursive: true });
  const extractOut = execFileSync(
    reader,
    ["x", "-tNsis", "-sccUTF-8", "-y", `-o${variantDir}`, setupPath,
      ...expectedMembers.map(p => p.replaceAll("/", "\\"))],
    { encoding: "utf8" },
  );
  await writeFile(join(scratch, `${item.variant}-extract.log`), extractOut);

  const actualExtracted = (await readdir(variantDir, { recursive: true, withFileTypes: true }))
    .filter(e => e.isFile())
    .map(e => relative(variantDir, join(e.parentPath, e.name)).split(sep).join("/"))
    .sort();
  assert.deepEqual(actualExtracted, expectedMembers);

  const digests = {};
  for (const relPath of actualExtracted) {
    const absPath = join(variantDir, relPath);
    digests[relPath] = { bytes: (await stat(absPath)).size, sha256: await sha256File(absPath) };
  }

  // Verify extracted shell byte-for-byte against provenance & NSIS marker
  assert.equal(digests[mainExe].sha256, provenance.shellSha256, `${item.variant} extracted shell hash mismatch`);
  const extractedShellBytes = await readFile(join(variantDir, mainExe));
  assert.ok(extractedShellBytes.equals(shellBytes), `${item.variant} extracted shell differs from the packaged NSIS shell`);
  extractedShellHashes[item.variant] = digests[mainExe].sha256;

  let starterTotalBytes = 0;
  if (isOffline) {
    for (const asset of relativeAssets) {
      assert.deepEqual(digests[asset], pins.get(asset), `Offline pinned data mismatch: ${asset}`);
      assert.equal(digests[asset].sha256, sourceBefore.sources[asset], `Offline asset SHA mismatch: ${asset}`);
      starterTotalBytes += digests[asset].bytes;
    }
    assert.equal(starterTotalBytes, EXPECTED_STARTER_TOTAL_BYTES, "Offline 8-starter total byte count mismatch");
    if (provenance.cachedWebView2Sha256) {
      assert.equal(
        digests[webviewMember].sha256,
        provenance.cachedWebView2Sha256,
        "Offline extracted WebView2 runtime SHA-256 mismatch",
      );
    }
  }

  extractedVariants.push({
    variant: item.variant,
    filename: item.filename,
    bytes: item.bytes,
    setupSha256: item.sha256,
    mechanism: expectedMode,
    nsiSha256: await sha256File(nsiPath),
    extractDir: variantDir,
    archiveMemberCount: memberPaths.length,
    archiveMembers: memberPaths,
    starterCount: isOffline ? relativeAssets.length : 0,
    starterTotalBytes,
    files: digests,
  });
}

assert.equal(
  extractedShellHashes.Standard,
  extractedShellHashes.Offline,
  "Standard and Offline extracted shells must match byte for byte",
);

const report = {
  head: provenance.head,
  sourceFingerprint: provenance.sourceFingerprint,
  shellSha256: provenance.shellSha256,
  unbundledShellSha256: provenance.unbundledShellSha256,
  shellsMatchByteForByte: extractedShellHashes.Standard === extractedShellHashes.Offline,
  nsisMarkerVerified: true,
  cachedWebView2Sha256: provenance.cachedWebView2Sha256 ?? null,
  matchingTestedFrontendFiles: builtFiles.length,
  frontendHashes,
  embeddedFrontendHashes: embeddedFrontend,
  verifiedSourceFiles: paths.size,
  viewportChunks: {
    compatibility: compatibilityChunk,
    shared: sharedChunk,
    sharedStaticChildren: 0,
  },
  variants: extractedVariants,
};

await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
