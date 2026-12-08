// Build a single application, then package independently named x64 installers.
// Keep this frontend separate from any developer server or desktop replay.
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, createReadStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

process.chdir(fileURLToPath(new URL("../", import.meta.url)));
const mode = process.argv[2] ?? "both";
if (process.platform !== "win32" || process.arch !== "x64" ||
    !["standard", "offline", "both"].includes(mode)) {
  throw new Error("Run on Windows x64 with standard, offline or both");
}
const read = name => JSON.parse(readFileSync(name, "utf8"));
const base = read("src-tauri/tauri.conf.json");
const offline = read("src-tauri/tauri.offline.conf.json");
const out = resolve(process.env.FORGE3D_STUDIO_PACKAGE_OUT || "output/windows");
const relativeOut = relative(process.cwd(), out);
if (!relativeOut || isAbsolute(relativeOut) || relativeOut.split(sep)[0] === "..") {
  throw new Error("Choose a packaging directory inside the Studio checkout");
}
const frontendRel = join(relativeOut, "frontend").split(sep).join("/");
const target = resolve("target");
process.env.CARGO_TARGET_DIR = target;
const cli = "node_modules/@tauri-apps/cli/tauri.js";
mkdirSync(out, {recursive: true});
const runCommand = (executable, args, options = {}) => {
  const result = spawnSync(executable, args, {stdio: "inherit", ...options});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(executable + " failed with exit status " + result.status);
};
const run = (...args) => runCommand(process.execPath, args);
async function digest(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}
const suppliedWebView2 = process.env.FORGE3D_STUDIO_WEBVIEW2_OFFLINE_EXE;
const cachedWebView2Sha256 = process.env.FORGE3D_STUDIO_WEBVIEW2_OFFLINE_SHA256?.toLowerCase();
const useCachedWebView2 = mode !== "standard" && Boolean(suppliedWebView2 || cachedWebView2Sha256);
const localTools = useCachedWebView2 || process.env.FORGE3D_STUDIO_LOCAL_BUNDLE_TOOLS === "1";
let cachedWebView2;
if (useCachedWebView2) {
  if (!suppliedWebView2 || !isAbsolute(suppliedWebView2) || /["`\r\n]/.test(suppliedWebView2) ||
      !/^[a-f0-9]{64}$/.test(cachedWebView2Sha256 ?? "") ||
      await digest(suppliedWebView2) !== cachedWebView2Sha256) {
    throw new Error("Provide an absolute cached WebView2 installer path and its matching SHA-256");
  }
  cachedWebView2 = resolve(suppliedWebView2);
}

const nsisPath = path => '"' + path.split("$").join("$$") + '"';

function compileWithCachedWebView2(scriptPath, script, looseShell, nsisShell) {
  const expected = new Map([
    ["INSTALLWEBVIEW2MODE", ['""', '"offlineInstaller"']],
    ["WEBVIEW2INSTALLERPATH", ['""', nsisPath(cachedWebView2)]],
    ["MAINBINARYSRCPATH", [nsisPath(looseShell), nsisPath(nsisShell)]],
  ]);
  for (const [name, [oldValue, newValue]] of expected) {
    const definition = new RegExp("^!define " + name + " (.*)$", "m");
    const emitted = definition.exec(script)?.[1];
    if (emitted !== oldValue) throw new Error("Unexpected NSIS definition for " + name + ": " + emitted);
    script = script.replace(definition, () => "!define " + name + " " + newValue);
  }
  const generatedCompression = '!if "none" == "none"';
  const generatedCompressor = 'SetCompressor /SOLID "none"';
  const compression = offline.bundle.windows.nsis.compression ?? "lzma";
  if (!script.includes(generatedCompression) || !script.includes(generatedCompressor)) {
    throw new Error("Unexpected NSIS compression directive");
  }
  script = script.replace(generatedCompression, '!if "' + compression + '" == "none"')
    .replace(generatedCompressor, 'SetCompressor /SOLID "' + compression + '"');
  const compiler = join(target, ".tauri", "NSIS", "makensis.exe");
  const env = {...process.env};
  delete env.NSISDIR;
  delete env.NSISCONFDIR;
  writeFileSync(scriptPath, script);
  runCommand(compiler, ["-INPUTCHARSET", "UTF8", "-OUTPUTCHARSET", "UTF8", "-V3", scriptPath], {
    cwd: join(target, "release", "nsis", "x64"),
    env,
  });
  return script;
}
const git = (...args) => execFileSync("git", args, {encoding: "utf8"}).trimEnd();
const inputPaths = () => [...new Set(git("ls-files", "-co", "--exclude-standard", "-z", "--",
  "Cargo.lock", "Cargo.toml", "package.json", "package-lock.json", "tsconfig.json", "vite.config.ts",
  "index.html", "src", "src-tauri", "crates", "public", "assets", "vendor",
  "scripts/package-windows.mjs", "scripts/prepare-viewport-runtime.mjs",
).split("\0").filter(Boolean))].sort();
const inputs = inputPaths();
const hashes = async root => Object.fromEntries(await Promise.all(root.map(async name => [
  name, existsSync(name) ? await digest(name) : null,
])));
const before = await hashes(inputs);
const sourceFingerprint = createHash("sha256").update(JSON.stringify(before)).digest("hex");
const head = git("rev-parse", "HEAD");
writeFileSync(join(out, "source-before.json"), JSON.stringify({ head, sourceFingerprint, sources: before }, null, 2) + "\n");

// The offline pack must include real LFS objects matching the download pins.
if (mode !== "standard") {
  const pins = readFileSync("src-tauri/src/starters.rs","utf8").split("#[cfg(test)]")[0];
  const resources = Object.entries(offline.bundle.resources);
  const expected = [...pins.matchAll(/relative:\s*"(assets\/(?:tif|gpkg)\/[^"]+)",\s*bytes:\s*(\d+),\s*sha:\s*"([a-f0-9]{64})"/g)];
  if (expected.length === 0 || expected.length !== resources.length) throw new Error("Starter manifest mismatch");
  for (const [,name,size,sha] of expected) {
    const entry = resources.find(([, dest]) => dest === name);
    if (!entry) throw new Error("Missing starter resource " + name);
    const source = resolve("src-tauri",entry[0]);
    if (statSync(source).size !== Number(size) || await digest(source) !== sha) {
      throw new Error("Unverified starter data. Check Git LFS for " + name);
    }
  }
}

run("scripts/prepare-viewport-runtime.mjs");
run("node_modules/typescript/bin/tsc","--noEmit");
run("node_modules/vite/bin/vite.js","build","--outDir",frontendRel);
const config = {
  build: {beforeBuildCommand: null, frontendDist: "../" + frontendRel},
  ...(localTools ? {bundle: {useLocalToolsDir: true}} : {}),
};
const settings = JSON.stringify(config);
run(cli,"build","--no-bundle","--no-sign","--config",settings);
const shell = join(target, "release", "forge3d-studio-shell.exe");
const unbundledShellSha256 = await digest(shell);
const nsisShell = join(out, "forge3d-studio-shell.exe");
// Tauri 2.12.4 restores the loose executable after each bundle. Keep the NSIS
// payload it produces so the cached-runtime compile uses the same executable.
const bytes = readFileSync(shell);
const unbundledMarker = Buffer.from("__TAURI_BUNDLE_TYPE_VAR_UNK");
const location = bytes.indexOf(unbundledMarker);
if (location < 0 || bytes.indexOf(unbundledMarker, location + 1) !== -1) {
  throw new Error("Expected one Tauri bundle type marker in the release shell");
}
Buffer.from("__TAURI_BUNDLE_TYPE_VAR_NSS").copy(bytes, location);
writeFileSync(nsisShell, bytes);
const shellSha256 = await digest(nsisShell);
const installers = [];
for (const variant of mode === "both" ? ["Offline","Standard"] : [mode === "offline" ? "Offline" : "Standard"]) {
  const isOffline = variant === "Offline";
  const fromCache = isOffline && useCachedWebView2;
  const bundle = {...config.bundle, ...offline.bundle};
  // Generate Tauri's NSIS script without fetching WebView2, then compile it with the verified payload.
  if (fromCache) {
    // The Windows config supplies silent:true. The merge patch must remove it for Skip.
    bundle.windows = {
      ...bundle.windows, webviewInstallMode: {type:"skip", silent:null},
      nsis: {...bundle.windows.nsis, compression:"none"},
    };
  }
  const options = isOffline ? JSON.stringify({...config, bundle}) : settings;
  run(cli,"bundle","--no-sign","--ci","--bundles","nsis","--config",options);
  const scriptPath = join(target,"release/nsis/x64/installer.nsi");
  let script = readFileSync(scriptPath,"utf8");
  if (fromCache) {
    script = compileWithCachedWebView2(scriptPath, script, shell, nsisShell);
    if (await digest(cachedWebView2) !== cachedWebView2Sha256) throw new Error("Cached WebView2 changed during packaging");
  }
  const strategy = isOffline ? "offlineInstaller" : "downloadBootstrapper";
  if (!script.includes('!define INSTALLWEBVIEW2MODE "' + strategy + '"') ||
      !script.includes('!define WEBVIEW2INSTALLERARGS "/silent"')) {
    throw new Error("Unexpected WebView2 strategy for " + variant);
  }
  if (!script.includes('!define MAINBINARYSRCPATH ' + nsisPath(fromCache ? nsisShell : shell)) ||
      await digest(shell) !== unbundledShellSha256 || await digest(nsisShell) !== shellSha256) {
    throw new Error("Installer shell identity changed for " + variant);
  }
  for (const name of Object.values(offline.bundle.resources)) {
    if (script.includes('/oname=' + name.replaceAll("/", "\\")) !== isOffline) {
      throw new Error("Unexpected resource layout for " + name);
    }
  }
  const setup = fromCache ? join(target,"release/nsis/x64/nsis-output.exe")
    : join(target,"release/bundle/nsis",base.productName+"_"+base.version+"_x64-setup.exe");
  const filename = "Forge3D-Studio-" + base.version + "-Windows-x64-" + variant + ".exe";
  const path = join(out,filename);
  copyFileSync(setup,path);
  const sha256 = await digest(path);
  if (sha256 !== await digest(setup)) throw new Error("Installer copy verification failed");
  copyFileSync(scriptPath,join(out,variant+".nsi"));
  writeFileSync(path+".sha256",sha256+"  "+filename+"\n");
  installers.push({variant,filename,bytes:statSync(path).size,sha256});
  console.log(variant, path, statSync(path).size, sha256);
}
if (git("rev-parse", "HEAD") !== head || JSON.stringify(inputPaths()) !== JSON.stringify(inputs) ||
    JSON.stringify(await hashes(inputs)) !== JSON.stringify(before)) {
  throw new Error("Packaging inputs changed during the build");
}
const frontend = readdirSync(frontendRel, { recursive: true, withFileTypes: true })
  .filter(entry => entry.isFile())
  .map(entry => join(entry.parentPath, entry.name).split(sep).join("/")).sort();
writeFileSync(join(out, "provenance.json"), JSON.stringify({
  head, sourceFingerprint, unbundledShellSha256, shellSha256,
  ...(useCachedWebView2 ? {cachedWebView2Sha256} : {}),
  frontend: await hashes(frontend), installers,
}, null, 2) + "\n");
writeFileSync(join(out,mode+".json"), JSON.stringify(installers,null,2)+"\n");
