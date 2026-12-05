/// <reference types="@webgpu/types" />
import type { Camera, TerrainDataset } from "@forge3d/web";
import { Color, SRGBColorSpace } from "three";
import { EDGE_MARGIN, GRID_OPACITY, mapGridLayout, mapGridRulers, MEASURE_COLOUR, MODELLING_GRID_CENTRE,
  MODELLING_GRID_DIVISIONS, MODELLING_GRID_LINE, MODELLING_GRID_SIZE, type MapEdge, type MapFrame } from "./mapGrid";
import { during } from "./mapPresentation";
import { vectorDisplayColor } from "./viewportObjects";
import shader from "./viewportGrid.wgsl?raw";

export function terrainGridArtwork(frame: MapFrame, dataset: TerrainDataset, heightRange: [number, number], rulerHeightScale: number) {
  const layout = mapGridLayout(frame);
  const { width, height, spacing, heights, domain, exaggeration } = dataset;
  const rulers = mapGridRulers(layout, [width, height], [spacing[0] * (width - 1), spacing[1] * (height - 1)],
    (row, column) => (heights[row * width + column] - domain[0]) * exaggeration, rulerHeightScale);
  return { layout, rulers, dataset, heightRange };
}

export type TerrainGridArtwork = ReturnType<typeof terrainGridArtwork>;
export type GridDraw = { kind: "modelling" } | { kind: "map"; grid: TerrainGridArtwork; edges: [MapEdge, MapEdge] };

const displayRGB = (hex: number) => {
  const { r, g, b } = new Color(hex).getRGB({ r: 0, g: 0, b: 0 }, SRGBColorSpace);
  return [r, g, b];
};
const measure = displayRGB(MEASURE_COLOUR);
const minor = displayRGB(MODELLING_GRID_LINE);
const centre = displayRGB(MODELLING_GRID_CENTRE);
const half = MODELLING_GRID_SIZE / 2;
const centreStart = MODELLING_GRID_DIVISIONS * 4;

/** Display ink uses the scene's depth without writing depth or feature IDs.
 * Solid can insert it right after the scene, ahead of vectors. Material
 * blends in display space, after W11 and ahead of Studio's vector resolve. */
export class ViewportGrid {
  private readonly context: GPUCanvasContext;
  private readonly device: GPUDevice;
  private readonly format: GPUTextureFormat;
  private readonly uniform: GPUBuffer;
  private readonly lines: GPURenderPipeline;
  private readonly drape: GPURenderPipeline;
  private readonly lineGroup: GPUBindGroup;
  private modelling?: GPUBuffer;
  private modelOrigin?: string;
  private terrain?: { source: TerrainGridArtwork; heights: GPUTexture; group: GPUBindGroup; ticks: GPUBuffer;
    ranges: Map<MapEdge, { first: number; count: number }> };

  constructor(canvas: HTMLCanvasElement) {
    this.context = canvas.getContext("webgpu")!;
    const config = this.context.getConfiguration()!;
    this.format = config.format;
    const device = this.device = config.device;
    const module = device.createShaderModule({ label: "Studio viewport grid", code: shader });
    this.uniform = device.createBuffer({ size: 176, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const blend: GPUBlendComponent = { srcFactor: "one", dstFactor: "one-minus-src-alpha" };
    const target = { format: config.format, blend: { color: blend, alpha: blend } };
    const depth: GPUDepthStencilState = { format: "depth24plus", depthWriteEnabled: false, depthCompare: "less-equal" };
    this.lines = device.createRenderPipeline({ label: "Studio grid lines", layout: "auto",
      vertex: { module, entryPoint: "line", buffers: [{ arrayStride: 12, attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x3" },
      ] }] }, fragment: { module, entryPoint: "lineInk", targets: [target] },
      primitive: { topology: "line-list" }, depthStencil: depth });
    this.drape = device.createRenderPipeline({ label: "Studio map grid drape", layout: "auto",
      vertex: { module, entryPoint: "drape" }, fragment: { module, entryPoint: "drapeInk", targets: [target] },
      depthStencil: { ...depth, depthBias: -2, depthBiasSlopeScale: -2 } });
    this.lineGroup = this.bind(this.lines);
  }

  private bind(pipeline: GPURenderPipeline, heights?: GPUTexture) {
    const entries: GPUBindGroupEntry[] = [{ binding: 0, resource: { buffer: this.uniform } }];
    if (heights) entries.push({ binding: 1, resource: heights.createView() });
    return this.device.createBindGroup({ layout: pipeline.getBindGroupLayout(0), entries });
  }

  private vertices(points: number[]) {
    const data = Float32Array.from(points);
    const buffer = this.device.createBuffer({ size: Math.max(12, data.byteLength), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    if (data.length) this.device.queue.writeBuffer(buffer, 0, data);
    return buffer;
  }

  private prepare(draw: GridDraw, camera: Camera, width: number, height: number, exposure: number, origin: readonly number[]) {
    const data = new Float32Array(44);
    const indices = new Uint32Array(data.buffer);
    const projection = camera.viewProjectionMatrix(width / height);
    data.set(projection);
    if (draw.kind === "modelling") {
      const key = origin.join();
      if (!this.modelling || this.modelOrigin !== key) {
        const points: number[] = [];
        // The scene can rebase objects near the eye. The grid stays at world zero.
        const add = (x: number, z: number) => points.push(x - origin[0], -origin[1], z - origin[2]);
        const addPair = (offset: number) => {
          add(-half, offset); add(half, offset);
          add(offset, -half); add(offset, half);
        };
        for (let i = 0; i <= MODELLING_GRID_DIVISIONS; i++) {
          if (i !== MODELLING_GRID_DIVISIONS / 2) addPair(i * MODELLING_GRID_SIZE / MODELLING_GRID_DIVISIONS - half);
        }
        addPair(0);
        this.modelling?.destroy();
        this.modelling = this.vertices(points);
        this.modelOrigin = key;
      }
      data.set([...minor, GRID_OPACITY, ...centre, GRID_OPACITY], 32);
      indices[40] = centreStart;
    } else {
      const { grid } = draw;
      const { dataset, layout, heightRange } = grid;
      if (this.terrain?.source !== grid) {
        this.releaseTerrain();
        const { width, height } = dataset;
        const size = { width, height };
        const heights = this.device.createTexture({ size, format: "r32float", usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
        this.device.queue.writeTexture({ texture: heights }, new Float32Array(dataset.heights), { bytesPerRow: width * 4 }, size);
        const points: number[] = [];
        const ranges = new Map<MapEdge, { first: number; count: number }>();
        for (const edge of Object.keys(grid.rulers) as MapEdge[]) {
          ranges.set(edge, { first: points.length / 3, count: grid.rulers[edge].length * 2 });
          for (const { base, tip } of grid.rulers[edge]) points.push(...base, ...tip);
        }
        this.terrain = { source: grid, heights, group: this.bind(this.drape, heights), ticks: this.vertices(points), ranges };
      }
      const { frame, interval } = layout;
      const phase = (value: number) => (value - Math.floor(value / interval) * interval) / interval;
      data.set([...dataset.spacing, dataset.domain[0], dataset.exaggeration, ...heightRange,
        frame.spanX / interval, frame.spanZ / interval, phase(frame.west), phase(frame.north), EDGE_MARGIN, GRID_OPACITY,
        ...measure, 1, ...vectorDisplayColor(new Color(MEASURE_COLOUR), exposure), .95], 16);
      indices[40] = 0xffffffff;
    }
    this.device.queue.writeBuffer(this.uniform, 0, data);
  }

  render(draw: GridDraw, camera: Camera, width: number, height: number, exposure: number, origin: readonly number[], native: () => boolean) {
    this.prepare(draw, camera, width, height, exposure, origin);
    const encode = (begin: GPUCommandEncoder["beginRenderPass"], view: GPUTexture | GPUTextureView, depth: GPUTexture | GPUTextureView) => {
      const pass = begin({ label: draw.kind === "map" ? "Studio map grid" : "Studio modelling grid",
        colorAttachments: [{ view, loadOp: "load", storeOp: "store" }], depthStencilAttachment: { view: depth, depthReadOnly: true } });
      if (draw.kind === "modelling") {
        pass.setPipeline(this.lines);
        pass.setBindGroup(0, this.lineGroup);
        pass.setVertexBuffer(0, this.modelling!);
        pass.draw(centreStart + 4);
      } else {
        const { source: { dataset }, group, ticks, ranges } = this.terrain!;
        pass.setPipeline(this.drape);
        pass.setBindGroup(0, group);
        pass.draw(6 * (dataset.width - 1) * (dataset.height - 1));
        pass.setPipeline(this.lines);
        pass.setBindGroup(0, this.lineGroup);
        pass.setVertexBuffer(0, ticks);
        for (const edge of draw.edges) {
          const { first, count } = ranges.get(edge)!;
          if (count) pass.draw(count, 1, first);
        }
      }
      pass.end();
    };
    let capturedDepth: GPUTexture | GPUTextureView | undefined;
    let drawn = false;
    const device = this.device;
    const makeEncoder = device.createCommandEncoder;
    const ok = during(device, "createCommandEncoder", (descriptor?: GPUCommandEncoderDescriptor) => {
      const encoder = makeEncoder.call(device, descriptor);
      const begin = encoder.beginRenderPass.bind(encoder);
      encoder.beginRenderPass = descriptor => {
        const depth = descriptor.depthStencilAttachment;
        if (descriptor.label === "forge3d-web-capture-primary") capturedDepth = depth?.view;
        if (descriptor.label !== "forge3d-web-scene-pass" || !depth) return begin(descriptor);
        const pass = begin({ ...descriptor, depthStencilAttachment: { ...depth, depthStoreOp: "store" } });
        const end = pass.end.bind(pass);
        const color = [...descriptor.colorAttachments][0]!.view;
        pass.end = () => {
          end();
          encode(begin, color, depth.view);
          drawn = true;
        };
        return pass;
      };
      return encoder;
    }, native);
    if (!ok || drawn) return ok;
    if (!capturedDepth) throw new Error("WebGPU grid scene depth unavailable");
    const encoder = device.createCommandEncoder();
    encode(encoder.beginRenderPass.bind(encoder), this.context.getCurrentTexture().createView(), capturedDepth);
    device.queue.submit([encoder.finish()]);
    return true;
  }

  async readRgba(width: number, height: number, present: () => boolean) {
    const { context, device } = this;
    const config = context.getConfiguration()!;
    const usage = config.usage ?? GPUTextureUsage.RENDER_ATTACHMENT;
    if (!(usage & GPUTextureUsage.COPY_SRC)) context.configure({ ...config, usage: usage | GPUTextureUsage.COPY_SRC });
    const bytesPerRow = Math.ceil(width * 4 / 256) * 256;
    const buffer = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
    try {
      if (!present()) throw new Error("WebGPU grid readback frame was declined");
      const encoder = device.createCommandEncoder();
      encoder.copyTextureToBuffer({ texture: context.getCurrentTexture() }, { buffer, bytesPerRow }, [width, height]);
      device.queue.submit([encoder.finish()]);
      await buffer.mapAsync(GPUMapMode.READ);
      const raw = new Uint8Array(buffer.getMappedRange());
      const rgba = new Uint8Array(width * height * 4);
      for (let y = 0; y < height; y++) rgba.set(raw.subarray(y * bytesPerRow, y * bytesPerRow + width * 4), y * width * 4);
      if (this.format.startsWith("bgra")) for (let i = 0; i < rgba.length; i += 4) [rgba[i], rgba[i + 2]] = [rgba[i + 2], rgba[i]];
      return rgba;
    } finally { buffer.destroy(); }
  }

  private releaseTerrain() {
    this.terrain?.heights.destroy();
    this.terrain?.ticks.destroy();
    this.terrain = undefined;
  }

  dispose() {
    this.releaseTerrain();
    this.modelling?.destroy();
    this.uniform.destroy();
  }
}
