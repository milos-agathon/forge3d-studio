// These probes run in the Studio WebView. The desktop driver owns assertions.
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
