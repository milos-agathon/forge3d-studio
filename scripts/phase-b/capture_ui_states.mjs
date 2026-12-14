/**
 * Phase B UI state capture script (zero external npm deps; uses Node 24 WebSocket + Chrome CDP).
 *
 * Serves the built `dist/` bundle, injects deterministic `__TAURI_INTERNALS__`
 * IPC responses matching real engine probe outputs, and captures PNG
 * screenshots + verified DOM assertions for:
 *  - B01: missing, incompatible, limited (public 1.53.1), verified readiness chips & diagnostics
 *  - B02: rejected render job alert with remediation & missing capabilities
 *  - B03: failed final job retaining structured mesh dispositions + preview `[data-mesh-warning]`
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(__dirname, "..", "..");
const DIST = path.join(REPO, "dist");

const CHROME_CANDIDATES = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
];

function findBrowser() {
  for (const p of CHROME_CANDIDATES) {
    if (fs.existsSync(p)) return p;
  }
  throw new Error("No headless Chromium/Edge binary found for UI state capture");
}

function mimeType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return (
    {
      ".html": "text/html; charset=utf-8",
      ".js": "application/javascript; charset=utf-8",
      ".mjs": "application/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".woff2": "font/woff2",
      ".svg": "image/svg+xml",
      ".png": "image/png",
      ".json": "application/json",
    }[ext] || "application/octet-stream"
  );
}

function startStaticServer(rootDir) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => {
      const reqPath = (req.url || "/").split("?")[0];
      const rel = reqPath === "/" ? "index.html" : reqPath.replace(/^\/+/, "");
      const filePath = path.join(rootDir, rel);
      if (!filePath.startsWith(rootDir + path.sep) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }
      res.writeHead(200, { "Content-Type": mimeType(filePath) });
      fs.createReadStream(filePath).pipe(res);
    });
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function launchChrome(browserExe, userDataDir) {
  return new Promise((resolve, reject) => {
    const proc = spawn(
      browserExe,
      [
        "--headless=new",
        "--disable-gpu",
        "--disable-background-networking",
        "--disable-extensions",
        "--proxy-server=127.0.0.1:9",
        "--remote-debugging-address=127.0.0.1",
        "--no-first-run",
        "--no-default-browser-check",
        "--window-size=1440,900",
        "--remote-debugging-port=0",
        `--user-data-dir=${userDataDir}`,
        "about:blank",
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let stderr = "";
    let done = false;
    const finish = (wsUrl) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poller);
      resolve({ proc, wsUrl });
    };
    const portFile = path.join(userDataDir, "DevToolsActivePort");
    const poller = setInterval(() => {
      try {
        if (fs.existsSync(portFile)) {
          const lines = fs.readFileSync(portFile, "utf8").trim().split(/\r?\n/);
          if (lines.length >= 2 && lines[0] && lines[1]) {
            finish(`ws://127.0.0.1:${lines[0].trim()}${lines[1].trim()}`);
          }
        }
      } catch {}
    }, 100);
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      clearInterval(poller);
      proc.kill();
      reject(new Error(`Chrome DevTools did not start within 25s: ${stderr}`));
    }, 25000);
    proc.stderr.on("data", (chunk) => {
      stderr += chunk.toString("utf8");
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) finish(m[1]);
    });
    proc.on("exit", (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      clearInterval(poller);
      reject(new Error(`Chrome exited early (${code}): ${stderr}`));
    });
  });
}

class CdpClient {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map();
    ws.addEventListener("message", (evt) => {
      const msg = JSON.parse(evt.data);
      if (msg.id && this.pending.has(msg.id)) {
        const { resolve, reject } = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    });
  }

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", reject, { once: true });
    });
    return new CdpClient(ws);
  }

  send(method, params = {}, sessionId = undefined) {
    const id = this.nextId++;
    const payload = { id, method, params };
    if (sessionId) payload.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify(payload));
    });
  }

  close() {
    this.ws.close();
  }
}

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";

function makeSessionState(viewportMode = "solid") {
  return {
    sessionId: 1,
    snapshotSequence: 1,
    projectSequence: 1,
    selectionOrder: 0,
    revision: 2,
    dirty: false,
    path: "D:\\projects\\phase-b-scene.f3d",
    historyLen: 0,
    canUndo: false,
    canRedo: false,
    undoLabel: null,
    redoLabel: null,
    project: {
      format: "forge3d-studio-project",
      schemaVersion: 1,
      id: "00000000-0000-4000-8000-000000000001",
      name: "Phase B Safeguards",
      createdUnixMs: 1700000000000,
      updatedUnixMs: 1700000000000,
      workspace: "forge3d",
      scene: {
        id: "00000000-0000-4000-8000-000000000002",
        name: "Scene",
        activeCamera: "00000000-0000-4000-8000-000000000003",
        objects: [
          {
            id: "00000000-0000-4000-8000-000000000003",
            name: "Main Camera",
            parent: null,
            visible: true,
            locked: false,
            transform: {
              translation: { x: 0, y: 0, z: 0 },
              rotationDeg: { x: 0, y: 0, z: 0 },
              scale: { x: 1, y: 1, z: 1 },
            },
            kind: { type: "camera", fovDeg: 45, near: 0.1, far: 100000 },
          },
          {
            id: "00000000-0000-4000-8000-000000000006",
            name: "Sun",
            parent: null,
            visible: true,
            locked: false,
            transform: {
              translation: { x: 0, y: 0, z: 0 },
              rotationDeg: { x: -35, y: 135, z: 0 },
              scale: { x: 1, y: 1, z: 1 },
            },
            kind: { type: "light", kind: "directional", color: [1, 0.97, 0.92], intensity: 3.0 },
          },
          {
            id: "00000000-0000-4000-8000-000000000004",
            name: "Bryce DEM",
            parent: null,
            visible: true,
            locked: false,
            transform: {
              translation: { x: 0, y: 0, z: 0 },
              rotationDeg: { x: 0, y: 0, z: 0 },
              scale: { x: 1, y: 1, z: 1 },
            },
            kind: {
              type: "terrain",
              asset: "00000000-0000-4000-8000-000000000010",
              zScale: 1.0,
              overlay: null,
              dimensions: [64, 64],
              elevationRange: [0, 100],
            },
          },
          {
            id: "00000000-0000-4000-8000-000000000005",
            name: "WatchTower",
            parent: null,
            visible: true,
            locked: false,
            transform: {
              translation: { x: 0, y: 0, z: 0 },
              rotationDeg: { x: 0, y: 0, z: 0 },
              scale: { x: 1, y: 1, z: 1 },
            },
            kind: {
              type: "mesh",
              source: { type: "gltf", asset: "00000000-0000-4000-8000-000000000011", node: null },
              material: { baseColor: [0.8, 0.8, 0.8], roughness: 0.5, metallic: 0, texture: null },
            },
          },
        ],
      },
      assets: [
        {
          id: "00000000-0000-4000-8000-000000000010",
          kind: "dem",
          name: "Bryce_Canyon_1024.tif",
          path: "D:\\assets\\Bryce_Canyon_1024.tif",
          byteSize: 4096,
        },
        {
          id: "00000000-0000-4000-8000-000000000011",
          kind: "mesh",
          name: "watchtower.glb",
          path: "D:\\assets\\watchtower.glb",
          byteSize: 2048,
        },
      ],
      cartography: [],
      render: {
        width: 960,
        height: 600,
        exposure: 1.35,
        shadows: true,
        sky: true,
        iblIntensity: 1.0,
        environment: null,
        environmentBackgroundIntensity: 1.0,
        stillAov: { albedo: false, normal: false, depth: true },
        stillDenoise: false,
        shadowTechnique: "PCF",
        shadowResolution: 2048,
        sunVisibility: false,
        sunVisibilityDistance: 2000,
        sunVisibilitySteps: 32,
        skyModel: "hosek",
        skyTurbidity: 2.0,
        skyGroundAlbedo: 0.3,
        skyExposure: 0.08,
        water: { enabled: false, level: 0, slopeThreshold: 0.18, roughness: 0.35 },
        clouds: { enabled: false, shadows: true, coverage: 0.5, density: 0.5, shadowStrength: 0.35, quality: "medium" },
        fog: { enabled: false, density: 0.5, reach: 0.5, inscatter: [1, 1, 1] },
        bloom: { enabled: false, threshold: 0.8, softness: 0.2, intensity: 0.3 },
        vignette: 0,
      },
      viewport: {
        mode: viewportMode,
        gridVisible: true,
        hillshade: true,
      },
      selection: [],
      timeline: { fps: 24, length: 48, playhead: 0, tracks: [] },
    },
  };
}

function makeCapabilities(verifiedList) {
  const all = [
    "render.terrain_still",
    "render.keyed_frame",
    "mesh.camera_projection",
    "io.write_hdr",
    "sky.hdri_backdrop",
    "lighting.ibl_intensity",
    "frame.in_memory_aov",
    "frame.terrain_projection",
    "aov.albedo",
    "aov.normal",
    "aov.depth",
    "denoise.oidn_runtime",
  ];
  const out = {};
  for (const cap of all) {
    out[cap] = {
      status: verifiedList.includes(cap) ? "verified" : "unsupported",
      probeKind: "behavior_probe",
      detail: verifiedList.includes(cap) ? "verified" : "unsupported",
    };
  }
  return out;
}

const ENGINE_SCENARIOS = {
  missing: {
    available: false,
    readiness: "missing",
    contractVersion: "1.0.0",
    python: "C:\\missing\\python.exe",
    packageVersion: null,
    viewerBinary: null,
    backend: null,
    adapter: null,
    detail: "could not run C:\\missing\\python.exe: file not found",
    remediation: "Install forge3d, rasterio and Pillow in a dedicated Python environment and set FORGE3D_STUDIO_PYTHON.",
    capabilities: makeCapabilities([]),
    identity: null,
  },
  incompatible: {
    available: false,
    readiness: "incompatible",
    contractVersion: "1.0.0",
    python: "D:\\venv\\Scripts\\python.exe",
    packageVersion: "0.0.0-shadow",
    viewerBinary: null,
    backend: null,
    adapter: null,
    detail: "forge3d native module could not be loaded: No module named 'forge3d._forge3d'",
    remediation: "Select a compatible Forge3D wheel (not an unbuilt folder) via FORGE3D_STUDIO_PYTHON.",
    capabilities: makeCapabilities([]),
    identity: {
      pythonExecutable: "D:\\venv\\Scripts\\python.exe",
      packageVersion: "0.0.0-shadow",
      forge3dFile: "D:\\shadow\\forge3d\\__init__.py",
      nativeExtensionPath: "",
      nativeExtensionSha256: "",
      adapter: "",
      backend: "",
      contractVersion: "1.0.0",
      fingerprint: "273c3f10b8f26ddf3c16e116981dff01727d64dd67ea9761ba7fa1bba4e3ad50",
    },
  },
  limited: {
    available: true,
    readiness: "limited",
    contractVersion: "1.0.0",
    python: "D:\\venv\\Scripts\\python.exe",
    packageVersion: "1.53.1",
    viewerBinary: null,
    backend: "Vulkan",
    adapter: "NVIDIA GeForce RTX 3070",
    detail: "engine limited (basic terrain stills ready; unavailable: aov.albedo, aov.depth, aov.normal, denoise.oidn_runtime, frame.in_memory_aov, io.write_hdr, lighting.ibl_intensity, mesh.camera_projection, sky.hdri_backdrop)",
    remediation: "Basic terrain stills are supported on this engine, but unverified advanced features are blocked until a qualified Forge3D build is selected.",
    capabilities: makeCapabilities(["render.terrain_still", "render.keyed_frame", "frame.terrain_projection"]),
    identity: {
      pythonExecutable: "D:\\venv\\Scripts\\python.exe",
      packageVersion: "1.53.1",
      forge3dFile: "D:\\wheels\\public-1.53.1\\forge3d\\__init__.py",
      nativeExtensionPath: "D:\\wheels\\public-1.53.1\\forge3d\\_forge3d.pyd",
      nativeExtensionSha256: "6b498e32328a039ae4db6153dccda98ba976717c6c28fcf6b7eb4ac094471ff1",
      adapter: "NVIDIA GeForce RTX 3070",
      backend: "Vulkan",
      driverVersion: "610.60",
      contractVersion: "1.0.0",
      fingerprint: "c0ba556a1e4988c442083dfb7f0ce9cfac0886cc382df8d325a0badb444729c9",
    },
  },
  verified: {
    available: true,
    readiness: "verified",
    contractVersion: "1.0.0",
    python: "D:\\venv\\Scripts\\python.exe",
    packageVersion: "1.49.0",
    viewerBinary: null,
    backend: "Vulkan",
    adapter: "NVIDIA GeForce RTX 3070",
    detail: "engine verified (all contract capabilities ready)",
    remediation: null,
    capabilities: makeCapabilities([
      "render.terrain_still",
      "render.keyed_frame",
      "mesh.camera_projection",
      "io.write_hdr",
      "sky.hdri_backdrop",
      "lighting.ibl_intensity",
      "frame.in_memory_aov",
      "frame.terrain_projection",
      "aov.albedo",
      "aov.normal",
      "aov.depth",
      "denoise.oidn_runtime",
    ]),
    identity: {
      pythonExecutable: "D:\\venv\\Scripts\\python.exe",
      packageVersion: "1.49.0",
      forge3dFile: "D:\\wheels\\pinned-control\\forge3d\\__init__.py",
      nativeExtensionPath: "D:\\wheels\\pinned-control\\forge3d\\_forge3d.pyd",
      nativeExtensionSha256: "2c821c7f9a14dc79cd69faa535309ec43e7e73f1fcd159fec8343c7cb084a3f4",
      adapter: "NVIDIA GeForce RTX 3070",
      backend: "Vulkan",
      driverVersion: "610.60",
      contractVersion: "1.0.0",
      fingerprint: "e4ad6a05f16436fb3363adf103b12d62a2abf4dc1e57618a0d21f5a504dc8bed",
    },
  },
};

function buildMockInitScript(scenario) {
  return `
    window.__capturedErrors = [];
    window.__invokeLog = [];
    window.addEventListener("error", (e) => window.__capturedErrors.push(String(e.message || e.error)));
    window.addEventListener("unhandledrejection", (e) => window.__capturedErrors.push(String(e.reason)));
    window.__TAURI_INTERNALS__ = {
      transformCallback: () => 1,
      invoke: async (cmd, args) => {
        window.__invokeLog.push(cmd);
        const S = ${JSON.stringify(scenario)};
        switch (cmd) {
          case "shell_info":
            return { version: "0.1.0-phase-b", engineContractVersion: "1.0.0", platform: "windows" };
          case "forge3d_probe":
          case "engine_status":
            return S.engine;
          case "initial_session":
            return [S.session?.sessionId ?? 0, S.session ?? null];
          case "project_state":
            return S.session;
          case "scene_presets":
            return [];
          case "list_recovery":
            return [];
          case "autosave_status":
            return { enabled: true, intervalSeconds: 120, lastWriteUnixMs: 1700000000000, lastError: null };
          case "capability_table":
            return null;
          case "check_assets":
            return [];
          case "render_status":
            return { running: false, dem: null, diagnostics: [] };
          case "render_policy":
            return 1;
          case "terrain_preview": {
            const res = Math.max(8, Number(args?.resolution || 96));
            return {
              ok: true,
              width: res,
              height: res,
              heights: new Array(res * res).fill(20),
              minElevation: 0,
              maxElevation: 100,
              extentMeters: [400, 400],
              spanXz: [400, 400],
              originXz: [0, 0],
              spanMetresPerUnit: 1,
              resolution: res,
            };
          }
          case "plugin:dialog|save":
            return "D:/out/still.png";
          case "check_render_admission":
            if (S.admission) return S.admission;
            if (args.reserve) window.__reservation = args;
            return { admitted: true, status: "ok", engineFingerprint: S.engine.identity.fingerprint,
              requiredCapabilities: ["render.terrain_still"], missingCapabilities: [] };
          case "render_job_control":
            if (args.jobId !== window.__reservation?.jobId) return false;
            delete window.__reservation;
            return true;
          case "render_frame":
            return S.previewFrame || {
              width: 4,
              height: 4,
              ms: 12.5,
              renderPath: "plain",
              temporal: false,
              png: "${TINY_PNG_B64}",
              meshReport: null,
              plateComposited: false,
            };
          case "render_still":
            if (!args.jobId || args.jobId !== window.__reservation?.jobId ||
                args.requestId !== window.__reservation.requestId) throw new Error("Missing UI fixture reservation");
            if (S.stillError) {
              Object.assign(S.stillError.receipt, {jobId: args.jobId, requestId: args.requestId});
              throw S.stillError;
            }
            return { width: 4, height: 4, ms: 20, renderPath: "plain", temporal: false, png: "${TINY_PNG_B64}", path: "D:/out/still.png", outputFiles: ["D:/out/still.png", "D:/out/still.json"] };
          default:
            return null;
        }
      },
    };
  `;
}

async function runScenario(cdp, baseUrl, outPng, scenario, postActionJs) {
  const { targetId } = await cdp.send("Target.createTarget", { url: "about:blank" });
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId, flatten: true });
  try {
    await cdp.send("Page.enable", {}, sessionId);
    await cdp.send("Runtime.enable", {}, sessionId);
    await cdp.send(
      "Emulation.setDeviceMetricsOverride",
      { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false },
      sessionId,
    );
    await cdp.send(
      "Page.addScriptToEvaluateOnNewDocument",
      { source: buildMockInitScript(scenario) },
      sessionId,
    );
    await cdp.send("Page.navigate", { url: baseUrl }, sessionId);

    // Wait for statusbar chip to mount AND engine probe to finish
    for (let i = 0; i < 60; i++) {
      const check = await cdp.send(
        "Runtime.evaluate",
        {
          expression: `(() => {
            const chip = document.querySelector("[data-engine-readiness]");
            const label = document.querySelector(".status-engine");
            return Boolean(chip && label && !/probing/i.test(label.textContent || ""));
          })()`,
          returnByValue: true,
        },
        sessionId,
      );
      if (check?.result?.value === true) break;
      await new Promise((r) => setTimeout(r, 150));
    }
    await new Promise((r) => setTimeout(r, 350));

    let extra = {};
    if (postActionJs) {
      const res = await cdp.send(
        "Runtime.evaluate",
        { expression: postActionJs, awaitPromise: true, returnByValue: true },
        sessionId,
      );
      extra = res?.result?.value ?? {};
      await new Promise((r) => setTimeout(r, 300));
    }

    const domRes = await cdp.send(
      "Runtime.evaluate",
      {
        expression: `(() => {
          const chip = document.querySelector("[data-engine-readiness]");
          const label = document.querySelector(".status-engine");
          const alerts = [...document.querySelectorAll("[role='alert']")].map(el => el.textContent?.trim());
          const meshWarn = document.querySelector("[data-mesh-warning]")?.textContent?.trim() || null;
          const queueErrors = [...document.querySelectorAll(".render-job__error")].map(el => el.textContent?.trim());
          const queueCaps = [...document.querySelectorAll(".render-job__caps")].map(el => el.textContent?.trim());
          const queueMeshes = [...document.querySelectorAll(".render-job__meshes")].map(el => el.textContent?.trim());
          return {
            readinessAttr: chip?.getAttribute("data-engine-readiness") || null,
            chipText: chip?.textContent?.trim() || null,
            chipTitle: chip?.getAttribute("title") || null,
            statusLabel: label?.textContent?.trim() || null,
            alerts,
            meshWarning: meshWarn,
            queueErrors,
            queueCaps,
            queueMeshes,
            pageErrors: window.__capturedErrors || [],
            invokeLog: window.__invokeLog || [],
            bodyTextSample: (document.body?.innerText || "").slice(0, 300),
          };
        })()`,
        returnByValue: true,
      },
      sessionId,
    );

    const shot = await cdp.send("Page.captureScreenshot", { format: "png" }, sessionId);
    const pngBuf = Buffer.from(shot.data, "base64");
    fs.writeFileSync(outPng, pngBuf);
    const sha256 = crypto.createHash("sha256").update(pngBuf).digest("hex");

    return {
      screenshot: outPng,
      bytes: pngBuf.length,
      sha256,
      dom: domRes?.result?.value ?? null,
      extra,
    };
  } finally {
    await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
  }
}

async function main() {
  const outDir = process.argv[2];
  if (!outDir) {
    console.error("Usage: node capture_ui_states.mjs <output-dir>");
    process.exit(2);
  }
  if (!fs.existsSync(path.join(DIST, "index.html"))) {
    console.error(`Missing built dist/ at ${DIST}; run npm run build first`);
    process.exit(2);
  }
  fs.mkdirSync(outDir, { recursive: true });
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), "forge3d-chrome-profile-"));
  const browserExe = findBrowser();
  const { server, url } = await startStaticServer(DIST);
  let chrome = null;
  let cdp = null;
  try {
    chrome = await launchChrome(browserExe, tmpProfile);
    cdp = await CdpClient.connect(chrome.wsUrl);
    const results = {};

    // B01: 4 engine readiness states
    for (const tier of ["missing", "incompatible", "limited", "verified"]) {
      const pngPath = path.join(outDir, `ui-b01-${tier}.png`);
      results[`b01_${tier}`] = await runScenario(
        cdp,
        url,
        pngPath,
        { engine: ENGINE_SCENARIOS[tier], session: makeSessionState("solid") },
        null,
      );
      if (results[`b01_${tier}`].dom?.readinessAttr !== tier) {
        throw new Error(`Expected readinessAttr=${tier}, got ${JSON.stringify(results[`b01_${tier}`].dom)}`);
      }
    }

    // B02: Rejected render on limited 1.53.1 (via top-bar "Render" button -> admission rejection -> RenderQueue alert)
    const b02Png = path.join(outDir, "ui-b02-rejected-job.png");
    const b02Admission = {
      admitted: false,
      status: "unsupported",
      requiredCapabilities: ["aov.depth", "frame.in_memory_aov", "frame.terrain_projection", "mesh.camera_projection", "render.terrain_still"],
      missingCapabilities: ["aov.depth", "frame.in_memory_aov", "mesh.camera_projection"],
      engineFingerprint: ENGINE_SCENARIOS.limited.identity.fingerprint,
      error: {
        code: "aov_unavailable",
        message: "Render rejected: selected Forge3D engine (1.53.1) does not verify required capabilities [aov.depth, frame.in_memory_aov, mesh.camera_projection].",
        retryable: false,
        missingCapabilities: ["aov.depth", "frame.in_memory_aov", "mesh.camera_projection"],
        remediation: "Select a qualified Forge3D build or disable AOVs and meshes.",
      },
    };
    results.b02_rejected_job = await runScenario(
      cdp,
      url,
      b02Png,
      { engine: ENGINE_SCENARIOS.limited, session: makeSessionState("solid"), admission: b02Admission },
      `(async () => {
        const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "Render");
        if (btn) btn.click();
        for (let i = 0; i < 20; i++) {
          if (document.querySelector(".render-job__error")) return { clickedRender: true, foundAlert: true };
          await new Promise(r => setTimeout(r, 150));
        }
        return { clickedRender: Boolean(btn), foundAlert: false };
      })()`,
    );

    // B03a: Failed final export job retaining structured mesh dispositions in RenderQueue receipt UI
    const b03JobPng = path.join(outDir, "ui-b03-failed-mesh-job.png");
    results.b03_failed_mesh_job = await runScenario(
      cdp,
      url,
      b03JobPng,
      {
        engine: ENGINE_SCENARIOS.verified,
        session: makeSessionState("solid"),
        stillError: {
          code: "mesh_missing_or_failed",
          status: "failed",
          message: "mesh_missing_or_failed: requested mesh(es) did not render: WatchTower (00000000-0000-4000-8000-000000000005: failed_import - watchtower.glb missing)",
          outputFiles: [],
          meshReport: {
            requestedIds: ["00000000-0000-4000-8000-000000000005"],
            renderedIds: [],
            dispositions: [
              {
                objectId: "00000000-0000-4000-8000-000000000005",
                name: "WatchTower",
                disposition: "failed_import",
                reason: "watchtower.glb missing",
              },
            ],
          },
          receipt: {
            contractVersion: "1.0.0",
            jobId: "job-b03-ui",
            requestId: "req-b03-ui",
            sessionId: 1,
            revision: 2,
            sequence: 1,
            kind: "still",
            requiredCapabilities: ["mesh.camera_projection", "render.terrain_still"],
            expectedFiles: ["D:/out/still.png", "D:/out/still.json"],
            publishedFiles: [],
            status: "failed",
            meshReport: {
              requestedIds: ["00000000-0000-4000-8000-000000000005"],
              renderedIds: [],
              dispositions: [
                {
                  objectId: "00000000-0000-4000-8000-000000000005",
                  name: "WatchTower",
                  disposition: "failed_import",
                  reason: "watchtower.glb missing",
                },
              ],
            },
          },
        },
      },
      `(async () => {
        const btn = [...document.querySelectorAll("button")].find(b => (b.textContent || "").trim() === "Render");
        if (btn) btn.click();
        for (let i = 0; i < 20; i++) {
          if (document.querySelector(".render-job__meshes")) return { clickedRender: true, foundMeshList: true };
          await new Promise(r => setTimeout(r, 150));
        }
        return { clickedRender: Boolean(btn), foundMeshList: false };
      })()`,
    );

    // B03b: Preview mode showing persistent [data-mesh-warning] naming omitted WatchTower
    const b03Png = path.join(outDir, "ui-b03-preview-mesh-warning.png");
    results.b03_preview_warning = await runScenario(
      cdp,
      url,
      b03Png,
      {
        engine: ENGINE_SCENARIOS.verified,
        session: makeSessionState("rendered"),
        previewFrame: {
          width: 4,
          height: 4,
          ms: 15.2,
          renderPath: "plain",
          temporal: false,
          png: TINY_PNG_B64,
          source: {
            sessionId: 1,
            terrainId: "00000000-0000-4000-8000-000000000004",
          },
          plateComposited: false,
          meshReport: {
            requestedIds: ["00000000-0000-4000-8000-000000000005"],
            renderedIds: [],
            dispositions: [
              {
                objectId: "00000000-0000-4000-8000-000000000005",
                name: "WatchTower",
                disposition: "failed_import",
                reason: "watchtower.glb missing",
              },
            ],
          },
        },
      },
      `(async () => {
        for (let i = 0; i < 30; i++) {
          if (document.querySelector("[data-mesh-warning]")) return { foundWarning: true };
          await new Promise(r => setTimeout(r, 150));
        }
        return { foundWarning: false };
      })()`,
    );

    const summaryPath = path.join(outDir, "dom-assertions.json");
    fs.writeFileSync(summaryPath, JSON.stringify(results, null, 2), "utf8");
    for (const [name, result] of Object.entries(results)) {
      if (!result.dom?.invokeLog.includes("initial_session") || result.dom.pageErrors.length) {
        throw new Error(`Invalid Studio startup for ${name}: ${JSON.stringify(result.dom)}`);
      }
    }
    if (!results.b02_rejected_job.dom?.alerts?.some((a) => /Render rejected/i.test(a))) {
      throw new Error(`b02_rejected_job did not render rejection alert: ${JSON.stringify(results.b02_rejected_job.dom)}`);
    }
    if (!results.b03_failed_mesh_job.dom?.queueMeshes?.some((m) => /WatchTower/i.test(m))) {
      throw new Error(`b03_failed_mesh_job did not render omitted mesh disposition list: ${JSON.stringify(results.b03_failed_mesh_job.dom)}`);
    }
    if (!results.b03_preview_warning.dom?.meshWarning || !/WatchTower/i.test(results.b03_preview_warning.dom.meshWarning)) {
      throw new Error(`b03_preview_warning did not render persistent data-mesh-warning naming WatchTower: ${JSON.stringify(results.b03_preview_warning.dom)}`);
    }
    console.log(JSON.stringify({ ok: true, summaryPath, captures: Object.keys(results) }));
  } finally {
    if (cdp) {
      try { cdp.close(); } catch {}
    }
    if (chrome) {
      try { chrome.proc.kill(); } catch {}
      await new Promise((r) => setTimeout(r, 300));
    }
    server.close();
    try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {}
  }
}

export { CdpClient, findBrowser, launchChrome, makeSessionState, startStaticServer };

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch((err) => {
  console.error(err);
  process.exit(1);
});
