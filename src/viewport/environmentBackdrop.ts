import { Matrix4, type PerspectiveCamera } from "three";
import type { RgbeImage } from "@forge3d/web";

/** Field uses a clamped, linear byte texture for its visible panorama. */
export function backdropPixels(image: RgbeImage, limit = Math.max(image.width, image.height)) {
  const scale = Math.min(1, limit / Math.max(image.width, image.height));
  const width = Math.max(1, Math.floor(image.width * scale));
  const height = Math.max(1, Math.floor(image.height * scale));
  const data = new Uint8Array(width * height * 4);
  for (let y = 0; y < height; y++) {
    const row = Math.floor((y + 0.5) * image.height / height) * image.width;
    for (let x = 0; x < width; x++) {
      const source = (row + Math.floor((x + 0.5) * image.width / width)) * 4;
      const dest = (y * width + x) * 4;
      for (let channel = 0; channel < 4; channel++) {
        data[dest + channel] = Math.round(Math.min(1, Math.max(0, image.data[source + channel])) * 255);
      }
    }
  }
  return { width, height, data };
}

const shader = /* wgsl */ `
struct View {
  clipToDirection: mat4x4f,
  exposureScale: f32,
}
@group(0) @binding(0) var<uniform> view: View;
@group(0) @binding(1) var panorama: texture_2d<f32>;
@group(0) @binding(2) var linearSampler: sampler;

struct Vertex {
  @builtin(position) clip: vec4f,
  @location(0) direction: vec3f,
}

@vertex fn vertex(@builtin(vertex_index) i: u32) -> Vertex {
  let triangle = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  let xy = triangle[i];
  return Vertex(vec4f(xy, 0, 1), (view.clipToDirection * vec4f(xy, 0, 1)).xyz);
}

// Field's three.js ACESFilmicToneMapping and sRGB output.
fn aces(color: vec3f) -> vec3f {
  let inputMatrix = mat3x3f(
    vec3f(0.59719, 0.07600, 0.02840),
    vec3f(0.35458, 0.90834, 0.13383),
    vec3f(0.04823, 0.01566, 0.83777));
  let outputMatrix = mat3x3f(
    vec3f(1.60475, -0.10208, -0.00327),
    vec3f(-0.53108, 1.10813, -0.07276),
    vec3f(-0.07367, -0.00605, 1.07602));
  let v = inputMatrix * color;
  let fitted = (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.4329510) + 0.238081);
  return clamp(outputMatrix * fitted, vec3f(0), vec3f(1));
}

@fragment fn fragment(vertexOut: Vertex) -> @location(0) vec4f {
  let d = normalize(vertexOut.direction);
  let pi = 3.141592653589793;
  let uv = vec2f(atan2(d.z, d.x) / (2 * pi) + 0.5, acos(clamp(d.y, -1, 1)) / pi);
  let color = textureSampleLevel(panorama, linearSampler, uv, 0).rgb;
  let linear = aces(color * view.exposureScale);
  let srgb = select(1.055 * pow(linear, vec3f(1.0 / 2.4)) - 0.055, 12.92 * linear, linear <= vec3f(0.0031308));
  return vec4f(srgb, 1);
}
`;

/** The scene presents premultiplied alpha, so its depth-tested coverage
 * composites over this independently exposed panorama. */
export class EnvironmentBackdrop {
  private readonly canvas: HTMLCanvasElement;
  private readonly context: GPUCanvasContext;
  private readonly device: GPUDevice;
  private readonly texture: GPUTexture;
  private readonly uniforms: GPUBuffer;
  private readonly pipeline: GPURenderPipeline;
  private readonly binding: GPUBindGroup;
  private readonly rayMatrix = new Matrix4();
  private readonly parameters = new Float32Array(20);

  constructor(scene: HTMLCanvasElement, image: RgbeImage) {
    const device = scene.getContext("webgpu")!.getConfiguration()!.device;
    this.device = device;
    this.canvas = scene.ownerDocument.createElement("canvas");
    this.canvas.className = "viewport-canvas viewport-canvas--environment";
    this.canvas.setAttribute("aria-hidden", "true");
    this.canvas.hidden = true;
    this.context = this.canvas.getContext("webgpu")!;
    const format = navigator.gpu.getPreferredCanvasFormat();
    this.context.configure({ device, format, alphaMode: "opaque" });

    const { width, height, data } = backdropPixels(image, device.limits.maxTextureDimension2D);
    this.texture = device.createTexture({
      label: "HDRI panorama", size: [width, height], format: "rgba8unorm",
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture: this.texture }, data, { bytesPerRow: width * 4 }, [width, height]);
    this.uniforms = device.createBuffer({ size: this.parameters.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const module = device.createShaderModule({ label: "Studio HDRI backdrop", code: shader });
    this.pipeline = device.createRenderPipeline({
      label: "Studio HDRI backdrop", layout: "auto",
      vertex: { module, entryPoint: "vertex" },
      fragment: { module, entryPoint: "fragment", targets: [{ format }] },
    });
    this.binding = device.createBindGroup({
      layout: this.pipeline.getBindGroupLayout(0),
      entries: [
        { binding: 0, resource: { buffer: this.uniforms } },
        { binding: 1, resource: this.texture.createView() },
        { binding: 2, resource: device.createSampler({ minFilter: "linear", magFilter: "linear", addressModeU: "repeat" }) },
      ],
    });
    scene.before(this.canvas);
  }

  draw(camera: PerspectiveCamera, width: number, height: number, intensity: number, exposure: number) {
    if (this.canvas.width !== width) this.canvas.width = width;
    if (this.canvas.height !== height) this.canvas.height = height;
    // The full-size layer uses the editor's CSS aspect and lens, including the
    // current roll. Terrain rebasing and framebuffer stretch stay in the scene.
    this.rayMatrix.makeRotationFromQuaternion(camera.quaternion).multiply(camera.projectionMatrixInverse);
    this.parameters.set(this.rayMatrix.elements);
    this.parameters[16] = intensity * exposure / 0.6;
    this.device.queue.writeBuffer(this.uniforms, 0, this.parameters);
    const commands = this.device.createCommandEncoder();
    const pass = commands.beginRenderPass({
      colorAttachments: [{ view: this.context.getCurrentTexture().createView(),
        loadOp: "clear", clearValue: [0, 0, 0, 1], storeOp: "store" }],
    });
    pass.setPipeline(this.pipeline);
    pass.setBindGroup(0, this.binding);
    pass.draw(3);
    pass.end();
    this.device.queue.submit([commands.finish()]);
    this.canvas.hidden = false;
  }

  hide() { this.canvas.hidden = true; }

  dispose() {
    this.context.unconfigure();
    this.texture.destroy();
    this.uniforms.destroy();
    this.canvas.remove();
  }
}
