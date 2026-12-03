import { AlwaysDepth, BufferAttribute, BufferGeometry, DepthTexture, DoubleSide, GLSL3, Matrix4, Mesh,
  PlaneGeometry, RawShaderMaterial, RedFormat, Scene, WebGLRenderTarget,
  type PerspectiveCamera, type WebGLRenderer } from "three";
import type { EditorDepthImage } from "./editorDepthImage";
import { fillLayout, mapVertices, strokeLayout, type MapLayers } from "./mapPresentation";
import shader from "./mapPresentation.wgsl?raw";

export interface MixedMapFrame {
  device: GPUDevice;
  layers: MapLayers;
  projection: Float32Array;
  stretchX: number;
  stretchY: number;
}

/** Compose the editor's share of each pixel on the same device as the map.
 * The terrain canvas already contains the ink over the uncovered background.
 * Source-atop adds ink only to the editor contribution and preserves its alpha. */
export class EditorMapComposite {
  readonly canvas = document.createElement("canvas");
  private context: GPUCanvasContext;
  private uniform: GPUBuffer;
  private depths: { texture: GPUTexture; group: GPUBindGroup }[] = [];
  private vertices?: GPUBuffer;
  private layers?: MapLayers;
  private segments = 0;
  private fills = 0;
  private fill: GPURenderPipeline;
  private stroke: GPURenderPipeline;
  private layout: GPUBindGroupLayout;
  private readonly occlusionScene = new Scene();
  private readonly projection = new Matrix4();
  private readonly occluder = new Mesh(new BufferGeometry(), new RawShaderMaterial({
    glslVersion: GLSL3,
    uniforms: { projection: { value: this.projection } },
    side: DoubleSide,
    depthFunc: AlwaysDepth,
    colorWrite: false,
    vertexShader: `
      precision highp float;
      in vec3 position;
      uniform mat4 projection;
      void main() {
        vec4 p = projection * vec4(position, 1.);
        // Match the WebGPU fill bias, then convert to the WebGL clip range.
        gl_Position = vec4(p.xy, 2. * (p.z - 1e-7 * p.w) - p.w, p.w);
      }
    `,
    fragmentShader: `void main() {}`,
  }));
  private opaqueVertices = 0;
  private occlusionDepth?: WebGLRenderTarget;
  private readonly depthSeedScene = new Scene();
  private readonly depthSeed = new Mesh(new PlaneGeometry(2,2), new RawShaderMaterial({
    glslVersion: GLSL3,
    uniforms: { maskDepth: { value: null } },
    depthFunc: AlwaysDepth,
    colorWrite: false,
    vertexShader: `
      precision highp float;
      in vec3 position;
      void main() { gl_Position = vec4(position,1.); }
    `,
    fragmentShader: `
      precision highp float;
      uniform highp sampler2D maskDepth;
      void main() {
        float depth = texelFetch(maskDepth,ivec2(gl_FragCoord.xy),0).r;
        if (depth == 1.) discard;
        gl_FragDepth = depth;
      }
    `,
  }));

  constructor(readonly device: GPUDevice, editor: HTMLCanvasElement, private readonly depthImage: EditorDepthImage) {
    this.canvas.className = "viewport-canvas viewport-canvas--editor-map";
    this.canvas.style.pointerEvents = "none";
    this.canvas.setAttribute("aria-hidden", "true");
    const context = this.canvas.getContext("webgpu");
    if (!context) throw new Error("WebGPU editor composition is unavailable");
    this.context = context;
    this.context.configure({ device, format: "rgba8unorm", alphaMode: "premultiplied",
      usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_DST });
    const module = device.createShaderModule({ code: shader });
    this.layout = device.createBindGroupLayout({ entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: {} },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: {} },
    ] });
    const layout = device.createPipelineLayout({ bindGroupLayouts: [this.layout] });
    const target: GPUColorTargetState = { format: "rgba8unorm", blend: {
      color: { srcFactor: "dst-alpha", dstFactor: "one-minus-src-alpha" },
      alpha: { srcFactor: "zero", dstFactor: "one" },
    } };
    const pipeline = (vertex: string, buffer: GPUVertexBufferLayout, fragment: string) =>
      device.createRenderPipeline({ layout, vertex: { module, entryPoint: vertex, buffers: [buffer] },
        fragment: { module, entryPoint: fragment, targets: [target] } });
    this.fill = pipeline("fillVertex", fillLayout, "editorFill");
    this.stroke = pipeline("stroke", strokeLayout, "editorStroke");
    this.uniform = device.createBuffer({size:80,usage:GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    this.occluder.frustumCulled = false;
    this.occlusionScene.add(this.occluder);
    this.depthSeed.frustumCulled = false;
    this.depthSeedScene.add(this.depthSeed);
    editor.after(this.canvas);
  }

  private captureDepth(editor: HTMLCanvasElement, index: number) {
    const { width, height } = editor;
    let depth = this.depths[index];
    if (!depth || depth.texture.width !== width || depth.texture.height !== height) {
      depth?.texture.destroy();
      const texture = this.device.createTexture({ size:[width,height], format:"rgba8unorm",
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT });
      const group = this.device.createBindGroup({layout:this.layout,entries:[
        {binding:0,resource:{buffer:this.uniform}}, {binding:6,resource:texture.createView()},
      ]});
      depth = this.depths[index] = {texture, group};
    }
    this.device.queue.copyExternalImageToTexture({source:editor},{texture:depth.texture,premultipliedAlpha:false},[width,height]);
  }

  private captureMapDepth(renderer: WebGLRenderer, camera: PerspectiveCamera, width: number, height: number) {
    if (!this.opaqueVertices) {
      this.occlusionDepth?.dispose();
      this.occlusionDepth = undefined;
      this.depthSeed.material.uniforms.maskDepth.value = null;
      return;
    }
    // Match the native fill's pixel-centre coverage. A multisampled map mask
    // would clip rear fragments in pixels just outside the rendered polygon.
    // The last opaque fill at a pixel follows the native colour ordering.
    this.occlusionDepth ??= new WebGLRenderTarget(width,height,{
      format: RedFormat, depthTexture: new DepthTexture(width,height),
    });
    this.occlusionDepth.setSize(width,height);
    this.depthSeed.material.uniforms.maskDepth.value = this.occlusionDepth.depthTexture;
    const target = renderer.getRenderTarget();
    const autoClear = renderer.autoClear;
    try {
      renderer.setRenderTarget(this.occlusionDepth);
      renderer.autoClear = true;
      renderer.render(this.occlusionScene,camera);
    } finally {
      renderer.setRenderTarget(target);
      renderer.autoClear = autoClear;
    }
  }

  private drawEditor(renderer: WebGLRenderer, scene: Scene, camera: PerspectiveCamera) {
    if (!this.occlusionDepth) {
      renderer.render(scene,camera);
      return;
    }
    // Apply the same map limit to each editor sample before its depth test.
    // Foreground editor geometry keeps its own multisample coverage.
    const autoClear = renderer.autoClear;
    try {
      renderer.autoClear = true;
      renderer.render(this.depthSeedScene,camera);
      renderer.autoClear = false;
      renderer.render(scene,camera);
    } finally { renderer.autoClear = autoClear; }
  }

  present(renderer: WebGLRenderer, scene: Scene, camera: PerspectiveCamera, frame: MixedMapFrame) {
    const device = this.device;
    if (frame.layers !== this.layers) {
      const {data,segments,fillVertices,opaquePositions} = mapVertices(frame.layers,true);
      this.vertices?.destroy();
      this.vertices = device.createBuffer({size:Math.max(48,data.byteLength), usage:GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST});
      device.queue.writeBuffer(this.vertices,0,data);
      this.segments = segments;
      this.fills = fillVertices;
      this.opaqueVertices = opaquePositions.length/3;
      this.occluder.geometry.dispose();
      this.occluder.geometry = new BufferGeometry().setAttribute("position",new BufferAttribute(opaquePositions,3));
      this.layers = frame.layers;
    }
    const editor = renderer.domElement;
    const { width, height } = editor;
    if (this.canvas.width !== width || this.canvas.height !== height) {
      this.canvas.width = width;
      this.canvas.height = height;
    }
    const uniform = new Float32Array(20);
    uniform.set(frame.projection);
    for (let column=0; column<16; column+=4) {
      uniform[column] *= frame.stretchX;
      uniform[column+1] *= frame.stretchY;
    }
    uniform.set([width,height],16);
    this.projection.fromArray(uniform);
    this.captureMapDepth(renderer,camera,width,height);
    // orderFills submits the opaque run first. Its mask has already clipped
    // rear geometry, so it needs the nearest surviving editor coverage.
    const partial = this.fills - this.opaqueVertices;
    const hasOrderedInk = partial > 0 || this.segments > 0;
    const inkDepth = this.opaqueVertices ? 1 : 0;
    if (!(this.opaqueVertices && hasOrderedInk) && this.depths.length > 1) this.depths.pop()!.texture.destroy();
    if (this.opaqueVertices) {
      this.depthImage.capture(renderer,scene,false,() => this.drawEditor(renderer,scene,camera));
      this.captureDepth(editor,0);
    }
    if (hasOrderedInk) {
      // Partial fills and strokes draw after colour-only panes. Both test
      // against scene depth writers, including terrain beneath a pane.
      this.depthImage.capture(renderer,scene,true,() => renderer.render(scene,camera));
      this.captureDepth(editor,inkDepth);
    }
    this.drawEditor(renderer,scene,camera);
    device.queue.writeBuffer(this.uniform,0,uniform);
    const target = this.context.getCurrentTexture();
    device.queue.copyExternalImageToTexture({source:editor},{texture:target,premultipliedAlpha:true},[width,height]);
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginRenderPass({label:"Studio map over editor surfaces",
      colorAttachments:[{view:target.createView(),loadOp:"load",storeOp:"store"}]});
    if (this.fills) {
      pass.setPipeline(this.fill);
      pass.setVertexBuffer(0,this.vertices!,this.segments*48);
      if (this.opaqueVertices) {
        pass.setBindGroup(0,this.depths[0].group);
        pass.draw(this.opaqueVertices);
      }
      if (partial) {
        pass.setBindGroup(0,this.depths[inkDepth].group);
        pass.draw(partial,1,this.opaqueVertices);
      }
    }
    if (this.segments) {
      pass.setPipeline(this.stroke);
      pass.setBindGroup(0,this.depths[inkDepth].group);
      pass.setVertexBuffer(0,this.vertices!);
      pass.draw(6,this.segments);
    }
    pass.end();
    device.queue.submit([encoder.finish()]);
  }

  dispose() {
    this.canvas.remove();
    this.context.unconfigure();
    this.uniform.destroy();
    for (const depth of this.depths) depth.texture.destroy();
    this.vertices?.destroy();
    this.occluder.geometry.dispose();
    this.occluder.material.dispose();
    this.occlusionDepth?.dispose();
    this.depthSeed.geometry.dispose();
    this.depthSeed.material.dispose();
  }
}
