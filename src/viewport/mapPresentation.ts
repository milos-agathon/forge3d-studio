/// <reference types="@webgpu/types" />
import type { Camera, Forge3DRuntime, VectorLayers } from "@forge3d/web";
import shader from "./mapPresentation.wgsl?raw";

// The pin has no public accessor for its intermediate attachments. Observe
// calls on this canvas's device only during a synchronous render. Restore the
// original device methods before yielding control to the browser.
function during<T extends object, K extends keyof T, R>(target: T, name: K,
  implementation: T[K], action: () => R): R {
  const original = Object.getOwnPropertyDescriptor(target, name);
  Object.defineProperty(target, name, { configurable: true, value: implementation });
  try { return action(); }
  finally {
    if (original) Object.defineProperty(target, name, original);
    else Reflect.deleteProperty(target, name);
  }
}

// W12 allocates these even with CPU culling and standard transparency. A
// constrained standalone frame can lend them to the map pass until resolve.
export interface MapScratch { ink: GPUTexture; caps: GPUTexture; vertices: GPUBuffer }
export function uploadCompactMap(canvas: HTMLCanvasElement, web: Forge3DRuntime, vectors: VectorLayers): MapScratch {
  const device = canvas.getContext("webgpu")!.getConfiguration()!.device;
  const texture = device.createTexture, buffer = device.createBuffer;
  let ink: GPUTexture | undefined, caps: GPUTexture | undefined, vertices: GPUBuffer | undefined;
  during(device,"createTexture",(desc: GPUTextureDescriptor) => {
    const target = texture.call(device,desc);
    if (desc.label === "vector:background16") ink = target;
    if (desc.label === "vector:reveal") caps = target;
    return target;
  },() => during(device,"createBuffer",(desc: GPUBufferDescriptor) => {
    if (desc.label !== "vector:scratch") return buffer.call(device,desc);
    return vertices = buffer.call(device,{...desc,usage: desc.usage | GPUBufferUsage.VERTEX | GPUBufferUsage.UNIFORM});
  },() => web.setVectorLayers(vectors)));
  if (!ink || !caps || !vertices) throw new Error("Pinned vector scratch attachments unavailable");
  return {ink,caps,vertices};
}

/** W12 provides the actual depth-tested, ordered ink. W11 applies its tone
 * curve after W12, while editor ink is blended in display space. Resolve
 * those native attachments over the displayed background. W12 overlaps each
 * round endpoint disc with its own shaft; repair just those translucent caps
 * in an independent pass using the same scene depth before vector writes. */
export class MapPresentation {
  static allocationBytes(width: number, height: number, segments: number, polygonInk: boolean) {
    // Premultiplied RGBA + cap mask. Mixed scenes also transfer an RGBA
    // image to the polygon material in the editor.
    return (5 + (polygonInk ? 8 : 0)) * width * height + Math.max(48, segments * 48) + 80;
  }
  get allocationBytes() {
    if (this.scratch) return 0;
    return this.corrected ? MapPresentation.allocationBytes(this.corrected.width, this.corrected.height,
      this.count, !!this.polygonInk) : 0;
  }
  private device: GPUDevice;
  private context: GPUCanvasContext;
  private format: GPUTextureFormat;
  private uniform?: GPUBuffer;
  private scratch?: MapScratch;
  private capsule: GPURenderPipeline;
  private drawGroup?: GPUBindGroup;
  private resolvePipeline: GPURenderPipeline;
  private source?: VectorLayers;
  private instances?: GPUBuffer;
  private count = 0;
  private repeat?: () => boolean;
  private capture?: { buffer: GPUBuffer; bytesPerRow: number };
  private corrected?: GPUTexture;
  private caps?: GPUTexture;
  polygonInk?: { canvas: HTMLCanvasElement; version: number };
  private overlayCanvas?: HTMLCanvasElement;
  private overlayContext?: GPUCanvasContext;

  constructor(canvas: HTMLCanvasElement, private compact: boolean) {
    this.context = canvas.getContext("webgpu")!;
    const config = this.context.getConfiguration()!;
    const device = this.device = config.device;
    this.format = config.format;
    const module = device.createShaderModule({ label: "Studio cartography display", code: shader });

    const blend: GPUBlendComponent = { srcFactor: "one", dstFactor: "one-minus-src-alpha" };
    const maximum: GPUBlendComponent = { operation: "max", srcFactor: "one", dstFactor: "one" };
    this.capsule = device.createRenderPipeline({ layout: "auto",
      vertex: { module, entryPoint: "stroke", buffers: [{ arrayStride: 48, stepMode: "instance", attributes: [
        { shaderLocation: 0, offset: 0, format: "float32x3" }, { shaderLocation: 1, offset: 12, format: "float32x3" },
        { shaderLocation: 2, offset: 24, format: "float32x4" }, { shaderLocation: 3, offset: 40, format: "float32x2" },
      ] }] },
      fragment: { module, entryPoint: "ink", targets: [{ format: compact ? "rgba16float" : "rgba8unorm", blend: { color: blend, alpha: blend } },
        { format: compact ? "r16float" : "r8unorm", blend: { color: maximum, alpha: maximum } }] },
      depthStencil: { format: "depth24plus", depthWriteEnabled: false, depthCompare: "less-equal" } });
    this.resolvePipeline = device.createRenderPipeline({ layout: "auto",
      vertex: { module, entryPoint: "cover" },
      fragment: { module, entryPoint: "overlay", targets: [{ format: config.format, blend: { color: blend, alpha: blend } }] } });
  }

  get usesScratch() { return this.compact; }

  private prepare(width: number, height: number, scratch?: MapScratch) {
    if (scratch) {
      if (this.scratch === scratch) return;
      this.scratch = scratch;
      this.corrected = scratch.ink;
      this.caps = scratch.caps;
      this.uniform = this.instances = scratch.vertices;
      this.source = undefined;
    } else {
      this.resize(width,height);
      if (this.uniform) return;
      this.uniform = this.device.createBuffer({size:80,usage:GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    }
    this.drawGroup = this.device.createBindGroup({layout:this.capsule.getBindGroupLayout(0),
      entries:[{binding:0,resource:{buffer:this.uniform,size:80}}]});
  }

  private resize(width: number, height: number) {
    if (this.corrected?.width===width && this.corrected.height===height) return;
    for (const tex of [this.corrected,this.caps]) tex?.destroy();
    const texture = (format: GPUTextureFormat, usage: GPUTextureUsageFlags) =>
      this.device.createTexture({ size: [width,height], format, usage });
    const sampled = GPUTextureUsage.TEXTURE_BINDING;
    this.corrected = texture("rgba8unorm", sampled | GPUTextureUsage.RENDER_ATTACHMENT);
    this.caps = texture("r8unorm", sampled | GPUTextureUsage.RENDER_ATTACHMENT);

  }

  private setStrokes(source: VectorLayers) {
    if (source===this.source) return;
    const rows: number[] = [];
    for (const layer of source.snapshot().layers) for (const feature of layer.features) {
      if (!layer.visible || feature.kind!=="line") continue;
      const style = { ...layer.style, ...feature.style };
      const [r,g,b,a] = style.color ?? [1,1,1,1];
      for (let i=1; i<feature.positions.length; i++) rows.push(...feature.positions[i-1],...feature.positions[i],
        r,g,b,a*(style.opacity ?? 1),style.lineWidth ?? 1,style.cap==="round" ? 1 : 0);
    }
    const data = new Float32Array(rows);
    if (!this.scratch) {
      this.instances?.destroy();
      this.instances = this.device.createBuffer({size:Math.max(48,data.byteLength),usage:GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST});
    }
    const offset = this.scratch ? 80 : 0;
    if (offset + data.byteLength > this.instances!.size) throw new Error("Vector scratch buffer too small for map segments");
    if (data.length) this.device.queue.writeBuffer(this.instances!,offset,data);
    this.count = data.length/12;
    this.source = source;
  }

  private drawCaps(encoder: GPUCommandEncoder, begin: GPUCommandEncoder["beginRenderPass"], depth: GPUTexture | GPUTextureView) {
    const pass = begin.call(encoder,{ label: "Studio translucent map caps",
      colorAttachments: [this.corrected!,this.caps!].map(texture=>({ view: texture.createView(),
        loadOp: "clear" as const, clearValue: [0,0,0,0] as GPUColor, storeOp: "store" as const })),
      depthStencilAttachment: { view: depth, depthReadOnly: true } });
    pass.setPipeline(this.capsule);
    pass.setBindGroup(0,this.drawGroup!);
    pass.setVertexBuffer(0,this.instances!,this.scratch ? 80 : 0);
    pass.draw(6,this.count);
    pass.end();
  }

  render(source: VectorLayers, camera: Camera, width: number, height: number,
    polygonInk: boolean, render: () => boolean, currentScratch: () => MapScratch | undefined) {
    const scratch = currentScratch();
    // A native resize can reconfigure the swap chain between frames.
    const config=this.context.getConfiguration()!;
    const usage=config.usage ?? GPUTextureUsage.RENDER_ATTACHMENT;
    if (!(usage & GPUTextureUsage.COPY_SRC)) this.context.configure({ ...config, usage: usage | GPUTextureUsage.COPY_SRC });
    this.prepare(width,height,scratch);
    this.setStrokes(source);
    const frame = new Float32Array(20);
    frame.set(camera.viewProjectionMatrix(width/height));
    frame.set([width,height],16);
    this.device.queue.writeBuffer(this.uniform!,0,frame);
    let captured = false;
    let native: { ordered: GPUTextureView; opaque: GPUTextureView } | undefined;
    let resolvePending = false;
    const device = this.device, makeEncoder = device.createCommandEncoder, makeGroup = device.createBindGroup;
    const renderNative = () => during(device,"createBindGroup",(descriptor: GPUBindGroupDescriptor) => {
      if (descriptor.label==="vector:group") {
        const entries = [...descriptor.entries];
        if (entries.length===10) {
          const view = (n: number) => entries.find(e=>e.binding===n)!.resource as GPUTextureView;
          native = { ordered: view(0), opaque: view(6) };
          resolvePending = true;
        }
      }
      return makeGroup.call(device,descriptor);
    },render);
    const ok = during(device,"createCommandEncoder", (descriptor?: GPUCommandEncoderDescriptor) => {
      const encoder = makeEncoder.call(device,descriptor), begin = encoder.beginRenderPass;
      if (scratch) {
        const copy = encoder.copyTextureToTexture;
        encoder.copyTextureToTexture = (src,dst,size) => {
          // W12 saves its HDR background solely for its colour resolve.
          // That resolve is deferred below, so keep our borrowed ink intact.
          if (dst.texture !== scratch.ink) copy.call(encoder,src,dst,size);
        };
      }
      // This encoder belongs solely to this W12 render. Its lifetime ends
      // inside render(); all native passes and their draw commands are intact.
      encoder.beginRenderPass = (pass: GPURenderPassDescriptor) => {
        if (!captured && pass.label==="vector:pass" && pass.depthStencilAttachment) {
          captured = true;
          this.drawCaps(encoder,begin,pass.depthStencilAttachment.view);
        }
        const nativePass = begin.call(encoder,pass);
        // W12's ten-binding group is followed by its one colour resolve.
        // Leave the scene colour intact for W11 to tone-map. Geometry,
        // picks, depth, and every other render pass execute normally.
        if (resolvePending && pass.label==="vector:pass" && !pass.depthStencilAttachment) {
          nativePass.setScissorRect(0,0,0,0);
          resolvePending = false;
        }
        return nativePass;
      };
      return encoder;
    },renderNative);
    if (!ok) return false;
    if (!captured || !native || resolvePending) throw new Error("WebGPU vector display attachments unavailable");
    const encoder = device.createCommandEncoder();
    const group = device.createBindGroup({layout: this.resolvePipeline.getBindGroupLayout(0), entries: [
      { binding: 2, resource: this.corrected!.createView() }, { binding: 3, resource: this.caps!.createView() },
      { binding: 4, resource: native.ordered }, { binding: 5, resource: native.opaque },
    ]});
    const draw = (target: GPUTexture, loadOp: GPULoadOp) => {
      const pass = encoder.beginRenderPass({colorAttachments: [{view: target.createView(),
        clearValue: [0,0,0,0], loadOp, storeOp: "store"}]});
      pass.setPipeline(this.resolvePipeline);
      pass.setBindGroup(0,group);
      pass.draw(3);
      pass.end();
    };
    const output = this.context.getCurrentTexture();
    draw(output,"load");
    if (this.capture) encoder.copyTextureToBuffer({texture: output},this.capture,[width,height]);
    if (polygonInk) {
      if (!this.overlayCanvas) {
        this.overlayCanvas = document.createElement("canvas");
        this.overlayContext = this.overlayCanvas.getContext("webgpu")!;
        this.overlayContext.configure({ device, format: this.format, alphaMode: "premultiplied" });
      }
      const surface = this.overlayCanvas;
      if (surface.width !== width) surface.width = width;
      if (surface.height !== height) surface.height = height;
      draw(this.overlayContext!.getCurrentTexture(),"clear");
      this.polygonInk ??= { canvas: surface, version: 0 };
      this.polygonInk.version++;
    } else this.hide();
    device.queue.submit([encoder.finish()]);
    this.repeat = () => this.render(source,camera,width,height,polygonInk,render,currentScratch);
    return true;
  }

  readRgba() {
    const {width,height} = this.corrected!;
    const stride=Math.ceil(width*4/256)*256;
    const buffer=this.device.createBuffer({ size: stride*height, usage: GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ });
    // The swapchain expires after presentation. Re-encode the accepted frame
    // and copy it while acquired, without keeping a second full-frame target.
    try {
      this.capture = { buffer, bytesPerRow: stride };
      if (!this.repeat?.()) throw new Error("Map readback frame was declined");
    } catch (error) {
      buffer.destroy();
      throw error;
    } finally { this.capture = undefined; }
    return buffer.mapAsync(GPUMapMode.READ).then(()=>{
      const raw=new Uint8Array(buffer.getMappedRange()), rgba=new Uint8Array(width*height*4);
      for (let y=0;y<height;y++) rgba.set(raw.subarray(y*stride,y*stride+width*4),y*width*4);
      if (this.format.startsWith("bgra")) for (let i=0;i<rgba.length;i+=4) [rgba[i],rgba[i+2]]=[rgba[i+2],rgba[i]];
      return rgba;
    }).finally(()=>buffer.destroy());
  }

  hide() {
    this.polygonInk = undefined;
    this.overlayContext?.unconfigure();
    this.overlayContext = undefined;
    this.overlayCanvas = undefined;
  }
  dispose() {
    this.hide();
    this.repeat = undefined;
    if (this.scratch) return; // W12 owns and releases these resources.
    for (const resource of [this.uniform,this.instances,this.corrected,this.caps]) resource?.destroy();
  }
}
