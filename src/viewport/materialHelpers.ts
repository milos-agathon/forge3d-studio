/// <reference types="@webgpu/types" />
import type { Camera, MaterialInput, TerrainDataset, TextureImageSnapshot, TextureSamplerConfig } from "@forge3d/web";
import type { buildObjects, helperVectors } from "./viewportObjects";
import shader from "./materialHelpers.wgsl?raw";

type Scene = ReturnType<typeof buildObjects>;
type Helpers = ReturnType<typeof helperVectors>;
const premultiplied: GPUBlendState = {
  color: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
  alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
};
const layerFormat: GPUTextureFormat = "rgba8unorm";
const depthFormat: GPUTextureFormat = "depth24plus";
type CoverageTexture = { texture: GPUTexture; group: GPUBindGroup };

/** W11 tone-maps the whole capture, including W12 vectors. Paint Material
 * helpers on the same WebGPU device after W11, using the submitted faces and
 * admitted terrain for depth. The layer also supplies diagnostic readbacks. */
export class MaterialHelpers {
  private context: GPUCanvasContext;
  private device: GPUDevice;
  private uniform: GPUBuffer;
  private terrainPipeline: GPURenderPipeline;
  private surfacePipeline: GPURenderPipeline;
  private strokePipeline: GPURenderPipeline;
  private compositePipeline: GPURenderPipeline;
  private surfaceGroup: GPUBindGroup;
  private strokeGroup: GPUBindGroup;
  private terrainGroup?: GPUBindGroup;
  private compositeGroup?: GPUBindGroup;
  private layer?: GPUTexture;
  private depth?: GPUTexture;
  private heights?: GPUTexture;
  private grid?: TerrainDataset;
  private batches?: Scene["batches"];
  private vertices?: GPUBuffer;
  private indices?: GPUBuffer;
  private surfaceRanges: { group: GPUBindGroup; first: number; count: number }[] = [];
  private readonly white: CoverageTexture;
  private readonly coverageTextures = new Map<MaterialInput, CoverageTexture>();
  private helpers?: Helpers;
  private strokes?: GPUBuffer;
  private strokeDirection?: number[];

  constructor(canvas: HTMLCanvasElement) {
    this.context = canvas.getContext("webgpu")!;
    const config = this.context.getConfiguration()!;
    const device = this.device = config.device;
    const module = device.createShaderModule({ label: "Studio material helpers", code: shader });
    this.uniform = device.createBuffer({ size: 96, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const depthStencil: GPUDepthStencilState = { format: depthFormat, depthWriteEnabled: true, depthCompare: "less-equal" };
    this.terrainPipeline = device.createRenderPipeline({ label: "Studio helper terrain depth", layout: "auto",
      vertex: { module, entryPoint: "terrain" }, depthStencil });
    this.surfacePipeline = device.createRenderPipeline({ label: "Studio helper surfaces", layout: "auto",
      vertex: { module, entryPoint: "surface", buffers: [{ arrayStride: 48, attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x3" }, { shaderLocation: 1, offset: 12, format: "float32x4" },
        { shaderLocation: 2, offset: 28, format: "float32x2" }, { shaderLocation: 3, offset: 36, format: "float32x3" },
      ] }] }, fragment: { module, entryPoint: "surfaceColor", targets: [{ format: layerFormat }] }, depthStencil });
    this.strokePipeline = device.createRenderPipeline({ label: "Studio helper strokes", layout: "auto",
      vertex: { module, entryPoint: "stroke", buffers: [{ arrayStride: 40, stepMode: "instance", attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x3" }, { shaderLocation: 1, offset: 12, format: "float32x3" },
        { shaderLocation: 2, offset: 24, format: "float32x4" },
      ] }] }, fragment: { module, entryPoint: "strokeColor", targets: [{ format: layerFormat, blend: premultiplied }] },
      depthStencil });
    this.compositePipeline = device.createRenderPipeline({ label: "Studio helper composite", layout: "auto",
      vertex: { module, entryPoint: "cover" }, fragment: { module, entryPoint: "composite",
        targets: [{ format: config.format, blend: premultiplied }] } });
    this.surfaceGroup = this.bind(this.surfacePipeline);
    this.strokeGroup = this.bind(this.strokePipeline);
    this.white = this.uploadCoverage([{ width: 1, height: 1, data: new Uint8Array([255,255,255,255]) }], {});
  }

  private bind(pipeline: GPURenderPipeline, extra: GPUBindGroupEntry[] = []) {
    return this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0),
      entries: [{ binding: 0, resource: { buffer: this.uniform } }, ...extra] });
  }

  private upload(data: Float32Array<ArrayBuffer> | Uint32Array<ArrayBuffer>, usage: GPUBufferUsageFlags) {
    if (!data.length) return;
    const buffer = this.device.createBuffer({ size: data.byteLength, usage: usage | GPUBufferUsage.COPY_DST });
    this.device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  }

  private uploadCoverage(levels: TextureImageSnapshot["levels"], sampler: TextureSamplerConfig): CoverageTexture {
    const [{ width, height }] = levels;
    const texture = this.device.createTexture({ size: { width, height }, mipLevelCount: levels.length,
      format: "rgba8unorm", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    for (const [mipLevel, level] of levels.entries()) {
      this.device.queue.writeTexture({ texture, mipLevel }, new Uint8Array(level.data),
        { bytesPerRow: 4 * level.width }, { width: level.width, height: level.height });
    }
    const sampling = this.device.createSampler({ addressModeU: sampler.wrapU ?? "repeat", addressModeV: sampler.wrapV ?? "repeat",
      magFilter: sampler.magFilter ?? "linear", minFilter: sampler.minFilter ?? "linear", mipmapFilter: sampler.mipmapFilter ?? "linear" });
    const group = this.device.createBindGroup({ layout: this.surfacePipeline.getBindGroupLayout(1), entries: [
      { binding: 0, resource: texture.createView() }, { binding: 1, resource: sampling },
    ] });
    return { texture, group };
  }

  private setScene(scene: Scene) {
    if (this.batches === scene.batches) return;
    this.batches = scene.batches;
    const drawn = scene.drawn;
    const positions = new Float32Array(12 * drawn.reduce((n,r) => n + r.surface.geometry.attributes.position.count, 0));
    const indices = new Uint32Array(drawn.reduce((n,r) => n + r.surface!.geometry.index!.count, 0));
    const materials = new Map(scene.materials.materials.map(({index,material}) => [index,material]));
    const activeTextures = new Set<MaterialInput>();
    this.surfaceRanges = [];
    let vertex = 0, index = 0;
    for (const record of drawn) {
      const {geometry, kind} = record.surface!;
      const { position, uv, color: vertexColor } = geometry.attributes;
      const color = kind === "light" ? [...scene.records.get(record.object.id)!.helperColor,1] : [0,0,0,0];
      const authored = record.scatter.material;
      const coverage = authored.alphaMode === "mask" ? 1 : authored.alphaMode === "blend" ? 2 : 0;
      const first = index;
      let group = this.white.group;
      const textures = coverage ? materials.get(scene.drawSlots.get(record)!)?.textures : undefined;
      if (textures?.baseColor) {
        let resource = this.coverageTextures.get(authored);
        if (!resource) {
          resource = this.uploadCoverage(textures.baseColor.levels, textures.samplers?.baseColor ?? textures.sampler);
          this.coverageTextures.set(authored, resource);
        }
        group = resource.group;
        activeTextures.add(authored);
      }
      for (const i of geometry.index!.array) indices[index++] = vertex + i;
      const previous = this.surfaceRanges.at(-1);
      if (previous?.group === group) previous.count += index - first;
      else this.surfaceRanges.push({ group, first, count: index - first });
      for (let i=0; i<position.count; i++, vertex++) {
        const offset = 12 * vertex;
        positions[offset] = position.getX(i);
        positions[offset + 1] = position.getY(i);
        positions[offset + 2] = position.getZ(i);
        positions.set(color, offset + 3);
        positions[offset + 7] = uv?.getX(i) ?? 0;
        positions[offset + 8] = uv?.getY(i) ?? 0;
        positions[offset + 9] = (vertexColor?.getW(i) ?? 1) * (authored.baseColor?.[3] ?? 1);
        positions[offset + 10] = authored.alphaCutoff ?? .5;
        positions[offset + 11] = coverage;
      }
    }
    for (const [material, resource] of this.coverageTextures) if (!activeTextures.has(material)) {
      resource.texture.destroy();
      this.coverageTextures.delete(material);
    }
    this.vertices?.destroy();
    this.indices?.destroy();
    this.vertices = this.upload(positions, GPUBufferUsage.VERTEX);
    this.indices = this.upload(indices, GPUBufferUsage.INDEX);
  }

  private setTerrain(grid?: TerrainDataset) {
    if (this.grid === grid) return;
    this.grid = grid;
    this.heights?.destroy();
    this.terrainGroup = undefined;
    if (!grid) return;
    const size = { width: grid.width, height: grid.height };
    this.heights = this.device.createTexture({ size, format: "r32float",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.device.queue.writeTexture({ texture: this.heights }, new Float32Array(grid.heights),
      { bytesPerRow: 4 * grid.width }, size);
    this.terrainGroup = this.bind(this.terrainPipeline, [{ binding: 1, resource: this.heights.createView() }]);
  }

  private setStrokes(helpers: Helpers, camera: Camera) {
    const forward = camera.forward;
    if (this.helpers === helpers && forward.every((v,i)=>v===this.strokeDirection?.[i])) return;
    this.helpers = helpers;
    this.strokeDirection = [...forward];
    // Field renders opaque lines first, then sorts its translucent Line
    // objects from back to front using each segment's bounding-sphere centre.
    const depth = (f: Helpers["features"][number]) => {
      const [a,b] = f.positions;
      return forward[0]*(a[0]+b[0])+forward[1]*(a[1]+b[1])+forward[2]*(a[2]+b[2]);
    };
    const opaque = helpers.features.filter(f => f.style!.opacity === 1);
    const translucent = helpers.features.filter(f => f.style!.opacity !== 1).sort((a,b) => depth(b)-depth(a));
    const data = new Float32Array(helpers.features.length * 10);
    for (const [i,f] of [...opaque,...translucent].entries()) {
      data.set(f.positions[0], i*10);
      data.set(f.positions[1], i*10+3);
      data.set(f.style!.color!, i*10+6);
      data[i*10+9] = f.style!.opacity!;
    }
    this.strokes?.destroy();
    this.strokes = this.upload(data, GPUBufferUsage.VERTEX);
  }

  draw(camera: Camera, width: number, height: number, scene: Scene, helpers: Helpers,
    ground?: { dataset: TerrainDataset; heightRange: [number,number] }) {
    const grid = ground?.dataset;
    this.setTerrain(grid);
    this.setScene(scene);
    this.setStrokes(helpers,camera);
    if (this.layer?.width !== width || this.layer.height !== height) {
      this.layer?.destroy();
      this.depth?.destroy();
      const size = { width, height };
      this.layer = this.device.createTexture({ size, format: layerFormat,
        usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_SRC });
      this.depth = this.device.createTexture({ size, format: depthFormat, usage: GPUTextureUsage.RENDER_ATTACHMENT });
      this.compositeGroup = this.device.createBindGroup({ layout: this.compositePipeline.getBindGroupLayout(0),
        entries: [{ binding: 2, resource: this.layer.createView() }] });
    }
    const params = new Float32Array(24);
    params.set(camera.viewProjectionMatrix(width/height));
    params.set([width,height,...(grid?.spacing ?? [1,1]),grid?.domain[0] ?? 0,grid?.exaggeration ?? 1,
      ...(ground?.heightRange ?? [0,1])],16);
    this.device.queue.writeBuffer(this.uniform,0,params);
    const encoder = this.device.createCommandEncoder();
    const depthView = this.depth!.createView();
    if (grid) {
      const terrain = encoder.beginRenderPass({ colorAttachments: [], depthStencilAttachment: {
        view: depthView, depthLoadOp: "clear", depthClearValue: 1, depthStoreOp: "store" } });
      terrain.setPipeline(this.terrainPipeline);
      terrain.setBindGroup(0,this.terrainGroup!);
      terrain.draw(6*((grid.width-1)*(grid.height-1) + 2*(grid.width+grid.height-2)));
      terrain.end();
    }
    const pass = encoder.beginRenderPass({ colorAttachments: [{ view: this.layer.createView(),
      loadOp: "clear", clearValue: [0,0,0,0], storeOp: "store" }], depthStencilAttachment: {
      view: depthView, depthLoadOp: grid ? "load" : "clear", depthClearValue: 1, depthStoreOp: "discard" } });
    if (this.indices) {
      pass.setPipeline(this.surfacePipeline);
      pass.setBindGroup(0,this.surfaceGroup);
      pass.setVertexBuffer(0,this.vertices!);
      pass.setIndexBuffer(this.indices,"uint32");
      for (const { group, first, count } of this.surfaceRanges) {
        pass.setBindGroup(1, group);
        pass.drawIndexed(count, 1, first);
      }
    }
    if (this.strokes) {
      pass.setVertexBuffer(0,this.strokes);
      pass.setPipeline(this.strokePipeline);
      pass.setBindGroup(0,this.strokeGroup);
      pass.draw(6,helpers.features.length);
    }
    pass.end();
    const output = encoder.beginRenderPass({ colorAttachments: [{ view: this.context.getCurrentTexture().createView(),
      loadOp: "load", storeOp: "store" }] });
    output.setPipeline(this.compositePipeline);
    output.setBindGroup(0,this.compositeGroup!);
    output.draw(3);
    output.end();
    this.device.queue.submit([encoder.finish()]);
  }

  async compositeReadback(base: Uint8Array) {
    const layer = this.layer!;
    const {width,height} = layer;
    const stride = Math.ceil(width*4/256)*256;
    const buffer = this.device.createBuffer({ size: stride*height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      const encoder = this.device.createCommandEncoder();
      encoder.copyTextureToBuffer({texture:layer},{buffer,bytesPerRow:stride},{width,height});
      this.device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const overlay = new Uint8Array(buffer.getMappedRange());
      for (let y=0; y<height; y++) for (let x=0; x<width; x++) {
        const s = y*stride+4*x, d = 4*(y*width+x), a = overlay[s+3];
        if (a) for (let c=0; c<4; c++) base[d+c] = Math.min(255, overlay[s+c] + Math.round(base[d+c]*(1-a/255)));
      }
      return base;
    } finally {
      buffer.destroy();
    }
  }

  dispose() {
    this.white.texture.destroy();
    for (const resource of this.coverageTextures.values()) resource.texture.destroy();
    this.coverageTextures.clear();
    for (const resource of [this.uniform,this.layer,this.depth,this.heights,this.vertices,this.indices,this.strokes]) resource?.destroy();
  }
}
