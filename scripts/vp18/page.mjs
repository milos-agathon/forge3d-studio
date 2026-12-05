// These probes run in the Studio WebView. The desktop driver owns assertions.
export function replayState(role, terrainIds) {
  const field = role === "field";
  const gpu = role === "candidate";
  const d = field ? window.__vp01FieldDiagnostics?.() : window.forge3dViewportDiagnostics?.();
  if (!d) return null;
  const runtime = d.runtime;
  const submission = d.terrainViewport?.diagnosticSubmission;
  const readback = d.terrainViewport?.diagnosticRuntime;
  const capabilities = readback?.getCapabilities();
  const canvas = gpu ? document.querySelector(".viewport-canvas--terrain") : runtime?.renderer.domElement;
  if (!canvas) return null;
  const camera = gpu ? d.frame.camera : runtime.camera;
  const mesh = id => runtime?.objects.get(id)?.children.find(child => child.userData.elevation);
  const backend = document.querySelector("[data-viewport-backend]")?.textContent.trim();
  return {
    backend: field ? "Field Instrument · three.js" : backend,
    api: gpu ? window.__vp01Contexts?.find(context => context.requested === "webgpu" && context.result)?.result
      : runtime.renderer.getContext().constructor.name,
    ...(gpu && { deviceState: capabilities?.deviceState, adapter: capabilities?.adapterInfo }),
    mode: document.querySelector('[aria-label="Viewport mode"] .is-active')?.textContent.trim().toLowerCase(),
    viewport: canvas.getBoundingClientRect().toJSON(),
    size: [canvas.width, canvas.height],
    dpr: devicePixelRatio,
    eye: gpu ? camera.eye : camera.position.toArray(),
    aim: gpu ? camera.aim.orbitTarget : runtime.orbit.target.toArray(),
    terrainIds: gpu ? [submission?.terrain?.objectId].filter(Boolean) : terrainIds.filter(id => mesh(id)?.visible),
    editorPresent: !!runtime,
    visible: !canvas.hidden,
    frame: submission?.sequence,
  };
}

export function setPose(role, eye, aim) {
  if (role !== "field") {
    window.forge3dViewportDiagnostics().setOrbitPose(eye, aim);
    return;
  }
  const { runtime } = window.__vp01FieldDiagnostics();
  runtime.camera.position.fromArray(eye);
  runtime.orbit.target.fromArray(aim);
  runtime.orbit.update();
  runtime.needsRender = true;
}

export function measureEditor(role, terrains) {
  const { runtime } = role === "field" ? window.__vp01FieldDiagnostics() : window.forge3dViewportDiagnostics();
  const { camera, renderer } = runtime;
  const { width, height } = renderer.domElement;
  const vector = camera.position.clone();
  return terrains.flatMap(({ uuid, landmarks }) => {
    const terrain = runtime.objects.get(uuid).children.find(item => item.userData.elevation);
    const positions = terrain.geometry.attributes.position;
    const n = Math.sqrt(positions.count);
    const { min, scale } = terrain.userData.elevation;
    return landmarks.map(({ name, sourceSample: [col, row] }) => {
      const index = Math.round(col * (n - 1) / 95) + n * Math.round(row * (n - 1) / 95);
      vector.fromBufferAttribute(positions, index);
      const rawElevation = min + vector.y / scale;
      terrain.localToWorld(vector);
      const world = vector.toArray();
      vector.project(camera);
      const pixel = [(1 + vector.x) * width / 2, (1 - vector.y) * height / 2];
      return { uuid, name, grid: n, rawElevation, world, pixel };
    });
  });
}

export async function projectWebGpu(points) {
  const { Camera } = await import("/forge3d-web/index.js");
  const { camera, placement, width, height } = window.forge3dViewportDiagnostics().terrainViewport.diagnosticSubmission;
  const submitted = Camera.fromInput(camera);
  return points.map(world => {
    const point = world.map((v, i) => (v - placement.translation[i]) / placement.scale);
    const { x, y } = submitted.worldToScreen(point, { width, height });
    return [Math.floor(x), Math.floor(y)];
  });
}

export function supplySaveDialogPath(path) {
  const fetch = window.fetch;
  window.fetch = function (resource, init) {
    const url = new URL(resource instanceof Request ? resource.url : resource, location.href);
    if (url.hostname !== "ipc.localhost" || decodeURIComponent(url.pathname) !== "/plugin:dialog|save") {
      return fetch.apply(this, arguments);
    }
    window.fetch = fetch;
    return Promise.resolve(new Response(JSON.stringify(path), {
      headers: { "Content-Type": "application/json", "Tauri-Response": "ok" },
    }));
  };
}

export async function readEditorFrame(role) {
  const { runtime } = role === "field" ? window.__vp01FieldDiagnostics() : window.forge3dViewportDiagnostics();
  const { renderer } = runtime;
  const rgba = await new Promise((resolve, reject) => {
    const draw = renderer.render;
    const timer = setTimeout(() => {
      renderer.render = draw;
      reject(Error("Timed out reading the WebGL framebuffer"));
    }, 5000);
    renderer.render = function (...args) {
      const result = draw.apply(this, args);
      if (args[0] !== runtime.scene) return result;
      clearTimeout(timer);
      renderer.render = draw;
      const gl = renderer.getContext();
      const { drawingBufferWidth: width, drawingBufferHeight: height } = gl;
      const pixels = new Uint8Array(width * height * 4);
      gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
      const topDown = new Uint8Array(pixels.length);
      const stride = 4 * width;
      for (let y = 0; y < height; y++) {
        topDown.set(pixels.subarray(y * stride, (y + 1) * stride), (height - 1 - y) * stride);
      }
      resolve(topDown);
      return result;
    };
    runtime.needsRender = true;
  });
  let bytes = "";
  for (let i = 0; i < rgba.length; i += 32768) bytes += String.fromCharCode(...rgba.subarray(i, i + 32768));
  return btoa(bytes);
}
