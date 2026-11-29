// Runs in the desktop WebView against either installed package, as-is.
export async function materialMaskProbe(packageUrl) {
  const api = await import(packageUrl);
  const runtime = await api.Forge3DRuntime.create(new OffscreenCanvas(32, 32), {
    width: 32, height: 32, clearColor: [0, 0, 0, 0], alphaMode: "premultiplied",
  });
  try {
    const materials = new api.MaterialCollection();
    materials.set("mask", {
      id: "mask", alphaMode: "mask", alphaCutoff: .7, doubleSided: false,
      textures: {
        baseColor: { width: 2, height: 1, format: "rgba8unorm", colorSpace: "linear",
          data: new Uint8Array([255, 255, 255, 153, 255, 255, 255, 204]), generateMipmaps: false },
        sampler: { minFilter: "nearest", magFilter: "nearest" },
      },
    });
    const snapshot = materials.snapshot();
    const surface = snapshot.materials.find(entry => entry.slot === "mask").material;
    runtime.setMaterials(snapshot);
    runtime.setCamera(new api.Camera({ position: [0, 0, 3], target: [0, 0, 0], up: [0, 1, 0],
      fovYDegrees: 45, near: .1, far: 10 }).toInput());
    const layer = new api.MeshLayer({ positions: new Float32Array([-1,-1,0, 1,-1,0, 1,1,0, -1,1,0]),
      indices: new Uint32Array([0,1,2,0,2,3]), normals: new Float32Array([0,0,1, 0,0,1, 0,0,1, 0,0,1]),
      uvs: new Float32Array([0,1, 1,1, 1,0, 0,0]),
    }, { materialIndex: 1 });
    try {
      runtime.setScatterBatches([layer.toBatch()]);
      runtime.render();
      const rgba = await runtime.readRgba();
      return { retainedMode: surface.alphaMode ?? null, retainedCutoff: surface.alphaCutoff ?? null,
        left: Array.from(rgba.slice(4 * (16 * 32 + 10), 4 * (16 * 32 + 10) + 4)),
        right: Array.from(rgba.slice(4 * (16 * 32 + 22), 4 * (16 * 32 + 22) + 4)) };
    } finally { layer.dispose(); }
  } finally { runtime.dispose(); }
}
